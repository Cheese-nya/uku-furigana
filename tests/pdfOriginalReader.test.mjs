import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadTypescript } from './loadTypescript.mjs';

const {
  computePdfPageLayout,
  computeVisiblePageWindow,
  pageForLine,
  lineForPage,
  pageLineRange,
  isBookmarkOnPdfPage,
  groupPdfTextContent,
  computePdfRubyOverlays,
} = loadTypescript('../app/utils/pdfReaderUtils.ts');

test('computePdfPageLayout handles fit-width, fit-page, zoom clamping, DPR cap, and maxCanvasDim', () => {
  const desktopFitW = computePdfPageLayout({
    pageWidthPt: 595,
    pageHeightPt: 842,
    containerWidth: 1280,
    containerHeight: 800,
    zoomMode: 'fit-width',
    devicePixelRatio: 3,
  });
  assert.equal(desktopFitW.cssWidth, 920);
  assert.ok(desktopFitW.outputScale <= 2, 'DPR capped at <= 2');
  assert.ok(desktopFitW.canvasWidth <= 2400 && desktopFitW.canvasHeight <= 2400);

  const mobileFitW = computePdfPageLayout({
    pageWidthPt: 595,
    pageHeightPt: 842,
    containerWidth: 390,
    containerHeight: 844,
    zoomMode: 'fit-width',
    devicePixelRatio: 3,
  });
  assert.equal(mobileFitW.cssWidth, 374);
  assert.equal(mobileFitW.outputScale, 2);

  const fitPage = computePdfPageLayout({
    pageWidthPt: 800,
    pageHeightPt: 1000,
    containerWidth: 1000,
    containerHeight: 704,
    zoomMode: 'fit-page',
    devicePixelRatio: 1,
  });
  assert.equal(fitPage.scale, 0.6);
  assert.equal(fitPage.cssHeight, 600);

  const tooSmall = computePdfPageLayout({
    pageWidthPt: 600,
    pageHeightPt: 800,
    containerWidth: 800,
    containerHeight: 600,
    zoomMode: 0.05,
  });
  assert.equal(tooSmall.scale, 0.25);

  const tooBig = computePdfPageLayout({
    pageWidthPt: 600,
    pageHeightPt: 800,
    containerWidth: 800,
    containerHeight: 600,
    zoomMode: 5.0,
    devicePixelRatio: 2,
    maxCanvasDim: 2400,
  });
  assert.equal(tooBig.scale, 3.0);
  assert.ok(tooBig.canvasHeight <= 2400, `canvasHeight ${tooBig.canvasHeight} <= 2400`);
  assert.ok(tooBig.outputScale < 2, 'outputScale shrinks to respect maxCanvasDim');
});

test('computeVisiblePageWindow computes render and keep overscan sets cleanly', () => {
  assert.deepEqual(
    [...computeVisiblePageWindow([1], 10, 2, 3).renderPages],
    [1, 2, 3],
  );
  assert.deepEqual(
    [...computeVisiblePageWindow([1], 10, 2, 3).keepPages],
    [1, 2, 3, 4],
  );
  const mid = computeVisiblePageWindow([5, 6], 10, 2, 3);
  assert.deepEqual([...mid.renderPages], [3, 4, 5, 6, 7, 8]);
  assert.deepEqual([...mid.keepPages], [2, 3, 4, 5, 6, 7, 8, 9]);
  assert.deepEqual([...computeVisiblePageWindow([], 0).renderPages], []);
});

test('pageForLine, lineForPage, pageLineRange, and isBookmarkOnPdfPage handle pageStarts, -1 gaps, and scanned PDFs', () => {
  const pageStarts = [0, 12, -1, 25];
  assert.equal(pageForLine(pageStarts, 0, 40, 4), 1);
  assert.equal(pageForLine(pageStarts, 11, 40, 4), 1);
  assert.equal(pageForLine(pageStarts, 12, 40, 4), 2);
  assert.equal(pageForLine(pageStarts, 24, 40, 4), 2);
  assert.equal(pageForLine(pageStarts, 25, 40, 4), 4);

  assert.equal(lineForPage(pageStarts, 1, 40, 4), 0);
  assert.equal(lineForPage(pageStarts, 2, 40, 4), 12);
  assert.equal(lineForPage(pageStarts, 3, 40, 4), 25);
  assert.equal(lineForPage(pageStarts, 4, 40, 4), 25);

  assert.deepEqual(pageLineRange(pageStarts, 1, 40, 4), { start: 0, end: 11 });
  assert.deepEqual(pageLineRange(pageStarts, 2, 40, 4), { start: 12, end: 24 });
  assert.deepEqual(pageLineRange(pageStarts, 4, 40, 4), { start: 25, end: 39 });

  assert.equal(isBookmarkOnPdfPage(14, 2, pageStarts, 40, 4), true);
  assert.equal(isBookmarkOnPdfPage(14, 1, pageStarts, 40, 4), false);
  assert.equal(isBookmarkOnPdfPage(14, 3, pageStarts, 40, 4), false);

  // Scanned PDF (empty content -> totalLines = 1, no pageStarts)
  assert.equal(pageForLine(undefined, 2, 1, 5), 3);
  assert.equal(lineForPage(undefined, 3, 1, 5), 2);
  assert.equal(isBookmarkOnPdfPage(2, 3, undefined, 1, 5), true);
  assert.equal(isBookmarkOnPdfPage(2, 2, undefined, 1, 5), false);
});

test('groupPdfTextContent groups horizontal and vertical spans and computePdfRubyOverlays maps kanji boxes', () => {
  const items = [
    { str: '吾輩', transform: [12, 0, 0, 12, 50, 750], width: 24, height: 12, fontName: 'f1' },
    { str: 'は猫である', transform: [12, 0, 0, 12, 74, 750], width: 60, height: 12, fontName: 'f1', hasEOL: true },
    { str: 'Hello', transform: [12, 0, 0, 12, 50, 700], width: 30, height: 12, fontName: 'f1' },
    { str: 'World', transform: [12, 0, 0, 12, 86, 700], width: 30, height: 12, fontName: 'f1', hasEOL: true },
    // Vertical tategaki column
    { str: '縦', transform: [12, 0, 0, 12, 400, 720], width: 12, height: 12, fontName: 'fv' },
    { str: '書', transform: [12, 0, 0, 12, 400, 706], width: 12, height: 12, fontName: 'fv' },
  ];
  const styles = { f1: { vertical: false }, fv: { vertical: true } };
  const grouped = groupPdfTextContent(items, styles, 595, 842);

  assert.equal(grouped.groups.length, 3);
  assert.equal(grouped.groups[0].text, '吾輩は猫である');
  assert.equal(grouped.groups[0].vertical, false);
  assert.equal(grouped.groups[1].text, 'Hello World');
  assert.equal(grouped.groups[2].text, '縦書');
  assert.equal(grouped.groups[2].vertical, true);
  assert.equal(grouped.spanMetaByItemIndex.get(1)?.startOffset, 2);
  assert.equal(grouped.spanMetaByItemIndex.get(3)?.startOffset, 6);
  assert.equal(grouped.nonWhitespaceLength, 19);

  const overlays = computePdfRubyOverlays(grouped.groups[0], {
    id: '0',
    rawText: '吾輩は猫である',
    cleanText: '吾輩は猫である',
    tokens: [
      { surface: '吾輩', ruby: 'わがはい', hasKanji: true },
      { surface: 'は', hasKanji: false },
      { surface: '猫', ruby: 'ねこ', hasKanji: true },
      { surface: 'である', hasKanji: false },
    ],
  });
  assert.equal(overlays.length, 2);
  assert.equal(overlays[0].surface, '吾輩');
  assert.equal(overlays[0].ruby, 'わがはい');
  assert.equal(overlays[1].surface, '猫');
  assert.equal(overlays[1].ruby, 'ねこ');
  assert.ok(overlays[1].xPct > overlays[0].xPct);
});
