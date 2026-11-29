import type { ScriptLine } from './furigana';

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
  const containerW = Math.max(200, params.containerWidth || 800);
  const containerH = Math.max(240, params.containerHeight || 600);

  let rawScale = 1;
  if (params.zoomMode === 'fit-width') {
    const padding = containerW >= 768 ? 48 : 16;
    const availableW = Math.max(200, containerW - padding);
    const targetW = containerW >= 768 ? Math.min(availableW, 920) : availableW;
    rawScale = targetW / pageW;
  } else if (params.zoomMode === 'fit-page') {
    const availableW = Math.max(200, containerW - 24);
    const availableH = Math.max(240, containerH - 104);
    rawScale = Math.min(availableW / pageW, availableH / pageH);
  } else {
    rawScale = Number.isFinite(params.zoomMode) && params.zoomMode > 0 ? params.zoomMode : 1;
  }

  const scale = clamp(rawScale, MIN_PDF_SCALE, MAX_PDF_SCALE);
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
}

export interface PdfTextGroup {
  groupIndex: number;
  text: string;
  vertical: boolean;
  spans: PdfTextSpanMeta[];
}

const ASCII_WORD_END_RE = /[A-Za-z0-9]$/;
const ASCII_WORD_START_RE = /^[A-Za-z0-9]/;

export function groupPdfTextContent(
  items: PdfRawTextItem[],
  styles: Record<string, { vertical?: boolean }> | undefined,
  pageWidthPt: number,
  pageHeightPt: number,
): {
  groups: PdfTextGroup[];
  spanMetaByItemIndex: Map<number, PdfTextSpanMeta>;
  nonWhitespaceLength: number;
} {
  const safeW = Math.max(1, pageWidthPt || 595);
  const safeH = Math.max(1, pageHeightPt || 842);
  const groups: PdfTextGroup[] = [];
  const spanMetaByItemIndex = new Map<number, PdfTextSpanMeta>();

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
    const isVertSpan = styleVertical || rotatedVertical;

    const rawW = typeof item.width === 'number' && item.width > 0 ? item.width : 0;
    const widthPt = isVertSpan ? Math.max(fontHeightPt, rawW || fontHeightPt) : Math.max(fontHeightPt * 0.35, rawW);
    const heightPt = isVertSpan ? Math.max(fontHeightPt, rawW || fontHeightPt) : fontHeightPt;

    const yTopPt = clamp(safeH - yBottomPt - heightPt * 0.85, 0, Math.max(0, safeH - heightPt * 0.2));
    const xPct = clamp((xPt / safeW) * 100, 0, 100);
    const yPct = clamp((yTopPt / safeH) * 100, 0, 100);
    const widthPct = clamp((widthPt / safeW) * 100, 0.2, 100);
    const heightPct = clamp((heightPt / safeH) * 100, 0.2, 100);

    let sameGroup = false;
    let insertSpace = false;

    if (currentGroup && !prevHasEOL) {
      const refFontH = Math.max(prevFontH, fontHeightPt);
      const isColStepDown =
        Math.abs(xPt - prevX) <= refFontH * 0.6 &&
        prevYBottom - yBottomPt > refFontH * 0.25 &&
        prevYBottom - yBottomPt < refFontH * 3.0;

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

export function computePdfRubyOverlays(
  group: PdfTextGroup,
  line: ScriptLine | undefined,
): PdfRubyOverlayToken[] {
  if (!line || !line.tokens.length || !group.spans.length) return [];
  const overlays: PdfRubyOverlayToken[] = [];
  let offset = 0;

  for (const token of line.tokens) {
    const start = offset;
    const len = token.surface.length;
    const end = start + len;
    offset = end;

    if (!token.hasKanji || !token.ruby || len === 0) continue;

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
      const fracStart = (overlapStart - span.startOffset) / spanLen;
      const fracEnd = (overlapEnd - span.startOffset) / spanLen;

      let sx = span.xPct;
      let sy = span.yPct;
      let sw = span.widthPct;
      let sh = span.heightPct;

      if (group.vertical) {
        sy = span.yPct + span.heightPct * fracStart;
        sh = Math.max(0.2, span.heightPct * (fracEnd - fracStart));
      } else {
        sx = span.xPct + span.widthPct * fracStart;
        sw = Math.max(0.2, span.widthPct * (fracEnd - fracStart));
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
