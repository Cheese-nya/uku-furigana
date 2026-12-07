import type { ImportedBook, ImportOptions } from './bookAssets';
import { openEpubPackage } from './epubPackage';
import { throwIfAborted } from './importErrors';
import { recognizePagesWithService } from './ocrService';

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

export async function prepareEpubOcr(data: ArrayBuffer, paths: Set<string>, options: ImportOptions) {
  const pages: NonNullable<ImportedBook['ocrPages']> = [];
  let failed = 0;
  const pkg = await openEpubPackage(data);
  try {
    const candidates = pkg.spine.flatMap((item, index) => (paths.has(item.zipPath) ? [index] : []));
    const items: Array<{ pageIndex: number; pageKey: string; canvas: HTMLCanvasElement }> = [];
    for (const [position, index] of candidates.entries()) {
      throwIfAborted(options.signal);
      options.onProgress?.({ stage: 'ocr', current: position, total: candidates.length });
      const chapter = await pkg.renderSpineItem(index);
      if (!chapter.isImageOnly) continue;
      for (const image of chapter.images) {
        let canvas: HTMLCanvasElement | undefined;
        try {
          canvas = await rasterizeEpubImage(image, options.signal);
          if (canvas.width <= 64 || canvas.height <= 64) {
            canvas.width = canvas.height = 0;
            continue;
          }
          items.push({
            pageIndex: items.length,
            pageKey: `epub:${chapter.zipPath}#${image.imageKey}`,
            canvas,
          });
        } catch {
          if (canvas) canvas.width = canvas.height = 0;
          throwIfAborted(options.signal);
          failed += 1;
        }
      }
    }

    if (items.length > 0) {
      try {
        const recognized = await recognizePagesWithService(
          items.map(({ pageIndex, canvas }) => ({ pageIndex, canvas })),
          {
            signal: options.signal,
            onProgress: ({ completed, total }) => {
              options.onProgress?.({ stage: 'ocr', current: completed, total });
            },
          },
        );
        for (let i = 0; i < items.length; i += 1) {
          const pageResult = recognized[i];
          if (pageResult) {
            pages.push({ pageKey: items[i].pageKey, pageResult });
          } else {
            failed += 1;
          }
        }
      } catch (error) {
        throwIfAborted(options.signal);
        failed += items.length;
        throw error;
      } finally {
        for (const item of items) {
          item.canvas.width = item.canvas.height = 0;
        }
      }
    }
  } finally {
    pkg.dispose();
  }
  return { pages, failed };
}
