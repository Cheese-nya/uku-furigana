"""Tier 4 E2E Real-World Application Scenarios (6 comprehensive journeys)."""

from __future__ import annotations

import re
import unittest

from tests.e2e.fixtures_gen import ENCRYPTED_PDF_PASSWORD
from tests.e2e.harness import (
    BaseE2ETestCase,
    e2e_meta,
    target_milestone,
)


class TestTier4Scenarios(BaseE2ETestCase):
    """Tier 4: realistic end-to-end user journeys exercising F1–F10 (6 tests)."""

    @e2e_meta(4, "SCENARIO", "T4-01")
    @target_milestone("M1", "M2", "M3", "M4")
    def test_t4_01_desktop_researcher_reading_scanned_japanese_novel_pdf(self) -> None:
        sess = self.new_session("t4_01", viewport=(1280, 800))
        obs = sess.observe_ndlocr_requests()
        sess.enable_microsoft_translate_mock("我是猫。还没有名字。")
        page = sess.open()
        sess.wait_for_dictionary_ready()

        # Verify sidebar app icon (R1)
        icon = page.locator('[data-testid="app-brand-icon"]')
        self.assertTrue(icon.is_visible())
        self.assertGreater(icon.evaluate("(e) => e.naturalWidth"), 0)

        # Open Reading Tools, check zero overflow (R2), confirm auto OCR + filterRuby
        sess.open_reading_tools()
        page.locator('button[role="switch"][aria-label*="过滤"]').wait_for(state="visible")
        overflow = page.evaluate("() => { const b = document.querySelector('.modal-body'); return b.scrollWidth - b.clientWidth; }")
        self.assertLessEqual(overflow, 0)
        self.assertEqual(page.locator('button[role="switch"][aria-label*="过滤"]').get_attribute("aria-checked"), "true")
        self.assertEqual(page.locator('button[role="switch"][aria-label*="扫描"]').get_attribute("aria-checked"), "true")
        sess.close_reading_tools()

        # Import scanned PDF & open from completion toast
        sess.upload_library_files(self.fixtures.scanned_pdf, timeout_ms=120_000)
        sess.confirm_import_preview(title="吾輩スキャン小説", timeout_ms=120_000)
        toast_read = page.locator('[role="status"] button', has_text=re.compile(r"^(阅读|Read)$")).first
        toast_read.wait_for(state="visible", timeout=10_000)
        toast_read.click()

        # Verify original canvas + real NDLOCR-Lite ruby overlay + lookup + bilingual + bookmark
        page.locator("section canvas").first.wait_for(state="visible", timeout=15_000)
        page.locator("section ruby rt").first.wait_for(state="visible", timeout=120_000)
        base_text = sess.extract_reader_base_text()
        self.assertTrue(any(tok in base_text for tok in ("吾輩", "猫", "図書館")), f"Expected OCR text, got {base_text!r}")
        sess.click_first_reader_ruby(timeout_ms=120_000)
        page.locator('[role="dialog"][aria-label="查词"], [role="dialog"][aria-label="Look up"]').first.wait_for(state="visible", timeout=10_000)
        page.keyboard.press("Escape")

        sess.open_reader_typography()
        sw = page.locator('[role="dialog"] button[role="switch"][aria-label*="对照"], [role="dialog"] button[role="switch"][aria-label*="Bilingual"]').first
        sw.wait_for(state="visible")
        sw.click()
        self.assertEqual(sw.get_attribute("aria-checked"), "true")
        page.keyboard.press("Escape")
        page.wait_for_function(
            "() => (document.querySelector('section')?.innerText || '').includes('我是猫。还没有名字。')",
            timeout=15_000,
        )
        page.keyboard.press("b")
        page.wait_for_timeout(250)

        cached = sess.inspect_idb_store("uku-ocr-cache", "pages")
        self.assertGreater(len(cached), 0)
        ts_before = {e["pageKey"]: e["updatedAt"] for e in cached}
        manifest_before = obs["manifest"]

        # Reload and confirm cached OCR + bookmark survive without re-running NDLOCR
        sess.reload()
        sess.open_book_in_reader("吾輩スキャン小説")
        page.locator("section canvas").first.wait_for(state="visible", timeout=15_000)
        page.locator("section ruby rt").first.wait_for(state="visible", timeout=15_000)
        self.assertEqual(obs["manifest"], manifest_before)
        cached_after = sess.inspect_idb_store("uku-ocr-cache", "pages")
        self.assertEqual({e["pageKey"]: e["updatedAt"] for e in cached_after}, ts_before)
        sess.open_reader_toc("bookmarks")
        self.assertNotIn("还没有书签", page.locator('[role="dialog"]').inner_text())
        self.assertNoPageErrors(sess)

    @e2e_meta(4, "SCENARIO", "T4-02")
    @target_milestone("M1", "M2", "M3", "M4")
    def test_t4_02_mobile_reader_en_dark_styled_vertical_epub_with_appendix_image_ocr(self) -> None:
        sess = self.new_session("t4_02", viewport=(375, 812))
        page = sess.open()
        sess.wait_for_dictionary_ready()

        # Mobile settings: EN + Dark + Local OCR check
        sess.set_locale("en")
        sess.set_theme("dark")
        sess.open_reading_tools()
        page.locator('button[role="switch"][aria-label*="Filter"]').wait_for(state="visible")
        overflow = page.evaluate("() => { const b = document.querySelector('.modal-body'); return b.scrollWidth - b.clientWidth; }")
        self.assertLessEqual(overflow, 0)
        sess.close_reading_tools()

        # Import vertical EPUB
        sess.upload_library_files(self.fixtures.vertical_tategaki_epub)
        sess.confirm_import_preview()
        sess.open_book_in_reader("縦書き小説EPUB")
        iframe = page.locator("section iframe").first
        iframe.wait_for(state="visible", timeout=15_000)
        frame = sess.reader_frame()
        self.assertEqual(frame.evaluate("() => getComputedStyle(document.body).writingMode"), "vertical-rl")

        frame.locator("ruby").first.wait_for(state="visible", timeout=20_000)
        frame.locator("ruby").first.click()
        lookup = page.get_by_role('dialog', name='Look up', exact=True)
        lookup.wait_for(state='visible', timeout=10_000)
        page.keyboard.press("Escape")
        lookup.wait_for(state='hidden')

        # Navigate to the image-only appendix and wait for automatic OCR.
        sess.open_reader_toc("toc")
        page.locator('[role="dialog"] button', has_text="付録").first.click()
        page.get_by_test_id("original-ocr-box").locator("ruby rt").first.wait_for(state="visible", timeout=120_000)
        base_text = sess.extract_reader_base_text()
        self.assertTrue(any(tok in base_text for tok in ("付録", "図書館", "地図", "小日向")), f"Expected appendix OCR text, got {base_text!r}")
        self.assertNoPageErrors(sess)

    @e2e_meta(4, "SCENARIO", "T4-03")
    @target_milestone("M3")
    def test_t4_03_voice_actor_import_original_read_glossary_workbench_batch_export(self) -> None:
        sess = self.new_session("t4_03", viewport=(1280, 800), disable_file_picker=True)
        page = sess.open()
        sess.wait_for_dictionary_ready()

        # Import PDF and EPUB
        sess.upload_library_files(self.fixtures.text_styled_pdf)
        sess.confirm_import_preview()
        sess.upload_library_files(self.fixtures.styled_rich_epub)
        sess.confirm_import_preview()

        # Read PDF in Original Reader
        sess.open_book_in_reader("吾輩は猫である")
        page.locator("section canvas").first.wait_for(state="visible", timeout=15_000)
        page.locator('.reader-capsule button[aria-label="返回台本库"], .reader-capsule button[aria-label="Back to Script Library"]').click()

        # Add character name to Glossary in Workbench
        sess.nav_tab("editor")
        page.locator('button', has_text=re.compile(r"^(专名词典|Glossary)$")).first.click()
        dlg = page.locator('[role="dialog"][aria-modal="true"]')
        dlg.wait_for(state="visible")
        dlg.locator('input[placeholder*="小日向"]').fill("小日向")
        dlg.locator('input[placeholder*="こひなた"]').fill("こひなた")
        dlg.locator('button[type="submit"]').click()
        dlg.locator('li', has_text="小日向").wait_for(state="visible")
        page.keyboard.press("Escape")

        # Open PDF in Workbench & export DOCX
        sess.open_book_context_menu("吾輩は猫である")
        page.locator('[role="dialog"] button', has_text=re.compile(r"^(在工作台打开|Open in Workbench)$")).click()
        page.locator('[data-testid="preview-card"] ruby rt').first.wait_for(state="visible", timeout=15_000)
        page.locator('[data-testid="workbench-export-submit-btn"]').click()
        with page.expect_download(timeout=20_000):
            page.locator('[data-testid="export-format-option-docx"]').click()
        page.locator('[role="dialog"][aria-modal="true"] button', has_text=re.compile(r"^(完成|Done)$")).click()

        # Batch export both books as SRT
        sess.nav_tab("batch_files")
        page.locator('button', has_text=re.compile(r"^(从台本库添加|Add from Library)$")).first.click()
        bdlg = page.locator('[role="dialog"][aria-modal="true"]')
        bdlg.wait_for(state="visible")
        bdlg.locator('ul button', has_text="吾輩は猫である").first.click()
        bdlg.locator('ul button', has_text="リッチ装飾EPUB原書").first.click()
        bdlg.locator('button', has_text=re.compile(r"^(添加所选|Add Selected)$")).click()
        bdlg.wait_for(state="detached")
        page.locator('button', has_text=re.compile(r"^(全部导出|Export All)$")).click()
        with page.expect_download(timeout=30_000):
            page.locator('[role="dialog"] button', has_text=".SRT").click()
        done = page.locator('[role="dialog"][aria-modal="true"]')
        done.wait_for(state="visible", timeout=25_000)
        done.locator('button', has_text=re.compile(r"^(确定|OK)$")).click()

        # Original readers remain intact
        sess.open_book_in_reader("リッチ装飾EPUB原書")
        page.locator("section iframe").first.wait_for(state="visible", timeout=15_000)
        self.assertNoPageErrors(sess)

    @e2e_meta(4, "SCENARIO", "T4-04")
    @target_milestone("M1", "M3")
    def test_t4_04_upgraded_user_legacy_library_plus_mixed_new_imports(self) -> None:
        sess = self.new_session("t4_04", viewport=(1280, 800))
        page = sess.open()
        sess.seed_legacy_book_in_library(
            book_id="book:legacy-pdf-upg",
            title="Legacy PDF Upgrade",
            fmt="pdf",
            content="旧版PDFの文章です。\n図書館へ行きました。",
        )
        sess.seed_legacy_book_in_library(
            book_id="book:legacy-epub-upg",
            title="Legacy EPUB Upgrade",
            fmt="epub",
            content="旧版EPUBの文章です。\n小日向さんが話した。",
        )
        sess.reload()
        self.assertTrue(page.locator('[data-testid="app-brand-icon"]').is_visible())

        sess.open_book_in_reader("Legacy PDF Upgrade")
        page.locator('[data-testid="reader-script-canvas"]').wait_for(state="visible", timeout=15_000)
        page.locator('.reader-capsule button[aria-label="返回台本库"], .reader-capsule button[aria-label="Back to Script Library"]').click()

        sess.open_book_in_reader("Legacy EPUB Upgrade")
        page.locator('[data-testid="reader-script-canvas"]').wait_for(state="visible", timeout=15_000)
        page.locator('.reader-capsule button[aria-label="返回台本库"], .reader-capsule button[aria-label="Back to Script Library"]').click()

        # Now import new PDF & EPUB
        sess.upload_library_files(self.fixtures.text_styled_pdf)
        sess.confirm_import_preview(title="New PDF Upgrade")
        sess.upload_library_files(self.fixtures.styled_rich_epub)
        sess.confirm_import_preview(title="New EPUB Upgrade")

        sess.open_book_in_reader("New PDF Upgrade")
        page.locator("section canvas").first.wait_for(state="visible", timeout=15_000)
        page.locator('.reader-capsule button[aria-label="返回台本库"], .reader-capsule button[aria-label="Back to Script Library"]').click()

        sess.open_book_in_reader("New EPUB Upgrade")
        page.locator("section iframe").first.wait_for(state="visible", timeout=15_000)
        self.assertNoPageErrors(sess)

    @e2e_meta(4, "SCENARIO", "T4-05")
    @target_milestone("M1", "M2", "M3", "M4")
    def test_t4_05_offline_degraded_network_resilience_journey(self) -> None:
        sess = self.new_session("t4_05", viewport=(1280, 800))
        page = sess.open()
        sess.wait_for_dictionary_ready()

        sess.upload_library_files(self.fixtures.scanned_pdf, timeout_ms=120_000)
        sess.confirm_import_preview(timeout_ms=120_000)
        sess.upload_library_files(self.fixtures.styled_rich_epub)
        sess.confirm_import_preview()
        self.assertGreater(len(sess.inspect_idb_store("uku-ocr-cache", "pages")), 0)
        self.assertEqual(len(sess.inspect_idb_store("uku-book-sources", "sources")), 2)

        # Fail NDLOCR model fetches to prove cached OCR & sources work offline after reload!
        sess.context.route("**/vendor/ndlocr-lite/**", lambda r: r.abort("failed"))
        sess.reload()

        self.assertTrue(page.locator('[data-testid="app-brand-icon"]').is_visible())
        sess.open_book_in_reader("scanned")
        page.locator("section canvas").first.wait_for(state="visible", timeout=15_000)
        page.locator("section ruby rt").first.wait_for(state="visible", timeout=15_000)
        sess.click_first_reader_ruby(timeout_ms=120_000)
        page.locator('[role="dialog"][aria-label="查词"], [role="dialog"][aria-label="Look up"]').first.wait_for(state="visible", timeout=10_000)
        page.keyboard.press("Escape")
        page.locator('.reader-capsule button[aria-label="返回台本库"], .reader-capsule button[aria-label="Back to Script Library"]').click()

        sess.open_book_in_reader("リッチ装飾EPUB原書")
        page.locator("section iframe").first.wait_for(state="visible", timeout=15_000)
        self.assertNoPageErrors(sess)

    @e2e_meta(4, "SCENARIO", "T4-06")
    @target_milestone("M2", "M3")
    def test_t4_06_password_protected_and_mixed_failure_batch_import_recovery(self) -> None:
        sess = self.new_session("t4_06", viewport=(1280, 800))
        page = sess.open()
        sess.upload_library_files(
            [self.fixtures.styled_rich_epub, self.fixtures.corrupt_pdf, self.fixtures.encrypted_pdf],
            wait_preview=False,
        )

        # Queue pauses for corrupt.pdf (skip) and encrypted.pdf (wrong password -> correct password)
        for _ in range(5):
            err_step = page.locator('[data-testid="import-error-step"]')
            pwd_step = page.locator('[data-testid="import-password-step"]')
            prev_step = page.locator('[data-testid="import-preview-step"]')
            done_toast = page.locator('.glass-toast[role="status"]', has_text=re.compile(r"已导入|Imported"))
            page.wait_for_function(
                """() => Boolean(
                    document.querySelector('[data-testid="import-error-step"]') ||
                    document.querySelector('[data-testid="import-password-step"]') ||
                    document.querySelector('[data-testid="import-preview-step"]') ||
                    /已导入|Imported/.test((document.querySelector('.glass-toast[role="status"]')?.textContent || '').trim())
                )""",
                timeout=20_000,
            )
            if err_step.is_visible():
                page.locator('[role="dialog"] button', has_text=re.compile(r"^(跳过这本|跳过此文件|Skip this file)$")).click()
                err_step.wait_for(state="detached", timeout=10_000)
            elif pwd_step.is_visible():
                pwd_step.locator('input[type="password"]').fill("bad-pass")
                page.locator('[role="dialog"] button[type="submit"]').click()
                pwd_step.locator('[role="alert"]').wait_for(state="visible", timeout=10_000)
                pwd_step.locator('input[type="password"]').fill(ENCRYPTED_PDF_PASSWORD)
                page.locator('[role="dialog"] button[type="submit"]').click()
                pwd_step.wait_for(state="detached", timeout=10_000)
            elif prev_step.is_visible():
                sess.confirm_import_preview()
                break
            else:
                done_toast.wait_for(state="visible", timeout=5_000)
                break

        page.locator('.glass-toast[role="status"]', has_text=re.compile(r"已导入|Imported")).wait_for(state="visible", timeout=15_000)
        sources = sess.inspect_idb_store("uku-book-sources", "sources")
        self.assertEqual(len(sources), 2)
        self.assertEqual({s["format"] for s in sources}, {"epub", "pdf"})

        sess.open_book_in_reader("リッチ装飾EPUB原書")
        page.locator("section iframe").first.wait_for(state="visible", timeout=15_000)
        page.locator('.reader-capsule button[aria-label="返回台本库"], .reader-capsule button[aria-label="Back to Script Library"]').click()
        sess.open_book_in_reader("暗号化PDFテスト")
        password = page.locator('section input[type="password"]')
        password.fill(ENCRYPTED_PDF_PASSWORD)
        password.press("Enter")
        page.locator("section canvas").first.wait_for(state="visible", timeout=15_000)
        self.assertNoPageErrors(sess)


if __name__ == "__main__":
    unittest.main()
