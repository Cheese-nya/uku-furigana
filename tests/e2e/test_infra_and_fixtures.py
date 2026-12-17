"""Infrastructure & deterministic fixture integrity tests for E2E suite."""

from __future__ import annotations

import hashlib
import json
import subprocess
import unittest
import urllib.request
import zipfile
from pathlib import Path

from defusedxml import ElementTree as DefusedET

from tests.e2e.fixtures_gen import ENCRYPTED_PDF_PASSWORD, FIXED_ZIP_DATE_TIME, REPO_ROOT, ensure_fixtures
from tests.e2e.harness import BaseE2ETestCase, OUT_DIR, baseline_ready, get_base_url


class TestE2EInfraAndFixtures(BaseE2ETestCase):
    """Self-verification of static server MIME types, Chrome Playwright, and generated fixtures."""

    @baseline_ready
    def test_out_directory_and_required_assets_exist(self) -> None:
        self.assertTrue(OUT_DIR.is_dir(), f"Missing out/ directory at {OUT_DIR}")
        required = [
            OUT_DIR / "index.html",
            OUT_DIR / "logo.png",
            OUT_DIR / "dict" / "manifest.json",
            OUT_DIR / "vendor" / "pdfjs" / "pdf.worker.min.js",
            OUT_DIR / "vendor" / "pdfjs" / "wasm" / "jbig2.wasm",
            OUT_DIR / "vendor" / "ort" / "ort-wasm-simd-threaded.wasm",
            OUT_DIR / "vendor" / "ort" / "ort-wasm-simd-threaded.mjs",
            OUT_DIR / "vendor" / "ndlocr-lite" / "manifest.json",
        ]
        for path in required:
            self.assertTrue(path.is_file(), f"Missing built static asset: {path}")

    @baseline_ready
    def test_static_server_mime_types(self) -> None:
        base_url = get_base_url()
        checks = [
            ("/", "text/html"),
            ("/logo.png", "image/png"),
            ("/dict/manifest.json", "application/json"),
            ("/vendor/pdfjs/wasm/jbig2.wasm", "application/wasm"),
            ("/vendor/ort/ort-wasm-simd-threaded.mjs", "text/javascript"),
            ("/vendor/ort/ort-wasm-simd-threaded.wasm", "application/wasm"),
            ("/vendor/ndlocr-lite/manifest.json", "application/json"),
            ("/vendor/ndlocr-lite/deim-s-1024x1024-261124.onnx", "application/octet-stream"),
        ]
        # Find one .gz dict shard from manifest
        manifest = json.loads((OUT_DIR / "dict" / "manifest.json").read_text(encoding="utf-8"))
        gz_files = [k for k in manifest.get("files", {}) if k.endswith(".gz")]
        if gz_files:
            checks.append((f"/dict/{gz_files[0]}", "application/octet-stream"))

        for rel_path, expected_mime in checks:
            req = urllib.request.Request(base_url + rel_path, method="HEAD")
            with urllib.request.urlopen(req, timeout=5) as resp:
                self.assertEqual(resp.status, 200, f"HEAD {rel_path} returned {resp.status}")
                ctype = resp.headers.get("Content-Type", "")
                self.assertTrue(
                    ctype.startswith(expected_mime),
                    f"MIME mismatch for {rel_path}: got {ctype!r}, expected {expected_mime!r}",
                )

    @baseline_ready
    def test_playwright_chrome_renders_app_without_page_errors(self) -> None:
        sess = self.new_session("chrome_smoke", viewport=(1280, 800))
        page = sess.open()
        sidebar = page.locator('[data-testid="sidebar"]')
        sidebar.wait_for(state="visible")
        title = page.locator('[data-testid="app-brand-title"]')
        self.assertTrue(title.is_visible())
        self.assertIn("浮く", title.inner_text())
        self.assertNoPageErrors(sess)
        self.assertEqual(sess.logs.failed_requests, [], f"Failed local requests: {sess.logs.failed_requests}")

    @baseline_ready
    def test_generated_pdf_fixtures_via_pdfjs(self) -> None:
        fs = ensure_fixtures()
        self.assertEqual(fs.empty_0b_pdf.stat().st_size, 0)
        self.assertGreater(fs.corrupt_pdf.stat().st_size, 0)

        script = """
const fs = require("fs");
const path = require("path");
(async () => {
  const pdfjs = await import("./node_modules/pdfjs-dist/legacy/build/pdf.mjs");
  const base = "./public/vendor/pdfjs/";
  const dir = process.argv[1];
  const pwd = process.argv[2];
  const load = (name, password) => pdfjs.getDocument({
    data: new Uint8Array(fs.readFileSync(path.join(dir, name))),
    password,
    cMapUrl: base + "cmaps/",
    standardFontDataUrl: base + "standard_fonts/",
    cMapPacked: true,
    verbosity: 0,
  }).promise;

  const out = {};
  for (const name of ["text_styled.pdf", "scanned.pdf", "hybrid.pdf", "multipage_12.pdf", "multipage_24.pdf", "page_labels.pdf", "vertical_tategaki.pdf", "blank_scan.pdf"]) {
    const doc = await load(name);
    const meta = await doc.getMetadata().catch(() => ({}));
    const outline = await doc.getOutline().catch(() => []);
    const labels = await doc.getPageLabels().catch(() => null);
    const pages = [];
    for (let i = 1; i <= Math.min(doc.numPages, 2); i++) {
      const p = await doc.getPage(i);
      const tc = await p.getTextContent();
      pages.push(tc.items.map(x => x.str).join(""));
    }
    out[name] = {
      numPages: doc.numPages,
      title: meta?.info?.Title || "",
      author: meta?.info?.Author || "",
      outlineCount: Array.isArray(outline) ? outline.length : 0,
      labels,
      pages,
    };
  }

  try {
    await load("corrupt.pdf");
    out.corruptError = null;
  } catch (e) {
    out.corruptError = e.name;
  }

  try {
    await load("encrypted.pdf");
    out.encNoPwd = null;
  } catch (e) {
    out.encNoPwd = { name: e.name, code: e.code };
  }
  try {
    await load("encrypted.pdf", "wrong-password");
    out.encWrongPwd = null;
  } catch (e) {
    out.encWrongPwd = { name: e.name, code: e.code };
  }
  const unlocked = await load("encrypted.pdf", pwd);
  const up1 = await unlocked.getPage(1);
  const utc = await up1.getTextContent();
  out.encUnlockedText = utc.items.map(x => x.str).join("");
  console.log(JSON.stringify(out));
})();
"""
        proc = subprocess.run(
            ["node", "-e", script, str(fs.root), ENCRYPTED_PDF_PASSWORD],
            cwd=str(REPO_ROOT),
            capture_output=True,
            text=True,
            check=True,
            timeout=30,
        )
        data = json.loads(proc.stdout.strip().splitlines()[-1])

        self.assertEqual(data["text_styled.pdf"]["numPages"], 2)
        self.assertEqual(data["text_styled.pdf"]["outlineCount"], 2)
        self.assertIn("吾輩は猫である", data["text_styled.pdf"]["title"])
        self.assertEqual(data["text_styled.pdf"]["author"], "夏目漱石")
        self.assertIn("図書館", data["text_styled.pdf"]["pages"][0])

        self.assertEqual(data["scanned.pdf"]["numPages"], 2)
        self.assertEqual(data["scanned.pdf"]["pages"], ["", ""])

        self.assertEqual(data["hybrid.pdf"]["numPages"], 2)
        self.assertIn("吾輩は猫である", data["hybrid.pdf"]["pages"][0])
        self.assertEqual(data["hybrid.pdf"]["pages"][1], "")

        self.assertEqual(data["multipage_12.pdf"]["numPages"], 12)
        self.assertEqual(data["multipage_12.pdf"]["outlineCount"], 4)
        self.assertEqual(data["multipage_24.pdf"]["numPages"], 24)
        self.assertEqual(data["page_labels.pdf"]["labels"], ["i", "ii", "1", "2"])
        self.assertIn("吾輩は猫である", data["vertical_tategaki.pdf"]["pages"][0])
        self.assertEqual(data["blank_scan.pdf"]["pages"], [""])

        self.assertEqual(data["corruptError"], "InvalidPDFException")
        self.assertEqual(data["encNoPwd"], {"name": "PasswordException", "code": 1})
        self.assertEqual(data["encWrongPwd"], {"name": "PasswordException", "code": 2})
        self.assertIn("暗号化PDFの解除に成功しました", data["encUnlockedText"])

        self.assertEqual(
            hashlib.sha256(fs.text_styled_pdf.read_bytes()).hexdigest(),
            hashlib.sha256(fs.extensionless_pdf.read_bytes()).hexdigest(),
            "text_styled.pdf and document-1234 must be byte-identical",
        )

    @baseline_ready
    def test_generated_epub_fixtures_via_zipfile_and_xml(self) -> None:
        fs = ensure_fixtures()
        self.assertEqual(fs.empty_0b_epub.stat().st_size, 0)
        with self.assertRaises(zipfile.BadZipFile):
            zipfile.ZipFile(fs.corrupt_epub, "r")

        with zipfile.ZipFile(fs.missing_container_epub, "r") as zf:
            self.assertNotIn("META-INF/container.xml", zf.namelist())

        with zipfile.ZipFile(fs.drm_encrypted_epub, "r") as zf:
            self.assertIn("META-INF/encryption.xml", zf.namelist())
            enc_doc = DefusedET.fromstring(zf.read("META-INF/encryption.xml"))
            self.assertIn("aes128-cbc", DefusedET.tostring(enc_doc, encoding="unicode"))

        for epub_path in [
            fs.styled_rich_epub,
            fs.scanned_image_epub,
            fs.mixed_image_epub,
            fs.multi_image_epub,
            fs.vertical_tategaki_epub,
            fs.no_toc_epub,
            fs.blank_image_epub,
        ]:
            with zipfile.ZipFile(epub_path, "r") as zf:
                infos = zf.infolist()
                self.assertEqual(infos[0].filename, "mimetype", f"{epub_path.name} mimetype not first")
                self.assertEqual(infos[0].compress_type, zipfile.ZIP_STORED, f"{epub_path.name} mimetype compressed")
                self.assertEqual(infos[0].date_time, FIXED_ZIP_DATE_TIME, f"{epub_path.name} ZIP date_time not pinned")
                self.assertTrue(
                    all(info.date_time == FIXED_ZIP_DATE_TIME for info in infos),
                    f"{epub_path.name} has unpinned ZIP entry timestamps",
                )
                self.assertEqual(zf.read("mimetype"), b"application/epub+zip")
                container = DefusedET.fromstring(zf.read("META-INF/container.xml"))
                rootfiles = [el for el in container.iter() if el.tag.endswith("rootfile")]
                self.assertGreaterEqual(len(rootfiles), 1)
                opf_path = rootfiles[0].attrib["full-path"]
                opf = DefusedET.fromstring(zf.read(opf_path))
                self.assertTrue(opf.tag.endswith("package"))

        self.assertEqual(
            hashlib.sha256(fs.no_toc_epub.read_bytes()).hexdigest(),
            hashlib.sha256(fs.extensionless_epub.read_bytes()).hexdigest(),
            "no_toc.epub and document-5678 must be byte-identical",
        )

        with zipfile.ZipFile(fs.styled_rich_epub, "r") as zf:
            names = set(zf.namelist())
            self.assertIn("OEBPS/styles/theme.css", names)
            self.assertIn("OEBPS/images/diagram.png", names)
            self.assertIn("OEBPS/images/badge.svg", names)
            self.assertIn("OEBPS/Text/ch 03.xhtml", names)
            self.assertIn("OEBPS/Images/図1.svg", names)
            ch1_text = zf.read("OEBPS/text/ch1.xhtml").decode("utf-8")
            self.assertIn("<ruby>吾輩<rt>わがはい</rt></ruby>", ch1_text)
            self.assertIn("window.__xss", ch1_text)


if __name__ == "__main__":
    unittest.main()
