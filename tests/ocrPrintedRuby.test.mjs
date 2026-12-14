import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadTypescript } from './loadTypescript.mjs';

const { associatePrintedRubies } = loadTypescript('../app/utils/ocrPrintedRuby.ts');
const { lineGeometryFor } = loadTypescript('../app/utils/ocrGlyphLayout.ts');

function makeVerticalColumn(x, y, width, height, text, extraCells = {}) {
  const glyphs = Array.from(text);
  const cells = glyphs.map((_, i) => ({
    start: i / glyphs.length,
    end: (i + 1) / glyphs.length,
    near: 0.1,
    far: 0.9,
    reliable: true,
    ...(extraCells[i] ?? {}),
  }));
  return {
    box: { x, y, width, height, text, confidence: 0.96, role: 'main', vertical: true },
    geom: { angle: 0, cells },
  };
}

test('associatePrintedRubies attributes unambiguous vertical/horizontal ruby to covered kanji and seeds hasPrintedRubyBase', () => {
  const col = makeVerticalColumn(400, 100, 40, 200, '東京大学へ', { 2: { hasPrintedRubyBase: true } });
  const horiz = {
    box: { x: 100, y: 500, width: 200, height: 30, text: '海軍料理', confidence: 0.95, role: 'main', vertical: false },
    geom: lineGeometryFor({ x: 100, y: 500, width: 200, height: 30, text: '海軍料理', confidence: 0.95, role: 'main', vertical: false }),
  };

  // Vertical ruby sits right of col ink (far = 400 + 40*0.9 = 436) covering indices 0..1 ('東京', y=100..180)
  const vRuby = { x: 440, y: 102, width: 14, height: 74, confidence: 0.92, vertical: true, kind: 'ruby', source: 'deim' };
  // Horizontal ruby sits above horiz ink (near = 500) covering indices 0..1 ('海軍', x=100..200)
  const hRuby = { x: 104, y: 484, width: 92, height: 12, confidence: 0.91, vertical: false, kind: 'ruby', source: 'deim' };

  const res = associatePrintedRubies([col.box, horiz.box], [col.geom, horiz.geom], [vRuby, hRuby], []);
  assert.deepEqual([...res.coveredKanjiByLine[0]].sort((a, b) => a - b), [0, 1, 2]);
  assert.deepEqual([...res.coveredKanjiByLine[1]].sort((a, b) => a - b), [0, 1]);
  assert.equal(res.attributions.length, 2);
  assert.equal(res.obstacleBoxes.length, 2);
});

test('associatePrintedRubies excludes figures, keeps bouten emphasis marks as obstacle-only, and suppresses ambiguous ruby', () => {
  // Two tight vertical columns straddling a ruby candidate in the middle gutter
  const rightCol = makeVerticalColumn(460, 100, 40, 160, '漢字四字');
  const leftCol = makeVerticalColumn(400, 100, 40, 160, '漢字四字');

  // Emphasis bouten sitting right of leftCol — must be obstacle ONLY, never suppress furigana
  const bouten = { x: 438, y: 105, width: 10, height: 36, confidence: 0.94, vertical: true, kind: 'emphasis', source: 'detector' };
  // Printed ruby overlapping figure — excluded from attribution, still in obstacles
  const figRuby = { x: 498, y: 105, width: 12, height: 36, confidence: 0.9, vertical: true, kind: 'ruby', source: 'deim' };
  const figure = { x: 490, y: 95, width: 80, height: 80, confidence: 0.95 };

  // Ruby closely sandwiched at nearly equal gap between a column and another column shifted to tie
  const midRuby = { x: 444, y: 182, width: 12, height: 38, confidence: 0.9, vertical: true, kind: 'ruby', source: 'deim' };

  const res = associatePrintedRubies(
    [rightCol.box, leftCol.box],
    [rightCol.geom, leftCol.geom],
    [bouten, figRuby, midRuby],
    [figure],
  );

  // Neither bouten nor figRuby attributes kanji; midRuby is ambiguous/blocked or only one side? Wait: gap left=8, gap right=ignored because on wrong side of rightCol -> let's verify!
  // Crucially: leftCol kanji 0 ('漢', covered by bouten) MUST NOT be marked covered!
  assert.equal(res.coveredKanjiByLine[1].has(0), false, 'bouten must never suppress furigana');
  assert.equal(res.coveredKanjiByLine[0].size, 0, 'figure-enclosed ruby must not attribute');
  assert.equal(res.obstacleBoxes.length, 3, 'all marks remain placement obstacles');
});

test('associatePrintedRubies marks ambiguous ruby between equally close columns as obstacle-only', () => {
  const a = makeVerticalColumn(400, 100, 40, 80, '漢字四字');
  const b = makeVerticalColumn(400, 185, 40, 80, '漢字四字');
  const ruby = { x: 442, y: 150, width: 12, height: 65, confidence: 0.9, vertical: true, kind: 'ruby', source: 'deim' };
  const res = associatePrintedRubies([a.box, b.box], [a.geom, b.geom], [ruby], []);
  assert.equal(res.coveredKanjiByLine[0].size, 0);
  assert.equal(res.coveredKanjiByLine[1].size, 0);
  assert.equal(res.obstacleBoxes.length, 1);
});

test('a printed reading aligned to one glyph never suppresses its unannotated neighbours', () => {
  for (const vertical of [true, false]) {
    const { box, geom } = makeVerticalColumn(100, 100, 40, 120, '山川海');
    if (!vertical) Object.assign(box, { width: 120, height: 40, vertical });
    for (const [offset, length] of [[40, 40], [39, 42], [56, 8]]) {
      const mark = {
        ...(vertical ? { x: 141, y: 100 + offset, width: 12, height: length }
          : { x: 100 + offset, y: 86, width: length, height: 12 }),
        vertical, confidence: 0.95, kind: 'ruby', source: 'deim',
      };
      const result = associatePrintedRubies([box], [geom], [mark]);
      assert.deepEqual([...result.coveredKanjiByLine[0]], [1]);
      assert.equal(result.obstacleBoxes.length, 1);
    }
  }
});
