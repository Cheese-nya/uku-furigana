#!/usr/bin/env python3
"""
End-to-end Playwright browser verification for M3 Original-Style PDF & EPUB Reader.
Runs against a live Next.js server (e.g. `npx next dev -H 127.0.0.1 -p <port>`).
"""

import io
import os
import struct
import sys
import tempfile
import zipfile
import zlib
from playwright.sync_api import sync_playwright

URL = os.environ.get("FURIGANA_TEST_URL", "http://127.0.0.1:3199")


def make_png(width: int = 160, height: int = 120, rgba=(220, 80, 60, 255)) -> bytes:
    """Create a valid solid-color RGBA PNG without external dependencies."""
    def chunk(tag: bytes, data: bytes) -> bytes:
        return (
            struct.pack(">I", len(data))
            + tag
            + data
            + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)
        )

    ihdr = struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0)
    row = b"\x00" + bytes(rgba) * width
    raw = row * height
    return (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", ihdr)
        + chunk(b"IDAT", zlib.compress(raw))
        + chunk(b"IEND", b"")
    )


def build_styled_epub(png_bytes: bytes) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("mimetype", "application/epub+zip", compress_type=zipfile.ZIP_STORED)
        zf.writestr(
            "META-INF/container.xml",
            """<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>""",
        )
        zf.writestr(
            "OEBPS/content.opf",
            """<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" xmlns:dc="http://purl.org/dc/elements/1.1/" version="3.0">
  <metadata>
    <dc:title>原書スタイルテスト</dc:title>
    <dc:creator>夏目テスト</dc:creator>
    <dc:language>ja</dc:language>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="css" href="style.css" media-type="text/css"/>
    <item id="img1" href="images/illust.png" media-type="image/png"/>
    <item id="c1" href="ch1.xhtml" media-type="application/xhtml+xml"/>
    <item id="c2" href="ch2.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine>
    <itemref idref="c1"/>
    <itemref idref="c2"/>
  </spine>
</package>""",
        )
        zf.writestr(
            "OEBPS/nav.xhtml",
            """<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
<body>
  <nav epub:type="toc">
    <ol>
      <li><a href="ch1.xhtml">第一章</a></li>
      <li><a href="ch2.xhtml">第二章</a></li>
    </ol>
  </nav>
</body>
</html>""",
        )
        zf.writestr(
            "OEBPS/style.css",
            """
.custom-heading { color: rgb(180, 40, 40); font-size: 24px; }
.box { border: 2px solid rgb(30, 90, 160); padding: 12px; }
""",
        )
        zf.writestr("OEBPS/images/illust.png", png_bytes)
        zf.writestr(
            "OEBPS/ch1.xhtml",
            """<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
<head><link rel="stylesheet" href="style.css"/></head>
<body>
  <script>window.__xssExecuted = true;</script>
  <h1 class="custom-heading" onclick="window.__xssExecuted = true">第一章</h1>
  <div class="box">
    <p>日本語の小説です。<ruby>吾輩<rt>わがはい</rt></ruby>は猫である。名前はまだ無い。</p>
    <p><a href="javascript:alert(1)">リンク</a></p>
    <img src="images/illust.png" width="160" height="120" alt="挿絵"/>
  </div>
</body>
</html>""",
        )
        zf.writestr(
            "OEBPS/ch2.xhtml",
            """<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
<head><link rel="stylesheet" href="style.css"/></head>
<body>
  <h1 class="custom-heading">第二章</h1>
  <p>東京の空は晴れている。新しい朝が始まる。</p>
</body>
</html>""",
        )
    return buf.getvalue()


def build_image_only_epub(png_bytes: bytes) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("mimetype", "application/epub+zip", compress_type=zipfile.ZIP_STORED)
        zf.writestr(
            "META-INF/container.xml",
            """<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>""",
        )
        zf.writestr(
            "OEBPS/content.opf",
            """<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" xmlns:dc="http://purl.org/dc/elements/1.1/" version="3.0">
  <metadata>
    <dc:title>漫画テスト</dc:title>
    <meta property="rendition:layout">pre-paginated</meta>
  </metadata>
  <manifest>
    <item id="p1" href="p1.xhtml" media-type="application/xhtml+xml"/>
    <item id="p2" href="p2.xhtml" media-type="application/xhtml+xml"/>
    <item id="i1" href="img/p1.png" media-type="image/png"/>
    <item id="i2" href="img/p2.png" media-type="image/png"/>
  </manifest>
  <spine><itemref idref="p1"/><itemref idref="p2"/></spine>
</package>""",
        )
        zf.writestr("OEBPS/img/p1.png", png_bytes)
        zf.writestr("OEBPS/img/p2.png", png_bytes)
        zf.writestr(
            "OEBPS/p1.xhtml",
            """<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
<head><meta name="viewport" content="width=600, height=800"/></head>
<body style="margin:0"><img src="img/p1.png" width="600" height="800"/></body>
</html>""",
        )
        zf.writestr(
            "OEBPS/p2.xhtml",
            """<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
<head><meta name="viewport" content="width=600, height=800"/></head>
<body style="margin:0"><img src="img/p2.png" width="600" height="800"/></body>
</html>""",
        )
    return buf.getvalue()


def generate_pdf_bytes(browser) -> bytes:
    p = browser.new_page()
    p.set_content(
        """<!DOCTYPE html>
<html lang="ja">
<head>
<meta charset="utf-8"/>
<title>Sample Japanese PDF</title>
<style>
  @page { size: A4; margin: 24mm; }
  body { font-family: "Noto Sans CJK JP", "Noto Sans JP", sans-serif; color: #111; }
  .banner { background: #1d4ed8; color: white; padding: 14px 18px; border-radius: 8px; margin-bottom: 20px; }
  .page-break { page-break-before: always; }
</style>
</head>
<body>
  <div class="banner"><h1>第一ページ</h1></div>
  <p style="font-size:18px; line-height:2;">日本語の小説です。吾輩は猫である。名前はまだ無い。</p>
  <p style="font-size:18px; line-height:2;">東京の大学で先生と話しました。</p>
  <div class="page-break"></div>
  <div class="banner"><h1>第二ページ</h1></div>
  <p style="font-size:18px; line-height:2;">二ページ目の文章です。新しい冒険が始まります。</p>
</body>
</html>"""
    )
    pdf_bytes = p.pdf(format="A4", print_background=True)
    p.close()
    return pdf_bytes


def import_book_via_ui(page, file_path: str) -> str:
    file_input = page.locator('section input[type="file"]').first
    file_input.set_input_files(file_path)
    # Wait for ImportPreviewModal confirm button (or surface error step if any)
    import_btn = page.get_by_role("button", name="Import", exact=True)
    preview_or_err = page.locator('[data-testid="import-preview-step"], [data-testid="import-error-step"]')
    preview_or_err.first.wait_for(state="visible", timeout=25000)
    if page.get_by_test_id("import-error-step").is_visible():
        raise AssertionError(f"Import failed: {page.get_by_test_id('import-error-step').inner_text()}")
    import_btn.wait_for(state="visible", timeout=10000)
    title_val = page.locator('[data-testid="import-preview-step"] input').first.input_value()
    import_btn.click()
    # Wait for modal to close
    import_btn.wait_for(state="hidden", timeout=20000)
    return title_val


def delete_book_source_idb(page):
    page.evaluate(
        """() => new Promise((resolve, reject) => {
          const req = indexedDB.deleteDatabase('uku-book-sources');
          req.onsuccess = () => resolve(true);
          req.onerror = () => reject(req.error);
          req.onblocked = () => resolve(false);
        })"""
    )


def main():
    page_errors = []
    png_bytes = make_png()

    with tempfile.TemporaryDirectory() as tmpdir:
        with sync_playwright() as pw:
            exe = os.environ.get("CHROMIUM_EXECUTABLE")
            if not exe and os.path.exists("/usr/bin/google-chrome-stable"):
                exe = "/usr/bin/google-chrome-stable"
            launch_opts = {"headless": True}
            if exe:
                launch_opts["executable_path"] = exe
            browser = pw.chromium.launch(**launch_opts)
            pdf_bytes = generate_pdf_bytes(browser)
            pdf_path = os.path.join(tmpdir, "sample_novel.pdf")
            styled_epub_path = os.path.join(tmpdir, "styled_novel.epub")
            manga_epub_path = os.path.join(tmpdir, "manga_images.epub")
            with open(pdf_path, "wb") as f:
                f.write(pdf_bytes)
            with open(styled_epub_path, "wb") as f:
                f.write(build_styled_epub(png_bytes))
            with open(manga_epub_path, "wb") as f:
                f.write(build_image_only_epub(png_bytes))

            context = browser.new_context(viewport={"width": 1280, "height": 800})
            page = context.new_page()
            page.on("pageerror", lambda err: (page_errors.append(str(err)), print("PAGEERROR:", err)))
            page.on("console", lambda msg: print("CONSOLE:", msg.type, msg.text) if msg.type == "error" else None)
            page.add_init_script(
                """
                if (!sessionStorage.getItem('__init_done')) {
                  localStorage.setItem('furigana_locale', 'en');
                  localStorage.setItem('furigana_active_tab', 'library');
                  localStorage.setItem('uku.whatsNew.seen', '2.0.4');
                  sessionStorage.setItem('__init_done', '1');
                }
                """
            )

            print(f"[1/4] Opening app at {URL} ...")
            page.goto(URL, wait_until="domcontentloaded", timeout=30000)
            # Ensure Library tab is active and hydrated
            lib_search = page.get_by_placeholder("Search script title, author, or a snippet…").first
            try:
                lib_search.wait_for(state="visible", timeout=20000)
            except Exception:
                page.get_by_text("Script Library", exact=True).first.click()
                lib_search.wait_for(state="visible", timeout=20000)

            # --- TEST 1: Multi-page Japanese PDF ---
            print("[2/4] Importing & verifying PDF Original Reader ...")
            pdf_title = import_book_via_ui(page, pdf_path)

            # Open the imported PDF card in Library
            pdf_card = page.locator(f'[data-testid="script-book-cover"][aria-label*="{pdf_title}"]').first
            try:
                pdf_card.wait_for(state="visible", timeout=15000)
            except Exception:
                print("CARDS ON SHELF:", page.locator('[data-testid="script-book-cover"]').evaluate_all("els => els.map(e => e.getAttribute('aria-label'))"))
                raise
            pdf_card.click()

            pdf_reader = page.get_by_test_id("pdf-original-reader")
            pdf_reader.wait_for(state="visible", timeout=20000)
            assert page.get_by_test_id("reader-script-canvas").count() == 0, "Reflow canvas must not mount in PDF original mode"

            # Wait for canvas + textLayer on page 1
            page.wait_for_function(
                """() => {
                  const p1 = document.querySelector('[data-testid="pdf-page-1"]');
                  if (!p1) return false;
                  const canvas = p1.querySelector('canvas');
                  const spans = p1.querySelectorAll('.uku-pdf-text-layer span');
                  const text = Array.from(spans).map(s => s.textContent || '').join('');
                  return canvas && canvas.width > 100 && canvas.height > 100 && text.includes('吾輩');
                }""",
                timeout=25000,
            )

            # Verify non-uniform canvas pixels
            has_drawn_pixels = page.evaluate(
                """() => {
                  const c = document.querySelector('[data-testid="pdf-page-1"] canvas');
                  const ctx = c.getContext('2d');
                  const data = ctx.getImageData(0, 0, Math.min(200, c.width), Math.min(200, c.height)).data;
                  const first = `${data[0]},${data[1]},${data[2]}`;
                  for (let i = 4; i < data.length; i += 4) {
                    if (`${data[i]},${data[i+1]},${data[i+2]}` !== first) return true;
                  }
                  return false;
                }"""
            )
            assert has_drawn_pixels, "PDF page 1 canvas must render visible non-uniform graphics"

            # Verify furigana ruby overlay renders (wait for kuromoji ready if needed)
            page.wait_for_function(
                """() => document.querySelectorAll('[data-testid="pdf-original-reader"] ruby rt').length > 0""",
                timeout=25000,
            )

            # Toggle showRuby OFF and back ON
            ruby_btn = page.get_by_role("button", name="Show Ruby", exact=True)
            ruby_btn.click()
            page.wait_for_function(
                """() => document.querySelectorAll('[data-testid="pdf-original-reader"] ruby rt').length === 0""",
                timeout=5000,
            )
            ruby_btn.click()
            page.wait_for_function(
                """() => document.querySelectorAll('[data-testid="pdf-original-reader"] ruby rt').length > 0""",
                timeout=5000,
            )

            # Tap a Japanese span to open LookupCard
            target_span = page.locator('[data-testid="pdf-page-1"] .uku-pdf-text-layer span', has_text="吾輩").first
            target_span.click()
            lookup_dialog = page.get_by_role("dialog", name="Look up")
            lookup_dialog.wait_for(state="visible", timeout=15000)
            page.keyboard.press("Escape")
            lookup_dialog.wait_for(state="hidden", timeout=5000)

            # Zoom controls
            w_before = page.locator('[data-testid="pdf-page-1"]').evaluate("el => el.getBoundingClientRect().width")
            page.get_by_role("button", name="Zoom in", exact=True).click()
            w_after = page.locator('[data-testid="pdf-page-1"]').evaluate("el => el.getBoundingClientRect().width")
            assert w_after > w_before, f"Expected zoom in to widen page: {w_before} -> {w_after}"

            # Bookmark + Theme
            page.get_by_role("button", name="Add bookmark", exact=True).click()
            page.get_by_role("button", name="Remove bookmark", exact=True).wait_for(state="visible", timeout=5000)

            # Toggle Reflow and back to Original
            page.get_by_test_id("reader-switch-reflow-btn").click()
            page.get_by_test_id("reader-script-canvas").wait_for(state="visible", timeout=10000)
            page.get_by_test_id("reader-switch-original-btn").click()
            pdf_reader.wait_for(state="visible", timeout=10000)

            # Return to Library
            page.get_by_role("button", name="Back to Script Library", exact=True).click()

            # --- TEST 2: Styled Japanese EPUB ---
            print("[3/4] Importing & verifying Styled EPUB Original Reader ...")
            import_book_via_ui(page, styled_epub_path)

            epub_card = page.locator('[data-testid="script-book-cover"][aria-label*="原書スタイルテスト"]').first
            epub_card.wait_for(state="visible", timeout=15000)
            epub_card.click()

            epub_reader = page.get_by_test_id("epub-original-reader")
            epub_reader.wait_for(state="visible", timeout=20000)
            assert page.get_by_test_id("reader-script-canvas").count() == 0

            iframe_loc = epub_reader.locator("iframe")
            iframe_loc.wait_for(state="visible", timeout=15000)
            sandbox_attr = iframe_loc.get_attribute("sandbox") or ""
            assert "allow-same-origin" in sandbox_attr
            assert "allow-scripts" not in sandbox_attr, f"Unsafe sandbox: {sandbox_attr}"

            # Wait for iframe content + CSS + image + furigana annotation
            page.wait_for_function(
                """() => {
                  const frame = document.querySelector('[data-testid="epub-original-reader"] iframe');
                  const doc = frame && frame.contentDocument;
                  if (!doc || !doc.body) return false;
                  const h = doc.querySelector('.custom-heading');
                  const img = doc.querySelector('img');
                  const annotated = doc.querySelectorAll('[data-uku-annotated="1"] ruby rt');
                  return Boolean(
                    h &&
                    getComputedStyle(h).color === 'rgb(180, 40, 40)' &&
                    img && img.complete && img.naturalWidth > 0 &&
                    annotated.length > 0 &&
                    doc.querySelectorAll('script').length === 0 &&
                    doc.querySelectorAll('ruby ruby').length === 0 &&
                    !window.__xssExecuted
                  );
                }""",
                timeout=25000,
            )

            # Tap word inside iframe on desktop to verify LookupCard positioning
            frame_obj = iframe_loc.element_handle().content_frame()
            frame_obj.locator("p", has_text="小説").first.click()
            lookup_dialog.wait_for(state="visible", timeout=15000)
            box = lookup_dialog.bounding_box()
            assert box and box["x"] >= 0 and box["x"] + box["width"] <= 1280, f"LookupCard out of desktop bounds: {box}"
            page.keyboard.press("Escape")
            lookup_dialog.wait_for(state="hidden", timeout=5000)

            # Mobile viewport check for LookupCard positioning
            page.set_viewport_size({"width": 390, "height": 844})
            page.wait_for_timeout(200)
            frame_obj.locator("p", has_text="小説").first.click()
            mobile_lookup = page.locator('[role="dialog"][aria-label="Look up"][aria-hidden="false"]')
            mobile_lookup.wait_for(state="visible", timeout=15000)
            mbox = mobile_lookup.bounding_box()
            assert mbox and mbox["x"] >= 0 and mbox["x"] + mbox["width"] <= 390, f"LookupCard out of mobile bounds: {mbox}"
            # Tap empty/non-lookup area inside iframe to close mobile BottomCard
            frame_obj.locator(".box").click(position={"x": 4, "y": 4})
            mobile_lookup.wait_for(state="hidden", timeout=5000)
            page.set_viewport_size({"width": 1280, "height": 800})

            # Spine Next section
            page.get_by_role("button", name="Next section", exact=True).click()
            page.wait_for_function(
                """() => {
                  const frame = document.querySelector('[data-testid="epub-original-reader"] iframe');
                  return frame?.contentDocument?.body?.textContent?.includes('第二章');
                }""",
                timeout=10000,
            )

            # Return to Library & test Image-only EPUB (F8)
            page.get_by_role("button", name="Back to Script Library", exact=True).click()
            print("[4/4] Importing & verifying Image-only EPUB & Legacy Fallback ...")
            import_book_via_ui(page, manga_epub_path)

            manga_card = page.locator('[data-testid="script-book-cover"][aria-label*="漫画テスト"]').first
            manga_card.wait_for(state="visible", timeout=15000)
            manga_card.click()
            epub_reader.wait_for(state="visible", timeout=15000)
            page.wait_for_function(
                """() => {
                  const frame = document.querySelector('[data-testid="epub-original-reader"] iframe');
                  const img = frame?.contentDocument?.querySelector('img');
                  return Boolean(img && img.complete && img.naturalWidth > 0);
                }""",
                timeout=15000,
            )

            # Delete IndexedDB binary store -> reload -> verify legacy fallback notice
            page.get_by_role("button", name="Back to Script Library", exact=True).click()
            delete_book_source_idb(page)
            page.reload(wait_until="domcontentloaded")
            fallback_card = page.locator('[data-testid="script-book-cover"][aria-label*="原書スタイルテスト"]').first
            fallback_card.wait_for(state="visible", timeout=15000)
            fallback_card.click()
            page.get_by_test_id("reader-script-canvas").wait_for(state="visible", timeout=15000)
            page.get_by_test_id("reader-legacy-fallback-notice").wait_for(state="visible", timeout=10000)

            assert not page_errors, f"Unexpected page errors: {page_errors}"
            print("ALL PLAYWRIGHT CHECKS PASSED (0 page errors)")
            browser.close()


if __name__ == "__main__":
    main()
