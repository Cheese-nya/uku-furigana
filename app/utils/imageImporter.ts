import type { ImportOptions, ImportWarning, ImportedBook, ImportedBookImage } from './bookAssets';
import { cleanScriptTitle } from './docxImporter';
import { ImportError, throwIfAborted, toImportError } from './importErrors';
import { reconstructOcrDocument, type OcrEmbeddedImage } from './ocrLayout';
import { recognizeCanvas, recognizePagesWithService } from './ocrService';
import { loadOcrSettings } from './ocrSettings';
import type { OcrEngineUsed, OcrFigureBox, OcrPageResult } from './ocrTypes';

export const MAX_OCR_LONG_SIDE = 1600;
export const MAX_OCR_SPREAD_LONG_SIDE = 2200;
export const OCR_SPREAD_ASPECT_THRESHOLD = 1.25;
const MAX_COVER_LONG_SIDE = 600;
const MAX_ILLUSTRATION_LONG_SIDE = 1600;
const OCR_BATCH_CHUNK_SIZE = 6;
const FULL_PAGE_ILLUST_MAX_CHARS = 15;
const INLINE_FIGURE_MIN_SIDE = 120;
const INLINE_FIGURE_MIN_AREA_RATIO = 0.12;
const INLINE_FIGURE_MAX_TEXT_OVERLAP = 0.35;

export interface OcrIllustrationHooks {
  /** Test seam: encode an OCR full-page illustration (`rect` omitted) or inline DEIM figure crop. */
  encodeOcrFigure?: (
    pageIndex: number,
    canvas: HTMLCanvasElement | undefined,
    rect?: OcrFigureBox,
  ) => Promise<{ mime: string; data: Uint8Array } | null>;
  /** Test seam: detect whether an OCR-rendered page canvas is blank. */
  isBlankOcrCanvas?: (canvas: HTMLCanvasElement) => boolean;
}

export interface ImageImportOptions extends ImportOptions, OcrIllustrationHooks {
  /** Test seam: provide a decoded canvas for an image file without browser Image/createObjectURL. */
  decodeImageCanvas?: (file: File, pageIndex: number) => Promise<HTMLCanvasElement | null>;
}

/** Adaptive OCR target long side: 2200px for landscape two-page spreads, 1600px otherwise. */
export function computeOcrTargetLongSide(width: number, height: number): number {
  return width > 0 && height > 0 && width > height * OCR_SPREAD_ASPECT_THRESHOLD
    ? MAX_OCR_SPREAD_LONG_SIDE
    : MAX_OCR_LONG_SIDE;
}

export function releaseCanvas(canvas: HTMLCanvasElement | null | undefined): void {
  if (!canvas) return;
  try {
    canvas.width = 0;
    canvas.height = 0;
  } catch {
    // Best-effort canvas memory release.
  }
}

function stripFileExt(name: string): string {
  const base = name.replace(/^.*[/\\]/, '');
  const stripped = base.replace(/\.[^.]+$/, '').trim() || base;
  return /^(?:document|msf|primary|raw|image|video|audio|downloads?):\d+$/i.test(stripped) ? 'Untitled' : stripped;
}

function canvasToBlob(canvas: HTMLCanvasElement, mime: string, quality: number): Promise<Blob | null> {
  return new Promise(resolve => {
    if (typeof canvas.toBlob !== 'function') {
      resolve(null);
      return;
    }
    canvas.toBlob(blob => resolve(blob), mime, quality);
  });
}

/**
 * Sample a coarse 32x32 grid across the canvas; if fewer than 0.5% of sampled pixels deviate by
 * RGB Euclidean distance > 20 from the median uniform background, treat the page as blank.
 */
export function isBlankCanvas(canvas: HTMLCanvasElement): boolean {
  if (!canvas || canvas.width <= 0 || canvas.height <= 0) return true;
  if (typeof canvas.getContext !== 'function') return true;
  const ctx = canvas.getContext('2d');
  if (!ctx || typeof ctx.getImageData !== 'function') return true;
  const { width, height } = canvas;
  let data: Uint8ClampedArray;
  try {
    data = ctx.getImageData(0, 0, width, height).data;
  } catch {
    return true;
  }
  const cols = Math.min(32, width);
  const rows = Math.min(32, height);
  const totalSamples = cols * rows;
  if (totalSamples === 0) return true;

  const rs = new Uint8Array(totalSamples);
  const gs = new Uint8Array(totalSamples);
  const bs = new Uint8Array(totalSamples);
  let idx = 0;
  for (let gy = 0; gy < rows; gy += 1) {
    const y = Math.min(height - 1, Math.floor(((gy + 0.5) * height) / rows));
    for (let gx = 0; gx < cols; gx += 1) {
      const x = Math.min(width - 1, Math.floor(((gx + 0.5) * width) / cols));
      const off = (y * width + x) * 4;
      const a = data[off + 3] ?? 255;
      if (a < 16) {
        rs[idx] = 255;
        gs[idx] = 255;
        bs[idx] = 255;
      } else {
        rs[idx] = data[off] ?? 255;
        gs[idx] = data[off + 1] ?? 255;
        bs[idx] = data[off + 2] ?? 255;
      }
      idx += 1;
    }
  }

  const sortedR = Uint8Array.from(rs).sort();
  const sortedG = Uint8Array.from(gs).sort();
  const sortedB = Uint8Array.from(bs).sort();
  const mid = totalSamples >> 1;
  const bgR = sortedR[mid];
  const bgG = sortedG[mid];
  const bgB = sortedB[mid];

  const thresholdSq = 20 * 20;
  let deviating = 0;
  for (let i = 0; i < totalSamples; i += 1) {
    const dr = rs[i] - bgR;
    const dg = gs[i] - bgG;
    const db = bs[i] - bgB;
    if (dr * dr + dg * dg + db * db > thresholdSq) {
      deviating += 1;
    }
  }
  return deviating / totalSamples < 0.005;
}

/** Downscale full canvas or crop `rect` to JPEG 0.85 bounded by `maxLongSide`. */
export async function encodeCanvasAsJpeg(
  canvas: HTMLCanvasElement,
  maxLongSide: number,
  rect?: { x: number; y: number; width: number; height: number },
): Promise<{ mime: string; data: Uint8Array } | null> {
  if (typeof document === 'undefined' || !canvas || canvas.width <= 0 || canvas.height <= 0) {
    return null;
  }
  let sx = 0;
  let sy = 0;
  let sw = canvas.width;
  let sh = canvas.height;
  if (rect) {
    sx = Math.max(0, Math.min(canvas.width - 1, Math.floor(rect.x)));
    sy = Math.max(0, Math.min(canvas.height - 1, Math.floor(rect.y)));
    const ex = Math.max(sx + 1, Math.min(canvas.width, Math.ceil(rect.x + rect.width)));
    const ey = Math.max(sy + 1, Math.min(canvas.height, Math.ceil(rect.y + rect.height)));
    sw = ex - sx;
    sh = ey - sy;
  }
  if (sw <= 0 || sh <= 0) return null;

  const scale = Math.min(1, maxLongSide / Math.max(sw, sh));
  const dw = Math.max(1, Math.round(sw * scale));
  const dh = Math.max(1, Math.round(sh * scale));
  const out = document.createElement('canvas');
  out.width = dw;
  out.height = dh;
  try {
    const ctx = out.getContext('2d');
    if (!ctx) return null;
    ctx.drawImage(canvas, sx, sy, sw, sh, 0, 0, dw, dh);
    const blob = await canvasToBlob(out, 'image/jpeg', 0.85);
    if (!blob) return null;
    return { mime: 'image/jpeg', data: new Uint8Array(await blob.arrayBuffer()) };
  } finally {
    releaseCanvas(out);
  }
}

export async function encodeCanvasCover(
  canvas: HTMLCanvasElement,
): Promise<{ mime: string; data: Uint8Array } | undefined> {
  const encoded = await encodeCanvasAsJpeg(canvas, MAX_COVER_LONG_SIDE);
  return encoded ?? undefined;
}

function countRecognizedBodyChars(result: OcrPageResult, filterRuby: boolean): number {
  let count = 0;
  for (const box of result.boxes) {
    if (box.role === 'figure' || box.role === 'running-head' || box.role === 'ad') continue;
    if (filterRuby && box.role === 'ruby') continue;
    count += box.text.replace(/\s+/g, '').length;
  }
  return count;
}

/**
 * Extract full-page illustrations (`pageIndex > 0`, `< 15` body chars, non-blank) and inline DEIM
 * `figures` (min 120px side, >= 12% page area, < 35% text overlap) from one OCR page.
 */
export async function extractOcrPageIllustrations(
  pageIndex: number,
  result: OcrPageResult,
  canvas: HTMLCanvasElement | undefined,
  filterRuby: boolean,
  hooks: OcrIllustrationHooks,
  bookImages: ImportedBookImage[],
  embeddedImages: OcrEmbeddedImage[],
): Promise<void> {
  const bodyChars = countRecognizedBodyChars(result, filterRuby);

  if (bodyChars < FULL_PAGE_ILLUST_MAX_CHARS) {
    if (pageIndex <= 0) return;
    if (canvas) {
      if (hooks.isBlankOcrCanvas) {
        if (hooks.isBlankOcrCanvas(canvas)) return;
      } else if (typeof canvas.getContext === 'function') {
        if (isBlankCanvas(canvas)) return;
      }
    }
    const encoded = hooks.encodeOcrFigure
      ? await hooks.encodeOcrFigure(pageIndex, canvas, undefined)
      : (canvas ? await encodeCanvasAsJpeg(canvas, MAX_ILLUSTRATION_LONG_SIDE) : null);
    if (!encoded) return;
    const id = `img-${bookImages.length + 1}`;
    bookImages.push({ id, mime: encoded.mime, data: encoded.data });
    embeddedImages.push({ id, pageIndex, fullPage: true });
    return;
  }

  const figures = result.figures;
  if (!figures || figures.length === 0) return;
  const pageWidth = result.pageWidth || canvas?.width || 0;
  const pageHeight = result.pageHeight || canvas?.height || 0;
  const pageArea = pageWidth * pageHeight;
  if (pageArea <= 0) return;

  for (const fig of figures) {
    if (fig.width < INLINE_FIGURE_MIN_SIDE || fig.height < INLINE_FIGURE_MIN_SIDE) continue;
    const figArea = fig.width * fig.height;
    if (figArea / pageArea < INLINE_FIGURE_MIN_AREA_RATIO) continue;

    let textOverlapArea = 0;
    for (const box of result.boxes) {
      if (box.role === 'figure' || box.text.trim().length === 0) continue;
      if (filterRuby && box.role === 'ruby') continue;
      const ix1 = Math.max(fig.x, box.x);
      const iy1 = Math.max(fig.y, box.y);
      const ix2 = Math.min(fig.x + fig.width, box.x + box.width);
      const iy2 = Math.min(fig.y + fig.height, box.y + box.height);
      if (ix2 > ix1 && iy2 > iy1) {
        textOverlapArea += (ix2 - ix1) * (iy2 - iy1);
      }
    }
    if (textOverlapArea / figArea >= INLINE_FIGURE_MAX_TEXT_OVERLAP) continue;

    let encoded: { mime: string; data: Uint8Array } | null = null;
    if (hooks.encodeOcrFigure) {
      encoded = await hooks.encodeOcrFigure(pageIndex, canvas, fig);
    } else if (canvas) {
      const sx = pageWidth > 0 ? canvas.width / pageWidth : 1;
      const sy = pageHeight > 0 ? canvas.height / pageHeight : 1;
      encoded = await encodeCanvasAsJpeg(canvas, MAX_ILLUSTRATION_LONG_SIDE, {
        x: fig.x * sx,
        y: fig.y * sy,
        width: fig.width * sx,
        height: fig.height * sy,
      });
    }
    if (!encoded) continue;
    const id = `img-${bookImages.length + 1}`;
    bookImages.push({ id, mime: encoded.mime, data: encoded.data });
    embeddedImages.push({
      id,
      pageIndex,
      x: fig.x,
      y: fig.y,
      width: fig.width,
      height: fig.height,
    });
  }
}

function emptyOcrPageResult(pageIndex: number): OcrPageResult {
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

async function decodeBlobToCanvas(
  blob: Blob,
  maxLongSide?: number,
  signal?: AbortSignal,
): Promise<HTMLCanvasElement> {
  throwIfAborted(signal);
  if (typeof document === 'undefined' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
    throw new ImportError('ocr-failed', 'Browser canvas is unavailable for image OCR');
  }
  const url = URL.createObjectURL(blob);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new ImportError('corrupt-file', 'Unable to decode image'));
      el.src = url;
    });
    throwIfAborted(signal);
    const naturalW = img.naturalWidth || img.width;
    const naturalH = img.naturalHeight || img.height;
    if (naturalW <= 0 || naturalH <= 0) {
      throw new ImportError('corrupt-file', 'Image has empty dimensions');
    }
    const targetLongSide = maxLongSide ?? computeOcrTargetLongSide(naturalW, naturalH);
    const scale = Math.min(1, targetLongSide / Math.max(naturalW, naturalH));
    const width = Math.max(1, Math.round(naturalW * scale));
    const height = Math.max(1, Math.round(naturalH * scale));
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      releaseCanvas(canvas);
      throw new ImportError('ocr-failed', 'Canvas 2D context unavailable');
    }
    ctx.drawImage(img, 0, 0, width, height);
    return canvas;
  } finally {
    URL.revokeObjectURL(url);
  }
}

export interface ImageOcrTextResult {
  text: string;
  defaultWritingMode: 'horizontal' | 'vertical';
  warnings: ImportWarning[];
  engineUsed: OcrEngineUsed;
}

/** Recognize one image file or pasted screenshot into reconstructed Japanese text. */
export async function recognizeImageToText(
  image: Blob,
  options: ImportOptions = {},
): Promise<ImageOcrTextResult> {
  throwIfAborted(options.signal);
  const settings = loadOcrSettings();
  let pageResult: OcrPageResult;

  if (options.recognizePage) {
    pageResult = await options.recognizePage({ pageIndex: 0, width: 0, height: 0 });
  } else {
    const canvas = await decodeBlobToCanvas(image, undefined, options.signal);
    try {
      pageResult = await recognizeCanvas(canvas, {
        signal: options.signal,
        filterRuby: settings.filterRuby,
      });
    } catch (error) {
      throw toImportError(error);
    } finally {
      releaseCanvas(canvas);
    }
  }

  const reconstructed = reconstructOcrDocument([pageResult], { filterRuby: settings.filterRuby });
  return {
    text: reconstructed.text,
    defaultWritingMode: reconstructed.defaultWritingMode,
    warnings: reconstructed.warnings,
    engineUsed: pageResult.engineUsed,
  };
}

/** Sort image files naturally so `page_2.png` comes before `page_10.png`. */
export function sortImageFilesNaturally(files: readonly File[]): File[] {
  return [...files].sort((a, b) =>
    a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }),
  );
}

/**
 * Import one or multiple image files as a structured book via local OCR, keeping natural page
 * order, page-1 cover, preserved illustrations, `pageStarts`, `defaultWritingMode`, and auto-detected chapters.
 */
export async function importImagesAsBook(
  files: readonly File[],
  options: ImageImportOptions = {},
): Promise<ImportedBook> {
  throwIfAborted(options.signal);
  if (files.length === 0) {
    throw new ImportError('empty-book', 'No image files provided');
  }

  const ordered = sortImageFilesNaturally(files);
  const settings = loadOcrSettings();
  const pages: OcrPageResult[] = new Array(ordered.length);
  const bookImages: ImportedBookImage[] = [];
  const embeddedImages: OcrEmbeddedImage[] = [];
  const illustrationHooks: OcrIllustrationHooks = {
    encodeOcrFigure: options.encodeOcrFigure,
    isBlankOcrCanvas: options.isBlankOcrCanvas,
  };
  let cover: { mime: string; data: Uint8Array } | undefined;
  let failedPages = 0;

  if (options.recognizePage) {
    for (let i = 0; i < ordered.length; i += 1) {
      throwIfAborted(options.signal);
      const file = ordered[i];
      options.onProgress?.({ stage: 'ocr', current: i + 1, total: ordered.length });

      let canvas: HTMLCanvasElement | null = null;
      try {
        if (options.decodeImageCanvas) {
          canvas = await options.decodeImageCanvas(file, i);
          if (i === 0 && !cover && canvas) {
            cover = await encodeCanvasCover(canvas).catch(() => undefined);
          }
        }
        const res = await options.recognizePage({
          pageIndex: i,
          width: canvas?.width ?? 0,
          height: canvas?.height ?? 0,
          ...(canvas ? { canvas } : {}),
        });
        const pageRes: OcrPageResult = { ...res, pageIndex: i };
        pages[i] = pageRes;
        await extractOcrPageIllustrations(
          i,
          pageRes,
          canvas ?? undefined,
          settings.filterRuby,
          illustrationHooks,
          bookImages,
          embeddedImages,
        );
      } catch (error) {
        if (options.signal?.aborted || (error instanceof Error && error.name === 'AbortError')) {
          throw error;
        }
        if (ordered.length === 1) {
          throw toImportError(error);
        }
        failedPages += 1;
        pages[i] = emptyOcrPageResult(i);
      } finally {
        releaseCanvas(canvas);
      }
    }
  } else {
    let completedPages = 0;
    options.onProgress?.({ stage: 'ocr', current: 0, total: ordered.length });

    for (let chunkStart = 0; chunkStart < ordered.length; chunkStart += OCR_BATCH_CHUNK_SIZE) {
      throwIfAborted(options.signal);
      const chunkEnd = Math.min(ordered.length, chunkStart + OCR_BATCH_CHUNK_SIZE);
      const chunkEntries: Array<{ pageIndex: number; canvas: HTMLCanvasElement }> = [];

      try {
        for (let pageIndex = chunkStart; pageIndex < chunkEnd; pageIndex += 1) {
          throwIfAborted(options.signal);
          const file = ordered[pageIndex];
          try {
            const decoded = options.decodeImageCanvas
              ? await options.decodeImageCanvas(file, pageIndex)
              : await decodeBlobToCanvas(file, undefined, options.signal);
            if (!decoded) {
              throw new ImportError('ocr-failed', 'Canvas unavailable for image OCR');
            }
            if (pageIndex === 0 && !cover) {
              cover = await encodeCanvasCover(decoded).catch(() => undefined);
            }
            chunkEntries.push({ pageIndex, canvas: decoded });
          } catch (error) {
            if (options.signal?.aborted || (error instanceof Error && error.name === 'AbortError')) {
              throw error;
            }
            if (ordered.length === 1) {
              throw toImportError(error);
            }
            failedPages += 1;
            pages[pageIndex] = emptyOcrPageResult(pageIndex);
            completedPages += 1;
            options.onProgress?.({ stage: 'ocr', current: completedPages, total: ordered.length });
          }
        }

        if (chunkEntries.length === 0) continue;

        const chunkBaseCompleted = completedPages;
        let chunkResults: Array<OcrPageResult | null> | null = null;
        try {
          const batchResults = await recognizePagesWithService(
            chunkEntries.map(entry => ({ pageIndex: entry.pageIndex, canvas: entry.canvas })),
            {
              signal: options.signal,
              filterRuby: settings.filterRuby,
              chunkSize: OCR_BATCH_CHUNK_SIZE,
              onPageDone: () => {
                completedPages += 1;
                options.onProgress?.({ stage: 'ocr', current: completedPages, total: ordered.length });
              },
            },
          );
          chunkResults = batchResults;
        } catch (error) {
          if (options.signal?.aborted || (error instanceof Error && error.name === 'AbortError')) {
            throw error;
          }
          if (ordered.length === 1) {
            throw toImportError(error);
          }
          // Fallback to per-page recognition so one failing image doesn't lose the whole chunk.
          completedPages = chunkBaseCompleted;
          chunkResults = [];
          for (const entry of chunkEntries) {
            throwIfAborted(options.signal);
            try {
              const singleRes = await recognizeCanvas(entry.canvas, {
                signal: options.signal,
                filterRuby: settings.filterRuby,
              });
              chunkResults.push(singleRes);
            } catch (singleErr) {
              if (options.signal?.aborted || (singleErr instanceof Error && singleErr.name === 'AbortError')) {
                throw singleErr;
              }
              failedPages += 1;
              pages[entry.pageIndex] = emptyOcrPageResult(entry.pageIndex);
              chunkResults.push(null);
            } finally {
              completedPages += 1;
              options.onProgress?.({
                stage: 'ocr',
                current: Math.min(ordered.length, completedPages),
                total: ordered.length,
              });
            }
          }
        }

        for (let idx = 0; idx < chunkEntries.length; idx += 1) {
          const entry = chunkEntries[idx];
          const res = chunkResults[idx];
          if (!res) continue;
          const pageRes: OcrPageResult = { ...res, pageIndex: entry.pageIndex };
          pages[entry.pageIndex] = pageRes;
          await extractOcrPageIllustrations(
            entry.pageIndex,
            pageRes,
            entry.canvas,
            settings.filterRuby,
            illustrationHooks,
            bookImages,
            embeddedImages,
          );
        }
      } finally {
        for (const entry of chunkEntries) {
          releaseCanvas(entry.canvas);
        }
      }
    }
  }

  for (let i = 0; i < pages.length; i += 1) {
    if (!pages[i]) pages[i] = emptyOcrPageResult(i);
  }

  const reconstructed = reconstructOcrDocument(pages, {
    filterRuby: settings.filterRuby,
    images: embeddedImages,
  });
  if (reconstructed.text.replace(/\s+/g, '').length === 0) {
    throw new ImportError('empty-book', '未从图片中识别出文字');
  }

  const warnings = [...reconstructed.warnings];
  if (!cover) warnings.push({ code: 'missing-cover' });
  if (failedPages > 0) warnings.push({ code: 'ocr-pages-failed', count: failedPages });

  const baseName = stripFileExt(ordered[0].name);
  const title = cleanScriptTitle(baseName) || 'Untitled';
  const pageLabels = ordered.map((_, idx) => String(idx + 1));

  options.onProgress?.({ stage: 'done', current: 1, total: 1 });
  return {
    title,
    author: '',
    text: reconstructed.text,
    overrides: [],
    chapters: reconstructed.chapters,
    images: bookImages,
    warnings,
    defaultWritingMode: reconstructed.defaultWritingMode,
    pageStarts: reconstructed.pageStarts,
    pageLabels,
    ...(cover ? { cover } : {}),
  };
}
