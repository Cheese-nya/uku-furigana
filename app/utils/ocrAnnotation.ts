import { formatRuby, KANJI_READINGS, katakanaToHiragana, type RubyType, type ScriptLine } from './furigana';
import { asciiJoin, HEADING_PATTERN_RE, PARA_END_RE, PARA_START_RE } from './japaneseLayoutText';
import type { OcrRawBox } from './ocrTypes';

const KANJI_OR_ITER_RE = /[\p{Script=Han}々〆ヵヶ]/u;

export interface Paragraph {
  text: string;
  spans: { line: number; start: number; end: number; utf16Start: number }[];
  length: number;
}

export interface ProjectedOcrWord {
  begin: number;
  end: number;
  reading: string;
  fullSurface: string;
  fullReading: string;
  groupId: string;
  isCrossLine: boolean;
  paragraphIndex: number;
  paragraphStart: number;
  paragraphEnd: number;
}

export interface CrossLineLookupHint {
  begin: number;
  end: number;
  fullSurface: string;
  fullReading: string;
  paragraphStart: number;
  paragraphEnd: number;
}

function alignedBodyLines(a: OcrRawBox, b: OcrRawBox) {
  if (a.vertical !== b.vertical) return false;
  const vertical = a.vertical;
  const thickness = vertical ? a.width : a.height;
  const other = vertical ? b.width : b.height;
  const em = Math.min(thickness, other);
  if (em <= 0 || Math.max(thickness, other) > em * 1.32) return false;
  const step = vertical ? a.x - b.x : b.y - a.y;
  const margin = vertical ? b.y - a.y : b.x - a.x;
  return step >= em * 0.6 && step <= em * 2.8 && Math.abs(margin) < em * 0.8;
}

export function ocrBodyLines(boxes: readonly OcrRawBox[]) {
  // Sparse scans sometimes classify every row of normal prose as a title. Recover only
  // uniform runs with sentence-ending evidence, without borrowing context from an isolated heading.
  const body = boxes.map(box => box.role === 'main' || box.role === 'unknown');
  for (let first = 0; first < boxes.length;) {
    let end = first + 1;
    while (
      end < boxes.length &&
      alignedBodyLines(boxes[end - 1], boxes[end]) &&
      (body[end - 1] || boxes[end - 1].role === 'title') &&
      (body[end] || boxes[end].role === 'title')
    ) {
      end += 1;
    }
    if (
      end - first >= 3 &&
      boxes.slice(first, end).filter(box => box.role === 'title').length >= 2 &&
      boxes.slice(first, end).filter(box => PARA_END_RE.test(box.text.trimEnd())).length >= 2
    ) {
      body.fill(true, first, end);
    }
    first = end;
  }
  return body;
}

/** Ranges use Unicode code points, the unit used by the cached glyph geometry. */
export function ocrAnnotationParagraphs(boxes: readonly OcrRawBox[]) {
  const paragraphs: Paragraph[] = [];
  const body = ocrBodyLines(boxes);
  boxes.forEach((box, line) => {
    const text = box.text.trim().replace(/[\r\n]/g, ' ');
    if (!text) return;
    let paragraph = paragraphs.at(-1);
    const prev = boxes[line - 1];
    if (
      !paragraph ||
      !prev ||
      !body[line] ||
      !body[line - 1] ||
      !alignedBodyLines(prev, box) ||
      PARA_START_RE.test(box.text) ||
      PARA_END_RE.test(prev.text.trimEnd()) ||
      HEADING_PATTERN_RE.test(prev.text.trim()) ||
      HEADING_PATTERN_RE.test(text)
    ) {
      paragraph = { text: '', length: 0, spans: [] };
      paragraphs.push(paragraph);
    }
    const separator = asciiJoin(paragraph.text.slice(-1), text[0]);
    const start = paragraph.length + separator.length;
    paragraph.length = start + Array.from(text).length;
    paragraph.spans.push({ line, start, end: paragraph.length, utf16Start: paragraph.text.length + separator.length });
    paragraph.text += separator + text;
  });
  return paragraphs;
}

interface KanjiReadingPart {
  /** Glyph offset relative to token start. */
  offset: number;
  length: number;
  reading: string;
}

/**
 * Split a token reading into per-kanji mono-ruby units ONLY when every kanji has a reliable,
 * unambiguous single-kanji partition in `KANJI_READINGS` matching the exact token reading.
 * Jukujikun like `今日 (きょう)` and compounds like `図書館 (としょかん)` stay as whole-word group ruby.
 */
function decomposeTokenToMonoRuby(
  surface: string,
  reading: string,
  rubyType: RubyType,
): KanjiReadingPart[] | null {
  if (rubyType === 'romaji') return null;
  const glyphs = Array.from(surface);
  const hiraReading = katakanaToHiragana(reading);
  if (!glyphs.length || !hiraReading) return null;

  // Strip literal kana prefix/suffix first (usually already separated by parseCompoundToTokens,
  // but also covers external/test tokens).
  let prefixLen = 0;
  let suffixLen = 0;
  let rStart = 0;
  let rEnd = hiraReading.length;
  while (prefixLen < glyphs.length && !KANJI_OR_ITER_RE.test(glyphs[prefixLen])) {
    const lit = katakanaToHiragana(glyphs[prefixLen]);
    if (!hiraReading.startsWith(lit, rStart)) return null;
    prefixLen += 1;
    rStart += lit.length;
  }
  while (suffixLen < glyphs.length - prefixLen && !KANJI_OR_ITER_RE.test(glyphs[glyphs.length - 1 - suffixLen])) {
    const lit = katakanaToHiragana(glyphs[glyphs.length - 1 - suffixLen]);
    if (!hiraReading.slice(0, rEnd).endsWith(lit)) return null;
    suffixLen += 1;
    rEnd -= lit.length;
  }

  const coreStart = prefixLen;
  const coreEnd = glyphs.length - suffixLen;
  if (coreStart >= coreEnd) return null;
  const coreHira = hiraReading.slice(rStart, rEnd);
  if (!coreHira) return null;

  const coreGlyphs = glyphs.slice(coreStart, coreEnd);
  if (coreGlyphs.every(g => KANJI_OR_ITER_RE.test(g))) {
    if (coreGlyphs.length === 1) {
      return [{ offset: coreStart, length: 1, reading: formatRuby(coreHira, rubyType) }];
    }
    const parts: KanjiReadingPart[] = [];
    let cursor = 0;
    for (let i = 0; i < coreGlyphs.length; i += 1) {
      const r = KANJI_READINGS[coreGlyphs[i]];
      if (!r || !coreHira.startsWith(r, cursor)) return null;
      parts.push({ offset: coreStart + i, length: 1, reading: formatRuby(r, rubyType) });
      cursor += r.length;
    }
    if (cursor === coreHira.length) return parts;
  }
  return null;
}

function hasAllKanjiCovered(line: number, begin: number, end: number, glyphs: string[], covered?: ReadonlyArray<Set<number>>) {
  const set = covered?.[line];
  if (!set || set.size === 0) return false;
  let kanjiCount = 0;
  let coveredCount = 0;
  for (let i = begin; i < end; i += 1) {
    if (!KANJI_OR_ITER_RE.test(glyphs[i] ?? '')) continue;
    kanjiCount += 1;
    if (set.has(i)) coveredCount += 1;
  }
  if (kanjiCount === 0) return false;
  return coveredCount === kanjiCount || coveredCount / kanjiCount >= 0.5;
}

export function projectOcrReadingsWithHints(
  paragraphs: Paragraph[],
  lines: ScriptLine[],
  count: number,
  rubyType: RubyType = 'hiragana',
  coveredKanjiByLine?: ReadonlyArray<Set<number>>,
): {
  wordsByLine: ProjectedOcrWord[][];
  lookupHintsByLine: CrossLineLookupHint[][];
} {
  const wordsByLine = Array.from({ length: count }, () => [] as ProjectedOcrWord[]);
  const lookupHintsByLine = Array.from({ length: count }, () => [] as CrossLineLookupHint[]);
  let groupCounter = 0;

  paragraphs.forEach((paragraph, paragraphIndex) => {
    const tokens = lines[paragraphIndex]?.tokens;
    if (!tokens || tokens.map(token => token.surface).join('') !== paragraph.text) return;
    let offset = 0;
    let spanIndex = 0;
    for (const token of tokens) {
      const start = offset;
      const tokenGlyphs = Array.from(token.surface);
      offset += tokenGlyphs.length;
      while (spanIndex < paragraph.spans.length && paragraph.spans[spanIndex].end <= start) spanIndex += 1;
      const span = paragraph.spans[spanIndex];
      if (!span || !token.ruby || start < span.start || start >= span.end) continue;

      const groupId = `g${++groupCounter}`;
      const fullSurface = token.word?.surface ?? token.surface;
      const fullReading = token.word?.reading ?? token.ruby;

      if (offset > span.end) {
        // Cross-line token!
        const pieces: Array<{ line: number; begin: number; end: number; surface: string; kanjiCount: number }> = [];
        for (let i = spanIndex; i < paragraph.spans.length && paragraph.spans[i].start < offset; i += 1) {
          const piece = paragraph.spans[i];
          const from = Math.max(piece.start, start);
          const to = Math.min(piece.end, offset);
          const pieceGlyphs = tokenGlyphs.slice(from - start, to - start);
          const surface = pieceGlyphs.join('');
          const kanjiCount = pieceGlyphs.filter(ch => KANJI_OR_ITER_RE.test(ch)).length;
          pieces.push({ line: piece.line, begin: from - piece.start, end: to - piece.start, surface, kanjiCount });
        }

        const splitFragments = pieces.map(p => {
          const reading = KANJI_READINGS[p.surface];
          return reading ? { ...p, reading: formatRuby(reading, rubyType) } : null;
        });

        if (
          splitFragments.every((f): f is NonNullable<typeof f> => f !== null) &&
          splitFragments.map(f => f.reading).join('') === token.ruby
        ) {
          for (const frag of splitFragments) {
            const lineGlyphs = Array(frag.end).fill('');
            for (let k = frag.begin; k < frag.end; k += 1) {
              lineGlyphs[k] = Array.from(frag.surface)[k - frag.begin] ?? '';
            }
            if (!hasAllKanjiCovered(frag.line, frag.begin, frag.end, lineGlyphs, coveredKanjiByLine)) {
              wordsByLine[frag.line].push({
                begin: frag.begin,
                end: frag.end,
                reading: frag.reading,
                fullSurface,
                fullReading,
                groupId,
                isCrossLine: true,
                paragraphIndex,
                paragraphStart: start,
                paragraphEnd: offset,
              });
            }
            lookupHintsByLine[frag.line].push({
              begin: frag.begin,
              end: frag.end,
              fullSurface,
              fullReading,
              paragraphStart: start,
              paragraphEnd: offset,
            });
          }
          continue;
        }

        // Indivisible cross-line word: place full reading on the piece with the most kanji (tie -> first),
        // and attach lookup hints to all pieces so tapping any half reveals the complete reading.
        let primaryIdx = 0;
        for (let i = 1; i < pieces.length; i += 1) {
          if (pieces[i].kanjiCount > pieces[primaryIdx].kanjiCount) primaryIdx = i;
        }
        pieces.forEach((piece, idx) => {
          lookupHintsByLine[piece.line].push({
            begin: piece.begin,
            end: piece.end,
            fullSurface,
            fullReading,
            paragraphStart: start,
            paragraphEnd: offset,
          });
          if (idx === primaryIdx) {
            const pieceGlyphs = Array(piece.end).fill('');
            for (let k = piece.begin; k < piece.end; k += 1) {
              pieceGlyphs[k] = Array.from(piece.surface)[k - piece.begin] ?? '';
            }
            if (!hasAllKanjiCovered(piece.line, piece.begin, piece.end, pieceGlyphs, coveredKanjiByLine)) {
              wordsByLine[piece.line].push({
                begin: piece.begin,
                end: piece.end,
                reading: token.ruby!,
                fullSurface,
                fullReading,
                groupId,
                isCrossLine: true,
                paragraphIndex,
                paragraphStart: start,
                paragraphEnd: offset,
              });
            }
          }
        });
        continue;
      }

      const lineBegin = start - span.start;
      const lineEnd = Math.min(offset, span.end) - span.start;
      const lineGlyphs = Array(lineEnd).fill('');
      for (let k = 0; k < tokenGlyphs.length && lineBegin + k < lineEnd; k += 1) {
        lineGlyphs[lineBegin + k] = tokenGlyphs[k];
      }

      const monoParts = decomposeTokenToMonoRuby(token.surface, token.ruby, rubyType);
      if (monoParts && monoParts.length > 0) {
        for (const part of monoParts) {
          const pBegin = lineBegin + part.offset;
          const pEnd = pBegin + part.length;
          if (hasAllKanjiCovered(span.line, pBegin, pEnd, lineGlyphs, coveredKanjiByLine)) continue;
          wordsByLine[span.line].push({
            begin: pBegin,
            end: pEnd,
            reading: part.reading,
            fullSurface,
            fullReading,
            groupId,
            isCrossLine: false,
            paragraphIndex,
            paragraphStart: start,
            paragraphEnd: offset,
          });
        }
        continue;
      }

      if (hasAllKanjiCovered(span.line, lineBegin, lineEnd, lineGlyphs, coveredKanjiByLine)) continue;
      wordsByLine[span.line].push({
        begin: lineBegin,
        end: lineEnd,
        reading: token.ruby,
        fullSurface,
        fullReading,
        groupId,
        isCrossLine: false,
        paragraphIndex,
        paragraphStart: start,
        paragraphEnd: offset,
      });
    }
  });

  return { wordsByLine, lookupHintsByLine };
}

export function projectOcrReadings(
  paragraphs: Paragraph[],
  lines: ScriptLine[],
  count: number,
  rubyType: RubyType = 'hiragana',
  coveredKanjiByLine?: ReadonlyArray<Set<number>>,
): ProjectedOcrWord[][] {
  return projectOcrReadingsWithHints(paragraphs, lines, count, rubyType, coveredKanjiByLine).wordsByLine;
}
