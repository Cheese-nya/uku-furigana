import {
  ScannedPdfError,
  createPaintYielder,
  imageLine,
  type ImportOptions,
  type ImportProgress,
  type ImportWarning,
  type ImportedBook,
  type ImportedChapter,
  type ImportedBookImage,
  type OcrPageInput,
} from './bookAssets';
import { ImportError, toImportError, throwIfAborted } from './importErrors';
import {
  HEADING_PATTERN_RE,
  PAGE_NUMBER_RE,
  PARA_END_RE,
  PARA_START_RE,
  asciiJoin,
  bodyGlyphHeight,
  computeMedian,
  foldRadicals,
  glyphLength,
  runningHeadKey,
} from './japaneseLayoutText';
import { installPdfJsCompat } from './pdfjsCompat';
import {
  MAX_OCR_LONG_SIDE,
  MAX_OCR_SPREAD_LONG_SIDE,
  OCR_SPREAD_ASPECT_THRESHOLD,
  computeOcrTargetLongSide,
  encodeCanvasCover,
  extractOcrPageIllustrations,
  releaseCanvas,
  type OcrIllustrationHooks,
} from './imageImporter';
import type { PdfLayout } from './libraryDatabase';
import { reconstructOcrDocument, type OcrEmbeddedImage } from './ocrLayout';
import { recognizeCanvas, recognizeImportBatch } from './ocrService';
import { loadOcrSettings } from './ocrSettings';
import type { OcrFigureBox, OcrPageResult } from './ocrTypes';
import {
  defaultCoverEncoder,
  extractPageImages,
  hasInvisibleTranscript,
  hasUncoveredLargeRasterImage,
  type EncodedImage,
  type PdfImageExtractionOptions,
  type PdfImageItem,
  type PdfImagePageLike,
} from './pdfImageExtractor';
import { groupPdfTextContent, keepOcrOutsidePdfText, pdfItemsInViewport, pdfReadingRotation } from './pdfReaderUtils';
import { sanitizeText } from './textSanitize';

export interface PdfTextItem {
  str: string;
  transform: number[];
  width: number;
  height: number;
  hasEOL?: boolean;
  fontName?: string;
  type?: string;
  actualText?: string | null;
}

/** Only `vertical` is used: it marks the fonts of a vertically set (tategaki) PDF. */
export interface PdfTextStyleLike {
  vertical?: boolean;
}

export interface PdfTextContentLike {
  items: PdfTextItem[];
  styles?: Record<string, PdfTextStyleLike>;
}

export interface PdfViewportLike {
  rotation?: number;
  transform?: number[];
  width: number;
  height: number;
}

export interface PdfPageLike extends PdfImagePageLike {
  getTextContent(params?: { includeMarkedContent?: boolean }): Promise<PdfTextContentLike> | PdfTextContentLike;
  rotate?: number;
  /** Optional: fake loaders in tests only provide getTextContent, so a missing viewport skips the layout. */
  getViewport?(params: { scale: number; rotation?: number }): PdfViewportLike;
  /** Release the page's decoded images once its text and illustrations are extracted. */
  cleanup?(): void;
}

export interface PdfOutlineItem {
  title: string;
  dest: unknown;
  items?: PdfOutlineItem[];
}

export interface PdfMetadataLike {
  info?: {
    Title?: string;
    Author?: string;
    Subject?: string;
    Keywords?: string;
    CreationDate?: string;
    Language?: string;
  };
  metadata?: {
    get?(name: string): unknown;
    getAll?(): Record<string, unknown>;
  } | null;
}

export interface PdfDocumentLike {
  numPages: number;
  getPage(pageNumber: number): Promise<PdfPageLike> | PdfPageLike;
  getMetadata(): Promise<PdfMetadataLike> | PdfMetadataLike;
  getOutline(): Promise<PdfOutlineItem[] | null> | PdfOutlineItem[] | null;
  getPageIndex(ref: unknown): Promise<number> | number;
  getDestination(name: string): Promise<unknown[] | null> | unknown[] | null;
  getPageLabels?(): Promise<string[] | null> | string[] | null;
  destroy?(): Promise<void> | void;
}

export type PdfLoader =
  | PdfDocumentLike
  | ((data: ArrayBuffer) => Promise<PdfDocumentLike> | PdfDocumentLike);

export interface PdfImportedBook extends ImportedBook {
  /** Per-page OCR results collected during import so the reader cache can be seeded immediately. */
  ocrPages?: Array<{ pageKey: string; pageResult: OcrPageResult }>;
}

export interface PdfImportOptions extends ImportOptions, OcrIllustrationHooks {
  /** Test seam: render page 1 as a cover without a DOM canvas. */
  renderCover?: (page: PdfPageLike) => Promise<EncodedImage | null>;
  /** Test seam: render a PDF page for OCR without a DOM canvas. */
  renderOcrPage?: (
    page: PdfPageLike,
    maxLongSide: number,
  ) => Promise<{ width: number; height: number; canvas?: HTMLCanvasElement } | null>;
  /** Test seam: encode one pdf.js image object without a DOM canvas. */
  encodeImage?: (image: unknown) => Promise<EncodedImage | null>;
  /** Test seam: pdf.js OPS constants (the browser extractor loads them itself). */
  ops?: PdfImageExtractionOptions['ops'];
  /** Test seam: encode an OCR full-page illustration (`rect` omitted) or inline DEIM figure crop. */
  encodeOcrFigure?: (
    pageIndex: number,
    canvas: HTMLCanvasElement | undefined,
    rect?: OcrFigureBox,
  ) => Promise<EncodedImage | null>;
  /** Test seam: detect whether an OCR-rendered page canvas is blank. */
  isBlankOcrCanvas?: (canvas: HTMLCanvasElement) => boolean;
}

function trimAscii(text: string): string {
  return text.replace(/^[ \t\r\n\f]+|[ \t\r\n\f]+$/g, '');
}

function stripExtension(fileName: string): string {
  const base = fileName.replace(/^.*[/\\]/, '');
  const stripped = base.replace(/\.[^.]+$/, '').trim() || base;
  return /^(?:document|msf|primary|raw|image|video|audio|downloads?):\d+$/i.test(stripped) ? 'Untitled' : stripped;
}

/** Download-site tags in a file name are not part of the book title. */
const DOWNLOAD_SITE_TAG = /\s*\((?:[^()]*?(?:z-?lib(?:rary)?|1lib|libgen|annas-archive|b-ok)[^()]*)\)/gi;

function cleanDownloadTitle(value: string): string {
  const cleaned = value.replace(DOWNLOAD_SITE_TAG, '').replace(/\s{2,}/g, ' ').trim();
  return cleaned || value.trim();
}

function isLikelyFilePath(value: string): boolean {
  if (value.includes('/') || value.includes('\\')) return true;
  if (/^[A-Za-z]:/.test(value)) return true;
  if (/\.(?:pdf|docx?|txt|indd?|epub|rtf|odt)$/i.test(value)) return true;
  return false;
}

function report(options: ImportOptions, progress: ImportProgress): void {
  options.onProgress?.(progress);
}

async function defaultLoadPdf(data: ArrayBuffer, password?: string): Promise<PdfDocumentLike> {
  installPdfJsCompat();
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  // Copied next to the page by scripts/vendor-assets.mjs; relative, so a build served under a sub-path works too.
  let base: string;
  if (typeof window !== 'undefined' && window.location?.href) {
    base = new URL('./vendor/pdfjs/', window.location.href.split(/[?#]/)[0]).href;
  } else {
    const { pathToFileURL } = await import('node:url');
    const { join } = await import('node:path');
    base = `${pathToFileURL(join(process.cwd(), 'public', 'vendor', 'pdfjs')).href}/`;
  }
  pdfjs.GlobalWorkerOptions.workerSrc = `${base}pdf.worker.min.js`;
  const params: Record<string, unknown> = {
    data: new Uint8Array(data),
    cMapUrl: `${base}cmaps/`,
    standardFontDataUrl: `${base}standard_fonts/`,
    wasmUrl: `${base}wasm/`,
    cMapPacked: true,
    isEvalSupported: false,
  };
  if (password) params.password = password;
  const task = pdfjs.getDocument(params);
  return (await (task.promise ?? task)) as unknown as PdfDocumentLike;
}

interface VisualLine {
  pageIndex: number;
  text: string;
  x: number;
  y: number;
  height: number;
  /** Right edge of the line on the page, so the next item can be tested for continuing it. */
  endX?: number;
  rotated: boolean;
  /** A tategaki column rebuilt from the page, read down the column and right to left across columns. */
  vertical?: boolean;
}

interface HeadingLine {
  title: string;
  level: number;
}

function roundTenth(value: number): number {
  return Math.round(value * 10) / 10;
}

function positive(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

/** Scale-1 page geometry, or null when the loader exposes no usable viewport. */
function readPageSize(page: PdfPageLike, rotation?: number): PdfViewportLike | null {
  try {
    const viewport = page.getViewport?.({ scale: 1, rotation });
    if (!viewport) return null;
    return positive(viewport.width) && positive(viewport.height)
      ? { width: viewport.width, height: viewport.height, rotation: viewport.rotation, transform: viewport.transform }
      : null;
  } catch {
    return null;
  }
}

/**
 * Whether a page reads in tategaki columns. A page whose font pdf.js does not report as vertical
 * arrives as one single-character item per glyph; those glyphs step down a column, never right
 * along a row. A page pdf.js already reports column by column (a vertical font) steps left from
 * column to column at the top margin instead. A horizontal page does neither — its glyphs step
 * right along a row — so its runs must never be rebuilt into columns.
 */
function pageIsVertical(lines: VisualLine[], bodyHeight: number): boolean {
  const step = Math.max(1, bodyHeight * 0.5);
  const textLines = lines.filter(line => !line.rotated && line.text.trim().length > 0);
  const singles = textLines.filter(line => glyphLength(line.text) === 1);
  let down = 0;
  let across = 0;
  for (let index = 1; index < singles.length; index += 1) {
    const dx = Math.abs(singles[index].x - singles[index - 1].x);
    const dy = Math.abs(singles[index].y - singles[index - 1].y);
    if (dy > step && dx <= step) down += 1;
    else if (dx > step && dy <= step) across += 1;
  }
  if (down >= 8 && down > across * 1.5) return true;
  // Whole columns as items: they step left at the same top margin, where horizontal lines step down.
  let columns = 0;
  let rows = 0;
  for (let index = 1; index < textLines.length; index += 1) {
    const dx = textLines[index].x - textLines[index - 1].x;
    const dy = textLines[index].y - textLines[index - 1].y;
    if (Math.abs(dy) <= step && dx < -step) columns += 1;
    else if (dy < -step) rows += 1;
  }
  return columns >= 3 && columns >= rows;
}

/**
 * A tategaki page pdf.js already reports column by column (a vertical font): the columns share the
 * top margin and spread across the page in x, the mirror image of horizontal lines, which share the
 * left margin and spread down the page in y.
 */
function isTopAlignedColumnPage(lines: VisualLine[]): boolean {
  const candidates = lines.filter(line => !line.rotated && line.text.trim().length > 0);
  if (candidates.length < 3) return false;
  const heights = candidates.map(line => line.height).filter(height => height > 0);
  const bodyHeight = bodyGlyphHeight(heights);
  // Source ruby is set much smaller than the body: its short runs start wherever their word is, not at the margin.
  const body = bodyHeight > 0 ? candidates.filter(line => line.height >= bodyHeight * 0.6) : candidates;
  if (body.length < 3) return false;
  // Columns arrive as whole runs, each one glyph wide horizontally. A page of single glyphs is the
  // per-glyph case, and a run whose horizontal span exceeds ~1.8 em is a horizontal line, never a column.
  if (body.filter(line => glyphLength(line.text) === 1).length * 2 > body.length) return false;
  if (bodyHeight > 0 && body.some(line => glyphLength(line.text) >= 2 && (line.endX ?? line.x) - line.x > bodyHeight * 1.8)) {
    return false;
  }
  const xs = body.map(line => line.x);
  const ys = body.map(line => line.y);
  const xSpread = Math.max(...xs) - Math.min(...xs);
  const ySpread = Math.max(...ys) - Math.min(...ys);
  if (xSpread <= 0 || ySpread >= xSpread) return false;
  // Columns begin at (or one indent below) the top margin; horizontal lines march down the page.
  // A short horizontal page can also spread further in x than in y (its last run ends far right),
  // so the page only counts as columns where nearly every line begins at the top.
  const top = Math.max(...ys);
  const aligned = body.filter(line => line.y >= top - Math.max(1, bodyHeight * 1.1)).length;
  if (aligned * 2 <= body.length) return false;
  return new Set(xs.map(x => Math.round(x / Math.max(1, bodyHeight * 0.5)))).size >= 2;
}

/** The right edge of a line, so the next item can be tested for continuing it. */
function lineEndX(line: VisualLine, bodyHeight: number): number {
  if (line.endX !== undefined && line.endX > line.x) return line.endX;
  return line.x + glyphLength(line.text) * (line.height || bodyHeight);
}

/**
 * pdf.js can split one horizontal line into one item per glyph, each ending its own "line" — the
 * mirror image of a tategaki page. Rejoin the items that continue each other along the baseline;
 * a wrapped line starts back at the margin, so the gap test leaves it alone.
 */
function mergeGlyphRuns(lines: VisualLine[], bodyHeight: number): VisualLine[] {
  const merged: VisualLine[] = [];
  const rowTolerance = Math.max(1, bodyHeight * 0.35);
  const inlineScriptTolerance = Math.max(1, bodyHeight * 0.65);
  // Justified Japanese text stretches the gap between glyphs, sometimes past a full em at punctuation.
  const gapTolerance = Math.max(1, bodyHeight * 1.2);
  for (const line of lines) {
    const previous = merged[merged.length - 1];
    const gap = previous ? line.x - lineEndX(previous, bodyHeight) : 0;
    const dy = previous ? Math.abs(previous.y - line.y) : Infinity;
    const isInlineScript =
      previous !== undefined &&
      line.x >= previous.x &&
      (line.height < previous.height * 0.85 || previous.height < line.height * 0.85) &&
      dy <= inlineScriptTolerance;
    const continues = previous !== undefined
      && previous.pageIndex === line.pageIndex
      && !previous.rotated
      && !line.rotated
      && (dy <= rowTolerance || isInlineScript)
      && gap >= -gapTolerance
      && gap <= gapTolerance;
    if (!continues) {
      merged.push(line);
      continue;
    }
    const previousText = previous.text;
    const joiner = asciiJoin(previousText.slice(-1), line.text[0] ?? '');
    const keepPreviousBaseline = line.height < previous.height * 0.85;
    merged[merged.length - 1] = {
      ...previous,
      y: keepPreviousBaseline ? previous.y : (previous.height < line.height * 0.85 ? line.y : previous.y),
      text: previousText + joiner + line.text,
      endX: Math.max(lineEndX(previous, bodyHeight), lineEndX(line, bodyHeight)),
      height: Math.max(previous.height, line.height),
    };
  }
  return merged;
}

function itemGlyphHeight(item: PdfTextItem): number {
  const t = item.transform;
  if (Array.isArray(t) && (t[1] ?? 0) !== 0) {
    return Math.abs(t[3] || t[0] || t[2] || t[1] || 0) || (typeof item.height === 'number' && item.height > 0 ? item.height : 0);
  }
  if (typeof item.height === 'number' && item.height > 0) return item.height;
  if (!Array.isArray(t)) return 0;
  return Math.abs(t[3] || t[0] || t[2] || t[1] || 0);
}

/** Rebuild tategaki columns from per-glyph items: glyphs sharing an x, read top to bottom. */
function glyphColumns(lines: VisualLine[], tolerance: number, bodyHeight: number): VisualLine[] {
  const groups: { x: number; lines: VisualLine[] }[] = [];
  for (const line of lines) {
    const matchTolerance = line.rotated ? tolerance * 1.5 : tolerance;
    let nearest: { x: number; lines: VisualLine[] } | null = null;
    let nearestDistance = Infinity;
    for (const group of groups) {
      const distance = Math.abs(group.x - line.x);
      if (distance <= matchTolerance && distance < nearestDistance) {
        nearest = group;
        nearestDistance = distance;
      }
    }
    if (nearest) {
      // A column's x can jitter by a fraction of a point; track its mean so the group stays put.
      nearest.x = (nearest.x * nearest.lines.length + line.x) / (nearest.lines.length + 1);
      nearest.lines.push(line);
    } else {
      groups.push({ x: line.x, lines: [line] });
    }
  }
  return groups
    .sort((a, b) => b.x - a.x)
    .map(group => {
      const glyphs = [...group.lines].sort((a, b) => b.y - a.y);
      // If a bottom-margin folio (single item or per-digit glyphs) happens to align with a column's x,
      // drop the trailing cluster after the margin gap before joining the column.
      if (glyphs.length > 1 && bodyHeight > 0) {
        let splitIndex = -1;
        const minSplit = Math.max(1, glyphs.length - 6);
        for (let index = glyphs.length - 1; index >= minSplit; index -= 1) {
          if (glyphs[index - 1].y - glyphs[index].y > bodyHeight * 2.5) {
            splitIndex = index;
            break;
          }
        }
        if (splitIndex > 0) {
          const tailText = glyphs.slice(splitIndex).map(glyph => glyph.text).join('');
          if (PAGE_NUMBER_RE.test(tailText)) {
            glyphs.splice(splitIndex);
          }
        }
      }
      let text = '';
      for (const glyph of glyphs) {
        const previous = text[text.length - 1] || '';
        const next = glyph.text[0] || '';
        text += `${asciiJoin(previous, next)}${glyph.text}`;
      }
      return {
        pageIndex: glyphs[0].pageIndex,
        text,
        x: group.x,
        y: Math.max(...glyphs.map(glyph => glyph.y)),
        height: computeMedian(glyphs.map(glyph => glyph.height).filter(height => height > 0)),
        rotated: false,
        vertical: true,
      };
    });
}

/**
 * Remove a line repeated in the top/bottom margin of at least three pages (book title, chapter name,
 * folio). Conservative by design: short line, small type, within the outer 6% of the page, and the
 * same normalised text on enough pages. Footnotes at the page bottom stay exactly where they are.
 */
function stripRunningHeads(
  lines: VisualLine[],
  pageSizes: Map<number, { width: number; height: number }>,
  bodyHeight: number,
): { lines: VisualLine[]; removed: number } {
  if (pageSizes.size < 3 || bodyHeight <= 0) return { lines, removed: 0 };
  const candidates = new Map<VisualLine, string>();
  for (const line of lines) {
    const size = pageSizes.get(line.pageIndex);
    if (!size || line.text.trim().length === 0) continue;
    if (glyphLength(line.text) > 40 || line.height > bodyHeight * 0.95) continue;
    const topBand = size.height * 0.94;
    const bottomBand = size.height * 0.06;
    if (line.y < topBand && line.y > bottomBand) continue;
    candidates.set(line, runningHeadKey(line.text));
  }
  if (candidates.size === 0) return { lines, removed: 0 };

  const pagesByKey = new Map<string, Set<number>>();
  for (const [line, key] of candidates) {
    const pages = pagesByKey.get(key) ?? new Set<number>();
    pages.add(line.pageIndex);
    pagesByKey.set(key, pages);
  }
  const threshold = Math.max(3, Math.ceil(pageSizes.size * 0.2));
  const drop = new Set<VisualLine>();
  for (const [line, key] of candidates) {
    if ((pagesByKey.get(key)?.size ?? 0) >= threshold) drop.add(line);
  }
  if (drop.size === 0) return { lines, removed: 0 };
  return { lines: lines.filter(line => !drop.has(line)), removed: drop.size };
}

/** Heading candidates for a PDF without an outline: larger type at a gap/page start, or a chapter pattern. */
function findHeadingLines(lines: VisualLine[], bodyHeight: number): Map<VisualLine, HeadingLine> {
  const headings = new Map<VisualLine, HeadingLine>();
  if (bodyHeight <= 0) return headings;
  let previous: VisualLine | null = null;
  for (const line of lines) {
    if (line.rotated) {
      previous = line;
      continue;
    }
    const text = line.text.trim();
    const length = glyphLength(text);
    if (!text || length === 0 || length > 40 || PAGE_NUMBER_RE.test(text)) {
      previous = line;
      continue;
    }
    const pattern = HEADING_PATTERN_RE.test(text);
    const large = line.height >= bodyHeight * 1.3;
    const firstOnPage = previous === null || previous.pageIndex !== line.pageIndex;
    const gapBefore = previous && previous.pageIndex === line.pageIndex
      ? (line.vertical ? Math.abs(previous.x - line.x) : Math.abs(previous.y - line.y))
      : Infinity;
    if (pattern || (large && (firstOnPage || gapBefore >= bodyHeight * 1.5))) {
      // A chapter-pattern line is a top-level chapter even at body size; type size only ranks
      // headings that have no recognisable chapter wording.
      const level = pattern ? 0 : line.height >= bodyHeight * 1.6 ? 0 : large ? 1 : 2;
      headings.set(line, { title: text, level });
    }
    previous = line;
  }
  return headings;
}

function parsePdfDate(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const match = /^(?:D:)?(\d{4})(\d{2})?(\d{2})?/.exec(value.trim());
  if (!match) return undefined;
  const [, year, month, day] = match;
  return `${year}${month ? `-${month}` : ''}${day ? `-${day}` : ''}`;
}

function xmpValue(metadata: PdfMetadataLike['metadata'], name: string): string {
  try {
    const value = metadata?.get?.(name);
    return typeof value === 'string' ? sanitizeText(value).trim() : '';
  } catch {
    return '';
  }
}

/** Add image lines to paragraphs and return the final line array plus each paragraph's output line. */
function insertImages(
  paragraphs: string[],
  paragraphFirst: { pageIndex: number; y: number }[],
  images: PdfImageItem[],
): { lines: string[]; paragraphLine: number[]; imageLines: Map<string, number> } {
  const insertions = new Map<number, PdfImageItem[]>();
  const sorted = images.slice().sort((a, b) => a.pageIndex - b.pageIndex || (b.y ?? Infinity) - (a.y ?? Infinity));
  for (const image of sorted) {
    let target = paragraphs.length;
    for (let index = 0; index < paragraphFirst.length; index += 1) {
      const first = paragraphFirst[index];
      if (first.pageIndex > image.pageIndex) {
        target = index;
        break;
      }
      if (first.pageIndex === image.pageIndex) {
        if (image.y === undefined || first.y < image.y) {
          target = index;
          break;
        }
      }
    }
    const list = insertions.get(target) ?? [];
    list.push(image);
    insertions.set(target, list);
  }

  const lines: string[] = [];
  const paragraphLine: number[] = [];
  const imageLines = new Map<string, number>();
  for (let index = 0; index <= paragraphs.length; index += 1) {
    for (const image of insertions.get(index) ?? []) {
      imageLines.set(image.id, lines.length);
      lines.push(imageLine(image.id));
    }
    if (index < paragraphs.length) {
      paragraphLine[index] = lines.length;
      lines.push(paragraphs[index]);
    }
  }
  return { lines, paragraphLine, imageLines };
}

function headingKey(value: string): string {
  return value
    .replace(/^[\s　]+|[\s　]+$/g, '')
    .replace(/^[○●◎◯■□◆◇▲△▼▽※・*＊#＃]+/, '')
    .replace(/[\s　]+/g, ' ')
    .trim();
}

/**
 * Some PDFs point several bookmarks at one page, collapsing a section into its neighbour. When the
 * chapter title appears as a short heading line near the mapped position, prefer that line so both
 * sections stay reachable in the reader.
 */
function refineChapterStarts(chapters: ImportedChapter[], lines: string[]): ImportedChapter[] {
  if (!chapters.length) return chapters;
  const keys = lines.map(headingKey);
  const refined = chapters.map(chapter => ({ ...chapter }));
  for (let index = 0; index < refined.length; index += 1) {
    const chapter = refined[index];
    const key = headingKey(chapter.title);
    if (!key) continue;
    const mapped = chapter.startLine;
    const previous = index > 0 ? refined[index - 1].startLine : -1;
    const next = index + 1 < refined.length ? chapters[index + 1].startLine : lines.length;
    const from = Math.max(previous + 1, mapped - 12, 0);
    const to = Math.min(next - 1, mapped + 12, lines.length - 1);
    let best = -1;
    let bestDistance = Number.POSITIVE_INFINITY;
    for (let line = from; line <= to; line += 1) {
      if (keys[line] !== key) continue;
      const distance = Math.abs(line - mapped);
      if (distance < bestDistance) {
        best = line;
        bestDistance = distance;
      }
    }
    if (best >= 0) chapter.startLine = best;
  }
  return refined;
}

function isMemoryError(error: unknown): boolean {
  const message = error instanceof Error ? `${error.name} ${error.message}` : String(error ?? '');
  return /RangeError|out of memory|memory allocation|Allocation/i.test(message);
}

const OCR_OOM_FALLBACK_LONG_SIDE = 1200;
const OCR_BATCH_CHUNK_SIZE = 6;

function emptyPdfOcrPageResult(pageIndex: number): OcrPageResult {
  return {
    pageIndex,
    pageWidth: 0,
    pageHeight: 0,
    boxes: [],
    engineUsed: 'ndlocr-lite',
    elapsedMs: 0,
    warnings: [],
  };
}

async function probePdfPageScanStatus(
  page: PdfPageLike,
  pageSize: PdfViewportLike,
  textCoverageBoxesPct: ReadonlyArray<{ xPct: number; yPct: number; widthPct: number; heightPct: number }>,
  options: PdfImportOptions,
): Promise<{ hasImageOp: boolean; invisibleTranscript: boolean; hasUncoveredImage: boolean } | null> {
  // Only a completed probe can rule out images. Leave failed probes eligible for extraction.
  if (!page.getOperatorList) return null;
  let ops = options.ops as Partial<Record<string, number>> | undefined;
  if (!ops) {
    try {
      installPdfJsCompat();
      const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
      ops = pdfjs.OPS as unknown as Partial<Record<string, number>>;
    } catch {
      return null;
    }
  }
  if (!ops) return null;
  let operatorList: { fnArray: number[]; argsArray: unknown[][] };
  try {
    operatorList = await page.getOperatorList();
  } catch {
    return null;
  }
  const { paintImageXObject, paintJpegXObject, paintInlineImageXObject } = ops;
  let hasImageOp = false;
  for (let i = 0; i < operatorList.fnArray.length; i += 1) {
    const fn = operatorList.fnArray[i];
    if (
      (paintImageXObject !== undefined && fn === paintImageXObject)
      || (paintJpegXObject !== undefined && fn === paintJpegXObject)
      || (paintInlineImageXObject !== undefined && fn === paintInlineImageXObject)
    ) {
      hasImageOp = true;
      break;
    }
  }
  if (!hasImageOp) return { hasImageOp: false, invisibleTranscript: false, hasUncoveredImage: false };
  const invisibleTranscript = hasInvisibleTranscript(ops, operatorList);
  const hasUncoveredImage = invisibleTranscript
    ? true
    : hasUncoveredLargeRasterImage(ops, operatorList, pageSize, textCoverageBoxesPct);
  return { hasImageOp: true, invisibleTranscript, hasUncoveredImage };
}

async function defaultOcrPageRenderer(
  page: PdfPageLike,
  maxLongSide: number,
  rotation?: number,
): Promise<{ width: number; height: number; canvas?: HTMLCanvasElement } | null> {
  if (typeof document === 'undefined' || !page.getViewport) return null;
  const renderable = page as PdfPageLike & {
    render?: (params: {
      canvasContext: CanvasRenderingContext2D;
      viewport: PdfViewportLike;
      intent?: string;
    }) => Promise<void> | { promise: Promise<void> };
  };
  if (typeof renderable.render !== 'function') return null;
  const base = page.getViewport({ scale: 1, rotation });
  const longSide = Math.max(base.width, base.height, 1);
  const effectiveMaxLongSide =
    maxLongSide >= MAX_OCR_LONG_SIDE && base.width > base.height * OCR_SPREAD_ASPECT_THRESHOLD
      ? Math.max(maxLongSide, MAX_OCR_SPREAD_LONG_SIDE)
      : maxLongSide;
  const scale = Math.min(2.5, Math.max(1, effectiveMaxLongSide / longSide));
  const viewport = page.getViewport({ scale, rotation });
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(viewport.width));
  canvas.height = Math.max(1, Math.round(viewport.height));
  const context = canvas.getContext('2d');
  if (!context) {
    releaseCanvas(canvas);
    return null;
  }
  try {
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    const task = renderable.render({ canvasContext: context, viewport, intent: 'print' });
    await (task && typeof task === 'object' && 'promise' in task ? task.promise : task);
    return { width: canvas.width, height: canvas.height, canvas };
  } catch (error) {
    releaseCanvas(canvas);
    throw error;
  }
}

async function defaultPdfRecognizePage(
  input: OcrPageInput,
  signal?: AbortSignal,
  filterRuby?: boolean,
): Promise<OcrPageResult> {
  if (!input.canvas) {
    throw new ImportError('ocr-failed', 'No canvas available to run OCR on PDF page');
  }
  return recognizeCanvas(input.canvas, {
    signal,
    filterRuby,
  });
}

async function renderOcrPageWithFallback(
  page: PdfPageLike,
  pageSize: PdfViewportLike | undefined,
  options: PdfImportOptions,
): Promise<{ width: number; height: number; canvas?: HTMLCanvasElement } | null> {
  const renderer = options.renderOcrPage ?? ((pdfPage, size) =>
    defaultOcrPageRenderer(pdfPage, size, pageSize?.rotation));
  const initialLongSide = pageSize
    ? computeOcrTargetLongSide(pageSize.width, pageSize.height)
    : MAX_OCR_LONG_SIDE;
  try {
    return await renderer(page, initialLongSide);
  } catch (error) {
    if (isMemoryError(error)) {
      throwIfAborted(options.signal);
      return renderer(page, OCR_OOM_FALLBACK_LONG_SIDE);
    }
    throw error;
  }
}

async function recognizePdfPage(
  page: PdfPageLike,
  pageIndex: number,
  pageSize: PdfViewportLike | undefined,
  options: PdfImportOptions,
  filterRuby: boolean,
): Promise<OcrPageResult> {
  const renderer = options.renderOcrPage ?? ((pdfPage, size) =>
    defaultOcrPageRenderer(pdfPage, size, pageSize?.rotation));
  const initialLongSide = pageSize
    ? computeOcrTargetLongSide(pageSize.width, pageSize.height)
    : MAX_OCR_LONG_SIDE;
  const runAtSize = async (maxLongSide: number) => {
    const rendered = await renderer(page, maxLongSide);
    try {
      const pageInput: OcrPageInput = {
        canvas: rendered?.canvas,
        width: rendered?.width ?? Math.round(pageSize?.width ?? 1000),
        height: rendered?.height ?? Math.round(pageSize?.height ?? 1400),
        pageIndex,
      };
      if (options.recognizePage) {
        return await options.recognizePage(pageInput);
      }
      return await defaultPdfRecognizePage(pageInput, options.signal, filterRuby);
    } finally {
      releaseCanvas(rendered?.canvas);
    }
  };
  try {
    return await runAtSize(initialLongSide);
  } catch (error) {
    if (isMemoryError(error)) {
      throwIfAborted(options.signal);
      return await runAtSize(OCR_OOM_FALLBACK_LONG_SIDE);
    }
    throw error;
  }
}

async function readPdfMetadata(
  doc: PdfDocumentLike,
  fallbackTitle: string,
): Promise<{
  title: string;
  author: string;
  description: string;
  language: string;
  publisher: string;
  publishedAt: string;
  identifier: string;
}> {
  let title = fallbackTitle;
  let author = '';
  let description = '';
  let language = '';
  let publisher = '';
  let publishedAt = '';
  let identifier = '';
  try {
    const metadata = await doc.getMetadata();
    const rawTitle = cleanDownloadTitle(sanitizeText(metadata?.info?.Title ?? '').trim());
    if (rawTitle && !isLikelyFilePath(rawTitle)) {
      title = rawTitle;
    }
    author = sanitizeText(metadata?.info?.Author ?? '').trim();
    description = sanitizeText(metadata?.info?.Subject ?? '').trim();
    publishedAt = parsePdfDate(metadata?.info?.CreationDate) ?? '';
    language = xmpValue(metadata?.metadata, 'dc:language') || sanitizeText(metadata?.info?.Language ?? '').trim();
    publisher = xmpValue(metadata?.metadata, 'dc:publisher');
    identifier = xmpValue(metadata?.metadata, 'dc:identifier');
    if (!publishedAt) publishedAt = parsePdfDate(xmpValue(metadata?.metadata, 'dc:date')) ?? '';
    if (!description) description = xmpValue(metadata?.metadata, 'dc:description');
  } catch {
    // Ignore metadata failures and keep fallback title/author.
  }
  return { title, author, description, language, publisher, publishedAt, identifier };
}

async function readPdfOutlineChapters(
  doc: PdfDocumentLike,
  resolveStartLine: (pageIndex: number) => number | undefined,
): Promise<ImportedChapter[]> {
  const outlineChapters: ImportedChapter[] = [];
  try {
    const outline = await doc.getOutline();
    const collect = async (items: PdfOutlineItem[], level: number): Promise<void> => {
      for (const item of items) {
        const chapterTitle = sanitizeText(item?.title ?? '').trim();
        let pushed = false;
        if (chapterTitle) {
          try {
            let destArray: unknown[] | null = null;
            if (typeof item.dest === 'string') {
              destArray = await doc.getDestination(item.dest);
            } else if (Array.isArray(item.dest)) {
              destArray = item.dest;
            }
            if (Array.isArray(destArray) && destArray.length > 0) {
              const pageIndex = await doc.getPageIndex(destArray[0]);
              const startLine = resolveStartLine(pageIndex);
              if (startLine !== undefined) {
                outlineChapters.push({
                  title: chapterTitle,
                  startLine,
                  level: Math.min(2, level),
                  page: pageIndex + 1,
                });
                pushed = true;
              }
            }
          } catch {
            // Ignore unresolvable outline destinations.
          }
        }
        if (item.items?.length) {
          await collect(item.items, pushed ? Math.min(2, level + 1) : level);
        }
      }
    };
    if (Array.isArray(outline)) await collect(outline, 0);
  } catch {
    // Ignore outline failures.
  }
  return outlineChapters;
}

async function readPdfPageLabels(doc: PdfDocumentLike): Promise<string[] | undefined> {
  try {
    const labels = await doc.getPageLabels?.();
    if (Array.isArray(labels) && labels.length === doc.numPages) {
      return labels.map(label => sanitizeText(String(label ?? '')).slice(0, 40));
    }
  } catch {
    // Page labels are optional.
  }
  return undefined;
}

interface PdfProgressTracker {
  emit: (progress: ImportProgress, targetPercent?: number) => void;
  getPercent: () => number;
  maybeYield: (force?: boolean) => Promise<void>;
}

async function renderPdfCover(
  firstPage: PdfPageLike | null,
  rotation: number | undefined,
  options: PdfImportOptions,
  tracker: PdfProgressTracker,
): Promise<EncodedImage | undefined> {
  if (!firstPage) return undefined;
  tracker.emit({ stage: 'cover', current: 1, total: 1 }, 93);
  await tracker.maybeYield(true);
  try {
    const rendered = options.renderCover
      ? await options.renderCover(firstPage)
      : await defaultCoverEncoder(firstPage, rotation);
    return rendered ?? undefined;
  } catch {
    // A cover is nice to have; a render failure never fails the import.
    return undefined;
  } finally {
    try {
      firstPage.cleanup?.();
    } catch {
      // Best effort: the page's bitmaps are already encoded or no longer needed.
    }
  }
}

async function ocrScannedPdf(
  doc: PdfDocumentLike,
  fileName: string,
  firstPage: PdfPageLike | null,
  pageSizes: Map<number, { width: number; height: number }>,
  options: PdfImportOptions,
  filterRuby: boolean,
  tracker: PdfProgressTracker,
): Promise<PdfImportedBook> {
  const pageResults: OcrPageResult[] = new Array(doc.numPages);
  const ocrPages: Array<{ pageKey: string; pageResult: OcrPageResult }> = [];
  const bookImages: ImportedBookImage[] = [];
  const embeddedImages: OcrEmbeddedImage[] = [];
  const illustrationHooks: OcrIllustrationHooks = {
    encodeOcrFigure: options.encodeOcrFigure,
    isBlankOcrCanvas: options.isBlankOcrCanvas,
  };
  let recognizedPagesCount = 0;
  let pagesFailed = 0;
  let firstPageCleaned = false;
  const ocrStart = Math.min(88, Math.max(15, tracker.getPercent()));
  const ocrSpan = Math.max(4, 92 - ocrStart);

  // Honor explicit cover test seam upfront; otherwise reuse page 1's OCR canvas so page 1 isn't rendered twice.
  throwIfAborted(options.signal);
  let cover: EncodedImage | undefined;
  if (firstPage && options.renderCover) {
    try {
      cover = (await options.renderCover(firstPage)) ?? undefined;
    } catch {
      // Best effort.
    }
  }

  try {
    if (options.recognizePage) {
      for (let pageNum = 1; pageNum <= doc.numPages; pageNum += 1) {
        throwIfAborted(options.signal);
        const pageIndex = pageNum - 1;
        tracker.emit(
          { stage: 'ocr', current: pageNum, total: doc.numPages },
          ocrStart + ((pageNum - 0.5) / Math.max(1, doc.numPages)) * ocrSpan,
        );
        const page = pageNum === 1 && firstPage ? firstPage : await doc.getPage(pageNum);
        const size = pageSizes.get(pageIndex) ?? readPageSize(page) ?? undefined;
        let rendered: { width: number; height: number; canvas?: HTMLCanvasElement } | null = null;
        try {
          rendered = await renderOcrPageWithFallback(page, size, options);
          if (pageIndex === 0 && !cover && rendered?.canvas) {
            cover = (await encodeCanvasCover(rendered.canvas).catch(() => undefined)) ?? undefined;
          }
          const pageInput: OcrPageInput = {
            canvas: rendered?.canvas,
            width: rendered?.width ?? Math.round(size?.width ?? 1000),
            height: rendered?.height ?? Math.round(size?.height ?? 1400),
            pageIndex,
          };
          const result = await options.recognizePage(pageInput);
          const indexed: OcrPageResult = { ...result, pageIndex };
          pageResults[pageIndex] = indexed;
          ocrPages.push({ pageKey: `pdf:page:${pageNum}`, pageResult: indexed });
          recognizedPagesCount += 1;
          await extractOcrPageIllustrations(
            pageIndex,
            indexed,
            rendered?.canvas,
            filterRuby,
            illustrationHooks,
            bookImages,
            embeddedImages,
          );
        } catch (error) {
          if (error instanceof ImportError && error.code === 'cancelled') throw error;
          if (options.signal?.aborted) throw new ImportError('cancelled', 'Import cancelled');
          pagesFailed += 1;
          pageResults[pageIndex] = emptyPdfOcrPageResult(pageIndex);
        } finally {
          releaseCanvas(rendered?.canvas);
          if (page === firstPage) firstPageCleaned = true;
          try {
            page.cleanup?.();
          } catch {
            // Ignore cleanup failures.
          }
        }
      }
    } else {
      let completedPages = 0;
      if (doc.numPages > 0) {
        tracker.emit({ stage: 'ocr', current: 0, total: doc.numPages }, ocrStart);
        await tracker.maybeYield(true);
      }
      for (let chunkStart = 0; chunkStart < doc.numPages; chunkStart += OCR_BATCH_CHUNK_SIZE) {
        throwIfAborted(options.signal);
        const chunkEnd = Math.min(doc.numPages, chunkStart + OCR_BATCH_CHUNK_SIZE);
        const chunkEntries: Array<{ pageIndex: number; canvas: HTMLCanvasElement; width: number; height: number }> = [];

        try {
          for (let pageIndex = chunkStart; pageIndex < chunkEnd; pageIndex += 1) {
            throwIfAborted(options.signal);
            const pageNum = pageIndex + 1;
            const page = pageNum === 1 && firstPage ? firstPage : await doc.getPage(pageNum);
            const size = pageSizes.get(pageIndex) ?? readPageSize(page) ?? undefined;
            try {
              const rendered = await renderOcrPageWithFallback(page, size, options);
              if (!rendered?.canvas) {
                throw new ImportError('ocr-failed', 'No canvas available to run OCR on PDF page');
              }
              if (pageIndex === 0 && !cover) {
                cover = (await encodeCanvasCover(rendered.canvas).catch(() => undefined)) ?? undefined;
              }
              chunkEntries.push({
                pageIndex,
                canvas: rendered.canvas,
                width: rendered.width,
                height: rendered.height,
              });
              const rasterEquivalent = completedPages + chunkEntries.length * 0.14;
              tracker.emit(
                { stage: 'ocr', current: completedPages, total: doc.numPages },
                ocrStart + (rasterEquivalent / Math.max(1, doc.numPages)) * ocrSpan,
              );
              await tracker.maybeYield();
            } catch (error) {
              if (error instanceof ImportError && error.code === 'cancelled') throw error;
              if (options.signal?.aborted) throw new ImportError('cancelled', 'Import cancelled');
              pagesFailed += 1;
              pageResults[pageIndex] = emptyPdfOcrPageResult(pageIndex);
              completedPages += 1;
              tracker.emit(
                { stage: 'ocr', current: completedPages, total: doc.numPages },
                ocrStart + (completedPages / Math.max(1, doc.numPages)) * ocrSpan,
              );
            } finally {
              if (page === firstPage) firstPageCleaned = true;
              try {
                page.cleanup?.();
              } catch {
                // Ignore cleanup failures.
              }
            }
          }

          if (chunkEntries.length === 0) continue;

          const chunkBaseCompleted = completedPages;
          const chunkResults = await recognizeImportBatch(chunkEntries, {
            signal: options.signal,
            filterRuby,
            chunkSize: OCR_BATCH_CHUNK_SIZE,
            onBatchProgress: eq => {
              const effective = chunkBaseCompleted + chunkEntries.length * 0.14 + eq * 0.78;
              tracker.emit(
                { stage: 'ocr', current: Math.min(doc.numPages, completedPages), total: doc.numPages },
                ocrStart + (effective / Math.max(1, doc.numPages)) * ocrSpan,
              );
            },
            onPageSettled: () => {
              completedPages += 1;
              const effective = chunkBaseCompleted + chunkEntries.length * 0.14 + (completedPages - chunkBaseCompleted) * 0.78;
              tracker.emit(
                { stage: 'ocr', current: completedPages, total: doc.numPages },
                ocrStart + (effective / Math.max(1, doc.numPages)) * ocrSpan,
              );
            },
          });

          for (let i = 0; i < chunkEntries.length; i += 1) {
            const entry = chunkEntries[i];
            const res = chunkResults[i];
            if (!res) {
              pagesFailed += 1;
              pageResults[entry.pageIndex] = emptyPdfOcrPageResult(entry.pageIndex);
              continue;
            }
            const indexed: OcrPageResult = { ...res, pageIndex: entry.pageIndex };
            pageResults[entry.pageIndex] = indexed;
            ocrPages.push({ pageKey: `pdf:page:${entry.pageIndex + 1}`, pageResult: indexed });
            recognizedPagesCount += 1;
            await extractOcrPageIllustrations(
              entry.pageIndex,
              indexed,
              entry.canvas,
              filterRuby,
              illustrationHooks,
              bookImages,
              embeddedImages,
            );
            await tracker.maybeYield();
          }
          tracker.emit(
            { stage: 'ocr', current: completedPages, total: doc.numPages },
            ocrStart + (completedPages / Math.max(1, doc.numPages)) * ocrSpan,
          );
        } finally {
          for (const entry of chunkEntries) {
            releaseCanvas(entry.canvas);
          }
        }
      }
    }
  } finally {
    if (firstPage && !firstPageCleaned) {
      try {
        firstPage.cleanup?.();
      } catch {
        // Ignore cleanup failures.
      }
    }
  }

  for (let i = 0; i < pageResults.length; i += 1) {
    if (!pageResults[i]) pageResults[i] = emptyPdfOcrPageResult(i);
  }

  if (recognizedPagesCount === 0 && pagesFailed > 0) {
    throw new ImportError('ocr-failed', 'OCR failed on every page of this PDF');
  }

  const docResult = reconstructOcrDocument(pageResults, { filterRuby, images: embeddedImages });
  if (!docResult.text || docResult.text.replace(/\s+/g, '').length === 0) {
    throw new ImportError('empty-book', 'OCR did not recognize readable text in this PDF');
  }

  const fallbackTitle = cleanDownloadTitle(stripExtension(fileName));
  throwIfAborted(options.signal);
  const meta = await readPdfMetadata(doc, fallbackTitle);

  tracker.emit({ stage: 'chapters', current: 1, total: 1 }, 94);
  await tracker.maybeYield();
  throwIfAborted(options.signal);
  const outlineChapters = await readPdfOutlineChapters(doc, pageIndex => {
    const start = docResult.pageStarts[pageIndex];
    return start !== undefined && start >= 0 ? start : undefined;
  });
  const chapters = outlineChapters.length > 0
    ? outlineChapters
    : docResult.chapters.length >= 2
      ? docResult.chapters
      : [];

  const warnings: ImportWarning[] = [{ code: 'ocr-recognized', count: recognizedPagesCount }];
  if (docResult.warnings.some(w => w.code === 'ocr-low-confidence')) warnings.push({ code: 'ocr-low-confidence' });
  if (pagesFailed > 0) warnings.push({ code: 'ocr-pages-failed', count: pagesFailed });
  if (outlineChapters.length === 0 && docResult.chapters.length >= 2) {
    warnings.push({ code: 'auto-chapters', count: docResult.chapters.length });
  }
  if (!cover) warnings.push({ code: 'missing-cover' });

  const pageLabels = await readPdfPageLabels(doc);
  tracker.emit({ stage: 'done', current: 1, total: 1 }, 96);
  return {
    title: meta.title,
    author: meta.author,
    text: docResult.text,
    overrides: [],
    chapters,
    images: bookImages,
    warnings,
    defaultWritingMode: docResult.defaultWritingMode,
    ...(meta.description ? { description: meta.description } : {}),
    ...(meta.language ? { language: meta.language } : {}),
    ...(meta.publisher ? { publisher: meta.publisher } : {}),
    ...(meta.publishedAt ? { publishedAt: meta.publishedAt } : {}),
    ...(meta.identifier ? { identifier: meta.identifier } : {}),
    ...(docResult.pageStarts.length ? { pageStarts: docResult.pageStarts } : {}),
    ...(pageLabels ? { pageLabels } : {}),
    ...(cover ? { cover } : {}),
    ...(ocrPages.length ? { ocrPages } : {}),
  };
}

export async function importPdf(
  data: ArrayBuffer,
  fileName: string,
  loader?: PdfLoader,
  options: PdfImportOptions = {},
): Promise<PdfImportedBook> {
  const maybeYield = createPaintYielder();
  let highWaterPercent = 0;
  const tracker: PdfProgressTracker = {
    emit(progress, targetPercent) {
      if (targetPercent !== undefined && Number.isFinite(targetPercent)) {
        highWaterPercent = Math.max(highWaterPercent, Math.min(96, Math.max(1, Math.round(targetPercent))));
      }
      report(options, highWaterPercent > 0 ? { ...progress, percent: highWaterPercent } : progress);
    },
    getPercent: () => highWaterPercent,
    maybeYield,
  };

  tracker.emit({ stage: 'reading', current: 0 }, 2);
  await tracker.maybeYield(true);
  throwIfAborted(options.signal);

  let doc: PdfDocumentLike;
  try {
    doc = !loader
      ? await defaultLoadPdf(data, options.password)
      : typeof loader === 'function'
        ? await loader(data)
        : loader;
  } catch (error) {
    throw toImportError(error);
  }
  tracker.emit({ stage: 'reading', current: 0 }, 6);
  await tracker.maybeYield();

  try {

  const visualLines: VisualLine[] = [];
  let nonWhitespaceCount = 0;
  // Source layout measures: the first page's size, plus how much of the text is set in vertical fonts.
  let pageSize: PdfViewportLike | null = null;
  const pageSizes = new Map<number, PdfViewportLike>();
  let verticalCharCount = 0;
  let textCharCount = 0;
  const verticalGlyphWidths: number[] = [];
  let firstPage: PdfPageLike | null = null;
  const extractedImages: PdfImageItem[] = [];
  const seenImages = new Set<string>();
  let imagesFailed = 0;
  const pageStats: Array<{ pageIndex: number; pageChars: number; lineStart: number; lineEnd: number }> = [];

  const canRenderCover = Boolean(options.renderCover)
    || (typeof document !== 'undefined');
  const ocrSettings = loadOcrSettings();
  const canUseOcr = options.ocr !== 'off'
    && (options.ocr === 'force' || ocrSettings.autoOcrScannedPdf)
    && (Boolean(options.recognizePage) || Boolean(options.renderOcrPage) || typeof document !== 'undefined');
  const pass1End = canUseOcr ? 25 : 50;

  // Pass 1: fast text-only probe across all pages (never decodes/encodes images here).
  for (let pageNum = 1; pageNum <= doc.numPages; pageNum += 1) {
    throwIfAborted(options.signal);
    const pageIndex = pageNum - 1;
    tracker.emit(
      { stage: 'text', current: pageNum, total: doc.numPages },
      6 + (pageNum / Math.max(1, doc.numPages)) * (pass1End - 6),
    );
    await tracker.maybeYield();
    const page = await doc.getPage(pageNum);
    const content = await page.getTextContent({ includeMarkedContent: true });
    const rotation = pdfReadingRotation(content.items, content.styles, page.rotate);
    const pageViewportSize = readPageSize(page, rotation);
    if (pageNum === 1) {
      firstPage = page;
      pageSize = pageViewportSize;
    }
    if (pageViewportSize) pageSizes.set(pageIndex, pageViewportSize);
    const styles: Record<string, PdfTextStyleLike> = content.styles ?? {};
    let currentItems: PdfTextItem[] = [];
    const lineStart = visualLines.length;
    let pageChars = 0;
    const mcStack: { actualText: string | null; consumed: boolean }[] = [];

    const flushVisualLine = () => {
      if (currentItems.length === 0) return;
      const rawText = foldRadicals(currentItems.map(it => it.str).join(''));
      const text = trimAscii(rawText);
      const items = currentItems;
      currentItems = [];
      if (!text || text.trim().length === 0) return;

      const x = items[0].transform?.[4] ?? 0;
      const y = items[0].transform?.[5] ?? 0;
      let height = 0;
      let endX = x;
      for (const it of items) {
        const h = itemGlyphHeight(it);
        if (h > height) height = h;
        const width = typeof it.width === 'number' && it.width > 0 ? it.width : 0;
        const right = (it.transform?.[4] ?? 0) + width;
        if (right > endX) endX = right;
      }
      const rotated = items.some(it => (it.transform?.[1] ?? 0) !== 0);
      visualLines.push({ pageIndex, text, x, y, height, endX, rotated });
    };

    for (const item of pdfItemsInViewport(content.items, pageViewportSize)) {
      if (!item) continue;
      if (item.type === 'beginMarkedContent' || item.type === 'beginMarkedContentProps') {
        const sanitizedActual = typeof item.actualText === 'string' ? sanitizeText(item.actualText) : null;
        const actualText = sanitizedActual && sanitizedActual.length > 0 ? sanitizedActual : null;
        if (actualText !== null) flushVisualLine();
        mcStack.push({ actualText, consumed: false });
        continue;
      }
      if (item.type === 'endMarkedContent') {
        const popped = mcStack.pop();
        if (popped?.actualText !== null && popped?.actualText !== undefined) flushVisualLine();
        continue;
      }
      if (typeof item.str !== 'string') continue;

      const topSpan = mcStack.length > 0 ? mcStack[mcStack.length - 1] : null;
      const activeSpan = topSpan && topSpan.actualText !== null ? topSpan : null;
      // pdf.js can emit a synthetic whitespace/EOL item before the real glyph inside a
      // /Span <</ActualText ...>> BDC block; reserve actualText for the glyph itself.
      const isSyntheticSpace =
        item.str.trim() === '' &&
        (item.width === 0 || item.height === 0 || (activeSpan !== null && activeSpan.actualText?.trim() !== ''));
      let str = '';
      if (activeSpan && !isSyntheticSpace) {
        if (!activeSpan.consumed) {
          str = activeSpan.actualText ?? '';
          activeSpan.consumed = true;
        } else if (currentItems.length > 0) {
          currentItems.push({ ...item, str: '' });
          if (item.hasEOL) flushVisualLine();
          continue;
        }
      } else if (!activeSpan) {
        // pdf.js writes "\u0000" for glyphs whose font has no Unicode mapping (CID 0 / .notdef).
        // Those bytes are not text: they crash the tokenizer, count toward the scanned-PDF
        // threshold and would travel into the stored book, so they are dropped on extraction.
        str = sanitizeText(item.str);
      }
      if (str === '') {
        if (item.hasEOL) flushVisualLine();
        continue;
      }
      const charCount = str.replace(/\s+/g, '').length;
      nonWhitespaceCount += charCount;
      pageChars += charCount;
      // Vertical detection is per font: a CJK vertical font renders glyphs rotated 90° via its own metrics.
      const isVerticalFont = Boolean(item.fontName && styles[item.fontName]?.vertical === true);
      if (charCount > 0) {
        textCharCount += charCount;
        if (isVerticalFont) {
          verticalCharCount += charCount;
          const glyphWidth = Math.abs(item.transform?.[0] ?? 0);
          if (glyphWidth > 0) verticalGlyphWidths.push(glyphWidth);
        }
      }
      if (currentItems.length > 0) {
        const prev = currentItems[currentItems.length - 1];
        const prevRot = (prev.transform?.[1] ?? 0) !== 0;
        const currRot = (item.transform?.[1] ?? 0) !== 0;
        const prevH = itemGlyphHeight(prev);
        const currH = itemGlyphHeight(item);
        const refH = Math.max(prevH, currH, 1);
        const prevY = prev.transform?.[5] ?? 0;
        const currY = item.transform?.[5] ?? 0;
        const prevX = prev.transform?.[4] ?? 0;
        const currX = item.transform?.[4] ?? 0;
        if (
          prevRot !== currRot ||
          (prevH > 0 && currH > 0 && Math.abs(prevH - currH) > Math.min(prevH, currH) * 0.25) ||
          (!prevRot && !currRot && !isVerticalFont && (Math.abs(prevY - currY) > refH * 0.35 || currX < prevX - refH * 0.25))
        ) {
          flushVisualLine();
        }
      }
      currentItems.push({ ...item, str });
      if (item.hasEOL) {
        flushVisualLine();
      }
    }
    flushVisualLine();

    pageStats.push({ pageIndex, pageChars, lineStart, lineEnd: visualLines.length });
    if (page !== firstPage) {
      try {
        page.cleanup?.();
      } catch {
        // A page that cannot release its resources must not fail the import.
      }
    }
  }

  const minChars = Math.max(30, doc.numPages * 15);
  // A low book-wide average can hide a real text page among many scans.
  // Entirely image-based books still bypass the operator-list pass.
  const hasTextPage = pageStats.some(stat => stat.pageChars >= 10);
  if (nonWhitespaceCount < minChars && (!canUseOcr || !hasTextPage)) {
    if (canUseOcr) {
      return await ocrScannedPdf(doc, fileName, firstPage, pageSizes, options, ocrSettings.filterRuby, tracker);
    }
    throw new ScannedPdfError();
  }

  // Pass 2 (text-layer & hybrid PDFs): probe scan candidates first so progress totals are known
  // upfront and invisible-transcript full scans can take the fast batched ocrScannedPdf path.
  const ocrParagraphsByPage = new Map<number, string[]>();
  const ocrSucceededPages = new Set<number>();
  const ocrReplacedPages = new Set<number>();
  const hybridOcrPages: Array<{ pageKey: string; pageResult: OcrPageResult }> = [];
  let hybridOcrLowConfidence = false;
  let hybridOcrFailed = 0;

  type HybridOcrTarget = {
    pageIndex: number;
    pageViewportSize: PdfViewportLike;
    mode: 'sparse' | 'invisible' | 'uncovered';
  };
  const ocrTargets: HybridOcrTarget[] = [];
  const imageFreePages = new Set<number>();
  let hasNativeBody = false;

  if (canUseOcr) {
    for (let statIdx = 0; statIdx < pageStats.length; statIdx += 1) {
      const stat = pageStats[statIdx];
      const { pageIndex, pageChars } = stat;
      // A first page used as a cover can still contain scanned body text.
      const pageViewportSize = pageSizes.get(pageIndex);
      if (!pageViewportSize) continue;

      throwIfAborted(options.signal);
      const page = pageIndex === 0 && firstPage ? firstPage : await doc.getPage(pageIndex + 1);
      try {
        const pageLines = pageChars < 10 ? [] : visualLines.slice(stat.lineStart, stat.lineEnd);
        const pageCoveragePct = pageLines.map(line => {
          const w = Math.max(line.height, (line.endX ?? line.x) - line.x);
          const h = Math.max(4, line.height);
          return {
            xPct: Math.max(0, Math.min(100, (line.x / pageViewportSize.width) * 100)),
            yPct: Math.max(0, Math.min(100, ((pageViewportSize.height - line.y - h) / pageViewportSize.height) * 100)),
            widthPct: Math.max(0.2, Math.min(100, (w / pageViewportSize.width) * 100)),
            heightPct: Math.max(0.2, Math.min(100, (h / pageViewportSize.height) * 100)),
          };
        });
        const probe = await probePdfPageScanStatus(page, pageViewportSize, pageCoveragePct, options);
        if (pageChars >= 10 && !probe?.invisibleTranscript) hasNativeBody = true;
        if (probe) {
          if (!probe.hasImageOp) {
            imageFreePages.add(pageIndex);
          } else if (probe.invisibleTranscript) {
            ocrTargets.push({ pageIndex, pageViewportSize, mode: 'invisible' });
          } else if (pageChars < 10) {
            ocrTargets.push({ pageIndex, pageViewportSize, mode: 'sparse' });
          } else if (probe.hasUncoveredImage) {
            ocrTargets.push({ pageIndex, pageViewportSize, mode: 'uncovered' });
          }
        }
      } finally {
        if (page !== firstPage) {
          try {
            page.cleanup?.();
          } catch {
            // Ignore cleanup errors.
          }
        }
      }
      tracker.emit(
        { stage: 'text', current: pageIndex + 1, total: doc.numPages },
        25 + ((statIdx + 1) / Math.max(1, pageStats.length)) * 20,
      );
      await tracker.maybeYield();
    }

    // Never replace a selectable text page just because most other pages are scans.
    if (ocrTargets.length === doc.numPages && ocrTargets.every(target => target.mode !== 'uncovered')) {
      return await ocrScannedPdf(doc, fileName, firstPage, pageSizes, options, ocrSettings.filterRuby, tracker);
    }

    const applyHybridOcrResult = async (target: HybridOcrTarget, result: OcrPageResult) => {
      const { pageIndex, pageViewportSize, mode } = target;
      if (mode === 'sparse') {
        const pageDoc = reconstructOcrDocument([result], { filterRuby: ocrSettings.filterRuby });
        const ocrParagraphs = pageDoc.text.split('\n').filter(line => line.trim().length > 0);
        const ocrChars = pageDoc.text.replace(/\s+/g, '').length;
        if (ocrChars >= 10 && ocrParagraphs.length > 0) {
          ocrParagraphsByPage.set(pageIndex, ocrParagraphs);
          ocrSucceededPages.add(pageIndex);
          ocrReplacedPages.add(pageIndex);
          hybridOcrPages.push({
            pageKey: `pdf:page:${pageIndex + 1}`,
            pageResult: { ...result, pageIndex },
          });
          if (pageDoc.warnings.some(w => w.code === 'ocr-low-confidence')) hybridOcrLowConfidence = true;
        }
        return;
      }
      if (mode === 'invisible') {
        const pageDoc = reconstructOcrDocument([result], { filterRuby: ocrSettings.filterRuby });
        const ocrParagraphs = pageDoc.text.split('\n').filter(line => line.trim().length > 0);
        if (ocrParagraphs.length > 0) {
          ocrParagraphsByPage.set(pageIndex, ocrParagraphs);
          ocrSucceededPages.add(pageIndex);
          ocrReplacedPages.add(pageIndex);
          hybridOcrPages.push({
            pageKey: `pdf:page:${pageIndex + 1}`,
            pageResult: { ...result, pageIndex },
          });
          if (pageDoc.warnings.some(w => w.code === 'ocr-low-confidence')) hybridOcrLowConfidence = true;
        }
        return;
      }

      const page = pageIndex === 0 && firstPage ? firstPage : await doc.getPage(pageIndex + 1);
      try {
        const content = await page.getTextContent({ includeMarkedContent: true });
        const grouped = groupPdfTextContent(
          pdfItemsInViewport(content.items, pageViewportSize),
          content.styles,
          pageViewportSize.width,
          pageViewportSize.height,
          pageViewportSize.rotation !== page.rotate,
        );
        const outsideBoxes = result.boxes.flatMap(box => keepOcrOutsidePdfText(box, result, grouped.groups));
        if (outsideBoxes.length > 0) {
          hybridOcrPages.push({
            pageKey: `pdf:page:${pageIndex + 1}`,
            pageResult: { ...result, pageIndex },
          });
          const outsideDoc = reconstructOcrDocument(
            [{ ...result, boxes: outsideBoxes }],
            { filterRuby: ocrSettings.filterRuby },
          );
          const outsideParagraphs = outsideDoc.text.split('\n').filter(line => line.trim().length > 0);
          const outsideChars = outsideDoc.text.replace(/\s+/g, '').length;
          if (outsideChars >= 4 && outsideParagraphs.length > 0) {
            ocrParagraphsByPage.set(pageIndex, outsideParagraphs);
            ocrSucceededPages.add(pageIndex);
          }
        }
      } finally {
        if (page !== firstPage) {
          try {
            page.cleanup?.();
          } catch {
            // Ignore cleanup errors.
          }
        }
      }
    };

    const totalOcrPages = ocrTargets.length;
    if (totalOcrPages > 0) {
      const hybridStart = Math.min(80, Math.max(25, tracker.getPercent()));
      const hybridSpan = Math.max(4, 84 - hybridStart);
      tracker.emit({ stage: 'ocr', current: 0, total: totalOcrPages }, hybridStart + 1);
      await tracker.maybeYield(true);
      let ocrDone = 0;

      if (options.recognizePage) {
        for (const target of ocrTargets) {
          throwIfAborted(options.signal);
          const page = target.pageIndex === 0 && firstPage ? firstPage : await doc.getPage(target.pageIndex + 1);
          try {
            const result = await recognizePdfPage(
              page,
              target.pageIndex,
              target.pageViewportSize,
              options,
              ocrSettings.filterRuby,
            );
            await applyHybridOcrResult(target, result);
          } catch (error) {
            if (error instanceof ImportError && error.code === 'cancelled') throw error;
            if (options.signal?.aborted) throw new ImportError('cancelled', 'Import cancelled');
            hybridOcrFailed += 1;
          } finally {
            ocrDone += 1;
            tracker.emit(
              { stage: 'ocr', current: ocrDone, total: totalOcrPages },
              hybridStart + (ocrDone / totalOcrPages) * hybridSpan,
            );
            if (page !== firstPage) {
              try {
                page.cleanup?.();
              } catch {
                // Ignore cleanup errors.
              }
            }
          }
        }
      } else {
        for (let chunkStart = 0; chunkStart < totalOcrPages; chunkStart += OCR_BATCH_CHUNK_SIZE) {
          throwIfAborted(options.signal);
          const chunkTargets = ocrTargets.slice(chunkStart, chunkStart + OCR_BATCH_CHUNK_SIZE);
          const chunkEntries: Array<{ target: HybridOcrTarget; canvas: HTMLCanvasElement }> = [];

          try {
            for (const target of chunkTargets) {
              throwIfAborted(options.signal);
              const page = target.pageIndex === 0 && firstPage ? firstPage : await doc.getPage(target.pageIndex + 1);
              try {
                const rendered = await renderOcrPageWithFallback(page, target.pageViewportSize, options);
                if (!rendered?.canvas) {
                  throw new ImportError('ocr-failed', 'No canvas available to run OCR on PDF page');
                }
                chunkEntries.push({ target, canvas: rendered.canvas });
                const rasterEquivalent = ocrDone + chunkEntries.length * 0.14;
                tracker.emit(
                  { stage: 'ocr', current: ocrDone, total: totalOcrPages },
                  hybridStart + (rasterEquivalent / totalOcrPages) * hybridSpan,
                );
                await tracker.maybeYield();
              } catch (error) {
                if (error instanceof ImportError && error.code === 'cancelled') throw error;
                if (options.signal?.aborted) throw new ImportError('cancelled', 'Import cancelled');
                hybridOcrFailed += 1;
                ocrDone += 1;
                tracker.emit(
                  { stage: 'ocr', current: Math.min(totalOcrPages, ocrDone), total: totalOcrPages },
                  hybridStart + (Math.min(totalOcrPages, ocrDone) / totalOcrPages) * hybridSpan,
                );
              } finally {
                if (page !== firstPage) {
                  try {
                    page.cleanup?.();
                  } catch {
                    // Ignore cleanup errors.
                  }
                }
              }
            }

            if (chunkEntries.length === 0) continue;

            const chunkBaseDone = ocrDone;
            const chunkResults = await recognizeImportBatch(
              chunkEntries.map(entry => ({ pageIndex: entry.target.pageIndex, canvas: entry.canvas })),
              {
                signal: options.signal,
                filterRuby: ocrSettings.filterRuby,
                chunkSize: OCR_BATCH_CHUNK_SIZE,
                onBatchProgress: eq => {
                  const effective = chunkBaseDone + chunkEntries.length * 0.14 + eq * 0.82;
                  tracker.emit(
                    { stage: 'ocr', current: Math.min(totalOcrPages, ocrDone), total: totalOcrPages },
                    hybridStart + (effective / totalOcrPages) * hybridSpan,
                  );
                },
                onPageSettled: () => {
                  ocrDone += 1;
                  const effective = chunkBaseDone + chunkEntries.length * 0.14 + (ocrDone - chunkBaseDone) * 0.82;
                  tracker.emit(
                    { stage: 'ocr', current: ocrDone, total: totalOcrPages },
                    hybridStart + (effective / totalOcrPages) * hybridSpan,
                  );
                },
              },
            );

            for (const [i, entry] of chunkEntries.entries()) {
              throwIfAborted(options.signal);
              const res = chunkResults[i];
              if (!res) {
                hybridOcrFailed += 1;
                continue;
              }
              try {
                await applyHybridOcrResult(entry.target, res);
              } catch (error) {
                throwIfAborted(options.signal);
                if (toImportError(error).code === 'cancelled') throw error;
                hybridOcrFailed += 1;
              }
              await tracker.maybeYield();
            }
            tracker.emit(
              { stage: 'ocr', current: ocrDone, total: totalOcrPages },
              hybridStart + (ocrDone / totalOcrPages) * hybridSpan,
            );
          } finally {
            for (const entry of chunkEntries) {
              releaseCanvas(entry.canvas);
            }
          }
        }
      }
    }
  }

  const imageCandidates = pageStats.filter(stat => {
    const { pageIndex } = stat;
    if (pageIndex === 0 && canRenderCover) return false;
    if (ocrReplacedPages.has(pageIndex) || imageFreePages.has(pageIndex)) return false;
    return pageSizes.has(pageIndex);
  });
  if (imageCandidates.length > 0) {
    const imgStart = tracker.getPercent();
    const imgSpan = Math.max(2, 88 - imgStart);
    for (let candIdx = 0; candIdx < imageCandidates.length; candIdx += 1) {
      const { pageIndex, pageChars } = imageCandidates[candIdx];
      const pageViewportSize = pageSizes.get(pageIndex);
      if (!pageViewportSize) continue;

      throwIfAborted(options.signal);
      const page = pageIndex === 0 && firstPage ? firstPage : await doc.getPage(pageIndex + 1);
      try {
        const extracted = await extractPageImages(page, pageIndex, pageViewportSize, {
          signal: options.signal,
          encodeImage: options.encodeImage,
          ops: options.ops,
          pageTextChars: pageChars,
          seen: seenImages,
        });
        extractedImages.push(...extracted.images);
        imagesFailed += extracted.failed;
        tracker.emit(
          { stage: 'images', current: candIdx + 1, total: imageCandidates.length },
          imgStart + ((candIdx + 1) / imageCandidates.length) * imgSpan,
        );
        await tracker.maybeYield();
      } finally {
        if (page !== firstPage) {
          try {
            page.cleanup?.();
          } catch {
            // Ignore cleanup errors.
          }
        }
      }
    }
  }

  // Measure body type away from the outer margins: a short page can carry more running-head and
  // folio lines than body lines, and counting those would make the body look smaller than it is.
  const activeVisualLines = ocrReplacedPages.size > 0
    ? visualLines.filter(line => !ocrReplacedPages.has(line.pageIndex))
    : visualLines;
  const pageHeightForCleanup = bodyGlyphHeight(
    activeVisualLines
      .filter(line => {
        if (line.rotated || line.height <= 0) return false;
        const size = pageSizes.get(line.pageIndex);
        if (!size) return true;
        return line.y <= size.height * 0.94 && line.y >= size.height * 0.06;
      })
      .map(line => line.height),
  );
  const cleaned = stripRunningHeads(activeVisualLines, pageSizes, pageHeightForCleanup);
  const linesForAssembly = cleaned.lines;

  // A tategaki page drawn with a horizontal font arrives as one glyph per item, so the paragraph
  // joiner would otherwise turn every character into its own line. Rebuild the columns first:
  // glyphs at one x read top to bottom, columns right to left. A page pdf.js already reports
  // column by column only needs the reading order fixed.
  const logicalLines: VisualLine[] = [];
  const verticalTop = new Map<number, number>();
  const verticalStep = new Map<number, number>();
  for (const pageIndex of [...new Set(linesForAssembly.map(line => line.pageIndex))]) {
    const pageLines = linesForAssembly.filter(line => line.pageIndex === pageIndex);
    const pageHeights = pageLines.filter(line => !line.rotated && line.height > 0).map(line => line.height);
    const bodyHeight = bodyGlyphHeight(pageHeights);
    const tolerance = Math.max(1, bodyHeight * 0.25);
    // Source ruby is set much smaller than the body; the app annotates the text again, so those
    // glyphs are left out of the columns instead of being read as text.
    const bodyLines = pageLines.filter(line => !line.rotated && (bodyHeight <= 0 || line.height >= bodyHeight * 0.6));
    const rotatedLines = pageLines.filter(line => line.rotated);
    let columns: VisualLine[] | null = null;
    let remainingRotated: VisualLine[] = rotatedLines;
    if (pageIsVertical(pageLines, bodyHeight)) {
      const verticalBodyLines = pageLines.filter(line => bodyHeight <= 0 || line.height >= bodyHeight * 0.6);
      columns = glyphColumns(verticalBodyLines, tolerance, bodyHeight);
      remainingRotated = [];
    } else if (isTopAlignedColumnPage(pageLines)) {
      columns = bodyLines;
    }
    if (!columns) {
      // A horizontal page split into one item per glyph: drop small ruby runs before rejoining baselines.
      const horizontalBody = pageLines.filter(line => bodyHeight <= 0 || line.height >= bodyHeight * 0.6);
      logicalLines.push(
        ...mergeGlyphRuns(horizontalBody, bodyHeight).filter(line => !PAGE_NUMBER_RE.test(line.text)),
      );
      continue;
    }
    columns.sort((a, b) => b.x - a.x);
    const rawPageTop = columns.length > 0 ? Math.max(...columns.map(line => line.y)) : 0;
    const verticalColumns = columns
      .map(line => ({ ...line, vertical: true }))
      .filter(
        line =>
          !PAGE_NUMBER_RE.test(line.text) ||
          (columns.length > 1 && bodyHeight > 0 && rawPageTop - line.y <= bodyHeight * 3),
      );
    logicalLines.push(
      ...verticalColumns,
      ...remainingRotated.filter(line => !PAGE_NUMBER_RE.test(line.text)),
    );
    if (verticalColumns.length > 0) {
      verticalTop.set(pageIndex, Math.max(...verticalColumns.map(line => line.y)));
    }
    const steps: number[] = [];
    for (let index = 1; index < verticalColumns.length; index += 1) {
      steps.push(Math.abs(verticalColumns[index - 1].x - verticalColumns[index].x));
    }
    verticalStep.set(pageIndex, computeMedian(steps.filter(step => step > 0)));
  }

  // Source layout for batch export: page size from page 1, direction by character majority, and the
  // median glyph size (vertical glyphs are rotated, so their size lives in transform[0]).
  const verticalByFont = textCharCount > 0 && verticalCharCount * 2 > textCharCount;
  const verticalChars = logicalLines
    .filter(line => line.vertical)
    .reduce((sum, line) => sum + glyphLength(line.text), 0);
  const totalLogicalChars = logicalLines.reduce((sum, line) => sum + glyphLength(line.text), 0);
  const vertical = verticalByFont || (totalLogicalChars > 0 && verticalChars * 2 > totalLogicalChars);

  // Layout measures for horizontal text: the usual distance between baselines (a paragraph gap is clearly
  // more than that) and each page's left margin (a first line set in from it is a paragraph indent).
  const horizontalLines = logicalLines.filter(line => !line.rotated && !line.vertical && line.height > 0);
  const medianLineHeight = computeMedian(horizontalLines.map(line => line.height));
  const medianVerticalHeight = computeMedian(
    logicalLines.filter(line => line.vertical && line.height > 0).map(line => line.height),
  );
  // Indentation of a tategaki paragraph is measured against the same glyph size as a horizontal one.
  const paragraphHeight = medianLineHeight || medianVerticalHeight;
  const baselineSteps: number[] = [];
  const leftMargin = new Map<number, number>();
  let previousHorizontal: VisualLine | null = null;
  for (const line of logicalLines) {
    if (line.rotated || line.vertical) {
      previousHorizontal = null;
      continue;
    }
    leftMargin.set(line.pageIndex, Math.min(leftMargin.get(line.pageIndex) ?? Infinity, line.x));
    if (previousHorizontal && previousHorizontal.pageIndex === line.pageIndex) {
      baselineSteps.push(Math.abs(previousHorizontal.y - line.y));
    }
    previousHorizontal = line;
  }
  const medianStep = computeMedian(baselineSteps.filter(step => step > 0));

  // A layout is only worth storing when both the page size and a glyph size are known.
  // Horizontal text measures its size as the visual line height; vertical glyphs are rotated, so their
  // size lives in transform[0]. The fallback keeps a vertical page with no measured advance usable.
  const layoutFontSize = vertical
    ? (computeMedian(verticalGlyphWidths) || medianVerticalHeight || computeMedian(logicalLines.map(line => line.height).filter(height => height > 0)))
    : medianLineHeight;
  // Rounded to 0.1 so a stored layout survives a JSON round-trip without float noise.
  const pdfLayout: PdfLayout | undefined = pageSize && layoutFontSize > 0
    ? {
      pageWidth: roundTenth(pageSize.width),
      pageHeight: roundTenth(pageSize.height),
      vertical,
      fontSize: roundTenth(layoutFontSize),
    }
    : undefined;

  const headings = findHeadingLines(logicalLines, paragraphHeight);
  const paragraphs: string[] = [];
  const paragraphFirst: { pageIndex: number; y: number }[] = [];
  const firstParaStartingOnPage = new Map<number, number>();
  const firstParaTouchingPage = new Map<number, number>();
  const autoChapterStarts: ImportedChapter[] = [];
  let prevLine: VisualLine | null = null;

  const ocrPageQueue = [...ocrParagraphsByPage.keys()].sort((a, b) => a - b);
  let ocrQueuePos = 0;
  const flushOcrPagesUpTo = (limitPageIndex: number) => {
    while (ocrQueuePos < ocrPageQueue.length && ocrPageQueue[ocrQueuePos] <= limitPageIndex) {
      const ocrPageIdx = ocrPageQueue[ocrQueuePos];
      ocrQueuePos += 1;
      const ocrParas = ocrParagraphsByPage.get(ocrPageIdx) ?? [];
      for (const para of ocrParas) {
        const paraIndex = paragraphs.length;
        paragraphs.push(para);
        paragraphFirst.push({ pageIndex: ocrPageIdx, y: 0 });
        if (!firstParaStartingOnPage.has(ocrPageIdx)) firstParaStartingOnPage.set(ocrPageIdx, paraIndex);
        if (!firstParaTouchingPage.has(ocrPageIdx)) firstParaTouchingPage.set(ocrPageIdx, paraIndex);
      }
      prevLine = null;
    }
  };

  for (const line of logicalLines) {
    flushOcrPagesUpTo(line.pageIndex - 1);
    const heading = headings.get(line);
    let startNewParagraph = false;
    if (!prevLine) {
      startNewParagraph = true;
    } else if (heading) {
      // A chapter title always starts its own line, even when the previous line has no closing punctuation.
      startNewParagraph = true;
    } else if (headings.has(prevLine)) {
      // Body text after a heading always starts a new paragraph, even without punctuation.
      startNewParagraph = true;
    } else if (PARA_START_RE.test(line.text)) {
      startNewParagraph = true;
    } else if (PARA_END_RE.test(prevLine.text)) {
      startNewParagraph = true;
    } else if (line.vertical !== prevLine.vertical || line.rotated !== prevLine.rotated) {
      // A horizontal title/author block and tategaki body text never share a paragraph. Joining them
      // used to glue a title-page author name onto the first column of the copyright page.
      startNewParagraph = true;
    } else if (line.vertical && prevLine.vertical) {
      // Tategaki columns: a blank column on the same page is a paragraph gap, and a column that
      // starts below the page's top margin is an indented first line — the vertical counterparts
      // of the two horizontal rules below.
      const columnStep = verticalStep.get(line.pageIndex) ?? 0;
      const top = verticalTop.get(line.pageIndex);
      if (line.pageIndex === prevLine.pageIndex && columnStep > 0 && Math.abs(prevLine.x - line.x) > 1.5 * columnStep) {
        startNewParagraph = true;
      } else if (top !== undefined && paragraphHeight > 0 && top - line.y > 0.5 * paragraphHeight) {
        startNewParagraph = true;
      }
    } else if (
      !prevLine.vertical &&
      !line.vertical &&
      prevLine.pageIndex === line.pageIndex &&
      !prevLine.rotated &&
      !line.rotated &&
      medianStep > 0 &&
      Math.abs(prevLine.y - line.y) > 1.5 * medianStep
    ) {
      startNewParagraph = true;
    } else if (
      !line.vertical &&
      !line.rotated &&
      medianLineHeight > 0 &&
      line.x - (leftMargin.get(line.pageIndex) ?? line.x) > 0.5 * medianLineHeight
    ) {
      startNewParagraph = true;
    }

    if (startNewParagraph) {
      const paraIndex = paragraphs.length;
      paragraphs.push(line.text);
      paragraphFirst.push({ pageIndex: line.pageIndex, y: line.y });
      if (heading) autoChapterStarts.push({ title: heading.title, startLine: paraIndex, level: heading.level, page: line.pageIndex + 1 });
      if (!firstParaStartingOnPage.has(line.pageIndex)) {
        firstParaStartingOnPage.set(line.pageIndex, paraIndex);
      }
      if (!firstParaTouchingPage.has(line.pageIndex)) {
        firstParaTouchingPage.set(line.pageIndex, paraIndex);
      }
    } else {
      const paraIndex = paragraphs.length - 1;
      const currentPara = paragraphs[paraIndex];
      const prevChar = currentPara[currentPara.length - 1] || '';
      const nextChar = line.text[0] || '';
      const sep = asciiJoin(prevChar, nextChar);
      paragraphs[paraIndex] = currentPara + sep + line.text;
      if (!firstParaTouchingPage.has(line.pageIndex)) {
        firstParaTouchingPage.set(line.pageIndex, paraIndex);
      }
    }

    prevLine = line;
  }
  flushOcrPagesUpTo(doc.numPages - 1);

  const extractedChars = paragraphs.reduce((sum, para) => sum + para.replace(/\s+/g, '').length, 0);
  // Short OCR results must not trigger a second whole-book pass that discards the native text.
  const preserveNativeText = hasNativeBody && extractedChars > 0 &&
    (ocrTargets.length > 0 || (options.ocr !== 'force' && imageFreePages.size === doc.numPages));
  if (extractedChars < minChars && !preserveNativeText) {
    if (canUseOcr) {
      return await ocrScannedPdf(doc, fileName, firstPage, pageSizes, options, ocrSettings.filterRuby, tracker);
    }
    throw new ScannedPdfError();
  }

  const fallbackTitle = cleanDownloadTitle(stripExtension(fileName));
  throwIfAborted(options.signal);
  const { title, author, description, language, publisher, publishedAt, identifier } = await readPdfMetadata(doc, fallbackTitle);

  // Outline chapters, depth preserved. A parent without a destination promotes its children.
  throwIfAborted(options.signal);
  const outlineChapters = await readPdfOutlineChapters(
    doc,
    pageIndex => firstParaStartingOnPage.get(pageIndex) ?? firstParaTouchingPage.get(pageIndex),
  );

  tracker.emit({ stage: 'chapters', current: 1, total: 1 }, 90);
  await tracker.maybeYield();
  const warnings: ImportWarning[] = [];
  const chapters = outlineChapters.length > 0
    ? outlineChapters
    : autoChapterStarts.length >= 2
      ? autoChapterStarts
      : [];
  if (outlineChapters.length === 0 && autoChapterStarts.length >= 2) {
    warnings.push({ code: 'auto-chapters', count: autoChapterStarts.length });
  }
  if (cleaned.removed > 0) {
    warnings.push({ code: 'running-heads-removed', count: cleaned.removed });
  }
  if (ocrSucceededPages.size > 0) {
    warnings.push({ code: 'ocr-recognized', count: ocrSucceededPages.size });
  }
  if (hybridOcrLowConfidence) {
    warnings.push({ code: 'ocr-low-confidence' });
  }
  if (hybridOcrFailed > 0) {
    warnings.push({ code: 'ocr-pages-failed', count: hybridOcrFailed });
  }

  // Cover: render page 1. A rendered cover replaces page-1 image extraction, so a full-page cover
  // scan is not stored twice.
  throwIfAborted(options.signal);
  const cover = await renderPdfCover(firstPage, pageSize?.rotation, options, tracker);
  if (!cover) warnings.push({ code: 'missing-cover' });

  // Image lines use the shared `￼img-N` shape, so ids are renumbered across pages.
  extractedImages.forEach((image, index) => {
    image.id = `img-${index + 1}`;
  });
  // Illustrations are inserted at the head of their page; chapter and page mappings shift by the
  // number of image lines that precede them.
  const images: ImportedBookImage[] = extractedImages.map(image => ({
    id: image.id,
    mime: image.mime,
    data: image.data,
  }));
  if (imagesFailed > 0) warnings.push({ code: 'images-skipped', count: imagesFailed });
  const inserted = insertImages(paragraphs, paragraphFirst, extractedImages);
  const text = inserted.lines.join('\n');
  const mappedChapters = chapters
    .map(chapter => ({
      ...chapter,
      startLine: inserted.paragraphLine[chapter.startLine] ?? chapter.startLine,
    }))
    .sort((a, b) => a.startLine - b.startLine);
  const finalChapters = refineChapterStarts(mappedChapters, inserted.lines);

  // A page can open with an illustration and have no text of its own (cover, colour page, contents
  // scan). Mapping those pages to their first image line keeps the reader's original-page HUD correct
  // for image lines instead of showing nothing until the first text page.
  const firstImageLine = new Map<number, number>();
  for (const image of extractedImages) {
    const line = inserted.imageLines.get(image.id);
    if (line === undefined) continue;
    const current = firstImageLine.get(image.pageIndex);
    if (current === undefined || line < current) firstImageLine.set(image.pageIndex, line);
  }
  const pageStarts: number[] = [];
  let lastStart = -1;
  for (let pageIndex = 0; pageIndex < doc.numPages; pageIndex += 1) {
    const paragraphIndex = firstParaTouchingPage.get(pageIndex);
    const textLine = paragraphIndex === undefined ? undefined : inserted.paragraphLine[paragraphIndex];
    const imageLine = firstImageLine.get(pageIndex);
    const raw = textLine === undefined
      ? imageLine
      : imageLine === undefined ? textLine : Math.min(textLine, imageLine);
    // A paragraph can span a page break; keep the mapping non-decreasing so it survives validation.
    const start = raw === undefined ? -1 : Math.max(raw, lastStart);
    if (start >= 0) lastStart = start;
    pageStarts.push(start);
  }

  let pageLabels: string[] | undefined;
  try {
    const labels = await doc.getPageLabels?.();
    if (Array.isArray(labels) && labels.length === doc.numPages) {
      pageLabels = labels.map(label => sanitizeText(String(label ?? '')).slice(0, 40));
    }
  } catch {
    // Page labels are optional.
  }

  tracker.emit({ stage: 'done', current: 1, total: 1 }, 96);
  return {
    title,
    author,
    text,
    overrides: [],
    chapters: finalChapters,
    images,
    warnings,
    ...(description ? { description } : {}),
    ...(language ? { language } : {}),
    ...(publisher ? { publisher } : {}),
    ...(publishedAt ? { publishedAt } : {}),
    ...(identifier ? { identifier } : {}),
    ...(pdfLayout ? { pdfLayout } : {}),
    ...(pageStarts.length ? { pageStarts } : {}),
    ...(pageLabels ? { pageLabels } : {}),
    ...(cover ? { cover } : {}),
    ...(hybridOcrPages.length ? { ocrPages: hybridOcrPages } : {}),
  };
  } finally {
    try {
      await doc.destroy?.();
    } catch {
      // Releasing pdf.js worker resources must not mask or fail an import.
    }
  }
}
