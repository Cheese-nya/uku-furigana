import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadTypescript } from './loadTypescript.mjs';

const {
  computePdfPageLayout,
  PDF_PAGE_INSETS,
  pdfRubySize,
  computeVisiblePageWindow,
  pageForLine,
  lineForPage,
  pageLineRange,
  isBookmarkOnPdfPage,
  alignPdfTextToInk,
  groupPdfTextContent,
  keepOcrOutsidePdfText,
  computePdfRubyOverlays,
  layoutPdfRubyPage,
  pdfTextForAnnotation,
  pdfReadingRotation,
  pdfItemsInViewport,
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
  assert.equal(fitPage.scale, 0.536);
  assert.equal(fitPage.cssHeight, 536);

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

test('fit page leaves both toolbars clear even when the sheet needs less than 25% zoom', () => {
  for (const [containerWidth, containerHeight] of [[390, 844], [844, 390], [790, 920]]) {
    for (const [pageWidthPt, pageHeightPt] of [[842, 595], [595, 842], [2400, 3600]]) {
      const layout = computePdfPageLayout({ pageWidthPt, pageHeightPt, containerWidth, containerHeight, zoomMode: 'fit-page' });
      assert.ok(layout.cssWidth + 2 * PDF_PAGE_INSETS.side <= containerWidth);
      assert.ok(layout.cssHeight + PDF_PAGE_INSETS.top + PDF_PAGE_INSETS.bottom <= containerHeight);
    }
  }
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

test('PDF ruby removes extraction spaces and maps readings to the printed glyphs', () => {
  const source = '物の話と 言 う';
  assert.deepEqual(pdfTextForAnnotation(source), {
    text: '物の話と言う',
    sourceOffsets: [0, 1, 2, 3, 5, 7],
  });
  assert.deepEqual(pdfTextForAnnotation('𠮷 榮 / New York'), {
    text: '𠮷榮 / New York',
    sourceOffsets: [0, 1, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14],
  });

  const { groups } = groupPdfTextContent([{
    str: source, width: 72, height: 10, transform: [10, 0, 0, 10, 10, 70],
  }], undefined, 100, 100);
  const line = {
    tokens: [
      { surface: '物', ruby: 'もの', hasKanji: true },
      { surface: 'の', hasKanji: false },
      { surface: '話', ruby: 'はなし', hasKanji: true },
      { surface: 'と', hasKanji: false },
      { surface: '言', ruby: 'い', hasKanji: true },
      { surface: 'う', hasKanji: false },
    ],
  };
  const centers = () => computePdfRubyOverlays(groups[0], line).map(reading => reading.xPct + reading.widthPct / 2);
  alignPdfTextToInk(groups);
  assert.deepEqual(centers(), [16, 40, 64]);

  const data = new Uint8ClampedArray(100 * 100 * 4).fill(255);
  for (let glyph = 0; glyph < 6; glyph++) {
    for (let y = 24; y < 30; y++) {
      for (let x = 17 + glyph * 10; x < 23 + glyph * 10; x++) {
        data.fill(0, (y * 100 + x) * 4, (y * 100 + x) * 4 + 3);
      }
    }
  }
  alignPdfTextToInk(groups, { data, width: 100, height: 100 });
  centers().forEach((center, index) => {
    assert.ok(Math.abs(center - (20 + index * 20)) < 2, `glyph ${index} at ${center}`);
  });
  assert.equal(groups[0].text, source);
});

test('PDF ruby fits between dense rows and stays on the same side of the column gutter', () => {
  const row = (x, baseline) => ({
    str: '海軍料理', width: 48, height: 12, hasEOL: true,
    transform: [12, 0, 0, 12, x, baseline],
  });
  const { groups } = groupPdfTextContent([row(30, 350), row(30, 336), row(160, 336)], undefined, 240, 400);
  const line = {
    tokens: [
      { surface: '海軍', ruby: 'かいぐん', hasKanji: true },
      { surface: '料理', ruby: 'りょうり', hasKanji: true },
    ],
  };
  const [first, second, dense, nextDense, otherColumn] = layoutPdfRubyPage(groups, [line, line, line]);
  assert.ok(dense.crossRoomPct > 0);
  assert.ok(dense.crossRoomPct < first.crossRoomPct);
  assert.ok(dense.crossRoomPct < otherColumn.crossRoomPct);
  assert.ok(dense.inlineCenterPct + dense.inlineRoomPct / 2 <=
    nextDense.inlineCenterPct - nextDense.inlineRoomPct / 2);
  assert.ok(first.inlineCenterPct + first.inlineRoomPct / 2 <=
    second.inlineCenterPct - second.inlineRoomPct / 2);
  assert.ok(nextDense.inlineCenterPct + nextDense.inlineRoomPct / 2 <
    otherColumn.inlineCenterPct - otherColumn.inlineRoomPct / 2);
});

test('positioned Japanese glyphs form a vertical column even when PDF.js marks each glyph EOL', () => {
  const glyphs = Array.from('吾輩は猫である', (str, index) => ({
    str, width: 16, height: 16, hasEOL: true,
    transform: [16, 0, 0, 16, 150, 320 - index * 16],
  }));
  const { groups } = groupPdfTextContent(glyphs, undefined, 240, 400);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].vertical, true);
  assert.equal(groups[0].text, '吾輩は猫である');
});

test('small vertical readings stay centered on PDF cells and inside the gutter as zoom changes', () => {
  const column = x => Array.from('心臓の音', (str, i) => ({
    str, width: 10, height: 10, fontName: 'jp', hasEOL: true,
    transform: [10, 0, 0, 10, x, 595 - 146 - i * 10],
  }));
  const { groups } = groupPdfTextContent([...column(744), ...column(729)], { jp: { ascent: 0.88 } }, 842, 595, true);
  const line = { tokens: [
    { surface: '心臓', ruby: 'しんぞう', hasKanji: true }, { surface: 'の' }, { surface: '音', ruby: 'おと', hasKanji: true },
  ] };
  alignPdfTextToInk(groups);
  assert.ok(groups.every(group => group.spans.every(span => span.fixedGlyph && !span.inlineGlyphEdges)));
  const placements = layoutPdfRubyPage(groups, [line, line]);
  assert.equal(placements.length, 4);
  const dense = placements[2];
  assert.ok(Math.abs(dense.inlineCenterPct * 5.95 - 147.2) < 0.01);
  for (const zoomMode of [0.46, 0.91, 1.55, 3]) {
    const metrics = computePdfPageLayout({ pageWidthPt: 842, pageHeightPt: 595, containerWidth: 405, containerHeight: 870, zoomMode });
    const { size, gap } = pdfRubySize(dense, metrics, dense.ruby.length);
    assert.ok(size > 4 * zoomMode);
    assert.ok(size + 2 * gap <= dense.crossRoomPct * metrics.cssWidth / 100 + 1e-6);
    assert.ok(size * dense.ruby.length < dense.inlineRoomPct * metrics.cssHeight / 100);
  }
});

test('PDF OCR keeps image text while removing parts already covered by selectable text', () => {
  const page = { pageWidth: 100, pageHeight: 100 };
  const line = {
    x: 10, y: 50, width: 50, height: 4, vertical: false,
    text: '山川 宮城', role: 'main', confidence: 0.99, glyphEdges: [0, 0.2, 0.4, 0.6, 0.8, 1],
  };
  const selectable = { xPct: 10, yPct: 50, widthPct: 20, heightPct: 4, text: '山川' };
  const group = { vertical: false, spans: [selectable] };
  const nearby = { ...group, spans: [{ ...selectable, yPct: 56, widthPct: 50 }] };
  assert.deepEqual(keepOcrOutsidePdfText(line, page, [nearby]), [line]);
  assert.deepEqual(keepOcrOutsidePdfText(line, page, [{
    ...group, spans: [{ ...selectable, widthPct: 47 }],
  }]), []);

  const [imageText] = keepOcrOutsidePdfText(line, page, [group, nearby]);
  assert.equal(imageText.text, '宮城');
  assert.equal(imageText.x, 40);
  assert.equal(imageText.width, 20);
  assert.deepEqual(imageText.glyphEdges.map(edge => Math.round(edge * 100)), [0, 50, 100]);

  const [verticalImageText] = keepOcrOutsidePdfText(
    { ...line, x: line.y, y: line.x, width: line.height, height: line.width, vertical: true },
    page,
    [{ vertical: true, spans: [{ ...selectable, xPct: 50, yPct: 10, widthPct: 4, heightPct: 20 }] }],
  );
  assert.equal(verticalImageText.text, '宮城');
  assert.equal(verticalImageText.y, 40);
  assert.equal(verticalImageText.height, 20);

  // Also verify lineGeometry, precisionGeometry slicing and sourceInline measurement
  const geomBox = {
    x: 10,
    y: 50,
    width: 40,
    height: 8,
    vertical: false,
    text: '山川宮城',
    confidence: 0.96,
    role: 'main',
    glyphEdges: [0, 0.25, 0.5, 0.75, 1],
    lineGeometry: {
      angle: 0.02,
      cells: [
        { start: 0, end: 0.25, near: 0.1, far: 0.9, reliable: true },
        { start: 0.25, end: 0.5, near: 0.1, far: 0.9, reliable: true },
        { start: 0.5, end: 0.75, near: 0.12, far: 0.88, reliable: true },
        { start: 0.75, end: 1, near: 0.12, far: 0.88, reliable: true },
      ],
    },
    precisionGeometry: {
      angle: 0.02,
      cells: [
        { start: 0, end: 0.25, near: 0.1, far: 0.9, centre: 0.125, reliable: true },
        { start: 0.25, end: 0.5, near: 0.1, far: 0.9, centre: 0.375, reliable: true },
        { start: 0.5, end: 0.75, near: 0.15, far: 0.85, centre: 0.625, reliable: true },
        { start: 0.75, end: 1, near: 0.15, far: 0.85, centre: 0.875, reliable: true },
      ],
    },
  };
  const [sliced] = keepOcrOutsidePdfText(geomBox, page, [{ vertical: false, spans: [{ ...selectable, widthPct: 20 }] }]);
  assert.equal(sliced.text, '宮城');
  assert.equal(sliced.lineGeometry.cells.length, 2);
  assert.equal(sliced.lineGeometry.cells[0].start, 0);
  assert.equal(sliced.lineGeometry.cells[1].end, 1);
  assert.equal(sliced.precisionGeometry.cells.length, 2);
  assert.ok(Math.abs(sliced.precisionGeometry.cells[0].centre - 0.25) < 1e-6);

  const hGroup = groupPdfTextContent([{
    str: '物の', width: 40, height: 10, transform: [10, 0, 0, 10, 10, 70],
  }], undefined, 100, 100).groups[0];
  const hLine = {
    tokens: [
      { surface: '物', ruby: 'もの', hasKanji: true },
      { surface: 'の', hasKanji: false },
    ],
  };
  const scaledOverlay = computePdfRubyOverlays(
    {
      ...hGroup,
      spans: [{ ...hGroup.spans[0], sourceInline: { start: 10, size: 80 } }],
    },
    hLine,
  );
  assert.ok(scaledOverlay.length > 0 && scaledOverlay[0].ruby === 'もの');
  assert.ok(scaledOverlay[0].widthPct > 30, 'widthPct reflects sourceInline scaled size');
});

test('sideways print sheets rotate as a unit and retain vertical compound readings across EOL glyphs', () => {
  const column = (text, y) => Array.from(text, (str, index) => ({
    str, fontName: 'jp', width: 10, height: 10, hasEOL: true,
    transform: [0, 10, -10, 0, 66 + index * 10, y],
  }));
  const items = [...column('暗い中、心臓の音が聞こえる。', 774), ...column('青空', 759)];
  const styles = { jp: { vertical: false } };
  assert.equal(pdfReadingRotation(items, styles), 90);
  const upright = pdfItemsInViewport(items, { height: 595, transform: [0, 1, 1, 0, 0, 0] });
  assert.equal(items[0].transform[4], 66, 'source coordinates stay intact');
  assert.equal(upright[0].transform[4], 774);
  assert.equal(upright[0].transform[5], 529);
  assert.equal(pdfReadingRotation(upright, styles), 0);
  const { groups } = groupPdfTextContent(upright, styles, 842, 595, true);
  assert.deepEqual(groups.map(group => group.text), ['暗い中、心臓の音が聞こえる。', '青空']);
  assert.ok(groups.every(group => group.vertical));
  const [reading] = layoutPdfRubyPage(groups, [{ tokens: [
    { surface: '暗い中、' }, { surface: '心臓', hasKanji: true, ruby: 'しんぞう' }, { surface: 'の音が聞こえる。' },
  ] }]);
  assert.equal(reading.vertical, true);
  assert.ok(reading.crossAnchorPct > reading.xPct);
  assert.ok(Math.abs(reading.inlineCenterPct * 5.95 - 107.5) < 0.1);

  assert.equal(pdfReadingRotation(items, { jp: { vertical: true } }), 0);
  assert.equal(pdfReadingRotation(items, styles, 90), 90);
  assert.equal(pdfReadingRotation(items, styles, 270), 270);
  assert.equal(pdfReadingRotation(items.slice(0, 6), styles), 0);
  assert.equal(pdfReadingRotation([...items, { str: 'ordinary horizontal body text' }], styles), 0);
  const reverse = items.map(({ transform: [, , , , x, y], ...rest }) =>
    ({ ...rest, transform: [0, -10, 10, 0, 595 - x, 842 - y] }));
  assert.equal(pdfReadingRotation(reverse, styles), 270);
  const cropped = pdfItemsInViewport(reverse, { height: 595, transform: [0, -1, -1, 0, 842, 595] });
  assert.equal(cropped[0].transform[4], 774);
  assert.equal(cropped[0].transform[5], 529);
});
