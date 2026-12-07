import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadTypescript } from './loadTypescript.mjs';

const { orderReadingBoxes, extractGeometricRubyBoxes, filterRubyBoxes } = loadTypescript('../app/utils/ocrLayout.ts');
const { lineGeometryFor } = loadTypescript('../app/utils/ocrGlyphLayout.ts');
const { associatePrintedRubies } = loadTypescript('../app/utils/ocrPrintedRuby.ts');
const { ocrAnnotationParagraphs, projectOcrReadingsWithHints } = loadTypescript('../app/utils/ocrAnnotation.ts');
const { layoutOcrReadings } = loadTypescript('../app/utils/ocrPagePlacement.ts');

const measure = (reading, _vertical, fontSize) => reading.length * fontSize;

function runFullOcrPipeline(page, filterRuby = true) {
  const ordered = orderReadingBoxes(filterRubyBoxes(page.boxes, true, filterRuby), true);
  const rubies = page.printedRubies ?? extractGeometricRubyBoxes(page.boxes, true);
  const geoms = ordered.map(box => lineGeometryFor(box, false));
  const { coveredKanjiByLine, obstacleBoxes } = associatePrintedRubies(ordered, geoms, rubies, page.figures ?? []);
  const paragraphs = ocrAnnotationParagraphs(ordered);
  const lines = paragraphs.map(p => ({
    tokens:
      p.text === '東京に行く。'
        ? [
            { surface: '東京', ruby: 'とうきょう', hasKanji: true },
            { surface: 'に', hasKanji: false },
            { surface: '行', ruby: 'い', hasKanji: true },
            { surface: 'く。', hasKanji: false },
          ]
        : [],
  }));
  const { wordsByLine } = projectOcrReadingsWithHints(paragraphs, lines, ordered.length, 'hiragana', coveredKanjiByLine);
  const rubyWords = wordsByLine.flatMap((list, line) =>
    list.map((w, idx) => ({
      key: `${line}:${idx}`,
      line,
      begin: w.begin,
      end: w.end,
      reading: w.reading,
      fontSize: 20,
    })),
  );
  return { ordered, wordsByLine, placement: layoutOcrReadings(ordered, geoms, rubyWords, page.pageWidth, page.pageHeight, 1, 1, measure, { printedRubies: obstacleBoxes }) };
}

test('OCR typesetting pipeline achieves parity across NDLOCR-Lite v2, Apple Vision, and legacy cache without lineGeometry/printedRubies', () => {
  const baseBody = { x: 400, y: 100, width: 32, height: 180, text: '東京に行く。', confidence: 0.95, role: 'main', vertical: true };
  const printedRuby = { x: 436, y: 102, width: 14, height: 56, confidence: 0.91, vertical: true, kind: 'ruby', source: 'deim' };

  const ndlocrPage = {
    pageWidth: 600,
    pageHeight: 800,
    engineUsed: 'ndlocr-lite',
    elapsedMs: 12,
    warnings: [],
    printedRubies: [printedRuby],
    boxes: [baseBody],
  };

  const appleVisionPage = {
    pageWidth: 600,
    pageHeight: 800,
    engineUsed: 'apple-vision',
    elapsedMs: 9,
    warnings: [],
    boxes: [
      baseBody,
      { x: 436, y: 102, width: 14, height: 56, text: 'とうきょう', confidence: 0.9, role: 'unknown', vertical: true },
    ],
  };

  const legacyCacheNoGeometry = {
    pageWidth: 600,
    pageHeight: 800,
    engineUsed: 'ndlocr-lite',
    elapsedMs: 15,
    warnings: [],
    boxes: [baseBody],
  };

  const ndl = runFullOcrPipeline(ndlocrPage, true);
  const av = runFullOcrPipeline(appleVisionPage, true);
  const legacy = runFullOcrPipeline(legacyCacheNoGeometry, true);

  // Both NDLOCR-Lite (with printedRubies) and Apple Vision (heuristic extracted ruby) suppress '東京' and only place '行' -> 'い'
  assert.deepEqual(ndl.wordsByLine[0].map(w => w.reading), ['い']);
  assert.deepEqual(av.wordsByLine[0].map(w => w.reading), ['い']);
  assert.equal(ndl.placement.unplacedKeys.size, 0);
  assert.equal(av.placement.unplacedKeys.size, 0);

  // Legacy cache without ruby data still safely synthesizes fallback geometry and places readings cleanly
  assert.deepEqual(legacy.wordsByLine[0].map(w => w.reading), ['とうきょう', 'い']);
  assert.equal(legacy.placement.unplacedKeys.size, 0);
});
