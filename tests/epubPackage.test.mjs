import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DOMParser } from '@xmldom/xmldom';
import JSZip from 'jszip';
import { loadTypescript } from './loadTypescript.mjs';

const {
  openEpubPackage,
  sha1Bytes,
  deobfuscateFontBytes,
} = loadTypescript('../app/utils/epubPackage.ts');

function createMockUrlAdapter() {
  let seq = 0;
  const store = new Map();
  const revoked = new Set();
  return {
    store,
    revoked,
    adapter: {
      createObjectURL(blob) {
        const url = `blob:mock/${++seq}`;
        store.set(url, blob);
        return url;
      },
      revokeObjectURL(url) {
        revoked.add(url);
      },
    },
  };
}

async function buildZipBuffer(files) {
  const zip = new JSZip();
  zip.file(
    'META-INF/container.xml',
    files['META-INF/container.xml'] ??
      `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`,
  );
  for (const [path, content] of Object.entries(files)) {
    if (path === 'META-INF/container.xml') continue;
    zip.file(path, content);
  }
  return zip.generateAsync({ type: 'arraybuffer' });
}

test('openEpubPackage parses OPF, spine, RTL, pre-paginated, TOC, relative/CJK paths, and HTML5 serialization', async () => {
  const opf = `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" xmlns:dc="http://purl.org/dc/elements/1.1/" version="3.0" unique-identifier="uid">
  <metadata>
    <dc:title>原書レイアウト</dc:title>
    <dc:creator>作家</dc:creator>
    <dc:language>ja</dc:language>
    <dc:identifier id="uid">urn:uuid:12345678-1234-1234-1234-1234567890ab</dc:identifier>
    <meta property="rendition:layout">pre-paginated</meta>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="css" href="styles/main.css" media-type="text/css"/>
    <item id="img1" href="images/挿絵 01.png" media-type="image/png"/>
    <item id="p1" href="text/ch%201.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine page-progression-direction="rtl">
    <itemref idref="p1"/>
  </spine>
</package>`;

  const nav = `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><body>
    <nav epub:type="toc"><ol><li><a href="text/ch%201.xhtml#sec1">第一章</a></li></ol></nav>
  </body></html>`;

  const ch1 = `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
<head>
  <meta name="viewport" content="width=900, height=1300"/>
  <link rel="stylesheet" href="../styles/main.css"/>
</head>
<body>
  <span id="sec1"/>
  <p><ruby>漢字<rt>かんじ</rt></ruby></p>
  <img src="../images/%E6%8C%BF%E7%B5%B5%2001.png" width="500" height="700"/>
  <a href="ch%201.xhtml#sec1">戻る</a>
</body>
</html>`;

  const buf = await buildZipBuffer({
    'OEBPS/content.opf': opf,
    'OEBPS/nav.xhtml': nav,
    'OEBPS/styles/main.css': 'body { writing-mode: vertical-rl; color: #222; }',
    'OEBPS/images/挿絵 01.png': new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
    'OEBPS/text/ch 1.xhtml': ch1,
  });

  const mock = createMockUrlAdapter();
  const pkg = await openEpubPackage(buf, { parser: new DOMParser(), urlAdapter: mock.adapter });

  assert.equal(pkg.metadata.title, '原書レイアウト');
  assert.equal(pkg.metadata.layout, 'pre-paginated');
  assert.equal(pkg.metadata.pageProgressionDirection, 'rtl');
  assert.equal(pkg.spine.length, 1);
  assert.equal(pkg.toc.length, 1);
  assert.equal(pkg.toc[0].spineIndex, 0);
  assert.equal(pkg.toc[0].fragment, 'sec1');

  const doc = await pkg.renderSpineItem(0, { readerTheme: 'sepia', showRuby: true });
  assert.equal(doc.layout, 'pre-paginated');
  assert.equal(doc.viewportWidth, 900);
  assert.equal(doc.viewportHeight, 1300);
  assert.equal(doc.images.length, 1);
  assert.ok(doc.html.startsWith('<!DOCTYPE html>'));
  assert.ok(doc.html.includes('<span id="sec1"></span>'), 'non-void tags serialized with closing tags for HTML5');
  assert.ok(doc.html.includes('data-epub-zip="OEBPS/text/ch 1.xhtml"'));
  assert.ok(doc.html.includes('data-epub-fragment="sec1"'));
  assert.ok(doc.html.includes('data-uku-theme="sepia"'));

  const createdCount = mock.store.size;
  assert.ok(createdCount >= 2);
  pkg.dispose();
  assert.equal(mock.revoked.size, createdCount, 'dispose revokes all created Blob URLs');
});

test('openEpubPackage sanitizes XSS vectors and rewrites recursive/circular CSS safely', async () => {
  const opf = `<package xmlns="http://www.idpf.org/2007/opf" version="3.0">
  <metadata><dc:title xmlns:dc="http://purl.org/dc/elements/1.1/">XSS &amp; CSS</dc:title></metadata>
  <manifest>
    <item id="aCss" href="a.css" media-type="text/css"/>
    <item id="bCss" href="b.css" media-type="text/css"/>
    <item id="c1" href="c1.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine><itemref idref="c1"/></spine>
</package>`;

  const xhtml = `<html xmlns="http://www.w3.org/1999/xhtml">
<head>
  <link rel="stylesheet" href="a.css"/>
  <meta http-equiv="refresh" content="0;url=https://evil.example"/>
  <base href="https://evil.example/"/>
  <style>body { background: url("https://evil.example/track.png"); width: expression(alert(1)); }</style>
</head>
<body onload="alert(1)">
  <script>alert("xss")</script>
  <iframe srcdoc="&lt;script&gt;alert(2)&lt;/script&gt;"></iframe>
  <object data="https://evil.example/x.swf"></object>
  <p onclick="evil()">本文</p>
  <a href="javascript:alert(3)">bad link</a>
  <img src="https://evil.example/pixel.png" onerror="alert(4)"/>
</body>
</html>`;

  const buf = await buildZipBuffer({
    'OEBPS/content.opf': opf,
    'OEBPS/a.css': '@import "b.css"; @import "https://evil.example/bad.css"; p { color: red; }',
    'OEBPS/b.css': '@import "a.css"; div { margin: 4px; }',
    'OEBPS/c1.xhtml': xhtml,
  });

  const mock = createMockUrlAdapter();
  const pkg = await openEpubPackage(buf, { parser: new DOMParser(), urlAdapter: mock.adapter });
  const doc = await pkg.renderSpineItem(0);

  assert.equal(/<script\b/i.test(doc.html), false);
  assert.equal(/<iframe\b/i.test(doc.html), false);
  assert.equal(/<object\b/i.test(doc.html), false);
  assert.equal(/<base\b/i.test(doc.html), false);
  assert.equal(/http-equiv=["']?refresh/i.test(doc.html), false);
  assert.equal(/\sonload=/i.test(doc.html), false);
  assert.equal(/\sonclick=/i.test(doc.html), false);
  assert.equal(/\sonerror=/i.test(doc.html), false);
  assert.equal(/javascript:/i.test(doc.html), false);
  assert.equal(doc.html.includes('https://evil.example/pixel.png'), false);

  const cssBlobs = [];
  for (const blob of mock.store.values()) {
    if (blob.type === 'text/css') {
      cssBlobs.push(await blob.text());
    }
  }
  assert.equal(cssBlobs.length, 2, 'circular @import materialized once per CSS file without infinite recursion');
  assert.equal(cssBlobs.some(t => t.includes('https://evil.example')), false);
  const importedUrl = cssBlobs.find(text => text.includes('color: red'))?.match(/@import url\("([^"]+)"\)/)?.[1];
  assert.ok(importedUrl, 'the rewritten stylesheet must reference its local imported stylesheet');
  assert.match(await mock.store.get(importedUrl).text(), /margin: 4px/);
  pkg.dispose();
});

test('openEpubPackage de-obfuscates IDPF and Adobe fonts and rejects DRM EPUBs', async () => {
  // Known SHA-1 test vector ("abc")
  const sha = sha1Bytes(new TextEncoder().encode('abc'));
  const shaHex = Array.from(sha, b => b.toString(16).padStart(2, '0')).join('');
  assert.equal(shaHex, 'a9993e364706816aba3e25717850c26c9cd0d89d');

  // IDPF 1040-byte font XOR round-trip
  const idpfId = 'urn:isbn:9784000000000';
  const plainFont = new Uint8Array(1200);
  plainFont.fill(0x41);
  const idpfObf = deobfuscateFontBytes(plainFont, 'idpf', idpfId);
  assert.notEqual(idpfObf[0], 0x41);
  assert.equal(idpfObf[1100], 0x41, 'bytes >= 1040 remain untouched for IDPF');

  // Adobe 1024-byte font XOR round-trip
  const adobeUuid = 'urn:uuid:12345678-9abc-def0-1234-56789abcdef0';
  const adobeObf = deobfuscateFontBytes(plainFont, 'adobe', adobeUuid);
  assert.notEqual(adobeObf[0], 0x41);
  assert.equal(adobeObf[1024], 0x41, 'bytes >= 1024 remain untouched for Adobe');

  const opf = `<package xmlns="http://www.idpf.org/2007/opf" xmlns:dc="http://purl.org/dc/elements/1.1/" version="3.0" unique-identifier="uid">
  <metadata>
    <dc:title>Fonts</dc:title>
    <dc:identifier id="uid">${idpfId}</dc:identifier>
  </metadata>
  <manifest>
    <item id="css" href="style.css" media-type="text/css"/>
    <item id="f1" href="fonts/test.woff2" media-type="font/woff2"/>
    <item id="c1" href="c1.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine><itemref idref="c1"/></spine>
</package>`;

  const encXml = `<encryption xmlns="urn:oasis:names:tc:opendocument:xmlns:container" xmlns:enc="http://www.w3.org/2001/04/xmlenc#">
  <enc:EncryptedData>
    <enc:EncryptionMethod Algorithm="http://www.idpf.org/2008/embedding"/>
    <enc:CipherData><enc:CipherReference URI="OEBPS/fonts/test.woff2"/></enc:CipherData>
  </enc:EncryptedData>
</encryption>`;

  const buf = await buildZipBuffer({
    'META-INF/encryption.xml': encXml,
    'OEBPS/content.opf': opf,
    'OEBPS/style.css': '@font-face { font-family: "Test"; src: url("fonts/test.woff2"); }',
    'OEBPS/fonts/test.woff2': idpfObf,
    'OEBPS/c1.xhtml': '<html xmlns="http://www.w3.org/1999/xhtml"><head><link rel="stylesheet" href="style.css"/></head><body><p>文字</p></body></html>',
  });

  const mock = createMockUrlAdapter();
  const pkg = await openEpubPackage(buf, { parser: new DOMParser(), urlAdapter: mock.adapter });
  await pkg.renderSpineItem(0);

  let decodedFontBytes = null;
  for (const blob of mock.store.values()) {
    if (blob.type === 'font/woff2') {
      decodedFontBytes = new Uint8Array(await blob.arrayBuffer());
    }
  }
  assert.ok(decodedFontBytes);
  assert.deepEqual(Array.from(decodedFontBytes), Array.from(plainFont));
  pkg.dispose();

  // DRM rejection
  const drmBuf = await buildZipBuffer({
    'META-INF/encryption.xml': `<encryption xmlns="urn:oasis:names:tc:opendocument:xmlns:container" xmlns:enc="http://www.w3.org/2001/04/xmlenc#">
      <enc:EncryptedData><enc:EncryptionMethod Algorithm="http://example.com/drm"/></enc:EncryptedData>
    </encryption>`,
    'OEBPS/content.opf': opf,
  });
  await assert.rejects(() => openEpubPackage(drmBuf, { parser: new DOMParser(), urlAdapter: mock.adapter }), /DRM/);
});

test('openEpubPackage marks image-only spine documents and handles case/NFC zip mismatches', async () => {
  const opf = `<package xmlns="http://www.idpf.org/2007/opf" version="3.0">
  <metadata><dc:title xmlns:dc="http://purl.org/dc/elements/1.1/">Manga</dc:title></metadata>
  <manifest>
    <item id="p1" href="page1.xhtml" media-type="application/xhtml+xml"/>
    <item id="im1" href="images/Page01.PNG" media-type="image/png"/>
  </manifest>
  <spine><itemref idref="p1"/></spine>
</package>`;

  const buf = await buildZipBuffer({
    'OEBPS/content.opf': opf,
    'OEBPS/images/page01.png': new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
    'OEBPS/page1.xhtml': '<html xmlns="http://www.w3.org/1999/xhtml"><body><img src="images/Page01.PNG" width="800" height="1200"/></body></html>',
  });

  const mock = createMockUrlAdapter();
  const pkg = await openEpubPackage(buf, { parser: new DOMParser(), urlAdapter: mock.adapter });
  const doc = await pkg.renderSpineItem(0);
  assert.equal(doc.plainTextLength, 0);
  assert.equal(doc.isImageOnly, true);
  assert.equal(doc.images.length, 1);
  pkg.releaseRenderedAssets();
  assert.ok(mock.revoked.has(doc.images[0].blobUrl));
  const reopened = await pkg.renderSpineItem(0);
  assert.notEqual(reopened.images[0].blobUrl, doc.images[0].blobUrl);
  assert.ok(!mock.revoked.has(reopened.images[0].blobUrl));
  pkg.dispose();
  assert.ok(mock.revoked.has(reopened.images[0].blobUrl));
});
