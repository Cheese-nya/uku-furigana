import { approximateOcrGlyphEdges, lineFramePoint } from './ocrGlyphLayout';
import type { OcrGlyphCell, OcrLineGeometry, OcrPageResult, OcrPrintedRubyBox, OcrRawBox } from './ocrTypes';
import { PRECISION_LAYOUT_VERSION } from './precisionModelSpec';

export const FINDTEXT_INPUT_SIZE = 768;
export const FINDTEXT_STRIDE = 4;
export const FINDTEXT_HEATMAP_SIZE = FINDTEXT_INPUT_SIZE / FINDTEXT_STRIDE; // 192
export const FINDTEXT_STEP_RATIO = 0.6;
export const FINDTEXT_CUT_OFF = 0.4;
export const MAX_PRECISION_TILES = 4;

export interface FindtextDetection {
  cx: number;
  cy: number;
  width: number;
  height: number;
  score: number;
  /** ch6 > 0.25: printed ruby character */
  code1: boolean;
  /** ch7 > 0.75: base character carrying printed ruby */
  code2: boolean;
  /** ch8 > 0.5: emphasis mark / bouten */
  code4: boolean;
  /** ch9 > 0.5: space before/after character */
  code8: boolean;
}

export interface PrecisionTileRegion {
  x: number;
  y: number;
  width: number;
  height: number;
  scale: number;
  boxIndices: number[];
}

export interface SelectPrecisionRegionsOptions {
  forceAllLines?: boolean;
  unplacedLineIndices?: ReadonlySet<number>;
}

const HAN_PATTERN = /[\p{Script=Han}々〆〇]/u;
const PUNCT_PATTERN = /^[\p{P}\p{S}]$/u;

function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value;
}

function sigmoid(x: number): number {
  if (!Number.isFinite(x)) return x > 0 ? 1 : 0;
  if (x <= -80) return 0;
  if (x >= 80) return 1;
  return 1 / (1 + Math.exp(-x));
}

function median(values: readonly number[]): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function iouBoxes(
  ax: number, ay: number, aw: number, ah: number,
  bx: number, by: number, bw: number, bh: number,
): number {
  const ix = Math.max(0, Math.min(ax + aw, bx + bw) - Math.max(ax, bx));
  const iy = Math.max(0, Math.min(ay + ah, by + bh) - Math.max(ay, by));
  const inter = ix * iy;
  if (inter <= 0) return 0;
  const union = aw * ah + bw * bh - inter;
  return union > 0 ? inter / union : 0;
}

/**
 * Select up to MAX_PRECISION_TILES 768x768-equivalent image regions needing precision glyph
 * alignment (unreliable/skewed lines, ruby-adjacent lines, packed columns, or unplaced words).
 * Returns [] on clean pages where standard glyph projection is already reliable.
 */
export function selectPrecisionRegions(
  page: OcrPageResult,
  imgWidth: number,
  imgHeight: number,
  options: SelectPrecisionRegionsOptions = {},
): PrecisionTileRegion[] {
  if (!page.boxes.length || imgWidth <= 0 || imgHeight <= 0 || page.pageWidth <= 0 || page.pageHeight <= 0) {
    return [];
  }
  const sx = imgWidth / page.pageWidth;
  const sy = imgHeight / page.pageHeight;

  interface BoxMetrics {
    index: number;
    x: number;
    y: number;
    width: number;
    height: number;
    minorPx: number;
    cx: number;
    cy: number;
    vertical: boolean;
    needsPrecision: boolean;
  }

  const rubies = (page.printedRubies ?? []).map(r => ({
    x: r.x * sx,
    y: r.y * sy,
    width: r.width * sx,
    height: r.height * sy,
  }));

  const metrics: BoxMetrics[] = page.boxes.map((box, index) => {
    const x = box.x * sx;
    const y = box.y * sy;
    const width = box.width * sx;
    const height = box.height * sy;
    const minorPx = Math.min(width, height);
    const trimmed = box.text.trim();
    const geom = box.lineGeometry;
    const cells = geom?.cells ?? [];
    const reliableCount = cells.reduce((acc, cell) => acc + (cell.reliable ? 1 : 0), 0);
    const reliableRatio = cells.length > 0 ? reliableCount / cells.length : 0;
    const skewed = Math.abs(geom?.angle ?? 0) >= 0.025;
    const nearRuby = rubies.some(r =>
      r.x < x + width + minorPx * 1.4 &&
      r.x + r.width > x - minorPx * 1.4 &&
      r.y < y + height + minorPx * 1.4 &&
      r.y + r.height > y - minorPx * 1.4,
    );
    const unplaced = options.unplacedLineIndices?.has(index) ?? false;
    const missingHanEdges = HAN_PATTERN.test(trimmed) && !box.glyphEdges?.length;
    const eligible = Boolean(trimmed) && width > 2 && height > 2 && !box.precisionGeometry;
    const needsPrecision = eligible && (
      Boolean(options.forceAllLines) ||
      unplaced ||
      !cells.length ||
      reliableRatio < 0.65 ||
      skewed ||
      nearRuby ||
      missingHanEdges
    );
    return {
      index,
      x,
      y,
      width,
      height,
      minorPx,
      cx: x + width / 2,
      cy: y + height / 2,
      vertical: box.vertical,
      needsPrecision,
    };
  });

  // Also trigger pairs of tightly packed adjacent lines whose cross-axis gap < 0.7 * minEm.
  for (let i = 0; i < metrics.length; i++) {
    const a = metrics[i];
    if (a.width <= 2 || a.height <= 2 || !page.boxes[i].text.trim() || page.boxes[i].precisionGeometry) continue;
    for (let j = i + 1; j < metrics.length; j++) {
      const b = metrics[j];
      if (a.vertical !== b.vertical || b.width <= 2 || b.height <= 2) continue;
      const inlineOverlap = a.vertical
        ? Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y)
        : Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
      if (inlineOverlap <= 0) continue;
      const crossGap = a.vertical
        ? Math.max(0, Math.max(b.x - (a.x + a.width), a.x - (b.x + b.width)))
        : Math.max(0, Math.max(b.y - (a.y + a.height), a.y - (b.y + b.height)));
      if (crossGap < Math.min(a.minorPx, b.minorPx) * 0.7) {
        a.needsPrecision = true;
        if (!page.boxes[j].precisionGeometry && page.boxes[j].text.trim()) {
          b.needsPrecision = true;
        }
      }
    }
  }

  const triggered = metrics.filter(m => m.needsPrecision);
  if (!triggered.length) return [];

  const medianCharPx = median(triggered.map(m => m.minorPx));
  const rawScale = clamp(24 / Math.max(8, medianCharPx), 0.55, 1.6);
  const rawSpan = FINDTEXT_INPUT_SIZE / rawScale;
  const tileSpan = clamp(rawSpan, 480, Math.max(480, Math.max(imgWidth, imgHeight)));
  const scale = FINDTEXT_INPUT_SIZE / tileSpan;

  const remaining = new Set(triggered.map(m => m.index));
  const byIndex = new Map(triggered.map(m => [m.index, m]));
  const regions: PrecisionTileRegion[] = [];

  while (remaining.size > 0 && regions.length < MAX_PRECISION_TILES) {
    const seedIndex = remaining.values().next().value as number;
    const seed = byIndex.get(seedIndex)!;
    const cluster = Array.from(remaining)
      .map(id => byIndex.get(id)!)
      .filter(m =>
        Math.abs(m.cx - seed.cx) <= tileSpan * 0.75 &&
        Math.abs(m.cy - seed.cy) <= tileSpan * 0.75,
      );

    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const m of cluster) {
      minX = Math.min(minX, m.x);
      minY = Math.min(minY, m.y);
      maxX = Math.max(maxX, m.x + m.width);
      maxY = Math.max(maxY, m.y + m.height);
    }
    const centerX = Number.isFinite(minX) ? (minX + maxX) / 2 : seed.cx;
    const centerY = Number.isFinite(minY) ? (minY + maxY) / 2 : seed.cy;
    const tileW = Math.min(imgWidth, tileSpan);
    const tileH = Math.min(imgHeight, tileSpan);
    const rx = clamp(centerX - tileW / 2, 0, Math.max(0, imgWidth - tileW));
    const ry = clamp(centerY - tileH / 2, 0, Math.max(0, imgHeight - tileH));

    const covered: number[] = [];
    for (const item of triggered) {
      const ix = Math.max(0, Math.min(rx + tileW, item.x + item.width) - Math.max(rx, item.x));
      const iy = Math.max(0, Math.min(ry + tileH, item.y + item.height) - Math.max(ry, item.y));
      const area = item.width * item.height;
      const inTile =
        (item.cx >= rx && item.cx <= rx + tileW && item.cy >= ry && item.cy <= ry + tileH) ||
        (area > 0 && (ix * iy) / area >= 0.45);
      if (inTile) {
        covered.push(item.index);
        remaining.delete(item.index);
      }
    }
    if (!covered.length) {
      covered.push(seedIndex);
      remaining.delete(seedIndex);
    }
    regions.push({
      x: rx,
      y: ry,
      width: tileW,
      height: tileH,
      scale,
      boxIndices: covered,
    });
  }

  return regions;
}

/**
 * Prepare NCHW Float32 tensor [1, 3, 768, 768] normalized to [0, 1] RGB with white (1.0) padding.
 */
export function prepareFindtextTile(
  rgba: Uint8ClampedArray | Uint8Array,
  imgWidth: number,
  imgHeight: number,
  region: PrecisionTileRegion,
): Float32Array {
  const S = FINDTEXT_INPUT_SIZE;
  const plane = S * S;
  const out = new Float32Array(3 * plane);
  out.fill(1.0);
  if (imgWidth <= 0 || imgHeight <= 0 || region.scale <= 0) return out;

  const activeW = Math.min(S, Math.ceil(region.width * region.scale));
  const activeH = Math.min(S, Math.ceil(region.height * region.scale));
  const invScale = 1 / region.scale;

  for (let dy = 0; dy < activeH; dy++) {
    const localY = (dy + 0.5) * invScale - 0.5;
    if (localY >= region.height) break;
    const sy = region.y + localY;
    if (sy < -0.5 || sy >= imgHeight) continue;
    const syClamped = clamp(sy, 0, imgHeight - 1);
    const y0 = Math.floor(syClamped);
    const y1 = Math.min(imgHeight - 1, y0 + 1);
    const fy = syClamped - y0;
    const wy0 = 1 - fy;

    for (let dx = 0; dx < activeW; dx++) {
      const localX = (dx + 0.5) * invScale - 0.5;
      if (localX >= region.width) break;
      const sx = region.x + localX;
      if (sx < -0.5 || sx >= imgWidth) continue;
      const sxClamped = clamp(sx, 0, imgWidth - 1);
      const x0 = Math.floor(sxClamped);
      const x1 = Math.min(imgWidth - 1, x0 + 1);
      const fx = sxClamped - x0;
      const wx0 = 1 - fx;

      const i00 = (y0 * imgWidth + x0) * 4;
      const i10 = (y0 * imgWidth + x1) * 4;
      const i01 = (y1 * imgWidth + x0) * 4;
      const i11 = (y1 * imgWidth + x1) * 4;

      const w00 = wy0 * wx0;
      const w10 = wy0 * fx;
      const w01 = fy * wx0;
      const w11 = fy * fx;

      const a00 = rgba[i00 + 3] / 255;
      const a10 = rgba[i10 + 3] / 255;
      const a01 = rgba[i01 + 3] / 255;
      const a11 = rgba[i11 + 3] / 255;

      const r =
        w00 * (rgba[i00] * a00 + 255 * (1 - a00)) +
        w10 * (rgba[i10] * a10 + 255 * (1 - a10)) +
        w01 * (rgba[i01] * a01 + 255 * (1 - a01)) +
        w11 * (rgba[i11] * a11 + 255 * (1 - a11));
      const g =
        w00 * (rgba[i00 + 1] * a00 + 255 * (1 - a00)) +
        w10 * (rgba[i10 + 1] * a10 + 255 * (1 - a10)) +
        w01 * (rgba[i01 + 1] * a01 + 255 * (1 - a01)) +
        w11 * (rgba[i11 + 1] * a11 + 255 * (1 - a11));
      const b =
        w00 * (rgba[i00 + 2] * a00 + 255 * (1 - a00)) +
        w10 * (rgba[i10 + 2] * a10 + 255 * (1 - a10)) +
        w01 * (rgba[i01 + 2] * a01 + 255 * (1 - a01)) +
        w11 * (rgba[i11 + 2] * a11 + 255 * (1 - a11));

      const dst = dy * S + dx;
      out[dst] = r / 255;
      out[plane + dst] = g / 255;
      out[2 * plane + dst] = b / 255;
    }
  }
  return out;
}

/**
 * Decode findtextCenterNet [1, 10, 192, 192] heatmap logits back into image-space detections.
 */
export function decodeFindtextHeatmap(
  heatmap: Float32Array,
  region: PrecisionTileRegion,
  cutOff = FINDTEXT_CUT_OFF,
): FindtextDetection[] {
  const S = FINDTEXT_HEATMAP_SIZE;
  const P = S * S;
  if (heatmap.length < 10 * P || region.scale <= 0) return [];

  const ch1 = heatmap.subarray(1 * P, 2 * P);
  const ch2 = heatmap.subarray(2 * P, 3 * P);
  const ch3 = heatmap.subarray(3 * P, 4 * P);
  const ch5 = heatmap.subarray(5 * P, 6 * P);
  const ch6 = heatmap.subarray(6 * P, 7 * P);
  const ch7 = heatmap.subarray(7 * P, 8 * P);
  const ch8 = heatmap.subarray(8 * P, 9 * P);
  const ch9 = heatmap.subarray(9 * P, 10 * P);

  const maxTileX = region.width * region.scale + FINDTEXT_STRIDE;
  const maxTileY = region.height * region.scale + FINDTEXT_STRIDE;
  const detections: FindtextDetection[] = [];

  for (let gy = 0; gy < S; gy++) {
    const cyTile = (gy + 0.5) * FINDTEXT_STRIDE;
    if (cyTile > maxTileY) break;
    for (let gx = 0; gx < S; gx++) {
      const cxTile = (gx + 0.5) * FINDTEXT_STRIDE;
      if (cxTile > maxTileX) break;

      const idx = gy * S + gx;
      const peakLogit = ch1[idx];
      if (!Number.isFinite(peakLogit)) continue;
      const score = sigmoid(peakLogit);
      if (score < cutOff) continue;
      if (sigmoid(ch5[idx]) > 0.5) continue;

      let isPeak = true;
      let max6 = -Infinity;
      let max7 = -Infinity;
      let max8 = -Infinity;
      for (let ny = Math.max(0, gy - 1); ny <= Math.min(S - 1, gy + 1); ny++) {
        for (let nx = Math.max(0, gx - 1); nx <= Math.min(S - 1, gx + 1); nx++) {
          const nIdx = ny * S + nx;
          if (nIdx !== idx) {
            const neighbor = ch1[nIdx];
            if (nIdx < idx ? neighbor >= peakLogit : neighbor > peakLogit) {
              isPeak = false;
              break;
            }
          }
          if (ch6[nIdx] > max6) max6 = ch6[nIdx];
          if (ch7[nIdx] > max7) max7 = ch7[nIdx];
          if (ch8[nIdx] > max8) max8 = ch8[nIdx];
        }
        if (!isPeak) break;
      }
      if (!isPeak) continue;

      const wTile = Math.exp(ch2[idx] - 3) * 1024;
      const hTile = Math.exp(ch3[idx] - 3) * 1024;
      if (!Number.isFinite(wTile) || !Number.isFinite(hTile) || wTile <= 1 || hTile <= 1) continue;
      if (wTile > FINDTEXT_INPUT_SIZE || hTile > FINDTEXT_INPUT_SIZE) continue;

      detections.push({
        cx: region.x + cxTile / region.scale,
        cy: region.y + cyTile / region.scale,
        width: wTile / region.scale,
        height: hTile / region.scale,
        score,
        code1: sigmoid(max6) > 0.25,
        code2: sigmoid(max7) > 0.75,
        code4: sigmoid(max8) > 0.5,
        code8: sigmoid(ch9[idx]) > 0.5,
      });
    }
  }
  return detections;
}

export function deduplicateFindtextDetections(
  detections: readonly FindtextDetection[],
  iouThreshold = 0.45,
): FindtextDetection[] {
  const sorted = [...detections].sort((a, b) => b.score - a.score);
  const kept: FindtextDetection[] = [];
  for (const cand of sorted) {
    const ax = cand.cx - cand.width / 2;
    const ay = cand.cy - cand.height / 2;
    const dup = kept.some(prev => {
      const bx = prev.cx - prev.width / 2;
      const by = prev.cy - prev.height / 2;
      return iouBoxes(ax, ay, cand.width, cand.height, bx, by, prev.width, prev.height) >= iouThreshold;
    });
    if (!dup) kept.push(cand);
  }
  return kept;
}

interface ProjectedDetection {
  det: FindtextDetection;
  alongFrac: number;
  startFrac: number;
  endFrac: number;
  nearFrac: number;
  farFrac: number;
  crossCenterFrac: number;
}

function normalizeGeometryCells(cells: OcrGlyphCell[]): OcrGlyphCell[] {
  const out = cells.map(c => ({ ...c }));
  for (let i = 0; i < out.length; i++) {
    const cell = out[i];
    cell.near = clamp(cell.near, 0, 1 - 1e-4);
    cell.far = clamp(cell.far, cell.near + 1e-4, 1);
    cell.start = clamp(cell.start, 0, 1 - 1e-4);
    cell.end = clamp(cell.end, cell.start + 1e-4, 1);
    if (i > 0 && cell.start < out[i - 1].end) {
      const mid = clamp((out[i - 1].end + cell.start) / 2, out[i - 1].start + 1e-4, 1 - (out.length - i) * 1e-4);
      out[i - 1].end = mid;
      cell.start = mid;
      if (cell.end <= cell.start) cell.end = Math.min(1, cell.start + 1e-4);
    }
  }
  // Reverse pass ensures monotonic room before final cell <= 1.
  for (let i = out.length - 1; i >= 0; i--) {
    const cell = out[i];
    const maxEnd = i === out.length - 1 ? 1 : out[i + 1].start;
    if (cell.end > maxEnd) cell.end = maxEnd;
    if (cell.start >= cell.end) cell.start = Math.max(0, cell.end - 1e-4);
    if (cell.centre !== undefined) {
      cell.centre = clamp(cell.centre, cell.start, cell.end);
    }
  }
  return out;
}

function dpAlignLine(
  box: OcrRawBox,
  detections: readonly FindtextDetection[],
  pageScaleX: number,
  pageScaleY: number,
): OcrLineGeometry | undefined {
  const text = box.text.trim();
  const glyphs = Array.from(text);
  if (!glyphs.length) return undefined;

  const baseAngle = clamp(box.lineGeometry?.angle ?? 0, -0.22, 0.22);
  const inlineSpan = Math.max(1e-6, box.vertical ? box.height : box.width);
  const crossSpan = Math.max(1e-6, box.vertical ? box.width : box.height);
  const inlineOrigin = box.vertical ? box.y : box.x;
  const crossOrigin = box.vertical ? box.x : box.y;
  const nominalCharInline = inlineSpan / glyphs.length;

  const projected: ProjectedDetection[] = [];
  for (const det of detections) {
    // Pure printed-ruby detections should not steal base-character slots.
    if (det.code1 && !det.code2) continue;
    const px = det.cx * pageScaleX;
    const py = det.cy * pageScaleY;
    const pw = det.width * pageScaleX;
    const ph = det.height * pageScaleY;
    const inlineDet = box.vertical ? ph : pw;
    const crossDet = box.vertical ? pw : ph;
    if (crossDet < crossSpan * 0.22 || crossDet > crossSpan * 2.4) continue;
    if (inlineDet > nominalCharInline * 3.0) continue;

    const [along, across] = lineFramePoint(box, baseAngle, box.vertical ? py : px, box.vertical ? px : py, true);
    const alongFrac = (along - inlineOrigin) / inlineSpan;
    const crossCenterFrac = (across - crossOrigin) / crossSpan;
    if (alongFrac < -0.1 || alongFrac > 1.1 || crossCenterFrac < -0.35 || crossCenterFrac > 1.35) continue;

    const halfInline = (inlineDet / 2) / inlineSpan;
    const halfCross = (crossDet / 2) / crossSpan;
    projected.push({
      det,
      alongFrac,
      startFrac: clamp(alongFrac - halfInline, 0, 1),
      endFrac: clamp(alongFrac + halfInline, 0, 1),
      nearFrac: clamp(crossCenterFrac - halfCross, 0, 1),
      farFrac: clamp(crossCenterFrac + halfCross, 0, 1),
      crossCenterFrac,
    });
  }

  if (!projected.length) return undefined;
  projected.sort((a, b) => a.alongFrac - b.alongFrac);

  const N = glyphs.length;
  const M = projected.length;
  const expected = approximateOcrGlyphEdges(text, box.vertical);
  const nomCenters = Array.from({ length: N }, (_, g) => (expected[g] + expected[g + 1]) / 2);

  // DP table flattened: state (g, lastDetPlusOne) where 0 = no detection matched yet, 1..M = det index+1.
  const W = M + 1;
  const dp = new Float64Array((N + 1) * W);
  const backDet = new Int32Array((N + 1) * W);
  dp.fill(Infinity);
  backDet.fill(-1);
  dp[0] = 0;

  for (let g = 0; g < N; g++) {
    const ch = glyphs[g];
    const isSpace = /\s/u.test(ch);
    const skipCost = isSpace ? 0.1 : PUNCT_PATTERN.test(ch) ? 0.32 : 1.05;
    const nomC = nomCenters[g];
    const prevNomC = g > 0 ? nomCenters[g - 1] : nomC;

    for (let k = 0; k <= M; k++) {
      const curCost = dp[g * W + k];
      if (!Number.isFinite(curCost)) continue;

      // Option 1: skip glyph g (remains on last matched detection k).
      const nextSkipRow = (g + 1) * W + k;
      if (curCost + skipCost < dp[nextSkipRow]) {
        dp[nextSkipRow] = curCost + skipCost;
        backDet[nextSkipRow] = k;
      }

      if (isSpace) continue;

      // Option 2: match glyph g with detection d in [k .. min(M-1, ...)].
      const prevAlong = k > 0 ? projected[k - 1].alongFrac : null;
      for (let d = k; d < M; d++) {
        const cand = projected[d];
        if (prevAlong !== null && cand.alongFrac <= prevAlong + 1e-4) continue;
        const posDiff = Math.abs(cand.alongFrac - nomC);
        if (posDiff > 0.35 && N >= 4) continue;
        const advCost = prevAlong !== null
          ? Math.abs((cand.alongFrac - prevAlong) - (nomC - prevNomC)) * 2.2
          : 0;
        const matchCost = posDiff * 4.0 + advCost + (1 - cand.det.score) * 0.55;
        const target = (g + 1) * W + (d + 1);
        if (curCost + matchCost < dp[target]) {
          dp[target] = curCost + matchCost;
          backDet[target] = k;
        }
      }
    }
  }

  let bestK = 0;
  let bestCost = Infinity;
  for (let k = 0; k <= M; k++) {
    const c = dp[N * W + k];
    if (c < bestCost) {
      bestCost = c;
      bestK = k;
    }
  }
  if (!Number.isFinite(bestCost) || bestK === 0) return undefined;

  const matched = new Int32Array(N).fill(-1);
  let curK = bestK;
  for (let g = N; g >= 1; g--) {
    const prevK = backDet[g * W + curK];
    if (prevK < curK) {
      matched[g - 1] = curK - 1;
    }
    curK = prevK;
  }

  const nonSpaceCount = glyphs.filter(ch => !/\s/u.test(ch)).length || 1;
  const matchedIndices: number[] = [];
  for (let g = 0; g < N; g++) {
    if (matched[g] >= 0) matchedIndices.push(g);
  }
  if (matchedIndices.length / nonSpaceCount < 0.35) return undefined;

  const fallbackNear = box.inkAcross?.[0] ?? 0.08;
  const fallbackFar = box.inkAcross?.[1] ?? 0.92;
  const cells: OcrGlyphCell[] = new Array(N);

  for (let g = 0; g < N; g++) {
    const detIdx = matched[g];
    if (detIdx >= 0) {
      const m = projected[detIdx];
      cells[g] = {
        start: m.startFrac,
        end: Math.max(m.startFrac + 1e-4, m.endFrac),
        near: m.nearFrac,
        far: Math.max(m.nearFrac + 1e-4, m.farFrac),
        centre: m.alongFrac,
        reliable: true,
        ...(m.det.code2 ? { hasPrintedRubyBase: true } : {}),
      };
    }
  }

  // Smoothly interpolate any unmatched gaps between reliable detections.
  for (let g = 0; g < N; g++) {
    if (cells[g]) continue;
    let left = g - 1;
    while (left >= 0 && matched[left] < 0) left--;
    let right = g + 1;
    while (right < N && matched[right] < 0) right++;

    const anchorLeft = left >= 0 ? cells[left].end : 0;
    const anchorRight = right < N ? cells[right].start : 1;
    const sliceStart = left + 1;
    const sliceEnd = right;
    const nominalSliceStart = expected[sliceStart];
    const nominalSliceSpan = Math.max(1e-6, expected[sliceEnd] - nominalSliceStart);
    const localStart = (expected[g] - nominalSliceStart) / nominalSliceSpan;
    const localEnd = (expected[g + 1] - nominalSliceStart) / nominalSliceSpan;
    const gapSpan = Math.max(1e-4 * (sliceEnd - sliceStart), anchorRight - anchorLeft);
    const start = anchorLeft + gapSpan * localStart;
    const end = anchorLeft + gapSpan * localEnd;
    cells[g] = {
      start,
      end: Math.max(start + 1e-4, end),
      near: fallbackNear,
      far: fallbackFar,
      centre: (start + Math.max(start + 1e-4, end)) / 2,
      reliable: false,
    };
  }

  // Estimate gentle skew refinement from reliable centres.
  let angle = baseAngle;
  if (matchedIndices.length >= 4) {
    const slopes: number[] = [];
    for (let a = 0; a < matchedIndices.length; a++) {
      for (let b = a + 1; b < matchedIndices.length; b++) {
        const ga = matchedIndices[a];
        const gb = matchedIndices[b];
        const pa = projected[matched[ga]];
        const pb = projected[matched[gb]];
        const da = (pb.alongFrac - pa.alongFrac) * inlineSpan;
        if (da < inlineSpan * 0.25) continue;
        const dc = (pb.crossCenterFrac - pa.crossCenterFrac) * crossSpan;
        slopes.push(Math.atan2(box.vertical ? -dc : dc, da));
      }
    }
    if (slopes.length) {
      angle = clamp(baseAngle + median(slopes), -0.22, 0.22);
    }
  }

  return {
    angle,
    cells: normalizeGeometryCells(cells),
  };
}

function mergeDetectorRubies(
  existing: readonly OcrPrintedRubyBox[] | undefined,
  detected: readonly OcrPrintedRubyBox[],
): OcrPrintedRubyBox[] | undefined {
  const merged = existing ? [...existing] : [];
  for (const cand of detected) {
    const dup = merged.some(item =>
      iouBoxes(item.x, item.y, item.width, item.height, cand.x, cand.y, cand.width, cand.height) >= 0.4,
    );
    if (!dup) merged.push(cand);
  }
  return merged.length ? merged : undefined;
}

/**
 * Align findtextCenterNet detections to OCR lines and merge detected ruby/emphasis boxes.
 * Existing `lineGeometry` is never overwritten so standard placement remains intact when toggled off.
 */
export function alignFindtextDetectionsToPage(
  page: OcrPageResult,
  detections: readonly FindtextDetection[],
  imgWidth: number,
  imgHeight: number,
  options: { coveredBoxIndices?: ReadonlySet<number> } = {},
): OcrPageResult {
  if (!page.boxes.length || imgWidth <= 0 || imgHeight <= 0 || page.pageWidth <= 0 || page.pageHeight <= 0) {
    return { ...page, precisionLayoutVersion: PRECISION_LAYOUT_VERSION };
  }
  const pageScaleX = page.pageWidth / imgWidth;
  const pageScaleY = page.pageHeight / imgHeight;

  const detectorRubies: OcrPrintedRubyBox[] = detections
    .filter(det => (det.code1 && !det.code2) || det.code4)
    .map(det => ({
      x: (det.cx - det.width / 2) * pageScaleX,
      y: (det.cy - det.height / 2) * pageScaleY,
      width: det.width * pageScaleX,
      height: det.height * pageScaleY,
      confidence: det.score,
      vertical: det.height >= det.width,
      kind: det.code4 && !det.code1 ? 'emphasis' : 'ruby',
      source: 'detector',
    }));

  const printedRubies = mergeDetectorRubies(page.printedRubies, detectorRubies);
  const boxes = page.boxes.map((box, index) => {
    if (options.coveredBoxIndices && !options.coveredBoxIndices.has(index)) {
      return box;
    }
    const precisionGeometry = dpAlignLine(box, detections, pageScaleX, pageScaleY);
    return precisionGeometry ? { ...box, precisionGeometry } : box;
  });

  return {
    ...page,
    precisionLayoutVersion: PRECISION_LAYOUT_VERSION,
    ...(printedRubies ? { printedRubies } : {}),
    boxes,
  };
}
