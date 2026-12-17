"""Tier 2 E2E Boundary & Corner Case Tests (53 cases across F1–F10)."""

from __future__ import annotations

import json
import re
import unittest

from tests.e2e.fixtures_gen import ENCRYPTED_PDF_PASSWORD
from tests.e2e.harness import (
    BaseE2ETestCase,
    baseline_ready,
    e2e_meta,
    target_milestone,
)


class TestTier2Boundaries(BaseE2ETestCase):
    """Tier 2: boundary value analysis, viewport edges, corrupt/negative inputs (53 tests)."""

    # =======================================================================
    # F1 Boundaries (5 cases)
    # =======================================================================

    @e2e_meta(2, "F1", "T2-F1-01")
    @baseline_ready
    def test_t2_f1_01_narrow_mobile_viewports_hide_sidebar_and_show_mobile_nav_without_overflow(self) -> None:
        for vp in ((320, 568), (375, 667)):
            with self.subTest(viewport=vp):
                sess = self.new_session(f"t2_f1_01_{vp[0]}", viewport=vp)
                page = sess.open()
                sidebar = page.locator('[data-testid="sidebar"]')
                mobile_nav = page.locator('[data-testid="mobile-nav-bar"]')
                self.assertFalse(sidebar.is_visible())
                self.assertTrue(mobile_nav.is_visible())
                overflow = page.evaluate("() => document.documentElement.scrollWidth - document.documentElement.clientWidth")
                self.assertLessEqual(overflow, 0)
                self.assertNoPageErrors(sess)

    @e2e_meta(2, "F1", "T2-F1-02")
    @target_milestone("M1")
    def test_t2_f1_02_breakpoint_transition_767_768_767(self) -> None:
        sess = self.new_session("t2_f1_02", viewport=(767, 800))
        page = sess.open()
        icon = page.locator('[data-testid="app-brand-icon"]')
        self.assertFalse(icon.is_visible())
        page.set_viewport_size({"width": 768, "height": 800})
        page.wait_for_timeout(200)
        self.assertTrue(icon.is_visible())
        info = icon.evaluate("(el) => ({ complete: el.complete, nw: el.naturalWidth })")
        self.assertTrue(info["complete"])
        self.assertGreater(info["nw"], 0)
        page.set_viewport_size({"width": 767, "height": 800})
        page.wait_for_timeout(200)
        self.assertFalse(icon.is_visible())
        self.assertNoPageErrors(sess)

    @e2e_meta(2, "F1", "T2-F1-03")
    @target_milestone("M1")
    def test_t2_f1_03_static_export_relative_logo_resolves_without_404(self) -> None:
        sess = self.new_session("t2_f1_03", viewport=(1280, 800))
        bad_statuses: list[tuple[str, int]] = []
        sess.page.on("response", lambda r: bad_statuses.append((r.url, r.status)) if "logo.png" in r.url and r.status >= 400 else None)
        page = sess.open()
        icon = page.locator('[data-testid="app-brand-icon"]')
        self.assertTrue(icon.is_visible())
        self.assertEqual(bad_statuses, [])
        self.assertNoPageErrors(sess)

    @e2e_meta(2, "F1", "T2-F1-04")
    @target_milestone("M1")
    def test_t2_f1_04_high_dpi_retina_rendering_square_aspect(self) -> None:
        sess = self.new_session("t2_f1_04", viewport=(1280, 800), device_scale_factor=2.0)
        page = sess.open()
        icon = page.locator('[data-testid="app-brand-icon"]')
        icon.wait_for(state="visible")
        box = icon.bounding_box()
        self.assertIsNotNone(box)
        self.assertAlmostEqual(box["width"], box["height"], delta=1.0)
        self.assertAlmostEqual(box["width"], 30.0, delta=2.0)
        self.assertNoPageErrors(sess)

    @e2e_meta(2, "F1", "T2-F1-05")
    @target_milestone("M1")
    def test_t2_f1_05_reduced_motion_and_reduced_transparency(self) -> None:
        sess = self.new_session("t2_f1_05", viewport=(1280, 800), reduced_motion="reduce")
        page = sess.open()
        page.emulate_media(reduced_motion="reduce")
        icon = page.locator('[data-testid="app-brand-icon"]')
        self.assertTrue(icon.is_visible())
        sess.open_book_in_reader(index=0)
        page.locator('.reader-capsule button[aria-label="返回台本库"], .reader-capsule button[aria-label="Back to Script Library"]').click()
        page.locator('[data-testid="apple-books-shelf"]').wait_for(state="visible")
        opacity = icon.evaluate("(el) => parseFloat(getComputedStyle(el).opacity || '0')")
        self.assertGreater(opacity, 0.9)
        self.assertNoPageErrors(sess)

    # =======================================================================
    # F2 Boundaries (6 cases)
    # =======================================================================

    @e2e_meta(2, "F2", "T2-F2-01")
    @target_milestone("M1")
    def test_t2_f2_01_ultra_narrow_320px_mobile_zh_apple_vision_ocr_no_overflow(self) -> None:
        sess = self.new_session("t2_f2_01", viewport=(320, 568))
        sess.enable_desktop_status_mock(apple_vision_available=True)
        page = sess.open("?desktop=1")
        sess.open_reading_tools()
        page.locator('[aria-label="识别引擎"]').wait_for(state="visible")
        report = page.evaluate(
            """() => {
                const sheet = document.querySelector('.modal-sheet');
                const body = document.querySelector('.modal-body');
                const br = body.getBoundingClientRect();
                const opts = Array.from(body.querySelectorAll('[aria-label="识别引擎"] [data-opt]')).map(el => {
                    el.scrollIntoView({ block: 'nearest' });
                    const r = el.getBoundingClientRect();
                    return { opt: el.getAttribute('data-opt'), left: r.left, right: r.right };
                });
                return {
                    sheetOverflow: sheet.scrollWidth - sheet.clientWidth,
                    bodyOverflow: body.scrollWidth - body.clientWidth,
                    bodyLeft: br.left,
                    bodyRight: br.right,
                    opts,
                };
            }"""
        )
        self.assertLessEqual(report["sheetOverflow"], 0, f"Sheet overflow at 320px: {report}")
        self.assertLessEqual(report["bodyOverflow"], 0, f"Body overflow at 320px: {report}")
        for opt in report["opts"]:
            self.assertGreaterEqual(opt["left"], report["bodyLeft"] - 0.5)
            self.assertLessEqual(opt["right"], report["bodyRight"] + 0.5)
        self.assertNoPageErrors(sess)

    @e2e_meta(2, "F2", "T2-F2-02")
    @target_milestone("M1")
    def test_t2_f2_02_mobile_375px_en_apple_vision_ocr_no_clipping(self) -> None:
        sess = self.new_session("t2_f2_02", viewport=(375, 812))
        sess.enable_desktop_status_mock(apple_vision_available=True)
        page = sess.open("?desktop=1")
        sess.set_locale("en")
        sess.open_reading_tools()
        page.locator('[aria-label="Recognition engine"]').wait_for(state="visible")
        report = page.evaluate(
            """() => {
                const body = document.querySelector('.modal-body');
                const br = body.getBoundingClientRect();
                const hint = Array.from(body.querySelectorAll('*')).find(el => (el.textContent || '').includes('Skip small printed ruby'));
                if (hint) hint.scrollIntoView({ block: 'nearest' });
                const hr = hint ? hint.getBoundingClientRect() : null;
                return {
                    bodyOverflow: body.scrollWidth - body.clientWidth,
                    bodyLeft: br.left,
                    bodyRight: br.right,
                    hintLeft: hr ? hr.left : -1,
                    hintRight: hr ? hr.right : 9999,
                };
            }"""
        )
        self.assertLessEqual(report["bodyOverflow"], 0)
        self.assertGreaterEqual(report["hintLeft"], report["bodyLeft"] - 0.5)
        self.assertLessEqual(report["hintRight"], report["bodyRight"] + 0.5)
        self.assertNoPageErrors(sess)

    @e2e_meta(2, "F2", "T2-F2-03")
    @target_milestone("M1")
    def test_t2_f2_03_desktop_1280px_cached_model_status_and_clear_cache_button(self) -> None:
        sess = self.new_session("t2_f2_03", viewport=(1280, 800))
        page = sess.open()
        sess.seed_ocr_model_cache_idb(150 * 1024 * 1024)
        sess.open_reading_tools()
        clear_btn = page.locator('[role="dialog"] button', has_text=re.compile(r"^(清理缓存|Clear cache)$"))
        clear_btn.wait_for(state="visible")
        body = page.locator(".modal-body")
        bounds = body.evaluate("(el) => ({ sw: el.scrollWidth, cw: el.clientWidth, br: el.getBoundingClientRect().right })")
        btn_box = clear_btn.bounding_box()
        self.assertLessEqual(bounds["sw"], bounds["cw"])
        self.assertLessEqual(btn_box["x"] + btn_box["width"], bounds["br"] + 0.5)
        clear_btn.click()
        page.locator('[role="dialog"]', has_text=re.compile(r"离线模型未缓存|not cached")).wait_for(state="visible")
        self.assertNoPageErrors(sess)

    @e2e_meta(2, "F2", "T2-F2-04")
    @target_milestone("M1")
    def test_t2_f2_04_web_platform_hides_apple_vision_selector_without_overflow(self) -> None:
        for vp in ((320, 568), (375, 812), (1280, 800)):
            with self.subTest(viewport=vp):
                sess = self.new_session(f"t2_f2_04_{vp[0]}", viewport=vp)
                page = sess.open()
                sess.open_reading_tools()
                self.assertEqual(page.locator('[aria-label="识别引擎"], [aria-label="Recognition engine"]').count(), 0)
                self.assertEqual(page.locator('button[role="switch"][aria-label*="过滤"], button[role="switch"][aria-label*="Filter"]').count(), 1)
                overflow = page.evaluate("() => { const b = document.querySelector('.modal-body'); return b.scrollWidth - b.clientWidth; }")
                self.assertLessEqual(overflow, 0)
                self.assertNoPageErrors(sess)

    @e2e_meta(2, "F2", "T2-F2-05")
    @baseline_ready
    def test_t2_f2_05_corrupt_ocr_settings_local_storage_falls_back_to_defaults(self) -> None:
        for idx, bad_raw in enumerate(('"{broken-json', json.dumps({"engine": "invalid-engine", "filterRuby": "yes", "autoOcrScannedPdf": 123}))):
            with self.subTest(raw=bad_raw):
                sess = self.new_session(f"t2_f2_05_{idx}", viewport=(1280, 800))
                sess.enable_desktop_status_mock(apple_vision_available=True)
                page = sess.open("?desktop=1")
                sess.write_local_storage("uku_ocr_settings_v1", bad_raw)
                sess.reload()
                sess.open_reading_tools()
                self.assertEqual(page.locator('[aria-label="识别引擎"] [data-opt="auto"]').get_attribute("aria-selected"), "true")
                self.assertEqual(page.locator('button[role="switch"][aria-label*="过滤"]').get_attribute("aria-checked"), "true")
                self.assertEqual(page.locator('button[role="switch"][aria-label*="扫描"]').get_attribute("aria-checked"), "true")
                self.assertNoPageErrors(sess)

    @e2e_meta(2, "F2", "T2-F2-06")
    @target_milestone("M1")
    def test_t2_f2_06_short_viewport_375x500_vertical_scroll_keeps_zero_horizontal_overflow(self) -> None:
        sess = self.new_session("t2_f2_06", viewport=(375, 500))
        sess.enable_desktop_status_mock(apple_vision_available=True)
        page = sess.open("?desktop=1")
        sess.open_reading_tools()
        done_btn = page.locator('[role="dialog"] button', has_text=re.compile(r"^(完成|Done)$"))
        done_btn.scroll_into_view_if_needed()
        self.assertTrue(done_btn.is_visible())
        overflow = page.evaluate("() => { const b = document.querySelector('.modal-body'); return b.scrollWidth - b.clientWidth; }")
        self.assertLessEqual(overflow, 0)
        self.assertNoPageErrors(sess)

    # =======================================================================
    # F3 Boundaries (5 cases)
    # =======================================================================

    @e2e_meta(2, "F3", "T2-F3-01")
    @target_milestone("M2")
    def test_t2_f3_01_extensionless_pdf_detected_by_magic_bytes_and_persisted(self) -> None:
        sess = self.new_session("t2_f3_01", viewport=(1280, 800))
        sess.open()
        sess.upload_library_files(self.fixtures.extensionless_pdf)
        sess.confirm_import_preview()
        sources = sess.inspect_idb_store("uku-book-sources", "sources")
        self.assertEqual(len(sources), 1)
        self.assertEqual(sources[0]["format"], "pdf")
        self.assertNoPageErrors(sess)

    @e2e_meta(2, "F3", "T2-F3-02")
    @target_milestone("M2")
    def test_t2_f3_02_corrupt_and_empty_files_rejected_without_polluting_book_sources(self) -> None:
        for bad_file in (self.fixtures.empty_0b_pdf, self.fixtures.corrupt_epub):
            with self.subTest(file=bad_file.name):
                sess = self.new_session(f"t2_f3_02_{bad_file.stem}", viewport=(1280, 800))
                page = sess.open()
                sess.upload_library_files(bad_file)
                err_step = page.locator('[data-testid="import-error-step"]')
                err_step.wait_for(state="visible")
                self.assertEqual(len(sess.inspect_idb_store("uku-book-sources", "sources")), 0)
                self.assertNoPageErrors(sess)

    @e2e_meta(2, "F3", "T2-F3-03")
    @target_milestone("M2", "M3")
    def test_t2_f3_03_password_protected_pdf_wrong_then_correct_unlocks_and_renders_original(self) -> None:
        sess = self.new_session("t2_f3_03", viewport=(1280, 800))
        page = sess.open()
        sess.upload_library_files(self.fixtures.encrypted_pdf)
        step = page.locator('[data-testid="import-password-step"]')
        step.wait_for(state="visible")

        step.locator('input[type="password"]').fill("wrong-password")
        page.locator('[role="dialog"] button[type="submit"]').click()
        step.locator('[role="alert"]').wait_for(state="visible", timeout=10_000)

        step.locator('input[type="password"]').fill(ENCRYPTED_PDF_PASSWORD)
        page.locator('[role="dialog"] button[type="submit"]').click()
        sess.confirm_import_preview()
        self.assertEqual(len(sess.inspect_idb_store("uku-book-sources", "sources")), 1)
        sess.open_book_in_reader("暗号化PDFテスト")
        password_input = page.locator('section input[type="password"]')
        password_input.fill(ENCRYPTED_PDF_PASSWORD)
        password_input.press("Enter")
        page.locator("section canvas").first.wait_for(state="visible", timeout=15_000)
        self.assertNoPageErrors(sess)

    @e2e_meta(2, "F3", "T2-F3-04")
    @baseline_ready
    def test_t2_f3_04_drm_encrypted_epub_shows_drm_error_and_saves_nothing(self) -> None:
        sess = self.new_session("t2_f3_04", viewport=(1280, 800))
        page = sess.open()
        sess.upload_library_files(self.fixtures.drm_encrypted_epub)
        err_step = page.locator('[data-testid="import-error-step"]')
        err_step.wait_for(state="visible")
        self.assertRegex(err_step.inner_text(), r"DRM|drm")
        self.assertEqual(len(sess.inspect_idb_store("uku-book-sources", "sources")), 0)
        self.assertNoPageErrors(sess)

    @e2e_meta(2, "F3", "T2-F3-05")
    @target_milestone("M2")
    def test_t2_f3_05_batch_library_import_stores_binaries_for_all_committed_books(self) -> None:
        sess = self.new_session("t2_f3_05", viewport=(1280, 800))
        page = sess.open()
        sess.upload_library_files(
            [self.fixtures.text_styled_pdf, self.fixtures.styled_rich_epub],
            wait_preview=False,
        )
        page.locator('[role="status"]', has_text=re.compile(r"已导入|Imported")).wait_for(state="visible", timeout=30_000)
        sources = sess.inspect_idb_store("uku-book-sources", "sources")
        self.assertEqual(len(sources), 2)
        self.assertEqual({s["format"] for s in sources}, {"pdf", "epub"})
        self.assertNoPageErrors(sess)

    # =======================================================================
    # F4 Boundaries (5 cases)
    # =======================================================================

    @e2e_meta(2, "F4", "T2-F4-01")
    @target_milestone("M2", "M4")
    def test_t2_f4_01_corrupt_ocr_cache_entry_does_not_crash_reader(self) -> None:
        sess = self.new_session("t2_f4_01", viewport=(1280, 800))
        page = sess.open()
        sess.upload_library_files(self.fixtures.text_styled_pdf)
        sess.confirm_import_preview()
        sources = sess.inspect_idb_store("uku-book-sources", "sources")
        book_id = sources[0]["bookId"]
        sess.seed_corrupt_ocr_cache_entry(book_id, "pdf:page:1")
        sess.open_book_in_reader("吾輩は猫である")
        page.locator("section canvas").first.wait_for(state="visible", timeout=15_000)
        self.assertNoPageErrors(sess)

    @e2e_meta(2, "F4", "T2-F4-02")
    @target_milestone("M2", "M4")
    def test_t2_f4_02_auto_ocr_false_skips_auto_ocr_during_scanned_pdf_import(self) -> None:
        sess = self.new_session("t2_f4_02", viewport=(1280, 800))
        obs = sess.observe_ndlocr_requests()
        page = sess.open()
        sess.open_reading_tools()
        page.locator('button[role="switch"][aria-label*="扫描"], button[role="switch"][aria-label*="scanned"]').first.click()
        sess.close_reading_tools()

        # Pure scanned PDF raises ScannedPdfError without calling OCR or writing IDB caches/sources
        sess.upload_library_files(self.fixtures.scanned_pdf, timeout_ms=30_000)
        err_step = page.locator('[data-testid="import-error-step"]')
        err_step.wait_for(state="visible", timeout=15_000)
        self.assertRegex(err_step.inner_text(), r"扫描|scanned")
        page.locator('[role="dialog"] button', has_text=re.compile(r"^(取消导入|Cancel import|跳过这本|Skip|知道了|OK)$")).first.click()
        err_step.wait_for(state="detached", timeout=10_000)
        self.assertEqual(obs["all"], 0)
        self.assertEqual(len(sess.inspect_idb_store("uku-ocr-cache", "pages")), 0)
        self.assertEqual(len(sess.inspect_idb_store("uku-ocr-models", "files")), 0)
        self.assertEqual(len(sess.inspect_idb_store("uku-book-sources", "sources")), 0)

        # Hybrid PDF (page 1 text + page 2 scanned image) imports cleanly with zero OCR calls/cache
        sess.upload_library_files(self.fixtures.hybrid_pdf, timeout_ms=30_000)
        sess.confirm_import_preview()
        self.assertEqual(obs["all"], 0)
        self.assertEqual(len(sess.inspect_idb_store("uku-ocr-cache", "pages")), 0)
        self.assertEqual(len(sess.inspect_idb_store("uku-ocr-models", "files")), 0)
        self.assertNoPageErrors(sess)

    @e2e_meta(2, "F4", "T2-F4-03")
    @target_milestone("M4")
    def test_t2_f4_03_blank_image_yields_empty_ocr_boxes_without_hanging(self) -> None:
        sess = self.new_session("t2_f4_03", viewport=(1280, 800))
        obs = sess.observe_ndlocr_requests()
        page = sess.open()
        sess.upload_library_files(self.fixtures.blank_image_epub, timeout_ms=30_000)
        sess.confirm_import_preview()
        sess.open_book_in_reader("白紙画像EPUB")
        page.locator("section iframe").first.wait_for(state="visible", timeout=15_000)
        page.get_by_test_id("reader-ocr-status").filter(has_text="本页未识别到文字").wait_for(state="visible", timeout=120_000)
        self.assertGreater(obs["all"], 0)
        self.assertEqual(page.locator("section ruby").count(), 0)
        self.assertTrue(page.locator(".reader-capsule").is_visible())
        self.assertNoPageErrors(sess)

    @e2e_meta(2, "F4", "T2-F4-04")
    @target_milestone("M2", "M4")
    def test_t2_f4_04_cancelling_ocr_mid_run_does_not_corrupt_cache(self) -> None:
        sess = self.new_session("t2_f4_04", viewport=(1280, 800))

        def slow_ocr(route, _raw):
            sess.page.wait_for_timeout(1200)
            route.fulfill(
                status=200,
                content_type="application/json",
                body=json.dumps({"width": 1240, "height": 1754, "boxes": [{"x": 100, "y": 100, "width": 300, "height": 50, "text": "吾輩は猫である"}]}),
            )

        state = sess.enable_apple_vision_ocr_mock(custom_ocr_handler=slow_ocr)
        page = sess.open("?desktop=1")
        sess.upload_library_files(self.fixtures.text_styled_pdf, timeout_ms=30_000)
        sess.confirm_import_preview()
        sess.open_book_in_reader("吾輩は猫である")
        page.locator("section canvas").first.wait_for(state="visible", timeout=15_000)
        sess.reader_ocr_page_button().first.click()
        page.wait_for_timeout(150)
        page.locator('.reader-capsule button[aria-label="返回台本库"], .reader-capsule button[aria-label="Back to Script Library"]').click()
        page.locator('[data-testid="apple-books-shelf"]').wait_for(state="visible")
        page.wait_for_timeout(300)
        self.assertEqual(len(state["ocr_cache"]), 0, "Aborted mid-run OCR must not write partial cache")

        sess.open_book_in_reader("吾輩は猫である")
        page.locator("section canvas").first.wait_for(state="visible", timeout=15_000)
        sess.reader_ocr_page_button().first.click()
        page.get_by_test_id("original-ocr-box").first.wait_for(state="visible", timeout=20_000)
        self.assertGreater(len(state["ocr_cache"]), 0)
        self.assertGreater(len(state["posted_jpeg_sizes"]), 0)
        self.assertNoPageErrors(sess)

    @e2e_meta(2, "F4", "T2-F4-05")
    @target_milestone("M4")
    def test_t2_f4_05_toggling_filter_ruby_changes_ocr_overlay_filtering(self) -> None:
        sess = self.new_session("t2_f4_05", viewport=(1280, 800))
        # Inject Apple Vision's line boxes so this test measures the filter independently
        # of which small kana a particular model build happens to detect.
        state = sess.enable_apple_vision_ocr_mock(ocr_boxes=[
            {"x": 129, "y": 180, "width": 334, "height": 50, "text": "吾輩は猫である", "vertical": False},
            {"x": 132, "y": 302, "width": 277, "height": 50, "text": "図書館へ行く", "vertical": False},
            {"x": 136, "y": 143, "width": 85, "height": 16, "text": "わがはい", "vertical": False},
        ])
        page = sess.open("?desktop=1")
        sess.wait_for_dictionary_ready()
        sess.upload_library_files(self.fixtures.printed_ruby_scan_pdf)
        sess.confirm_import_preview()
        sess.open_book_in_reader("printed_ruby_scan")
        boxes = page.get_by_test_id("original-ocr-box")
        boxes.filter(has_text="吾輩").first.wait_for(state="visible")
        printed_ruby = boxes.filter(has=page.locator(".uku-ocr-token", has_text="わがはい")).filter(has_not=page.locator("ruby"))
        self.assertEqual(printed_ruby.count(), 0)

        page.get_by_role("button", name="返回台本库", exact=True).click()
        sess.open_reading_tools()
        filter_switch = page.get_by_role("switch", name=re.compile("过滤"))
        self.assertEqual(filter_switch.get_attribute("aria-checked"), "true")
        filter_switch.click()
        self.assertEqual(filter_switch.get_attribute("aria-checked"), "false")
        sess.close_reading_tools()
        sess.open_book_in_reader("printed_ruby_scan")
        printed_ruby.wait_for(state="visible")
        self.assertEqual(printed_ruby.inner_text().replace("\n", ""), "わがはい")
        self.assertGreater(len(state["posted_jpeg_sizes"]), 0)
        self.assertNoPageErrors(sess)

    # =======================================================================
    # F5 Boundaries (6 cases)
    # =======================================================================

    @e2e_meta(2, "F5", "T2-F5-01")
    @target_milestone("M3")
    def test_t2_f5_01_large_24_page_pdf_windowed_rendering_keeps_canvases_bounded(self) -> None:
        sess = self.new_session("t2_f5_01", viewport=(1280, 800))
        page = sess.open()
        sess.upload_library_files(self.fixtures.multipage_24_pdf, timeout_ms=30_000)
        sess.confirm_import_preview()
        sess.open_book_in_reader("二十四頁の大容量PDF")
        page.locator("section canvas").first.wait_for(state="visible", timeout=15_000)
        canvas_count = page.locator("section canvas").count()
        self.assertLess(canvas_count, 24, f"Expected windowed canvas rendering, got {canvas_count} simultaneous canvases")

        sess.open_reader_toc("toc")
        jump_input = page.locator('[role="dialog"] input[placeholder*="页"], [role="dialog"] input[placeholder*="Page"]').first
        jump_input.fill("24")
        page.locator('[role="dialog"] button[type="submit"]').click()
        page.wait_for_timeout(500)
        self.assertIn("24", page.locator(".reader-capsule").inner_text())
        self.assertNoPageErrors(sess)

    @e2e_meta(2, "F5", "T2-F5-02")
    @target_milestone("M3")
    def test_t2_f5_02_hybrid_pdf_native_text_page1_and_image_page2(self) -> None:
        sess = self.new_session("t2_f5_02", viewport=(1280, 800))
        page = sess.open()
        sess.open_reading_tools()
        page.locator('button[role="switch"][aria-label*="扫描"], button[role="switch"][aria-label*="scanned"]').first.click()
        sess.close_reading_tools()
        sess.upload_library_files(self.fixtures.hybrid_pdf, timeout_ms=30_000)
        sess.confirm_import_preview()
        sess.open_book_in_reader("ハイブリッド原書PDF")
        page.get_by_test_id("pdf-page-1").locator(".uku-pdf-text-layer span", has_text="吾輩").first.wait_for(state="visible")

        # Page 2 has image pixels and no recognized text when automatic OCR is off.
        page.keyboard.press("ArrowRight")
        page.locator('[data-testid="reader-ocr-page"][data-page-key="pdf:page:2"]').wait_for(state="visible")
        self.assertGreater(sess.wait_for_pdf_ink(2)["ink"], 20)
        self.assertEqual(page.get_by_test_id("pdf-page-2").locator(".uku-pdf-text-layer [data-item-idx]").count(), 0)
        self.assertEqual(len(sess.inspect_idb_store("uku-ocr-cache", "pages")), 0)
        self.assertNoPageErrors(sess)

    @e2e_meta(2, "F5", "T2-F5-03")
    @target_milestone("M3")
    def test_t2_f5_03_pdf_roman_numeral_page_labels_jump_and_display(self) -> None:
        sess = self.new_session("t2_f5_03", viewport=(1280, 800))
        page = sess.open()
        sess.upload_library_files(self.fixtures.page_labels_pdf)
        sess.confirm_import_preview()
        sess.open_book_in_reader("ローマ数字ページラベルPDF")
        page.locator("section canvas").first.wait_for(state="visible", timeout=15_000)
        self.assertIn("i", page.locator(".reader-capsule").inner_text().lower())
        sess.open_reader_toc("toc")
        jump_input = page.locator('[role="dialog"] input[placeholder*="页"], [role="dialog"] input[placeholder*="Page"]').first
        jump_input.fill("ii")
        page.locator('[role="dialog"] button[type="submit"]').click()
        page.wait_for_timeout(400)
        self.assertIn("ii", page.locator(".reader-capsule").inner_text().lower())
        self.assertNoPageErrors(sess)

    @e2e_meta(2, "F5", "T2-F5-04")
    @target_milestone("M3")
    def test_t2_f5_04_mobile_320px_and_375px_pdf_fit_to_width_and_bottom_card_lookup(self) -> None:
        for vp in ((320, 568), (375, 812)):
            with self.subTest(viewport=vp):
                sess = self.new_session(f"t2_f5_04_{vp[0]}", viewport=vp)
                page = sess.open()
                sess.wait_for_dictionary_ready()
                sess.upload_library_files(self.fixtures.text_styled_pdf)
                sess.confirm_import_preview()
                sess.open_book_in_reader("吾輩は猫である")
                canvas = page.locator("section canvas").first
                canvas.wait_for(state="visible", timeout=15_000)
                cbox = canvas.bounding_box()
                self.assertLessEqual(cbox["width"], vp[0] + 1)
                self.assertTrue(page.locator(".reader-capsule").is_visible())
                self.assertNoPageErrors(sess)

    @e2e_meta(2, "F5", "T2-F5-05")
    @target_milestone("M3")
    def test_t2_f5_05_vertical_tategaki_pdf_renders_original_canvas_and_ruby(self) -> None:
        sess = self.new_session("t2_f5_05", viewport=(1280, 800))
        page = sess.open()
        sess.wait_for_dictionary_ready()
        sess.upload_library_files(self.fixtures.vertical_tategaki_pdf)
        sess.confirm_import_preview()
        sess.open_book_in_reader("縦書き原書PDF")
        page.locator("section canvas").first.wait_for(state="visible", timeout=15_000)
        readings = page.locator('section .uku-pdf-reading[data-vertical="true"] rt')
        readings.first.wait_for(state="visible", timeout=20_000)
        self.assertGreater(readings.count(), 0)
        self.assertEqual(readings.first.evaluate("el => getComputedStyle(el).writingMode"), "vertical-rl")
        self.assertEqual(page.locator('[data-testid="reader-script-canvas"]').count(), 0)
        non_white = page.evaluate(
            """() => {
                const c = document.querySelector('section canvas');
                const ctx = c ? c.getContext('2d') : null;
                if (!c || !ctx) return 0;
                const data = ctx.getImageData(0, 0, c.width, c.height).data;
                let n = 0;
                for (let i = 0; i < data.length; i += 16) {
                    if (data[i] < 245 || data[i+1] < 245 || data[i+2] < 245) n++;
                }
                return n;
            }"""
        )
        self.assertGreater(non_white, 20, "Vertical tategaki PDF canvas appears blank")
        self.assertNoPageErrors(sess)

    @e2e_meta(2, "F5", "T2-F5-06")
    @baseline_ready
    def test_t2_f5_06_cancelling_encrypted_pdf_password_returns_cleanly_to_library(self) -> None:
        sess = self.new_session("t2_f5_06", viewport=(1280, 800))
        page = sess.open()
        sess.upload_library_files(self.fixtures.encrypted_pdf)
        step = page.locator('[data-testid="import-password-step"]')
        step.wait_for(state="visible")
        page.locator('[role="dialog"] button', has_text=re.compile(r"^(取消导入|Cancel import|取消|Cancel)$")).first.click()
        step.wait_for(state="detached")
        # Verify library shelf remains intact with no encrypted book imported and no binary leaked
        page.locator('[data-testid="apple-books-shelf"]').wait_for(state="visible")
        self.assertEqual(page.locator('[data-testid="script-book-cover"][aria-label*="暗号化"]').count(), 0)
        self.assertEqual(len(sess.inspect_idb_store("uku-book-sources", "sources")), 0)
        self.assertNoPageErrors(sess)

    # =======================================================================
    # F6 Boundaries (6 cases)
    # =======================================================================

    @e2e_meta(2, "F6", "T2-F6-01")
    @target_milestone("M3")
    def test_t2_f6_01_vertical_writing_rtl_epub_preserves_vertical_rl(self) -> None:
        sess = self.new_session("t2_f6_01", viewport=(1280, 800))
        page = sess.open()
        sess.upload_library_files(self.fixtures.vertical_tategaki_epub)
        sess.confirm_import_preview()
        sess.open_book_in_reader("縦書き小説EPUB")
        iframe = page.locator("section iframe").first
        iframe.wait_for(state="visible", timeout=15_000)
        wm = sess.reader_frame().evaluate("() => getComputedStyle(document.body).writingMode")
        self.assertEqual(wm, "vertical-rl")
        self.assertNoPageErrors(sess)

    @e2e_meta(2, "F6", "T2-F6-02")
    @target_milestone("M3")
    def test_t2_f6_02_pre_ruby_epub_avoids_nested_double_ruby(self) -> None:
        sess = self.new_session("t2_f6_02", viewport=(1280, 800))
        page = sess.open()
        sess.wait_for_dictionary_ready()
        sess.upload_library_files(self.fixtures.styled_rich_epub)
        sess.confirm_import_preview()
        sess.open_book_in_reader("リッチ装飾EPUB原書")
        iframe = page.locator("section iframe").first
        iframe.wait_for(state="visible", timeout=15_000)
        frame = sess.reader_frame()
        frame.locator("ruby rt").first.wait_for(state="visible", timeout=15_000)
        res = frame.evaluate(
            """() => ({
                nestedRuby: document.querySelectorAll('ruby ruby').length,
                bodyHtml: document.body.innerHTML,
            })"""
        )
        self.assertEqual(res["nestedRuby"], 0, "Must never nest <ruby><ruby>")
        self.assertIn("わがはい", res["bodyHtml"])
        self.assertNoPageErrors(sess)

    @e2e_meta(2, "F6", "T2-F6-03")
    @target_milestone("M3")
    def test_t2_f6_03_image_only_fixed_layout_epub_accepted_and_opened_in_original_reader(self) -> None:
        sess = self.new_session("t2_f6_03", viewport=(1280, 800))
        page = sess.open()
        sess.upload_library_files(self.fixtures.scanned_image_epub, timeout_ms=30_000)
        sess.confirm_import_preview()
        sess.open_book_in_reader("スキャン画像版EPUB")
        iframe = page.locator("section iframe").first
        iframe.wait_for(state="visible", timeout=15_000)
        self.assertGreater(sess.reader_frame().locator("img").count(), 0)
        self.assertNoPageErrors(sess)

    @e2e_meta(2, "F6", "T2-F6-04")
    @target_milestone("M3")
    def test_t2_f6_04_nested_url_encoded_and_cjk_svg_paths_resolve(self) -> None:
        sess = self.new_session("t2_f6_04", viewport=(1280, 800))
        page = sess.open()
        sess.upload_library_files(self.fixtures.styled_rich_epub)
        sess.confirm_import_preview()
        sess.open_book_in_reader("リッチ装飾EPUB原書")
        iframe = page.locator("section iframe").first
        iframe.wait_for(state="visible", timeout=15_000)
        sess.open_reader_toc("toc")
        page.locator('[role="dialog"] button', has_text="第3章").first.click()
        page.wait_for_timeout(400)
        img_ok = sess.reader_frame().evaluate(
            "() => { const i = document.querySelector('img'); return Boolean(i && i.complete && i.naturalWidth > 0); }"
        )
        self.assertTrue(img_ok)
        self.assertNoPageErrors(sess)

    @e2e_meta(2, "F6", "T2-F6-05")
    @target_milestone("M3")
    def test_t2_f6_05_epub_without_toc_uses_spine_and_heading_navigation(self) -> None:
        sess = self.new_session("t2_f6_05", viewport=(1280, 800))
        page = sess.open()
        sess.upload_library_files(self.fixtures.no_toc_epub)
        sess.confirm_import_preview()
        sess.open_book_in_reader("目次なしEPUB")
        iframe = page.locator("section iframe").first
        iframe.wait_for(state="visible", timeout=15_000)
        sess.wait_for_epub_base_text("冒頭の章")
        sess.open_reader_toc("toc")
        toc_btns = page.locator('[role="dialog"] button', has_text=re.compile(r"章|冒頭|続く"))
        self.assertGreaterEqual(toc_btns.count(), 2)
        ch2_btn = page.locator('[role="dialog"] button', has_text="続く章").first
        ch2_btn.wait_for(state="visible")
        ch2_btn.click()
        sess.wait_for_epub_base_text("続く章")
        sess.wait_for_epub_base_text("図書館で静かに本を開いた")
        self.assertNoPageErrors(sess)

    @e2e_meta(2, "F6", "T2-F6-06")
    @target_milestone("M3")
    def test_t2_f6_06_mobile_375x812_epub_iframe_and_bottom_card_lookup(self) -> None:
        sess = self.new_session("t2_f6_06", viewport=(375, 812))
        page = sess.open()
        sess.wait_for_dictionary_ready()
        sess.upload_library_files(self.fixtures.styled_rich_epub)
        sess.confirm_import_preview()
        sess.open_book_in_reader("リッチ装飾EPUB原書")
        iframe = page.locator("section iframe").first
        iframe.wait_for(state="visible", timeout=15_000)
        frame = sess.reader_frame()
        frame.locator("ruby", has_text="図書館").first.wait_for(state="visible", timeout=15_000)
        frame.locator("ruby", has_text="図書館").first.click()
        card = page.get_by_role('dialog', name=re.compile(r'^(查词|Look up)$'))
        card.wait_for(state="visible", timeout=10_000)
        box = card.bounding_box()
        self.assertLessEqual(box["x"] + box["width"], 376)
        self.assertNoPageErrors(sess)

    # =======================================================================
    # F7 Boundaries (5 cases)
    # =======================================================================

    @e2e_meta(2, "F7", "T2-F7-01")
    @target_milestone("M3")
    def test_t2_f7_01_legacy_pdf_book_without_source_blob_falls_back_to_reflow(self) -> None:
        sess = self.new_session("t2_f7_01", viewport=(1280, 800))
        page = sess.open()
        sess.seed_legacy_book_in_library(
            book_id="book:legacy-pdf-only",
            title="Legacy PDF Fallback",
            fmt="pdf",
            content="吾輩は猫である。\n図書館で本を読む。",
        )
        sess.reload()
        sess.open_book_in_reader("Legacy PDF Fallback")
        canvas = page.locator('[data-testid="reader-script-canvas"]')
        canvas.wait_for(state="visible", timeout=15_000)
        self.assertGreater(canvas.locator("[data-line]").count(), 0)
        self.assertNoPageErrors(sess)

    @e2e_meta(2, "F7", "T2-F7-02")
    @target_milestone("M3")
    def test_t2_f7_02_legacy_epub_book_without_source_blob_preserves_bookmarks_and_progress(self) -> None:
        sess = self.new_session("t2_f7_02", viewport=(1280, 800))
        page = sess.open()
        sess.seed_legacy_book_in_library(
            book_id="book:legacy-epub-only",
            title="Legacy EPUB Fallback",
            fmt="epub",
            content="第一行：吾輩は猫である。\n第二行：名前はまだ無い。\n第三行：図書館へ行った。",
            bookmarks=[{"id": "bm:1", "chapterIndex": 0, "lineIndex": 1, "label": "栞1", "snippet": "名前はまだ無い。", "createdAt": 1000}],
            progress={"chapterIndex": 0, "lineIndex": 1, "percentage": 50, "updatedAt": 1000},
        )
        sess.reload()
        sess.open_book_in_reader("Legacy EPUB Fallback")
        page.locator('[data-testid="reader-script-canvas"]').wait_for(state="visible", timeout=15_000)
        sess.open_reader_toc("bookmarks")
        self.assertIn("名前はまだ無い", page.locator('[role="dialog"]').inner_text())
        self.assertNoPageErrors(sess)

    @e2e_meta(2, "F7", "T2-F7-03")
    @target_milestone("M3")
    def test_t2_f7_03_corrupt_binary_in_book_sources_triggers_safe_reflow_fallback(self) -> None:
        sess = self.new_session("t2_f7_03", viewport=(1280, 800))
        page = sess.open()
        sess.upload_library_files(self.fixtures.text_styled_pdf)
        sess.confirm_import_preview()
        # Overwrite stored blob with invalid PDF bytes
        page.evaluate(
            """async () => {
                const db = await new Promise((res, rej) => {
                    const r = indexedDB.open('uku-book-sources', 1);
                    r.onsuccess = () => res(r.result);
                    r.onerror = () => rej(r.error);
                });
                const tx = db.transaction('sources', 'readwrite');
                const store = tx.objectStore('sources');
                const all = await new Promise((res) => { const g = store.getAll(); g.onsuccess = () => res(g.result); });
                for (const rec of all) {
                    rec.blob = new Blob(['CORRUPTED_BYTES'], { type: 'application/pdf' });
                    store.put(rec);
                }
                await new Promise((res) => { tx.oncomplete = res; });
                db.close();
            }"""
        )
        sess.open_book_in_reader("吾輩は猫である")
        page.locator('[data-testid="reader-script-canvas"]').wait_for(state="visible", timeout=15_000)
        self.assertNoPageErrors(sess)

    @e2e_meta(2, "F7", "T2-F7-04")
    @baseline_ready
    def test_t2_f7_04_empty_reader_state_after_deleting_active_book(self) -> None:
        sess = self.new_session("t2_f7_04", viewport=(1280, 800))
        page = sess.open()
        sess.nav_tab("library")
        for title in ("放課後の約束", "夢十夜", "銀河鉄道の夜"):
            sess.delete_book(title)
        sess.nav_tab("reader")
        page.locator('button', has_text=re.compile(r"^(返回台本库|Back to Script Library)$")).wait_for(state="visible")
        self.assertRegex(page.locator("section").inner_text(), r"还没有打开的台本|No script open")
        self.assertNoPageErrors(sess)

    @e2e_meta(2, "F7", "T2-F7-05")
    @baseline_ready
    def test_t2_f7_05_reflow_font_size_clamped_to_14_and_40_px(self) -> None:
        sess = self.new_session("t2_f7_05", viewport=(1280, 800))
        page = sess.open()
        sess.write_local_storage("furigana_reader_prefs_v3", json.dumps({"fontSize": 99}))
        sess.reload()
        sess.open_book_in_reader("夢十夜")
        canvas = page.locator('[data-testid="reader-script-canvas"]')
        canvas.wait_for(state="visible")
        self.assertEqual(canvas.evaluate("(el) => getComputedStyle(el).fontSize"), "40px")
        sess.write_local_storage("furigana_reader_prefs_v3", json.dumps({"fontSize": 4}))
        sess.reload()
        sess.open_book_in_reader("夢十夜")
        self.assertEqual(canvas.evaluate("(el) => getComputedStyle(el).fontSize"), "14px")
        self.assertNoPageErrors(sess)

    # =======================================================================
    # F8 Boundaries (5 cases)
    # =======================================================================

    @e2e_meta(2, "F8", "T2-F8-01")
    @baseline_ready
    def test_t2_f8_01_workbench_export_disabled_while_loading_and_empty_text_safe(self) -> None:
        sess = self.new_session("t2_f8_01", viewport=(1280, 800))
        held = []

        def hold_manifest(route):
            held.append(route)

        sess.context.route("**/dict/manifest.json", hold_manifest)
        page = sess.page
        with page.expect_request("**/dict/manifest.json"):
            page.goto(sess.base_url + "/", wait_until="domcontentloaded")
        btn = page.locator('[data-testid="workbench-export-submit-btn"]')
        btn.wait_for(state="visible", timeout=15_000)
        self.assertGreater(len(held), 0, "Expected /dict/manifest.json request while dictionary is loading")
        self.assertTrue(btn.is_disabled(), "Export button must be disabled while dictionary is loading")

        for route in held:
            route.continue_()
        sess.context.unroute("**/dict/manifest.json")
        sess.wait_for_dictionary_ready()
        self.assertFalse(btn.is_disabled(), "Export button must enable once dictionary is ready")

        textarea = page.locator("section textarea").first
        textarea.fill("")
        page.wait_for_timeout(300)
        self.assertTrue(page.locator('[data-testid="preview-card"]').is_visible())
        self.assertNoPageErrors(sess)

    @e2e_meta(2, "F8", "T2-F8-02")
    @baseline_ready
    def test_t2_f8_02_long_500_line_script_paginates_preview_200_and_exports_all(self) -> None:
        sess = self.new_session("t2_f8_02", viewport=(1280, 800), disable_file_picker=True)
        page = sess.open()
        sess.wait_for_dictionary_ready()
        page.locator('section input[type="file"][multiple]').first.set_input_files(str(self.fixtures.long_500_lines_txt))
        preview = page.locator('[data-testid="preview-card"]')
        page.wait_for_function(
            "() => document.querySelectorAll('[data-testid=\"preview-card\"] [id^=\"script-line-\"]').length === 200",
            timeout=25_000,
        )
        self.assertEqual(preview.locator('[id^="script-line-"]').count(), 200)
        page.locator('[data-testid="workbench-export-submit-btn"]').click()
        with page.expect_download(timeout=20_000) as dl_info:
            page.locator('[data-testid="export-format-option-txt"]').click()
        dest = sess.download_dir / dl_info.value.suggested_filename
        dl_info.value.save_as(str(dest))
        exported_lines = [ln for ln in dest.read_text(encoding="utf-8").splitlines() if ln.strip()]
        self.assertGreaterEqual(len(exported_lines), 500)
        self.assertNoPageErrors(sess)

    @e2e_meta(2, "F8", "T2-F8-03")
    @baseline_ready
    def test_t2_f8_03_batch_processing_skips_corrupt_epub_without_aborting_valid_txt(self) -> None:
        sess = self.new_session("t2_f8_03", viewport=(1280, 800))
        page = sess.open()
        sess.wait_for_dictionary_ready()
        sess.nav_tab("batch_files")
        page.locator('section input[type="file"][multiple]').first.set_input_files(
            [str(self.fixtures.sample_txt), str(self.fixtures.corrupt_epub)]
        )
        page.wait_for_timeout(400)
        page.locator('button', has_text=re.compile(r"^(全部导出|Export All)$")).click()
        with page.expect_download(timeout=25_000):
            page.locator('[role="dialog"] button', has_text=".TXT").click()
        done = page.locator('[role="dialog"][aria-modal="true"]')
        done.wait_for(state="visible", timeout=20_000)
        done.locator('button', has_text=re.compile(r"^(确定|OK)$")).click()
        self.assertRegex(page.locator("section").inner_text(), r"无法读取|Failed|已完成|Done")
        self.assertGreater(page.locator('section button', has_text=re.compile(r"^(移除|Remove)$")).count(), 0)
        self.assertNoPageErrors(sess)

    @e2e_meta(2, "F8", "T2-F8-04")
    @baseline_ready
    def test_t2_f8_04_workbench_save_preserves_pdf_layout_for_batch_pdf_export(self) -> None:
        sess = self.new_session("t2_f8_04", viewport=(1280, 800))
        page = sess.open()
        sess.wait_for_dictionary_ready()
        sess.upload_library_files(self.fixtures.text_styled_pdf)
        sess.confirm_import_preview()
        sess.open_book_context_menu("吾輩は猫である")
        page.locator('[role="dialog"] button', has_text=re.compile(r"^(在工作台打开|Open in Workbench)$")).click()
        page.locator('[data-testid="preview-card"] ruby rt').first.wait_for(state="visible", timeout=15_000)
        page.locator('[data-testid="workbench-export-submit-btn"]').click()
        page.locator('[role="dialog"] button', has_text=re.compile(r"^(存入台本库|Save to Script Library)$")).click()
        page.locator('[role="status"]').first.wait_for(state="visible")
        # Wait for libraryStorage's 1200ms debounced IndexedDB persistence to flush
        page.wait_for_timeout(1600)
        lib_data = sess.inspect_idb_store("furigana-library-db", "library")
        self.assertGreater(len(lib_data), 0)
        books = list(lib_data[0]["books"].values())
        pdf_books = [b for b in books if b.get("format") == "pdf"]
        self.assertGreater(len(pdf_books), 0)
        self.assertIn("pdfLayout", pdf_books[0])
        self.assertNoPageErrors(sess)

    @e2e_meta(2, "F8", "T2-F8-05")
    @baseline_ready
    def test_t2_f8_05_glossary_override_applies_across_workbench_batch_and_reader(self) -> None:
        sess = self.new_session("t2_f8_05", viewport=(1280, 800))
        page = sess.open()
        sess.wait_for_dictionary_ready()
        page.locator('button', has_text=re.compile(r"^(专名词典|Glossary)$")).first.click()
        dlg = page.locator('[role="dialog"][aria-modal="true"]')
        dlg.wait_for(state="visible")
        dlg.locator('input[placeholder*="小日向"]').fill("小日向")
        dlg.locator('input[placeholder*="こひなた"]').fill("こひなた")
        dlg.locator('button[type="submit"]').click()
        dlg.locator('li', has_text="小日向").wait_for(state="visible")
        page.keyboard.press("Escape")
        dlg.wait_for(state="detached")

        page.locator('input[placeholder*="台本标题"], input[placeholder*="Script title"]').first.fill("GlossarySync")
        page.locator("section textarea").first.fill("小日向さんは図書館に行く。")
        preview = page.locator('[data-testid="preview-card"]')
        page.wait_for_function(
            "() => (document.querySelector('[data-testid=\"preview-card\"]')?.innerText || '').includes('こひなた')",
            timeout=15_000,
        )
        self.assertIn("こひなた", preview.inner_text())

        page.locator('[data-testid="workbench-export-submit-btn"]').click()
        page.locator('[role="dialog"] button', has_text=re.compile(r"^(存入台本库|Save to Script Library)$")).click()
        page.locator('[role="status"]').first.wait_for(state="visible")

        sess.open_book_in_reader("GlossarySync")
        canvas = page.locator('[data-testid="reader-script-canvas"]')
        canvas.locator("ruby rt").first.wait_for(state="visible", timeout=15_000)
        self.assertIn("こひなた", canvas.inner_text())
        self.assertNoPageErrors(sess)

    # =======================================================================
    # F9 Boundaries (5 cases)
    # =======================================================================

    @e2e_meta(2, "F9", "T2-F9-01")
    @target_milestone("M4")
    def test_t2_f9_01_vertical_scanned_pdf_ocr_overlay_alignment(self) -> None:
        sess = self.new_session("t2_f9_01", viewport=(1280, 800))
        page = sess.open()
        sess.wait_for_dictionary_ready()
        sess.upload_library_files(self.fixtures.vertical_scanned_pdf, timeout_ms=120_000)
        sess.confirm_import_preview(timeout_ms=120_000)
        sess.open_book_in_reader("vertical_scanned")
        page.locator("section canvas").first.wait_for(state="visible", timeout=15_000)
        page.locator("section ruby rt").first.wait_for(state="visible", timeout=120_000)

        base_text = sess.extract_reader_base_text()
        self.assertTrue(any(tok in base_text for tok in ("吾輩", "猫", "名前", "図書館")), f"Expected vertical OCR text, got {base_text!r}")

        geom = page.evaluate(
            """() => {
                const c = document.querySelector('section canvas')?.getBoundingClientRect();
                const r = document.querySelector('section ruby')?.getBoundingClientRect();
                const parent = document.querySelector('section ruby')?.closest('[data-vertical], [style*="writing-mode"], div');
                const wm = parent ? getComputedStyle(parent).writingMode : '';
                const dv = document.querySelector('section [data-vertical]')?.getAttribute('data-vertical');
                return { c: c?.toJSON(), r: r?.toJSON(), wm, dv };
            }"""
        )
        self.assertIsNotNone(geom["c"])
        self.assertIsNotNone(geom["r"])
        self.assertGreater(geom["r"]["width"], 0)
        self.assertGreaterEqual(geom["r"]["left"], geom["c"]["left"] - 4.0)
        self.assertLessEqual(geom["r"]["right"], geom["c"]["right"] + 4.0)
        self.assertGreaterEqual(geom["r"]["top"], geom["c"]["top"] - 4.0)
        self.assertLessEqual(geom["r"]["bottom"], geom["c"]["bottom"] + 4.0)

        cached = sess.inspect_idb_store("uku-ocr-cache", "pages")
        boxes = cached[0]["pageResult"]["boxes"] if cached else []
        is_vertical = (
            str(geom["wm"]).startswith("vertical")
            or geom["dv"] == "true"
            or any(b.get("vertical") is True or b.get("height", 0) > b.get("width", 0) for b in boxes)
        )
        self.assertTrue(is_vertical, f"Expected vertical orientation metadata/CSS, got geom={geom}, boxes={boxes}")
        self.assertNoPageErrors(sess)

    @e2e_meta(2, "F9", "T2-F9-02")
    @target_milestone("M4")
    def test_t2_f9_02_printed_furigana_filtering_excludes_small_ruby_on_scan(self) -> None:
        sess = self.new_session("t2_f9_02", viewport=(1280, 800))
        page = sess.open()
        sess.wait_for_dictionary_ready()
        sess.upload_library_files(self.fixtures.printed_ruby_scan_pdf, timeout_ms=120_000)
        sess.confirm_import_preview(timeout_ms=120_000)
        sess.open_book_in_reader("printed_ruby_scan")
        page.locator("section ruby rt").first.wait_for(state="visible", timeout=120_000)
        base_text = sess.extract_reader_base_text()
        self.assertIn("吾輩", base_text)
        self.assertIn("図書館", base_text)
        self.assertNotIn("わがはい", base_text)
        self.assertNotIn("としょかん", base_text)
        readings = page.locator('[data-testid="original-ocr-overlay"] ruby rt').all_text_contents()
        self.assertNotIn("わがはい", readings)
        self.assertNotIn("としょかん", readings)
        self.assertIn("ねこ", readings)
        cached = sess.inspect_idb_store("uku-ocr-cache", "pages")
        self.assertGreater(len(cached), 0)
        boxes = cached[0]["pageResult"]["boxes"]
        self.assertFalse(any(b.get("role") == "ruby" for b in boxes))
        self.assertFalse(any(b.get("text", "").strip() in ("わがはい", "としょかん") for b in boxes))
        self.assertNoPageErrors(sess)

    @e2e_meta(2, "F9", "T2-F9-03")
    @target_milestone("M4")
    def test_t2_f9_03_ocr_worker_failure_surfaces_recoverable_notice_without_crash(self) -> None:
        sess = self.new_session("t2_f9_03", viewport=(1280, 800))
        page = sess.open()
        sess.open_reading_tools()
        page.locator('button[role="switch"][aria-label*="扫描"], button[role="switch"][aria-label*="scanned"]').first.click()
        sess.close_reading_tools()
        sess.upload_library_files(self.fixtures.hybrid_pdf, timeout_ms=30_000)
        sess.confirm_import_preview()
        sess.open_book_in_reader("ハイブリッド原書PDF")
        page.locator("section canvas").first.wait_for(state="visible", timeout=15_000)
        page.keyboard.press("ArrowRight")
        page.wait_for_function(
            "() => (document.querySelector('.reader-capsule')?.innerText || '').includes('2')",
            timeout=10_000,
        )

        # Now fail NDLOCR-Lite asset loading before clicking manual OCR Page
        sess.context.route("**/vendor/ndlocr-lite/**", lambda r: r.fulfill(status=500, body="error"))
        sess.reader_ocr_page_button().first.click()
        page.wait_for_function(
            """() => {
                const els = Array.from(document.querySelectorAll('[role="alert"], [role="status"], .glass-toast'));
                return els.some(el => {
                    const cs = getComputedStyle(el);
                    const txt = (el.textContent || '').trim();
                    return parseFloat(cs.opacity || '1') > 0 && /OCR|ocr|识别|失敗|失败|failed|error|模型|异常|重试|Retry/i.test(txt);
                });
            }""",
            timeout=15_000,
        )
        self.assertTrue(page.locator("section canvas").first.is_visible())
        self.assertNoPageErrors(sess)

    @e2e_meta(2, "F9", "T2-F9-04")
    @target_milestone("M4")
    def test_t2_f9_04_rapid_page_turn_aborts_stale_pdf_ocr_request_cleanly(self) -> None:
        sess = self.new_session("t2_f9_04", viewport=(1280, 800))
        call_idx = {"n": 0}

        def staged_ocr(route, _raw):
            call_idx["n"] += 1
            n = call_idx["n"]
            if n == 1:
                sess.page.wait_for_timeout(900)
                txt = "第一頁古いテキスト"
            else:
                txt = "第二頁新しいテキスト"
            route.fulfill(
                status=200,
                content_type="application/json",
                body=json.dumps({"width": 1240, "height": 1754, "boxes": [{"x": 120, "y": 200, "width": 500, "height": 60, "text": txt}]}),
            )

        state = sess.enable_apple_vision_ocr_mock(custom_ocr_handler=staged_ocr)
        page = sess.open("?desktop=1")
        sess.upload_library_files(self.fixtures.text_styled_pdf, timeout_ms=30_000)
        sess.confirm_import_preview()
        sess.open_book_in_reader("吾輩は猫である")
        page.locator("section canvas").first.wait_for(state="visible", timeout=15_000)
        sess.reader_ocr_page_button().first.click()
        page.wait_for_timeout(100)
        page.keyboard.press("ArrowRight")
        page.wait_for_timeout(1200)
        self.assertNotIn("第一頁古いテキスト", page.locator("section").inner_text())
        for book_pages in state["ocr_cache"].values():
            p2 = book_pages.get("pdf:page:2")
            if p2:
                p2_txt = " ".join(b.get("text", "") for b in p2.get("boxes", []))
                self.assertNotIn("第一頁古いテキスト", p2_txt)
        self.assertGreater(len(state["posted_jpeg_sizes"]), 0)
        self.assertNoPageErrors(sess)

    @e2e_meta(2, "F9", "T2-F9-05")
    @target_milestone("M4")
    def test_t2_f9_05_zooming_pdf_canvas_keeps_normalized_ocr_overlay_aligned(self) -> None:
        sess = self.new_session("t2_f9_05", viewport=(1280, 800))
        page = sess.open()
        sess.wait_for_dictionary_ready()
        sess.upload_library_files(self.fixtures.scanned_pdf, timeout_ms=120_000)
        sess.confirm_import_preview(timeout_ms=120_000)
        sess.open_book_in_reader("scanned")
        page.locator("section ruby").first.wait_for(state="visible", timeout=120_000)

        def ratio():
            return page.evaluate(
                """() => {
                    const c = document.querySelector('section canvas').getBoundingClientRect();
                    const r = document.querySelector('section ruby').getBoundingClientRect();
                    return (r.left - c.left) / c.width;
                }"""
            )

        r1 = ratio()
        page.locator('button[aria-label*="放大"], button[aria-label*="Zoom in" i], button:has-text("+")').first.click()
        page.wait_for_timeout(300)
        r2 = ratio()
        self.assertAlmostEqual(r1, r2, delta=0.03)
        self.assertNoPageErrors(sess)

    # =======================================================================
    # F10 Boundaries (5 cases)
    # =======================================================================

    @e2e_meta(2, "F10", "T2-F10-01")
    @target_milestone("M4")
    def test_t2_f10_01_vertical_image_only_epub_ocr_overlay_alignment(self) -> None:
        sess = self.new_session("t2_f10_01", viewport=(1280, 800))
        page = sess.open()
        sess.wait_for_dictionary_ready()
        sess.upload_library_files(self.fixtures.vertical_tategaki_epub)
        sess.confirm_import_preview()
        sess.open_book_in_reader("縦書き小説EPUB")
        sess.open_reader_toc("toc")
        page.locator('[role="dialog"] button', has_text="付録").first.click()
        button = page.get_by_test_id("reader-ocr-page")
        button.wait_for(state="visible")
        if button.get_attribute("aria-busy") != "true" and not page.get_by_test_id("original-ocr-box").count():
            button.click()
        page.wait_for_function(
            "() => document.querySelectorAll('section ruby rt').length > 0 || (document.querySelector('section iframe')?.contentDocument?.querySelectorAll('ruby rt').length || 0) > 0",
            timeout=120_000,
        )
        base_text = sess.extract_reader_base_text()
        self.assertTrue(any(tok in base_text for tok in ("付録", "図書館", "地図", "小日向")), f"Expected appendix OCR text, got {base_text!r}")

        bounds = page.evaluate(
            """() => {
                const sec = document.querySelector('section')?.getBoundingClientRect();
                const iframe = document.querySelector('section iframe');
                const ir = iframe?.getBoundingClientRect();
                const ruby = document.querySelector('section ruby') || iframe?.contentDocument?.querySelector('ruby');
                const rr = ruby?.getBoundingClientRect();
                const inIframe = Boolean(!document.querySelector('section ruby') && iframe?.contentDocument?.querySelector('ruby'));
                const container = inIframe ? iframe.contentDocument.documentElement.getBoundingClientRect() : (ir || sec);
                const parent = ruby?.closest('[data-vertical], [style*="writing-mode"], div');
                const wm = parent ? getComputedStyle(parent).writingMode : '';
                const dv = document.querySelector('section [data-vertical]')?.getAttribute('data-vertical');
                return { container: container?.toJSON(), rr: rr?.toJSON(), inIframe, wm, dv };
            }"""
        )
        self.assertIsNotNone(bounds["rr"])
        self.assertGreater(bounds["rr"]["width"], 0)
        if not bounds["inIframe"] and bounds["container"]:
            self.assertGreaterEqual(bounds["rr"]["left"], bounds["container"]["left"] - 4.0)
            self.assertLessEqual(bounds["rr"]["right"], bounds["container"]["right"] + 4.0)
        cached = sess.inspect_idb_store("uku-ocr-cache", "pages")
        boxes = [b for e in cached for b in e["pageResult"].get("boxes", [])]
        is_vertical = (
            str(bounds["wm"]).startswith("vertical")
            or bounds["dv"] == "true"
            or any(b.get("vertical") is True or b.get("height", 0) > b.get("width", 0) for b in boxes)
        )
        self.assertTrue(is_vertical, f"Expected vertical OCR orientation on appendix, got bounds={bounds}, boxes={boxes}")
        self.assertNoPageErrors(sess)

    @e2e_meta(2, "F10", "T2-F10-02")
    @target_milestone("M4")
    def test_t2_f10_02_multi_image_epub_page_keys_distinct_overlays(self) -> None:
        sess = self.new_session("t2_f10_02", viewport=(1280, 800))
        page = sess.open()
        sess.wait_for_dictionary_ready()
        sess.upload_library_files(self.fixtures.multi_image_epub)
        sess.confirm_import_preview()
        sess.open_book_in_reader("複数画像EPUB")
        page.locator("section iframe").first.wait_for(state="visible", timeout=15_000)
        sess.reader_ocr_page_button().first.click()
        page.get_by_test_id("original-ocr-overlay").filter(has=page.get_by_test_id("original-ocr-box")).nth(1).wait_for(state="visible", timeout=120_000)
        cached = sess.inspect_idb_store("uku-ocr-cache", "pages")
        keys = {e["pageKey"] for e in cached}
        self.assertGreaterEqual(len(keys), 2, f"Expected separate pageKeys per image, got {keys}")
        self.assertTrue(all(e["pageResult"].get("engineUsed") == "ndlocr-lite" for e in cached))
        ocr_text = " ".join(b.get("text", "") for e in cached for b in e["pageResult"].get("boxes", []))
        self.assertIn("吾輩", ocr_text)
        self.assertIn("図書館", ocr_text)
        self.assertNoPageErrors(sess)

    @e2e_meta(2, "F10", "T2-F10-03")
    @target_milestone("M4")
    def test_t2_f10_03_narrow_320px_epub_image_ocr_and_bottom_card_lookup(self) -> None:
        sess = self.new_session("t2_f10_03", viewport=(320, 568))
        page = sess.open()
        sess.wait_for_dictionary_ready()
        sess.upload_library_files(self.fixtures.scanned_image_epub, timeout_ms=30_000)
        sess.confirm_import_preview()
        sess.open_book_in_reader("スキャン画像版EPUB")
        sess.click_first_reader_ruby(timeout_ms=120_000)
        card = page.get_by_role("dialog", name="查词", exact=True)
        card.wait_for(state="visible", timeout=10_000)
        overflow = page.evaluate("() => document.documentElement.scrollWidth - document.documentElement.clientWidth")
        self.assertLessEqual(overflow, 0)
        self.assertNoPageErrors(sess)

    @e2e_meta(2, "F10", "T2-F10-04")
    @target_milestone("M4")
    def test_t2_f10_04_epub_ocr_failure_keeps_original_epub_readable(self) -> None:
        sess = self.new_session("t2_f10_04", viewport=(1280, 800))

        def fail_ocr(route, _raw):
            route.fulfill(status=500, content_type="application/json", body='{"ok":false,"error":"ocr-failed"}')

        state = sess.enable_apple_vision_ocr_mock(custom_ocr_handler=fail_ocr)
        page = sess.open("?desktop=1")
        sess.open_reading_tools()
        page.locator('[aria-label="识别引擎"] [data-opt="apple-vision"]').click()
        sess.close_reading_tools()
        sess.upload_library_files(self.fixtures.mixed_image_epub)
        sess.confirm_import_preview()
        sess.open_book_in_reader("本文画像混合EPUB")
        iframe = page.locator("section iframe").first
        iframe.wait_for(state="visible", timeout=15_000)
        sess.reader_ocr_page_button().first.click()
        page.get_by_test_id("reader-ocr-status").filter(has_text="本地 OCR 识别失败").wait_for(state="visible")
        self.assertGreater(len(state["posted_jpeg_sizes"]), 0)
        sess.wait_for_epub_base_text("案内板の前で")
        self.assertNoPageErrors(sess)

    @e2e_meta(2, "F10", "T2-F10-05")
    @target_milestone("M4")
    def test_t2_f10_05_decorative_16x16_icon_not_misclassified_for_auto_ocr(self) -> None:
        sess = self.new_session("t2_f10_05", viewport=(1280, 800))
        obs = sess.observe_ndlocr_requests()
        page = sess.open()
        sess.upload_library_files(self.fixtures.mixed_image_epub)
        sess.confirm_import_preview()
        sess.open_book_in_reader("本文画像混合EPUB")
        page.locator("section iframe").first.wait_for(state="visible", timeout=15_000)
        page.wait_for_timeout(1500)
        # Prose page with tiny 16x16 icon + inline sign must not auto-trigger NDLOCR-Lite
        self.assertEqual(obs["all"], 0)
        self.assertEqual(len(sess.inspect_idb_store("uku-ocr-cache", "pages")), 0)
        self.assertNoPageErrors(sess)


if __name__ == "__main__":
    unittest.main()
