import { createPaintYielder, type ImportedBook, type ImportOptions } from './bookAssets';
import { openEpubPackage } from './epubPackage';
import { throwIfAborted } from './importErrors';
import { recognizeImportBatch } from './ocrService';

const EPUB_OCR_CHUNK_SIZE = 8;

export interface PrepareEpubOcrProgressExtras {
  /** Known upper bound of OCR target images across candidate spines (e.g. from spine scan). */
  expectedImages?: number;
  /** Fine-grained 0..1 fraction across all OCR batches/sub-batches without altering per-spine `options.onProgress`. */
  onFraction?: (fraction: number, currentSpine: number, totalSpines: number) => void;
}

export async function rasterizeEpubImage(image: { blobUrl: string }, signal?: AbortSignal): Promise<HTMLCanvasElement> {
  const img = new Image();
  const cancel = () => img.removeAttribute('src');
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    throwIfAborted(signal);
    img.src = image.blobUrl;
    await img.decode();
    throwIfAborted(signal);
    if (!img.naturalWidth || !img.naturalHeight) throw new Error('EPUB image has no intrinsic dimensions');
    const scale = Math.min(1, 1800 / Math.max(img.naturalWidth, img.naturalHeight));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Canvas 2D context unavailable for EPUB OCR');
    context.fillStyle = '#fff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(img, 0, 0, canvas.width, canvas.height);
    return canvas;
  } finally {
    signal?.removeEventListener('abort', cancel);
  }
}

export async function prepareEpubOcr(
  data: ArrayBuffer,
  paths: Set<string>,
  options: ImportOptions,
  extras?: PrepareEpubOcrProgressExtras,
) {
  const pages: NonNullable<ImportedBook['ocrPages']> = [];
  let failed = 0;
  throwIfAborted(options.signal);
  const maybeYield = createPaintYielder();
  const pkg = await openEpubPackage(data);
  const batch: Array<{
    pageIndex: number;
    pageKey: string;
    canvas: HTMLCanvasElement;
    spineIndex: number;
    endsSpine: boolean;
  }> = [];
  const releaseBatch = () => {
    for (const { canvas } of batch) canvas.width = canvas.height = 0;
    batch.length = 0;
  };
  try {
    const candidates = pkg.spine.flatMap((item, index) => (paths.has(item.zipPath) ? [index] : []));
    const total = candidates.length;
    if (total) options.onProgress?.({ stage: 'ocr', current: 0, total });
    let processed = 0;
    let nextPage = 0;
    let settledImages = 0;
    let totalEstimate = Math.max(1, extras?.expectedImages ?? total);
    const reportFraction = (completedEquivalent: number) => {
      if (!extras?.onFraction || !total) return;
      const denom = Math.max(totalEstimate, nextPage + failed, 1);
      const frac = Math.min(1, Math.max(0, completedEquivalent / denom));
      extras.onFraction(frac, processed, total);
    };
    const finishSpine = () => {
      processed += 1;
      options.onProgress?.({ stage: 'ocr', current: processed, total });
    };
    const flush = async () => {
      if (!batch.length) return;
      const batchSize = batch.length;
      const flushBase = settledImages;
      const results = await recognizeImportBatch(batch, {
        signal: options.signal,
        onBatchProgress: extras?.onFraction
          ? eq => reportFraction(flushBase + 0.12 * batchSize + 0.88 * eq)
          : undefined,
      });
      throwIfAborted(options.signal);
      settledImages += batchSize;
      for (const [i, item] of batch.entries()) {
        const pageResult = results[i];
        if (pageResult) pages.push({ pageKey: item.pageKey, pageResult });
        else failed += 1;
        if (item.endsSpine) finishSpine();
      }
      reportFraction(settledImages);
      releaseBatch();
      await maybeYield();
    };

    for (const index of candidates) {
      throwIfAborted(options.signal);
      const chapter = await pkg.renderSpineItem(index);
      throwIfAborted(options.signal);
      for (const image of chapter.isImageOnly ? chapter.images : []) {
        // A single XHTML file can contain an entire volume. Bound decoded canvases by image count.
        if (batch.length === EPUB_OCR_CHUNK_SIZE) await flush();
        throwIfAborted(options.signal);
        let canvas: HTMLCanvasElement;
        try {
          canvas = await rasterizeEpubImage(image, options.signal);
        } catch {
          throwIfAborted(options.signal);
          failed += 1;
          settledImages += 1;
          totalEstimate = Math.max(totalEstimate, nextPage + failed);
          continue;
        }
        if (canvas.width <= 64 || canvas.height <= 64) {
          canvas.width = canvas.height = 0;
          continue;
        }
        batch.push({
          pageIndex: nextPage++,
          pageKey: `epub:${chapter.zipPath}#${image.imageKey}`,
          canvas,
          spineIndex: index,
          endsSpine: false,
        });
        totalEstimate = Math.max(totalEstimate, nextPage + failed);
        reportFraction(settledImages + batch.length * 0.12);
        await maybeYield();
      }
      // This package is private to the importer. The canvases now own all pixels needed by OCR.
      pkg.releaseRenderedAssets();
      const last = batch.at(-1);
      if (last?.spineIndex === index) last.endsSpine = true;
      else finishSpine();
    }
    await flush();
    throwIfAborted(options.signal);
    return { pages, failed };
  } finally {
    releaseBatch();
    pkg.dispose();
  }
}
