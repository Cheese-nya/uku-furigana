import type { BookChapter } from './libraryDatabase';
import type { EpubSpineItem, EpubTocTarget } from './epubPackage';

export interface EpubSpineRange {
  spineIndex: number;
  zipPath: string;
  startLine: number;
  endLine: number;
  chapterIndex: number;
}

export function buildEpubSpineRanges(
  spine: EpubSpineItem[],
  toc: EpubTocTarget[],
  chapters: BookChapter[],
  totalLines: number,
): EpubSpineRange[] {
  if (spine.length === 0) return [];
  const safeTotal = Math.max(1, totalLines);
  const lastLine = safeTotal - 1;

  // Map each spine item to an anchor line from TOC/chapters if possible
  const spineStartFromToc = new Map<number, { startLine: number; chapterIndex: number }>();

  for (let tIdx = 0; tIdx < toc.length; tIdx += 1) {
    const target = toc[tIdx];
    if (target.spineIndex < 0 || spineStartFromToc.has(target.spineIndex)) continue;
    // Match chapter by index or title
    let matchedChapIdx = chapters.findIndex(c => c.title.trim() === target.title.trim());
    if (matchedChapIdx < 0 && tIdx < chapters.length) {
      matchedChapIdx = tIdx;
    }
    if (matchedChapIdx >= 0) {
      spineStartFromToc.set(target.spineIndex, {
        startLine: Math.max(0, Math.min(lastLine, chapters[matchedChapIdx].startLine)),
        chapterIndex: matchedChapIdx,
      });
    }
  }

  // Fill remaining spine items monotonically using interpolation
  const anchors: Array<{ spineIndex: number; startLine: number; chapterIndex: number }> = [];
  for (let i = 0; i < spine.length; i += 1) {
    const hit = spineStartFromToc.get(i);
    if (hit) {
      anchors.push({ spineIndex: i, startLine: hit.startLine, chapterIndex: hit.chapterIndex });
    }
  }

  const starts = new Array<number>(spine.length);
  const chapIndices = new Array<number>(spine.length);

  if (anchors.length === 0) {
    for (let i = 0; i < spine.length; i += 1) {
      starts[i] = spine.length === 1 ? 0 : Math.round((i / spine.length) * lastLine);
      chapIndices[i] = chapters.length > 0 ? Math.min(chapters.length - 1, Math.floor((i / spine.length) * chapters.length)) : 0;
    }
  } else {
    for (let i = 0; i < spine.length; i += 1) {
      const exact = spineStartFromToc.get(i);
      if (exact) {
        starts[i] = exact.startLine;
        chapIndices[i] = exact.chapterIndex;
        continue;
      }
      // Find surrounding anchors
      let prevAnchor: { spineIndex: number; startLine: number; chapterIndex: number } | null = null;
      let nextAnchor: { spineIndex: number; startLine: number; chapterIndex: number } | null = null;
      for (const a of anchors) {
        if (a.spineIndex < i) prevAnchor = a;
        else if (a.spineIndex > i && !nextAnchor) nextAnchor = a;
      }
      if (!prevAnchor && nextAnchor) {
        starts[i] = Math.round((i / Math.max(1, nextAnchor.spineIndex)) * nextAnchor.startLine);
        chapIndices[i] = 0;
      } else if (prevAnchor && !nextAnchor) {
        const span = Math.max(1, spine.length - prevAnchor.spineIndex);
        const step = (i - prevAnchor.spineIndex) / span;
        starts[i] = Math.round(prevAnchor.startLine + step * (lastLine - prevAnchor.startLine));
        chapIndices[i] = prevAnchor.chapterIndex;
      } else if (prevAnchor && nextAnchor) {
        const span = Math.max(1, nextAnchor.spineIndex - prevAnchor.spineIndex);
        const step = (i - prevAnchor.spineIndex) / span;
        starts[i] = Math.round(prevAnchor.startLine + step * (nextAnchor.startLine - prevAnchor.startLine));
        chapIndices[i] = prevAnchor.chapterIndex;
      } else {
        starts[i] = 0;
        chapIndices[i] = 0;
      }
    }
  }

  // Ensure monotonic non-decreasing starts
  for (let i = 1; i < starts.length; i += 1) {
    if (starts[i] < starts[i - 1]) starts[i] = starts[i - 1];
  }

  return spine.map((item, i) => {
    const startLine = starts[i];
    const nextStart = i + 1 < spine.length ? starts[i + 1] : lastLine + 1;
    const endLine = Math.max(startLine, Math.min(lastLine, nextStart - 1));
    return {
      spineIndex: item.index,
      zipPath: item.zipPath,
      startLine,
      endLine,
      chapterIndex: chapIndices[i],
    };
  });
}

export function spineForLine(
  ranges: EpubSpineRange[],
  lineIndex: number,
): { spineIndex: number; scrollRatio: number } {
  if (ranges.length === 0) return { spineIndex: 0, scrollRatio: 0 };
  const target = Number.isFinite(lineIndex) ? Math.max(0, lineIndex) : 0;

  let chosen = ranges[0];
  for (const range of ranges) {
    if (range.startLine <= target) chosen = range;
    else break;
  }

  const span = Math.max(1, chosen.endLine - chosen.startLine);
  const ratio = chosen.endLine > chosen.startLine
    ? Math.max(0, Math.min(1, (target - chosen.startLine) / span))
    : 0;
  return { spineIndex: chosen.spineIndex, scrollRatio: ratio };
}

export function lineForSpineScroll(
  ranges: EpubSpineRange[],
  spineIndex: number,
  scrollRatio: number,
): { lineIndex: number; chapterIndex: number } {
  const range = ranges[spineIndex] ?? ranges[0];
  if (!range) return { lineIndex: 0, chapterIndex: 0 };
  const clampedRatio = Number.isFinite(scrollRatio) ? Math.max(0, Math.min(1, scrollRatio)) : 0;
  const lineIndex = Math.round(range.startLine + clampedRatio * (range.endLine - range.startLine));
  return { lineIndex, chapterIndex: range.chapterIndex };
}

export function isBookmarkInSpine(
  bookmarkLineIndex: number,
  spineIndex: number,
  ranges: EpubSpineRange[],
): boolean {
  const range = ranges[spineIndex];
  if (!range) return false;
  if (ranges.length === 1) return true;
  return bookmarkLineIndex >= range.startLine && bookmarkLineIndex <= range.endLine;
}

export function computeIframeScrollMetrics(params: {
  verticalRtl: boolean;
  scrollLeft: number;
  scrollTop: number;
  scrollWidth: number;
  scrollHeight: number;
  clientWidth: number;
  clientHeight: number;
}): { position: number; max: number; ratio: number } {
  if (params.verticalRtl) {
    const max = Math.max(0, params.scrollWidth - params.clientWidth);
    const pos = Math.min(max, Math.max(0, Math.abs(params.scrollLeft)));
    const ratio = max > 0 ? pos / max : 0;
    return { position: pos, max, ratio };
  }
  const max = Math.max(0, params.scrollHeight - params.clientHeight);
  const pos = Math.min(max, Math.max(0, params.scrollTop));
  const ratio = max > 0 ? pos / max : 0;
  return { position: pos, max, ratio };
}

export function computePrePaginatedScale(params: {
  pageWidth: number;
  pageHeight: number;
  containerWidth: number;
  containerHeight: number;
}): number {
  const pw = Math.max(1, params.pageWidth || 800);
  const ph = Math.max(1, params.pageHeight || 1200);
  const cw = Math.max(120, params.containerWidth - 24);
  const ch = Math.max(160, params.containerHeight - 96);
  return Math.max(0.2, Math.min(2.5, Math.min(cw / pw, ch / ph)));
}
