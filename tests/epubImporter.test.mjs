import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { DOMParser } from '@xmldom/xmldom';
import JSZip from 'jszip';
import { loadTypescript } from './loadTypescript.mjs';

globalThis.DOMParser = DOMParser;

const { importEpub } = loadTypescript('../app/utils/epubImporter.ts');
const { IMAGE_LINE, imageLine, withoutImageLines } = loadTypescript('../app/utils/bookAssets.ts');
const { validateRubyOverrides } = loadTypescript('../app/utils/rubyOverrides.ts');
const { plainScriptLines } = loadTypescript('../app/utils/plainScript.ts');
const { generateSRT } = loadTypescript('../app/utils/furigana.ts');
const { generateTXT } = loadTypescript('../app/utils/srt.ts');
const { buildDocxBlob } = loadTypescript('../app/utils/docxExporter.ts');
const { buildEpubBlob } = loadTypescript('../app/utils/epubExporter.ts');
const { buildPdfBlob } = loadTypescript('../app/utils/pdfExporter.ts');

async function buildEpubBuffer(files) {
  const zip = new JSZip();
  const containerXml =
    files['META-INF/container.xml'] ??
    `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`;
  zip.file('META-INF/container.xml', containerXml);
  for (const [path, content] of Object.entries(files)) {
    if (path === 'META-INF/container.xml') continue;
    zip.file(path, content);
  }
  return zip.generateAsync({ type: 'arraybuffer' });
}

test('importEpub extracts ruby with final line and accurate start offsets', async () => {
  const opf = `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" xmlns:dc="http://purl.org/dc/elements/1.1/" version="3.0">
  <metadata>
    <dc:title>吾輩は猫である</dc:title>
    <dc:creator>夏目漱石</dc:creator>
  </metadata>
  <manifest>
    <item id="ch1" href="text/ch1.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine>
    <itemref idref="ch1"/>
  </spine>
</package>`;

  const ch1 = `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
<head><title>Ignored Head</title><style>body { color: black; }</style></head>
<body>
  <p>
    　<ruby>吾輩<rp>（</rp><rt>わがはい</rt><rp>）</rp></ruby>は
    <ruby><rb>猫</rb><rt>ネコ</rt></ruby>である。<br/>
    <ruby>名前<rt>なまえ</rt></ruby>はまだ<ruby>無<rt></rt></ruby><ruby>い<rt>い</rt></ruby>。
  </p>
  <p>English
    words and 日本語
    テスト。</p>
  <script>console.log("ignore me");</script>
</body>
</html>`;

  const buf = await buildEpubBuffer({
    'OEBPS/content.opf': opf,
    'OEBPS/text/ch1.xhtml': ch1,
  });

  const book = await importEpub(buf, 'wagahai.epub', new DOMParser());
  assert.equal(book.title, '吾輩は猫である');
  assert.equal(book.author, '夏目漱石');
  assert.equal(
    book.text,
    ['　吾輩は猫である。', '名前はまだ無い。', 'English words and 日本語テスト。'].join('\n'),
  );
  assert.deepEqual(book.overrides, [
    {
      line: '　吾輩は猫である。',
      start: 1,
      surface: '吾輩',
      reading: 'わがはい',
      type: 'hiragana',
    },
    {
      line: '　吾輩は猫である。',
      start: 4,
      surface: '猫',
      reading: 'ねこ',
      type: 'hiragana',
    },
    {
      line: '名前はまだ無い。',
      start: 0,
      surface: '名前',
      reading: 'なまえ',
      type: 'hiragana',
    },
  ]);
  assert.equal(validateRubyOverrides(book.overrides).length, 3);
});

test('importEpub handles cover detection, cover-page skipping, images, and deduplication', async () => {
  const coverBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0]);
  const img1Bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
  const img2Bytes = new Uint8Array([0x47, 0x49, 0x46, 0x38]);

  const opf = `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" xmlns:dc="http://purl.org/dc/elements/1.1/" version="3.0">
  <metadata></metadata>
  <manifest>
    <item id="cov-img" href="images/cover.jpg" media-type="image/jpeg" properties="cover-image"/>
    <item id="cov-page" href="text/cover.xhtml" media-type="application/xhtml+xml"/>
    <item id="ch1" href="text/ch1.xhtml" media-type="application/xhtml+xml"/>
    <item id="extra" href="text/extra.xhtml" media-type="application/xhtml+xml"/>
    <item id="ill1" href="images/ill1.png" media-type="image/png"/>
    <item id="ill2" href="images/ill2.gif" media-type="image/gif"/>
  </manifest>
  <spine>
    <itemref idref="cov-page"/>
    <itemref idref="ch1"/>
    <itemref idref="extra" linear="no"/>
  </spine>
</package>`;

  const coverXhtml = `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:xlink="http://www.w3.org/1999/xlink">
<body>
  <div><svg><image xlink:href="../images/cover.jpg"/></svg></div>
</body>
</html>`;

  const ch1Xhtml = `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
<body>
  <h1>第一章</h1>
  <p>最初の段落<img src="../images/ill1.png"/>続きの文</p>
  <figure><svg><image href="../images/ill2.gif"/></svg></figure>
  <p><img src="../images/ill1.png"/></p>
  <p><img src="../images/missing.png"/></p>
</body>
</html>`;

  const extraXhtml = `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml"><body><p>スキップされる</p></body></html>`;

  const buf = await buildEpubBuffer({
    'OEBPS/content.opf': opf,
    'OEBPS/images/cover.jpg': coverBytes,
    'OEBPS/images/ill1.png': img1Bytes,
    'OEBPS/images/ill2.gif': img2Bytes,
    'OEBPS/text/cover.xhtml': coverXhtml,
    'OEBPS/text/ch1.xhtml': ch1Xhtml,
    'OEBPS/text/extra.xhtml': extraXhtml,
  });

  const book = await importEpub(buf, 'my-novel.epub', new DOMParser());
  assert.equal(book.title, 'my-novel');
  assert.equal(book.author, '');
  assert.ok(book.cover);
  assert.equal(book.cover.mime, 'image/jpeg');
  assert.deepEqual(Array.from(book.cover.data), Array.from(coverBytes));

  assert.equal(book.images.length, 2);
  assert.equal(book.images[0].id, 'img-1');
  assert.equal(book.images[0].mime, 'image/png');
  assert.deepEqual(Array.from(book.images[0].data), Array.from(img1Bytes));
  assert.equal(book.images[1].id, 'img-2');
  assert.equal(book.images[1].mime, 'image/gif');

  const expectedLines = [
    '第一章',
    '最初の段落',
    imageLine('img-1'),
    '続きの文',
    imageLine('img-2'),
    imageLine('img-1'),
  ];
  assert.equal(book.text, expectedLines.join('\n'));
  assert.match(expectedLines[2], IMAGE_LINE);
  assert.deepEqual(book.chapters, [{ title: '第一章', startLine: 0, level: 0 }]);
});

test('importEpub resolves EPUB3 nav TOC chapters with fragments and deduplicates startLine', async () => {
  const opf = `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" xmlns:dc="http://purl.org/dc/elements/1.1/" version="3.0">
  <metadata><dc:title>TOC Book</dc:title></metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="c1" href="text/ch%201.xhtml" media-type="application/xhtml+xml"/>
    <item id="c2" href="text/ch2.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine>
    <itemref idref="c1"/>
    <itemref idref="c2"/>
  </spine>
</package>`;

  const nav = `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
<body>
  <nav epub:type="toc">
    <ol>
      <li><a href="text/ch%201.xhtml">第一章</a></li>
      <li><a href="text/ch%201.xhtml#top">第一章（重複）</a></li>
      <li><a href="text/ch%201.xhtml#sec-2">第一節</a></li>
      <li><a href="text/ch%201.xhtml#missing">存在しない</a></li>
      <li><a href="text/ch2.xhtml#part-b">第二章後半</a></li>
    </ol>
  </nav>
</body>
</html>`;

  const ch1 = `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
<body>
  <h1 id="top">第一章の見出し</h1>
  <p>導入の段落。</p>
  <section id="sec-2">
    <h2>第一節の見出し</h2>
    <p>第一節の本文。</p>
  </section>
</body>
</html>`;

  const ch2 = `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
<body>
  <h1>第二章の見出し</h1>
  <p id="part-b">後半の段落。</p>
</body>
</html>`;

  const buf = await buildEpubBuffer({
    'OEBPS/content.opf': opf,
    'OEBPS/nav.xhtml': nav,
    'OEBPS/text/ch 1.xhtml': ch1,
    'OEBPS/text/ch2.xhtml': ch2,
  });

  const book = await importEpub(buf, 'toc.epub', new DOMParser());
  assert.deepEqual(book.chapters, [
    { title: '第一章', startLine: 0, level: 0 },
    { title: '第一節', startLine: 2, level: 0 },
    { title: '第二章後半', startLine: 5, level: 0 },
  ]);
});

test('importEpub falls back to NCX TOC and meta cover when EPUB2 format is used', async () => {
  const coverBytes = new Uint8Array([1, 2, 3]);
  const opf = `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" xmlns:dc="http://purl.org/dc/elements/1.1/" version="2.0">
  <metadata>
    <dc:title>EPUB2 Book</dc:title>
    <meta name="cover" content="cover-id"/>
  </metadata>
  <manifest>
    <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
    <item id="cover-id" href="cover.png" media-type="image/png"/>
    <item id="p1" href="p1.xhtml" media-type="application/xhtml+xml"/>
    <item id="p2" href="p2.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine toc="ncx">
    <itemref idref="p1"/>
    <itemref idref="p2"/>
  </spine>
</package>`;

  const ncx = `<?xml version="1.0" encoding="UTF-8"?>
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
  <navMap>
    <navPoint id="np1" playOrder="1">
      <navLabel><text>序章</text></navLabel>
      <content src="p1.xhtml"/>
    </navPoint>
    <navPoint id="np2" playOrder="2">
      <navLabel><text>本編</text></navLabel>
      <content src="p2.xhtml#sub"/>
    </navPoint>
  </navMap>
</ncx>`;

  const p1 = `<html xmlns="http://www.w3.org/1999/xhtml"><body><p>序章テキスト</p></body></html>`;
  const p2 = `<html xmlns="http://www.w3.org/1999/xhtml"><body><p>前置き</p><h2 id="sub">本編開始</h2></body></html>`;

  const buf = await buildEpubBuffer({
    'OEBPS/content.opf': opf,
    'OEBPS/toc.ncx': ncx,
    'OEBPS/cover.png': coverBytes,
    'OEBPS/p1.xhtml': p1,
    'OEBPS/p2.xhtml': p2,
  });

  const book = await importEpub(buf, 'epub2.epub', new DOMParser());
  assert.equal(book.cover?.mime, 'image/png');
  assert.deepEqual(book.chapters, [
    { title: '序章', startLine: 0, level: 0 },
    { title: '本編', startLine: 2, level: 0 },
  ]);
});

test('importEpub replaces named HTML entities when strict XHTML parsing fails', async () => {
  const opf = `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0">
  <metadata><dc:title xmlns:dc="http://purl.org/dc/elements/1.1/">Entities</dc:title></metadata>
  <manifest>
    <item id="c1" href="c1.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine><itemref idref="c1"/></spine>
</package>`;

  const c1 = `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
<body>
  <p>&ldquo;こんにちは&rdquo;&mdash;世界&hellip;&nbsp;テスト</p>
</body>
</html>`;

  const buf = await buildEpubBuffer({
    'OEBPS/content.opf': opf,
    'OEBPS/c1.xhtml': c1,
  });

  let xhtmlAttempts = 0;
  const strictXmlParser = {
    parseFromString(source, type) {
      if (type === 'application/xhtml+xml') {
        xhtmlAttempts += 1;
        if (/&(nbsp|mdash|hellip|ldquo|rdquo);/.test(source)) {
          return new DOMParser().parseFromString('<parsererror>Undefined entity</parsererror>', 'application/xml');
        }
      }
      return new DOMParser().parseFromString(source, type);
    },
  };

  const book = await importEpub(buf, 'entities.epub', strictXmlParser);
  assert.equal(xhtmlAttempts, 2);
  assert.equal(book.text, '“こんにちは”—世界…\u00A0テスト');
});

test('importEpub rejects encrypted EPUBs and empty EPUBs', async () => {
  const encryptedBuf = await buildEpubBuffer({
    'META-INF/encryption.xml': `<?xml version="1.0" encoding="UTF-8"?>
<encryption xmlns="urn:oasis:names:tc:opendocument:xmlns:container"
            xmlns:enc="http://www.w3.org/2001/04/xmlenc#">
  <enc:EncryptedData>
    <enc:CipherData><enc:CipherReference URI="OEBPS/text/ch1.xhtml"/></enc:CipherData>
  </enc:EncryptedData>
</encryption>`,
    'OEBPS/content.opf': `<package xmlns="http://www.idpf.org/2007/opf"><metadata/><manifest/><spine/></package>`,
  });

  await assert.rejects(
    () => importEpub(encryptedBuf, 'drm.epub', new DOMParser()),
    { code: 'drm-protected' },
  );

  const emptyBuf = await buildEpubBuffer({
    'OEBPS/content.opf': `<package xmlns="http://www.idpf.org/2007/opf">
      <metadata/>
      <manifest><item id="c1" href="c1.xhtml" media-type="application/xhtml+xml"/></manifest>
      <spine><itemref idref="c1"/></spine>
    </package>`,
    'OEBPS/c1.xhtml': `<html xmlns="http://www.w3.org/1999/xhtml"><body><p>   </p></body></html>`,
  });

  await assert.rejects(
    () => importEpub(emptyBuf, 'empty.epub', new DOMParser()),
    { code: 'empty-book' },
  );
});

const OPF_NAV = `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>テスト</dc:title></metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="c1" href="c1.xhtml" media-type="application/xhtml+xml"/>
    <item id="g" href="gaiji/1-2.png" media-type="image/png"/>
  </manifest>
  <spine><itemref idref="nav"/><itemref idref="c1"/></spine>
</package>`;

test('importEpub keeps gaiji inside the sentence, drops bouten/pagebreak/hidden text and the nav page', async () => {
  const c1 = `﻿<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><body>
  <h1>第一章</h1>
  <p>彼は<img class="gaiji" src="gaiji/1-2.png" alt="躾"/>を受けた。</p>
  <p>これは<img src="gaiji/1-2.png" style="height:1em"/>です。</p>
  <p>強調は<ruby>ここ<rt>・・</rt></ruby>と<ruby>漢字<rt>かんじ</rt></ruby>。</p>
  <span epub:type="pagebreak" id="p12">12</span>
  <p style="display:none">隠れた文</p>
  <p>　</p>
  <p>&#160;</p>
  <p>終わり</p>
</body></html>`;
  const nav = `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><body>
  <nav epub:type="toc"><ol><li><a href="c1.xhtml">第一章</a></li></ol></nav></body></html>`;
  const buf = await buildEpubBuffer({
    'OEBPS/content.opf': OPF_NAV,
    'OEBPS/nav.xhtml': nav,
    'OEBPS/c1.xhtml': c1,
    'OEBPS/gaiji/1-2.png': new Uint8Array([0x89, 0x50]),
  });
  const book = await importEpub(buf, 't.epub', new DOMParser());
  assert.equal(
    book.text,
    ['第一章', '彼は躾を受けた。', 'これはです。', '強調はここと漢字。', '終わり'].join('\n'),
  );
  assert.equal(book.images.length, 0);
  assert.deepEqual(book.overrides.map(o => o.surface), ['漢字']);
  assert.deepEqual(book.chapters, [{ title: '第一章', startLine: 0, level: 0 }]);
});

test('importEpub accepts EPUBs whose only encryption is font obfuscation', async () => {
  const buf = await buildEpubBuffer({
    'META-INF/encryption.xml': `<?xml version="1.0"?>
<encryption xmlns="urn:oasis:names:tc:opendocument:xmlns:container" xmlns:enc="http://www.w3.org/2001/04/xmlenc#">
  <enc:EncryptedData><enc:EncryptionMethod Algorithm="http://www.idpf.org/2008/embedding"/>
    <enc:CipherData><enc:CipherReference URI="OEBPS/font.otf"/></enc:CipherData></enc:EncryptedData>
</encryption>`,
    'OEBPS/content.opf': `<package xmlns="http://www.idpf.org/2007/opf"><metadata/>
      <manifest><item id="c1" href="c1.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="c1"/></spine></package>`,
    'OEBPS/c1.xhtml': `<html xmlns="http://www.w3.org/1999/xhtml"><body><p>読める</p></body></html>`,
  });
  assert.equal((await importEpub(buf, 'f.epub', new DOMParser())).text, '読める');
});

test('importEpub handles a light-novel style EPUB: contents page, footnotes, spacers, bouten, multi-ruby', async () => {
  const JSZipLocal = JSZip;
  const X = (b) => `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE html>\n<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="ja"><head><meta charset="UTF-8"/><title>x</title><link rel="stylesheet" href="../style/s.css"/></head><body class="p-text">${b}</body></html>`;
  const z = new JSZipLocal();
  z.file('mimetype','application/epub+zip');
  z.file('META-INF/container.xml',`<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="item/standard.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`);
  z.file('item/standard.opf',`<?xml version="1.0" encoding="UTF-8"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="u" prefix="rendition: http://www.idpf.org/vocab/rendition/#"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title id="t">ロクでなし魔術講師と禁忌教典</dc:title><dc:creator>羊太郎</dc:creator><meta name="cover" content="cover"/></metadata><manifest>
  <item id="cover" href="image/cover.jpg" media-type="image/jpeg" properties="cover-image"/>
  <item id="nav" href="navigation-documents.xhtml" media-type="application/xhtml+xml" properties="nav"/>
  <item id="p-cover" href="xhtml/p-cover.xhtml" media-type="application/xhtml+xml" properties="svg"/>
  <item id="p-title" href="xhtml/p-title.xhtml" media-type="application/xhtml+xml"/>
  <item id="p-toc" href="xhtml/p-toc.xhtml" media-type="application/xhtml+xml"/>
  <item id="p-001" href="xhtml/p-001.xhtml" media-type="application/xhtml+xml"/>
  <item id="p-002" href="xhtml/p-002.xhtml" media-type="application/xhtml+xml"/>
  <item id="p-colophon" href="xhtml/p-colophon.xhtml" media-type="application/xhtml+xml"/>
  <item id="i1" href="image/i-001.jpg" media-type="image/jpeg"/>
  </manifest><spine page-progression-direction="rtl"><itemref idref="p-cover"/><itemref idref="p-title"/><itemref idref="nav" linear="no"/><itemref idref="p-toc"/><itemref idref="p-001"/><itemref idref="p-002"/><itemref idref="p-colophon"/></spine></package>`);
  z.file('item/image/cover.jpg',new Uint8Array([1,2,3]));
  z.file('item/image/i-001.jpg',new Uint8Array([4,5,6]));
  z.file('item/navigation-documents.xhtml',X(`<nav epub:type="toc" id="toc"><h1>目次</h1><ol><li><a href="xhtml/p-title.xhtml">タイトル</a></li><li><a href="xhtml/p-001.xhtml">プロローグ</a></li><li><a href="xhtml/p-002.xhtml#c2">第一章　<span>「魔術師」</span></a></li></ol></nav>`));
  z.file('item/xhtml/p-cover.xhtml',X(`<div class="main align-center"><svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 800 1200"><image width="800" height="1200" xlink:href="../image/cover.jpg"/></svg></div>`));
  z.file('item/xhtml/p-title.xhtml',X(`<div class="main"><p class="title">ロクでなし魔術講師と禁忌教典</p><p class="author">羊太郎</p></div>`));
  z.file('item/xhtml/p-toc.xhtml',X(`<div class="main"><h2 class="mt">目次</h2><p><a href="p-001.xhtml">プロローグ</a></p><p><a href="p-002.xhtml#c2">第一章</a></p></div>`));
  z.file('item/xhtml/p-001.xhtml',X(`<div class="main"><h2 id="pro" class="mt">プロローグ</h2>
  <p class="p-indent">　<ruby>世界<rt>せかい</rt></ruby>は<ruby>残酷<rt>ざんこく</rt></ruby>だ。<span class="em-sesame"><ruby>誰<rt>﹅</rt></ruby><ruby>も<rt>﹅</rt></ruby></span>が<ruby>知<rt>し</rt></ruby>っている。</p>
  <p><br/></p>
  <p class="p-indent">「ねえ、<ruby><rb>先生</rb><rp>(</rp><rt>せんせい</rt><rp>)</rp></ruby>」</p>
  <p>　彼は<span class="tcy">12</span>年前、<ruby>魔<rt>ま</rt>術<rt>じゅつ</rt></ruby>を学んだ。<a epub:type="noteref" href="#n1">＊1</a></p>
  <p class="illust"><img src="../image/i-001.jpg" alt=""/></p>
  <aside epub:type="footnote" id="n1"><p>注釈：古い言葉だ。</p></aside>
  <div class="scene-break"><p>◇◇◇</p></div>
  <p>最後の行　　　　　 です。<br/>改行の後。</p></div>`));
  z.file('item/xhtml/p-002.xhtml',X(`<div class="main"><h2 id="c2">第一章　「魔術師」</h2><p>本文が始まる。 Hello world   and  <b>bold</b><i>italic</i> text。</p><p><a id="x"></a>アンカー付き。</p></div>`));
  z.file('item/xhtml/p-colophon.xhtml',X(`<div class="main"><p>奥付</p><p>発行　2020年</p></div>`));
  
  const book = await importEpub(await z.generateAsync({ type: 'arraybuffer' }), 'ln.epub', new DOMParser());
  assert.equal(book.title, 'ロクでなし魔術講師と禁忌教典');
  assert.equal(book.author, '羊太郎');
  assert.ok(book.cover);
  assert.equal(book.images.length, 1);
  const lines = book.text.split('\n');
  // the printed 目次 page is not story text, and the manifest nav page is skipped too
  assert.ok(!lines.includes('目次'));
  assert.equal(lines.filter(l => l === 'プロローグ').length, 1);
  assert.equal(lines[3], '　世界は残酷だ。誰もが知っている。');
  assert.equal(lines[5], '　彼は12年前、魔術を学んだ。＊1');
  // the footnote body follows the chapter text instead of interrupting it
  assert.equal(lines[lines.indexOf('改行の後。') + 1], '注釈：古い言葉だ。');
  assert.deepEqual(book.chapters.map(c => c.title), ['タイトル', 'プロローグ', '第一章　「魔術師」']);
  for (const c of book.chapters) assert.ok(lines[c.startLine].length > 0);
  assert.equal(lines[book.chapters[2].startLine], '第一章　「魔術師」');
  // bouten dots are not readings; split ruby keeps one reading for the whole word
  assert.deepEqual(book.overrides.map(o => `${o.surface}:${o.reading}`), ['世界:せかい', '残酷:ざんこく', '知:し', '先生:せんせい', '魔術:まじゅつ']);
});

test('importEpub reads EPUB3 metadata, series refinements, identifier and fixed-layout warning', async () => {
  const opf = `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" xmlns:dc="http://purl.org/dc/elements/1.1/" version="3.0" unique-identifier="uid">
  <metadata>
    <dc:title>系列の本</dc:title>
    <dc:creator>著者名</dc:creator>
    <dc:language>ja</dc:language>
    <dc:publisher>出版社</dc:publisher>
    <dc:date>2020-01-02</dc:date>
    <dc:description>本の説明です。</dc:description>
    <dc:identifier id="uid">urn:isbn:9784000000000</dc:identifier>
    <meta property="belongs-to-collection" id="series-id">大きな系列</meta>
    <meta refines="#series-id" property="collection-type">series</meta>
    <meta refines="#series-id" property="group-position">3</meta>
    <meta property="rendition:layout">pre-paginated</meta>
  </metadata>
  <manifest>
    <item id="c1" href="c1.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine><itemref idref="c1"/></spine>
</package>`;
  const buf = await buildEpubBuffer({
    'OEBPS/content.opf': opf,
    'OEBPS/c1.xhtml': `<html xmlns="http://www.w3.org/1999/xhtml"><body><p>本文です。</p></body></html>`,
  });
  const book = await importEpub(buf, 'meta.epub', new DOMParser());
  assert.equal(book.title, '系列の本');
  assert.equal(book.author, '著者名');
  assert.equal(book.language, 'ja');
  assert.equal(book.publisher, '出版社');
  assert.equal(book.publishedAt, '2020-01-02');
  assert.equal(book.description, '本の説明です。');
  assert.equal(book.series, '大きな系列');
  assert.equal(book.seriesIndex, '3');
  assert.equal(book.identifier, 'urn:isbn:9784000000000');
  assert.deepEqual(book.warnings.filter(w => w.code === 'fixed-layout'), [{ code: 'fixed-layout' }]);
});

test('importEpub keeps nested EPUB3 nav depth', async () => {
  const opf = `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" xmlns:dc="http://purl.org/dc/elements/1.1/" version="3.0">
  <metadata><dc:title>階層目次</dc:title></metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="c1" href="c1.xhtml" media-type="application/xhtml+xml"/>
    <item id="c2" href="c2.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine><itemref idref="c1"/><itemref idref="c2"/></spine>
</package>`;
  const nav = `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
<body><nav epub:type="toc"><ol>
  <li><a href="c1.xhtml#top">第一部</a>
    <ol><li><a href="c1.xhtml#sec">第一章</a>
      <ol><li><a href="c2.xhtml#deep">第一節</a></li></ol>
    </li></ol>
  </li>
</ol></nav></body></html>`;
  const c1 = `<html xmlns="http://www.w3.org/1999/xhtml"><body>
    <h1 id="top">第一部</h1><p>導入。</p><h2 id="sec">第一章</h2><p>本文。</p>
  </body></html>`;
  const c2 = `<html xmlns="http://www.w3.org/1999/xhtml"><body>
    <p id="deep">第一節</p><p>続き。</p>
  </body></html>`;
  const buf = await buildEpubBuffer({
    'OEBPS/content.opf': opf, 'OEBPS/nav.xhtml': nav, 'OEBPS/c1.xhtml': c1, 'OEBPS/c2.xhtml': c2,
  });
  const book = await importEpub(buf, 'nested.epub', new DOMParser());
  assert.deepEqual(book.chapters, [
    { title: '第一部', startLine: 0, level: 0 },
    { title: '第一章', startLine: 2, level: 1 },
    { title: '第一節', startLine: 4, level: 2 },
  ]);
});

test('importEpub falls back to the EPUB2 guide for a cover and skips the cover page', async () => {
  const coverBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0]);
  const opf = `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" xmlns:dc="http://purl.org/dc/elements/1.1/" version="2.0">
  <metadata><dc:title>Guide Cover</dc:title></metadata>
  <manifest>
    <item id="cov" href="cover.xhtml" media-type="application/xhtml+xml"/>
    <item id="img" href="images/cover.jpg" media-type="image/jpeg"/>
    <item id="c1" href="c1.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine><itemref idref="cov"/><itemref idref="c1"/></spine>
  <guide><reference type="cover" href="cover.xhtml"/></guide>
</package>`;
  const cover = `<html xmlns="http://www.w3.org/1999/xhtml"><body><div><img src="images/cover.jpg"/></div></body></html>`;
  const buf = await buildEpubBuffer({
    'OEBPS/content.opf': opf,
    'OEBPS/cover.xhtml': cover,
    'OEBPS/images/cover.jpg': coverBytes,
    'OEBPS/c1.xhtml': `<html xmlns="http://www.w3.org/1999/xhtml"><body><p>本文だけ。</p></body></html>`,
  });
  const book = await importEpub(buf, 'guide.epub', new DOMParser());
  assert.equal(book.cover?.mime, 'image/jpeg');
  assert.deepEqual(Array.from(book.cover?.data ?? []), Array.from(coverBytes));
  assert.equal(book.text, '本文だけ。');
});

test('importEpub skips publisher CSS classes that hide content', async () => {
  const opf = `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" xmlns:dc="http://purl.org/dc/elements/1.1/" version="3.0">
  <metadata><dc:title>CSS Hidden</dc:title></metadata>
  <manifest>
    <item id="css" href="style.css" media-type="text/css"/>
    <item id="c1" href="c1.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine><itemref idref="c1"/></spine>
</package>`;
  const c1 = `<html xmlns="http://www.w3.org/1999/xhtml"><body>
    <p>見える段落。</p>
    <p class="hidden">隠れる段落。</p>
    <p style="visibility:hidden">これも隠れる。</p>
    <p hidden="hidden">これも隠れる。</p>
  </body></html>`;
  const buf = await buildEpubBuffer({
    'OEBPS/content.opf': opf,
    'OEBPS/style.css': '.hidden { display: none; } .visible { color: black; }',
    'OEBPS/c1.xhtml': c1,
  });
  const book = await importEpub(buf, 'hidden.epub', new DOMParser());
  assert.equal(book.text, '見える段落。');
});

test('importEpub without a TOC turns every h1–h3 into a chapter and warns', async () => {
  const opf = `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" xmlns:dc="http://purl.org/dc/elements/1.1/" version="3.0">
  <metadata><dc:title>見出しだけ</dc:title></metadata>
  <manifest><item id="c1" href="c1.xhtml" media-type="application/xhtml+xml"/></manifest>
  <spine><itemref idref="c1"/></spine>
</package>`;
  const c1 = `<html xmlns="http://www.w3.org/1999/xhtml"><body>
    <h1>第一部</h1><p>本文一。</p>
    <h2>第一章</h2><p>本文二。</p>
    <h3>第一節</h3><p>本文三。</p>
  </body></html>`;
  const buf = await buildEpubBuffer({ 'OEBPS/content.opf': opf, 'OEBPS/c1.xhtml': c1 });
  const book = await importEpub(buf, 'headings.epub', new DOMParser());
  assert.deepEqual(book.chapters, [
    { title: '第一部', startLine: 0, level: 0 },
    { title: '第一章', startLine: 2, level: 1 },
    { title: '第一節', startLine: 4, level: 2 },
  ]);
  assert.deepEqual(book.warnings.filter(w => w.code === 'auto-chapters'), [{ code: 'auto-chapters', count: 3 }]);
});

test('importEpub resolves wrapped nav anchors, query hrefs, sorts out-of-order TOCs, and falls back to headings when TOC resolves empty', async () => {
  const opf = `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" xmlns:dc="http://purl.org/dc/elements/1.1/" version="3.0">
  <metadata><dc:title>Nav Edge Cases</dc:title></metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="c1" href="text/ch1.xhtml?v=2" media-type="application/xhtml+xml"/>
    <item id="c2" href="text/ch2.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine><itemref idref="c1"/><itemref idref="c2"/></spine>
</package>`;
  const nav = `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><body>
    <nav epub:type="toc"><ol>
      <li><span><a href="text/ch2.xhtml">第二章</a></span></li>
      <li><p><a href="text/ch1.xhtml?v=2#start">第一章</a></p></li>
    </ol></nav>
  </body></html>`;
  const buf = await buildEpubBuffer({
    'OEBPS/content.opf': opf,
    'OEBPS/nav.xhtml': nav,
    'OEBPS/text/ch1.xhtml': `<html xmlns="http://www.w3.org/1999/xhtml"><body><p id="start">一章本文</p></body></html>`,
    'OEBPS/text/ch2.xhtml': `<html xmlns="http://www.w3.org/1999/xhtml"><body><p>二章本文</p></body></html>`,
  });
  const book = await importEpub(buf, 'wrapped.epub', new DOMParser());
  assert.deepEqual(book.chapters, [
    { title: '第一章', startLine: 0, level: 0 },
    { title: '第二章', startLine: 1, level: 0 },
  ]);

  // TOC pointing only to non-existent targets falls back to heading chapters
  const fallbackNav = `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><body>
    <nav epub:type="toc"><ol><li><a href="text/missing.xhtml">存在しない</a></li></ol></nav>
  </body></html>`;
  const fallbackBuf = await buildEpubBuffer({
    'OEBPS/content.opf': opf,
    'OEBPS/nav.xhtml': fallbackNav,
    'OEBPS/text/ch1.xhtml': `<html xmlns="http://www.w3.org/1999/xhtml"><body><h1>見出し一</h1><p>本文</p></body></html>`,
    'OEBPS/text/ch2.xhtml': `<html xmlns="http://www.w3.org/1999/xhtml"><body><h2>見出し二</h2><p>続き</p></body></html>`,
  });
  const fallbackBook = await importEpub(fallbackBuf, 'fallback.epub', new DOMParser());
  assert.deepEqual(fallbackBook.chapters, [
    { title: '見出し一', startLine: 0, level: 0 },
    { title: '見出し二', startLine: 2, level: 1 },
  ]);
  assert.deepEqual(fallbackBook.warnings.filter(w => w.code === 'auto-chapters'), [{ code: 'auto-chapters', count: 2 }]);
});

test('importEpub preserves hr breaks, strips rt in TOC links, falls back broken fragment to file, and reads rtl direction', async () => {
  const opf = `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/opf" xmlns:dc="http://purl.org/dc/elements/1.1/" version="3.0">
  <metadata><dc:title>RTL Features</dc:title></metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="c1" href="ch1.xhtml" media-type="application/xhtml+xml"/>
    <item id="c2" href="ch2.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine page-progression-direction="rtl"><itemref idref="c1"/><itemref idref="c2"/></spine>
</package>`;
  const nav = `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><body>
    <nav epub:type="toc"><ol>
      <li><a href="ch1.xhtml#missing">第<ruby>一<rt>いち</rt></ruby>章</a></li>
      <li><a href="ch2.xhtml">第二章</a></li>
    </ol></nav>
  </body></html>`;
  const ch1 = `<html xmlns="http://www.w3.org/1999/xhtml"><body><p>一段</p><hr/><p>二段</p></body></html>`;
  const ch2 = `<html xmlns="http://www.w3.org/1999/xhtml"><body><h4>小節</h4><p><ruby>食<rt>た</rt>べる</ruby></p></body></html>`;
  const buf = await buildEpubBuffer({
    'OEBPS/content.opf': opf,
    'OEBPS/nav.xhtml': nav,
    'OEBPS/ch1.xhtml': ch1,
    'OEBPS/ch2.xhtml': ch2,
  });
  const book = await importEpub(buf, 'rtl.epub', new DOMParser());
  assert.equal(book.defaultWritingMode, 'vertical');
  assert.ok(book.text.split('\n').includes('---'));
  assert.deepEqual(book.chapters.map(c => c.title), ['第一章', '第二章']);
  assert.deepEqual(book.overrides.map(o => `${o.surface}:${o.reading}`), ['食:た']);
});

test('importEpub allows image-only fixed-layout, reflowable, and sole-spine cover EPUBs while still rejecting truly empty EPUBs', async () => {
  const png1 = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const png2 = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0x03]);

  // 1. Image-only fixed-layout EPUB
  const fixedOpf = `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" xmlns:dc="http://purl.org/dc/elements/1.1/" version="3.0">
  <metadata>
    <dc:title>Manga Fixed</dc:title>
    <meta property="rendition:layout">pre-paginated</meta>
  </metadata>
  <manifest>
    <item id="p1" href="p1.xhtml" media-type="application/xhtml+xml"/>
    <item id="p2" href="p2.xhtml" media-type="application/xhtml+xml"/>
    <item id="i1" href="img/1.png" media-type="image/png"/>
    <item id="i2" href="img/2.png" media-type="image/png"/>
  </manifest>
  <spine><itemref idref="p1"/><itemref idref="p2"/></spine>
</package>`;
  const fixedBuf = await buildEpubBuffer({
    'OEBPS/content.opf': fixedOpf,
    'OEBPS/img/1.png': png1,
    'OEBPS/img/2.png': png2,
    'OEBPS/p1.xhtml': '<html xmlns="http://www.w3.org/1999/xhtml"><body><img src="img/1.png" width="800" height="1200"/></body></html>',
    'OEBPS/p2.xhtml': '<html xmlns="http://www.w3.org/1999/xhtml"><body><img src="img/2.png" width="800" height="1200"/></body></html>',
  });
  const fixedBook = await importEpub(fixedBuf, 'manga-fixed.epub', new DOMParser());
  assert.equal(fixedBook.images.length, 2);
  assert.equal(fixedBook.text, `${imageLine('img-1')}\n${imageLine('img-2')}`);
  assert.ok(fixedBook.warnings.some(w => w.code === 'fixed-layout'));
  assert.equal(fixedBook.warnings.some(w => w.code === 'low-text'), false);

  // 2. Image-only reflowable EPUB emits low-text warning
  const reflowOpf = fixedOpf.replace('<meta property="rendition:layout">pre-paginated</meta>', '');
  const reflowBuf = await buildEpubBuffer({
    'OEBPS/content.opf': reflowOpf,
    'OEBPS/img/1.png': png1,
    'OEBPS/img/2.png': png2,
    'OEBPS/p1.xhtml': '<html xmlns="http://www.w3.org/1999/xhtml"><body><img src="img/1.png"/></body></html>',
    'OEBPS/p2.xhtml': '<html xmlns="http://www.w3.org/1999/xhtml"><body><img src="img/2.png"/></body></html>',
  });
  const reflowBook = await importEpub(reflowBuf, 'manga-reflow.epub', new DOMParser());
  assert.equal(reflowBook.images.length, 2);
  assert.ok(reflowBook.warnings.some(w => w.code === 'low-text'));

  // 3. Sole-spine cover-image EPUB is NOT emptied
  const soleOpf = `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" xmlns:dc="http://purl.org/dc/elements/1.1/" version="3.0">
  <metadata><dc:title>Single Cover</dc:title></metadata>
  <manifest>
    <item id="cov" href="img/cover.png" media-type="image/png" properties="cover-image"/>
    <item id="p1" href="p1.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine><itemref idref="p1"/></spine>
</package>`;
  const soleBuf = await buildEpubBuffer({
    'OEBPS/content.opf': soleOpf,
    'OEBPS/img/cover.png': png1,
    'OEBPS/p1.xhtml': '<html xmlns="http://www.w3.org/1999/xhtml"><body><img src="img/cover.png"/></body></html>',
  });
  const soleBook = await importEpub(soleBuf, 'sole.epub', new DOMParser());
  assert.equal(soleBook.images.length, 1);
  assert.equal(soleBook.text, imageLine('img-1'));

  // 4. Truly empty EPUB still rejects with empty-book
  const emptyOpf = `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0">
  <metadata><dc:title xmlns:dc="http://purl.org/dc/elements/1.1/">Empty</dc:title></metadata>
  <manifest><item id="p1" href="p1.xhtml" media-type="application/xhtml+xml"/></manifest>
  <spine><itemref idref="p1"/></spine>
</package>`;
  const emptyBuf = await buildEpubBuffer({
    'OEBPS/content.opf': emptyOpf,
    'OEBPS/p1.xhtml': '<html xmlns="http://www.w3.org/1999/xhtml"><body><p>   </p></body></html>',
  });
  await assert.rejects(
    () => importEpub(emptyBuf, 'empty.epub', new DOMParser()),
    err => err?.code === 'empty-book',
  );

  // 5. Workbench/Batch/Export non-regression on stripped image-only content
  const stripped = withoutImageLines(fixedBook.text);
  assert.equal(stripped, '');
  const lines = plainScriptLines(stripped);
  assert.equal(generateTXT(lines, false), '');
  assert.ok(typeof generateSRT(lines) === 'string');
  const docx = await buildDocxBlob(lines, 'hiragana');
  const epub = await buildEpubBlob(lines, { title: 'Manga Fixed' });
  const root = fileURLToPath(new URL('../', import.meta.url));
  const origFetch = globalThis.fetch;
  globalThis.fetch = async url => {
    const target = String(url);
    if (target.endsWith('/fonts/NotoSansJP-Regular.ttf')) {
      const buf = readFileSync(join(root, 'public/fonts/NotoSansJP-Regular.ttf'));
      return { ok: true, status: 200, arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) };
    }
    if (target.endsWith('/fonts/hb-subset.wasm')) {
      const buf = readFileSync(join(root, 'public/fonts/hb-subset.wasm'));
      return { ok: true, status: 200, arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) };
    }
    throw new Error(`Unexpected fetch: ${target}`);
  };
  try {
    const pdf = await buildPdfBlob(lines, { title: 'Manga Fixed' });
    assert.ok(docx.size > 0 && epub.size > 0 && pdf.size > 0);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('importEpub reports monotonic whole-import percent (< 100%) and true image totals instead of 1/1 (100%) per image', async () => {
  const png1 = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const png2 = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0x03]);
  const png3 = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x04, 0x05, 0x06, 0x07]);
  const opf = `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" xmlns:dc="http://purl.org/dc/elements/1.1/" version="3.0">
  <metadata><dc:title>Illustrated Progress</dc:title></metadata>
  <manifest>
    <item id="s1" href="s1.xhtml" media-type="application/xhtml+xml"/>
    <item id="s2" href="s2.xhtml" media-type="application/xhtml+xml"/>
    <item id="s3" href="s3.xhtml" media-type="application/xhtml+xml"/>
    <item id="i1" href="img/1.png" media-type="image/png"/>
    <item id="i2" href="img/2.png" media-type="image/png"/>
    <item id="i3" href="img/3.png" media-type="image/png"/>
  </manifest>
  <spine><itemref idref="s1"/><itemref idref="s2"/><itemref idref="s3"/></spine>
</package>`;
  const buf = await buildEpubBuffer({
    'OEBPS/content.opf': opf,
    'OEBPS/img/1.png': png1,
    'OEBPS/img/2.png': png2,
    'OEBPS/img/3.png': png3,
    'OEBPS/s1.xhtml': '<html xmlns="http://www.w3.org/1999/xhtml"><body><img src="img/1.png"/><p>第一章本文</p></body></html>',
    'OEBPS/s2.xhtml': '<html xmlns="http://www.w3.org/1999/xhtml"><body><img src="img/2.png"/><p>第二章本文</p></body></html>',
    'OEBPS/s3.xhtml': '<html xmlns="http://www.w3.org/1999/xhtml"><body><img src="img/3.png"/><p>第三章本文</p></body></html>',
  });

  const events = [];
  const book = await importEpub(buf, 'illustrated.epub', new DOMParser(), {
    onProgress: p => events.push({ ...p }),
  });

  assert.equal(book.images.length, 3);
  let prevPct = 0;
  for (const ev of events) {
    assert.equal(typeof ev.percent, 'number', `missing percent on stage ${ev.stage}`);
    assert.ok(ev.percent >= prevPct, `EPUB percent regressed from ${prevPct} to ${ev.percent} at ${ev.stage}`);
    assert.ok(ev.percent < 100, `EPUB parser reported premature 100% (${ev.percent}) at ${ev.stage}`);
    prevPct = ev.percent;
  }
  const imageEvents = events.filter(e => e.stage === 'images');
  assert.deepEqual(
    imageEvents.map(e => `${e.current}/${e.total}`),
    ['0/3', '1/3', '2/3', '3/3'],
    'EPUB image extraction must report true total count instead of N/N (100%) on every image',
  );
  // Stages never interleave text -> images -> text -> images.
  const stageRuns = [];
  for (const ev of events) {
    if (stageRuns.at(-1) !== ev.stage) stageRuns.push(ev.stage);
  }
  assert.deepEqual(stageRuns, ['reading', 'text', 'images', 'chapters', 'done']);
});
