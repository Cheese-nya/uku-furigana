"""Tier 1 E2E Feature Coverage Tests (53 cases across F1–F10)."""

from __future__ import annotations

import json
import re
import unittest
import zipfile

from tests.e2e.harness import (
    BaseE2ETestCase,
    baseline_ready,
    e2e_meta,
    target_milestone,
)


class TestTier1Features(BaseE2ETestCase):
    """Tier 1: isolated primary feature verification for F1–F10 (53 tests)."""

    # =======================================================================
    # F1: Sidebar App Icon (R1) — 5 cases
    # =======================================================================

    @e2e_meta(1, "F1", "T1-F1-01")
    @target_milestone("M1")
    def test_t1_f1_01_sidebar_renders_app_icon_image_instead_of_fu_badge(self) -> None:
        sess = self.new_session("t1_f1_01", viewport=(1280, 800))
        page = sess.open()
        sidebar = page.locator('[data-testid="sidebar"]')
        sidebar.wait_for(state="visible")
        icon = sidebar.locator('[data-testid="app-brand-icon"]')
        self.assertEqual(icon.count(), 1, "Expected [data-testid='app-brand-icon'] in sidebar")
        self.assertTrue(icon.is_visible())
        info = icon.evaluate(
            """(el) => ({
                tag: el.tagName.toLowerCase(),
                src: el.getAttribute('src') || '',
                complete: Boolean(el.complete),
                naturalWidth: el.naturalWidth || 0,
                naturalHeight: el.naturalHeight || 0,
                rect: el.getBoundingClientRect().toJSON(),
                headerText: el.parentElement ? el.parentElement.innerText : '',
            })"""
        )
        self.assertEqual(info["tag"], "img")
        self.assertIn("logo.png", info["src"])
        self.assertTrue(info["complete"])
        self.assertGreater(info["naturalWidth"], 0)
        self.assertGreater(info["naturalHeight"], 0)
        self.assertGreaterEqual(info["rect"]["width"], 24)
        self.assertLessEqual(info["rect"]["width"], 36)
        self.assertNotIn("ふ", info["headerText"])
        self.assertNoPageErrors(sess)

    @e2e_meta(1, "F1", "T1-F1-02")
    @target_milestone("M1")
    def test_t1_f1_02_brand_title_preserved_in_zh_and_en(self) -> None:
        sess = self.new_session("t1_f1_02", viewport=(1280, 800))
        page = sess.open()
        title = page.locator('[data-testid="app-brand-title"]')
        icon = page.locator('[data-testid="app-brand-icon"]')
        self.assertTrue(icon.is_visible())
        self.assertEqual(title.inner_text().strip(), "浮く")
        sess.set_locale("en")
        self.assertEqual(title.inner_text().strip(), "Uku Furigana")
        self.assertTrue(icon.is_visible())
        self.assertNoPageErrors(sess)

    @e2e_meta(1, "F1", "T1-F1-03")
    @target_milestone("M1")
    def test_t1_f1_03_logo_png_network_response_is_200_image_png(self) -> None:
        sess = self.new_session("t1_f1_03", viewport=(1280, 800))
        logo_responses: list[tuple[int, str, str]] = []
        sess.page.on(
            "response",
            lambda r: logo_responses.append((r.status, r.headers.get("content-type", ""), r.url))
            if "logo.png" in r.url
            else None,
        )
        sess.open()
        icon = sess.page.locator('[data-testid="app-brand-icon"]')
        self.assertTrue(icon.is_visible())
        self.assertTrue(
            any(status == 200 and "image/png" in ctype for status, ctype, _ in logo_responses),
            f"Expected HTTP 200 image/png response for logo.png, got {logo_responses}",
        )
        self.assertNoPageErrors(sess)

    @e2e_meta(1, "F1", "T1-F1-04")
    @target_milestone("M1")
    def test_t1_f1_04_icon_visible_and_non_overlapping_in_light_and_dark_themes(self) -> None:
        sess = self.new_session("t1_f1_04", viewport=(1280, 800))
        page = sess.open()
        for mode in ("light", "dark"):
            sess.set_theme(mode)
            metrics = page.evaluate(
                """() => {
                    const icon = document.querySelector('[data-testid="app-brand-icon"]');
                    const title = document.querySelector('[data-testid="app-brand-title"]');
                    if (!icon || !title) return null;
                    const ir = icon.getBoundingClientRect();
                    const tr = title.getBoundingClientRect();
                    const cs = getComputedStyle(icon);
                    return {
                        opacity: parseFloat(cs.opacity || '0'),
                        ir: ir.toJSON(),
                        tr: tr.toJSON(),
                    };
                }"""
            )
            self.assertIsNotNone(metrics, f"Missing icon/title in {mode} theme")
            self.assertGreater(metrics["opacity"], 0.9)
            self.assertGreater(metrics["ir"]["width"], 0)
            self.assertLessEqual(metrics["ir"]["right"], metrics["tr"]["left"] + 1.0)
        self.assertNoPageErrors(sess)

    @e2e_meta(1, "F1", "T1-F1-05")
    @target_milestone("M1")
    def test_t1_f1_05_sidebar_icon_hides_in_reader_and_returns_on_back(self) -> None:
        sess = self.new_session("t1_f1_05", viewport=(1280, 800))
        page = sess.open()
        icon = page.locator('[data-testid="app-brand-icon"]')
        self.assertTrue(icon.is_visible())
        sess.open_book_in_reader(index=0)
        sidebar = page.locator('[data-testid="sidebar"]')
        self.assertEqual(sidebar.get_attribute("aria-hidden"), "true")
        pe = sidebar.evaluate("(el) => getComputedStyle(el).pointerEvents")
        self.assertEqual(pe, "none")
        page.locator('.reader-capsule button[aria-label="返回台本库"], .reader-capsule button[aria-label="Back to Script Library"]').click()
        page.locator('[data-testid="apple-books-shelf"]').wait_for(state="visible")
        self.assertIsNone(sidebar.get_attribute("aria-hidden"))
        self.assertTrue(icon.is_visible())
        self.assertNoPageErrors(sess)

    # =======================================================================
    # F2: OCR Settings UI Layout Fix (R2) — 6 cases
    # =======================================================================

    @e2e_meta(1, "F2", "T1-F2-01")
    @target_milestone("M1")
    def test_t1_f2_01_desktop_ocr_section_no_horizontal_overflow_with_apple_vision(self) -> None:
        sess = self.new_session("t1_f2_01", viewport=(1280, 800))
        sess.enable_desktop_status_mock(apple_vision_available=True)
        page = sess.open("?desktop=1")
        sess.open_reading_tools()
        page.locator('[role="radiogroup"][aria-label="识别引擎"], [role="tablist"][aria-label="识别引擎"], [aria-label="识别引擎"]').first.wait_for(state="visible")
        bounds = page.evaluate(
            """() => {
                const sheet = document.querySelector('.modal-sheet');
                const body = document.querySelector('.modal-body');
                return {
                    sheetScroll: sheet ? sheet.scrollWidth : -1,
                    sheetClient: sheet ? sheet.clientWidth : -1,
                    bodyScroll: body ? body.scrollWidth : -1,
                    bodyClient: body ? body.clientWidth : -1,
                };
            }"""
        )
        self.assertLessEqual(bounds["sheetScroll"], bounds["sheetClient"])
        self.assertLessEqual(bounds["bodyScroll"], bounds["bodyClient"])
        self.assertNoPageErrors(sess)

    @e2e_meta(1, "F2", "T1-F2-02")
    @target_milestone("M1")
    def test_t1_f2_02_all_ocr_labels_hints_options_and_switches_inside_modal_body(self) -> None:
        sess = self.new_session("t1_f2_02", viewport=(1280, 800))
        sess.enable_desktop_status_mock(apple_vision_available=True)
        page = sess.open("?desktop=1")
        sess.open_reading_tools()
        page.locator('[aria-label="识别引擎"]').wait_for(state="visible")
        report = page.evaluate(
            """() => {
                const body = document.querySelector('.modal-body');
                const br = body.getBoundingClientRect();
                const targets = [
                    ...Array.from(body.querySelectorAll('[aria-label="识别引擎"] [data-opt]')),
                    body.querySelector('button[role="switch"][aria-label*="过滤"]'),
                    body.querySelector('button[role="switch"][aria-label*="扫描"]'),
                    ...Array.from(body.querySelectorAll('*')).filter(el =>
                        el.childElementCount === 0 &&
                        /本地文字识别|识别引擎|自动过滤原文注音|扫描书页或截图|扫描版 PDF/.test(el.textContent || '')
                    ),
                ].filter(Boolean);
                return targets.map(el => {
                    el.scrollIntoView({ block: 'nearest' });
                    const r = el.getBoundingClientRect();
                    return {
                        text: (el.textContent || el.getAttribute('aria-label') || '').trim().slice(0, 40),
                        left: r.left,
                        right: r.right,
                        bodyLeft: br.left,
                        bodyRight: br.right,
                    };
                });
            }"""
        )
        self.assertGreaterEqual(len(report), 7)
        for item in report:
            self.assertGreaterEqual(item["left"], item["bodyLeft"] - 0.5, f"Left clipped: {item}")
            self.assertLessEqual(item["right"], item["bodyRight"] + 0.5, f"Right clipped: {item}")
        self.assertNoPageErrors(sess)

    @e2e_meta(1, "F2", "T1-F2-03")
    @baseline_ready
    def test_t1_f2_03_ocr_engine_selector_persists_to_local_storage(self) -> None:
        sess = self.new_session("t1_f2_03", viewport=(1280, 800))
        sess.enable_desktop_status_mock(apple_vision_available=True)
        page = sess.open("?desktop=1")
        sess.open_reading_tools()
        group = page.locator('[aria-label="识别引擎"]')
        group.wait_for(state="visible")
        for opt in ("ndlocr-lite", "apple-vision", "auto"):
            group.locator(f'[data-opt="{opt}"]').click()
            self.assertEqual(group.locator(f'[data-opt="{opt}"]').get_attribute("aria-selected"), "true")
            stored = sess.read_local_storage("uku_ocr_settings_v1")
            self.assertIsInstance(stored, dict)
            self.assertEqual(stored["engine"], opt)
        self.assertNoPageErrors(sess)

    @e2e_meta(1, "F2", "T1-F2-04")
    @baseline_ready
    def test_t1_f2_04_filter_ruby_and_auto_ocr_switches_persist_across_reload(self) -> None:
        sess = self.new_session("t1_f2_04", viewport=(1280, 800))
        page = sess.open()
        sess.open_reading_tools()
        sw_filter = page.locator('button[role="switch"][aria-label*="过滤"], button[role="switch"][aria-label*="Filter"]').first
        sw_auto = page.locator('button[role="switch"][aria-label*="扫描"], button[role="switch"][aria-label*="scanned"]').first
        self.assertEqual(sw_filter.get_attribute("aria-checked"), "true")
        self.assertEqual(sw_auto.get_attribute("aria-checked"), "true")
        sw_filter.click()
        sw_auto.click()
        self.assertEqual(sw_filter.get_attribute("aria-checked"), "false")
        self.assertEqual(sw_auto.get_attribute("aria-checked"), "false")
        sess.close_reading_tools()
        sess.reload()
        sess.open_reading_tools()
        self.assertEqual(sw_filter.get_attribute("aria-checked"), "false")
        self.assertEqual(sw_auto.get_attribute("aria-checked"), "false")
        self.assertNoPageErrors(sess)

    @e2e_meta(1, "F2", "T1-F2-05")
    @target_milestone("M1")
    def test_t1_f2_05_en_locale_ocr_settings_layout_no_clipping(self) -> None:
        sess = self.new_session("t1_f2_05", viewport=(1280, 800))
        sess.enable_desktop_status_mock(apple_vision_available=True)
        page = sess.open("?desktop=1")
        sess.set_locale("en")
        sess.open_reading_tools()
        page.locator('[aria-label="Recognition engine"]').wait_for(state="visible")
        report = page.evaluate(
            """() => {
                const body = document.querySelector('.modal-body');
                const br = body.getBoundingClientRect();
                const labels = [
                    'Local OCR', 'Recognition engine', 'Auto (prefer Apple Vision)',
                    'NDLOCR-Lite', 'Apple Vision', 'Filter source furigana automatically',
                    'Auto-run OCR on scanned PDFs',
                ];
                return labels.map(txt => {
                    const el = Array.from(body.querySelectorAll('*')).find(n => (n.textContent || '').trim() === txt);
                    if (!el) return { txt, missing: true };
                    el.scrollIntoView({ block: 'nearest' });
                    const r = el.getBoundingClientRect();
                    return { txt, left: r.left, right: r.right, bodyLeft: br.left, bodyRight: br.right };
                });
            }"""
        )
        for item in report:
            self.assertFalse(item.get("missing"), f"Missing EN label: {item}")
            self.assertGreaterEqual(item["left"], item["bodyLeft"] - 0.5, f"Clipped left: {item}")
            self.assertLessEqual(item["right"], item["bodyRight"] + 0.5, f"Clipped right: {item}")
        self.assertNoPageErrors(sess)

    @e2e_meta(1, "F2", "T1-F2-06")
    @target_milestone("M1")
    def test_t1_f2_06_llm_fields_and_dict_import_buttons_do_not_widen_modal_body(self) -> None:
        sess = self.new_session("t1_f2_06", viewport=(1280, 800))
        page = sess.open()
        sess.open_reading_tools()
        page.locator('[role="tablist"][aria-label="翻译引擎"] [data-opt="llm"], [aria-label="翻译引擎"] [data-opt="llm"]').first.click()
        page.wait_for_timeout(150)
        bounds = page.evaluate(
            """() => {
                const body = document.querySelector('.modal-body');
                const br = body.getBoundingClientRect();
                const buttons = Array.from(body.querySelectorAll('button')).map(b => {
                    const r = b.getBoundingClientRect();
                    return { text: (b.textContent || '').trim(), left: r.left, right: r.right };
                });
                return {
                    scrollWidth: body.scrollWidth,
                    clientWidth: body.clientWidth,
                    bodyLeft: br.left,
                    bodyRight: br.right,
                    buttons,
                };
            }"""
        )
        self.assertLessEqual(bounds["scrollWidth"], bounds["clientWidth"])
        for btn in bounds["buttons"]:
            if btn["right"] > 0:
                self.assertGreaterEqual(btn["left"], bounds["bodyLeft"] - 0.5, f"Button clipped left: {btn}")
                self.assertLessEqual(btn["right"], bounds["bodyRight"] + 0.5, f"Button clipped right: {btn}")
        self.assertNoPageErrors(sess)

    # =======================================================================
    # F3: Cross-Platform Binary Source Store (R3 prereq) — 5 cases
    # =======================================================================

    @e2e_meta(1, "F3", "T1-F3-01")
    @target_milestone("M2", "M3")
    def test_t1_f3_01_importing_pdf_persists_binary_source_across_reload(self) -> None:
        sess = self.new_session("t1_f3_01", viewport=(1280, 800))
        page = sess.open()
        sess.upload_library_files(self.fixtures.text_styled_pdf)
        sess.confirm_import_preview()
        sources = sess.inspect_idb_store("uku-book-sources", "sources")
        self.assertEqual(len(sources), 1)
        self.assertEqual(sources[0]["format"], "pdf")
        self.assertGreater(sources[0]["byteLength"], 1000)

        sess.reload()
        sess.open_book_in_reader("吾輩は猫である")
        page.locator("section canvas").first.wait_for(state="visible", timeout=15_000)
        self.assertEqual(page.locator('[data-testid="reader-script-canvas"]').count(), 0)
        self.assertNoPageErrors(sess)

    @e2e_meta(1, "F3", "T1-F3-02")
    @target_milestone("M2", "M3")
    def test_t1_f3_02_importing_epub_persists_binary_source_across_reload(self) -> None:
        sess = self.new_session("t1_f3_02", viewport=(1280, 800))
        page = sess.open()
        sess.upload_library_files(self.fixtures.styled_rich_epub)
        sess.confirm_import_preview()
        sources = sess.inspect_idb_store("uku-book-sources", "sources")
        self.assertEqual(len(sources), 1)
        self.assertEqual(sources[0]["format"], "epub")
        self.assertGreater(sources[0]["byteLength"], 1000)

        sess.reload()
        sess.open_book_in_reader("リッチ装飾EPUB原書")
        page.locator("section iframe").first.wait_for(state="visible", timeout=15_000)
        self.assertNoPageErrors(sess)

    @e2e_meta(1, "F3", "T1-F3-03")
    @target_milestone("M2")
    def test_t1_f3_03_deleting_book_removes_stored_source_binary(self) -> None:
        sess = self.new_session("t1_f3_03", viewport=(1280, 800))
        sess.open()
        sess.upload_library_files(self.fixtures.text_styled_pdf)
        sess.confirm_import_preview()
        self.assertEqual(len(sess.inspect_idb_store("uku-book-sources", "sources")), 1)
        sess.delete_book("吾輩は猫である")
        sess.wait_for_idb_count("uku-book-sources", "sources", 0)
        self.assertNoPageErrors(sess)

    @e2e_meta(1, "F3", "T1-F3-04")
    @target_milestone("M2")
    def test_t1_f3_04_duplicate_merge_preserves_single_source_binary_without_orphans(self) -> None:
        sess = self.new_session("t1_f3_04", viewport=(1280, 800))
        sess.open()
        sess.upload_library_files(self.fixtures.text_styled_pdf)
        sess.confirm_import_preview()
        first_sources = sess.inspect_idb_store("uku-book-sources", "sources")
        self.assertEqual(len(first_sources), 1)
        book_id = first_sources[0]["bookId"]

        sess.upload_library_files(self.fixtures.text_styled_pdf)
        sess.confirm_import_preview(duplicate_mode="merge")
        merged_sources = sess.inspect_idb_store("uku-book-sources", "sources")
        self.assertEqual(len(merged_sources), 1)
        self.assertEqual(merged_sources[0]["bookId"], book_id)
        self.assertNoPageErrors(sess)

    @e2e_meta(1, "F3", "T1-F3-05")
    @target_milestone("M2", "M3")
    def test_t1_f3_05_duplicate_keep_both_stores_independent_binaries_per_book_id(self) -> None:
        sess = self.new_session("t1_f3_05", viewport=(1280, 800))
        page = sess.open()
        sess.upload_library_files(self.fixtures.text_styled_pdf)
        sess.confirm_import_preview(title="Copy One PDF")
        sess.upload_library_files(self.fixtures.text_styled_pdf)
        sess.confirm_import_preview(duplicate_mode="keep-both", title="Copy Two PDF")
        sources = sess.inspect_idb_store("uku-book-sources", "sources")
        self.assertEqual(len(sources), 2)
        self.assertNotEqual(sources[0]["bookId"], sources[1]["bookId"])

        sess.delete_book("Copy Two PDF")
        remaining = sess.wait_for_idb_count("uku-book-sources", "sources", 1)
        self.assertEqual(len(remaining), 1)
        sess.open_book_in_reader("Copy One PDF")
        page.locator("section canvas").first.wait_for(state="visible", timeout=15_000)
        self.assertNoPageErrors(sess)

    # =======================================================================
    # F4: Per-Page OCR Cache Store (R4 prereq) — 5 cases
    # =======================================================================

    @e2e_meta(1, "F4", "T1-F4-01")
    @target_milestone("M2", "M4")
    def test_t1_f4_01_scanned_pdf_import_seeds_ocr_cache_for_reader_reuse(self) -> None:
        sess = self.new_session("t1_f4_01", viewport=(1280, 800))
        obs = sess.observe_ndlocr_requests()
        page = sess.open()
        sess.upload_library_files(self.fixtures.scanned_pdf, timeout_ms=120_000)
        sess.confirm_import_preview(timeout_ms=120_000)
        self.assertGreater(obs["all"], 0, "Expected scanned PDF import to invoke real NDLOCR-Lite")
        cached = sess.inspect_idb_store("uku-ocr-cache", "pages")
        page_keys = {e["pageKey"] for e in cached}
        self.assertTrue({"pdf:page:1", "pdf:page:2"}.issubset(page_keys), f"Missing pages in cache: {page_keys}")
        self.assertTrue(all(e["pageResult"].get("engineUsed") == "ndlocr-lite" for e in cached))
        for entry in cached:
            boxes = entry["pageResult"]["boxes"]
            rects = {(b["x"], b["y"], b["width"], b["height"]) for b in boxes}
            self.assertEqual(len(rects), len(boxes), f"Duplicate OCR lines on {entry['pageKey']}")
        all_text = " ".join(b.get("text", "") for e in cached for b in e["pageResult"].get("boxes", []))
        self.assertTrue(any(tok in all_text for tok in ("猫", "図書館", "吾輩")), f"Unexpected OCR text: {all_text!r}")

        ts_before = {e["pageKey"]: e["updatedAt"] for e in cached}
        manifest_before = obs["manifest"]

        sess.reload()
        sess.open_book_in_reader("scanned")
        page.locator("section canvas").first.wait_for(state="visible", timeout=15_000)
        page.locator("section ruby rt").first.wait_for(state="visible", timeout=30_000)
        self.assertEqual(obs["manifest"], manifest_before, "Reader should reuse cached OCR without re-initializing NDLOCR")
        cached_after = sess.inspect_idb_store("uku-ocr-cache", "pages")
        self.assertEqual({e["pageKey"]: e["updatedAt"] for e in cached_after}, ts_before)
        self.assertNoPageErrors(sess)

    @e2e_meta(1, "F4", "T1-F4-02")
    @target_milestone("M2", "M4")
    def test_t1_f4_02_hybrid_pdf_import_caches_ocr_only_for_scanned_pages(self) -> None:
        sess = self.new_session("t1_f4_02", viewport=(1280, 800))
        sess.open()
        sess.upload_library_files(self.fixtures.hybrid_pdf, timeout_ms=120_000)
        sess.confirm_import_preview(timeout_ms=120_000)
        cached = sess.inspect_idb_store("uku-ocr-cache", "pages")
        page_keys = {entry["pageKey"] for entry in cached}
        self.assertIn("pdf:page:2", page_keys)
        self.assertNotIn("pdf:page:1", page_keys)
        p2 = next(e for e in cached if e["pageKey"] == "pdf:page:2")
        self.assertEqual(p2["pageResult"].get("engineUsed"), "ndlocr-lite")
        p2_text = " ".join(b.get("text", "") for b in p2["pageResult"].get("boxes", []))
        self.assertTrue(any(tok in p2_text for tok in ("第二章", "スキャン", "図版", "図書館", "案内", "蔵書")), f"Unexpected p2 OCR text: {p2_text!r}")
        self.assertNoPageErrors(sess)

    @e2e_meta(1, "F4", "T1-F4-03")
    @target_milestone("M2", "M4")
    def test_t1_f4_03_manual_ocr_page_persists_to_cache_across_reload(self) -> None:
        sess = self.new_session("t1_f4_03", viewport=(1280, 800))
        obs = sess.observe_ndlocr_requests()
        page = sess.open()
        sess.upload_library_files(self.fixtures.mixed_image_epub)
        sess.confirm_import_preview()
        sess.open_book_in_reader("本文画像混合EPUB")
        page.locator("section iframe").first.wait_for(state="visible", timeout=15_000)
        self.assertEqual(len(sess.inspect_idb_store("uku-ocr-cache", "pages")), 0)

        sess.reader_ocr_page_button().first.click()
        page.get_by_test_id("original-ocr-box").first.wait_for(state="visible", timeout=120_000)
        self.assertGreater(obs["all"], 0, "Expected manual OCR Page to invoke real NDLOCR-Lite")
        cached = sess.inspect_idb_store("uku-ocr-cache", "pages")
        self.assertGreater(len(cached), 0)
        self.assertTrue(all(e["pageResult"].get("engineUsed") == "ndlocr-lite" for e in cached))
        ocr_text = " ".join(b.get("text", "") for e in cached for b in e["pageResult"].get("boxes", []))
        self.assertTrue(any(tok in ocr_text for tok in ("猫", "吾輩", "図書館", "案内")), f"Unexpected EPUB OCR text: {ocr_text!r}")

        manifest_before = obs["manifest"]
        ts_before = {e["pageKey"]: e["updatedAt"] for e in cached}
        sess.reload()
        sess.open_book_in_reader("本文画像混合EPUB")
        page.get_by_test_id("original-ocr-box").first.wait_for(state="visible", timeout=15_000)
        self.assertEqual(obs["manifest"], manifest_before)
        cached_after = sess.inspect_idb_store("uku-ocr-cache", "pages")
        self.assertEqual({e["pageKey"]: e["updatedAt"] for e in cached_after}, ts_before)
        self.assertNoPageErrors(sess)

    @e2e_meta(1, "F4", "T1-F4-04")
    @target_milestone("M2", "M4")
    def test_t1_f4_04_deleting_book_purges_ocr_cache_entries(self) -> None:
        sess = self.new_session("t1_f4_04", viewport=(1280, 800))
        sess.open()
        sess.upload_library_files(self.fixtures.scanned_pdf, timeout_ms=120_000)
        sess.confirm_import_preview(timeout_ms=120_000)
        self.assertEqual(len(sess.inspect_idb_store("uku-ocr-cache", "pages")), 2)
        sess.delete_book("scanned")
        sess.wait_for_idb_count("uku-ocr-cache", "pages", 0)
        self.assertNoPageErrors(sess)

    @e2e_meta(1, "F4", "T1-F4-05")
    @target_milestone("M2", "M4")
    def test_t1_f4_05_duplicate_merge_refreshes_ocr_cache_cleanly(self) -> None:
        sess = self.new_session("t1_f4_05", viewport=(1280, 800))
        page = sess.open()
        sess.upload_library_files(self.fixtures.scanned_pdf, timeout_ms=120_000)
        sess.confirm_import_preview(timeout_ms=120_000)
        first_cache = sess.inspect_idb_store("uku-ocr-cache", "pages")
        self.assertEqual(len(first_cache), 2)
        book_id = first_cache[0]["bookId"]
        ts_before = {e["pageKey"]: e["updatedAt"] for e in first_cache}

        sess.upload_library_files(self.fixtures.scanned_pdf, timeout_ms=120_000)
        sess.confirm_import_preview(duplicate_mode="merge", timeout_ms=120_000)
        merged_cache = sess.inspect_idb_store("uku-ocr-cache", "pages")
        self.assertEqual(len(merged_cache), 2)
        self.assertTrue(all(e["bookId"] == book_id for e in merged_cache))
        self.assertTrue(all(e["updatedAt"] >= ts_before.get(e["pageKey"], 0) for e in merged_cache))
        sess.open_book_in_reader("scanned")
        page.locator("section canvas").first.wait_for(state="visible", timeout=15_000)
        page.locator("section ruby rt").first.wait_for(state="visible", timeout=30_000)
        self.assertNoPageErrors(sess)

    # =======================================================================
    # F5: Original-Style PDF Reader (R3) — 6 cases
    # =======================================================================

    @e2e_meta(1, "F5", "T1-F5-01")
    @target_milestone("M3")
    def test_t1_f5_01_imported_pdf_renders_original_canvas_and_text_layer(self) -> None:
        sess = self.new_session("t1_f5_01", viewport=(1280, 800))
        page = sess.open()
        sess.upload_library_files(self.fixtures.text_styled_pdf)
        sess.confirm_import_preview()
        sess.open_book_in_reader("吾輩は猫である")
        metrics = sess.wait_for_pdf_ink()
        self.assertGreater(metrics["ink"], 20)
        page.get_by_test_id("pdf-page-1").locator(".uku-pdf-text-layer span", has_text="猫").first.wait_for(state="visible")
        self.assertEqual(page.get_by_test_id("reader-script-canvas").count(), 0)
        self.assertNoPageErrors(sess)

    @e2e_meta(1, "F5", "T1-F5-02")
    @target_milestone("M3")
    def test_t1_f5_02_multipage_pdf_navigation_updates_canvas_and_source_page_label(self) -> None:
        sess = self.new_session("t1_f5_02", viewport=(1280, 800))
        page = sess.open()
        sess.upload_library_files(self.fixtures.multipage_12_pdf)
        sess.confirm_import_preview()
        sess.open_book_in_reader("十二頁の長編PDF")
        page.locator("section canvas").first.wait_for(state="visible", timeout=15_000)

        sess.open_reader_toc("toc")
        jump_input = page.locator('[role="dialog"] input[placeholder*="页"], [role="dialog"] input[placeholder*="Page"]').first
        jump_input.fill("4")
        page.locator('[role="dialog"] button[type="submit"]').click()
        page.wait_for_timeout(400)
        capsule_text = page.locator(".reader-capsule").inner_text()
        self.assertTrue("4" in capsule_text, f"Expected page 4 indicator in capsule: {capsule_text!r}")
        self.assertNoPageErrors(sess)

    @e2e_meta(1, "F5", "T1-F5-03")
    @target_milestone("M3")
    def test_t1_f5_03_pdf_zoom_controls_resize_canvas_cleanly(self) -> None:
        sess = self.new_session("t1_f5_03", viewport=(1280, 800))
        page = sess.open()
        sess.upload_library_files(self.fixtures.text_styled_pdf)
        sess.confirm_import_preview()
        sess.open_book_in_reader("吾輩は猫である")
        canvas = page.locator("section canvas").first
        canvas.wait_for(state="visible", timeout=15_000)
        w1 = canvas.bounding_box()["width"]
        zoom_in = page.locator('button[aria-label*="放大"], button[aria-label*="Zoom in" i], button:has-text("+")').first
        zoom_in.click()
        page.wait_for_timeout(300)
        w2 = canvas.bounding_box()["width"]
        self.assertGreater(w2, w1)
        zoom_out = page.locator('button[aria-label*="缩小"], button[aria-label*="Zoom out" i], button:has-text("-")').first
        zoom_out.click()
        page.wait_for_timeout(300)
        w3 = canvas.bounding_box()["width"]
        self.assertLess(w3, w2)
        self.assertTrue(page.locator(".reader-capsule").is_visible())
        self.assertNoPageErrors(sess)

    @e2e_meta(1, "F5", "T1-F5-04")
    @target_milestone("M3")
    def test_t1_f5_04_furigana_annotation_and_ruby_toggle_on_original_pdf(self) -> None:
        sess = self.new_session("t1_f5_04", viewport=(1280, 800))
        page = sess.open()
        sess.wait_for_dictionary_ready()
        sess.upload_library_files(self.fixtures.text_styled_pdf)
        sess.confirm_import_preview()
        sess.open_book_in_reader("吾輩は猫である")
        readings = page.locator("section .uku-pdf-ruby-layer rt")
        readings.first.wait_for(state="visible", timeout=20_000)
        rt_count = readings.count()
        self.assertGreater(rt_count, 0)
        self.assertTrue(readings.evaluate_all(
            """nodes => nodes.every(rt => [rt, rt.closest('ruby')].every(
                el => getComputedStyle(el).backgroundColor === 'rgba(0, 0, 0, 0)'
            ))"""
        ))
        hira_sample = readings.first.inner_text()

        ruby_btn = page.locator('.reader-capsule button[aria-label="显示注音"], .reader-capsule button[aria-label="Show Ruby"]').first
        ruby_btn.click()
        page.wait_for_timeout(200)
        hidden_vis = page.evaluate(
            "() => Array.from(document.querySelectorAll('section ruby rt')).every(el => getComputedStyle(el).display === 'none' || getComputedStyle(el).visibility === 'hidden' || el.offsetHeight === 0)"
        )
        self.assertTrue(hidden_vis, "Expected ruby rt hidden when showRuby toggled off")
        ruby_btn.click()
        page.wait_for_timeout(200)

        sess.open_reader_typography()
        katakana_opt = page.locator('[role="dialog"] [data-opt="katakana"]').first
        katakana_opt.wait_for(state="visible")
        katakana_opt.click()
        page.wait_for_timeout(400)
        kata_sample = page.locator("section ruby rt").first.inner_text()
        self.assertNotEqual(kata_sample, hira_sample)
        self.assertRegex(kata_sample, r"[\u30A1-\u30F6]")
        self.assertNoPageErrors(sess)

    @e2e_meta(1, "F5", "T1-F5-05")
    @target_milestone("M3")
    def test_t1_f5_05_tap_to_lookup_opens_lookup_card_on_original_pdf(self) -> None:
        sess = self.new_session("t1_f5_05", viewport=(1280, 800))
        page = sess.open()
        sess.wait_for_dictionary_ready()
        sess.upload_library_files(self.fixtures.text_styled_pdf)
        sess.confirm_import_preview()
        sess.open_book_in_reader("吾輩は猫である")
        page.get_by_test_id("pdf-page-1").locator(".uku-pdf-text-layer span", has_text="吾輩").first.click()
        lookup = page.locator('[role="dialog"][aria-label="查词"], [role="dialog"][aria-label="Look up"]').first
        lookup.wait_for(state="visible", timeout=10_000)
        self.assertGreater(len(lookup.inner_text().strip()), 0)
        lookup.locator('button', has_text=re.compile(r"^(复制|Copy)$")).click()
        self.assertNoPageErrors(sess)

    @e2e_meta(1, "F5", "T1-F5-06")
    @target_milestone("M3")
    def test_t1_f5_06_toc_bookmarks_search_and_progress_sync_on_original_pdf(self) -> None:
        sess = self.new_session("t1_f5_06", viewport=(1280, 800))
        page = sess.open()
        sess.upload_library_files(self.fixtures.text_styled_pdf)
        sess.confirm_import_preview()
        sess.open_book_in_reader("吾輩は猫である")
        page.locator("section canvas").first.wait_for(state="visible", timeout=15_000)

        sess.open_reader_toc("toc")
        page.locator('[role="dialog"] button', has_text="第2章").first.click()
        page.wait_for_timeout(300)
        page.keyboard.press("b")
        page.wait_for_timeout(200)

        sess.open_reader_toc("search")
        search_input = page.locator('[role="dialog"] input[type="search"]').first
        search_input.fill("夕暮れ")
        page.wait_for_timeout(200)
        hits = page.locator('[role="dialog"] button', has_text="夕暮れ")
        hits.first.wait_for(state="visible")
        hits.first.click()
        page.wait_for_timeout(300)

        page.locator('.reader-capsule button[aria-label="返回台本库"], .reader-capsule button[aria-label="Back to Script Library"]').click()
        cover = page.locator('[data-testid="script-book-cover"][aria-label*="吾輩は猫である"]').first
        val = int(cover.locator('[role="progressbar"]').get_attribute("aria-valuenow") or "0")
        self.assertGreater(val, 0)
        self.assertNoPageErrors(sess)

    # =======================================================================
    # F6: Original-Style EPUB Reader (R3) — 6 cases
    # =======================================================================

    @e2e_meta(1, "F6", "T1-F6-01")
    @target_milestone("M3")
    def test_t1_f6_01_imported_epub_renders_in_sandboxed_iframe_with_css_and_images(self) -> None:
        sess = self.new_session("t1_f6_01", viewport=(1280, 800))
        page = sess.open()
        sess.upload_library_files(self.fixtures.styled_rich_epub)
        sess.confirm_import_preview()
        sess.open_book_in_reader("リッチ装飾EPUB原書")
        iframe = page.locator("section iframe").first
        iframe.wait_for(state="visible", timeout=15_000)
        sandbox = iframe.get_attribute("sandbox") or ""
        self.assertIn("allow-same-origin", sandbox)
        self.assertNotIn("allow-scripts", sandbox)
        self.assertEqual(page.locator('[data-testid="reader-script-canvas"]').count(), 0)

        frame = sess.reader_frame()
        self.assertIsNotNone(frame)
        info = frame.evaluate(
            """() => {
                const bg = getComputedStyle(document.body).backgroundColor;
                const h1 = document.querySelector('h1');
                const h1Color = h1 ? getComputedStyle(h1).color : '';
                const img = document.querySelector('img');
                return {
                    bg,
                    h1Color,
                    imgComplete: img ? img.complete : false,
                    imgWidth: img ? img.naturalWidth : 0,
                    imgSrc: img ? img.getAttribute('src') || '' : '',
                };
            }"""
        )
        self.assertIn("246", info["bg"])  # #f6efe2 -> rgb(246, 239, 226)
        self.assertIn("185", info["h1Color"])  # #b91c1c -> rgb(185, 28, 28)
        self.assertTrue(info["imgComplete"])
        self.assertGreater(info["imgWidth"], 0)
        self.assertNoPageErrors(sess)

    @e2e_meta(1, "F6", "T1-F6-02")
    @target_milestone("M3")
    def test_t1_f6_02_sandboxed_epub_iframe_blocks_xss_scripts(self) -> None:
        sess = self.new_session("t1_f6_02", viewport=(1280, 800))
        page = sess.open()
        sess.upload_library_files(self.fixtures.styled_rich_epub)
        sess.confirm_import_preview()
        sess.open_book_in_reader("リッチ装飾EPUB原書")
        iframe = page.locator("section iframe").first
        iframe.wait_for(state="visible", timeout=15_000)
        sandbox = iframe.get_attribute("sandbox") or ""
        self.assertNotIn("allow-scripts", sandbox)
        self.assertIsNone(page.evaluate("() => window.__xss"))
        frame = sess.reader_frame()
        self.assertIsNone(frame.evaluate("() => window.__xss"))
        self.assertNoPageErrors(sess)

    @e2e_meta(1, "F6", "T1-F6-03")
    @target_milestone("M3")
    def test_t1_f6_03_relative_css_and_media_paths_resolve_via_blob_urls(self) -> None:
        sess = self.new_session("t1_f6_03", viewport=(1280, 800))
        page = sess.open()
        sess.upload_library_files(self.fixtures.styled_rich_epub)
        sess.confirm_import_preview()
        sess.open_book_in_reader("リッチ装飾EPUB原書")
        iframe = page.locator("section iframe").first
        iframe.wait_for(state="visible", timeout=15_000)
        sess.open_reader_toc("toc")
        page.locator('[role="dialog"] button', has_text="第3章").first.click()
        sess.wait_for_epub_base_text("相対パスとSVG")
        frame = sess.reader_frame()
        frame.wait_for_function("""() => {
            const img = document.querySelector('img');
            return document.readyState === 'complete' && img?.complete && img.naturalWidth > 0;
        }""")
        res = frame.evaluate(
            """() => {
                const h1 = document.querySelector('h1');
                const img = document.querySelector('img');
                return {
                    color: h1 ? getComputedStyle(h1).color : '',
                    borderColor: h1 ? getComputedStyle(h1).borderBottomColor : '',
                    bodyBg: getComputedStyle(document.body).backgroundColor,
                    imgComplete: img ? img.complete : false,
                    imgWidth: img ? img.naturalWidth : 0,
                };
            }"""
        )
        self.assertIn("4, 120, 87", res["color"])       # ../Styles/sub.css .nested-accent (#047857)
        self.assertIn("246, 239, 226", res["bodyBg"])   # @import "./theme.css" (#f6efe2)
        self.assertIn("185, 28, 28", res["borderColor"])  # @import "./theme.css" (#b91c1c)
        self.assertTrue(res["imgComplete"])
        self.assertGreater(res["imgWidth"], 0)
        self.assertNoPageErrors(sess)

    @e2e_meta(1, "F6", "T1-F6-04")
    @target_milestone("M3")
    def test_t1_f6_04_furigana_ruby_annotation_and_lookup_card_inside_epub_iframe(self) -> None:
        sess = self.new_session("t1_f6_04", viewport=(1280, 800))
        page = sess.open()
        sess.wait_for_dictionary_ready()
        sess.upload_library_files(self.fixtures.styled_rich_epub)
        sess.confirm_import_preview()
        sess.open_book_in_reader("リッチ装飾EPUB原書")
        iframe = page.locator("section iframe").first
        iframe.wait_for(state="visible", timeout=15_000)
        frame = sess.reader_frame()
        frame.locator("ruby rt").first.wait_for(state="visible", timeout=20_000)
        self.assertGreater(frame.locator("ruby rt").count(), 0)
        frame.locator("ruby", has_text="図書館").first.click()
        lookup = page.locator('[role="dialog"][aria-label="查词"], [role="dialog"][aria-label="Look up"]').first
        lookup.wait_for(state="visible", timeout=10_000)
        self.assertNoPageErrors(sess)

    @e2e_meta(1, "F6", "T1-F6-05")
    @target_milestone("M3")
    def test_t1_f6_05_epub_spine_navigation_toc_bookmarks_search_and_progress(self) -> None:
        sess = self.new_session("t1_f6_05", viewport=(1280, 800))
        page = sess.open()
        sess.upload_library_files(self.fixtures.styled_rich_epub)
        sess.confirm_import_preview()
        sess.open_book_in_reader("リッチ装飾EPUB原書")
        iframe = page.locator("section iframe").first
        iframe.wait_for(state="visible", timeout=15_000)

        sess.open_reader_toc("toc")
        page.locator('[role="dialog"] button', has_text="第2章").first.click()
        sess.wait_for_epub_base_text("銀河鉄道の夜")

        page.keyboard.press("b")
        page.wait_for_timeout(200)
        sess.open_reader_toc("search")
        page.locator('[role="dialog"] input[type="search"]').first.fill("図書館")
        page.wait_for_timeout(200)
        self.assertGreater(page.locator('[role="dialog"] button', has_text="図書館").count(), 0)

        page.keyboard.press("Escape")
        page.get_by_role("button", name="返回台本库", exact=True).click()
        cover = page.locator('[data-testid="script-book-cover"][aria-label*="リッチ装飾EPUB原書"]').first
        val = int(cover.locator('[role="progressbar"]').get_attribute("aria-valuenow") or "0")
        self.assertGreater(val, 0)
        self.assertNoPageErrors(sess)

    @e2e_meta(1, "F6", "T1-F6-06")
    @target_milestone("M3")
    def test_t1_f6_06_epub_bilingual_and_reader_themes(self) -> None:
        sess = self.new_session("t1_f6_06", viewport=(1280, 800))
        sess.enable_microsoft_translate_mock("我是猫")
        page = sess.open()
        sess.wait_for_dictionary_ready()
        sess.upload_library_files(self.fixtures.styled_rich_epub)
        sess.confirm_import_preview()
        sess.open_book_in_reader("リッチ装飾EPUB原書")
        iframe = page.locator("section iframe").first
        iframe.wait_for(state="visible", timeout=15_000)

        sess.open_reader_typography()
        page.locator('[role="dialog"] [data-opt="night"]').click()
        page.wait_for_timeout(200)
        self.assertEqual(page.locator("section[data-reader-theme]").get_attribute("data-reader-theme"), "night")
        page.locator('[role="dialog"] [data-opt="sepia"]').click()
        page.wait_for_timeout(200)
        self.assertEqual(page.locator("section[data-reader-theme]").get_attribute("data-reader-theme"), "sepia")
        bilingual_sw = page.locator('[role="dialog"] button[role="switch"][aria-label*="对照"], [role="dialog"] button[role="switch"][aria-label*="Bilingual"]').first
        bilingual_sw.wait_for(state="visible")
        bilingual_sw.click()
        self.assertEqual(bilingual_sw.get_attribute("aria-checked"), "true")
        page.keyboard.press("Escape")
        page.wait_for_function(
            """() => {
                const s = document.querySelector('section')?.innerText || '';
                const f = document.querySelector('section iframe')?.contentDocument?.body?.innerText || '';
                return s.includes('我是猫') || f.includes('我是猫');
            }""",
            timeout=15_000,
        )
        self.assertNoPageErrors(sess)

    # =======================================================================
    # F7: Legacy Reader Fallback & View Mode Compatibility (R3) — 5 cases
    # =======================================================================

    @e2e_meta(1, "F7", "T1-F7-01")
    @baseline_ready
    def test_t1_f7_01_starter_and_txt_books_open_in_reflow_reader_line_view(self) -> None:
        sess = self.new_session("t1_f7_01", viewport=(1280, 800))
        page = sess.open()
        sess.wait_for_dictionary_ready()
        sess.open_book_in_reader("夢十夜")
        canvas = page.locator('[data-testid="reader-script-canvas"]')
        canvas.wait_for(state="visible", timeout=15_000)
        self.assertGreater(canvas.locator("[data-line]").count(), 0)
        canvas.locator("ruby rt").first.wait_for(state="visible", timeout=15_000)
        self.assertTrue(page.locator(".reader-capsule").is_visible())
        self.assertNoPageErrors(sess)

    @e2e_meta(1, "F7", "T1-F7-02")
    @target_milestone("M3")
    def test_t1_f7_02_legacy_pdf_and_epub_without_source_binary_fall_back_gracefully(self) -> None:
        sess = self.new_session("t1_f7_02", viewport=(1280, 800))
        page = sess.open()
        sess.seed_legacy_book_in_library(
            book_id="book:legacy-pdf-no-blob",
            title="Legacy PDF Book",
            fmt="pdf",
            content="吾輩は猫である。\n図書館で本を読みました。",
        )
        sess.reload()
        sess.open_book_in_reader("Legacy PDF Book")
        canvas = page.locator('[data-testid="reader-script-canvas"]')
        canvas.wait_for(state="visible", timeout=15_000)
        page.get_by_test_id("reader-legacy-fallback-notice").wait_for(state="visible")
        self.assertIn("吾輩は猫である", sess.extract_reader_base_text())
        self.assertNoPageErrors(sess)

    @e2e_meta(1, "F7", "T1-F7-03")
    @target_milestone("M3")
    def test_t1_f7_03_user_can_toggle_between_original_view_and_reflow_view(self) -> None:
        sess = self.new_session("t1_f7_03", viewport=(1280, 800))
        page = sess.open()
        sess.upload_library_files(self.fixtures.text_styled_pdf)
        sess.confirm_import_preview()
        sess.open_book_in_reader("吾輩は猫である")
        page.locator("section canvas").first.wait_for(state="visible", timeout=15_000)

        toggle = page.locator('button:has-text("重排"), button:has-text("Reflow"), button[aria-label*="重排"], button[aria-label*="Reflow" i]').first
        toggle.click()
        page.locator('[data-testid="reader-script-canvas"]').wait_for(state="visible", timeout=10_000)
        back = page.locator('button:has-text("原版"), button:has-text("原书"), button:has-text("Original"), button[aria-label*="Original" i]').first
        back.click()
        page.locator("section canvas").first.wait_for(state="visible", timeout=10_000)
        self.assertNoPageErrors(sess)

    @e2e_meta(1, "F7", "T1-F7-04")
    @baseline_ready
    def test_t1_f7_04_reflow_typography_controls_writing_mode_font_size_theme(self) -> None:
        sess = self.new_session("t1_f7_04", viewport=(1280, 800))
        page = sess.open()
        sess.open_book_in_reader("夢十夜")
        canvas = page.locator('[data-testid="reader-script-canvas"]')
        canvas.wait_for(state="visible")
        sess.open_reader_typography()
        page.locator('[data-testid="reader-writing-mode-toggle"] [data-opt="vertical"]').click()
        page.locator('[role="dialog"] [data-opt="paper"]').click()
        slider = page.locator('[data-testid="font-size-slider"]')
        slider.fill("32")
        slider.dispatch_event("change")
        page.keyboard.press("Escape")
        page.wait_for_timeout(150)

        self.assertEqual(canvas.get_attribute("data-writing-mode"), "vertical")
        self.assertEqual(page.locator("section[data-reader-theme]").get_attribute("data-reader-theme"), "paper")
        fs = canvas.evaluate("(el) => getComputedStyle(el).fontSize")
        self.assertEqual(fs, "32px")
        self.assertNoPageErrors(sess)

    @e2e_meta(1, "F7", "T1-F7-05")
    @baseline_ready
    def test_t1_f7_05_degraded_dict_fallback_renders_plain_lines_without_blank_screen(self) -> None:
        sess = self.new_session("t1_f7_05", viewport=(1280, 800))
        # Fail dict shard requests so dictionary runs in degraded/fallback mode
        blocked = []

        def fail_dictionary(route):
            blocked.append(route.request.url)
            route.abort("failed")

        sess.context.route("**/dict/**", fail_dictionary)
        page = sess.open()
        sess.open_book_in_reader("夢十夜")
        canvas = page.locator('[data-testid="reader-script-canvas"]')
        canvas.wait_for(state="visible", timeout=15_000)
        self.assertTrue(blocked, "The browser must have attempted to load the blocked dictionary")
        self.assertIn("こんな夢を見た", sess.extract_reader_base_text())
        self.assertNoPageErrors(sess)

    # =======================================================================
    # F8: Workbench, Batch Processing & Export Preservation (R3) — 5 cases
    # =======================================================================

    @e2e_meta(1, "F8", "T1-F8-01")
    @baseline_ready
    def test_t1_f8_01_workbench_edit_ruby_correction_and_save_to_library(self) -> None:
        sess = self.new_session("t1_f8_01", viewport=(1280, 800))
        page = sess.open()
        sess.wait_for_dictionary_ready()
        title_input = page.locator('input[placeholder*="台本标题"], input[placeholder*="Script title"]').first
        title_input.fill("E2E台本テスト")
        textarea = page.locator("section textarea").first
        textarea.fill("小日向は図書館で本を読む。")
        preview = page.locator('[data-testid="preview-card"]')
        page.wait_for_function(
            """() => {
                const el = document.querySelector('[data-testid="preview-card"]');
                return Boolean(el && el.innerText.includes('図書館') && !el.innerText.includes('正在注音') && el.querySelectorAll('ruby rt').length > 0);
            }""",
            timeout=15_000,
        )

        preview.locator('[id^="ruby-token-"]').first.click()
        modal = page.locator('[data-correction-scope]')
        modal.wait_for(state="visible")
        modal.locator('input').fill("こひなた")
        modal.locator('button', has_text=re.compile(r"^(应用|Apply)$")).click()
        modal.wait_for(state="detached")
        page.wait_for_function(
            "() => (document.querySelector('[data-testid=\"preview-card\"]')?.innerText || '').includes('こひなた')",
            timeout=15_000,
        )

        page.locator('[data-testid="workbench-export-submit-btn"]').click()
        page.locator('[role="dialog"] button', has_text=re.compile(r"^(存入台本库|Save to Script Library)$")).click()
        page.locator('[role="status"]').first.wait_for(state="visible")
        sess.nav_tab("library")
        self.assertGreater(page.locator('[data-testid="script-book-cover"][aria-label*="E2E台本テスト"]').count(), 0)
        self.assertNoPageErrors(sess)

    @e2e_meta(1, "F8", "T1-F8-02")
    @baseline_ready
    def test_t1_f8_02_workbench_single_file_export_txt_srt_docx(self) -> None:
        sess = self.new_session("t1_f8_02", viewport=(1280, 800), disable_file_picker=True)
        page = sess.open()
        sess.wait_for_dictionary_ready()
        page.locator('input[placeholder*="台本标题"], input[placeholder*="Script title"]').first.fill("ExportCheck")
        page.locator("section textarea").first.fill("吾輩は猫である。\n図書館で本を読む。")
        page.wait_for_function(
            "() => (document.querySelector('[data-testid=\"preview-card\"]')?.innerText || '').includes('吾輩') && document.querySelectorAll('[data-testid=\"preview-card\"] ruby rt').length > 0",
            timeout=15_000,
        )

        for fmt in ("txt", "srt", "docx"):
            page.locator('[data-testid="workbench-export-submit-btn"]').click()
            with page.expect_download(timeout=20_000) as dl_info:
                page.locator(f'[data-testid="export-format-option-{fmt}"]').click()
            dl = dl_info.value
            self.assertTrue(dl.suggested_filename.lower().endswith(f".{fmt}"))
            dest = sess.download_dir / dl.suggested_filename
            dl.save_as(str(dest))
            self.assertGreater(dest.stat().st_size, 10)
            done_btn = page.locator('[role="dialog"][aria-modal="true"] button', has_text=re.compile(r"^(完成|Done)$"))
            done_btn.wait_for(state="visible", timeout=15_000)
            done_btn.click()
            page.locator('[role="dialog"][aria-modal="true"]').wait_for(state="detached")
        self.assertNoPageErrors(sess)

    @e2e_meta(1, "F8", "T1-F8-03")
    @baseline_ready
    def test_t1_f8_03_workbench_import_pdf_retains_text_editing_and_ruby_stats(self) -> None:
        sess = self.new_session("t1_f8_03", viewport=(1280, 800))
        page = sess.open()
        sess.wait_for_dictionary_ready()
        page.locator('section input[type="file"][multiple]').first.set_input_files(str(self.fixtures.text_styled_pdf))
        page.wait_for_function(
            "() => (document.querySelector('section textarea')?.value || '').includes('吾輩は猫である')",
            timeout=20_000,
        )
        preview = page.locator('[data-testid="preview-card"]')
        preview.locator("ruby rt").first.wait_for(state="visible", timeout=15_000)
        self.assertRegex(preview.inner_text(), r"自动|Auto")
        self.assertNoPageErrors(sess)

    @e2e_meta(1, "F8", "T1-F8-04")
    @baseline_ready
    def test_t1_f8_04_batch_processing_from_library_exports_txt_and_epub(self) -> None:
        sess = self.new_session("t1_f8_04", viewport=(1280, 800), disable_file_picker=True)
        page = sess.open()
        sess.wait_for_dictionary_ready()
        sess.nav_tab("batch_files")
        page.locator('button', has_text=re.compile(r"^(从台本库添加|Add from Library)$")).first.click()
        dlg = page.locator('[role="dialog"][aria-modal="true"]')
        dlg.wait_for(state="visible")
        dlg.locator('ul button', has_text="夢十夜").first.click()
        dlg.locator('button', has_text=re.compile(r"^(添加所选|Add Selected)$")).click()
        dlg.wait_for(state="detached")

        page.locator('button', has_text=re.compile(r"^(全部导出|Export All)$")).click()
        with page.expect_download(timeout=30_000) as dl_info:
            page.locator('[role="dialog"] button', has_text=".TXT").click()
        dl = dl_info.value
        dest_txt = sess.download_dir / dl.suggested_filename
        dl.save_as(str(dest_txt))
        self.assertTrue(dl.suggested_filename.lower().endswith(".txt"))
        self.assertGreater(dest_txt.stat().st_size, 10)
        self.assertIn("こんな夢(ゆめ)を見(み)た", dest_txt.read_text(encoding="utf-8"))
        done_modal = page.locator('[role="dialog"][aria-modal="true"]')
        done_modal.wait_for(state="visible", timeout=20_000)
        self.assertRegex(done_modal.inner_text(), r"完成|Batch Processing Finished")
        done_modal.locator('button', has_text=re.compile(r"^(确定|OK)$")).click()

        # Reload to reset in-memory batch queue, then export .EPUB from library
        sess.reload()
        sess.wait_for_dictionary_ready()
        sess.nav_tab("batch_files")
        page.locator('button', has_text=re.compile(r"^(从台本库添加|Add from Library)$")).first.click()
        dlg2 = page.locator('[role="dialog"][aria-modal="true"]')
        dlg2.wait_for(state="visible")
        dlg2.locator('ul button', has_text="夢十夜").first.click()
        dlg2.locator('button', has_text=re.compile(r"^(添加所选|Add Selected)$")).click()
        dlg2.wait_for(state="detached")

        page.locator('button', has_text=re.compile(r"^(全部导出|Export All)$")).click()
        with page.expect_download(timeout=30_000) as epub_dl_info:
            page.locator('[role="dialog"] button', has_text=".EPUB").click()
        epub_dl = epub_dl_info.value
        dest_epub = sess.download_dir / epub_dl.suggested_filename
        epub_dl.save_as(str(dest_epub))
        self.assertTrue(epub_dl.suggested_filename.lower().endswith(".epub"))
        self.assertGreater(dest_epub.stat().st_size, 100)
        with zipfile.ZipFile(dest_epub, "r") as zf:
            self.assertEqual(zf.read("mimetype"), b"application/epub+zip")
            self.assertIn("META-INF/container.xml", zf.namelist())
            xhtml_bodies = [
                zf.read(n).decode("utf-8", errors="replace")
                for n in zf.namelist()
                if n.endswith((".xhtml", ".html"))
            ]
            self.assertTrue(any("<ruby>" in body for body in xhtml_bodies), "Exported EPUB missing <ruby> annotations")
        self.assertNoPageErrors(sess)

    @e2e_meta(1, "F8", "T1-F8-05")
    @baseline_ready
    def test_t1_f8_05_workbench_search_and_reading_history_undo(self) -> None:
        sess = self.new_session("t1_f8_05", viewport=(1280, 800))
        page = sess.open()
        sess.wait_for_dictionary_ready()
        sess.open_book_context_menu("夢十夜")
        page.locator('[role="dialog"] button', has_text=re.compile(r"^(在工作台打开|Open in Workbench)$")).click()
        preview = page.locator('[data-testid="preview-card"]')
        preview.locator("ruby rt").first.wait_for(state="visible", timeout=15_000)

        page.locator('[data-testid="workbench-search-btn"]').click()
        search_input = preview.locator('input[placeholder*="原文"], input[placeholder*="Search"]').first
        search_input.fill("腕組")
        page.wait_for_timeout(300)
        self.assertRegex(preview.inner_text(), r"1\s*/\s*\d+|Match 1 of")

        # Edit first kanji token then undo via Reading History
        preview.locator('[id^="ruby-token-"]').first.click()
        modal = page.locator('[data-correction-scope]')
        modal.wait_for(state="visible")
        modal.locator("input").fill("てすと")
        modal.locator('button', has_text=re.compile(r"^(应用|Apply)$")).click()
        modal.wait_for(state="detached")
        page.wait_for_function(
            "() => (document.querySelector('[data-testid=\"preview-card\"]')?.innerText || '').includes('てすと')",
            timeout=15_000,
        )

        page.locator('[data-testid="workbench-history-btn"]').click()
        hist_modal = page.locator('[role="dialog"][aria-modal="true"]')
        hist_modal.wait_for(state="visible")
        hist_modal.locator('button', has_text=re.compile(r"撤销|Undo")).first.click()
        page.keyboard.press("Escape")
        page.wait_for_function(
            "() => !(document.querySelector('[data-testid=\"preview-card\"]')?.innerText || '').includes('てすと')",
            timeout=15_000,
        )
        self.assertNoPageErrors(sess)

    # =======================================================================
    # F9: OCR Overlay on Original PDF Pages (R4) — 5 cases
    # =======================================================================

    @e2e_meta(1, "F9", "T1-F9-01")
    @target_milestone("M4")
    def test_t1_f9_01_scanned_pdf_auto_runs_ocr_and_layers_ruby_over_canvas(self) -> None:
        sess = self.new_session("t1_f9_01", viewport=(1280, 800))
        page = sess.open()
        sess.wait_for_dictionary_ready()
        sess.upload_library_files(self.fixtures.scanned_pdf, timeout_ms=120_000)
        sess.confirm_import_preview(timeout_ms=120_000)
        sess.open_book_in_reader("scanned")
        page.locator("section canvas").first.wait_for(state="visible", timeout=15_000)
        page.locator("section ruby rt").first.wait_for(state="visible", timeout=120_000)
        self.assertEqual(page.locator('[data-testid="reader-script-canvas"]').count(), 0)
        self.assertGreater(page.locator("section ruby rt").count(), 0)
        base_text = sess.extract_reader_base_text()
        self.assertTrue(any(tok in base_text for tok in ("猫", "図書館", "吾輩")), f"Expected real recognized Japanese in overlay, got {base_text!r}")
        self.assertNoPageErrors(sess)

    @e2e_meta(1, "F9", "T1-F9-02")
    @target_milestone("M4")
    def test_t1_f9_02_manual_ocr_page_button_runs_ocr_on_pdf_page(self) -> None:
        sess = self.new_session("t1_f9_02", viewport=(1280, 800))
        page = sess.open()
        sess.wait_for_dictionary_ready()
        sess.open_reading_tools()
        page.locator('button[role="switch"][aria-label*="扫描"], button[role="switch"][aria-label*="scanned"]').first.click()
        sess.close_reading_tools()

        # Use hybrid.pdf (page 1 embedded text, page 2 scanned image) since autoOcrScannedPdf=False rejects pure scanned PDFs
        sess.upload_library_files(self.fixtures.hybrid_pdf, timeout_ms=45_000)
        sess.confirm_import_preview()
        sess.open_book_in_reader("ハイブリッド原書PDF")
        page.locator("section canvas").first.wait_for(state="visible", timeout=15_000)
        page.keyboard.press("ArrowRight")
        page.locator('[data-testid="reader-ocr-page"][data-page-key="pdf:page:2"]').wait_for(state="visible", timeout=10_000)
        self.assertEqual(len(sess.inspect_idb_store("uku-ocr-cache", "pages")), 0)

        page.get_by_test_id("reader-ocr-page").click()
        overlay = page.get_by_test_id("pdf-page-2").get_by_test_id("original-ocr-overlay")
        overlay.locator("ruby rt").first.wait_for(state="visible", timeout=120_000)
        base_text = overlay.inner_text()
        self.assertTrue(any(tok in base_text for tok in ("第二章", "スキャン", "図版", "図書館", "案内", "蔵書")), f"Expected page 2 OCR text, got {base_text!r}")
        cached = sess.inspect_idb_store("uku-ocr-cache", "pages")
        self.assertTrue(any(e["pageKey"] == "pdf:page:2" and e["pageResult"].get("engineUsed") == "ndlocr-lite" for e in cached))
        self.assertNoPageErrors(sess)

    @e2e_meta(1, "F9", "T1-F9-03")
    @target_milestone("M4")
    def test_t1_f9_03_tapping_word_in_pdf_ocr_overlay_opens_lookup_card(self) -> None:
        sess = self.new_session("t1_f9_03", viewport=(1280, 800))
        page = sess.open()
        sess.wait_for_dictionary_ready()
        sess.upload_library_files(self.fixtures.scanned_pdf, timeout_ms=120_000)
        sess.confirm_import_preview(timeout_ms=120_000)
        sess.open_book_in_reader("scanned")
        sess.click_first_reader_ruby(timeout_ms=120_000)
        lookup = page.locator('[role="dialog"][aria-label="查词"], [role="dialog"][aria-label="Look up"]').first
        lookup.wait_for(state="visible", timeout=10_000)
        self.assertGreater(len(lookup.inner_text().strip()), 0)
        self.assertNoPageErrors(sess)

    @e2e_meta(1, "F9", "T1-F9-04")
    @target_milestone("M4")
    def test_t1_f9_04_text_selection_and_bilingual_caption_on_pdf_ocr_overlay(self) -> None:
        sess = self.new_session("t1_f9_04", viewport=(1280, 800))
        sess.enable_microsoft_translate_mock("我是猫")
        page = sess.open()
        sess.wait_for_dictionary_ready()
        sess.upload_library_files(self.fixtures.scanned_pdf, timeout_ms=120_000)
        sess.confirm_import_preview(timeout_ms=120_000)
        sess.open_book_in_reader("scanned")
        page.locator("section ruby").first.wait_for(state="visible", timeout=120_000)
        user_sel = page.locator("section ruby").first.evaluate("(el) => getComputedStyle(el).userSelect")
        self.assertNotEqual(user_sel, "none")

        sess.open_reader_typography()
        sw = page.locator('[role="dialog"] button[role="switch"][aria-label*="对照"], [role="dialog"] button[role="switch"][aria-label*="Bilingual"]').first
        sw.wait_for(state="visible")
        sw.click()
        self.assertEqual(sw.get_attribute("aria-checked"), "true")
        page.keyboard.press("Escape")
        page.wait_for_function(
            "() => (document.querySelector('section')?.innerText || '').includes('我是猫')",
            timeout=15_000,
        )
        self.assertNoPageErrors(sess)

    @e2e_meta(1, "F9", "T1-F9-05")
    @target_milestone("M4")
    def test_t1_f9_05_pdf_ocr_overlay_respects_show_ruby_and_ruby_type(self) -> None:
        sess = self.new_session("t1_f9_05", viewport=(1280, 800))
        page = sess.open()
        sess.wait_for_dictionary_ready()
        sess.upload_library_files(self.fixtures.scanned_pdf, timeout_ms=120_000)
        sess.confirm_import_preview(timeout_ms=120_000)
        sess.open_book_in_reader("scanned")
        page.locator("section ruby rt").first.wait_for(state="visible", timeout=120_000)
        hira = page.locator("section ruby rt").first.inner_text()

        ruby_btn = page.locator('.reader-capsule button[aria-label="显示注音"], .reader-capsule button[aria-label="Show Ruby"]').first
        ruby_btn.click()
        sess.assert_rt_visibility(visible=False)
        ruby_btn.click()
        sess.assert_rt_visibility(visible=True)

        sess.open_reader_typography()
        opt = page.locator('[role="dialog"] [data-opt="katakana"]').first
        opt.wait_for(state="visible")
        opt.click()
        page.wait_for_timeout(300)
        kata = page.locator("section ruby rt").first.inner_text()
        self.assertNotEqual(kata, hira)
        self.assertRegex(kata, r"[\u30A1-\u30F6]")
        self.assertNoPageErrors(sess)

    # =======================================================================
    # F10: OCR Overlay on Original EPUB Pages (R4) — 5 cases
    # =======================================================================

    @e2e_meta(1, "F10", "T1-F10-01")
    @target_milestone("M4")
    def test_t1_f10_01_scanned_image_epub_triggers_ocr_overlay_over_original_img(self) -> None:
        sess = self.new_session("t1_f10_01", viewport=(1280, 800))
        page = sess.open()
        sess.wait_for_dictionary_ready()
        sess.upload_library_files(self.fixtures.scanned_image_epub, timeout_ms=30_000)
        sess.confirm_import_preview()
        sess.open_book_in_reader("スキャン画像版EPUB")
        iframe = page.locator("section iframe").first
        iframe.wait_for(state="visible", timeout=15_000)
        page.wait_for_function(
            "() => document.querySelectorAll('section ruby rt').length > 0 || (document.querySelector('section iframe')?.contentDocument?.querySelectorAll('ruby rt').length || 0) > 0",
            timeout=120_000,
        )
        base_text = sess.extract_reader_base_text()
        self.assertTrue(any(tok in base_text for tok in ("吾輩", "猫", "図書館")), f"Expected EPUB OCR text, got {base_text!r}")
        cached = sess.inspect_idb_store("uku-ocr-cache", "pages")
        self.assertTrue(any(e["pageResult"].get("engineUsed") == "ndlocr-lite" for e in cached))
        self.assertNoPageErrors(sess)

    @e2e_meta(1, "F10", "T1-F10-02")
    @target_milestone("M4")
    def test_t1_f10_02_manual_ocr_page_recognizes_embedded_image_in_mixed_epub(self) -> None:
        sess = self.new_session("t1_f10_02", viewport=(1280, 800))
        page = sess.open()
        sess.wait_for_dictionary_ready()
        sess.upload_library_files(self.fixtures.mixed_image_epub)
        sess.confirm_import_preview()
        sess.open_book_in_reader("本文画像混合EPUB")
        page.locator("section iframe").first.wait_for(state="visible", timeout=15_000)
        self.assertEqual(len(sess.inspect_idb_store("uku-ocr-cache", "pages")), 0)

        page.get_by_test_id("reader-ocr-page").click()
        overlay = page.get_by_test_id("original-ocr-overlay")
        overlay.get_by_test_id("original-ocr-box").first.wait_for(state="visible", timeout=120_000)
        reading = overlay.locator("rt").first
        reading.wait_for(state="visible", timeout=15_000)
        geometry = reading.evaluate("""el => ({
            background: getComputedStyle(el).backgroundColor,
            annotationBottom: el.getBoundingClientRect().bottom,
            textTop: el.closest('[data-testid=original-ocr-box]').getBoundingClientRect().top,
        })""")
        self.assertEqual(geometry["background"], "rgba(0, 0, 0, 0)")
        self.assertLessEqual(geometry["annotationBottom"], geometry["textTop"])
        cached = sess.inspect_idb_store("uku-ocr-cache", "pages")
        self.assertGreater(len(cached), 0)
        self.assertTrue(all(e["pageResult"].get("engineUsed") == "ndlocr-lite" for e in cached))
        ocr_text = " ".join(b.get("text", "") for e in cached for b in e["pageResult"].get("boxes", []))
        self.assertTrue(any(tok in ocr_text for tok in ("吾輩", "猫", "図書館", "案内板")), f"Expected sign.png OCR text, got {ocr_text!r}")
        query = next(word for word in ("吾輩", "猫", "図書館", "案内板") if word in ocr_text)
        sess.open_reader_toc("search")
        page.locator('[role="dialog"] input[type="search"]').fill(query)
        page.locator('[role="dialog"] button', has_text="本地识别").first.click()
        overlay.locator(".uku-ocr-search-hit").first.wait_for(state="visible")
        self.assertNoPageErrors(sess)

    @e2e_meta(1, "F10", "T1-F10-03")
    @target_milestone("M4")
    def test_t1_f10_03_tap_to_lookup_on_epub_ocr_overlay_tokens(self) -> None:
        sess = self.new_session("t1_f10_03", viewport=(1280, 800))
        page = sess.open()
        sess.wait_for_dictionary_ready()
        sess.upload_library_files(self.fixtures.scanned_image_epub, timeout_ms=30_000)
        sess.confirm_import_preview()
        sess.open_book_in_reader("スキャン画像版EPUB")
        sess.click_first_reader_ruby(timeout_ms=120_000)
        lookup = page.locator('[role="dialog"][aria-label="查词"], [role="dialog"][aria-label="Look up"]').first
        lookup.wait_for(state="visible", timeout=10_000)
        self.assertGreater(len(lookup.inner_text().strip()), 0)
        self.assertNoPageErrors(sess)

    @e2e_meta(1, "F10", "T1-F10-04")
    @target_milestone("M4")
    def test_t1_f10_04_bilingual_and_show_ruby_apply_to_epub_ocr_overlay(self) -> None:
        sess = self.new_session("t1_f10_04", viewport=(1280, 800))
        sess.enable_microsoft_translate_mock("我是猫")
        page = sess.open()
        sess.wait_for_dictionary_ready()
        sess.upload_library_files(self.fixtures.scanned_image_epub, timeout_ms=30_000)
        sess.confirm_import_preview()
        sess.open_book_in_reader("スキャン画像版EPUB")
        page.wait_for_function(
            "() => document.querySelectorAll('section ruby rt').length > 0 || (document.querySelector('section iframe')?.contentDocument?.querySelectorAll('ruby rt').length || 0) > 0",
            timeout=120_000,
        )
        ruby_btn = page.locator('.reader-capsule button[aria-label="显示注音"], .reader-capsule button[aria-label="Show Ruby"]').first
        ruby_btn.click()
        sess.assert_rt_visibility(visible=False)
        ruby_btn.click()
        sess.assert_rt_visibility(visible=True)

        sess.open_reader_typography()
        sw = page.locator('[role="dialog"] button[role="switch"][aria-label*="对照"], [role="dialog"] button[role="switch"][aria-label*="Bilingual"]').first
        sw.wait_for(state="visible")
        sw.click()
        self.assertEqual(sw.get_attribute("aria-checked"), "true")
        page.keyboard.press("Escape")
        page.wait_for_function(
            """() => {
                const s = document.querySelector('section')?.innerText || '';
                const f = document.querySelector('section iframe')?.contentDocument?.body?.innerText || '';
                return s.includes('我是猫') || f.includes('我是猫');
            }""",
            timeout=15_000,
        )
        self.assertNoPageErrors(sess)

    @e2e_meta(1, "F10", "T1-F10-05")
    @target_milestone("M4")
    def test_t1_f10_05_multipage_image_epub_caches_ocr_results_across_spine_navigation(self) -> None:
        sess = self.new_session("t1_f10_05", viewport=(1280, 800))
        obs = sess.observe_ndlocr_requests()
        page = sess.open()
        sess.wait_for_dictionary_ready()
        sess.upload_library_files(self.fixtures.scanned_image_epub, timeout_ms=120_000)
        sess.confirm_import_preview(timeout_ms=120_000)
        cached = sess.inspect_idb_store("uku-ocr-cache", "pages")
        ts_map = {e["pageKey"]: e["updatedAt"] for e in cached}
        self.assertEqual(set(ts_map), {"epub:OEBPS/text/page1.xhtml#img-0", "epub:OEBPS/text/page2.xhtml#img-0"})
        manifest_before = obs["manifest"]
        sess.open_book_in_reader("スキャン画像版EPUB")
        page.wait_for_function(
            "() => document.querySelectorAll('section ruby rt').length > 0 || (document.querySelector('section iframe')?.contentDocument?.querySelectorAll('ruby rt').length || 0) > 0",
            timeout=120_000,
        )
        p1_text = sess.extract_reader_base_text()
        self.assertTrue(any(tok in p1_text for tok in ("吾輩", "猫", "図書館")), f"Expected p1 OCR text, got {p1_text!r}")
        cache_p1 = sess.inspect_idb_store("uku-ocr-cache", "pages")
        self.assertEqual({e["pageKey"]: e["updatedAt"] for e in cache_p1}, ts_map)

        sess.open_reader_toc("toc")
        page.locator('[role="dialog"] button', has_text="第2頁").first.click()
        page.wait_for_function(
            """() => {
                const strip = (root) => {
                    if (!root) return '';
                    const c = root.cloneNode(true);
                    c.querySelectorAll('rt, rp').forEach(el => el.remove());
                    return (c.innerText || c.textContent || '');
                };
                const txt = strip(document.querySelector('section')) + strip(document.querySelector('section iframe')?.contentDocument?.body);
                return ['小日向', '先生', '約束', '放課後'].some(tok => txt.includes(tok));
            }""",
            timeout=120_000,
        )
        cache_p2 = sess.inspect_idb_store("uku-ocr-cache", "pages")
        self.assertEqual({e["pageKey"]: e["updatedAt"] for e in cache_p2}, ts_map)
        self.assertEqual(obs["manifest"], manifest_before, "Opening either spine must use the import cache")

        sess.open_reader_toc("toc")
        page.locator('[role="dialog"] button', has_text="第1頁").first.click()
        page.wait_for_function(
            "() => document.querySelectorAll('section ruby rt').length > 0 || (document.querySelector('section iframe')?.contentDocument?.querySelectorAll('ruby rt').length || 0) > 0",
            timeout=15_000,
        )
        self.assertEqual(obs["manifest"], manifest_before, "Returning to spine 1 must reuse cached OCR")
        cache_after = sess.inspect_idb_store("uku-ocr-cache", "pages")
        self.assertEqual({e["pageKey"]: e["updatedAt"] for e in cache_after}, ts_map)
        self.assertNoPageErrors(sess)


if __name__ == "__main__":
    unittest.main()
