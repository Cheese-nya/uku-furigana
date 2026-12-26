import type { ScriptLine } from './furigana';
import { approximateOcrGlyphEdges, getOcrGlyphEdges, measureGlyphLayout } from './ocrGlyphLayout';
import type { OcrLineGeometry, OcrPageResult, OcrRawBox } from './ocrTypes';

export type PdfZoomMode = 'fit-width' | 'fit-page' | number;

export interface PdfPageLayoutMetrics {
  scale: number;
  cssWidth: number;
  cssHeight: number;
  outputScale: number;
  canvasWidth: number;
  canvasHeight: number;
}

const MIN_PDF_SCALE = 0.25;
const MAX_PDF_SCALE = 3.0;
const DEFAULT_MAX_CANVAS_DIM = 2400;
// Leave space for the zoom controls above the page and the scrubber and
// reader controls below it, even when the controls are temporarily hidden.
export const PDF_PAGE_INSETS = { top: 56, bottom: 112, side: 8 };

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function computePdfPageLayout(params: {
  pageWidthPt: number;
  pageHeightPt: number;
  containerWidth: number;
  containerHeight: number;
  zoomMode: PdfZoomMode;
  devicePixelRatio?: number;
  maxCanvasDim?: number;
}): PdfPageLayoutMetrics {
  const pageW = Math.max(1, params.pageWidthPt || 595);
  const pageH = Math.max(1, params.pageHeightPt || 842);
  const containerW = params.containerWidth || 800;
  const containerH = params.containerHeight || 600;
  const availableW = Math.max(1, containerW - PDF_PAGE_INSETS.side * 2);

  let rawScale = 1;
  if (params.zoomMode === 'fit-width') {
    const targetW = containerW >= 768 ? Math.min(availableW, 920) : availableW;
    rawScale = targetW / pageW;
  } else if (params.zoomMode === 'fit-page') {
    const availableH = Math.max(1, containerH - PDF_PAGE_INSETS.top - PDF_PAGE_INSETS.bottom);
    rawScale = Math.min(availableW / pageW, availableH / pageH);
  } else {
    rawScale = Number.isFinite(params.zoomMode) && params.zoomMode > 0 ? params.zoomMode : 1;
  }

  const scale = clamp(rawScale, typeof params.zoomMode === 'number' ? MIN_PDF_SCALE : 0, MAX_PDF_SCALE);
  const cssWidth = Math.max(1, Math.round(pageW * scale));
  const cssHeight = Math.max(1, Math.round(pageH * scale));

  const dprRaw = params.devicePixelRatio;
  const targetDpr = Math.min(
    2,
    Math.max(1, typeof dprRaw === 'number' && Number.isFinite(dprRaw) && dprRaw > 0 ? dprRaw : 1),
  );
  const maxDim = Math.max(256, params.maxCanvasDim ?? DEFAULT_MAX_CANVAS_DIM);
  const dimCap = Math.min(1, maxDim / Math.max(cssWidth * targetDpr, cssHeight * targetDpr, 1));
  const outputScale = targetDpr * dimCap;

  const canvasWidth = Math.max(1, Math.round(cssWidth * outputScale));
  const canvasHeight = Math.max(1, Math.round(cssHeight * outputScale));

  return {
    scale,
    cssWidth,
    cssHeight,
    outputScale,
    canvasWidth,
    canvasHeight,
  };
}

export function computeVisiblePageWindow(
  visiblePages: number[],
  numPages: number,
  renderOverscan = 2,
  keepOverscan = 3,
): { renderPages: Set<number>; keepPages: Set<number> } {
  const renderPages = new Set<number>();
  const keepPages = new Set<number>();
  if (numPages <= 0) return { renderPages, keepPages };

  const valid = visiblePages.filter(p => Number.isInteger(p) && p >= 1 && p <= numPages);
  const minVisible = valid.length > 0 ? Math.min(...valid) : 1;
  const maxVisible = valid.length > 0 ? Math.max(...valid) : 1;

  const renderStart = Math.max(1, minVisible - Math.max(0, renderOverscan));
  const renderEnd = Math.min(numPages, maxVisible + Math.max(0, renderOverscan));
  for (let p = renderStart; p <= renderEnd; p += 1) renderPages.add(p);

  const keepStart = Math.max(1, minVisible - Math.max(0, keepOverscan));
  const keepEnd = Math.min(numPages, maxVisible + Math.max(0, keepOverscan));
  for (let p = keepStart; p <= keepEnd; p += 1) keepPages.add(p);

  return { renderPages, keepPages };
}

function hasValidPageStarts(pageStarts: number[] | undefined): pageStarts is number[] {
  return Boolean(pageStarts?.some(start => Number.isInteger(start) && start >= 0));
}

export function pageForLine(
  pageStarts: number[] | undefined,
  lineIndex: number,
  totalLines: number,
  numPages: number,
): number {
  const totalPages = Math.max(1, numPages);
  const targetLine = Number.isFinite(lineIndex) ? Math.max(0, lineIndex) : 0;

  if (hasValidPageStarts(pageStarts)) {
    let matched = -1;
    let firstValid = -1;
    const limit = Math.min(pageStarts.length, totalPages);
    for (let i = 0; i < limit; i += 1) {
      const start = pageStarts[i];
      if (!Number.isInteger(start) || start < 0) continue;
      if (firstValid < 0) firstValid = i;
      if (start <= targetLine) matched = i;
      else break;
    }
    const pageIdx = matched >= 0 ? matched : Math.max(0, firstValid);
    return clamp(pageIdx + 1, 1, totalPages);
  }

  if (totalLines <= 1) {
    return clamp(targetLine + 1, 1, totalPages);
  }
  if (totalPages === 1) return 1;
  const ratio = clamp(targetLine / Math.max(1, totalLines - 1), 0, 1);
  return clamp(Math.round(ratio * (totalPages - 1)) + 1, 1, totalPages);
}

export function lineForPage(
  pageStarts: number[] | undefined,
  pageNumber: number,
  totalLines: number,
  numPages: number,
): number {
  const totalPages = Math.max(1, numPages);
  const targetPage = clamp(Math.round(pageNumber || 1), 1, totalPages);

  if (hasValidPageStarts(pageStarts)) {
    const idx = Math.min(targetPage - 1, pageStarts.length - 1);
    const exact = pageStarts[idx];
    if (Number.isInteger(exact) && exact >= 0) return exact;
    for (let i = idx + 1; i < pageStarts.length; i += 1) {
      if (Number.isInteger(pageStarts[i]) && pageStarts[i] >= 0) return pageStarts[i];
    }
    for (let i = idx - 1; i >= 0; i -= 1) {
      if (Number.isInteger(pageStarts[i]) && pageStarts[i] >= 0) return pageStarts[i];
    }
  }

  if (totalLines <= 1) return targetPage - 1;
  if (totalPages === 1) return 0;
  return Math.round(((targetPage - 1) / (totalPages - 1)) * (totalLines - 1));
}

export function pageLineRange(
  pageStarts: number[] | undefined,
  pageNumber: number,
  totalLines: number,
  numPages: number,
): { start: number; end: number } {
  const totalPages = Math.max(1, numPages);
  const targetPage = clamp(Math.round(pageNumber || 1), 1, totalPages);
  const start = lineForPage(pageStarts, targetPage, totalLines, totalPages);

  if (totalLines <= 1) {
    return { start, end: start };
  }
  if (targetPage >= totalPages) {
    return { start, end: Math.max(start, totalLines - 1) };
  }

  for (let p = targetPage + 1; p <= totalPages; p += 1) {
    const nextStart = lineForPage(pageStarts, p, totalLines, totalPages);
    if (nextStart > start) {
      return { start, end: nextStart - 1 };
    }
  }
  return { start, end: Math.max(start, totalLines - 1) };
}

export function isBookmarkOnPdfPage(
  bookmarkLineIndex: number,
  pageNumber: number,
  pageStarts: number[] | undefined,
  totalLines: number,
  numPages: number,
): boolean {
  if (!Number.isFinite(bookmarkLineIndex) || bookmarkLineIndex < 0) return false;
  const totalPages = Math.max(1, numPages);
  const targetPage = clamp(Math.round(pageNumber || 1), 1, totalPages);
  if (totalLines <= 1) {
    return Math.round(bookmarkLineIndex) === targetPage - 1;
  }
  return pageForLine(pageStarts, bookmarkLineIndex, totalLines, totalPages) === targetPage;
}

export interface PdfRawTextItem {
  str?: string;
  transform?: number[];
  width?: number;
  height?: number;
  hasEOL?: boolean;
  fontName?: string;
}

// Some print PDFs place each upright Japanese glyph sideways on a portrait
// sheet. Only correct a dominant run of individually positioned glyphs whose
// advance becomes downward. A rotated caption or vertical font is insufficient.
export function pdfReadingRotation(
  items: PdfRawTextItem[],
  styles: Record<string, { vertical?: boolean }> | undefined,
  declared = 0,
): number {
  if (declared !== 0) return declared;
  let total = 0;
  let japanese = 0;
  let forward = 0;
  let backward = 0;
  let previous: number[] | undefined;
  for (const item of items) {
    const text = item.str?.trim();
    if (!text) continue;
    total += text.length;
    const tr = item.transform;
    if (!tr || (item.fontName && styles?.[item.fontName]?.vertical) ||
        !JAPANESE_COLUMN_GLYPH_RE.test(text) || Math.abs(tr[1]) < 1 ||
        Math.abs(tr[0]) > Math.abs(tr[1]) * 0.1) {
      previous = undefined;
      continue;
    }
    if (/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(text)) japanese++;
    if (previous && previous[1] * tr[1] > 0) {
      const step = (tr[4] - previous[4]) / tr[1];
      if (step > 0.5 && step < 1.6 && Math.abs(tr[5] - previous[5]) < Math.abs(tr[1]) * 0.35) {
        if (tr[1] > 0) forward++;
        else backward++;
      }
    }
    previous = tr;
  }
  if (japanese < 4) return declared;
  const threshold = Math.max(8, total * 0.5);
  return forward >= threshold ? 90 : backward >= threshold ? 270 : declared;
}

// Apply the scale-1 PDF.js viewport (including the crop origin), then flip
// back to the bottom-left coordinate system used by the importer and grouper.
export function pdfLayoutMatrix(viewport: { height: number; transform?: number[] }): [number, number, number, number, number, number] {
  if (!viewport.transform) return [1, 0, 0, 1, 0, 0];
  const [a, b, c, d, e, f] = viewport.transform;
  return [a, -b, c, -d, e, viewport.height - f];
}

export function pdfItemsInViewport<T extends PdfRawTextItem>(
  items: T[],
  viewport: { height: number; transform?: number[] } | null,
): T[] {
  if (!viewport?.transform) return items;
  const [a, b, c, d, e, f] = pdfLayoutMatrix(viewport);
  if (a === 1 && b === 0 && c === 0 && d === 1 && e === 0 && f === 0) return items;
  const scale = Math.hypot(a, b);
  return items.map(item => {
    if (!item.transform) return item;
    const [u, v, w, z, x, y] = item.transform;
    return {
      ...item,
      transform: [
        a * u + c * v, b * u + d * v,
        a * w + c * z, b * w + d * z,
        a * x + c * y + e, b * x + d * y + f,
      ],
      width: item.width === undefined ? undefined : item.width * scale,
      height: item.height === undefined ? undefined : item.height * scale,
    };
  });
}

export interface PdfTextSpanMeta {
  itemIndex: number;
  text: string;
  xPct: number;
  yPct: number;
  widthPct: number;
  heightPct: number;
  vertical: boolean;
  fontHeightPt: number;
  groupIndex: number;
  startOffset: number;
  endOffset: number;
  /** Inline glyph boundaries for the original UTF-16 offsets of this text item. */
  inlineGlyphEdges?: number[];
  sourceInline?: { start: number; size: number };
  /** An individually positioned upright glyph already has an exact PDF cell. */
  fixedGlyph?: boolean;
}

export interface PdfTextGroup {
  groupIndex: number;
  text: string;
  vertical: boolean;
  spans: PdfTextSpanMeta[];
}

function sliceGeometry(
  geometry: OcrLineGeometry | undefined,
  runStart: number,
  runEnd: number,
  sliceStart: number,
  sliceSize: number,
): OcrLineGeometry | undefined {
  if (!geometry || !(sliceSize > 0)) return undefined;
  const cells = geometry.cells.slice(runStart, runEnd);
  if (cells.length !== runEnd - runStart) return undefined;
  const rescaled = cells.map(cell => ({
    ...cell,
    start: Math.max(0, Math.min(1, (cell.start - sliceStart) / sliceSize)),
    end: Math.max(0, Math.min(1, (cell.end - sliceStart) / sliceSize)),
    ...(cell.centre !== undefined
      ? { centre: Math.max(0, Math.min(1, (cell.centre - sliceStart) / sliceSize)) }
      : {}),
  }));
  if (rescaled.some((cell, idx) => !(cell.start < cell.end) || (idx > 0 && cell.start < rescaled[idx - 1].end - 1e-7))) {
    return undefined;
  }
  return { angle: geometry.angle, cells: rescaled };
}

export function keepOcrOutsidePdfText(
  box: OcrRawBox,
  { pageWidth, pageHeight }: Pick<OcrPageResult, 'pageWidth' | 'pageHeight'>,
  groups: readonly PdfTextGroup[],
): OcrRawBox[] {
  const { vertical } = box;
  const inlineScale = 100 / (vertical ? pageHeight : pageWidth);
  const crossScale = 100 / (vertical ? pageWidth : pageHeight);
  const inlinePixelStart = vertical ? box.y : box.x;
  const inlinePixelSize = vertical ? box.height : box.width;
  const inlineStart = inlinePixelStart * inlineScale;
  const inlineSize = inlinePixelSize * inlineScale;
  const crossStart = (vertical ? box.x : box.y) * crossScale;
  const crossSize = (vertical ? box.width : box.height) * crossScale;
  const intervals: Array<{ start: number; end: number }> = [];
  for (const group of groups) {
    if (group.vertical !== vertical) continue;
    for (const span of group.spans) {
      if (!span.text.trim()) continue;
      const spanCross = vertical ? span.xPct : span.yPct;
      const spanThickness = vertical ? span.widthPct : span.heightPct;
      const overlap = Math.min(crossStart + crossSize, spanCross + spanThickness) - Math.max(crossStart, spanCross);
      if (overlap < Math.min(crossSize, spanThickness) * 0.55) continue;
      const spanInline = vertical ? span.yPct : span.xPct;
      const start = Math.max(inlineStart, spanInline);
      const end = Math.min(inlineStart + inlineSize, spanInline + (vertical ? span.heightPct : span.widthPct));
      if (end > start) intervals.push({ start: (start - inlineStart) / inlineSize, end: (end - inlineStart) / inlineSize });
    }
  }
  if (intervals.length === 0) return [box];

  const text = box.text.trim();
  const glyphs = Array.from(text);
  const bridgedGap = 0.45 / Math.max(1, glyphs.length);
  const coverage: typeof intervals = [];
  for (const interval of intervals.sort((a, b) => a.start - b.start)) {
    const previous = coverage.at(-1);
    if (previous && interval.start <= previous.end + bridgedGap) previous.end = Math.max(previous.end, interval.end);
    else coverage.push(interval);
  }
  // Nearly matching lines can drift at their edges. Keep longer gaps that may contain image text.
  const totalCoverage = coverage.reduce((total, interval) => total + interval.end - interval.start, 0);
  const largestGap = Math.max(1 - coverage[coverage.length - 1].end, ...coverage.map((interval, index) =>
    interval.start - (coverage[index - 1]?.end ?? 0)));
  if (totalCoverage >= 0.85 && largestGap * glyphs.length <= 2.75) return [];

  const edges = getOcrGlyphEdges(box, text, glyphs.length);
  const remaining: OcrRawBox[] = [];
  let runStart = 0;
  for (let index = 0; index <= glyphs.length; index++) {
    const covered = index === glyphs.length || coverage.some(interval =>
      Math.min(interval.end, edges[index + 1]) - Math.max(interval.start, edges[index]) >= (edges[index + 1] - edges[index]) / 2);
    if (!covered) continue;
    while (runStart < index && /\s/u.test(glyphs[runStart])) runStart++;
    let runEnd = index;
    while (runEnd > runStart && /\s/u.test(glyphs[runEnd - 1])) runEnd--;
    if (runEnd > runStart) {
      const start = edges[runStart];
      const size = edges[runEnd] - start;
      const lineGeometry = sliceGeometry(box.lineGeometry, runStart, runEnd, start, size);
      const precisionGeometry = sliceGeometry(box.precisionGeometry, runStart, runEnd, start, size);
      remaining.push({
        ...box,
        ...(vertical ? { y: inlinePixelStart + start * inlinePixelSize, height: size * inlinePixelSize }
          : { x: inlinePixelStart + start * inlinePixelSize, width: size * inlinePixelSize }),
        text: glyphs.slice(runStart, runEnd).join(''),
        glyphEdges: edges.slice(runStart, runEnd + 1).map(edge => (edge - start) / size),
        lineGeometry,
        precisionGeometry,
      });
    }
    runStart = index + 1;
  }
  return remaining;
}

const ASCII_WORD_END_RE = /[A-Za-z0-9]$/;
const ASCII_WORD_START_RE = /^[A-Za-z0-9]/;
const JAPANESE_COLUMN_GLYPH_RE = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}０-９、。ー「」『』！？]$/u;

// Some upright tategaki fonts are embedded as individually positioned horizontal
// glyphs. PDF.js marks each of those glyphs as its own line.
function positionedColumnGlyphs(items: PdfRawTextItem[]): Set<number> {
  const glyphs = new Set<number>();
  let run: number[] = [];
  let previous: { x: number; y: number; size: number } | undefined;
  const finishColumn = () => {
    if (run.length >= 4) run.forEach(index => glyphs.add(index));
    run = [];
  };
  items.forEach((item, index) => {
    if (!item.str) return;
    const transform = item.transform;
    if (!transform || !JAPANESE_COLUMN_GLYPH_RE.test(item.str)) {
      finishColumn();
      previous = undefined;
      return;
    }
    const size = Math.hypot(transform[2], transform[3]);
    const x = transform[4];
    const y = transform[5];
    if (previous) {
      const typicalSize = Math.max(previous.size, size);
      const advance = previous.y - y;
      if (Math.abs(previous.x - x) > typicalSize * 0.35 ||
        advance < typicalSize * 0.55 || advance > typicalSize * 1.55) finishColumn();
    }
    run.push(index);
    previous = { x, y, size };
  });
  finishColumn();
  return glyphs;
}

export function groupPdfTextContent(
  items: PdfRawTextItem[],
  styles: Record<string, { vertical?: boolean; ascent?: number }> | undefined,
  pageWidthPt: number,
  pageHeightPt: number,
  sidewaysColumns = false,
): {
  groups: PdfTextGroup[];
  spanMetaByItemIndex: Map<number, PdfTextSpanMeta>;
  nonWhitespaceLength: number;
} {
  const safeW = Math.max(1, pageWidthPt || 595);
  const safeH = Math.max(1, pageHeightPt || 842);
  const groups: PdfTextGroup[] = [];
  const spanMetaByItemIndex = new Map<number, PdfTextSpanMeta>();
  const columnGlyphs = positionedColumnGlyphs(items);

  let nonWhitespaceLength = 0;

  let currentGroup: PdfTextGroup | null = null;
  let prevX = 0;
  let prevYBottom = 0;
  let prevEndX = 0;
  let prevFontH = 12;
  let prevHasEOL = false;

  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (typeof item.str !== 'string') continue;
    const text = item.str;
    nonWhitespaceLength += text.replace(/\s+/g, '').length;
    if (text.length === 0) continue;

    const tr = Array.isArray(item.transform) && item.transform.length >= 6 ? item.transform : [1, 0, 0, 1, 0, 0];
    const fontHeightPt = Math.max(
      2,
      (typeof item.height === 'number' && item.height > 0 ? item.height : 0) ||
        Math.hypot(tr[2], tr[3]) ||
        Math.hypot(tr[0], tr[1]) ||
        12,
    );
    const xPt = tr[4];
    const yBottomPt = tr[5];
    const styleVertical = Boolean(item.fontName && styles?.[item.fontName]?.vertical);
    const rotatedVertical = Math.abs(tr[1]) > Math.abs(tr[0]) * 1.5;
    const isVertSpan = styleVertical || rotatedVertical || columnGlyphs.has(i) ||
      (sidewaysColumns && Array.from(text.trim()).length === 1);

    const rawW = typeof item.width === 'number' && item.width > 0 ? item.width : 0;
    const fixedGlyph = isVertSpan && !styleVertical && !rotatedVertical && Array.from(text.trim()).length === 1;
    const widthPt = isVertSpan ? fontHeightPt : Math.max(fontHeightPt * 0.35, rawW);
    const heightPt = isVertSpan ? Math.max(fontHeightPt, rawW || fontHeightPt) : fontHeightPt;

    const ascent = fixedGlyph && item.fontName ? styles?.[item.fontName]?.ascent : undefined;
    const yTopPt = clamp(safeH - yBottomPt - heightPt * (ascent ?? 0.85), 0, Math.max(0, safeH - heightPt * 0.2));
    const xPct = clamp((xPt / safeW) * 100, 0, 100);
    const yPct = clamp((yTopPt / safeH) * 100, 0, 100);
    const widthPct = clamp((widthPt / safeW) * 100, 0.2, 100);
    const heightPct = clamp((heightPt / safeH) * 100, 0.2, 100);

    let sameGroup = false;
    let insertSpace = false;

    if (currentGroup && (!prevHasEOL || (currentGroup.vertical && isVertSpan))) {
      const refFontH = Math.max(prevFontH, fontHeightPt);
      const isColStepDown =
        Math.abs(xPt - prevX) <= refFontH * 0.6 &&
        prevYBottom - yBottomPt > refFontH * 0.25 &&
        // A full blank cell separates speaker labels from dialogue.
        prevYBottom - yBottomPt < refFontH * (sidewaysColumns ? 1.65 : 3.0);

      if (currentGroup.vertical || isVertSpan || (isColStepDown && text.trim().length <= 2 && currentGroup.spans[currentGroup.spans.length - 1].text.trim().length <= 2)) {
        if (isColStepDown) {
          sameGroup = true;
          currentGroup.vertical = true;
        }
      } else {
        const dy = Math.abs(yBottomPt - prevYBottom);
        const dx = xPt - prevEndX;
        if (dy <= refFontH * 0.55 && dx >= -refFontH * 1.5 && dx <= safeW * 0.35) {
          sameGroup = true;
          const prevText = currentGroup.text;
          if (
            dx > refFontH * 0.25 &&
            ASCII_WORD_END_RE.test(prevText) &&
            ASCII_WORD_START_RE.test(text)
          ) {
            insertSpace = true;
          }
        }
      }
    }

    if (!sameGroup) {
      currentGroup = {
        groupIndex: groups.length,
        text: '',
        vertical: isVertSpan,
        spans: [],
      };
      groups.push(currentGroup);
    }

    if (insertSpace) {
      currentGroup!.text += ' ';
    }

    const startOffset = currentGroup!.text.length;
    currentGroup!.text += text;
    const endOffset = currentGroup!.text.length;

    const meta: PdfTextSpanMeta = {
      itemIndex: i,
      text,
      xPct,
      yPct,
      widthPct,
      heightPct,
      vertical: currentGroup!.vertical,
      fontHeightPt,
      groupIndex: currentGroup!.groupIndex,
      startOffset,
      endOffset,
      ...(fixedGlyph ? { fixedGlyph: true } : {}),
    };

    currentGroup!.spans.push(meta);
    spanMetaByItemIndex.set(i, meta);

    prevX = xPt;
    prevYBottom = yBottomPt;
    prevEndX = xPt + widthPt;
    prevFontH = fontHeightPt;
    prevHasEOL = Boolean(item.hasEOL);
  }

  return { groups, spanMetaByItemIndex, nonWhitespaceLength };
}

export interface PdfRubyOverlayToken {
  surface: string;
  ruby: string;
  xPct: number;
  yPct: number;
  widthPct: number;
  heightPct: number;
  fontHeightPt: number;
  vertical: boolean;
}

const PDF_JAPANESE_SPACE_RE = /([\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}々〆〇])[ \t]+(?=[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}々〆〇])/gu;

export function pdfTextForAnnotation(source: string): { text: string; sourceOffsets: number[] } {
  let text = '';
  let cursor = 0;
  const sourceOffsets: number[] = [];
  for (const match of source.matchAll(PDF_JAPANESE_SPACE_RE)) {
    const end = match.index + match[1].length;
    text += source.slice(cursor, end);
    for (let i = cursor; i < end; i++) sourceOffsets.push(i);
    cursor = match.index + match[0].length;
  }
  text += source.slice(cursor);
  for (let i = cursor; i < source.length; i++) sourceOffsets.push(i);
  return { text: text.replace(/[\r\n]/g, ' '), sourceOffsets };
}

export function alignPdfTextToInk(groups: readonly PdfTextGroup[], pixels?: ImageData): void {
  for (const group of groups) {
    const { vertical } = group;
    for (const span of group.spans) {
      if (span.fixedGlyph) continue;
      const normalized = pdfTextForAnnotation(span.text);
      const text = normalized.text.trim();
      if (!text) continue;
      const trimmedStart = normalized.text.length - normalized.text.trimStart().length;
      const expected = approximateOcrGlyphEdges(text, vertical);
      const measured = pixels && measureGlyphLayout(pixels, { pageWidth: 100, pageHeight: 100 }, {
        text, vertical, x: span.sourceInline?.start ?? span.xPct, y: span.yPct,
        width: span.sourceInline?.size ?? span.widthPct, height: span.heightPct,
      })?.glyphEdges;
      // Quiet punctuation at either end can make an otherwise correctly placed PDF span look too short.
      const maxInset = 0.55 / Math.max(1, expected.length - 1);
      const edges = measured && (!span.sourceInline ||
        (measured[0] <= maxInset && 1 - measured[measured.length - 1] <= maxInset)) ? measured : expected;
      const boundaries: number[] = [];
      let offset = trimmedStart;
      let glyphIndex = 0;
      for (const glyph of text) {
        const originalOffset = normalized.sourceOffsets[offset];
        const start = edges[glyphIndex];
        const width = edges[glyphIndex + 1] - start;
        while (boundaries.length < originalOffset) boundaries.push(start);
        for (let i = 0; i < glyph.length; i++) boundaries.push(start + width * i / glyph.length);
        glyphIndex++;
        offset += glyph.length;
      }
      while (boundaries.length <= span.text.length) boundaries.push(edges[glyphIndex]);
      span.inlineGlyphEdges = boundaries;
    }
  }
}

export function computePdfRubyOverlays(
  group: PdfTextGroup,
  line: ScriptLine | undefined,
): PdfRubyOverlayToken[] {
  if (!line || !line.tokens.length || !group.spans.length) return [];
  const { text, sourceOffsets } = pdfTextForAnnotation(group.text);
  const annotated = line.tokens.map(token => token.surface).join('');
  if (annotated !== text && annotated !== text.trim()) return [];
  const overlays: PdfRubyOverlayToken[] = [];
  let offset = annotated === text ? 0 : text.length - text.trimStart().length;

  for (const token of line.tokens) {
    const len = token.surface.length;
    const start = sourceOffsets[offset];
    offset += len;

    if (!token.hasKanji || !token.ruby || len === 0) continue;
    const end = sourceOffsets[offset - 1] + 1;

    let minX = Number.POSITIVE_INFINITY;
    let minY = Number.POSITIVE_INFINITY;
    let maxX = Number.NEGATIVE_INFINITY;
    let maxY = Number.NEGATIVE_INFINITY;
    let fontHeightPt = 12;
    let matchedAny = false;

    for (const span of group.spans) {
      const overlapStart = Math.max(start, span.startOffset);
      const overlapEnd = Math.min(end, span.endOffset);
      if (overlapEnd <= overlapStart) continue;

      const spanLen = Math.max(1, span.endOffset - span.startOffset);
      const from = overlapStart - span.startOffset;
      const to = overlapEnd - span.startOffset;
      const fracStart = span.inlineGlyphEdges?.[from] ?? from / spanLen;
      const fracEnd = span.inlineGlyphEdges?.[to] ?? to / spanLen;

      let sx = span.xPct;
      let sy = span.yPct;
      let sw = span.widthPct;
      let sh = span.heightPct;

      if (group.vertical) {
        sy = span.yPct + span.heightPct * fracStart;
        sh = Math.max(0.2, span.heightPct * (fracEnd - fracStart));
      } else {
        const { start: inlineStart, size: inlineSize } = span.sourceInline ?? { start: span.xPct, size: span.widthPct };
        sx = inlineStart + inlineSize * fracStart;
        sw = Math.max(0.2, inlineSize * (fracEnd - fracStart));
      }

      minX = Math.min(minX, sx);
      minY = Math.min(minY, sy);
      maxX = Math.max(maxX, sx + sw);
      maxY = Math.max(maxY, sy + sh);
      fontHeightPt = span.fontHeightPt;
      matchedAny = true;
    }

    if (!matchedAny) continue;

    overlays.push({
      surface: token.surface,
      ruby: token.ruby,
      xPct: minX,
      yPct: minY,
      widthPct: Math.max(0.2, maxX - minX),
      heightPct: Math.max(0.2, maxY - minY),
      fontHeightPt,
      vertical: group.vertical,
    });
  }

  return overlays;
}

export interface PdfRubyPlacement extends PdfRubyOverlayToken {
  inlineCenterPct: number;
  inlineRoomPct: number;
  crossAnchorPct: number;
  crossRoomPct: number;
}

// Use the same fractions of a glyph at every zoom. Fixed pixel gaps and
// minimum font sizes would remove entire columns at phone scale.
export function pdfRubySize(placement: PdfRubyPlacement, metrics: PdfPageLayoutMetrics, readingWidthEm: number) {
  const { vertical, fontHeightPt, crossRoomPct, inlineRoomPct } = placement;
  const inline = inlineRoomPct * (vertical ? metrics.cssHeight : metrics.cssWidth) / 100;
  const cross = crossRoomPct * (vertical ? metrics.cssWidth : metrics.cssHeight) / 100;
  const em = fontHeightPt * metrics.scale;
  const gap = Math.min(em * 0.04, cross * 0.06);
  const size = Math.min(22, em * 0.6, cross - 2 * gap, inline * 0.96 / readingWidthEm);
  return { size, gap };
}

// Cross coordinates increase towards the reading: upwards in horizontal text
// and rightwards in vertical text.
function rubyAxes(box: Pick<PdfTextSpanMeta, 'xPct' | 'yPct' | 'widthPct' | 'heightPct'>, vertical: boolean) {
  return vertical
    ? { start: box.yPct, end: box.yPct + box.heightPct, near: box.xPct + box.widthPct, far: box.xPct }
    : { start: box.xPct, end: box.xPct + box.widthPct, near: -box.yPct, far: -box.yPct - box.heightPct };
}

export function layoutPdfRubyPage(groups: PdfTextGroup[], lines: ScriptLine[]): PdfRubyPlacement[] {
  const occupied = groups.flatMap(group => group.spans.filter(span => span.text.trim()));
  const axes = {
    horizontal: occupied.map(span => ({ groupIndex: span.groupIndex, ...rubyAxes(span, false) })),
    vertical: occupied.map(span => ({ groupIndex: span.groupIndex, ...rubyAxes(span, true) })),
  };
  return groups.flatMap((group, groupIndex) => {
    const vertical = group.vertical;
    const bounds = group.spans.filter(span => span.text.trim()).map(span => {
      const axes = rubyAxes(span, vertical);
      if (!span.sourceInline) return axes;
      return { ...axes, start: span.sourceInline.start, end: span.sourceInline.start + span.sourceInline.size };
    });
    if (!bounds.length) return [];
    const lineStart = Math.min(...bounds.map(box => box.start));
    const lineEnd = Math.max(...bounds.map(box => box.end));
    const readings = computePdfRubyOverlays(group, lines[groupIndex]).map(overlay => {
      const { start, end, near, far } = rubyAxes(overlay, vertical);
      return { overlay, start, end, near, far, center: (start + end) / 2 };
    }).sort((a, b) => a.center - b.center);

    return readings.flatMap(({ overlay, start, end, near, far, center }, index) => {
      // A vertical label may be a single isolated glyph. Let its reading
      // extend into blank cells, stopping halfway to the next label.
      let inlineRoomPct = Math.min(
        (end - start) * (vertical ? 2 : 1.6),
        2 * (center - (vertical ? 0 : lineStart)),
        2 * ((vertical ? 100 : lineEnd) - center),
        center - (readings[index - 1]?.center ?? -Infinity),
        (readings[index + 1]?.center ?? Infinity) - center,
      );
      // A small inset accounts for the font's side bearings above and below its ink.
      const inset = vertical ? 0.04 : 0.07;
      const crossAnchor = near - (near - far) * inset;
      let limit = vertical ? 100 : 0;
      const inlineStart = center - inlineRoomPct / 2;
      const inlineEnd = center + inlineRoomPct / 2;
      for (const neighbor of vertical ? axes.vertical : axes.horizontal) {
        if (neighbor.groupIndex === group.groupIndex) continue;
        if (vertical && Math.abs(neighbor.near - near) < (near - far) * 0.35) {
          const distance = Math.max(neighbor.start - center, center - neighbor.end);
          if (distance > 0) inlineRoomPct = Math.min(inlineRoomPct, distance + (end - start) / 2);
          continue;
        }
        if (neighbor.near <= near || neighbor.start >= inlineEnd || neighbor.end <= inlineStart) continue;
        limit = Math.min(limit, neighbor.far + (neighbor.near - neighbor.far) * inset);
      }
      const crossRoomPct = limit - crossAnchor;
      if (crossRoomPct <= 0 || inlineRoomPct <= 0) return [];
      return [{ ...overlay, inlineCenterPct: center, inlineRoomPct, crossAnchorPct: vertical ? crossAnchor : -crossAnchor, crossRoomPct }];
    });
  });
}
