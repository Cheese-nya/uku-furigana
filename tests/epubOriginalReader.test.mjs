import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadTypescript } from './loadTypescript.mjs';

const {
  buildEpubSpineRanges,
  spineForLine,
  lineForSpineScroll,
  isBookmarkInSpine,
  computeIframeScrollMetrics,
  computePrePaginatedScale,
} = loadTypescript('../app/utils/epubReaderUtils.ts');

const read = path => readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8');

test('buildEpubSpineRanges, spineForLine, lineForSpineScroll, and isBookmarkInSpine map across spine items', () => {
  const spine = [
    { index: 0, idref: 's0', zipPath: 'OEBPS/cover.xhtml', mediaType: 'application/xhtml+xml', linear: true, properties: [], layout: 'reflowable' },
    { index: 1, idref: 's1', zipPath: 'OEBPS/ch1.xhtml', mediaType: 'application/xhtml+xml', linear: true, properties: [], layout: 'reflowable' },
    { index: 2, idref: 's2', zipPath: 'OEBPS/ch2.xhtml', mediaType: 'application/xhtml+xml', linear: true, properties: [], layout: 'reflowable' },
  ];
  const toc = [
    { title: '第一章', zipPath: 'OEBPS/ch1.xhtml', fragment: '', level: 0, spineIndex: 1 },
    { title: '第二章', zipPath: 'OEBPS/ch2.xhtml', fragment: '', level: 0, spineIndex: 2 },
  ];
  const chapters = [
    { id: 'c1', title: '第一章', startLine: 10, endLine: 49, level: 0 },
    { id: 'c2', title: '第二章', startLine: 50, endLine: 99, level: 0 },
  ];

  const ranges = buildEpubSpineRanges(spine, toc, chapters, 100);
  assert.equal(ranges.length, 3);
  assert.deepEqual(ranges[0], { spineIndex: 0, zipPath: 'OEBPS/cover.xhtml', startLine: 0, endLine: 9, chapterIndex: 0 });
  assert.deepEqual(ranges[1], { spineIndex: 1, zipPath: 'OEBPS/ch1.xhtml', startLine: 10, endLine: 49, chapterIndex: 0 });
  assert.deepEqual(ranges[2], { spineIndex: 2, zipPath: 'OEBPS/ch2.xhtml', startLine: 50, endLine: 99, chapterIndex: 1 });

  const pos = spineForLine(ranges, 30);
  assert.equal(pos.spineIndex, 1);
  assert.ok(pos.scrollRatio > 0.45 && pos.scrollRatio < 0.55);

  const mapped = lineForSpineScroll(ranges, 2, 0.5);
  assert.equal(mapped.chapterIndex, 1);
  assert.ok(mapped.lineIndex >= 70 && mapped.lineIndex <= 80);

  assert.equal(isBookmarkInSpine(15, 1, ranges), true);
  assert.equal(isBookmarkInSpine(15, 2, ranges), false);
});

test('computeIframeScrollMetrics handles horizontal and vertical-rl negative scrollLeft', () => {
  const horiz = computeIframeScrollMetrics({
    verticalRtl: false,
    scrollLeft: 0,
    scrollTop: 500,
    scrollWidth: 800,
    scrollHeight: 1600,
    clientWidth: 800,
    clientHeight: 600,
  });
  assert.equal(horiz.position, 500);
  assert.equal(horiz.max, 1000);
  assert.equal(horiz.ratio, 0.5);

  const rtl = computeIframeScrollMetrics({
    verticalRtl: true,
    scrollLeft: -600,
    scrollTop: 0,
    scrollWidth: 2000,
    scrollHeight: 600,
    clientWidth: 800,
    clientHeight: 600,
  });
  assert.equal(rtl.position, 600);
  assert.equal(rtl.max, 1200);
  assert.equal(rtl.ratio, 0.5);

  const scale = computePrePaginatedScale({
    pageWidth: 1000,
    pageHeight: 1500,
    containerWidth: 524,
    containerHeight: 896,
  });
  assert.equal(scale, 0.5);
});

test('EpubOriginalReader & PdfOriginalReader enforce sandbox and Chrome 99 invariants', () => {
  const epubComp = read('../app/components/EpubOriginalReader.tsx');
  const pdfComp = read('../app/components/PdfOriginalReader.tsx');

  assert.ok(epubComp.includes('data-testid="epub-original-reader"'));
  assert.ok(epubComp.includes('sandbox="allow-same-origin"'));
  assert.equal(epubComp.includes('allow-scripts'), false, 'EPUB iframe sandbox must NEVER enable scripts');
  assert.ok(epubComp.includes('.dispose()'), 'EPUB reader disposes Blob URLs on cleanup');

  assert.ok(pdfComp.includes('data-testid="pdf-original-reader"'));
  assert.ok(pdfComp.includes('--total-scale-factor'));
  assert.ok(pdfComp.includes('installPdfJsCompat()'));
  assert.ok(pdfComp.includes('renderPageOverlay'));
});
