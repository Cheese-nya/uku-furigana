import { lineFramePoint } from './ocrGlyphLayout';
import type { OcrFigureBox, OcrLineGeometry, OcrPrintedRubyBox, OcrRawBox } from './ocrTypes';

const KANJI_CHAR_RE = /[\p{Script=Han}々〆ヵヶ]/u;

export interface PrintedRubyAttribution {
  rubyIndex: number;
  line: number;
  begin: number;
  end: number;
  confidence: number;
}

export interface PrintedRubyAssociationResult {
  coveredKanjiByLine: Set<number>[];
  obstacleBoxes: OcrPrintedRubyBox[];
  attributions: PrintedRubyAttribution[];
}

function boxIntersectsFigure(ruby: OcrPrintedRubyBox, figure: OcrFigureBox): boolean {
  const rx1 = ruby.x + ruby.width;
  const ry1 = ruby.y + ruby.height;
  const fx1 = figure.x + figure.width;
  const fy1 = figure.y + figure.height;
  const ix = Math.max(0, Math.min(rx1, fx1) - Math.max(ruby.x, figure.x));
  const iy = Math.max(0, Math.min(ry1, fy1) - Math.max(ruby.y, figure.y));
  const inter = ix * iy;
  if (inter <= 0) return false;
  const rubyArea = ruby.width * ruby.height;
  const figArea = figure.width * figure.height;
  if (rubyArea <= 0 || figArea <= 0) return false;
  const union = rubyArea + figArea - inter;
  return inter / rubyArea >= 0.4 || (union > 0 && inter / union >= 0.4);
}

interface LineMetrics {
  line: number;
  vertical: boolean;
  angle: number;
  inlineOrigin: number;
  inlineSize: number;
  crossOrigin: number;
  crossSize: number;
  bodyThick: number;
  bodyInkNear: number;
  bodyInkFar: number;
  glyphs: string[];
  cells: OcrLineGeometry['cells'];
}

function projectRubyIntoLineFrame(ruby: OcrPrintedRubyBox, m: LineMetrics) {
  const corners: [number, number][] = [
    [ruby.x, ruby.y],
    [ruby.x + ruby.width, ruby.y],
    [ruby.x + ruby.width, ruby.y + ruby.height],
    [ruby.x, ruby.y + ruby.height],
  ];
  let inlineMin = Infinity;
  let inlineMax = -Infinity;
  let crossMin = Infinity;
  let crossMax = -Infinity;
  const fakeBox = {
    x: m.vertical ? m.crossOrigin : m.inlineOrigin,
    y: m.vertical ? m.inlineOrigin : m.crossOrigin,
    width: m.vertical ? m.crossSize : m.inlineSize,
    height: m.vertical ? m.inlineSize : m.crossSize,
    vertical: m.vertical,
    text: '',
    confidence: 1,
    role: 'main' as const,
  };
  for (const [px, py] of corners) {
    const [along, across] = lineFramePoint(fakeBox, m.angle, m.vertical ? py : px, m.vertical ? px : py, true);
    inlineMin = Math.min(inlineMin, along);
    inlineMax = Math.max(inlineMax, along);
    crossMin = Math.min(crossMin, across);
    crossMax = Math.max(crossMax, across);
  }
  return {
    inlineStart: (inlineMin - m.inlineOrigin) / m.inlineSize,
    inlineEnd: (inlineMax - m.inlineOrigin) / m.inlineSize,
    inlineLen: inlineMax - inlineMin,
    crossMin,
    crossMax,
    crossThick: crossMax - crossMin,
  };
}

/**
 * Associate detected/heuristic printed ruby boxes with specific body kanji spans while keeping
 * every small mark (including emphasis dots / bouten and ambiguous boxes) as placement obstacles.
 */
export function associatePrintedRubies(
  boxes: readonly OcrRawBox[],
  geometries: readonly OcrLineGeometry[],
  printedRubies: readonly OcrPrintedRubyBox[] = [],
  figures: readonly OcrFigureBox[] = [],
): PrintedRubyAssociationResult {
  const coveredKanjiByLine = boxes.map((_, idx) => {
    const set = new Set<number>();
    const cells = geometries[idx]?.cells;
    if (cells) {
      for (let c = 0; c < cells.length; c += 1) {
        if (cells[c]?.hasPrintedRubyBase) set.add(c);
      }
    }
    return set;
  });
  const obstacleBoxes: OcrPrintedRubyBox[] = [];
  const attributions: PrintedRubyAttribution[] = [];
  if (printedRubies.length === 0) {
    return { coveredKanjiByLine, obstacleBoxes, attributions };
  }

  const lineMetrics: LineMetrics[] = boxes.map((box, line) => {
    const geom = geometries[line];
    const vertical = box.vertical;
    const inlineOrigin = vertical ? box.y : box.x;
    const inlineSize = Math.max(1, vertical ? box.height : box.width);
    const crossOrigin = vertical ? box.x : box.y;
    const crossSize = Math.max(1, vertical ? box.width : box.height);
    const cells = geom?.cells ?? [];
    const nearFrac = cells.length ? Math.min(...cells.map(c => c.near)) : 0;
    const farFrac = cells.length ? Math.max(...cells.map(c => c.far)) : 1;
    const bodyInkNear = crossOrigin + crossSize * nearFrac;
    const bodyInkFar = crossOrigin + crossSize * farFrac;
    return {
      line,
      vertical,
      angle: geom?.angle ?? 0,
      inlineOrigin,
      inlineSize,
      crossOrigin,
      crossSize,
      bodyThick: Math.max(1, bodyInkFar - bodyInkNear),
      bodyInkNear,
      bodyInkFar,
      glyphs: Array.from(box.text.trim()),
      cells,
    };
  });

  for (let rubyIndex = 0; rubyIndex < printedRubies.length; rubyIndex += 1) {
    const ruby = printedRubies[rubyIndex];
    if (
      !ruby ||
      ![ruby.x, ruby.y, ruby.width, ruby.height].every(Number.isFinite) ||
      ruby.width <= 0 ||
      ruby.height <= 0
    ) {
      continue;
    }
    obstacleBoxes.push(ruby);

    // Emphasis marks (bouten), low-confidence marks, and boxes inside figures only participate in obstacle avoidance.
    if (ruby.kind === 'emphasis' || ruby.confidence < 0.35 || figures.some(fig => boxIntersectsFigure(ruby, fig))) {
      continue;
    }

    const candidates: Array<{
      line: number;
      gapScore: number;
      inlineStart: number;
      inlineEnd: number;
      inlineLen: number;
      m: LineMetrics;
    }> = [];

    for (const m of lineMetrics) {
      if (m.vertical !== ruby.vertical || m.cells.length === 0) continue;
      const proj = projectRubyIntoLineFrame(ruby, m);
      if (proj.crossThick > m.bodyThick * 0.72) continue;
      const overlap = Math.min(1, proj.inlineEnd) - Math.max(0, proj.inlineStart);
      if (overlap <= 0) continue;
      const rubySpanFrac = Math.max(1e-4, proj.inlineEnd - proj.inlineStart);
      if (overlap < rubySpanFrac * 0.25 && overlap * m.inlineSize < m.bodyThick * 0.3) continue;

      // Vertical ruby sits to the right of body ink (crossMin >= bodyInkFar - tol);
      // horizontal ruby sits above body ink (crossMax <= bodyInkNear + tol).
      const gap = m.vertical
        ? proj.crossMin - m.bodyInkFar
        : m.bodyInkNear - proj.crossMax;
      if (gap < -m.bodyThick * 0.35 || gap > m.bodyThick * 0.95) continue;

      // Ensure no intervening body line sits strictly between this ruby and candidate line.
      const rubyCrossCenter = (proj.crossMin + proj.crossMax) / 2;
      const lineCrossCenter = (m.bodyInkNear + m.bodyInkFar) / 2;
      const blockedByCloserLine = lineMetrics.some(other => {
        if (other.line === m.line || other.vertical !== m.vertical) return false;
        const otherProj = projectRubyIntoLineFrame(ruby, other);
        const otherOverlap = Math.min(1, otherProj.inlineEnd) - Math.max(0, otherProj.inlineStart);
        if (otherOverlap <= 0) return false;
        const otherCenter = (other.bodyInkNear + other.bodyInkFar) / 2;
        return m.vertical
          ? otherCenter > lineCrossCenter && otherCenter < rubyCrossCenter
          : otherCenter < lineCrossCenter && otherCenter > rubyCrossCenter;
      });
      if (blockedByCloserLine) continue;

      candidates.push({
        line: m.line,
        gapScore: Math.abs(gap),
        inlineStart: proj.inlineStart,
        inlineEnd: proj.inlineEnd,
        inlineLen: proj.inlineLen,
        m,
      });
    }

    if (candidates.length === 0) continue;
    candidates.sort((a, b) => a.gapScore - b.gapScore);
    const best = candidates[0];
    if (candidates.length >= 2 && candidates[1].gapScore <= best.gapScore * 1.35 + 1.5) {
      // Ambiguous ownership between adjacent columns/lines: keep as obstacle-only.
      continue;
    }

    const { m } = best;
    const em = m.inlineSize / Math.max(1, m.cells.length);
    const rubySpan = best.inlineEnd - best.inlineStart;
    let firstKanji = -1;
    let lastKanji = -1;
    const coveredIndices: number[] = [];
    for (let idx = 0; idx < m.cells.length; idx += 1) {
      const cell = m.cells[idx];
      // Expanding the mark at both ends can suppress adjacent, completely unprinted kanji.
      // A short reading may itself be narrower than a third of the base character.
      const cellOverlap = Math.min(cell.end, best.inlineEnd) - Math.max(cell.start, best.inlineStart);
      const cellSpan = Math.max(1e-4, cell.end - cell.start);
      if (cellOverlap >= Math.min(cellSpan * 0.35, rubySpan * 0.65) && KANJI_CHAR_RE.test(m.glyphs[idx] ?? '')) {
        if (firstKanji === -1) firstKanji = idx;
        lastKanji = idx;
        coveredIndices.push(idx);
      }
    }
    if (coveredIndices.length === 0) continue;

    const coveredSpanPx = (m.cells[lastKanji].end - m.cells[firstKanji].start) * m.inlineSize;
    if (best.inlineLen > coveredSpanPx + 2.2 * em) {
      // Unusually wide/stray mark that doesn't match the kanji span closely enough.
      continue;
    }

    for (const idx of coveredIndices) {
      coveredKanjiByLine[m.line].add(idx);
    }
    attributions.push({
      rubyIndex,
      line: m.line,
      begin: firstKanji,
      end: lastKanji + 1,
      confidence: ruby.confidence,
    });
  }

  return { coveredKanjiByLine, obstacleBoxes, attributions };
}
