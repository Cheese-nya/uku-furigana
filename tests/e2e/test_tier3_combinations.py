"""Tier 3 E2E Cross-Feature Pairwise Combination Tests (12 cases)."""

from __future__ import annotations

import re
import unittest

from tests.e2e.fixtures_gen import ENCRYPTED_PDF_PASSWORD
from tests.e2e.harness import (
    BaseE2ETestCase,
    baseline_ready,
    e2e_meta,
    target_milestone,
)


class TestTier3Combinations(BaseE2ETestCase):
    """Tier 3: pairwise feature interactions across F1–F10 (12 tests)."""

    @e2e_meta(3, "F1+F2", "T3-01")
    @target_milestone("M1")
    def test_t3_01_icon_and_ocr_settings_across_theme_locale_and_viewports(self) -> None:
        for vp in ((375, 812), (1280, 800)):
            with self.subTest(viewport=vp):
                sess = self.new_session(f"t3_01_{vp[0]}", viewport=vp)
                sess.enable_desktop_status_mock(apple_vision_available=True)
                page = sess.open("?desktop=1")
                sess.set_theme("dark")
                sess.set_locale("en")
                if vp[0] >= 768:
                    icon = page.locator('[data-testid="app-brand-icon"]')
                    self.assertTrue(icon.is_visible())
                    self.assertGreater(icon.evaluate("(e) => e.naturalWidth"), 0)
                sess.open_reading_tools()
                page.locator('[aria-label="Recognition engine"]').wait_for(state="visible")
                overflow_en = page.evaluate("() => { const b = document.querySelector('.modal-body'); return b.scrollWidth - b.clientWidth; }")
                self.assertLessEqual(overflow_en, 0)
                sess.close_reading_tools()

                sess.set_theme("light")
                sess.set_locale("zh-CN")
                sess.open_reading_tools()
                page.locator('[aria-label="识别引擎"]').wait_for(state="visible")
                overflow_zh = page.evaluate("() => { const b = document.querySelector('.modal-body'); return b.scrollWidth - b.clientWidth; }")
                self.assertLessEqual(overflow_zh, 0)
                self.assertNoPageErrors(sess)

    @e2e_meta(3, "F3+F5+F9", "T3-02")
    @target_milestone("M2", "M3", "M4")
    def test_t3_02_scanned_pdf_original_ocr_lookup_bookmark_progress_reload(self) -> None:
        sess = self.new_session("t3_02", viewport=(1280, 800))
        obs = sess.observe_ndlocr_requests()
        page = sess.open()
        sess.wait_for_dictionary_ready()
        sess.upload_library_files(self.fixtures.scanned_pdf, timeout_ms=120_000)
        sess.confirm_import_preview(timeout_ms=120_000)
        sess.open_book_in_reader("scanned")
        page.locator("section canvas").first.wait_for(state="visible", timeout=15_000)
        page.locator("section ruby").first.wait_for(state="visible", timeout=120_000)
        sess.click_first_reader_ruby(timeout_ms=120_000)
        page.locator('[role="dialog"][aria-label="查词"], [role="dialog"][aria-label="Look up"]').first.wait_for(state="visible", timeout=10_000)
        page.keyboard.press("Escape")
        page.keyboard.press("b")
        page.wait_for_timeout(250)

        cached = sess.inspect_idb_store("uku-ocr-cache", "pages")
        self.assertGreater(len(cached), 0)
        ts_before = {e["pageKey"]: e["updatedAt"] for e in cached}
        manifest_before = obs["manifest"]

        sess.reload()
        sess.open_book_in_reader("scanned")
        page.locator("section ruby rt").first.wait_for(state="visible", timeout=15_000)
        self.assertEqual(obs["manifest"], manifest_before)
        cached_after = sess.inspect_idb_store("uku-ocr-cache", "pages")
        self.assertEqual({e["pageKey"]: e["updatedAt"] for e in cached_after}, ts_before)
        sess.open_reader_toc("bookmarks")
        self.assertNotIn("还没有书签", page.locator('[role="dialog"]').inner_text())
        self.assertNoPageErrors(sess)

    @e2e_meta(3, "F3+F6+F10", "T3-03")
    @target_milestone("M2", "M3", "M4")
    def test_t3_03_mixed_epub_original_ocr_sepia_bilingual_and_search(self) -> None:
        sess = self.new_session("t3_03", viewport=(1280, 800))
        sess.enable_microsoft_translate_mock("我是猫")
        page = sess.open()
        sess.wait_for_dictionary_ready()
        sess.upload_library_files(self.fixtures.mixed_image_epub)
        sess.confirm_import_preview()
        sess.open_book_in_reader("本文画像混合EPUB")
        iframe = page.locator("section iframe").first
        iframe.wait_for(state="visible", timeout=15_000)

        sess.open_reader_typography()
        page.locator('[role="dialog"] [data-opt="sepia"]').click()
        bilingual_sw = page.locator('[role="dialog"] button[role="switch"][aria-label*="对照"], [role="dialog"] button[role="switch"][aria-label*="Bilingual"]').first
        bilingual_sw.wait_for(state="visible")
        bilingual_sw.click()
        self.assertEqual(bilingual_sw.get_attribute("aria-checked"), "true")
        page.keyboard.press("Escape")

        sess.reader_ocr_page_button().first.click()
        page.wait_for_function(
            "() => document.querySelectorAll('section ruby rt').length > 0 || (document.querySelector('section iframe')?.contentDocument?.querySelectorAll('ruby rt').length || 0) > 0",
            timeout=120_000,
        )
        base_text = sess.extract_reader_base_text()
        self.assertTrue(any(tok in base_text for tok in ("吾輩", "猫")), f"Expected sign.png OCR text, got {base_text!r}")
        page.wait_for_function(
            """() => {
                const s = document.querySelector('section')?.innerText || '';
                const f = document.querySelector('section iframe')?.contentDocument?.body?.innerText || '';
                return s.includes('我是猫') || f.includes('我是猫');
            }""",
            timeout=15_000,
        )
        sess.open_reader_toc("search")
        page.locator('[role="dialog"] input[type="search"]').first.fill("看板")
        page.wait_for_timeout(250)
        self.assertGreater(page.locator('[role="dialog"] button', has_text="看板").count(), 0)
        self.assertEqual(page.locator("section[data-reader-theme]").get_attribute("data-reader-theme"), "sepia")
        self.assertNoPageErrors(sess)

    @e2e_meta(3, "F5+F8", "T3-04")
    @target_milestone("M3")
    def test_t3_04_pdf_import_original_reader_workbench_and_batch_export(self) -> None:
        sess = self.new_session("t3_04", viewport=(1280, 800))
        page = sess.open()
        sess.wait_for_dictionary_ready()
        sess.upload_library_files(self.fixtures.text_styled_pdf)
        sess.confirm_import_preview()
        sess.open_book_in_reader("吾輩は猫である")
        page.locator("section canvas").first.wait_for(state="visible", timeout=15_000)

        sess.open_book_context_menu("吾輩は猫である")
        page.locator('[role="dialog"] button', has_text=re.compile(r"^(在工作台打开|Open in Workbench)$")).click()
        page.locator('[data-testid="preview-card"] ruby rt').first.wait_for(state="visible", timeout=15_000)

        sess.nav_tab("batch_files")
        page.locator('button', has_text=re.compile(r"^(从台本库添加|Add from Library)$")).first.click()
        dlg = page.locator('[role="dialog"][aria-modal="true"]')
        dlg.wait_for(state="visible")
        dlg.locator('ul button', has_text="吾輩は猫である").first.click()
        dlg.locator('button', has_text=re.compile(r"^(添加所选|Add Selected)$")).click()
        dlg.wait_for(state="detached")
        page.locator('button', has_text=re.compile(r"^(全部导出|Export All)$")).click()
        with page.expect_download(timeout=30_000):
            page.locator('[role="dialog"] button', has_text=".DOCX").click()
        page.locator('[role="dialog"][aria-modal="true"] button', has_text=re.compile(r"^(确定|OK)$")).wait_for(state="visible", timeout=20_000)
        page.locator('[role="dialog"][aria-modal="true"] button', has_text=re.compile(r"^(确定|OK)$")).click()

        sess.open_book_in_reader("吾輩は猫である")
        page.locator("section canvas").first.wait_for(state="visible", timeout=15_000)
        self.assertNoPageErrors(sess)

    @e2e_meta(3, "F6+F8", "T3-05")
    @target_milestone("M3")
    def test_t3_05_epub_import_original_reader_workbench_and_batch_export_keep_styling(self) -> None:
        sess = self.new_session("t3_05", viewport=(1280, 800), disable_file_picker=True)
        page = sess.open()
        sess.wait_for_dictionary_ready()
        sess.upload_library_files(self.fixtures.styled_rich_epub)
        sess.confirm_import_preview()
        sess.open_book_in_reader("リッチ装飾EPUB原書")
        page.locator("section iframe").first.wait_for(state="visible", timeout=15_000)

        sess.open_book_context_menu("リッチ装飾EPUB原書")
        page.locator('[role="dialog"] button', has_text=re.compile(r"^(在工作台打开|Open in Workbench)$")).click()
        page.locator('[data-testid="preview-card"] ruby rt').first.wait_for(state="visible", timeout=15_000)
        page.locator('[data-testid="workbench-export-submit-btn"]').click()
        with page.expect_download(timeout=20_000):
            page.locator('[data-testid="export-format-option-txt"]').click()
        page.locator('[role="dialog"][aria-modal="true"] button', has_text=re.compile(r"^(完成|Done)$")).click()

        sess.open_book_in_reader("リッチ装飾EPUB原書")
        iframe = page.locator("section iframe").first
        iframe.wait_for(state="visible", timeout=15_000)
        bg = sess.reader_frame().evaluate("() => getComputedStyle(document.body).backgroundColor")
        self.assertIn("246", bg)
        self.assertNoPageErrors(sess)

    @e2e_meta(3, "F2+F4+F9", "T3-06")
    @target_milestone("M2", "M4")
    def test_t3_06_ocr_settings_control_auto_vs_manual_pdf_ocr_and_cache(self) -> None:
        sess = self.new_session("t3_06", viewport=(1280, 800))
        obs = sess.observe_ndlocr_requests()
        page = sess.open()
        sess.wait_for_dictionary_ready()
        sess.open_reading_tools()
        page.locator('button[role="switch"][aria-label*="扫描"]').click()
        sess.close_reading_tools()

        sess.upload_library_files(self.fixtures.hybrid_pdf, timeout_ms=30_000)
        page.locator('[data-testid="import-preview-step"]').wait_for(state="visible")
        sess.confirm_import_preview()
        self.assertEqual(obs["all"], 0)
        self.assertEqual(len(sess.inspect_idb_store("uku-ocr-cache", "pages")), 0)

        sess.open_book_in_reader("ハイブリッド原書PDF")
        page.locator("section canvas").first.wait_for(state="visible", timeout=15_000)
        page.keyboard.press("ArrowRight")
        page.locator('[data-testid="reader-ocr-page"][data-page-key="pdf:page:2"]').click()
        overlay = page.get_by_test_id("pdf-page-2").get_by_test_id("original-ocr-overlay")
        overlay.get_by_test_id("original-ocr-box").first.wait_for(state="visible", timeout=120_000)
        self.assertGreater(obs["all"], 0)
        base_text = overlay.inner_text()
        self.assertTrue(any(tok in base_text for tok in ("第二章", "スキャン", "図版", "図書館", "案内", "蔵書")), f"Expected page 2 OCR text, got {base_text!r}")
        cached = sess.inspect_idb_store("uku-ocr-cache", "pages")
        self.assertTrue(any(e["pageKey"] == "pdf:page:2" and e["pageResult"].get("engineUsed") == "ndlocr-lite" for e in cached))
        self.assertNoPageErrors(sess)

    @e2e_meta(3, "F2+F4+F10", "T3-07")
    @target_milestone("M1", "M2", "M4")
    def test_t3_07_apple_vision_engine_preference_used_for_epub_ocr_and_cached(self) -> None:
        sess = self.new_session("t3_07", viewport=(1280, 800))
        state = sess.enable_apple_vision_ocr_mock()
        page = sess.open("?desktop=1")
        sess.wait_for_dictionary_ready()
        sess.open_reading_tools()
        page.locator('[aria-label="识别引擎"] [data-opt="apple-vision"]').click()
        sess.close_reading_tools()

        sess.upload_library_files(self.fixtures.scanned_image_epub, timeout_ms=30_000)
        sess.confirm_import_preview()
        sess.open_book_in_reader("スキャン画像版EPUB")
        page.wait_for_function(
            "() => document.querySelectorAll('section ruby rt').length > 0 || (document.querySelector('section iframe')?.contentDocument?.querySelectorAll('ruby rt').length || 0) > 0",
            timeout=25_000,
        )
        self.assertGreater(state["native_ocr_calls"], 0)
        self.assertGreater(len(state["posted_jpeg_sizes"]), 0)
        all_cached = [res for pages in state["ocr_cache"].values() for res in pages.values()]
        self.assertTrue(any(r.get("engineUsed") == "apple-vision" for r in all_cached))
        self.assertNoPageErrors(sess)

    @e2e_meta(3, "F3+F7", "T3-08")
    @target_milestone("M2", "M3")
    def test_t3_08_new_pdf_and_legacy_pdf_coexist_after_reload(self) -> None:
        sess = self.new_session("t3_08", viewport=(1280, 800))
        page = sess.open()
        sess.upload_library_files(self.fixtures.text_styled_pdf)
        sess.confirm_import_preview(title="New Original PDF")
        sess.seed_legacy_book_in_library(
            book_id="book:legacy-coexist-pdf",
            title="Legacy Reflow PDF",
            fmt="pdf",
            content="旧データの台本テキスト。\n図書館で読んだ。",
        )
        sess.reload()

        sess.open_book_in_reader("New Original PDF")
        page.locator("section canvas").first.wait_for(state="visible", timeout=15_000)
        page.locator('.reader-capsule button[aria-label="返回台本库"], .reader-capsule button[aria-label="Back to Script Library"]').click()

        sess.open_book_in_reader("Legacy Reflow PDF")
        page.locator('[data-testid="reader-script-canvas"]').wait_for(state="visible", timeout=15_000)
        self.assertNoPageErrors(sess)

    @e2e_meta(3, "F3+F4+F5", "T3-09")
    @target_milestone("M2", "M3")
    def test_t3_09_duplicate_merge_preserves_progress_and_bookmarks_in_original_pdf(self) -> None:
        sess = self.new_session("t3_09", viewport=(1280, 800))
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
        page.locator('.reader-capsule button[aria-label="返回台本库"], .reader-capsule button[aria-label="Back to Script Library"]').click()

        sess.upload_library_files(self.fixtures.text_styled_pdf)
        sess.confirm_import_preview(duplicate_mode="merge")
        sess.open_book_in_reader("吾輩は猫である")
        page.locator("section canvas").first.wait_for(state="visible", timeout=15_000)
        sess.open_reader_toc("bookmarks")
        self.assertNotIn("还没有书签", page.locator('[role="dialog"]').inner_text())
        self.assertNoPageErrors(sess)

    @e2e_meta(3, "F5+F6+Glossary", "T3-10")
    @target_milestone("M3")
    def test_t3_10_glossary_override_syncs_across_original_pdf_and_epub(self) -> None:
        sess = self.new_session("t3_10", viewport=(1280, 800))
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

        sess.upload_library_files(self.fixtures.text_styled_pdf)
        sess.confirm_import_preview()
        sess.open_book_in_reader("吾輩は猫である")
        page.locator("section ruby rt").first.wait_for(state="visible", timeout=20_000)
        self.assertIn("こひなた", page.locator("section").inner_text())
        page.locator('.reader-capsule button[aria-label="返回台本库"], .reader-capsule button[aria-label="Back to Script Library"]').click()

        sess.upload_library_files(self.fixtures.styled_rich_epub)
        sess.confirm_import_preview()
        sess.open_book_in_reader("リッチ装飾EPUB原書")
        iframe = page.locator("section iframe").first
        iframe.wait_for(state="visible", timeout=15_000)
        frame = sess.reader_frame()
        frame.locator("ruby rt").first.wait_for(state="visible", timeout=20_000)
        self.assertIn("こひなた", frame.locator("body").inner_text())
        self.assertNoPageErrors(sess)

    @e2e_meta(3, "F7+F8", "T3-11")
    @baseline_ready
    def test_t3_11_reflow_reader_and_workbench_linked_reading_edits(self) -> None:
        sess = self.new_session("t3_11", viewport=(1280, 800))
        page = sess.open()
        sess.wait_for_dictionary_ready()
        page.locator('input[placeholder*="台本标题"], input[placeholder*="Script title"]').first.fill("LinkedEditScript")
        page.locator("section textarea").first.fill("図書館で新しい本を読む。")
        page.wait_for_function(
            "() => (document.querySelector('[data-testid=\"preview-card\"]')?.innerText || '').includes('図書館') && !document.querySelector('[data-testid=\"preview-card\"]')?.innerText.includes('正在注音') && document.querySelectorAll('[data-testid=\"preview-card\"] ruby rt').length > 0",
            timeout=15_000,
        )
        page.locator('[data-testid="workbench-export-submit-btn"]').click()
        page.locator('[role="dialog"] button', has_text=re.compile(r"^(存入台本库|Save to Script Library)$")).click()
        page.locator('[role="status"]').first.wait_for(state="visible")

        sess.open_book_in_reader("LinkedEditScript")
        canvas = page.locator('[data-testid="reader-script-canvas"]')
        canvas.locator("ruby").first.wait_for(state="visible", timeout=15_000)
        canvas.locator("ruby").first.click()
        lookup = page.locator('[role="dialog"][aria-label="查词"], [role="dialog"][aria-label="Look up"]').first
        lookup.wait_for(state="visible", timeout=10_000)
        lookup.locator('button', has_text=re.compile(r"^(改读音|Edit reading)$")).click()

        modal = page.locator('[data-correction-scope]')
        modal.wait_for(state="visible")
        modal.locator("input").fill("としょてすと")
        modal.locator('button', has_text=re.compile(r"^(应用|Apply)$")).click()
        modal.wait_for(state="detached")
        page.wait_for_function(
            "() => (document.querySelector('[data-testid=\"reader-script-canvas\"]')?.innerText || '').includes('としょてすと')",
            timeout=15_000,
        )

        sess.nav_tab("editor")
        page.wait_for_function(
            "() => (document.querySelector('[data-testid=\"preview-card\"]')?.innerText || '').includes('としょてすと')",
            timeout=15_000,
        )
        self.assertNoPageErrors(sess)

    @e2e_meta(3, "F1+F2+F3+Desktop", "T3-12")
    @target_milestone("M1", "M2", "M3")
    def test_t3_12_desktop_api_persistence_for_sources_and_apple_vision(self) -> None:
        sess = self.new_session("t3_12", viewport=(1280, 800))
        state = sess.enable_desktop_storage_mock(apple_vision_available=True)
        page = sess.open("?desktop=1")
        self.assertTrue(page.locator('[data-testid="app-brand-icon"]').is_visible())
        sess.open_reading_tools()
        page.locator('[aria-label="识别引擎"]').wait_for(state="visible")
        sess.close_reading_tools()

        sess.upload_library_files(self.fixtures.text_styled_pdf)
        sess.confirm_import_preview()
        self.assertEqual(len(state["sources"]), 1)
        sess.reload()
        sess.open_book_in_reader("吾輩は猫である")
        page.locator("section canvas").first.wait_for(state="visible", timeout=15_000)
        self.assertNoPageErrors(sess)


if __name__ == "__main__":
    unittest.main()
