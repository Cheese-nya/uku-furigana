import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadTypescript } from './loadTypescript.mjs';

const {
  FINDTEXT_HEATMAP_SIZE,
  FINDTEXT_INPUT_SIZE,
  MAX_PRECISION_TILES,
  alignFindtextDetectionsToPage,
  decodeFindtextHeatmap,
  deduplicateFindtextDetections,
  prepareFindtextTile,
  selectPrecisionRegions,
} = loadTypescript('../app/utils/findtextDetector.ts');
const { lineGeometryFor } = loadTypescript('../app/utils/ocrGlyphLayout.ts');

function logit(p) {
  return Math.log(p / (1 - p));
}

test('selectPrecisionRegions skips clean reliable pages and caps triggered tiles at MAX_PRECISION_TILES', () => {
  const cleanBox = {
    x: 100,
    y: 100,
    width: 300,
    height: 30,
    text: 'きれいな文章です',
    confidence: 0.96,
    role: 'main',
    vertical: false,
    glyphEdges: [0, 0.125, 0.25, 0.375, 0.5, 0.625, 0.75, 0.875, 1],
    lineGeometry: {
      angle: 0,
      cells: Array.from({ length: 8 }, (_, i) => ({
        start: i / 8,
        end: (i + 1) / 8,
        near: 0.1,
        far: 0.9,
        reliable: true,
      })),
    },
  };
  assert.deepEqual(
    selectPrecisionRegions({ pageWidth: 1200, pageHeight: 1600, boxes: [cleanBox], engineUsed: 'ndlocr-lite', elapsedMs: 10, warnings: [] }, 1200, 1600),
    [],
  );

  // Dense skewed unreliable boxes spread across a large image -> capped at MAX_PRECISION_TILES (4)
  const hardBoxes = Array.from({ length: 6 }, (_, i) => ({
    x: (i % 3) * 700 + 40,
    y: Math.floor(i / 3) * 1100 + 40,
    width: 32,
    height: 220,
    text: '東京大学海洋',
    confidence: 0.92,
    role: 'main',
    vertical: true,
    lineGeometry: {
      angle: 0.05,
      cells: Array.from({ length: 6 }, (__, g) => ({
        start: g / 6,
        end: (g + 1) / 6,
        near: 0.1,
        far: 0.9,
        reliable: false,
      })),
    },
  }));
  const regions = selectPrecisionRegions(
    { pageWidth: 2200, pageHeight: 2400, boxes: hardBoxes, engineUsed: 'ndlocr-lite', elapsedMs: 10, warnings: [] },
    2200,
    2400,
  );
  assert.ok(regions.length >= 1 && regions.length <= MAX_PRECISION_TILES);
});

test('prepareFindtextTile writes normalized [0, 1] RGB and white padding out of bounds', () => {
  const rgba = new Uint8ClampedArray(4 * 4 * 4);
  for (let i = 0; i < 16; i++) {
    rgba[i * 4] = 0;
    rgba[i * 4 + 1] = 128;
    rgba[i * 4 + 2] = 255;
    rgba[i * 4 + 3] = 255;
  }
  const region = { x: 0, y: 0, width: 4, height: 4, scale: 1, boxIndices: [0] };
  const tensor = prepareFindtextTile(rgba, 4, 4, region);
  const plane = FINDTEXT_INPUT_SIZE * FINDTEXT_INPUT_SIZE;
  assert.equal(tensor.length, 3 * plane);
  assert.ok(Math.abs(tensor[0] - 0) < 1e-4);
  assert.ok(Math.abs(tensor[plane] - 128 / 255) < 1e-2);
  assert.ok(Math.abs(tensor[2 * plane] - 1) < 1e-4);
  // White padding outside 4x4 region
  assert.equal(tensor[10 * FINDTEXT_INPUT_SIZE + 10], 1.0);
  assert.equal(tensor[plane + 10 * FINDTEXT_INPUT_SIZE + 10], 1.0);
});

test('decodeFindtextHeatmap enforces 3x3 peak NMS, separator suppression, code1/code2/code4 flags, and alignFindtextDetectionsToPage produces valid precisionGeometry', () => {
  const S = FINDTEXT_HEATMAP_SIZE;
  const P = S * S;
  const heatmap = new Float32Array(10 * P).fill(-20);
  const setPeak = (gx, gy, wTile, hTile, { peakP = 0.9, sepP = 0.05, c1 = 0.05, c2 = 0.05, c4 = 0.05 } = {}) => {
    const idx = gy * S + gx;
    heatmap[1 * P + idx] = logit(peakP);
    heatmap[2 * P + idx] = Math.log(wTile / 1024) + 3;
    heatmap[3 * P + idx] = Math.log(hTile / 1024) + 3;
    heatmap[5 * P + idx] = logit(sepP);
    heatmap[6 * P + idx] = logit(c1);
    heatmap[7 * P + idx] = logit(c2);
    heatmap[8 * P + idx] = logit(c4);
  };

  // Three horizontal glyphs + one printed ruby above glyph 0 + one suppressed sep peak
  setPeak(10, 20, 24, 24, { peakP: 0.92, c2: 0.9 }); // x=42, y=82 -> rubyBase
  setPeak(18, 20, 24, 24, { peakP: 0.89 }); // x=74, y=82
  setPeak(26, 20, 24, 24, { peakP: 0.87 }); // x=106, y=82
  setPeak(10, 14, 12, 12, { peakP: 0.85, c1: 0.8 }); // ruby above glyph 0
  setPeak(34, 20, 24, 24, { peakP: 0.9, sepP: 0.85 }); // suppressed by sep channel

  const region = { x: 0, y: 0, width: 768, height: 768, scale: 1, boxIndices: [0] };
  const dets = decodeFindtextHeatmap(heatmap, region);
  assert.equal(dets.length, 4, 'separator peak suppressed cleanly');
  const main0 = dets.find(d => Math.abs(d.cx - 42) < 4 && Math.abs(d.cy - 82) < 4);
  assert.ok(main0 && main0.code2 === true && main0.code1 === false);
  const ruby = dets.find(d => d.code1);
  assert.ok(ruby && Math.abs(ruby.cy - 58) < 4);

  const deduped = deduplicateFindtextDetections([...dets, { ...main0, score: 0.5 }]);
  assert.equal(deduped.length, 4);

  const page = {
    pageWidth: 400,
    pageHeight: 300,
    engineUsed: 'ndlocr-lite',
    elapsedMs: 10,
    warnings: [],
    boxes: [
      {
        x: 24,
        y: 66,
        width: 100,
        height: 32,
        text: '海料理',
        confidence: 0.95,
        role: 'main',
        vertical: false,
      },
    ],
  };

  const refined = alignFindtextDetectionsToPage(page, deduped, 400, 300);
  const b0 = refined.boxes[0];
  assert.ok(b0.precisionGeometry);
  assert.equal(b0.precisionGeometry.cells.length, 3);
  assert.equal(b0.precisionGeometry.cells[0].hasPrintedRubyBase, true);
  assert.equal(b0.precisionGeometry.cells[1].reliable, true);
  assert.equal(refined.printedRubies?.some(r => r.source === 'detector' && r.kind === 'ruby'), true);

  // Confirm strict compatibility with lineGeometryFor validation rules
  const chosen = lineGeometryFor(b0, true);
  assert.equal(chosen, b0.precisionGeometry);
});
