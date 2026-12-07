import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadTypescript } from './loadTypescript.mjs';

const { layoutOcrReadings } = loadTypescript('../app/utils/ocrPagePlacement.ts');
const { measureOcrInk } = loadTypescript('../app/utils/ocrInkMask.ts');

const measure = (reading, _vertical, fontSize) => reading.length * fontSize;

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
