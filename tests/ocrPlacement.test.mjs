import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadTypescript } from './loadTypescript.mjs';

const { layoutOcrReadings } = loadTypescript('../app/utils/ocrPagePlacement.ts');
const { measureOcrInk } = loadTypescript('../app/utils/ocrInkMask.ts');

const measure = (reading, _vertical, fontSize) => reading.length * fontSize;

test('a page edge constrains the whole cluster before reducing readable ruby size', () => {
  for (const vertical of [true, false]) {
    const box = { x: vertical ? 60 : 0, y: vertical ? 0 : 60, width: vertical ? 26 : 40, height: vertical ? 40 : 26,
      vertical, text: '山川', confidence: 0.96, role: 'main' };
    const geom = { angle: 0, cells: [0, 1].map(i => ({
      start: i / 2, end: (i + 1) / 2, near: 0, far: 1, reliable: true,
    })) };
    const words = ['やま', 'かわ'].map((reading, i) => ({
      line: 0, key: reading, reading, begin: i, end: i + 1, fontSize: 24,
    }));
    const { placements } = layoutOcrReadings([box], [geom], words, 150, 150, 1, 1, measure);
    const left = placements.get('やま');
    const right = placements.get('かわ');
    assert.equal(left.fontSize, 12);
    assert.equal(right.fontSize, 12);
    assert.equal(left.inlineScale, 1);
    assert.equal(right.inlineScale, 1);
    assert.ok(left.centre * 40 >= 12);
    assert.ok((right.centre - left.centre) * 40 >= 25.5 - 1e-6);
  }
});

test('a blocked word measures each font only once across all collision retries', () => {
  const box = { x: 60, y: 80, width: 80, height: 32, text: '図書館', vertical: false, confidence: 0.95, role: 'main' };
  const geom = { angle: 0, cells: [0, 1, 2].map(i => ({
    start: i / 3, end: (i + 1) / 3, near: 0, far: 1, reliable: true,
  })) };
  const sizes = [];
  const { unplacedKeys } = layoutOcrReadings([box], [geom], [
    { key: 'word', line: 0, begin: 0, end: 3, reading: 'としょかん', fontSize: 30 },
  ], 240, 180, 1, 1, (text, vertical, font) => {
    sizes.push(font);
    return measure(text, vertical, font);
  }, { figures: [{ x: 0, y: 20, width: 220, height: 60 }] });
  assert.ok(unplacedKeys.has('word'));
  assert.equal(sizes.length, new Set(sizes).size);
});

test('layoutOcrReadings interpolates unreliable middle cells and places adjacent crowded ruby via PAV staggering without overlap', () => {
  const boxes = [
    { x: 100, y: 200, width: 300, height: 24, text: '一二三四五六', confidence: 0.95, role: 'main', vertical: false },
  ];
  const geometries = [
    {
      angle: 0,
      cells: [
        { start: 0.0, end: 0.16, near: 0.1, far: 0.9, reliable: true },
        { start: 0.16, end: 0.2, near: 0.1, far: 0.9, reliable: false },
        { start: 0.2, end: 0.49, near: 0.1, far: 0.9, reliable: false },
        { start: 0.49, end: 0.66, near: 0.1, far: 0.9, reliable: true },
        { start: 0.66, end: 0.83, near: 0.1, far: 0.9, reliable: true },
        { start: 0.83, end: 1.0, near: 0.1, far: 0.9, reliable: true },
      ],
    },
  ];
  const words = [
    { key: 'w1', line: 0, begin: 1, end: 3, reading: 'あいうえおか', fontSize: 22 },
    { key: 'w2', line: 0, begin: 3, end: 5, reading: 'きくけこさし', fontSize: 22 },
  ];

  const { placements, unplacedKeys } = layoutOcrReadings(boxes, geometries, words, 800, 600, 1, 1, measure);
  assert.equal(unplacedKeys.size, 0);
  const p1 = placements.get('w1');
  const p2 = placements.get('w2');
  assert.ok(p1 && p2);
  // W3C Simple Ruby starting <= 0.5 * fontSize (11px), possibly scaled down uniformly in cluster
  assert.ok(p1.fontSize <= 11 && p2.fontSize <= 11);
  // Jointly staggered placements do not overlap (centre is normalized [0, 1] along box)
  const p1Px = boxes[0].x + p1.centre * boxes[0].width;
  const p2Px = boxes[0].x + p2.centre * boxes[0].width;
  const p1Half = (measure('あいうえおか', false, p1.fontSize) * p1.inlineScale) / 2;
  const p2Half = (measure('きくけこさし', false, p2.fontSize) * p2.inlineScale) / 2;
  assert.ok(p1Px + p1Half <= p2Px - p2Half + 1e-6, `${p1Px}+${p1Half} <= ${p2Px}-${p2Half}`);
});

test('layoutOcrReadings detects printed-ink and static obstacle collisions and reports unplacedKeys cleanly', () => {
  const w = 100;
  const h = 100;
  // Paint crisp ink strokes (<40% tile area so white background stays dominant) in the horizontal ruby lane (y=24..34, x=20..70)
  const data = new Uint8ClampedArray(w * h * 4).fill(255);
  for (let y = 24; y <= 34; y += 3) {
    for (let x = 20; x <= 70; x++) {
      const idx = (y * w + x) * 4;
      data[idx] = 0;
      data[idx + 1] = 0;
      data[idx + 2] = 0;
    }
  }
  const inkMask = measureOcrInk({ data, width: w, height: h });
  const boxes = [
    { x: 20, y: 40, width: 60, height: 14, text: '漢字語', confidence: 0.95, role: 'main', vertical: false },
  ];
  const geometries = [
    {
      angle: 0,
      cells: [
        { start: 0, end: 0.33, near: 0.1, far: 0.9, reliable: true },
        { start: 0.33, end: 0.66, near: 0.1, far: 0.9, reliable: true },
        { start: 0.66, end: 1.0, near: 0.1, far: 0.9, reliable: true },
      ],
    },
  ];
  const words = [
    { key: 'blocked-word', line: 0, begin: 0, end: 2, reading: 'かんじ', fontSize: 14 },
  ];

  const { placements, unplacedKeys } = layoutOcrReadings(
    boxes,
    geometries,
    words,
    100,
    100,
    1,
    1,
    measure,
    { inkMask },
  );
  assert.equal(placements.has('blocked-word'), false);
  assert.equal(unplacedKeys.has('blocked-word'), true);
});

test('a thin stroke missed by the glyph profile can still clear the original line boundary', () => {
  for (const vertical of [false, true]) {
    const box = { x: 40, y: 40, width: 40, height: 40, text: '窓', vertical, confidence: 0.95, role: 'main',
      lineGeometry: { angle: 0, cells: [{ start: 0, end: 1, near: 0.18, far: 0.82, reliable: true }] } };
    const data = new Uint8ClampedArray(120 * 120 * 4).fill(255);
    for (let i = 42; i < 78; i++) {
      const p = vertical ? i * 120 + 78 : 41 * 120 + i;
      data.fill(0, p * 4, p * 4 + 3);
    }
    const { placements } = layoutOcrReadings([box], [box.lineGeometry], [
      { key: 'window', line: 0, begin: 0, end: 1, reading: 'まど', fontSize: 32 },
    ], 120, 120, 1, 1, measure, { inkMask: measureOcrInk({ data, width: 120, height: 120 }) });
    assert.equal(placements.get('window')?.fontSize, 16);
    assert.ok(placements.get('window').gap >= 0.99);
  }
});
