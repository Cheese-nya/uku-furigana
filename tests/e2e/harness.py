"""Opaque-box Playwright E2E harness for uku-furigana.

Serves the static production web export (`out/`), launches Google Chrome via
`playwright.sync_api` (`channel="chrome"`), creates isolated `BrowserContext`s
per test, blocks external network calls by default, provides desktop Apple Vision
API simulation, and offers resilient UI interaction & storage inspection helpers.
"""

from __future__ import annotations

import atexit
import functools
import io
import json
import os
import re
import shutil
import threading
import time
import urllib.parse
from dataclasses import dataclass, field
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Callable
import unittest

from PIL import Image
from playwright.sync_api import Browser, BrowserContext, ConsoleMessage, Error as PlaywrightError, Frame, Page, Playwright, Route, sync_playwright

from tests.e2e.fixtures_gen import FixtureSet, ensure_fixtures

E2E_DIR = Path(__file__).resolve().parent
REPO_ROOT = E2E_DIR.parents[1]
OUT_DIR = REPO_ROOT / "out"
ARTIFACTS_DIR = E2E_DIR / ".artifacts"

MIME_EXTENSIONS_MAP: dict[str, str] = {
    **SimpleHTTPRequestHandler.extensions_map,
    ".js": "text/javascript",
    ".mjs": "text/javascript",
    ".json": "application/json",
    ".gz": "application/octet-stream",
    ".wasm": "application/wasm",
    ".onnx": "application/octet-stream",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".ttf": "font/ttf",
    ".otf": "font/otf",
    ".html": "text/html",
}


# ---------------------------------------------------------------------------
# Readiness & Matrix Metadata Decorators (never skip tests in unittest)
# ---------------------------------------------------------------------------

def baseline_ready(func: Callable[..., Any]) -> Callable[..., Any]:
    """Mark a test as expected to pass against the baseline build (pre-M1..M4)."""
    func._e2e_readiness = "baseline"
    func._e2e_milestones = ()
    return func


def target_milestone(*milestones: str) -> Callable[[Callable[..., Any]], Callable[..., Any]]:
    """Attach target milestone metadata (M1..M4) without skipping unittest discovery."""
    def decorator(func: Callable[..., Any]) -> Callable[..., Any]:
        func._e2e_readiness = "target"
        func._e2e_milestones = tuple(milestones)
        return func
    return decorator


def e2e_meta(tier: int, feature: str, case_id: str) -> Callable[[Callable[..., Any]], Callable[..., Any]]:
    """Attach tier, feature (F1..F10 / PAIRWISE / SCENARIO), and case ID metadata."""
    def decorator(func: Callable[..., Any]) -> Callable[..., Any]:
        func._e2e_tier = tier
        func._e2e_feature = feature
        func._e2e_case_id = case_id
        return func
    return decorator


# ---------------------------------------------------------------------------
# Static Export HTTP Server
# ---------------------------------------------------------------------------

class StaticOutServer:
    """In-process ThreadingHTTPServer serving `out/` on 127.0.0.1:0."""

    def __init__(self, root_dir: Path = OUT_DIR) -> None:
        self.root_dir = Path(root_dir).resolve()
        self._server: ThreadingHTTPServer | None = None
        self._thread: threading.Thread | None = None
        self.base_url: str = ""

    def start(self) -> str:
        override = os.environ.get("UKU_E2E_URL", "").strip()
        if override:
            self.base_url = override.rstrip("/")
            return self.base_url
        if not self.root_dir.is_dir():
            raise RuntimeError(f"Static export directory missing: {self.root_dir}. Run `npm run build:web` first.")

        root_str = str(self.root_dir)

        class QuietOutHandler(SimpleHTTPRequestHandler):
            extensions_map = MIME_EXTENSIONS_MAP

            def __init__(self, *args: Any, **kwargs: Any) -> None:
                super().__init__(*args, directory=root_str, **kwargs)

            def log_message(self, format: str, *args: Any) -> None:
                pass

            def end_headers(self) -> None:
                self.send_header("Cache-Control", "no-store")
                super().end_headers()

        self._server = ThreadingHTTPServer(("127.0.0.1", 0), QuietOutHandler)
        port = self._server.server_address[1]
        self.base_url = f"http://127.0.0.1:{port}"
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)
        self._thread.start()
        return self.base_url

    def stop(self) -> None:
        if self._server is not None:
            self._server.shutdown()
            self._server.server_close()
            self._server = None
        if self._thread is not None:
            self._thread.join(timeout=3)
            self._thread = None


# ---------------------------------------------------------------------------
# Shared Playwright / Chrome Session Manager
# ---------------------------------------------------------------------------

class _BrowserPool:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._pw: Playwright | None = None
        self._browser: Browser | None = None
        self._server: StaticOutServer | None = None

    def get_server_url(self) -> str:
        with self._lock:
            if self._server is None:
                self._server = StaticOutServer(OUT_DIR)
                self._server.start()
            return self._server.base_url

    def get_browser(self) -> Browser:
        with self._lock:
            if self._browser is not None and self._browser.is_connected():
                return self._browser
            if self._pw is None:
                self._pw = sync_playwright().start()
            chrome_path = os.environ.get("UKU_E2E_CHROME_PATH", "").strip()
            launch_kwargs: dict[str, Any] = {
                "headless": True,
                "args": [
                    "--no-sandbox",
                    "--disable-dev-shm-usage",
                    "--disable-gpu-sandbox",
                ],
            }
            if chrome_path:
                launch_kwargs["executable_path"] = chrome_path
                self._browser = self._pw.chromium.launch(**launch_kwargs)
            else:
                try:
                    self._browser = self._pw.chromium.launch(channel="chrome", **launch_kwargs)
                except PlaywrightError:
                    fallback = "/opt/google/chrome/chrome"
                    if Path(fallback).exists():
                        self._browser = self._pw.chromium.launch(executable_path=fallback, **launch_kwargs)
                    else:
                        raise
            return self._browser

    def close(self) -> None:
        with self._lock:
            if self._browser is not None:
                try:
                    self._browser.close()
                except Exception:
                    pass
                self._browser = None
            if self._pw is not None:
                try:
                    self._pw.stop()
                except Exception:
                    pass
                self._pw = None
            if self._server is not None:
                self._server.stop()
                self._server = None


_POOL = _BrowserPool()
atexit.register(_POOL.close)


def get_shared_fixtures() -> FixtureSet:
    return ensure_fixtures()


def get_base_url() -> str:
    return _POOL.get_server_url()


# ---------------------------------------------------------------------------
# Per-Test Isolated Session & Opaque-Box UI Helpers
# ---------------------------------------------------------------------------

@dataclass
class PageLogs:
    console_errors: list[str] = field(default_factory=list)
    page_errors: list[str] = field(default_factory=list)
    failed_requests: list[str] = field(default_factory=list)


class E2ESession:
    """Isolated Playwright BrowserContext + Page + opaque-box UI helper."""

    def __init__(
        self,
        test_name: str,
        *,
        viewport: tuple[int, int] = (1280, 800),
        device_scale_factor: float = 1.0,
        reduced_motion: str = "no-preference",
        allow_external: bool = False,
        disable_file_picker: bool = False,
        extra_context_kwargs: dict[str, Any] | None = None,
    ) -> None:
        self.test_name = re.sub(r"[^A-Za-z0-9_.-]+", "_", test_name)
        self.base_url = get_base_url()
        self.viewport = viewport
        self.is_mobile = viewport[0] < 768
        self.logs = PageLogs()
        self.download_dir = ARTIFACTS_DIR / self.test_name / "downloads"
        self.download_dir.mkdir(parents=True, exist_ok=True)

        ctx_kwargs: dict[str, Any] = {
            "viewport": {"width": viewport[0], "height": viewport[1]},
            "device_scale_factor": device_scale_factor,
            "reduced_motion": reduced_motion,
            "accept_downloads": True,
            "locale": "zh-CN",
            **(extra_context_kwargs or {}),
        }
        browser = _POOL.get_browser()
        self.context: BrowserContext = browser.new_context(**ctx_kwargs)
        self.context.set_default_timeout(15_000)

        if disable_file_picker:
            self.context.add_init_script("try { delete window.showSaveFilePicker; } catch {}")

        if not allow_external:
            self._install_external_blocker()

        self.page: Page = self.context.new_page()
        self.page.set_default_timeout(15_000)
        self._attach_listeners(self.page)
        self._closed = False

    def _install_external_blocker(self) -> None:
        def _block_external(route: Route) -> None:
            url = route.request.url
            if url.startswith("http://127.0.0.1:") or url.startswith("http://localhost:") or url.startswith(self.base_url):
                route.continue_()
            elif url.startswith(("data:", "blob:", "about:")):
                route.continue_()
            else:
                route.abort("blockedbyclient")

        self.context.route("https://**/*", _block_external)
        self.context.route("http://**/*", _block_external)

    def _attach_listeners(self, page: Page) -> None:
        def on_console(msg: ConsoleMessage) -> None:
            if msg.type == "error":
                self.logs.console_errors.append(msg.text)

        def on_pageerror(err: Exception) -> None:
            self.logs.page_errors.append(str(err))

        def on_requestfailed(req: Any) -> None:
            url = req.url
            if url.startswith(self.base_url):
                failure = req.failure or "unknown"
                self.logs.failed_requests.append(f"{req.method} {url} -> {failure}")

        page.on("console", on_console)
        page.on("pageerror", on_pageerror)
        page.on("requestfailed", on_requestfailed)

    def open(self, query: str = "", hash_tab: str = "") -> Page:
        url = self.base_url + "/"
        if query:
            url += query if query.startswith("?") else f"?{query}"
        if hash_tab:
            url += hash_tab if hash_tab.startswith("#") else f"#{hash_tab}"
        self.page.goto(url, wait_until="domcontentloaded")
        self.page.wait_for_load_state("networkidle", timeout=15_000)
        return self.page

    def reload(self) -> Page:
        self.page.reload(wait_until="domcontentloaded")
        self.page.wait_for_load_state("networkidle", timeout=15_000)
        return self.page

    def save_failure_artifacts(self) -> Path:
        out = ARTIFACTS_DIR / self.test_name
        out.mkdir(parents=True, exist_ok=True)
        try:
            self.page.screenshot(path=str(out / "failure.png"), full_page=False)
        except Exception:
            pass
        report = {
            "url": self.page.url if not self.page.is_closed() else "",
            "viewport": self.viewport,
            "page_errors": self.logs.page_errors,
            "console_errors": self.logs.console_errors,
            "failed_requests": self.logs.failed_requests,
        }
        (out / "errors.json").write_text(json.dumps(report, indent=2, ensure_ascii=False), encoding="utf-8")
        return out

    def close(self, failed: bool = False) -> None:
        if self._closed:
            return
        self._closed = True
        if failed:
            self.save_failure_artifacts()
        try:
            self.context.close()
        except Exception:
            pass
        if not failed:
            shutil.rmtree(ARTIFACTS_DIR / self.test_name, ignore_errors=True)

    # -----------------------------------------------------------------------
    # Desktop Status, Storage & Secondary Apple Vision Edge Mocks + Observers
    # -----------------------------------------------------------------------

    def enable_desktop_status_mock(
        self,
        *,
        apple_vision_available: bool = True,
    ) -> dict[str, Any]:
        """Mock ONLY `**/api/native-ocr/status` (for R2 UI layout tests; never mocks `/api/native-ocr`)."""
        state: dict[str, Any] = {"status_calls": 0}

        def handle_status(route: Route) -> None:
            state["status_calls"] += 1
            route.fulfill(
                status=200,
                content_type="application/json; charset=utf-8",
                body=json.dumps({
                    "available": apple_vision_available,
                    "engine": "apple-vision" if apple_vision_available else None,
                }),
            )

        self.context.route("**/api/native-ocr/status", handle_status)
        return state

    def enable_desktop_storage_mock(
        self,
        *,
        apple_vision_available: bool = True,
        persist_book_sources: bool = True,
        persist_ocr_cache: bool = True,
    ) -> dict[str, Any]:
        """Mock desktop status + `/api/book-source/**` + `/api/ocr-cache/**` (never mocks `/api/native-ocr`)."""
        state = self.enable_desktop_status_mock(apple_vision_available=apple_vision_available)
        state["sources"] = {}
        state["ocr_cache"] = {}

        if persist_book_sources:
            def handle_book_source(route: Route) -> None:
                url = urllib.parse.urlsplit(route.request.url)
                rest = url.path[len("/api/book-source/"):]
                is_meta = rest.endswith("/meta")
                raw_id = rest[:-len("/meta")] if is_meta else rest
                book_id = urllib.parse.unquote(raw_id)
                method = route.request.method.upper()
                if method == "PUT":
                    headers = route.request.headers
                    body = route.request.post_data_buffer or b""
                    fmt = (headers.get("x-book-format") or "pdf").lower()
                    fname = urllib.parse.unquote(headers.get("x-file-name") or f"{book_id}.{fmt}")
                    mime = headers.get("content-type") or ("application/epub+zip" if fmt == "epub" else "application/pdf")
                    meta = {
                        "bookId": book_id,
                        "format": fmt,
                        "fileName": fname,
                        "mimeType": mime,
                        "byteLength": len(body),
                        "updatedAt": int(time.time() * 1000),
                    }
                    state["sources"][book_id] = {"meta": meta, "body": body}
                    route.fulfill(status=200, content_type="application/json", body=json.dumps(meta))
                elif method in ("GET", "HEAD"):
                    entry = state["sources"].get(book_id)
                    if not entry:
                        route.fulfill(status=404, content_type="application/json", body='{"ok":false,"error":"not-found"}')
                        return
                    meta = entry["meta"]
                    if is_meta:
                        route.fulfill(
                            status=200,
                            content_type="application/json",
                            body="" if method == "HEAD" else json.dumps(meta),
                        )
                    else:
                        route.fulfill(
                            status=200,
                            content_type=meta["mimeType"],
                            headers={
                                "X-Book-Format": meta["format"],
                                "X-File-Name": urllib.parse.quote(meta["fileName"], safe=""),
                                "X-Book-Byte-Length": str(meta["byteLength"]),
                                "X-Book-Updated-At": str(meta["updatedAt"]),
                            },
                            body=b"" if method == "HEAD" else entry["body"],
                        )
                elif method == "DELETE":
                    state["sources"].pop(book_id, None)
                    route.fulfill(status=200, content_type="application/json", body='{"ok":true}')
                else:
                    route.fulfill(status=405, content_type="application/json", body='{"ok":false}')

            self.context.route("**/api/book-source/**", handle_book_source)

        if persist_ocr_cache:
            def handle_ocr_cache(route: Route) -> None:
                url = urllib.parse.urlsplit(route.request.url)
                raw_id = url.path[len("/api/ocr-cache/"):]
                book_id = urllib.parse.unquote(raw_id)
                method = route.request.method.upper()
                if method == "PUT":
                    payload = json.loads(route.request.post_data or "{}")
                    entries = payload.get("entries")
                    if entries is None and "pageKey" in payload and "pageResult" in payload:
                        entries = [{"pageKey": payload["pageKey"], "pageResult": payload["pageResult"]}]
                    book_pages = state["ocr_cache"].setdefault(book_id, {})
                    for entry in entries or []:
                        book_pages[entry["pageKey"]] = entry["pageResult"]
                    route.fulfill(status=200, content_type="application/json", body=json.dumps({"ok": True, "saved": len(entries or [])}))
                elif method == "GET":
                    qs = urllib.parse.parse_qs(url.query)
                    book_pages = state["ocr_cache"].get(book_id, {})
                    if "pageKey" in qs:
                        pk = qs["pageKey"][0]
                        if pk not in book_pages:
                            route.fulfill(status=404, content_type="application/json", body='{"ok":false,"error":"not-found"}')
                            return
                        route.fulfill(status=200, content_type="application/json", body=json.dumps({
                            "bookId": book_id,
                            "pageKey": pk,
                            "pageResult": book_pages[pk],
                            "updatedAt": int(time.time() * 1000),
                        }))
                    else:
                        route.fulfill(status=200, content_type="application/json", body=json.dumps({"pages": book_pages}))
                elif method == "DELETE":
                    state["ocr_cache"].pop(book_id, None)
                    route.fulfill(status=200, content_type="application/json", body='{"ok":true}')
                else:
                    route.fulfill(status=405, content_type="application/json", body='{"ok":false}')

            self.context.route("**/api/ocr-cache/**", handle_ocr_cache)

        return state

    def enable_apple_vision_ocr_mock(
        self,
        *,
        ocr_boxes: list[dict[str, Any]] | None = None,
        ocr_image_size: tuple[int, int] = (1240, 1754),
        custom_ocr_handler: Callable[[Route, bytes], None] | None = None,
    ) -> dict[str, Any]:
        """Secondary mock ONLY for Apple Vision edge/error/preference tests (`T2-F4-04`, `T2-F4-05`, `T2-F9-04`, `T2-F10-04`, `T3-07`).

        Validates that every POST to `/api/native-ocr` transmits a genuine non-empty JPEG payload.
        """
        state = self.enable_desktop_storage_mock(
            apple_vision_available=True,
            persist_book_sources=True,
            persist_ocr_cache=True,
        )
        state["native_ocr_calls"] = 0
        state["posted_jpeg_sizes"] = []

        def handle_native_ocr(route: Route) -> None:
            state["native_ocr_calls"] += 1
            raw = route.request.post_data_buffer or b""
            ctype = route.request.headers.get("content-type", "")
            if "image/jpeg" not in ctype.lower():
                raise AssertionError(f"Expected image/jpeg Content-Type on /api/native-ocr, got {ctype!r}")
            if len(raw) < 4 or raw[:3] != b"\xff\xd8\xff":
                raise AssertionError(f"Invalid JPEG SOI header on /api/native-ocr POST: {raw[:8]!r}")
            with Image.open(io.BytesIO(raw)) as img:
                img.verify()
                if img.format != "JPEG" or img.size[0] <= 0 or img.size[1] <= 0:
                    raise AssertionError(f"Invalid JPEG payload on /api/native-ocr: {img.format} {img.size}")
            state["posted_jpeg_sizes"].append(len(raw))

            if custom_ocr_handler is not None:
                custom_ocr_handler(route, raw)
                return

            boxes = ocr_boxes if ocr_boxes is not None else [
                {
                    "x": 120,
                    "y": 180,
                    "width": 720,
                    "height": 64,
                    "text": "吾輩は猫である。名前はまだ無い。",
                    "confidence": 0.96,
                    "vertical": False,
                },
                {
                    "x": 120,
                    "y": 290,
                    "width": 780,
                    "height": 64,
                    "text": "今日は学校の図書館で本を読みました。",
                    "confidence": 0.95,
                    "vertical": False,
                },
            ]
            route.fulfill(
                status=200,
                content_type="application/json; charset=utf-8",
                body=json.dumps({
                    "width": ocr_image_size[0],
                    "height": ocr_image_size[1],
                    "boxes": boxes,
                    "elapsedMs": 42,
                }, ensure_ascii=False),
            )

        self.context.route("**/api/native-ocr", handle_native_ocr)
        return state

    def observe_ndlocr_requests(self) -> dict[str, int]:
        """Passively count local `**/vendor/ndlocr-lite/**` requests via `route.continue_()`."""
        counts = {"all": 0, "manifest": 0}

        def _track(route: Route) -> None:
            counts["all"] += 1
            if route.request.url.endswith("/manifest.json"):
                counts["manifest"] += 1
            route.continue_()

        self.context.route("**/vendor/ndlocr-lite/**", _track)
        return counts

    def enable_microsoft_translate_mock(self, label: str = "我是猫") -> dict[str, Any]:
        """Mock external Microsoft Translate API with array length matching `texts.length`."""
        state = {"calls": 0}

        def _handle(route: Route) -> None:
            state["calls"] += 1
            try:
                items = json.loads(route.request.post_data or "[]")
            except Exception:
                items = []
            n = len(items) if isinstance(items, list) and len(items) > 0 else 1
            payload = [
                {"translations": [{"text": label if i == 0 else f"{label}（{i + 1}）"}]}
                for i in range(n)
            ]
            route.fulfill(
                status=200,
                content_type="application/json; charset=utf-8",
                body=json.dumps(payload, ensure_ascii=False),
            )

        self.context.route("**/translate**", _handle)
        return state

    # -----------------------------------------------------------------------
    # Opaque-Box Navigation & Settings Helpers
    # -----------------------------------------------------------------------

    def nav_tab(self, tab: str) -> None:
        if tab != "reader":
            back_btn = self.page.locator('.reader-capsule button[aria-label="返回台本库"], .reader-capsule button[aria-label="Back to Script Library"]').first
            if back_btn.count() > 0 and back_btn.is_visible():
                back_btn.click()
                self.page.locator('[data-testid="apple-books-shelf"]').wait_for(state="visible", timeout=10_000)
                if tab == "library":
                    return
        if self.is_mobile:
            sel = f'[data-testid="mobile-nav-bar"] [data-opt="{tab}"]'
        else:
            sel = f'[data-testid="sidebar"] [data-opt="{tab}"]'
        loc = self.page.locator(sel)
        if not loc.is_visible():
            # Fallback if media query differs
            alt = f'[data-testid="mobile-nav-bar"] [data-opt="{tab}"], [data-testid="sidebar"] [data-opt="{tab}"]'
            loc = self.page.locator(alt).filter(has_text=re.compile(r".+")).first
        loc.click()

    def open_settings(self) -> None:
        if self.is_mobile:
            # On mobile, ⋮ button is on Workbench/Editor; switch to editor if needed
            btn = self.page.locator('button[aria-haspopup="dialog"]').filter(
                has=self.page.locator("svg")
            )
            mobile_btn = self.page.locator('button[aria-label="设置"], button[aria-label="Settings"]')
            if mobile_btn.count() == 0 or not mobile_btn.first.is_visible():
                self.nav_tab("editor")
            mobile_btn = self.page.locator('button[aria-label="设置"], button[aria-label="Settings"]').first
            mobile_btn.click()
        else:
            self.page.locator('[data-testid="sidebar"] button[aria-haspopup="dialog"]').click()
        self.page.locator('[role="dialog"][aria-label="设置"], [role="dialog"][aria-label="Settings"]').wait_for(state="visible")

    def set_locale(self, locale: str) -> None:
        self.open_settings()
        self.page.locator(f'[role="radiogroup"] [data-opt="{locale}"]').first.click()
        # Close popover by pressing Escape
        self.page.keyboard.press("Escape")
        self.page.wait_for_timeout(150)

    def set_theme(self, mode: str) -> None:
        self.open_settings()
        self.page.locator(f'[data-testid="dark-mode-toggle"] [data-opt="{mode}"]').click()
        self.page.keyboard.press("Escape")
        self.page.wait_for_timeout(150)

    def open_reading_tools(self) -> None:
        self.open_settings()
        self.page.locator('[role="dialog"] button', has_text=re.compile(r"翻译与查词|Translation & Lookup")).click()
        self.page.locator('[role="dialog"][aria-modal="true"]').wait_for(state="visible")
        self.page.wait_for_timeout(200)

    def close_reading_tools(self) -> None:
        btn = self.page.locator('[role="dialog"][aria-modal="true"] button', has_text=re.compile(r"^(完成|Done)$"))
        if btn.count() > 0 and btn.first.is_visible():
            btn.first.click()
            self.page.locator('[role="dialog"][aria-modal="true"]').wait_for(state="detached", timeout=5000)

    def wait_for_dictionary_ready(self, timeout_ms: int = 30_000) -> None:
        # Ensure we observe dictionary ready cleanly (on Workbench export button enabled or Settings status)
        btn = self.page.locator('[data-testid="workbench-export-submit-btn"]')
        if btn.count() > 0:
            self.page.wait_for_function(
                """() => {
                    const b = document.querySelector('[data-testid="workbench-export-submit-btn"]');
                    return Boolean(b && !b.disabled);
                }""",
                timeout=timeout_ms,
            )
            return
        self.page.wait_for_timeout(1500)

    # -----------------------------------------------------------------------
    # Library & Import Helpers
    # -----------------------------------------------------------------------

    def upload_library_files(self, files: Path | list[Path], *, wait_preview: bool = True, timeout_ms: int = 30_000) -> None:
        self.nav_tab("library")
        file_list = [str(files)] if isinstance(files, Path) else [str(p) for p in files]
        file_input = self.page.locator('section input[type="file"][multiple]').first
        file_input.set_input_files(file_list)
        if wait_preview:
            self.page.locator(
                '[data-testid="import-preview-step"], [data-testid="import-password-step"], [data-testid="import-error-step"]'
            ).first.wait_for(state="visible", timeout=timeout_ms)

    def confirm_import_preview(
        self,
        *,
        duplicate_mode: str | None = None,
        title: str | None = None,
        timeout_ms: int = 20_000,
    ) -> None:
        step = self.page.locator('[data-testid="import-preview-step"]')
        step.wait_for(state="visible", timeout=timeout_ms)
        if title is not None:
            title_input = step.locator('input[aria-label="书名"], input[aria-label="标题"], input[aria-label="Title"]').first
            title_input.fill(title)
        covers_before = self.page.locator('[data-testid="script-book-cover"]').count()
        prev_max_source_ts = max(
            (int(item.get("updatedAt", 0)) for item in self.inspect_idb_store("uku-book-sources", "sources")),
            default=0,
        )
        modal = self.page.locator('[role="dialog"][aria-modal="true"]')
        if duplicate_mode == "merge":
            modal.locator('button', has_text=re.compile(r"^(合并导入|Merge)$")).click()
        elif duplicate_mode == "keep-both":
            modal.locator('button', has_text=re.compile(r"^(保留两份|Keep both)$")).click()
        else:
            btn = modal.locator('button', has_text=re.compile(r"^(导入|Import|保留两份|Keep both)$")).last
            btn.click()
        modal.wait_for(state="detached", timeout=timeout_ms)
        # `commitParsedImport` awaits `saveBookSource` and `saveBookOcrPages` before calling `setLibraryDb(next)`
        # (updating shelf covers) and firing `onCommitted`/`onFinished` (setting `.glass-toast[role="status"]`).
        if duplicate_mode == "merge":
            self.page.wait_for_function(
                """async (prevTs) => {
                    const txt = (document.querySelector('.glass-toast[role="status"]')?.textContent || '').trim();
                    if (/已导入|Imported/.test(txt)) return true;
                    const db = await new Promise((res) => {
                        const r = indexedDB.open('uku-book-sources');
                        r.onsuccess = () => res(r.result);
                        r.onerror = () => res(null);
                    });
                    if (!db || !db.objectStoreNames.contains('sources')) {
                        if (db) db.close();
                        return false;
                    }
                    const rows = await new Promise((res) => {
                        const g = db.transaction('sources', 'readonly').objectStore('sources').getAll();
                        g.onsuccess = () => res(g.result || []);
                        g.onerror = () => res([]);
                    });
                    db.close();
                    return rows.some(r => Number(r.updatedAt || 0) > prevTs);
                }""",
                arg=prev_max_source_ts,
                timeout=timeout_ms,
            )
        else:
            self.page.wait_for_function(
                """(prevCovers) => {
                    const txt = (document.querySelector('.glass-toast[role="status"]')?.textContent || '').trim();
                    if (/已导入|Imported/.test(txt)) return true;
                    return document.querySelectorAll('[data-testid="script-book-cover"]').length > prevCovers;
                }""",
                arg=covers_before,
                timeout=timeout_ms,
            )

    def open_book_in_reader(self, title_substr: str | None = None, index: int = 0) -> None:
        back_btn = self.page.locator('.reader-capsule button[aria-label="返回台本库"], .reader-capsule button[aria-label="Back to Script Library"]').first
        if back_btn.count() > 0 and back_btn.is_visible():
            back_btn.click()
            self.page.locator('[data-testid="apple-books-shelf"]').wait_for(state="visible", timeout=10_000)
        else:
            self.nav_tab("library")
        covers = self.page.locator('[data-testid="script-book-cover"]')
        covers.first.wait_for(state="visible")
        if title_substr:
            target = self.page.locator(f'[data-testid="script-book-cover"][aria-label*="{title_substr}"]').first
        else:
            target = covers.nth(index)
        target.click()
        # Wait for reader capsule or canvas/iframe/pdf canvas
        self.page.locator(".reader-capsule").wait_for(state="visible", timeout=15_000)

    def open_book_context_menu(self, title_substr: str) -> None:
        self.nav_tab("library")
        cover = self.page.locator(f'[data-testid="script-book-cover"][aria-label*="{title_substr}"]').first
        cover.wait_for(state="visible")
        cover.click(button="right")
        self.page.locator('[role="dialog"]').wait_for(state="visible")

    def delete_book(self, title_substr: str) -> None:
        self.open_book_context_menu(title_substr)
        self.page.locator('[role="dialog"] button', has_text=re.compile(r"^(删除|Delete)$")).click()
        dlg = self.page.locator('[data-testid="book-delete-dialog"]')
        dlg.wait_for(state="visible")
        dlg.locator('button', has_text=re.compile(r"^(删除|Delete)$")).click()
        dlg.wait_for(state="detached")

    # -----------------------------------------------------------------------
    # Reader Helpers
    # -----------------------------------------------------------------------

    def open_reader_toc(self, tab: str = "toc") -> None:
        btn = self.page.locator('.reader-capsule button[aria-label="目录"], .reader-capsule button[aria-label="Contents"]').first
        btn.click()
        dlg = self.page.locator('[role="dialog"][aria-label="目录"], [role="dialog"][aria-label="Contents"]').first
        dlg.wait_for(state="visible")
        if tab in ("toc", "bookmarks", "search"):
            opt = dlg.locator(f'[data-opt="{tab}"]')
            if opt.count() > 0:
                opt.click()

    def open_reader_typography(self) -> None:
        self.page.locator('.reader-capsule button[aria-label="排版"], .reader-capsule button[aria-label="Type"]').click()
        self.page.locator('[role="dialog"][aria-label="排版设置 ▾"], [role="dialog"][aria-label="Typography ▾"]').wait_for(state="visible")

    def reader_ocr_page_button(self):
        return self.page.locator(
            'button[aria-label*="OCR" i], button[aria-label*="识别"], '
            'button:has-text("OCR"), button:has-text("识别本页"), button:has-text("本地识别")'
        )

    def wait_for_pdf_ink(self, page_number: int = 1) -> dict[str, int]:
        return self.page.wait_for_function(
            """(pageNumber) => {
                const canvas = document.querySelector(`[data-testid="pdf-page-${pageNumber}"] canvas`);
                if (!canvas || canvas.width < 100 || canvas.height < 100) return false;
                const scaled = document.createElement('canvas');
                scaled.width = scaled.height = 160;
                const ctx = scaled.getContext('2d');
                ctx.drawImage(canvas, 0, 0, scaled.width, scaled.height);
                const pixels = ctx.getImageData(0, 0, scaled.width, scaled.height).data;
                let ink = 0;
                for (let i = 0; i < pixels.length; i += 4) {
                    if (pixels[i + 3] > 128 && Math.min(pixels[i], pixels[i + 1], pixels[i + 2]) < 180) ink++;
                }
                return ink > 20 ? { width: canvas.width, height: canvas.height, ink } : false;
            }""",
            arg=page_number,
            timeout=20_000,
        ).json_value()

    def wait_for_epub_base_text(self, expected: str) -> None:
        self.page.wait_for_function(
            """expected => {
                const body = document.querySelector('section iframe')?.contentDocument?.body;
                if (!body) return false;
                const copy = body.cloneNode(true);
                copy.querySelectorAll('rt, rp').forEach(el => el.remove());
                return copy.textContent.includes(expected);
            }""",
            arg=expected,
            timeout=15_000,
        )

    def reader_frame(self) -> Frame:
        iframe = self.page.locator("section iframe").first
        frame = iframe.element_handle().content_frame()
        if frame is None:
            raise AssertionError("Reader iframe document is unavailable")
        return frame

    def click_first_reader_ruby(self, timeout_ms: int = 15_000) -> None:
        self.page.wait_for_function(
            "() => document.querySelectorAll('section ruby').length > 0 || (document.querySelector('section iframe')?.contentDocument?.querySelectorAll('ruby').length || 0) > 0",
            timeout=timeout_ms,
        )
        if self.page.locator('[data-testid="original-ocr-overlay"] .uku-ocr-reading').count():
            # The reading sits outside the printed line and ignores pointer events.
            # Project its centre onto the actual word and wait for any reader controls to clear.
            hit = self.page.wait_for_function("""() => {
                for (const ruby of document.querySelectorAll('[data-testid="original-ocr-overlay"] .uku-ocr-reading')) {
                    const line = ruby.closest('.uku-ocr-box');
                    const body = line?.getBoundingClientRect();
                    const mark = ruby.getBoundingClientRect();
                    if (!body?.width || !body.height || !mark.width || !mark.height) continue;
                    const vertical = line.dataset.vertical === 'true';
                    const x = vertical ? body.left + body.width / 2 : mark.left + mark.width / 2;
                    const y = vertical ? mark.top + mark.height / 2 : body.top + body.height / 2;
                    if (line.contains(document.elementFromPoint(x, y))) return { x, y };
                }
                return null;
            }""", timeout=timeout_ms).json_value()
            self.page.mouse.click(hit["x"], hit["y"])
            return
        sec_ruby = self.page.locator("section ruby")
        if sec_ruby.count() > 0:
            sec_ruby.first.click()
            return
        iframe_ruby = self.reader_frame().locator("ruby")
        if iframe_ruby.count() > 0:
            iframe_ruby.first.click()
            return
        raise AssertionError("No <ruby> element found in section or section iframe")

    def extract_reader_base_text(self) -> str:
        return self.page.evaluate(
            """() => {
                const stripRt = (root) => {
                    if (!root) return '';
                    const clone = root.cloneNode(true);
                    clone.querySelectorAll('rt, rp').forEach(el => el.remove());
                    return (clone.innerText || clone.textContent || '').replace(/\\s+/g, '');
                };
                const sec = stripRt(document.querySelector('section'));
                const frameDoc = document.querySelector('section iframe')?.contentDocument;
                const fr = frameDoc ? stripRt(frameDoc.body) : '';
                return sec + '\\n' + fr;
            }"""
        )

    def assert_rt_visibility(self, *, visible: bool, timeout_ms: int = 5000) -> None:
        self.page.wait_for_function(
            """(expectVisible) => {
                const els = [
                    ...Array.from(document.querySelectorAll('section ruby rt')),
                    ...Array.from(document.querySelector('section iframe')?.contentDocument?.querySelectorAll('ruby rt') || []),
                ];
                if (els.length === 0) return !expectVisible;
                return els.every(el => {
                    const cs = getComputedStyle(el);
                    const isHidden = cs.display === 'none' || cs.visibility === 'hidden' || el.offsetHeight === 0;
                    return expectVisible ? !isHidden : isHidden;
                });
            }""",
            arg=visible,
            timeout=timeout_ms,
        )

    def wait_for_idb_count(self, db_name: str, store_name: str, expected_count: int, timeout_ms: int = 5000) -> list[dict[str, Any]]:
        deadline = time.monotonic() + (timeout_ms / 1000.0)
        last_items: list[dict[str, Any]] = []
        while time.monotonic() < deadline:
            last_items = self.inspect_idb_store(db_name, store_name)
            if len(last_items) == expected_count:
                return last_items
            self.page.wait_for_timeout(100)
        raise AssertionError(
            f"Timed out waiting for {db_name}/{store_name} count == {expected_count}; last count={len(last_items)}"
        )

    # -----------------------------------------------------------------------
    # Black-box Browser Storage Helpers (IndexedDB / localStorage)
    # -----------------------------------------------------------------------

    def read_local_storage(self, key: str) -> Any:
        return self.page.evaluate(
            "(k) => { const v = localStorage.getItem(k); try { return v ? JSON.parse(v) : null; } catch { return v; } }",
            key,
        )

    def write_local_storage(self, key: str, raw_value: str) -> None:
        self.page.evaluate("([k, v]) => localStorage.setItem(k, v)", [key, raw_value])

    def inspect_idb_store(self, db_name: str, store_name: str) -> list[dict[str, Any]]:
        return self.page.evaluate(
            """async ([dbName, storeName]) => {
                const dbs = indexedDB.databases ? await indexedDB.databases() : [];
                if (dbs.length && !dbs.some(d => d.name === dbName)) return [];
                return await new Promise((resolve) => {
                    const req = indexedDB.open(dbName);
                    let createdEmpty = false;
                    req.onupgradeneeded = () => { createdEmpty = true; };
                    req.onerror = () => resolve([]);
                    req.onsuccess = () => {
                        const db = req.result;
                        if (createdEmpty || !db.objectStoreNames.contains(storeName)) {
                            db.close();
                            resolve([]);
                            return;
                        }
                        const tx = db.transaction(storeName, 'readonly');
                        const store = tx.objectStore(storeName);
                        const getAllReq = store.getAll();
                        getAllReq.onsuccess = () => {
                            const items = (getAllReq.result || []).map((rec) => {
                                const out = { ...rec };
                                if (out.blob && typeof out.blob.size === 'number') {
                                    out.blobSize = out.blob.size;
                                    delete out.blob;
                                }
                                if (out.data instanceof ArrayBuffer) {
                                    out.dataByteLength = out.data.byteLength;
                                    delete out.data;
                                }
                                return out;
                            });
                            db.close();
                            resolve(items);
                        };
                        getAllReq.onerror = () => { db.close(); resolve([]); };
                    };
                });
            }""",
            [db_name, store_name],
        )

    def seed_legacy_book_in_library(
        self,
        *,
        book_id: str,
        title: str,
        fmt: str,
        content: str,
        bookmarks: list[dict[str, Any]] | None = None,
        progress: dict[str, Any] | None = None,
    ) -> None:
        """Seed a legacy BookItem directly into `furigana-library-db` without touching `uku-book-sources`."""
        self.page.evaluate(
            """async ({ bookId, title, fmt, content, bookmarks, progress }) => {
                const enc = new TextEncoder();
                const digest = await crypto.subtle.digest('SHA-256', enc.encode(content));
                const hex = Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, '0')).join('');
                const fingerprint = `sha256:${hex}`;
                const now = Date.now();
                const lines = content.replace(/\\r\\n?/g, '\\n').split('\\n');
                const book = {
                    bookId,
                    title,
                    author: 'Legacy Author',
                    category: fmt === 'txt' ? 'script' : 'novel',
                    format: fmt,
                    coverTheme: 'indigo',
                    content,
                    fingerprint,
                    sourceOverrides: [],
                    chapters: [{ id: 'chapter:1', title, startLine: 0, endLine: Math.max(0, lines.length - 1) }],
                    readingProgress: progress || { chapterIndex: 0, lineIndex: 0, percentage: 0, updatedAt: now },
                    bookmarks: bookmarks || [],
                    favorite: false,
                    createdAt: now,
                    updatedAt: now,
                    lastReadAt: now,
                };
                const db = await new Promise((resolve, reject) => {
                    const req = indexedDB.open('furigana-library-db', 1);
                    req.onupgradeneeded = () => {
                        if (!req.result.objectStoreNames.contains('library')) req.result.createObjectStore('library');
                    };
                    req.onsuccess = () => resolve(req.result);
                    req.onerror = () => reject(req.error);
                });
                const existing = await new Promise((resolve) => {
                    const r = db.transaction('library', 'readonly').objectStore('library').get('database');
                    r.onsuccess = () => resolve(r.result || { version: 2, books: {}, folders: {} });
                    r.onerror = () => resolve({ version: 2, books: {}, folders: {} });
                });
                existing.version = 2;
                existing.books[bookId] = book;
                await new Promise((resolve, reject) => {
                    const r = db.transaction('library', 'readwrite').objectStore('library').put(existing, 'database');
                    r.onsuccess = () => resolve();
                    r.onerror = () => reject(r.error);
                });
                db.close();
                localStorage.setItem('furigana-library-v1', JSON.stringify(existing));
            }""",
            {
                "bookId": book_id,
                "title": title,
                "fmt": fmt,
                "content": content,
                "bookmarks": bookmarks or [],
                "progress": progress,
            },
        )

    def seed_ocr_model_cache_idb(self, size_bytes: int = 150 * 1024 * 1024) -> None:
        """Seed `uku-ocr-models` IndexedDB with a valid manifest & file record for cache UI testing."""
        self.page.evaluate(
            """async (sizeBytes) => {
                const db = await new Promise((resolve, reject) => {
                    const req = indexedDB.open('uku-ocr-models', 1);
                    req.onupgradeneeded = () => {
                        const d = req.result;
                        if (!d.objectStoreNames.contains('files')) {
                            const s = d.createObjectStore('files', { keyPath: 'key' });
                            s.createIndex('revision', 'revision', { unique: false });
                        }
                    };
                    req.onsuccess = () => resolve(req.result);
                    req.onerror = () => reject(req.error);
                });
                const tx = db.transaction('files', 'readwrite');
                const store = tx.objectStore('files');
                const revision = 'e2e-test-rev';
                const manifest = {
                    version: 1,
                    revision,
                    files: {
                        'mock-model.onnx': { key: 'deim', size: sizeBytes, sha256: '00' }
                    }
                };
                store.put({ key: 'manifest', kind: 'manifest', revision, manifest });
                store.put({
                    key: `file:${revision}\\u0000mock-model.onnx`,
                    kind: 'file',
                    revision,
                    name: 'mock-model.onnx',
                    size: sizeBytes,
                    sha256: '00',
                    data: new ArrayBuffer(8),
                });
                await new Promise((resolve, reject) => {
                    tx.oncomplete = () => resolve();
                    tx.onerror = () => reject(tx.error);
                });
                db.close();
            }""",
            size_bytes,
        )

    def seed_corrupt_ocr_cache_entry(self, book_id: str, page_key: str) -> None:
        self.page.evaluate(
            """async ([bookId, pageKey]) => {
                const db = await new Promise((resolve, reject) => {
                    const req = indexedDB.open('uku-ocr-cache', 1);
                    req.onupgradeneeded = () => {
                        const d = req.result;
                        if (!d.objectStoreNames.contains('pages')) {
                            const s = d.createObjectStore('pages', { keyPath: ['bookId', 'pageKey'] });
                            s.createIndex('book', 'bookId', { unique: false });
                        }
                    };
                    req.onsuccess = () => resolve(req.result);
                    req.onerror = () => reject(req.error);
                });
                const tx = db.transaction('pages', 'readwrite');
                tx.objectStore('pages').put({
                    bookId,
                    pageKey,
                    pageResult: { pageWidth: NaN, pageHeight: 100, boxes: null },
                    updatedAt: Date.now(),
                });
                await new Promise((resolve, reject) => {
                    tx.oncomplete = () => resolve();
                    tx.onerror = () => reject(tx.error);
                });
                db.close();
            }""",
            [book_id, page_key],
        )


class BaseE2ETestCase(unittest.TestCase):
    """Base unittest.TestCase managing isolated E2ESession lifecycle and failure capture."""

    fixtures: FixtureSet

    @classmethod
    def setUpClass(cls) -> None:
        super().setUpClass()
        cls.fixtures = get_shared_fixtures()
        get_base_url()

    def setUp(self) -> None:
        super().setUp()
        self._sessions: list[E2ESession] = []

    def new_session(
        self,
        suffix: str = "",
        *,
        viewport: tuple[int, int] = (1280, 800),
        device_scale_factor: float = 1.0,
        reduced_motion: str = "no-preference",
        allow_external: bool = False,
        disable_file_picker: bool = False,
        extra_context_kwargs: dict[str, Any] | None = None,
    ) -> E2ESession:
        name = f"{self.id()}{('_' + suffix) if suffix else ''}"
        sess = E2ESession(
            name,
            viewport=viewport,
            device_scale_factor=device_scale_factor,
            reduced_motion=reduced_motion,
            allow_external=allow_external,
            disable_file_picker=disable_file_picker,
            extra_context_kwargs=extra_context_kwargs,
        )
        self._sessions.append(sess)
        return sess

    def tearDown(self) -> None:
        failed = self._did_fail()
        for sess in self._sessions:
            sess.close(failed=failed)
        self._sessions.clear()
        super().tearDown()

    def _did_fail(self) -> bool:
        outcome = getattr(self, "_outcome", None)
        if outcome is None:
            return False
        result = getattr(outcome, "result", None)
        if result is not None:
            for test, _ in getattr(result, "failures", []) + getattr(result, "errors", []):
                if test is self:
                    return True
        errors = getattr(outcome, "errors", None)
        if errors:
            for _, exc_info in errors:
                if exc_info is not None:
                    return True
        return False

    def assertNoPageErrors(self, sess: E2ESession) -> None:
        self.assertEqual(
            sess.logs.page_errors,
            [],
            f"Unexpected uncaught page errors: {sess.logs.page_errors}",
        )
