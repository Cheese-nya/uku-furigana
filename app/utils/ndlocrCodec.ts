import type { OcrLineRole, OcrRawBox } from './ocrTypes';
import type { OcrModelKey } from './ocrModelStore';

const IMAGENET_MEAN = [0.485, 0.456, 0.406] as const;
const IMAGENET_INV_STD = [1 / 0.229, 1 / 0.224, 1 / 0.225] as const;

export interface DeimPreparedInput {
  tensor: Float32Array;
  origTargetSizes: BigInt64Array;
  maxWh: number;
  inputWidth: number;
  inputHeight: number;
}

export interface DeimDetection {
  classIndex: number;
  className: string;
  role: OcrLineRole;
  confidence: number;
  box: [number, number, number, number];
  predCharCount: number;
  vertical: boolean;
}

export function mapNdlClassToRole(className: string): OcrLineRole {
  switch (className) {
    case 'line_main':
      return 'main';
    case 'line_title':
      return 'title';
    case 'line_caption':
      return 'caption';
    case 'line_note':
    case 'line_note_tochu':
      return 'note';
    case 'block_rubi':
      return 'ruby';
    case 'line_ad':
    case 'block_ad':
      return 'ad';
    case 'block_fig':
    case 'block_chart':
    case 'block_table':
      return 'figure';
    case 'block_pillar':
    case 'block_folio':
      return 'running-head';
    default:
      return 'unknown';
  }
}

/**
 * Match `ndl-lab/ndlocr-lite/src/deim.py` (`DEIM.preprocess`):
 * 1. Top-left pad source RGB image into a black square of size `maxWh = max(width, height)`.
 * 2. Bilinear resize square to `(inputWidth, inputHeight)`.
 * 3. Normalize with ImageNet mean/std in NCHW RGB order.
 *
 * Vectorized with precomputed X/Y index & weight LUTs and zero per-pixel closures.
 * Only interpolates the active `(0..activeW, 0..activeH)` image region and fills the
 * padded black region with constant normalized zero `(-IMAGENET_MEAN[c] * IMAGENET_INV_STD[c])`.
 */
export function prepareDeimInput(
  rgba: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number,
  inputWidth = 1024,
  inputHeight = 1024,
): DeimPreparedInput {
  const maxWh = Math.max(width, height, 1);
  const planeSize = inputWidth * inputHeight;
  const plane2 = planeSize * 2;
  const tensor = new Float32Array(3 * planeSize);
  const scaleX = maxWh / inputWidth;
  const scaleY = maxWh / inputHeight;
  const inv255 = 1 / 255;

  const scaleR = inv255 * IMAGENET_INV_STD[0];
  const scaleG = inv255 * IMAGENET_INV_STD[1];
  const scaleB = inv255 * IMAGENET_INV_STD[2];
  const zeroR = -IMAGENET_MEAN[0] * IMAGENET_INV_STD[0];
  const zeroG = -IMAGENET_MEAN[1] * IMAGENET_INV_STD[1];
  const zeroB = -IMAGENET_MEAN[2] * IMAGENET_INV_STD[2];

  const x0Lut = new Int32Array(inputWidth);
  const wx0Lut = new Float32Array(inputWidth);
  const wx1Lut = new Float32Array(inputWidth);
  let activeW = 0;
  for (let dx = 0; dx < inputWidth; dx += 1) {
    const sxFloat = (dx + 0.5) * scaleX - 0.5;
    const x0 = Math.floor(sxFloat);
    const wx1 = sxFloat - x0;
    x0Lut[dx] = x0;
    wx1Lut[dx] = wx1;
    wx0Lut[dx] = 1 - wx1;
    if (width > 0 && x0 < width) {
      activeW = dx + 1;
    }
  }

  const y0Lut = new Int32Array(inputHeight);
  const wy0Lut = new Float32Array(inputHeight);
  const wy1Lut = new Float32Array(inputHeight);
  let activeH = 0;
  for (let dy = 0; dy < inputHeight; dy += 1) {
    const syFloat = (dy + 0.5) * scaleY - 0.5;
    const y0 = Math.floor(syFloat);
    const wy1 = syFloat - y0;
    y0Lut[dy] = y0;
    wy1Lut[dy] = wy1;
    wy0Lut[dy] = 1 - wy1;
    if (height > 0 && y0 < height) {
      activeH = dy + 1;
    }
  }

  let innerXStart = 0;
  while (innerXStart < activeW && x0Lut[innerXStart] < 0) innerXStart += 1;
  let innerXEnd = activeW;
  while (innerXEnd > innerXStart && x0Lut[innerXEnd - 1] + 1 >= width) innerXEnd -= 1;

  const rowStride = width * 4;

  for (let dy = 0; dy < activeH; dy += 1) {
    const y0 = y0Lut[dy];
    const y1 = y0 + 1;
    const wy0 = wy0Lut[dy];
    const wy1 = wy1Lut[dy];
    const row0Valid = y0 >= 0 && y0 < height;
    const row1Valid = y1 >= 0 && y1 < height;
    const row0Base = y0 * rowStride;
    const row1Base = y1 * rowStride;
    const dstRow = dy * inputWidth;

    if (row0Valid && row1Valid) {
      for (let dx = 0; dx < innerXStart; dx += 1) {
        const x0 = x0Lut[dx];
        const x1 = x0 + 1;
        const wx0 = wx0Lut[dx];
        const wx1 = wx1Lut[dx];
        const x0Valid = x0 >= 0 && x0 < width;
        const x1Valid = x1 >= 0 && x1 < width;
        const i00 = row0Base + x0 * 4;
        const i10 = row0Base + x1 * 4;
        const i01 = row1Base + x0 * 4;
        const i11 = row1Base + x1 * 4;
        const r = ((x0Valid ? rgba[i00] : 0) * wx0 + (x1Valid ? rgba[i10] : 0) * wx1) * wy0
          + ((x0Valid ? rgba[i01] : 0) * wx0 + (x1Valid ? rgba[i11] : 0) * wx1) * wy1;
        const g = ((x0Valid ? rgba[i00 + 1] : 0) * wx0 + (x1Valid ? rgba[i10 + 1] : 0) * wx1) * wy0
          + ((x0Valid ? rgba[i01 + 1] : 0) * wx0 + (x1Valid ? rgba[i11 + 1] : 0) * wx1) * wy1;
        const b = ((x0Valid ? rgba[i00 + 2] : 0) * wx0 + (x1Valid ? rgba[i10 + 2] : 0) * wx1) * wy0
          + ((x0Valid ? rgba[i01 + 2] : 0) * wx0 + (x1Valid ? rgba[i11 + 2] : 0) * wx1) * wy1;
        const dst = dstRow + dx;
        tensor[dst] = r * scaleR + zeroR;
        tensor[planeSize + dst] = g * scaleG + zeroG;
        tensor[plane2 + dst] = b * scaleB + zeroB;
      }

      for (let dx = innerXStart; dx < innerXEnd; dx += 1) {
        const xOff = x0Lut[dx] * 4;
        const wx0 = wx0Lut[dx];
        const wx1 = wx1Lut[dx];
        const i00 = row0Base + xOff;
        const i10 = i00 + 4;
        const i01 = row1Base + xOff;
        const i11 = i01 + 4;
        const r = (rgba[i00] * wx0 + rgba[i10] * wx1) * wy0 + (rgba[i01] * wx0 + rgba[i11] * wx1) * wy1;
        const g = (rgba[i00 + 1] * wx0 + rgba[i10 + 1] * wx1) * wy0 + (rgba[i01 + 1] * wx0 + rgba[i11 + 1] * wx1) * wy1;
        const b = (rgba[i00 + 2] * wx0 + rgba[i10 + 2] * wx1) * wy0 + (rgba[i01 + 2] * wx0 + rgba[i11 + 2] * wx1) * wy1;
        const dst = dstRow + dx;
        tensor[dst] = r * scaleR + zeroR;
        tensor[planeSize + dst] = g * scaleG + zeroG;
        tensor[plane2 + dst] = b * scaleB + zeroB;
      }

      for (let dx = innerXEnd; dx < activeW; dx += 1) {
        const x0 = x0Lut[dx];
        const x1 = x0 + 1;
        const wx0 = wx0Lut[dx];
        const wx1 = wx1Lut[dx];
        const x0Valid = x0 >= 0 && x0 < width;
        const x1Valid = x1 >= 0 && x1 < width;
        const i00 = row0Base + x0 * 4;
        const i10 = row0Base + x1 * 4;
        const i01 = row1Base + x0 * 4;
        const i11 = row1Base + x1 * 4;
        const r = ((x0Valid ? rgba[i00] : 0) * wx0 + (x1Valid ? rgba[i10] : 0) * wx1) * wy0
          + ((x0Valid ? rgba[i01] : 0) * wx0 + (x1Valid ? rgba[i11] : 0) * wx1) * wy1;
        const g = ((x0Valid ? rgba[i00 + 1] : 0) * wx0 + (x1Valid ? rgba[i10 + 1] : 0) * wx1) * wy0
          + ((x0Valid ? rgba[i01 + 1] : 0) * wx0 + (x1Valid ? rgba[i11 + 1] : 0) * wx1) * wy1;
        const b = ((x0Valid ? rgba[i00 + 2] : 0) * wx0 + (x1Valid ? rgba[i10 + 2] : 0) * wx1) * wy0
          + ((x0Valid ? rgba[i01 + 2] : 0) * wx0 + (x1Valid ? rgba[i11 + 2] : 0) * wx1) * wy1;
        const dst = dstRow + dx;
        tensor[dst] = r * scaleR + zeroR;
        tensor[planeSize + dst] = g * scaleG + zeroG;
        tensor[plane2 + dst] = b * scaleB + zeroB;
      }
    } else {
      for (let dx = 0; dx < activeW; dx += 1) {
        const x0 = x0Lut[dx];
        const x1 = x0 + 1;
        const wx0 = wx0Lut[dx];
        const wx1 = wx1Lut[dx];
        const x0Valid = x0 >= 0 && x0 < width;
        const x1Valid = x1 >= 0 && x1 < width;
        const v00 = row0Valid && x0Valid;
        const v10 = row0Valid && x1Valid;
        const v01 = row1Valid && x0Valid;
        const v11 = row1Valid && x1Valid;
        const i00 = row0Base + x0 * 4;
        const i10 = row0Base + x1 * 4;
        const i01 = row1Base + x0 * 4;
        const i11 = row1Base + x1 * 4;
        const r = ((v00 ? rgba[i00] : 0) * wx0 + (v10 ? rgba[i10] : 0) * wx1) * wy0
          + ((v01 ? rgba[i01] : 0) * wx0 + (v11 ? rgba[i11] : 0) * wx1) * wy1;
        const g = ((v00 ? rgba[i00 + 1] : 0) * wx0 + (v10 ? rgba[i10 + 1] : 0) * wx1) * wy0
          + ((v01 ? rgba[i01 + 1] : 0) * wx0 + (v11 ? rgba[i11 + 1] : 0) * wx1) * wy1;
        const b = ((v00 ? rgba[i00 + 2] : 0) * wx0 + (v10 ? rgba[i10 + 2] : 0) * wx1) * wy0
          + ((v01 ? rgba[i01 + 2] : 0) * wx0 + (v11 ? rgba[i11 + 2] : 0) * wx1) * wy1;
        const dst = dstRow + dx;
        tensor[dst] = r * scaleR + zeroR;
        tensor[planeSize + dst] = g * scaleG + zeroG;
        tensor[plane2 + dst] = b * scaleB + zeroB;
      }
    }

    if (activeW < inputWidth) {
      const padStart = dstRow + activeW;
      const padEnd = dstRow + inputWidth;
      tensor.fill(zeroR, padStart, padEnd);
      tensor.fill(zeroG, planeSize + padStart, planeSize + padEnd);
      tensor.fill(zeroB, plane2 + padStart, plane2 + padEnd);
    }
  }

  if (activeH < inputHeight) {
    const padStart = activeH * inputWidth;
    tensor.fill(zeroR, padStart, planeSize);
    tensor.fill(zeroG, planeSize + padStart, plane2);
    tensor.fill(zeroB, plane2 + padStart, plane2 + planeSize);
  }

  return {
    tensor,
    origTargetSizes: new BigInt64Array([BigInt(inputHeight), BigInt(inputWidth)]),
    maxWh,
    inputWidth,
    inputHeight,
  };
}

export interface DeimRawOutputs {
  labels: ArrayLike<number | bigint>;
  boxes: ArrayLike<number>;
  scores: ArrayLike<number>;
  charCounts?: ArrayLike<number | bigint>;
}

/**
 * Match `DEIM.postprocess` & `_suppress_overlapping_regions` in `ndl-lab/ndlocr-lite/src/deim.py`.
 */
export function parseDeimOutput(
  outputs: DeimRawOutputs,
  options: {
    maxWh: number;
    origWidth: number;
    origHeight: number;
    inputWidth?: number;
    inputHeight?: number;
    classes: string[];
    confThreshold?: number;
    overlapThreshold?: number;
  },
): DeimDetection[] {
  const inputWidth = options.inputWidth ?? 1024;
  const confThreshold = options.confThreshold ?? 0.25;
  const overlapThreshold = options.overlapThreshold ?? 0.9;
  const scale = options.maxWh / inputWidth;
  const count = outputs.scores.length;
  const raw: DeimDetection[] = [];

  for (let i = 0; i < count; i += 1) {
    const score = Number(outputs.scores[i]);
    if (!(score > confThreshold)) continue;
    const rawLabel = Number(outputs.labels[i]);
    const classIndex = rawLabel - 1;
    if (classIndex < 0 || classIndex >= options.classes.length) continue;

    const base = i * 4;
    const x1 = Math.max(0, Math.min(options.origWidth, Math.trunc(Number(outputs.boxes[base]) * scale)));
    const y1 = Math.max(0, Math.min(options.origHeight, Math.trunc(Number(outputs.boxes[base + 1]) * scale)));
    const x2 = Math.max(0, Math.min(options.origWidth, Math.trunc(Number(outputs.boxes[base + 2]) * scale)));
    const y2 = Math.max(0, Math.min(options.origHeight, Math.trunc(Number(outputs.boxes[base + 3]) * scale)));
    const w = x2 - x1;
    const h = y2 - y1;
    if (w <= 0 || h <= 0) continue;

    const className = options.classes[classIndex];
    raw.push({
      classIndex,
      className,
      role: mapNdlClassToRole(className),
      confidence: score,
      box: [x1, y1, x2, y2],
      predCharCount: outputs.charCounts ? Number(outputs.charCounts[i]) : 100,
      vertical: h > w,
    });
  }

  if (overlapThreshold <= 0 || raw.length <= 1) return raw;

  const areas = raw.map(d => (d.box[2] - d.box[0]) * (d.box[3] - d.box[1]));
  const order = raw.map((_, idx) => idx).sort((a, b) => areas[b] - areas[a]);
  const keptByClass = new Map<number, number[]>();
  const suppressed = new Set<number>();

  for (const idx of order) {
    const area = areas[idx];
    if (area <= 0) continue;
    const det = raw[idx];
    const [x1, y1, x2, y2] = det.box;
    const kept = keptByClass.get(det.classIndex) ?? [];
    let drop = false;
    for (const otherIdx of kept) {
      if (areas[otherIdx] <= area) continue;
      const [ox1, oy1, ox2, oy2] = raw[otherIdx].box;
      const ix = Math.max(0, Math.min(x2, ox2) - Math.max(x1, ox1));
      const iy = Math.max(0, Math.min(y2, oy2) - Math.max(y1, oy1));
      if ((ix * iy) / area >= overlapThreshold) {
        drop = true;
        break;
      }
    }
    if (drop) {
      suppressed.add(idx);
    } else {
      kept.push(idx);
      keptByClass.set(det.classIndex, kept);
    }
  }

  return raw.filter((_, idx) => !suppressed.has(idx));
}

export const NDLOCR_RECOGNITION_VERSION = 'ndlocr-v2-ruby-1';

/** DEIM can give one rectangle several line labels. Crop and recognize it just once. */
export function recognitionRegions(detections: DeimDetection[]): DeimDetection[] {
  const unique: DeimDetection[] = [];
  const lineSlots = new Map<string, number>();
  for (const det of detections) {
    // Keep semantic obstacles and optional ads separate even when the same box also has a body label.
    if (det.className.startsWith('line_') && det.role !== 'ad') {
      const key = det.box.join(',');
      const slot = lineSlots.get(key);
      if (slot !== undefined) {
        if (det.confidence > unique[slot].confidence) unique[slot] = det;
        continue;
      }
      lineSlots.set(key, unique.length);
    }
    unique.push(det);
  }
  // PARSeq reads one line. A layout block already localized as lines is not another line.
  const lines = Array.from(lineSlots.values(), slot => unique[slot]);
  return unique.filter(region => {
    if (region.className !== 'text_block') return true;
    const [x1, y1, x2, y2] = region.box;
    let contained = 0;
    for (const line of lines) {
      const [left, top, right, bottom] = line.box;
      const w = Math.max(0, Math.min(x2, right) - Math.max(x1, left));
      const h = Math.max(0, Math.min(y2, bottom) - Math.max(y1, top));
      const intersection = w * h;
      if (intersection < (right - left) * (bottom - top) * 0.85) continue;
      if (++contained >= 2 || intersection >= (x2 - x1) * (y2 - y1) * 0.85) return false;
    }
    return true;
  });
}

export function routeParseqTier(predCharCount: number): Exclude<OcrModelKey, 'deim'> {
  const bucket = Math.round(predCharCount);
  if (bucket === 3) return 'parseq30';
  if (bucket === 2) return 'parseq50';
  return 'parseq100';
}

export interface ParseqCropOptions {
  pageVertical?: boolean;
  padBox?: boolean;
}

export interface LineCropRgba {
  rgba: Uint8ClampedArray;
  width: number;
  height: number;
  box: [number, number, number, number];
}

/** Use the same reading axis for recognition, glyph measurement and the reader overlay. */
export function isVerticalOcrCrop(width: number, height: number, pageVertical?: boolean): boolean {
  return height > width * (pageVertical === false ? 1.5 : 0.85);
}

function resolveCropBounds(
  imgW: number,
  imgH: number,
  box: readonly [number, number, number, number],
  options: ParseqCropOptions = {},
): [number, number, number, number] {
  let x1 = Math.max(0, Math.min(imgW - 1, Math.trunc(box[0])));
  let y1 = Math.max(0, Math.min(imgH - 1, Math.trunc(box[1])));
  let x2 = Math.max(x1 + 1, Math.min(imgW, Math.trunc(box[2])));
  let y2 = Math.max(y1 + 1, Math.min(imgH, Math.trunc(box[3])));

  if (options.padBox) {
    const rawW = x2 - x1;
    const rawH = y2 - y1;
    const thickness = Math.min(rawW, rawH);
    const padAlong = Math.max(1, Math.round(thickness * 0.08));
    const padPerp = Math.max(1, Math.round(thickness * 0.03));
    const isVerticalAxis = isVerticalOcrCrop(rawW, rawH, options.pageVertical);
    const padX = isVerticalAxis ? padPerp : padAlong;
    const padY = isVerticalAxis ? padAlong : padPerp;
    x1 = Math.max(0, x1 - padX);
    y1 = Math.max(0, y1 - padY);
    x2 = Math.min(imgW, x2 + padX);
    y2 = Math.min(imgH, y2 + padY);
  }

  return [x1, y1, x2, y2];
}

/**
 * Determine whether a page's DEIM detections are predominantly vertical (tategaki)
 * by voting across elongated recognizable line boxes (`h > w * 1.35` vs `w > h * 1.35`).
 */
export function detectDeimPageVertical(detections: readonly DeimDetection[]): boolean {
  let verticalVotes = 0;
  let horizontalVotes = 0;
  let fallbackVotes = 0;
  for (const det of detections) {
    if (!isRecognizableRole(det.role) || det.role === 'ruby' || det.role === 'ad') continue;
    const w = det.box[2] - det.box[0];
    const h = det.box[3] - det.box[1];
    if (w <= 0 || h <= 0) continue;
    fallbackVotes += det.vertical ? 1 : -1;
    if (h > w * 1.35) {
      verticalVotes += 1;
    } else if (w > h * 1.35) {
      horizontalVotes += 1;
    }
  }
  if (verticalVotes === 0 && horizontalVotes === 0) {
    return fallbackVotes >= 0;
  }
  return verticalVotes >= horizontalVotes;
}

/**
 * Extract a compact RGBA crop for a single detected text line so the worker can
 * release the full-page RGBA buffer immediately after DEIM during batch processing.
 */
export function extractLineCropRgba(
  rgba: Uint8ClampedArray | Uint8Array,
  imgW: number,
  imgH: number,
  box: readonly [number, number, number, number],
  options: ParseqCropOptions = {},
): LineCropRgba {
  const [x1, y1, x2, y2] = resolveCropBounds(imgW, imgH, box, options);
  const width = Math.max(1, x2 - x1);
  const height = Math.max(1, y2 - y1);
  const out = new Uint8ClampedArray(width * height * 4);
  const rowBytes = width * 4;
  const srcStride = imgW * 4;
  for (let row = 0; row < height; row += 1) {
    const srcStart = (y1 + row) * srcStride + x1 * 4;
    out.set(rgba.subarray(srcStart, srcStart + rowBytes), row * rowBytes);
  }
  return {
    rgba: out,
    width,
    height,
    box: [x1, y1, x2, y2],
  };
}

/**
 * Match `ndl-lab/ndlocr-lite/src/parseq.py` (`PARSEQ.preprocess`):
 * 1. Crop `[x1, y1, x2, y2]` (with optional reading-axis / perpendicular safe padding).
 * 2. Orientation-aware 90° CCW rotation: on horizontal-dominant pages (`pageVertical === false`),
 *    rotate only when `cropH > cropW * 1.5`; otherwise rotate when `cropH > cropW * 0.85`.
 * 3. Bilinear resize to `(targetW, targetH)` via precomputed separable offset LUTs.
 * 4. Flip RGB -> BGR (matching `resized[:, :, ::-1]` in `parseq.py` where `img` was RGB).
 * 5. Normalize `(v / 127.5) - 1.0` in NCHW Float32.
 */
export function prepareParseqInput(
  rgba: Uint8ClampedArray | Uint8Array,
  imgW: number,
  imgH: number,
  box: readonly [number, number, number, number],
  targetW: number,
  targetH: number,
  options: ParseqCropOptions = {},
): Float32Array {
  const [x1, y1, x2, y2] = resolveCropBounds(imgW, imgH, box, options);
  const cropW = x2 - x1;
  const cropH = y2 - y1;
  const rotated = isVerticalOcrCrop(cropW, cropH, options.pageVertical);

  const srcW = rotated ? cropH : cropW;
  const srcH = rotated ? cropW : cropH;
  const scaleX = srcW / targetW;
  const scaleY = srcH / targetH;
  const plane = targetW * targetH;
  const plane2 = plane * 2;
  const tensor = new Float32Array(3 * plane);
  const invHalf = 1 / 127.5;
  const imgStride = imgW * 4;

  const x0Off = new Int32Array(targetW);
  const x1Off = new Int32Array(targetW);
  const wx0Lut = new Float32Array(targetW);
  const wx1Lut = new Float32Array(targetW);
  for (let dx = 0; dx < targetW; dx += 1) {
    const sxFloat = Math.max(0, Math.min(srcW - 1, (dx + 0.5) * scaleX - 0.5));
    const sx0 = Math.floor(sxFloat);
    const sx1 = Math.min(srcW - 1, sx0 + 1);
    const wx1 = sxFloat - sx0;
    wx1Lut[dx] = wx1;
    wx0Lut[dx] = 1 - wx1;
    if (rotated) {
      x0Off[dx] = (y1 + sx0) * imgStride;
      x1Off[dx] = (y1 + sx1) * imgStride;
    } else {
      x0Off[dx] = (x1 + sx0) * 4;
      x1Off[dx] = (x1 + sx1) * 4;
    }
  }

  const y0Off = new Int32Array(targetH);
  const y1Off = new Int32Array(targetH);
  const wy0Lut = new Float32Array(targetH);
  const wy1Lut = new Float32Array(targetH);
  for (let dy = 0; dy < targetH; dy += 1) {
    const syFloat = Math.max(0, Math.min(srcH - 1, (dy + 0.5) * scaleY - 0.5));
    const sy0 = Math.floor(syFloat);
    const sy1 = Math.min(srcH - 1, sy0 + 1);
    const wy1 = syFloat - sy0;
    wy1Lut[dy] = wy1;
    wy0Lut[dy] = 1 - wy1;
    if (rotated) {
      y0Off[dy] = (x1 + cropW - 1 - sy0) * 4;
      y1Off[dy] = (x1 + cropW - 1 - sy1) * 4;
    } else {
      y0Off[dy] = (y1 + sy0) * imgStride;
      y1Off[dy] = (y1 + sy1) * imgStride;
    }
  }

  for (let dy = 0; dy < targetH; dy += 1) {
    const y0Base = y0Off[dy];
    const y1Base = y1Off[dy];
    const wy0 = wy0Lut[dy];
    const wy1 = wy1Lut[dy];
    const dstRow = dy * targetW;

    for (let dx = 0; dx < targetW; dx += 1) {
      const xo0 = x0Off[dx];
      const xo1 = x1Off[dx];
      const wx0 = wx0Lut[dx];
      const wx1 = wx1Lut[dx];

      const i00 = y0Base + xo0;
      const i10 = y0Base + xo1;
      const i01 = y1Base + xo0;
      const i11 = y1Base + xo1;

      const r = (rgba[i00] * wx0 + rgba[i10] * wx1) * wy0 + (rgba[i01] * wx0 + rgba[i11] * wx1) * wy1;
      const g = (rgba[i00 + 1] * wx0 + rgba[i10 + 1] * wx1) * wy0 + (rgba[i01 + 1] * wx0 + rgba[i11 + 1] * wx1) * wy1;
      const b = (rgba[i00 + 2] * wx0 + rgba[i10 + 2] * wx1) * wy0 + (rgba[i01 + 2] * wx0 + rgba[i11 + 2] * wx1) * wy1;

      const dst = dstRow + dx;
      // Channel order is B, G, R (RGB flipped via `[:,:,::-1]` in parseq.py).
      tensor[dst] = b * invHalf - 1;
      tensor[plane + dst] = g * invHalf - 1;
      tensor[plane2 + dst] = r * invHalf - 1;
    }
  }

  return tensor;
}

const CJK_CHAR_CLASS = '[\\u3040-\\u309F\\u30A0-\\u30FF\\u31F0-\\u31FF\\u3400-\\u4DBF\\u4E00-\\u9FFF\\uF900-\\uFAFF\\u3005-\\u3007]';
const CJK_INTER_SPACE_RE = new RegExp(`(${CJK_CHAR_CLASS})[ \\t]+(?=${CJK_CHAR_CLASS})`, 'g');
const JP_PUNCT_BEFORE_SPACE_RE = /[ \t]+([、。！？「」『』（）【】…―])/g;
const JP_PUNCT_AFTER_SPACE_RE = /([、。！？「」『』（）【】…―])[ \t]+/g;
const KATAKANA_CHOONPU_BAR_RE = /([ァ-ヶ])[|｜丨](?=[ァ-ヶ])/g;

/**
 * Normalize OCR-recognized Japanese text:
 * - Remove stray ASCII spaces between CJK characters or adjacent to Japanese punctuation/brackets.
 * - Preserve spaces between ASCII words.
 * - Conservatively fix vertical bar misrecognized as choonpu (`ー`) between katakana characters.
 */
export function normalizeOcrJapaneseText(text: string): string {
  if (!text) return text;
  return text
    .replace(CJK_INTER_SPACE_RE, '$1')
    .replace(JP_PUNCT_BEFORE_SPACE_RE, '$1')
    .replace(JP_PUNCT_AFTER_SPACE_RE, '$1')
    .replace(KATAKANA_CHOONPU_BAR_RE, '$1ー');
}

export function cleanParseqJapaneseSpaces(text: string): string {
  return normalizeOcrJapaneseText(text);
}

/**
 * Match `PARSEQ.read` in `ndl-lab/ndlocr-lite/src/parseq.py`:
 * argmax over vocab per step, stop at index `0` (EOS), map `charset[idx - 1]`.
 */
export function decodeParseqLogits(
  logits: ArrayLike<number>,
  seqLen: number,
  vocabSize: number,
  charset: readonly string[],
): { text: string; rawLength: number; confidence: number } {
  const chars: string[] = [];
  let confidenceSum = 0;
  let stepCount = 0;

  for (let t = 0; t < seqLen; t += 1) {
    const offset = t * vocabSize;
    let bestIdx = 0;
    let bestVal = -Infinity;
    for (let v = 0; v < vocabSize; v += 1) {
      const val = logits[offset + v];
      if (val > bestVal) {
        bestVal = val;
        bestIdx = v;
      }
    }
    if (bestIdx === 0) break;

    // Sparse softmax probability of the chosen token: skip terms with `bestVal - val > 15`
    // (exp(-15) ~= 3e-7), preserving 6-digit confidence accuracy while skipping ~99% of Math.exp calls.
    let expSum = 0;
    for (let v = 0; v < vocabSize; v += 1) {
      const diff = bestVal - logits[offset + v];
      if (diff <= 15) {
        expSum += Math.exp(-diff);
      }
    }
    confidenceSum += 1 / expSum;
    stepCount += 1;

    const ch = charset[bestIdx - 1];
    if (ch !== undefined) chars.push(ch);
  }

  const rawText = chars.join('');
  return {
    text: normalizeOcrJapaneseText(rawText),
    rawLength: chars.length,
    confidence: stepCount > 0 ? confidenceSum / stepCount : 1,
  };
}

/**
 * A missed full-width punctuation cell shifts every subsequent reading. Only request a
 * second recognition when one extra cell puts the boundaries in substantially clearer
 * gaps and contains a single small, non-empty mark. Never infer text from ink alone.
 */
export function findMissingVerticalMark({ rgba, width, height }: LineCropRgba, text: string): number | null {
  if (!/^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}々ー]+[。！？]?$/u.test(text)) return null;
  const count = Array.from(text).length;
  const pitch = height / (count + 1);
  if (count < 8 || count >= 25 || width < 12 || pitch < width * 0.75 || pitch > width * 1.6) return null;

  // Sample a fixed number of pixels per row so checking an ordinary line stays inexpensive.
  const ink = (fraction: number) => {
    const row = Math.floor(fraction * height) * width;
    let dark = 0;
    for (let i = 0; i < 16; i++) {
      const p = (row + Math.floor((i + 0.5) * width / 16)) * 4;
      if (rgba[p + 3] > 128 && rgba[p] + 2 * rgba[p + 1] + rgba[p + 2] < 560) dark++;
    }
    return dark / 16;
  };
  const boundaryInk = (n: number, offset: number) => {
    let total = 0;
    for (let i = 1; i < n; i++) total += ink((i + offset - 0.03) / n) + ink((i + offset + 0.03) / n);
    return total / (2 * (n - 1));
  };
  // Account for asymmetric crop padding by moving the whole grid, never individual boundaries.
  const centre = boundaryInk(count, 0);
  if (centre < 0.12) return null;
  const original = Math.min(centre, boundaryInk(count, -0.06), boundaryInk(count, 0.06));
  if (original < 0.12) return null;
  let offset = 0;
  let best = boundaryInk(count + 1, 0);
  for (const shift of [-0.06, 0.06]) {
    const score = boundaryInk(count + 1, shift);
    if (score < best) {
      best = score;
      offset = shift;
    }
  }
  if (best > Math.min(0.085, original * 0.5)) return null;
  let candidate: number | null = null;
  for (let i = 1; i < count; i++) {
    let rows = 0;
    let density = 0;
    for (let j = 0; j < 16; j++) {
      const coverage = ink((i + offset + (j + 0.5) / 16) / (count + 1));
      if (coverage > 0) rows++;
      density += coverage;
    }
    if (rows >= 2 && rows <= 6 && density / 16 <= 0.06) {
      if (candidate !== null) return null;
      candidate = i;
    }
  }
  return candidate;
}

type ParseqReading = ReturnType<typeof decodeParseqLogits>;

export function verifyVerticalMark(first: ParseqReading, second: ParseqReading, position: number): ParseqReading {
  if (!(second.confidence >= 0.9)) return first;
  const chars = Array.from(second.text);
  const mark = chars[position];
  if (mark !== '、' && mark !== '。' && mark !== ',') return first;
  chars.splice(position, 1);
  if (chars.join('') !== first.text) return first;
  // Within an all-Japanese vertical line PARSeq can encode the same comma as ASCII.
  return mark === ',' ? { ...second, text: second.text.replace(',', '、') } : second;
}

/** Whether a DEIM detection class represents text that should be recognized by PARSeq. */
export function isRecognizableRole(role: OcrLineRole): boolean {
  return role !== 'figure' && role !== 'running-head';
}

export function detectionToRawBox(det: DeimDetection, text: string, recConfidence: number): OcrRawBox {
  const [x1, y1, x2, y2] = det.box;
  return {
    x: x1,
    y: y1,
    width: x2 - x1,
    height: y2 - y1,
    text,
    confidence: Math.min(det.confidence, recConfidence),
    role: det.role,
    vertical: det.vertical,
    predCharCount: det.predCharCount,
  };
}
