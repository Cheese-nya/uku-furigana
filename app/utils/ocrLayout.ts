import { imageLine, type ImportWarning, type ImportedChapter } from './bookAssets';
import {
  HEADING_PATTERN_RE,
  PAGE_NUMBER_RE,
  PARA_END_RE,
  PARA_START_RE,
  asciiJoin,
  computeMedian,
  foldRadicals,
  glyphLength,
  runningHeadKey,
} from './japaneseLayoutText';
import type { OcrPageResult, OcrPrintedRubyBox, OcrRawBox } from './ocrTypes';
import { sanitizeText } from './textSanitize';

const KANA_CHAR_RE = /[\u3040-\u309F\u30A0-\u30FFー・]/;
const P_FOLIO_RE = /^[pP]\.?\s*\d{1,4}$/;
const KANJI_FOLIO_RE = /^[一二三四五六七八九十〇百千]{1,4}$/;

// CJK ideographs, kana, CJK punctuation (excluding U+3000 ideographic space), and common Japanese marks.
const CJK_INTER_SPACE_RE =
  /(?<=[\u3001-\u303F\u3040-\u309F\u30A0-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\uFF01-\uFF0F\uFF1A-\uFF20\uFF3B-\uFF40\uFF5B-\uFF9F…―—〜～])[ \t]+(?=[\u3001-\u303F\u3040-\u309F\u30A0-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\uFF01-\uFF0F\uFF1A-\uFF20\uFF3B-\uFF40\uFF5B-\uFF9F…―—〜～])/g;
const SPACE_AFTER_JP_PUNCT_RE = /(?<=[、。！？「」『』（）【】…―])[ \t]+/g;
const SPACE_BEFORE_JP_PUNCT_RE = /[ \t]+(?=[、。！？「」『』（）【】…―])/g;
const KATAKANA_CHOONPU_BAR_RE = /([ァ-ヶ])[|｜丨](?=[ァ-ヶ])/g;

export interface OcrEmbeddedImage {
  id: string;
  pageIndex: number;
  /** Top-left pixel coordinates in OCR page space for inline figures. */
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  /** True when representing a full-page illustration. */
  fullPage?: boolean;
}

export interface ReconstructedOcrDocument {
  text: string;
  chapters: ImportedChapter[];
  pageStarts: number[];
  defaultWritingMode: 'horizontal' | 'vertical';
  warnings: ImportWarning[];
  meanConfidence: number;
}

function boxThickness(box: OcrRawBox, vertical: boolean): number {
  return vertical ? box.width : box.height;
}

function boxSpan(box: OcrRawBox, vertical: boolean): number {
  return vertical ? box.height : box.width;
}

function boxIoU(a: OcrRawBox, b: OcrRawBox): number {
  const x1 = Math.max(a.x, b.x);
  const y1 = Math.max(a.y, b.y);
  const x2 = Math.min(a.x + a.width, b.x + b.width);
  const y2 = Math.min(a.y + a.height, b.y + b.height);
  const interW = x2 - x1;
  const interH = y2 - y1;
  if (interW <= 0 || interH <= 0) return 0;
  const inter = interW * interH;
  const union = a.width * a.height + b.width * b.height - inter;
  return union > 0 ? inter / union : 0;
}

function kanaRatio(text: string): number {
  const chars = Array.from(text.replace(/\s+/g, ''));
  if (chars.length === 0) return 0;
  let kana = 0;
  for (const ch of chars) {
    if (KANA_CHAR_RE.test(ch)) kana += 1;
  }
  return kana / chars.length;
}

function computePercentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 1) return sorted[0];
  const idx = Math.max(0, Math.min(sorted.length - 1, Math.round((sorted.length - 1) * p)));
  return sorted[idx];
}

/**
 * Normalize OCR text:
 * - Sanitize control/surrogate characters and fold Kangxi radicals & vertical punctuation.
 * - Strip stray ASCII spaces between CJK characters and around Japanese punctuation/brackets
 *   while preserving spaces between ASCII words/numbers and full-width spaces.
 * - Conservatively repair vertical bars misrecognized as katakana choonpu (`ー`).
 */
export function normalizeOcrText(text: string): string {
  let out = foldRadicals(sanitizeText(text)).trim();
  if (out.length === 0) return out;
  out = out
    .replace(CJK_INTER_SPACE_RE, '')
    .replace(SPACE_AFTER_JP_PUNCT_RE, '')
    .replace(SPACE_BEFORE_JP_PUNCT_RE, '')
    .replace(KATAKANA_CHOONPU_BAR_RE, '$1ー');
  return out;
}

/**
 * Character-weighted body thickness (~70th percentile) using non-ruby/non-figure/non-running-head
 * boxes so dense ruby boxes cannot outvote full-size body lines.
 */
export function weightedBodyThickness(boxes: readonly OcrRawBox[], vertical: boolean): number {
  const eligible = boxes.filter(
    b =>
      b.role !== 'ruby' &&
      b.role !== 'figure' &&
      b.role !== 'running-head' &&
      b.role !== 'ad' &&
      boxThickness(b, vertical) > 0,
  );
  if (eligible.length === 0) return 0;

  const longEnough = eligible.filter(b => glyphLength(b.text) >= 3);
  const pool = longEnough.length > 0 ? longEnough : eligible;

  const weighted = pool
    .map(b => ({
      thick: boxThickness(b, vertical),
      weight: Math.max(1, glyphLength(b.text)),
    }))
    .sort((a, b) => a.thick - b.thick);

  let totalWeight = 0;
  for (const item of weighted) totalWeight += item.weight;
  if (totalWeight <= 0) return 0;

  const target = totalWeight * 0.7;
  let acc = 0;
  for (const item of weighted) {
    acc += item.weight;
    if (acc >= target) return item.thick;
  }
  return weighted[weighted.length - 1].thick;
}

/** Vote whether a page reads vertically (tategaki) or horizontally by character weight. */
export function detectPageWritingMode(boxes: readonly OcrRawBox[]): boolean {
  let verticalWeight = 0;
  let horizontalWeight = 0;
  for (const box of boxes) {
    if (box.role === 'figure' || box.role === 'ad' || box.role === 'ruby' || box.role === 'running-head') {
      continue;
    }
    const weight = Math.max(1, glyphLength(box.text));
    if (box.height > box.width * 1.35 || (box.vertical && !(box.width > box.height * 1.35))) {
      verticalWeight += weight;
    } else if (box.width > box.height * 1.35 || !box.vertical) {
      horizontalWeight += weight;
    }
  }
  return verticalWeight > horizontalWeight;
}

function isGeometricRubyCandidate(
  box: OcrRawBox,
  mainBoxes: readonly OcrRawBox[],
  bodyThick: number,
  vertical: boolean,
): boolean {
  const thick = boxThickness(box, vertical);
  if (thick >= bodyThick * 0.62) return false;
  const len = glyphLength(box.text);
  if (len === 0) return false;

  const kr = kanaRatio(box.text);
  const clearlySmall = thick <= bodyThick * 0.55;
  if (clearlySmall) {
    if (len > 24 || kr < 0.7) return false;
  } else if (len > 14 || kr < 0.8) {
    return false;
  }

  const boxCX = box.x + box.width / 2;
  const boxCY = box.y + box.height / 2;

  for (const main of mainBoxes) {
    if (main === box) continue;
    if (vertical) {
      const mainCX = main.x + main.width / 2;
      if (boxCX <= mainCX) continue;
      const gap = box.x - (main.x + main.width);
      if (gap < -bodyThick * 0.4 || gap > bodyThick * 1.2) continue;
      const overlap = Math.min(box.y + box.height, main.y + main.height) - Math.max(box.y, main.y);
      if (overlap >= Math.min(box.height, main.height) * 0.5) return true;
    } else {
      const mainCY = main.y + main.height / 2;
      if (boxCY >= mainCY) continue;
      const gap = main.y - (box.y + box.height);
      if (gap < -bodyThick * 0.4 || gap > bodyThick * 1.2) continue;
      const overlap = Math.min(box.x + box.width, main.x + main.width) - Math.max(box.x, main.x);
      if (overlap >= Math.min(box.width, main.width) * 0.5) return true;
    }
  }
  return false;
}

/**
 * Dual-layer furigana filter:
 * 1. Semantic role filtering (`ruby`, `ad`, `figure`, `running-head`) plus IoU overlap suppression
 *    against semantic `ruby` boxes.
 * 2. Geometric fallback filtering using character-weighted body thickness:
 *    small kana-heavy boxes sitting on the ruby side (right of vertical line / above horizontal line)
 *    of a full-size body line.
 */
export function filterRubyBoxes(
  boxes: readonly OcrRawBox[],
  vertical: boolean,
  filterRuby = true,
): OcrRawBox[] {
  const semanticRubyBoxes = filterRuby
    ? boxes.filter(box => box.role === 'ruby' && box.width > 0 && box.height > 0)
    : [];

  const active = boxes.filter(box => {
    if (box.role === 'figure' || box.role === 'running-head') return false;
    if (filterRuby && (box.role === 'ruby' || box.role === 'ad')) return false;
    if (box.text.trim().length === 0) return false;
    if (
      filterRuby &&
      (box.role === 'unknown' || box.role === 'main') &&
      semanticRubyBoxes.some(rb => boxIoU(box, rb) >= 0.5)
    ) {
      return false;
    }
    return true;
  });
  if (!filterRuby || active.length <= 1) return active;

  const bodyThick = weightedBodyThickness(active, vertical);
  if (bodyThick <= 0) return active;

  const mainBoxes = active.filter(b => boxThickness(b, vertical) >= bodyThick * 0.72);
  if (mainBoxes.length === 0) return active;

  return active.filter(box => !isGeometricRubyCandidate(box, mainBoxes, bodyThick, vertical));
}

/**
 * Extract printed-ruby boxes from line/box results (Apple Vision or legacy OCR caches that did not
 * store DEIM `block_rubi`), using the same semantic + geometric criteria as `filterRubyBoxes`.
 */
export function extractGeometricRubyBoxes(
  boxes: readonly OcrRawBox[],
  vertical = detectPageWritingMode(boxes),
): OcrPrintedRubyBox[] {
  const valid = boxes.filter(
    box => box && box.width > 0 && box.height > 0 && typeof box.text === 'string' && box.text.trim().length > 0,
  );
  if (valid.length === 0) return [];

  const rubies: OcrPrintedRubyBox[] = [];
  const seen = new Set<OcrRawBox>();
  for (const box of valid) {
    if (box.role === 'ruby') {
      seen.add(box);
      rubies.push({
        x: box.x,
        y: box.y,
        width: box.width,
        height: box.height,
        confidence: box.confidence,
        vertical: box.vertical,
        kind: 'ruby',
        source: 'heuristic',
        text: box.text.trim(),
      });
    }
  }

  const bodyCandidates = valid.filter(
    box => box.role !== 'figure' && box.role !== 'running-head' && box.role !== 'ruby' && box.role !== 'ad',
  );
  if (bodyCandidates.length <= 1) return rubies;

  const bodyThick = weightedBodyThickness(bodyCandidates, vertical);
  if (bodyThick <= 0) return rubies;
  const mainBoxes = bodyCandidates.filter(b => boxThickness(b, vertical) >= bodyThick * 0.72);
  if (mainBoxes.length === 0) return rubies;

  for (const box of bodyCandidates) {
    if (seen.has(box)) continue;
    if (isGeometricRubyCandidate(box, mainBoxes, bodyThick, vertical)) {
      rubies.push({
        x: box.x,
        y: box.y,
        width: box.width,
        height: box.height,
        confidence: box.confidence,
        vertical: box.vertical,
        kind: 'ruby',
        source: 'heuristic',
        text: box.text.trim(),
      });
    }
  }
  return rubies;
}

/** DEIM may return overlapping line detections or a whole region alongside its individual lines. */
export function deduplicateOcrLines(boxes: readonly OcrRawBox[]): OcrRawBox[] {
  const score = (box: OcrRawBox) => box.confidence * Math.sqrt(box.vertical ? box.height : box.width);
  const textLines = boxes.filter(box => {
    const covered: Record<'horizontal' | 'vertical', Array<{ center: number; thickness: number }>> = {
      horizontal: [],
      vertical: [],
    };
    for (const line of boxes) {
      if (line === box) continue;
      // A wide region of vertical columns can itself be labeled horizontal.
      const vertical = line.vertical;
      const sameDirection = vertical === box.vertical;
      const start = vertical ? box.x : box.y;
      const thickness = boxThickness(box, vertical);
      const lineThickness = boxThickness(line, vertical);
      const span = boxSpan(line, vertical);
      if (!sameDirection && span < lineThickness * 2) continue;
      const lineStart = vertical ? line.x : line.y;
      const center = lineStart + lineThickness / 2;
      const crossOverlap = Math.min(start + thickness, lineStart + lineThickness) - Math.max(start, lineStart);
      if (thickness < lineThickness * 2.5 || crossOverlap < lineThickness * 0.85) continue;
      const inlineStart = vertical ? box.y : box.x;
      const inlineEnd = inlineStart + boxSpan(box, vertical);
      const lineInlineStart = vertical ? line.y : line.x;
      const overlap = Math.min(inlineEnd, lineInlineStart + span) - Math.max(inlineStart, lineInlineStart);
      const coveredLines = covered[vertical ? 'vertical' : 'horizontal'];
      if (overlap < span * 0.7 || coveredLines.some(other =>
        Math.abs(other.center - center) < Math.max(other.thickness, lineThickness) * 0.75)) continue;
      coveredLines.push({ center, thickness: lineThickness });
      if (coveredLines.length >= (sameDirection ? 2 : 3)) return false;
    }
    return true;
  });
  const distinct: OcrRawBox[] = [];
  for (const box of textLines.sort((a, b) => score(b) - score(a))) {
    const duplicate = distinct.some(line => {
      if (line.vertical !== box.vertical) return false;
      const overlapX = Math.min(line.x + line.width, box.x + box.width) - Math.max(line.x, box.x);
      const overlapY = Math.min(line.y + line.height, box.y + box.height) - Math.max(line.y, box.y);
      if (box.vertical) {
        return overlapX >= 0.55 * Math.max(line.width, box.width) && overlapY >= 0.72 * Math.min(line.height, box.height);
      }
      return overlapX >= 0.72 * Math.min(line.width, box.width) && overlapY >= 0.55 * Math.max(line.height, box.height);
    });
    if (!duplicate) distinct.push(box);
  }
  return distinct;
}

interface CleanGap {
  cut: number;
  gap: number;
}

function findCleanGaps(
  intervals: Array<{ start: number; end: number }>,
  minGap: number,
  range?: { min: number; max: number },
): CleanGap[] {
  if (intervals.length <= 1) return [];
  const sorted = [...intervals].sort((a, b) => a.start - b.start || a.end - b.end);
  let maxEnd = sorted[0].end;
  const gaps: CleanGap[] = [];

  for (let i = 1; i < sorted.length; i += 1) {
    const cur = sorted[i];
    if (cur.start > maxEnd) {
      const gap = cur.start - maxEnd;
      const cut = (maxEnd + cur.start) / 2;
      const inRange = !range || (cut >= range.min && cut <= range.max);
      if (inRange && gap >= minGap) {
        gaps.push({ cut, gap });
      }
    }
    if (cur.end > maxEnd) maxEnd = cur.end;
  }
  gaps.sort((a, b) => b.gap - a.gap);
  return gaps;
}

function findLargestCleanGap(
  intervals: Array<{ start: number; end: number }>,
  minGap: number,
  range?: { min: number; max: number },
): CleanGap | null {
  const gaps = findCleanGaps(intervals, minGap, range);
  return gaps.length > 0 ? gaps[0] : null;
}

function countDistinctVerticalColumns(boxes: readonly OcrRawBox[], medianThick: number): number {
  if (boxes.length === 0) return 0;
  const cxs = boxes.map(b => b.x + b.width / 2).sort((a, b) => a - b);
  let count = 1;
  let lastCx = cxs[0];
  for (let i = 1; i < cxs.length; i += 1) {
    if (cxs[i] - lastCx > medianThick) {
      count += 1;
      lastCx = cxs[i];
    }
  }
  return count;
}

function findVerticalTwoTierCut(
  boxes: readonly OcrRawBox[],
  medianThick: number,
): { cut: number; top: OcrRawBox[]; bottom: OcrRawBox[] } | null {
  const yIntervals = boxes.map(b => ({ start: b.y, end: b.y + b.height }));
  const gaps = findCleanGaps(yIntervals, medianThick * 1.2);
  for (const { cut } of gaps) {
    const top = boxes.filter(b => b.y + b.height / 2 < cut);
    const bottom = boxes.filter(b => b.y + b.height / 2 >= cut);
    if (
      top.length > 0 &&
      bottom.length > 0 &&
      countDistinctVerticalColumns(top, medianThick) >= 2 &&
      countDistinctVerticalColumns(bottom, medianThick) >= 2
    ) {
      return { cut, top, bottom };
    }
  }
  return null;
}

type MacroZoneNode =
  | { kind: 'leaf'; zoneIndex: number }
  | {
      kind: 'split';
      axis: 'x' | 'y';
      cut: number;
      reverse: boolean;
      first: MacroZoneNode;
      second: MacroZoneNode;
    };

function classifyPointZone(node: MacroZoneNode, cx: number, cy: number): number {
  let cur = node;
  while (cur.kind === 'split') {
    const coord = cur.axis === 'x' ? cx : cy;
    const goFirst = cur.reverse ? coord >= cur.cut : coord < cur.cut;
    cur = goFirst ? cur.first : cur.second;
  }
  return cur.zoneIndex;
}

function splitMacroZonesWithTree(
  boxes: readonly OcrRawBox[],
  vertical: boolean,
  medianThick: number,
  pageDims?: { width: number; height: number },
): { zones: OcrRawBox[][]; tree: MacroZoneNode; hasSpreadSplit: boolean } {
  const zones: OcrRawBox[][] = [];
  const makeLeaf = (subset: OcrRawBox[]): MacroZoneNode => {
    const zoneIndex = zones.length;
    zones.push(subset);
    return { kind: 'leaf', zoneIndex };
  };

  if (boxes.length === 0) {
    return { zones: [], tree: { kind: 'leaf', zoneIndex: 0 }, hasSpreadSplit: false };
  }

  const buildVerticalTiers = (subset: OcrRawBox[], depth: number): MacroZoneNode => {
    if (subset.length <= 1 || depth >= 6) return makeLeaf(subset);
    const tierSplit = findVerticalTwoTierCut(subset, medianThick);
    if (!tierSplit) return makeLeaf(subset);
    const first = buildVerticalTiers(tierSplit.top, depth + 1);
    const second = buildVerticalTiers(tierSplit.bottom, depth + 1);
    return { kind: 'split', axis: 'y', cut: tierSplit.cut, reverse: false, first, second };
  };

  const all = [...boxes];

  // Spread split (見開き): landscape page with a clean central vertical gutter.
  if (
    pageDims &&
    pageDims.width > 0 &&
    pageDims.height > 0 &&
    pageDims.width > pageDims.height * 1.15
  ) {
    const xIntervals = all.map(b => ({ start: b.x, end: b.x + b.width }));
    const gutter = findLargestCleanGap(xIntervals, medianThick * 1.5, {
      min: pageDims.width * 0.32,
      max: pageDims.width * 0.68,
    });
    if (gutter !== null) {
      const right = all.filter(b => b.x + b.width / 2 >= gutter.cut);
      const left = all.filter(b => b.x + b.width / 2 < gutter.cut);
      if (right.length > 0 && left.length > 0) {
        const firstHalf = vertical ? right : left;
        const secondHalf = vertical ? left : right;
        const first = vertical ? buildVerticalTiers(firstHalf, 0) : makeLeaf(firstHalf);
        const second = vertical ? buildVerticalTiers(secondHalf, 0) : makeLeaf(secondHalf);
        return {
          zones,
          tree: { kind: 'split', axis: 'x', cut: gutter.cut, reverse: vertical, first, second },
          hasSpreadSplit: true,
        };
      }
    }
  }

  const tree = vertical ? buildVerticalTiers(all, 0) : makeLeaf(all);
  return { zones, tree, hasSpreadSplit: false };
}

function splitMacroZones(
  boxes: readonly OcrRawBox[],
  vertical: boolean,
  medianThick: number,
  pageDims?: { width: number; height: number },
): OcrRawBox[][] {
  return splitMacroZonesWithTree(boxes, vertical, medianThick, pageDims).zones;
}

function sortBlockBoxes(boxes: OcrRawBox[], vertical: boolean, medianThick: number): OcrRawBox[] {
  const tol = Math.max(4, medianThick * 0.45);
  if (vertical) {
    // Vertical columns: right-to-left across columns, top-to-bottom within each column.
    const sortedX = [...boxes].sort((a, b) => (b.x + b.width / 2) - (a.x + a.width / 2));
    const columns: Array<{ cx: number; items: OcrRawBox[] }> = [];
    for (const box of sortedX) {
      const cx = box.x + box.width / 2;
      const last = columns[columns.length - 1];
      if (last && Math.abs(last.cx - cx) <= tol) {
        last.cx = (last.cx * last.items.length + cx) / (last.items.length + 1);
        last.items.push(box);
      } else {
        columns.push({ cx, items: [box] });
      }
    }
    return columns.flatMap(col => col.items.sort((a, b) => a.y - b.y || a.x - b.x));
  }

  // Horizontal lines: top-to-bottom across lines, left-to-right within each line.
  const sortedY = [...boxes].sort((a, b) => (a.y + a.height / 2) - (b.y + b.height / 2));
  const rows: Array<{ cy: number; items: OcrRawBox[] }> = [];
  for (const box of sortedY) {
    const cy = box.y + box.height / 2;
    const last = rows[rows.length - 1];
    if (last && Math.abs(last.cy - cy) <= tol) {
      last.cy = (last.cy * last.items.length + cy) / (last.items.length + 1);
      last.items.push(box);
    } else {
      rows.push({ cy, items: [box] });
    }
  }
  return rows.flatMap(row => row.items.sort((a, b) => a.x - b.x || a.y - b.y));
}

function xyCutRecursive(boxes: OcrRawBox[], vertical: boolean, medianThick: number, depth = 0): OcrRawBox[] {
  if (boxes.length <= 1 || depth >= 10) return sortBlockBoxes(boxes, vertical, medianThick);

  const xIntervals = boxes.map(b => ({ start: b.x, end: b.x + b.width }));
  const yIntervals = boxes.map(b => ({ start: b.y, end: b.y + b.height }));

  if (vertical) {
    // Vertical 二段組 priority: split upper/lower multi-column tiers (top -> bottom) before X-cuts.
    const tierSplit = findVerticalTwoTierCut(boxes, medianThick);
    if (tierSplit) {
      return [
        ...xyCutRecursive(tierSplit.top, vertical, medianThick, depth + 1),
        ...xyCutRecursive(tierSplit.bottom, vertical, medianThick, depth + 1),
      ];
    }

    // Secondary X-cut only for genuine wide zone gaps (not ordinary paragraph blank columns).
    const xCut = findLargestCleanGap(xIntervals, Math.max(12, medianThick * 2.5));
    if (xCut !== null) {
      const right = boxes.filter(b => b.x + b.width / 2 >= xCut.cut);
      const left = boxes.filter(b => b.x + b.width / 2 < xCut.cut);
      if (right.length > 0 && left.length > 0) {
        return [
          ...xyCutRecursive(right, vertical, medianThick, depth + 1),
          ...xyCutRecursive(left, vertical, medianThick, depth + 1),
        ];
      }
    }

    const yCut = findLargestCleanGap(yIntervals, Math.max(14, medianThick * 1.8));
    if (yCut !== null) {
      const top = boxes.filter(b => b.y + b.height / 2 < yCut.cut);
      const bottom = boxes.filter(b => b.y + b.height / 2 >= yCut.cut);
      if (top.length > 0 && bottom.length > 0) {
        return [
          ...xyCutRecursive(top, vertical, medianThick, depth + 1),
          ...xyCutRecursive(bottom, vertical, medianThick, depth + 1),
        ];
      }
    }
  } else {
    // Horizontal: prefer splitting upper/lower blocks (top -> bottom), then multi-column blocks (left -> right).
    const yCut = findLargestCleanGap(yIntervals, Math.max(12, medianThick * 1.4));
    if (yCut !== null) {
      const top = boxes.filter(b => b.y + b.height / 2 < yCut.cut);
      const bottom = boxes.filter(b => b.y + b.height / 2 >= yCut.cut);
      if (top.length > 0 && bottom.length > 0) {
        return [
          ...xyCutRecursive(top, vertical, medianThick, depth + 1),
          ...xyCutRecursive(bottom, vertical, medianThick, depth + 1),
        ];
      }
    }
    const xCut = findLargestCleanGap(xIntervals, Math.max(16, medianThick * 1.8));
    if (xCut !== null) {
      const left = boxes.filter(b => b.x + b.width / 2 < xCut.cut);
      const right = boxes.filter(b => b.x + b.width / 2 >= xCut.cut);
      if (left.length > 0 && right.length > 0) {
        return [
          ...xyCutRecursive(left, vertical, medianThick, depth + 1),
          ...xyCutRecursive(right, vertical, medianThick, depth + 1),
        ];
      }
    }
  }

  return sortBlockBoxes(boxes, vertical, medianThick);
}

/**
 * Order boxes into natural reading order using spread-aware & 二段組-aware recursive XY-Cut
 * plus direction-aware column/line sorting.
 */
export function orderReadingBoxes(
  boxes: readonly OcrRawBox[],
  vertical: boolean,
  pageDims?: { width: number; height: number },
): OcrRawBox[] {
  if (boxes.length <= 1) return [...boxes];
  const medianThick =
    weightedBodyThickness(boxes, vertical) ||
    computeMedian(boxes.map(b => boxThickness(b, vertical)).filter(t => t > 0)) ||
    20;
  const zones = splitMacroZones(boxes, vertical, medianThick, pageDims);
  return zones.flatMap(zone => xyCutRecursive(zone, vertical, medianThick, 0));
}

function isHeadingLikeBox(box: OcrRawBox, thickness: number, bodyThick: number): boolean {
  const len = glyphLength(box.text);
  const explicitTitle = box.role === 'title' && len <= 50;
  const patternHeading = HEADING_PATTERN_RE.test(box.text) && len <= 40;
  const largeHeading = bodyThick > 0 && thickness >= bodyThick * 1.35 && len <= 40;
  return explicitTitle || patternHeading || largeHeading;
}

/**
 * Merge consecutive ordered boxes on the same page that are fragments of the same line/column.
 */
export function mergeCollinearFragments(
  boxes: readonly OcrRawBox[],
  vertical: boolean,
  bodyThick?: number,
): OcrRawBox[] {
  if (boxes.length <= 1) return [...boxes];
  const refThick =
    (bodyThick && bodyThick > 0 ? bodyThick : 0) ||
    weightedBodyThickness(boxes, vertical) ||
    computeMedian(boxes.map(b => boxThickness(b, vertical)).filter(t => t > 0)) ||
    20;

  const merged: Array<{ box: OcrRawBox; count: number; confSum: number }> = [];

  for (const cur of boxes) {
    const lastEntry = merged[merged.length - 1];
    if (!lastEntry) {
      merged.push({ box: { ...cur }, count: 1, confSum: cur.confidence });
      continue;
    }

    const prev = lastEntry.box;
    const sameVertical = prev.vertical === cur.vertical;
    const axisVertical = prev.vertical;
    const prevThick = boxThickness(prev, axisVertical);
    const curThick = boxThickness(cur, axisVertical);
    const minThick = Math.min(prevThick, curThick);
    const maxThick = Math.max(prevThick, curThick);

    const canMerge = (() => {
      if (!sameVertical) return false;
      if (minThick <= 0 || maxThick / minThick > 1.35) return false;
      if (isHeadingLikeBox(prev, prevThick, refThick) || isHeadingLikeBox(cur, curThick, refThick)) {
        return false;
      }

      if (axisVertical) {
        const centerOffset = Math.abs((prev.x + prev.width / 2) - (cur.x + cur.width / 2));
        if (centerOffset > refThick * 0.45) return false;
        const axisGap = cur.y - (prev.y + prev.height);
        return axisGap >= -refThick * 0.2 && axisGap <= refThick * 1.8;
      }

      const centerOffset = Math.abs((prev.y + prev.height / 2) - (cur.y + cur.height / 2));
      if (centerOffset > refThick * 0.45) return false;
      const axisGap = cur.x - (prev.x + prev.width);
      return axisGap >= -refThick * 0.2 && axisGap <= refThick * 1.8;
    })();

    if (canMerge) {
      const x = Math.min(prev.x, cur.x);
      const y = Math.min(prev.y, cur.y);
      const x2 = Math.max(prev.x + prev.width, cur.x + cur.width);
      const y2 = Math.max(prev.y + prev.height, cur.y + cur.height);
      const sep = asciiJoin(prev.text[prev.text.length - 1] || '', cur.text[0] || '');
      const nextCount = lastEntry.count + 1;
      const nextConfSum = lastEntry.confSum + cur.confidence;
      lastEntry.box = {
        ...prev,
        x,
        y,
        width: x2 - x,
        height: y2 - y,
        text: prev.text + sep + cur.text,
        confidence: nextConfSum / nextCount,
        role: prev.role === 'unknown' && cur.role !== 'unknown' ? cur.role : prev.role,
      };
      lastEntry.count = nextCount;
      lastEntry.confSum = nextConfSum;
    } else {
      merged.push({ box: { ...cur }, count: 1, confSum: cur.confidence });
    }
  }

  return merged.map(entry => entry.box);
}

function isInTopBottomMargin(box: OcrRawBox, pageHeight: number): boolean {
  return pageHeight > 0 && (box.y < pageHeight * 0.08 || box.y + box.height > pageHeight * 0.92);
}

function isInLeftRightMargin(box: OcrRawBox, pageWidth: number): boolean {
  return pageWidth > 0 && (box.x < pageWidth * 0.08 || box.x + box.width > pageWidth * 0.92);
}

function isInOuterMargin(box: OcrRawBox, pageWidth: number, pageHeight: number, vertical: boolean): boolean {
  return isInTopBottomMargin(box, pageHeight) || (vertical && isInLeftRightMargin(box, pageWidth));
}

function marginBoxThickness(box: OcrRawBox, pageVertical: boolean): number {
  // Running heads & folios in top/bottom margins of vertical books are often horizontal.
  if (box.vertical !== pageVertical) {
    return boxThickness(box, box.vertical);
  }
  return boxThickness(box, pageVertical);
}

function isOuterMarginFolio(
  box: OcrRawBox,
  pageWidth: number,
  pageHeight: number,
  vertical: boolean,
  bodyThick: number,
): boolean {
  const inTopBottom = isInTopBottomMargin(box, pageHeight);
  const inLeftRight = vertical && isInLeftRightMargin(box, pageWidth);
  if (!inTopBottom && !inLeftRight) return false;

  const thick = marginBoxThickness(box, vertical);

  if (PAGE_NUMBER_RE.test(box.text) || P_FOLIO_RE.test(box.text)) {
    if (inTopBottom) return true;
    return bodyThick <= 0 || thick <= bodyThick * 0.95;
  }

  if (KANJI_FOLIO_RE.test(box.text)) {
    return bodyThick > 0 && thick <= bodyThick * 0.85;
  }

  return false;
}

interface OrderedOcrLine {
  pageIndex: number;
  zoneIndex: number;
  text: string;
  vertical: boolean;
  box: OcrRawBox;
  thickness: number;
  bodyThick: number;
  span: number;
  isHeading: boolean;
  headingLevel: number;
  medianSpan: number;
  medianStep: number;
  hasZoneMargins: boolean;
  zoneStart: number;
  zoneEnd: number;
}

interface AssembledParagraph {
  text: string;
  startPageIndex: number;
  endPageIndex: number;
  pageAnchor: Map<number, { box: OcrRawBox; vertical: boolean; zoneIndex: number }>;
  chapter?: { title: string; level: number; page: number };
}

interface OutputItem {
  text: string;
  pages: number[];
  startPageIndex: number;
  para?: AssembledParagraph;
  chapter?: { title: string; level: number; page: number };
}

interface PageZoneMeta {
  tree: MacroZoneNode;
  hasSpreadSplit: boolean;
  pageDims?: { width: number; height: number };
}

function isFigureBeforeParagraph(
  fig: OcrEmbeddedImage,
  figZone: number,
  paraBox: OcrRawBox,
  paraZone: number,
  vertical: boolean,
  zoneMeta?: PageZoneMeta,
): boolean {
  if (figZone !== paraZone) return figZone < paraZone;
  if (fig.fullPage || fig.x === undefined || fig.y === undefined) return true;

  const figW = fig.width ?? 0;
  const figH = fig.height ?? 0;
  const figCX = fig.x + figW / 2;
  const figCY = fig.y + figH / 2;
  const paraCX = paraBox.x + paraBox.width / 2;
  const paraCY = paraBox.y + paraBox.height / 2;

  if (!vertical) {
    // Handle one-sided-text landscape spreads where text only exists on one half-page.
    if (
      zoneMeta &&
      !zoneMeta.hasSpreadSplit &&
      zoneMeta.pageDims &&
      zoneMeta.pageDims.width > zoneMeta.pageDims.height * 1.15
    ) {
      const midX = zoneMeta.pageDims.width / 2;
      const figOnLeft = fig.x + figW <= midX;
      const figOnRight = fig.x >= midX;
      const paraOnLeft = paraBox.x + paraBox.width <= midX;
      const paraOnRight = paraBox.x >= midX;
      if (figOnLeft && paraOnRight) return true;
      if (figOnRight && paraOnLeft) return false;
    }
    return figCY < paraCY;
  }

  // Within a single-tier vertical zone: prefer right-to-left X order unless X ranges overlap.
  const xOverlap = Math.min(fig.x + figW, paraBox.x + paraBox.width) - Math.max(fig.x, paraBox.x);
  if (xOverlap > 0) {
    return figCY < paraCY;
  }
  return figCX > paraCX;
}

function sortPageImages(
  images: readonly OcrEmbeddedImage[],
  vertical: boolean,
  zoneMeta?: PageZoneMeta,
): OcrEmbeddedImage[] {
  return [...images].sort((a, b) => {
    const aFull = Boolean(a.fullPage || a.x === undefined || a.y === undefined);
    const bFull = Boolean(b.fullPage || b.x === undefined || b.y === undefined);
    if (aFull !== bFull) return aFull ? -1 : 1;
    if (aFull && bFull) return 0;

    const ax = a.x!;
    const ay = a.y!;
    const aw = a.width ?? 0;
    const ah = a.height ?? 0;
    const bx = b.x!;
    const by = b.y!;
    const bw = b.width ?? 0;
    const bh = b.height ?? 0;

    if (zoneMeta) {
      const aZone = classifyPointZone(zoneMeta.tree, ax + aw / 2, ay + ah / 2);
      const bZone = classifyPointZone(zoneMeta.tree, bx + bw / 2, by + bh / 2);
      if (aZone !== bZone) return aZone - bZone;
    }

    if (!vertical) {
      return (ay + ah / 2) - (by + bh / 2) || (ax + aw / 2) - (bx + bw / 2);
    }

    const xOverlap = Math.min(ax + aw, bx + bw) - Math.max(ax, bx);
    if (xOverlap > 0) {
      return (ay + ah / 2) - (by + bh / 2);
    }
    return (bx + bw / 2) - (ax + aw / 2) || (ay + ah / 2) - (by + bh / 2);
  });
}

export function reconstructOcrDocument(
  pages: readonly OcrPageResult[],
  options: { filterRuby?: boolean; images?: readonly OcrEmbeddedImage[] } = {},
): ReconstructedOcrDocument {
  const filterRuby = options.filterRuby ?? true;
  const pageDirections: boolean[] = [];
  const pagePreparedBoxes: OcrRawBox[][] = [];
  let confidenceSum = 0;
  let confidenceCount = 0;

  for (let pageIndex = 0; pageIndex < pages.length; pageIndex += 1) {
    const page = pages[pageIndex];
    const normalized = page.boxes
      .map(box => ({
        ...box,
        text: normalizeOcrText(box.text),
      }))
      .filter(box => box.text.length > 0 && box.width > 0 && box.height > 0);

    const vertical = detectPageWritingMode(normalized);
    pageDirections.push(vertical);

    const filtered = deduplicateOcrLines(filterRubyBoxes(normalized, vertical, filterRuby));
    const bodyThick = weightedBodyThickness(filtered, vertical);
    const pageDims =
      page.pageWidth > 0 && page.pageHeight > 0
        ? { width: page.pageWidth, height: page.pageHeight }
        : undefined;

    const ordered = orderReadingBoxes(filtered, vertical, pageDims).filter(
      box => !isOuterMarginFolio(box, page.pageWidth, page.pageHeight, vertical, bodyThick),
    );

    for (const box of ordered) {
      if (Number.isFinite(box.confidence) && box.confidence > 0) {
        confidenceSum += box.confidence;
        confidenceCount += 1;
      }
    }
    pagePreparedBoxes.push(ordered);
  }

  // Conservative running-head / folio cleanup across >= 3 pages.
  let runningHeadsRemoved = 0;
  if (pages.length >= 3) {
    const candidates = new Map<OcrRawBox, { pageIndex: number; key: string }>();
    const pagesByKey = new Map<string, Set<number>>();
    for (let pageIndex = 0; pageIndex < pages.length; pageIndex += 1) {
      const page = pages[pageIndex];
      const vertical = pageDirections[pageIndex];
      const boxes = pagePreparedBoxes[pageIndex];
      const bodyThick = weightedBodyThickness(boxes, vertical);
      for (const box of boxes) {
        if (glyphLength(box.text) > 40) continue;
        if (bodyThick > 0 && marginBoxThickness(box, vertical) > bodyThick * 0.95) continue;
        if (!isInOuterMargin(box, page.pageWidth, page.pageHeight, vertical)) continue;
        const key = runningHeadKey(box.text);
        candidates.set(box, { pageIndex, key });
        const set = pagesByKey.get(key) ?? new Set<number>();
        set.add(pageIndex);
        pagesByKey.set(key, set);
      }
    }
    const threshold = Math.max(3, Math.ceil(pages.length * 0.2));
    for (let pageIndex = 0; pageIndex < pages.length; pageIndex += 1) {
      pagePreparedBoxes[pageIndex] = pagePreparedBoxes[pageIndex].filter(box => {
        const entry = candidates.get(box);
        if (!entry) return true;
        if ((pagesByKey.get(entry.key)?.size ?? 0) >= threshold) {
          runningHeadsRemoved += 1;
          return false;
        }
        return true;
      });
    }
  }

  // Assemble ordered lines per page macro-zone (spread half / 二段組 tier) with collinear fragment merging.
  const orderedLines: OrderedOcrLine[] = [];
  const pageZoneMetas = new Map<number, PageZoneMeta>();
  for (let pageIndex = 0; pageIndex < pages.length; pageIndex += 1) {
    const page = pages[pageIndex];
    const vertical = pageDirections[pageIndex];
    const boxes = pagePreparedBoxes[pageIndex];
    if (boxes.length === 0) continue;

    const pageBodyThick =
      weightedBodyThickness(boxes, vertical) ||
      computeMedian(boxes.map(b => boxThickness(b, vertical)).filter(t => t > 0)) ||
      20;
    const pageDims =
      page.pageWidth > 0 && page.pageHeight > 0
        ? { width: page.pageWidth, height: page.pageHeight }
        : undefined;

    const { zones: rawZones, tree, hasSpreadSplit } = splitMacroZonesWithTree(
      boxes,
      vertical,
      pageBodyThick,
      pageDims,
    );
    pageZoneMetas.set(pageIndex, { tree, hasSpreadSplit, pageDims });

    for (let zoneIndex = 0; zoneIndex < rawZones.length; zoneIndex += 1) {
      const orderedZone = xyCutRecursive(rawZones[zoneIndex], vertical, pageBodyThick, 0);
      const mergedZone = mergeCollinearFragments(orderedZone, vertical, pageBodyThick);
      if (mergedZone.length === 0) continue;

      const bodyThick = weightedBodyThickness(mergedZone, vertical) || pageBodyThick;

      const classified = mergedZone.map(box => {
        const thickness = boxThickness(box, vertical);
        const len = glyphLength(box.text);
        const patternHeading = HEADING_PATTERN_RE.test(box.text) && len <= 40;
        const largeHeading = bodyThick > 0 && thickness >= bodyThick * 1.35 && len <= 40;
        const explicitTitle = box.role === 'title' && len <= 50;
        const isHeading = explicitTitle || patternHeading || largeHeading;
        const headingLevel = patternHeading || (bodyThick > 0 && thickness >= bodyThick * 1.6) ? 0 : 1;
        return { box, thickness, isHeading, headingLevel };
      });

      const bodyBoxes = classified.filter(c => !c.isHeading).map(c => c.box);
      const spanPool = bodyBoxes.length > 0 ? bodyBoxes : mergedZone;
      const medianSpan = computeMedian(spanPool.map(b => boxSpan(b, vertical)).filter(s => s > 0));

      const hasZoneMargins = bodyBoxes.length >= 2;
      const zoneStart = hasZoneMargins
        ? computePercentile(bodyBoxes.map(b => (vertical ? b.y : b.x)), 0.2)
        : 0;
      const zoneEnd = hasZoneMargins
        ? computePercentile(bodyBoxes.map(b => (vertical ? b.y + b.height : b.x + b.width)), 0.8)
        : 0;

      const steps: number[] = [];
      for (let i = 1; i < mergedZone.length; i += 1) {
        const step = vertical
          ? Math.abs((mergedZone[i - 1].x + mergedZone[i - 1].width / 2) - (mergedZone[i].x + mergedZone[i].width / 2))
          : Math.abs((mergedZone[i - 1].y + mergedZone[i - 1].height / 2) - (mergedZone[i].y + mergedZone[i].height / 2));
        if (step > 0) steps.push(step);
      }
      const medianStep = computeMedian(steps);

      for (const item of classified) {
        orderedLines.push({
          pageIndex,
          zoneIndex,
          text: item.box.text,
          vertical,
          box: item.box,
          thickness: item.thickness,
          bodyThick,
          span: boxSpan(item.box, vertical),
          isHeading: item.isHeading,
          headingLevel: item.headingLevel,
          medianSpan,
          medianStep,
          hasZoneMargins,
          zoneStart,
          zoneEnd,
        });
      }
    }
  }

  const assembledParas: AssembledParagraph[] = [];
  let prev: OrderedOcrLine | null = null;

  for (const line of orderedLines) {
    let startNew = false;
    if (!prev) {
      startNew = true;
    } else if (line.isHeading || prev.isHeading) {
      startNew = true;
    } else if (line.vertical !== prev.vertical) {
      startNew = true;
    } else if (PARA_START_RE.test(line.text)) {
      startNew = true;
    } else if (PARA_END_RE.test(prev.text)) {
      startNew = true;
    } else {
      // First-line indentation (Japanese 一字下げ) relative to zone start margin.
      const lineStart = line.vertical ? line.box.y : line.box.x;
      const indent = lineStart - line.zoneStart;
      if (
        line.hasZoneMargins &&
        line.bodyThick > 0 &&
        indent >= 0.55 * line.bodyThick &&
        indent < 4.5 * line.bodyThick
      ) {
        startNew = true;
      }

      // Short line end relative to zone end margin (indented first line reaching margin must NOT break).
      if (!startNew) {
        if (prev.hasZoneMargins && prev.bodyThick > 0) {
          const prevEnd = prev.vertical ? prev.box.y + prev.box.height : prev.box.x + prev.box.width;
          if (
            prev.zoneEnd - prevEnd >= 1.5 * prev.bodyThick &&
            prev.medianSpan > 0 &&
            prev.span < prev.medianSpan * 0.85
          ) {
            startNew = true;
          }
        } else if (
          prev.medianSpan > 0 &&
          prev.span < prev.medianSpan * 0.72 &&
          prev.pageIndex === line.pageIndex
        ) {
          startNew = true;
        }
      }

      // Blank line/column gap within the same page & zone.
      if (
        !startNew &&
        prev.pageIndex === line.pageIndex &&
        prev.zoneIndex === line.zoneIndex &&
        line.medianStep > 0
      ) {
        const gap = line.vertical
          ? Math.abs((prev.box.x + prev.box.width / 2) - (line.box.x + line.box.width / 2))
          : Math.abs((prev.box.y + prev.box.height / 2) - (line.box.y + line.box.height / 2));
        if (gap > line.medianStep * 1.65) startNew = true;
      }
    }

    if (startNew) {
      const pageAnchor = new Map<number, { box: OcrRawBox; vertical: boolean; zoneIndex: number }>();
      pageAnchor.set(line.pageIndex, {
        box: line.box,
        vertical: line.vertical,
        zoneIndex: line.zoneIndex,
      });
      assembledParas.push({
        text: line.text,
        startPageIndex: line.pageIndex,
        endPageIndex: line.pageIndex,
        pageAnchor,
        ...(line.isHeading
          ? {
              chapter: {
                title: line.text,
                level: line.headingLevel,
                page: line.pageIndex + 1,
              },
            }
          : {}),
      });
    } else {
      const target = assembledParas[assembledParas.length - 1];
      const sep = asciiJoin(target.text[target.text.length - 1] || '', line.text[0] || '');
      target.text = target.text + sep + line.text;
      target.endPageIndex = line.pageIndex;
      if (!target.pageAnchor.has(line.pageIndex)) {
        target.pageAnchor.set(line.pageIndex, {
          box: line.box,
          vertical: line.vertical,
          zoneIndex: line.zoneIndex,
        });
      }
    }
    prev = line;
  }

  const outputItems: OutputItem[] = assembledParas.map(para => ({
    text: para.text,
    pages: Array.from(para.pageAnchor.keys()),
    startPageIndex: para.startPageIndex,
    para,
    chapter: para.chapter,
  }));

  // Insert embedded illustrations (full-page and inline figures) in reading order.
  if (options.images && options.images.length > 0) {
    const imagesByPage = new Map<number, OcrEmbeddedImage[]>();
    for (const img of options.images) {
      if (img.pageIndex < 0 || img.pageIndex >= pages.length) continue;
      const list = imagesByPage.get(img.pageIndex) ?? [];
      list.push(img);
      imagesByPage.set(img.pageIndex, list);
    }

    for (let pageIndex = 0; pageIndex < pages.length; pageIndex += 1) {
      const rawImgs = imagesByPage.get(pageIndex);
      if (!rawImgs || rawImgs.length === 0) continue;
      const vertical = pageDirections[pageIndex] ?? false;
      const zoneMeta = pageZoneMetas.get(pageIndex);
      const pageImgs = sortPageImages(rawImgs, vertical, zoneMeta);

      for (const img of pageImgs) {
        const imgItem: OutputItem = {
          text: imageLine(img.id),
          pages: [pageIndex],
          startPageIndex: pageIndex,
        };

        const isFullPage = Boolean(img.fullPage || img.x === undefined || img.y === undefined);
        let insertIdx = -1;

        if (isFullPage) {
          // Place before the first paragraph/item starting on or after this page.
          insertIdx = outputItems.findIndex(item => item.startPageIndex >= pageIndex && item.para !== undefined);
          if (insertIdx === -1) {
            insertIdx = outputItems.findIndex(item => item.startPageIndex > pageIndex);
          }
        } else {
          const figZone = zoneMeta
            ? classifyPointZone(
                zoneMeta.tree,
                img.x! + (img.width ?? 0) / 2,
                img.y! + (img.height ?? 0) / 2,
              )
            : 0;
          // Inline figure: place before the first paragraph starting on this page that comes after the figure.
          for (let i = 0; i < outputItems.length; i += 1) {
            const item = outputItems[i];
            if (!item.para || item.startPageIndex !== pageIndex) continue;
            const anchor = item.para.pageAnchor.get(pageIndex);
            if (
              anchor &&
              isFigureBeforeParagraph(
                img,
                figZone,
                anchor.box,
                anchor.zoneIndex,
                anchor.vertical,
                zoneMeta,
              )
            ) {
              insertIdx = i;
              break;
            }
          }
          // Otherwise place at the end of this page (before any item belonging to a later page).
          if (insertIdx === -1) {
            insertIdx = outputItems.findIndex(item => item.startPageIndex > pageIndex);
          }
        }

        if (insertIdx === -1) {
          outputItems.push(imgItem);
        } else {
          outputItems.splice(insertIdx, 0, imgItem);
        }
      }
    }
  }

  const paragraphs: string[] = [];
  const autoChapters: ImportedChapter[] = [];
  const firstItemTouchingPage = new Map<number, number>();

  for (let i = 0; i < outputItems.length; i += 1) {
    const item = outputItems[i];
    paragraphs.push(item.text);
    if (item.chapter) {
      autoChapters.push({
        title: item.chapter.title,
        startLine: i,
        level: item.chapter.level,
        page: item.chapter.page,
      });
    }
    for (const p of item.pages) {
      if (!firstItemTouchingPage.has(p)) {
        firstItemTouchingPage.set(p, i);
      }
    }
  }

  const pageStarts: number[] = [];
  let lastStart = -1;
  for (let p = 0; p < pages.length; p += 1) {
    const raw = firstItemTouchingPage.get(p);
    const start = raw === undefined ? -1 : Math.max(raw, lastStart);
    if (start >= 0) lastStart = start;
    pageStarts.push(start);
  }

  const verticalCharVotes = orderedLines
    .filter(l => l.vertical)
    .reduce((sum, l) => sum + glyphLength(l.text), 0);
  const totalChars = orderedLines.reduce((sum, l) => sum + glyphLength(l.text), 0);
  const defaultWritingMode: 'horizontal' | 'vertical' =
    totalChars > 0 && verticalCharVotes * 2 > totalChars ? 'vertical' : 'horizontal';

  const meanConfidence = confidenceCount > 0 ? confidenceSum / confidenceCount : 1;
  const warnings: ImportWarning[] = [{ code: 'ocr-recognized', count: pages.length }];
  if (autoChapters.length >= 2) {
    warnings.push({ code: 'auto-chapters', count: autoChapters.length });
  }
  if (runningHeadsRemoved > 0) {
    warnings.push({ code: 'running-heads-removed', count: runningHeadsRemoved });
  }
  if (confidenceCount >= 5 && meanConfidence < 0.72) {
    warnings.push({ code: 'ocr-low-confidence' });
  }

  return {
    text: paragraphs.join('\n'),
    chapters: autoChapters.length >= 2 ? autoChapters : [],
    pageStarts,
    defaultWritingMode,
    warnings,
    meanConfidence,
  };
}
