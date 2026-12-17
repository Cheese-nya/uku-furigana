import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadTypescript } from './loadTypescript.mjs';

const {
  prepareDeimInput,
  parseDeimOutput,
  routeParseqTier,
  prepareParseqInput,
  decodeParseqLogits,
  mapNdlClassToRole,
  isRecognizableRole,
  detectionToRawBox,
  detectDeimPageVertical,
  extractLineCropRgba,
  NDLOCR_RECOGNITION_VERSION,
  normalizeOcrJapaneseText,
  cleanParseqJapaneseSpaces,
  recognitionRegions,
  isVerticalOcrCrop,
  findMissingVerticalMark,
  verifyVerticalMark,
} = loadTypescript('../app/utils/ndlocrCodec.ts');

/** Naive reference implementation of DEIM preprocess for numerical equivalence checks. */
function referencePrepareDeimInput(rgba, width, height, inputWidth, inputHeight) {
  const mean = [0.485, 0.456, 0.406];
  const invStd = [1 / 0.229, 1 / 0.224, 1 / 0.225];
  const maxWh = Math.max(width, height, 1);
  const planeSize = inputWidth * inputHeight;
  const tensor = new Float32Array(3 * planeSize);
  const scaleX = maxWh / inputWidth;
  const scaleY = maxWh / inputHeight;
  const inv255 = 1 / 255;

  for (let dy = 0; dy < inputHeight; dy += 1) {
    const syFloat = (dy + 0.5) * scaleY - 0.5;
    const y0 = Math.floor(syFloat);
    const y1 = y0 + 1;
    const wy1 = syFloat - y0;
    const wy0 = 1 - wy1;
    for (let dx = 0; dx < inputWidth; dx += 1) {
      const sxFloat = (dx + 0.5) * scaleX - 0.5;
      const x0 = Math.floor(sxFloat);
      const x1 = x0 + 1;
      const wx1 = sxFloat - x0;
      const wx0 = 1 - wx1;
      const sample = ch => {
        const p00 = x0 >= 0 && x0 < width && y0 >= 0 && y0 < height ? rgba[(y0 * width + x0) * 4 + ch] : 0;
        const p10 = x1 >= 0 && x1 < width && y0 >= 0 && y0 < height ? rgba[(y0 * width + x1) * 4 + ch] : 0;
        const p01 = x0 >= 0 && x0 < width && y1 >= 0 && y1 < height ? rgba[(y1 * width + x0) * 4 + ch] : 0;
        const p11 = x1 >= 0 && x1 < width && y1 >= 0 && y1 < height ? rgba[(y1 * width + x1) * 4 + ch] : 0;
        return (p00 * wx0 + p10 * wx1) * wy0 + (p01 * wx0 + p11 * wx1) * wy1;
      };
      const dst = dy * inputWidth + dx;
      tensor[dst] = (sample(0) * inv255 - mean[0]) * invStd[0];
      tensor[planeSize + dst] = (sample(1) * inv255 - mean[1]) * invStd[1];
      tensor[2 * planeSize + dst] = (sample(2) * inv255 - mean[2]) * invStd[2];
    }
  }
  return tensor;
}

/** Naive reference implementation of PARSeq preprocess for numerical equivalence checks. */
function referencePrepareParseqInput(rgba, imgW, imgH, box, targetW, targetH, rotated) {
  const x1 = Math.max(0, Math.min(imgW - 1, Math.trunc(box[0])));
  const y1 = Math.max(0, Math.min(imgH - 1, Math.trunc(box[1])));
  const x2 = Math.max(x1 + 1, Math.min(imgW, Math.trunc(box[2])));
  const y2 = Math.max(y1 + 1, Math.min(imgH, Math.trunc(box[3])));
  const cropW = x2 - x1;
  const cropH = y2 - y1;
  const srcW = rotated ? cropH : cropW;
  const srcH = rotated ? cropW : cropH;
  const scaleX = srcW / targetW;
  const scaleY = srcH / targetH;
  const plane = targetW * targetH;
  const tensor = new Float32Array(3 * plane);
  const invHalf = 1 / 127.5;

  const sampleRgb = (sx, sy, ch) => {
    const cx = Math.max(0, Math.min(srcW - 1, sx));
    const cy = Math.max(0, Math.min(srcH - 1, sy));
    const origX = x1 + (rotated ? cropW - 1 - cy : cx);
    const origY = y1 + (rotated ? cx : cy);
    return rgba[(origY * imgW + origX) * 4 + ch];
  };

  for (let dy = 0; dy < targetH; dy += 1) {
    const syFloat = Math.max(0, Math.min(srcH - 1, (dy + 0.5) * scaleY - 0.5));
    const y0 = Math.floor(syFloat);
    const y1i = Math.min(srcH - 1, y0 + 1);
    const wy1 = syFloat - y0;
    const wy0 = 1 - wy1;
    for (let dx = 0; dx < targetW; dx += 1) {
      const sxFloat = Math.max(0, Math.min(srcW - 1, (dx + 0.5) * scaleX - 0.5));
      const x0 = Math.floor(sxFloat);
      const x1i = Math.min(srcW - 1, x0 + 1);
      const wx1 = sxFloat - x0;
      const wx0 = 1 - wx1;
      const interp = ch => {
        const p00 = sampleRgb(x0, y0, ch);
        const p10 = sampleRgb(x1i, y0, ch);
        const p01 = sampleRgb(x0, y1i, ch);
        const p11 = sampleRgb(x1i, y1i, ch);
        return (p00 * wx0 + p10 * wx1) * wy0 + (p01 * wx0 + p11 * wx1) * wy1;
      };
      const dst = dy * targetW + dx;
      tensor[dst] = interp(2) * invHalf - 1;
      tensor[plane + dst] = interp(1) * invHalf - 1;
      tensor[2 * plane + dst] = interp(0) * invHalf - 1;
    }
  }
  return tensor;
}

test('prepareDeimInput top-left pads to square, resizes to 1024x1024, and applies ImageNet norm', () => {
  // 2x1 RGBA: white left pixel (255,255,255), black right pixel (0,0,0)
  const rgba = new Uint8ClampedArray([
    255, 255, 255, 255,
    0, 0, 0, 255,
  ]);
  const prep = prepareDeimInput(rgba, 2, 1, 2, 2);
  assert.equal(prep.maxWh, 2);
  assert.deepEqual(Array.from(prep.origTargetSizes), [2n, 2n]);
  assert.equal(prep.tensor.length, 3 * 2 * 2);

  // Bottom row (dx=0, dy=1) is zero-padded black
  const bottomPixelVal = prep.tensor[1 * 2 + 0];
  const expectedZeroNorm = (0 - 0.485) / 0.229;
  assert.ok(Math.abs(bottomPixelVal - expectedZeroNorm) < 1e-4);

  // 1:1 top-left pixel (dx=0, dy=0) maps cleanly to (x=0, y=0) = white (255)
  const topLeftR = prep.tensor[0];
  const expectedWhiteR = (1 - 0.485) / 0.229;
  assert.ok(Math.abs(topLeftR - expectedWhiteR) < 1e-4);
});

test('vectorized prepareDeimInput matches reference implementation within 1e-4 for portrait and landscape images', () => {
  const cases = [
    { w: 17, h: 29, outW: 32, outH: 32 }, // portrait upscaling + right padding
    { w: 35, h: 19, outW: 24, outH: 24 }, // landscape downscaling + bottom padding
    { w: 1, h: 5, outW: 8, outH: 8 },     // 1px wide edge case
  ];
  for (const { w, h, outW, outH } of cases) {
    const rgba = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < w * h; i += 1) {
      rgba[i * 4] = (i * 37) % 256;
      rgba[i * 4 + 1] = (i * 73 + 11) % 256;
      rgba[i * 4 + 2] = (i * 109 + 53) % 256;
      rgba[i * 4 + 3] = 255;
    }
    const actual = prepareDeimInput(rgba, w, h, outW, outH).tensor;
    const expected = referencePrepareDeimInput(rgba, w, h, outW, outH);
    assert.equal(actual.length, expected.length);
    let maxDiff = 0;
    for (let i = 0; i < actual.length; i += 1) {
      const diff = Math.abs(actual[i] - expected[i]);
      if (diff > maxDiff) maxDiff = diff;
    }
    assert.ok(maxDiff < 1e-4, `maxDiff=${maxDiff} for ${w}x${h}->${outW}x${outH}`);
  }
});

test('parseDeimOutput converts 1-based labels, clamps coordinates, and suppresses nested duplicates', () => {
  const classes = ['text_block', 'line_main', 'block_rubi', 'block_fig'];
  const outs = {
    labels: [2, 3, 2, 4, 1],
    scores: [0.92, 0.85, 0.6, 0.9, 0.1], // last entry below threshold 0.25
    // Input coords in 1024 space, origWidth=512 -> scale = maxWh/1024 = 0.5
    boxes: [
      100, 100, 300, 500, // large line_main -> 50..150 x 50..250
      140, 110, 170, 220, // block_rubi
      104, 104, 296, 496, // >90% nested duplicate of first line_main -> suppressed
      400, 400, 700, 700, // block_fig -> role 'figure'
      0, 0, 100, 100,     // dropped by confThreshold
    ],
    charCounts: [3, 3, 3, 1, 1],
  };

  const dets = parseDeimOutput(outs, {
    maxWh: 512,
    origWidth: 512,
    origHeight: 512,
    inputWidth: 1024,
    inputHeight: 1024,
    classes,
    confThreshold: 0.25,
    overlapThreshold: 0.9,
  });

  assert.equal(dets.length, 3);
  assert.equal(dets[0].className, 'line_main');
  assert.equal(dets[0].role, 'main');
  assert.deepEqual(dets[0].box, [50, 50, 150, 250]);
  assert.equal(dets[0].vertical, true);

  assert.equal(dets[1].className, 'block_rubi');
  assert.equal(dets[1].role, 'ruby');
  assert.equal(dets[2].className, 'block_fig');
  assert.equal(dets[2].role, 'figure');
});

test('mapNdlClassToRole & isRecognizableRole & float routeParseqTier map properly', () => {
  assert.equal(mapNdlClassToRole('line_title'), 'title');
  assert.equal(mapNdlClassToRole('block_rubi'), 'ruby');
  assert.equal(mapNdlClassToRole('block_folio'), 'running-head');
  assert.equal(isRecognizableRole('main'), true);
  assert.equal(isRecognizableRole('ruby'), true);
  assert.equal(isRecognizableRole('figure'), false);
  assert.equal(isRecognizableRole('running-head'), false);

  assert.equal(routeParseqTier(3), 'parseq30');
  assert.equal(routeParseqTier(2.999), 'parseq30');
  assert.equal(routeParseqTier(3.001), 'parseq30');
  assert.equal(routeParseqTier(2), 'parseq50');
  assert.equal(routeParseqTier(1.999), 'parseq50');
  assert.equal(routeParseqTier(2.001), 'parseq50');
  assert.equal(routeParseqTier(1), 'parseq100');
  assert.equal(routeParseqTier(1.001), 'parseq100');
  assert.equal(routeParseqTier(99), 'parseq100');
});

test('prepareParseqInput flips RGB->BGR and rotates tall vertical boxes 90deg CCW', () => {
  // 2x4 image: top row pure red (255,0,0), bottom rows pure blue (0,0,255)
  const w = 2;
  const h = 4;
  const rgba = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const idx = (y * w + x) * 4;
      if (y === 0) {
        rgba[idx] = 255; rgba[idx + 1] = 0; rgba[idx + 2] = 0; rgba[idx + 3] = 255;
      } else {
        rgba[idx] = 0; rgba[idx + 1] = 0; rgba[idx + 2] = 255; rgba[idx + 3] = 255;
      }
    }
  }
  // Vertical box [0,0,2,4] (h=4 > w*0.85) rotates 90 CCW so top row (y=0, red) moves to left edge (dx=0)
  const targetW = 4;
  const targetH = 2;
  const tensor = prepareParseqInput(rgba, w, h, [0, 0, 2, 4], targetW, targetH);
  const plane = targetW * targetH;
  // At dx=0, dy=0 (left edge = original y=0 red): B=0 -> -1.0, G=0 -> -1.0, R=255 -> +1.0
  assert.ok(Math.abs(tensor[0] - (-1)) < 1e-4, 'plane 0 is B channel');
  assert.ok(Math.abs(tensor[plane] - (-1)) < 1e-4, 'plane 1 is G channel');
  assert.ok(Math.abs(tensor[2 * plane] - 1) < 1e-4, 'plane 2 is R channel');
  // At dx=3, dy=0 (right edge = original y=3 blue): B=255 -> +1.0, R=0 -> -1.0
  assert.ok(Math.abs(tensor[3] - 1) < 1e-4);
  assert.ok(Math.abs(tensor[2 * plane + 3] - (-1)) < 1e-4);
});

test('vectorized prepareParseqInput matches reference implementation for both rotated and non-rotated crops', () => {
  const imgW = 30;
  const imgH = 40;
  const rgba = new Uint8ClampedArray(imgW * imgH * 4);
  for (let i = 0; i < imgW * imgH; i += 1) {
    rgba[i * 4] = (i * 29 + 7) % 256;
    rgba[i * 4 + 1] = (i * 59 + 3) % 256;
    rgba[i * 4 + 2] = (i * 97 + 19) % 256;
    rgba[i * 4 + 3] = 255;
  }

  // Horizontal crop (not rotated)
  const horizBox = [3, 5, 27, 15];
  const horizActual = prepareParseqInput(rgba, imgW, imgH, horizBox, 32, 12, { pageVertical: false });
  const horizRef = referencePrepareParseqInput(rgba, imgW, imgH, horizBox, 32, 12, false);
  for (let i = 0; i < horizActual.length; i += 1) {
    assert.ok(Math.abs(horizActual[i] - horizRef[i]) < 1e-4);
  }

  // Vertical crop (rotated 90deg CCW)
  const vertBox = [4, 2, 14, 36];
  const vertActual = prepareParseqInput(rgba, imgW, imgH, vertBox, 48, 12, { pageVertical: true });
  const vertRef = referencePrepareParseqInput(rgba, imgW, imgH, vertBox, 48, 12, true);
  for (let i = 0; i < vertActual.length; i += 1) {
    assert.ok(Math.abs(vertActual[i] - vertRef[i]) < 1e-4);
  }
});

test('prepareParseqInput respects pageVertical for square/near-square horizontal boxes', () => {
  // 4x4 image: top row red (255,0,0), rest blue (0,0,255)
  const w = 4;
  const h = 4;
  const rgba = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const idx = (y * w + x) * 4;
      rgba[idx] = y === 0 ? 255 : 0;
      rgba[idx + 2] = y === 0 ? 0 : 255;
      rgba[idx + 3] = 255;
    }
  }
  const plane = 4 * 4;

  // On horizontal-dominant page (pageVertical: false), 4x4 square box (h <= w * 1.5) must NOT rotate:
  // top-right pixel (dx=3, dy=0) remains red (R=+1, B=-1).
  const horizSquare = prepareParseqInput(rgba, w, h, [0, 0, 4, 4], 4, 4, { pageVertical: false });
  assert.ok(Math.abs(horizSquare[2 * plane + 3] - 1) < 1e-4, 'top-right stays red when unrotated');
  assert.ok(Math.abs(horizSquare[3] - (-1)) < 1e-4, 'top-right B=-1 when unrotated');

  // On vertical-dominant page (pageVertical: true), 4x4 square box (h > w * 0.85) DOES rotate 90deg CCW:
  // original top row moves to left column (dx=0), so (dx=3, dy=0) is blue (B=+1, R=-1).
  const vertSquare = prepareParseqInput(rgba, w, h, [0, 0, 4, 4], 4, 4, { pageVertical: true });
  assert.ok(Math.abs(vertSquare[3] - 1) < 1e-4, 'top-right becomes blue after 90 CCW rotation');
  assert.ok(Math.abs(vertSquare[2 * plane + 3] - (-1)) < 1e-4, 'top-right R=-1 after 90 CCW rotation');
});

test('extractLineCropRgba extracts padded crops clamped to image bounds and matches direct prepareParseqInput', () => {
  const imgW = 200;
  const imgH = 300;
  const rgba = new Uint8ClampedArray(imgW * imgH * 4);
  for (let y = 0; y < imgH; y += 1) {
    for (let x = 0; x < imgW; x += 1) {
      const idx = (y * imgW + x) * 4;
      rgba[idx] = x % 256;
      rgba[idx + 1] = y % 256;
      rgba[idx + 2] = (x + y) % 256;
      rgba[idx + 3] = 255;
    }
  }

  // Vertical line: w=50, h=200 => thickness=50 => padAlong(Y)=round(50*0.08)=4, padPerp(X)=round(50*0.03)=2
  const vertCrop = extractLineCropRgba(rgba, imgW, imgH, [20, 40, 70, 240], { padBox: true, pageVertical: true });
  assert.deepEqual(vertCrop.box, [18, 36, 72, 244]);
  assert.equal(vertCrop.width, 54);
  assert.equal(vertCrop.height, 208);

  // Near-border horizontal line clamped to [0, imgW] and [0, imgH]
  // w=198, h=40 => thickness=40 => padAlong(X)=round(40*0.08)=3, padPerp(Y)=round(40*0.03)=1
  const edgeCrop = extractLineCropRgba(rgba, imgW, imgH, [1, 0, 199, 40], { padBox: true, pageVertical: false });
  assert.deepEqual(edgeCrop.box, [0, 0, 200, 41]);
  assert.equal(edgeCrop.width, 200);
  assert.equal(edgeCrop.height, 41);

  // Preparing PARSeq from extracted crop produces identical tensor to preparing from full page with padBox: true
  const fromFull = prepareParseqInput(rgba, imgW, imgH, [20, 40, 70, 240], 64, 16, { padBox: true, pageVertical: true });
  const fromCrop = prepareParseqInput(
    vertCrop.rgba,
    vertCrop.width,
    vertCrop.height,
    [0, 0, vertCrop.width, vertCrop.height],
    64,
    16,
    { padBox: false, pageVertical: true },
  );
  assert.equal(fromFull.length, fromCrop.length);
  for (let i = 0; i < fromFull.length; i += 1) {
    assert.ok(Math.abs(fromFull[i] - fromCrop[i]) < 1e-6);
  }
});

test('detectDeimPageVertical votes using elongated recognizable boxes and ignores figures', () => {
  const mk = (role, x1, y1, x2, y2) => ({
    classIndex: 1,
    className: role === 'figure' ? 'block_fig' : 'line_main',
    role,
    confidence: 0.9,
    box: [x1, y1, x2, y2],
    predCharCount: 3,
    vertical: y2 - y1 > x2 - x1,
  });

  // Predominantly horizontal page with a tall figure (figure should be ignored)
  const horizPage = [
    mk('main', 10, 10, 210, 30),
    mk('main', 10, 40, 210, 60),
    mk('main', 10, 70, 210, 90),
    mk('figure', 250, 10, 350, 400),
    mk('figure', 360, 10, 460, 400),
    mk('figure', 470, 10, 570, 400),
    mk('figure', 580, 10, 680, 400),
  ];
  assert.equal(detectDeimPageVertical(horizPage), false);

  // Predominantly vertical page
  const vertPage = [
    mk('main', 200, 10, 230, 300),
    mk('main', 160, 10, 190, 300),
    mk('main', 120, 10, 150, 300),
    mk('main', 10, 320, 120, 340),
  ];
  assert.equal(detectDeimPageVertical(vertPage), true);
});

test('a single line with competing DEIM labels is recognized once, without merging adjacent lines or ruby', () => {
  const line = { className: 'line_title', role: 'title', confidence: 0.48, box: [109, 260, 1043, 303], predCharCount: 3, vertical: false };
  const body = { ...line, className: 'line_main', role: 'main', confidence: 0.85 };
  const next = { ...body, box: [109, 310, 1043, 353] };
  const ruby = { ...body, className: 'block_rubi', role: 'ruby' };
  const region = { ...body, className: 'text_block', role: 'unknown', box: [105, 240, 1048, 380] };
  // The same physical line must not count twice when testing whether a larger region contains two lines.
  assert.deepEqual(recognitionRegions([line, body, ruby, region]), [body, ruby, region]);
  assert.deepEqual(recognitionRegions([body, line, { ...body }, next, region]), [body, next]);
});

test('printed annotations cannot outvote body lines or turn near-square glyphs sideways', () => {
  const body = { className: 'line_main', role: 'main', box: [0, 0, 400, 40], vertical: false };
  const mark = { className: 'block_rubi', role: 'ruby', box: [50, 0, 60, 35], vertical: true };
  assert.equal(detectDeimPageVertical([body, mark, { ...mark, box: [100, 0, 110, 36] }]), false);
  assert.equal(isVerticalOcrCrop(29, 32, false), false);
  assert.equal(isVerticalOcrCrop(32, 29, true), true);
  assert.equal(isVerticalOcrCrop(32, 70, false), true);
});

test('decodeParseqLogits decodes tokens until EOS index 0 and sparse softmax matches exact softmax', () => {
  const charset = ['あ', 'い', '、', 'う']; // EOS=0, idx 1='あ', 2='い', 3='、', 4='う'
  const vocabSize = 5;
  const seqLen = 5;
  const logits = new Float32Array(seqLen * vocabSize).fill(-10);
  // step 0: 'あ' (idx 1)
  logits[0 * vocabSize + 1] = 5;
  // step 1: '、' (idx 3)
  logits[1 * vocabSize + 3] = 5;
  // step 2: 'い' (idx 2)
  logits[2 * vocabSize + 2] = 5;
  // step 3: EOS (idx 0) -> stops before step 4 ('う')
  logits[3 * vocabSize + 0] = 5;
  logits[4 * vocabSize + 4] = 5;

  const decoded = decodeParseqLogits(logits, seqLen, vocabSize, charset);
  assert.equal(decoded.text, 'あ、い');
  assert.equal(decoded.rawLength, 3);
  assert.ok(decoded.confidence > 0.99);

  // Large-vocab sparse softmax equivalence test (vocabSize=2048)
  const bigVocab = 2048;
  const bigCharset = Array.from({ length: bigVocab - 1 }, (_, i) => (i === 0 ? '漢' : i === 1 ? '字' : 'あ'));
  const bigLogits = new Float32Array(3 * bigVocab).fill(-25);
  // Step 0: peak at idx 1 ('漢') = 8.0, runner-up at idx 2 = 6.5, distant noise at -25 (diff=33 > 15)
  bigLogits[0 * bigVocab + 1] = 8.0;
  bigLogits[0 * bigVocab + 2] = 6.5;
  bigLogits[0 * bigVocab + 3] = -2.0;
  // Step 1: peak at idx 2 ('字') = 7.0, runner-up at idx 1 = 4.0
  bigLogits[1 * bigVocab + 2] = 7.0;
  bigLogits[1 * bigVocab + 1] = 4.0;
  // Step 2: EOS
  bigLogits[2 * bigVocab + 0] = 10.0;

  const bigDecoded = decodeParseqLogits(bigLogits, 3, bigVocab, bigCharset);
  assert.equal(bigDecoded.text, '漢字');
  assert.equal(bigDecoded.rawLength, 2);

  // Compute exact softmax probability for steps 0 and 1
  let exactSum = 0;
  for (let t = 0; t < 2; t += 1) {
    let best = -Infinity;
    for (let v = 0; v < bigVocab; v += 1) {
      const val = bigLogits[t * bigVocab + v];
      if (val > best) best = val;
    }
    let denom = 0;
    for (let v = 0; v < bigVocab; v += 1) {
      denom += Math.exp(bigLogits[t * bigVocab + v] - best);
    }
    exactSum += 1 / denom;
  }
  const exactConf = exactSum / 2;
  assert.ok(Math.abs(bigDecoded.confidence - exactConf) < 1e-5, `sparse=${bigDecoded.confidence} exact=${exactConf}`);

  const box = detectionToRawBox(
    {
      classIndex: 1,
      className: 'line_main',
      role: 'main',
      confidence: 0.85,
      box: [10, 20, 40, 220],
      predCharCount: 3,
      vertical: true,
    },
    decoded.text,
    decoded.confidence,
  );
  assert.equal(box.confidence, 0.85);
  assert.equal(box.vertical, true);
  assert.equal(box.width, 30);
  assert.equal(box.height, 200);
});

test('normalizeOcrJapaneseText cleans CJK/punctuation spaces, preserves ASCII spaces, and fixes katakana choonpu', () => {
  assert.equal(normalizeOcrJapaneseText('あ い う え お'), 'あいうえお');
  assert.equal(normalizeOcrJapaneseText('これ は 、 テスト です 。'), 'これは、テストです。');
  assert.equal(normalizeOcrJapaneseText('「 こんにちは ！ 」 『 世界 ？ 』 （ 注 ） 【 重要 】 … ―'), '「こんにちは！」「世界？」'.replace('」「', '」『').replace('？」', '？』') + '（注）【重要】…―');
  assert.equal(normalizeOcrJapaneseText('Hello World 2026'), 'Hello World 2026');
  assert.equal(normalizeOcrJapaneseText('カ|ド と コ｜ヒ と ス丨パ'), 'カードとコーヒとスーパ');
  assert.equal(normalizeOcrJapaneseText('コ｜ヒ｜'), 'コーヒ｜');
  assert.equal(normalizeOcrJapaneseText('ア|イ｜ウ丨エ'), 'アーイーウーエ');
  assert.equal(normalizeOcrJapaneseText('A|B | C'), 'A|B | C');
  assert.equal(normalizeOcrJapaneseText('　吾輩 は 猫 で ある 。'), '　吾輩は猫である。');
  assert.equal(cleanParseqJapaneseSpaces('これ は 、 テスト です 。'), 'これは、テストです。');
});

test('a vertical punctuation recheck requires both a better grid and a compact mark inside the missing cell', () => {
  const text = '帰り道街の明かりを見た。';
  const width = 32;
  const height = (text.length + 1) * width;
  const rgba = new Uint8ClampedArray(width * height * 4).fill(255);
  const crop = { width, height, rgba, box: [0, 0, width, height] };
  const fill = (pos, left, top, w, h) => {
    for (let y = pos * width + top; y < pos * width + top + h; y++) {
      for (let x = left; x < left + w; x++) {
        const i = (y * width + x) * 4;
        rgba.fill(0, i, i + 3);
      }
    }
  };
  for (let i = 0; i <= text.length; i++) if (i !== 3) fill(i, 5, 4, 20, 24);
  assert.equal(findMissingVerticalMark(crop, text), null, 'blank space is not punctuation');
  fill(3, 22, 4, 5, 6);
  assert.equal(findMissingVerticalMark(crop, text), 3);
  assert.equal(findMissingVerticalMark(crop, '帰り道、街の明かりを見た。'), null);
  assert.equal(findMissingVerticalMark(crop, 'ABC街の明かりを見た。'), null);
  fill(3, 5, 4, 20, 24);
  assert.equal(findMissingVerticalMark(crop, text), null, 'do not guess an omitted full-sized character');
});

test('only a second reading that confirms a single punctuation mark at the observed position can change OCR', () => {
  const first = { text: '帰り道街の明かりを見た。', confidence: 0.96, rawLength: 12 };
  const second = { text: '帰り道、街の明かりを見た。', confidence: 0.98, rawLength: 13 };
  assert.deepEqual(verifyVerticalMark(first, second, 3), second);
  assert.deepEqual(verifyVerticalMark(first, { ...second, text: second.text.replace('、', ',') }, 3), second);
  assert.equal(verifyVerticalMark(first, second, 5), first);
  assert.equal(verifyVerticalMark(first, { ...second, confidence: 0.5 }, 3), first);
  assert.equal(verifyVerticalMark(first, { ...second, text: second.text.replace('街', '町') }, 3), first);
  assert.equal(verifyVerticalMark(first, { ...second, text: second.text.replace('、', 'に') }, 3), first);
  assert.equal(verifyVerticalMark(first, first, 3), first);
});

test('recognitionRegions skips text_block regions already covered by line_* detections and keeps ruby/orphan blocks', () => {
  assert.equal(NDLOCR_RECOGNITION_VERSION, 'ndlocr-v2-ruby-1');
  const line1 = { classIndex: 1, className: 'line_main', role: 'main', confidence: 0.95, box: [100, 100, 140, 400], predCharCount: 3, vertical: true };
  const line2 = { classIndex: 1, className: 'line_main', role: 'main', confidence: 0.94, box: [60, 100, 100, 400], predCharCount: 3, vertical: true };
  const redundantBlock = { classIndex: 0, className: 'text_block', role: 'main', confidence: 0.9, box: [58, 98, 142, 402], predCharCount: 1, vertical: true };
  const orphanBlock = { classIndex: 0, className: 'text_block', role: 'main', confidence: 0.88, box: [250, 100, 320, 400], predCharCount: 2, vertical: true };
  const rubyBlock = { classIndex: 5, className: 'block_rubi', role: 'ruby', confidence: 0.86, box: [142, 120, 156, 200], predCharCount: 3, vertical: true };

  const kept = recognitionRegions([line1, line2, redundantBlock, orphanBlock, rubyBlock]);
  assert.deepEqual(kept.map(d => d.box), [line1.box, line2.box, orphanBlock.box, rubyBlock.box]);
});
