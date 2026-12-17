import { approximateOcrGlyphEdges, lineFramePoint, lineGeometryFor } from './ocrGlyphLayout';
import { readOcrInk } from './ocrInkMask';
import type { OcrFigureBox, OcrLineGeometry, OcrPageResult, OcrPrintedRubyBox, OcrRawBox } from './ocrTypes';

type Point = [number, number];

export function glyphOffsetAt(box: OcrRawBox, geometry: OcrLineGeometry, x: number, y: number): number {
  const glyphs = Array.from(box.text.trim());
  const axis = box.vertical ? y : x;
  const cross = box.vertical ? x : y;
  const [along] = lineFramePoint(box, geometry.angle, axis, cross, true);
  const fraction = (along - (box.vertical ? box.y : box.x)) / Math.max(1e-6, box.vertical ? box.height : box.width);
  const index = geometry.cells.findIndex(cell => cell.end > fraction);
  let selected = index < 0 ? glyphs.length - 1 : index;
  if (/\s/u.test(glyphs[selected] ?? '')) {
    const next = glyphs.findIndex((glyph, i) => i > selected && !/\s/u.test(glyph));
    if (next >= 0) selected = next;
  }
  return glyphs.slice(0, Math.max(0, selected)).join('').length;
}

const JAPANESE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}々〆〇ー]/u;

/** Restore lexical context across close OCR fragments on the same baseline. */
export function ocrLookupContext(boxes: readonly OcrRawBox[], index: number, offset: number) {
  const box = boxes[index];
  const frames = boxes.map(item => {
    const geometry = lineGeometryFor(item);
    const cells = geometry.cells;
    const size = item.vertical ? item.height : item.width;
    const origin = item.vertical ? item.y : item.x;
    const cross = item.vertical ? item.x + item.width / 2 : item.y + item.height / 2;
    const start = lineFramePoint(item, geometry.angle, origin + size * (cells[0]?.start ?? 0), cross);
    const end = lineFramePoint(item, geometry.angle, origin + size * (cells.at(-1)?.end ?? 1), cross);
    return { start, end, charSize: size / Math.max(1, cells.length), angle: geometry.angle, text: item.text.trim() };
  });
  const chosen: number[] = [index];
  const findNeighbour = (current: number, direction: -1 | 1) => {
    const active = frames[current];
    const edge = direction < 0 ? active.start : active.end;
    let best = -1;
    let distance = Infinity;
    if (!JAPANESE.test(direction < 0 ? active.text[0] ?? '' : active.text.at(-1) ?? '')) return best;
    for (let i = 0; i < boxes.length; i++) {
      if (chosen.includes(i) || boxes[i].vertical !== box.vertical) continue;
      const frame = frames[i];
      if (
        Math.abs(frame.angle - active.angle) > 0.07 ||
        !JAPANESE.test(direction < 0 ? frame.text.at(-1) ?? '' : frame.text[0] ?? '')
      ) {
        continue;
      }
      const opposite = direction < 0 ? frame.end : frame.start;
      const gap = (opposite[0] - edge[0]) * direction;
      const crossGap = Math.abs(opposite[1] - edge[1]);
      const em = Math.min(active.charSize, frame.charSize);
      if (gap < -em * 0.19 || gap > em * 0.62 || crossGap > em * 0.36) continue;
      const score = Math.abs(gap) + crossGap;
      if (score < distance) {
        best = i;
        distance = score;
      }
    }
    return best;
  };
  let start = index;
  let end = index;
  let before = '';
  let after = '';
  for (let step = 0; step < 12; step++) {
    const previous = findNeighbour(start, -1);
    const next = findNeighbour(end, 1);
    if (previous === -1 && next === -1) break;
    if (previous !== -1) {
      start = previous;
      if (before.length < 24) before = frames[start].text + before;
      chosen.push(previous);
    }
    if (next !== -1 && next !== previous) {
      end = next;
      if (after.length < 24) after += frames[end].text;
      chosen.push(next);
    }
    if (before.length >= 24 && after.length >= 24) break;
  }
  return { text: before + frames[index].text + after, offset: before.length + offset };
}

interface Quad {
  corners: Point[];
  bounds: [number, number, number, number];
}

function axisQuad(x: number, y: number, width: number, height: number, pad = 0): Quad {
  const x0 = x - pad;
  const y0 = y - pad;
  const x1 = x + width + pad;
  const y1 = y + height + pad;
  return {
    corners: [[x0, y0], [x1, y0], [x1, y1], [x0, y1]],
    bounds: [x0, y0, x1, y1],
  };
}

function quad(box: OcrRawBox, angle: number, start: number, end: number, near: number, far: number): Quad {
  const points: Point[] = [[start, near], [end, near], [end, far], [start, far]];
  const corners = points.map(([i, c]): Point => {
    const [along, cross] = lineFramePoint(box, angle, i, c);
    return box.vertical ? [cross, along] : [along, cross];
  });
  const x = corners.map(point => point[0]);
  const y = corners.map(point => point[1]);
  return { corners, bounds: [Math.min(...x), Math.min(...y), Math.max(...x), Math.max(...y)] };
}

function intersects(a: Quad, b: Quad): boolean {
  const [ax0, ay0, ax1, ay1] = a.bounds;
  const [bx0, by0, bx1, by1] = b.bounds;
  if (ax1 <= bx0 || bx1 <= ax0 || ay1 <= by0 || by1 <= ay0) return false;
  return [a.corners, b.corners].every(vertices => [0, 1].every(i => {
    const x = vertices[i + 1][1] - vertices[i][1];
    const y = vertices[i][0] - vertices[i + 1][0];
    const project = ([px, py]: Point) => px * x + py * y;
    const first = a.corners.map(project);
    const second = b.corners.map(project);
    return Math.min(...first) < Math.max(...second) && Math.min(...second) < Math.max(...first);
  }));
}

function hasPrintedInk(
  polygon: Quad, binary: string, w: number, h: number, width: number, height: number,
  box: OcrRawBox, angle: number, start: number, end: number, near: number, far: number,
): boolean {
  const [x0, y0, x1, y1] = polygon.bounds;
  for (let y = Math.max(0, Math.floor(y0 * h / height)); y < Math.min(h, Math.ceil(y1 * h / height)); y++) {
    for (let x = Math.max(0, Math.floor(x0 * w / width)); x < Math.min(w, Math.ceil(x1 * w / width)); x++) {
      const index = y * w + x;
      if (!(binary.charCodeAt(index >> 3) & (1 << (index & 7)))) continue;
      const px = (x + 0.5) * width / w;
      const py = (y + 0.5) * height / h;
      const [along, across] = lineFramePoint(box, angle, box.vertical ? py : px, box.vertical ? px : py, true);
      if (along > start && along < end && across > near && across < far) return true;
    }
  }
  return false;
}

export interface OcrRubyWord {
  key: string;
  line: number;
  begin: number;
  end: number;
  reading: string;
  fontSize: number;
}

export interface OcrRubyPlacement {
  inlineScale: number;
  centre: number;
  gap: number;
  fontSize: number;
}

export interface OcrPlacementOptions {
  inkMask?: OcrPageResult['inkMask'];
  printedRubies?: readonly OcrPrintedRubyBox[];
  figures?: readonly OcrFigureBox[];
}

export interface OcrPlacementResult {
  placements: Map<string, OcrRubyPlacement>;
  unplacedKeys: Set<string>;
}

function resolveWordSpan(
  box: OcrRawBox,
  geometry: OcrLineGeometry,
  word: Pick<OcrRubyWord, 'begin' | 'end'>,
): { startFrac: number; endFrac: number; middleFrac: number } | null {
  const cells = geometry.cells;
  if (!cells.length || word.begin < 0 || word.end <= word.begin || word.end > cells.length) return null;
  const first = cells[word.begin];
  const last = cells[word.end - 1];
  if (first.reliable && last.reliable) {
    const middleFrac = (
      (first.centre ?? (first.start + first.end) / 2) +
      (last.centre ?? (last.start + last.end) / 2)
    ) / 2;
    return { startFrac: first.start, endFrac: last.end, middleFrac };
  }

  // Interpolate smoothly between the nearest reliable boundary cells instead of dropping the word.
  let leftRel = word.begin - 1;
  while (leftRel >= 0 && !cells[leftRel].reliable) leftRel -= 1;
  let rightRel = word.end;
  while (rightRel < cells.length && !cells[rightRel].reliable) rightRel += 1;

  const anchorLeft = leftRel >= 0 ? cells[leftRel].end : 0;
  const anchorRight = rightRel < cells.length ? cells[rightRel].start : 1;
  const sliceStart = leftRel + 1;
  const sliceEnd = rightRel;
  if (anchorRight <= anchorLeft || sliceEnd <= sliceStart) {
    return {
      startFrac: first.start,
      endFrac: last.end,
      middleFrac: (first.start + last.end) / 2,
    };
  }
  const glyphs = Array.from(box.text.trim());
  const localText = glyphs.slice(sliceStart, sliceEnd).join('');
  const localEdges = approximateOcrGlyphEdges(localText, box.vertical);
  const relBegin = word.begin - sliceStart;
  const relEnd = word.end - sliceStart;
  const span = anchorRight - anchorLeft;
  const startFrac = first.reliable ? first.start : anchorLeft + span * (localEdges[relBegin] ?? 0);
  const endFrac = last.reliable ? last.end : anchorLeft + span * (localEdges[relEnd] ?? 1);
  if (!(endFrac > startFrac)) {
    return { startFrac: first.start, endFrac: last.end, middleFrac: (first.start + last.end) / 2 };
  }
  return { startFrac, endFrac, middleFrac: (startFrac + endFrac) / 2 };
}

/**
 * Pool-Adjacent-Violators (isotonic regression) minimizing sum_i (c_i - target_i)^2
 * subject to c_{i+1} - c_i >= sep_i and minC_i <= c_i <= maxC_i.
 * Clamp each pooled block to its feasible interval so a page edge can move its neighbours.
 */
function solveStaggeredCenters(
  targets: readonly number[],
  widths: readonly number[],
  minCenters: readonly number[],
  maxCenters: readonly number[],
  minGap: number,
): number[] | null {
  const n = targets.length;
  if (n === 0) return [];
  const offsets = new Array<number>(n).fill(0);
  for (let i = 1; i < n; i += 1) {
    offsets[i] = offsets[i - 1] + (widths[i - 1] + widths[i]) / 2 + minGap;
  }
  const blocks: Array<{ sum: number; count: number; value: number; lo: number; hi: number }> = [];
  for (let i = 0; i < n; i += 1) {
    const shifted = targets[i] - offsets[i];
    const lo = minCenters[i] - offsets[i];
    const hi = maxCenters[i] - offsets[i];
    if (lo > hi) return null;
    blocks.push({ sum: shifted, count: 1, lo, hi, value: Math.max(lo, Math.min(hi, shifted)) });
    while (blocks.length >= 2 && blocks[blocks.length - 2].value > blocks[blocks.length - 1].value) {
      const right = blocks.pop()!;
      const left = blocks[blocks.length - 1];
      left.sum += right.sum;
      left.count += right.count;
      left.lo = Math.max(left.lo, right.lo);
      left.hi = Math.min(left.hi, right.hi);
      if (left.lo > left.hi) return null;
      left.value = Math.max(left.lo, Math.min(left.hi, left.sum / left.count));
    }
  }
  const centers: number[] = [];
  let idx = 0;
  for (const block of blocks) {
    for (let k = 0; k < block.count; k += 1) {
      const c = block.value + offsets[idx];
      centers.push(Math.max(minCenters[idx], Math.min(maxCenters[idx], c)));
      idx += 1;
    }
  }
  return centers;
}

export function layoutOcrReadings(
  boxes: readonly OcrRawBox[],
  geometries: readonly OcrLineGeometry[],
  words: readonly OcrRubyWord[],
  width: number,
  height: number,
  scaleX: number,
  scaleY: number,
  measure: (reading: string, vertical: boolean, fontSize: number) => number,
  optionsOrInkMask?: OcrPageResult['inkMask'] | OcrPlacementOptions,
): OcrPlacementResult {
  const placements = new Map<string, OcrRubyPlacement>();
  const unplacedKeys = new Set<string>();
  if (!words.length || !(scaleX > 0 && scaleY > 0) || !(width > 0 && height > 0)) {
    for (const w of words) unplacedKeys.add(w.key);
    return { placements, unplacedKeys };
  }

  const opts: OcrPlacementOptions =
    optionsOrInkMask && 'bits' in optionsOrInkMask
      ? { inkMask: optionsOrInkMask }
      : (optionsOrInkMask as OcrPlacementOptions | undefined) ?? {};

  const inkMask = opts.inkMask;
  const ink = readOcrInk(inkMask);
  // Precision cells improve the inline anchor. Use the original scan for cross-axis ink clearance.
  const standard = boxes.map((box, i) => box.lineGeometry && box.lineGeometry === geometries[i]
    ? box.lineGeometry : lineGeometryFor(box));
  const body = boxes.map((box, i) => {
    const { angle, cells } = standard[i];
    const along = box.vertical ? box.y : box.x;
    const size = box.vertical ? box.height : box.width;
    const across = box.vertical ? box.x : box.y;
    const thickness = box.vertical ? box.width : box.height;
    return quad(
      box,
      angle,
      along + size * (cells[0]?.start ?? 0),
      along + size * (cells.at(-1)?.end ?? 1),
      across + thickness * (cells.length ? Math.min(...cells.map(cell => cell.near)) : 0),
      across + thickness * (cells.length ? Math.max(...cells.map(cell => cell.far)) : 1),
    );
  });

  const staticObstacles: Quad[] = [
    ...(opts.printedRubies ?? [])
      .filter(r => r && r.width > 0 && r.height > 0)
      .map(r => axisQuad(r.x, r.y, r.width, r.height, 0.5)),
    ...(opts.figures ?? [])
      .filter(f => f && f.width > 0 && f.height > 0)
      .map(f => axisQuad(f.x, f.y, f.width, f.height, 0.5)),
  ];
  const occupied: Quad[] = [];

  const wordsByLine = new Map<number, OcrRubyWord[]>();
  for (const word of words) {
    const list = wordsByLine.get(word.line) ?? [];
    list.push(word);
    wordsByLine.set(word.line, list);
  }

  for (const [lineIdx, lineWordsRaw] of wordsByLine) {
    const box = boxes[lineIdx];
    const geom = geometries[lineIdx];
    if (!box || !geom) {
      for (const w of lineWordsRaw) unplacedKeys.add(w.key);
      continue;
    }

    const lineWords = [...lineWordsRaw].sort((a, b) => a.begin - b.begin || a.end - b.end);
    const { vertical } = box;
    const size = vertical ? box.height : box.width;
    const thickness = vertical ? box.width : box.height;
    const along = vertical ? box.y : box.x;
    const across = vertical ? box.x : box.y;
    const alongScale = vertical ? scaleY : scaleX;
    const crossScale = vertical ? scaleX : scaleY;
    const { angle } = geom;
    const inkCells = standard[lineIdx].cells;

    interface PreparedWord {
      word: OcrRubyWord;
      baseStart: number;
      baseEnd: number;
      baseCenter: number;
      crossInk: number;
      clearances: number[];
      baseFont: number;
      widthAt: (font: number) => number;
    }

    const prepared: PreparedWord[] = [];
    for (const word of lineWords) {
      const span = resolveWordSpan(box, geom, word);
      if (!span) {
        unplacedKeys.add(word.key);
        continue;
      }
      const baseStart = along + size * span.startFrac;
      const baseEnd = along + size * span.endFrac;
      const baseCenter = along + size * span.middleFrac;
      const nearby = inkCells.filter(cell => cell.end > span.startFrac - 1e-4 && cell.start < span.endFrac + 1e-4);
      const crossCells = nearby.length ? nearby : inkCells;
      const crossInk = crossCells.length
        ? (vertical ? Math.max(...crossCells.map(c => c.far)) : Math.min(...crossCells.map(c => c.near)))
        : (vertical ? 1 : 0);
      // W3C Simple Ruby: start around half the body font size (allow up to 0.56 on small <13px lines so 6px stays clear).
      const targetRatio = word.fontSize < 13 ? 0.56 : 0.5;
      const baseFont = Math.min(22, Math.max(6, Math.round(word.fontSize * targetRatio * 2) / 2));
      // Canvas text measurement is independent of candidate position and compression.
      const widths = new Map<number, number>();
      const widthAt = (font: number) => {
        const cached = widths.get(font);
        if (cached !== undefined) return cached;
        const width = measure(word.reading, vertical, font) / alongScale;
        widths.set(font, width);
        return width;
      };
      const clearances = [1, 1.75, 2.5, 3.25];
      // A sparse stroke may register only in the page ink mask. Also try just outside the
      // original line rectangle before shrinking the reading or hiding it.
      const outerEdge = (vertical ? 1 - crossInk : crossInk) * thickness * crossScale + 1;
      if (ink && outerEdge > 3.25) clearances.push(outerEdge);
      prepared.push({ word, baseStart, baseEnd, baseCenter, crossInk, clearances, baseFont, widthAt });
    }

    if (prepared.length === 0) continue;

    const tryCandidate = (
      entry: PreparedWord,
      centre: number,
      fontSize: number,
      inlineScale: number,
    ): { placement: OcrRubyPlacement; polygon: Quad } | null => {
      const naturalWidth = entry.widthAt(fontSize);
      if (!Number.isFinite(naturalWidth) || naturalWidth <= 0) return null;
      const reading = naturalWidth * inlineScale;
      const start = centre - reading / 2;
      const end = centre + reading / 2;
      const minPage = 0;
      const maxPage = vertical ? height : width;
      if (start < minPage || end > maxPage) return null;

      // Ensure ruby still visually anchors over its own base kanji (>= 55% of base span or >= 55% of ruby).
      const overlap = Math.min(end, entry.baseEnd) - Math.max(start, entry.baseStart);
      if (overlap < Math.min(reading, entry.baseEnd - entry.baseStart) * 0.55) return null;

      for (const clearance of entry.clearances) {
        const anchor = across + entry.crossInk * thickness + (vertical ? clearance : -clearance) / crossScale;
        const other = anchor + (vertical ? 1 : -1) * fontSize / crossScale;
        const near = Math.min(anchor, other);
        const far = Math.max(anchor, other);
        const polygon = quad(box, angle, start, end, near, far);
        const [left, top, right, bottom] = polygon.bounds;
        if (left < 0 || top < 0 || right > width || bottom > height) continue;
        if (
          body.some((otherBody, index) => index !== lineIdx && intersects(polygon, otherBody)) ||
          staticObstacles.some(obs => intersects(polygon, obs)) ||
          occupied.some(occ => intersects(polygon, occ))
        ) {
          continue;
        }
        if (ink && inkMask) {
          const inkStart = start - 0.75 / alongScale;
          const inkEnd = end + 0.75 / alongScale;
          const inkNear = near - 0.6 / crossScale;
          const inkFar = far + 0.6 / crossScale;
          const inkArea = quad(box, angle, inkStart, inkEnd, inkNear, inkFar);
          if (hasPrintedInk(inkArea, ink, inkMask.width, inkMask.height, width, height, box, angle, inkStart, inkEnd, inkNear, inkFar)) {
            continue;
          }
        }
        return {
          polygon,
          placement: {
            centre: (centre - along) / size,
            inlineScale,
            gap: (vertical ? anchor - across - thickness : across - anchor) * crossScale,
            fontSize,
          },
        };
      }
      return null;
    };

    // Partition line into collision clusters based on initial natural spans at baseFont.
    const minGap = 1.5 / alongScale;
    const clusters: PreparedWord[][] = [];
    for (const item of prepared) {
      const w = item.widthAt(item.baseFont);
      const current = clusters.at(-1);
      if (!current) {
        clusters.push([item]);
        continue;
      }
      const prev = current[current.length - 1];
      const prevW = prev.widthAt(prev.baseFont);
      if (prev.baseCenter + prevW / 2 + minGap > item.baseCenter - w / 2) {
        current.push(item);
      } else {
        clusters.push([item]);
      }
    }

    for (const cluster of clusters) {
      const clusterMaxFont = Math.max(...cluster.map(c => c.baseFont));
      let solvedCluster = false;

      fontLoop: for (let fontSize = clusterMaxFont; fontSize >= 6; fontSize -= 0.5) {
        const effectiveFonts = cluster.map(c => Math.min(c.baseFont, fontSize));
        for (const inlineScale of [1, 0.92, 0.84]) {
          const rubyWidths = cluster.map((c, idx) => {
            const nat = c.widthAt(effectiveFonts[idx]);
            return Number.isFinite(nat) && nat > 0 ? nat * inlineScale : 0;
          });
          if (rubyWidths.some(w => w <= 0)) continue;

          const minCenters: number[] = [];
          const maxCenters: number[] = [];
          for (let i = 0; i < cluster.length; i += 1) {
            const c = cluster[i];
            const w = rubyWidths[i];
            const rubyEm = effectiveFonts[i] / alongScale;
            const maxShift = Math.min((c.baseEnd - c.baseStart) * 0.48 + rubyEm * 0.55, 1.35 * rubyEm);
            const maxInline = vertical ? height : width;
            const minOverlap = Math.min(w, c.baseEnd - c.baseStart) * 0.55;
            minCenters.push(Math.max(w / 2, c.baseCenter - maxShift, c.baseStart + minOverlap - w / 2));
            maxCenters.push(Math.min(maxInline - w / 2, c.baseCenter + maxShift, c.baseEnd - minOverlap + w / 2));
          }

          const centers = solveStaggeredCenters(
            cluster.map(c => c.baseCenter),
            rubyWidths,
            minCenters,
            maxCenters,
            minGap,
          );
          if (!centers) continue;

          const results: Array<{ word: OcrRubyWord; placement: OcrRubyPlacement; polygon: Quad }> = [];
          for (let i = 0; i < cluster.length; i += 1) {
            const candidate = tryCandidate(cluster[i], centers[i], effectiveFonts[i], inlineScale);
            if (!candidate) break;
            results.push({ word: cluster[i].word, ...candidate });
          }
          if (results.length === cluster.length) {
            for (const item of results) {
              placements.set(item.word.key, item.placement);
              occupied.push(item.polygon);
            }
            solvedCluster = true;
            break fontLoop;
          }
        }
      }

      if (!solvedCluster) {
        // Fallback: place individual unobstructed words in the cluster with small inline nudges.
        for (const item of cluster) {
          let placed = false;
          singleFont: for (let fontSize = item.baseFont; fontSize >= 6; fontSize -= 0.5) {
            const rubyEm = fontSize / alongScale;
            for (const inlineScale of [1, 0.92, 0.84]) {
              for (const shiftFactor of [0, -0.25, 0.25, -0.5, 0.5]) {
                const candidate = tryCandidate(item, item.baseCenter + shiftFactor * rubyEm, fontSize, inlineScale);
                if (candidate) {
                  placements.set(item.word.key, candidate.placement);
                  occupied.push(candidate.polygon);
                  placed = true;
                  break singleFont;
                }
              }
            }
          }
          if (!placed) unplacedKeys.add(item.word.key);
        }
      }
    }
  }

  return { placements, unplacedKeys };
}
