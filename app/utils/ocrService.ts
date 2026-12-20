import { getPlatform } from './appInfo';
import { logEvent } from './appLog';
import { withOcrGlyphLayout } from './ocrGlyphLayout';
import { ImportError, isAbortError, throwIfAborted } from './importErrors';
import { loadOcrSettings } from './ocrSettings';
import type { OcrEngineUsed, OcrPageResult, OcrProgress, OcrRawBox } from './ocrTypes';

let ocrClientModulePromise: Promise<typeof import('./ocrClient')> | null = null;
let loadedOcrClientModule: typeof import('./ocrClient') | null = null;
let precisionClientModulePromise: Promise<typeof import('./precisionOcrClient')> | null = null;
let loadedPrecisionClientModule: typeof import('./precisionOcrClient') | null = null;

async function getLazyOcrClientModule() {
  if (!ocrClientModulePromise) {
    ocrClientModulePromise = import('./ocrClient').then(mod => {
      loadedOcrClientModule = mod;
      return mod;
    });
  }
  return ocrClientModulePromise;
}

async function getLazyOcrWorkerClient() {
  const mod = await getLazyOcrClientModule();
  return mod.getOcrWorkerClient();
}

interface NativeOcrBoxPayload {
  x: number;
  y: number;
  width: number;
  height: number;
  text: string;
  confidence?: number;
  vertical?: boolean;
}

interface NativeOcrResponse {
  width: number;
  height: number;
  boxes: NativeOcrBoxPayload[];
  elapsedMs?: number;
}

interface IosOcrBridge {
  isNative?: boolean;
  engine?: string;
  recognize(base64Image: string): Promise<NativeOcrResponse>;
}

let cachedMacVisionAvailable: boolean | null = null;

function getIosOcrBridge(): IosOcrBridge | null {
  if (typeof window === 'undefined') return null;
  const bridge = (window as unknown as { furiganaOcr?: IosOcrBridge }).furiganaOcr;
  return bridge && bridge.isNative && typeof bridge.recognize === 'function' ? bridge : null;
}

export async function isAppleVisionAvailable(): Promise<boolean> {
  if (getIosOcrBridge()) return true;
  if (getPlatform() !== 'desktop') return false;
  if (cachedMacVisionAvailable !== null) return cachedMacVisionAvailable;
  try {
    const res = await fetch('/api/native-ocr/status', { cache: 'no-store' });
    if (!res.ok) {
      cachedMacVisionAvailable = false;
      return false;
    }
    const json = (await res.json()) as { available?: boolean };
    cachedMacVisionAvailable = Boolean(json.available);
    return cachedMacVisionAvailable;
  } catch {
    cachedMacVisionAvailable = false;
    return false;
  }
}

function toVisionPageResult(data: NativeOcrResponse, elapsedFallbackMs: number): OcrPageResult {
  const boxes: OcrRawBox[] = (data.boxes || []).map(box => ({
    x: Number(box.x) || 0,
    y: Number(box.y) || 0,
    width: Math.max(0, Number(box.width) || 0),
    height: Math.max(0, Number(box.height) || 0),
    text: String(box.text || ''),
    confidence: typeof box.confidence === 'number' ? box.confidence : 0.9,
    role: 'unknown',
    vertical: typeof box.vertical === 'boolean' ? box.vertical : (Number(box.height) || 0) > (Number(box.width) || 0) * 1.15,
  }));
  return {
    recognitionVersion: 'apple-vision-1',
    pageWidth: Number(data.width) || 0,
    pageHeight: Number(data.height) || 0,
    boxes,
    engineUsed: 'apple-vision',
    elapsedMs: data.elapsedMs ?? elapsedFallbackMs,
    warnings: [],
  };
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

const APPLE_VISION_JPEG_QUALITY = 0.92;

async function recognizeCanvasWithAppleVision(
  canvas: HTMLCanvasElement,
  signal?: AbortSignal,
): Promise<OcrPageResult> {
  throwIfAborted(signal);
  const start = performance.now();
  const iosBridge = getIosOcrBridge();
  if (iosBridge) {
    const dataUrl = canvas.toDataURL('image/jpeg', APPLE_VISION_JPEG_QUALITY);
    const response = await iosBridge.recognize(dataUrl);
    throwIfAborted(signal);
    return toVisionPageResult(response, Math.round(performance.now() - start));
  }

  const blob = await canvasToBlob(canvas, 'image/jpeg', APPLE_VISION_JPEG_QUALITY);
  if (!blob) throw new Error('Failed to encode image for Apple Vision');
  throwIfAborted(signal);
  const res = await fetch('/api/native-ocr', {
    method: 'POST',
    headers: { 'Content-Type': 'image/jpeg' },
    body: blob,
    signal,
  });
  if (!res.ok) {
    throw new Error(`macOS Apple Vision HTTP ${res.status}`);
  }
  const payload = (await res.json()) as NativeOcrResponse & { ok?: boolean; error?: string };
  if (payload.ok === false) {
    throw new Error(payload.error || 'macOS Apple Vision failed');
  }
  return toVisionPageResult(payload, Math.round(performance.now() - start));
}

function readCanvasRgba(canvas: HTMLCanvasElement): { rgba: Uint8ClampedArray; width: number; height: number } {
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas 2D context unavailable for OCR');
  const { width, height } = canvas;
  const imageData = ctx.getImageData(0, 0, width, height);
  return { rgba: imageData.data, width, height };
}

export interface RecognizeCanvasOptions {
  signal?: AbortSignal;
  onProgress?: (progress: OcrProgress) => void;
  filterRuby?: boolean;
  /** Override engine preference (tests or explicit caller choice). */
  engine?: 'auto' | OcrEngineUsed;
}

/**
 * Unified local OCR entrypoint: routes to iOS/macOS Apple Vision when preferred & available,
 * otherwise runs bundled NDLOCR-Lite inside the ONNX Runtime Web Worker.
 */
export async function recognizeCanvas(
  canvas: HTMLCanvasElement,
  options: RecognizeCanvasOptions = {},
): Promise<OcrPageResult> {
  throwIfAborted(options.signal);
  const settings = loadOcrSettings();
  const enginePref = options.engine ?? settings.engine;
  const filterRuby = options.filterRuby ?? settings.filterRuby;

  const tryVision = enginePref === 'apple-vision' || (enginePref === 'auto' && await isAppleVisionAvailable());
  if (tryVision) {
    try {
      options.onProgress?.({ stage: 'detect', current: 0, total: 1 });
      const visionResult = await recognizeCanvasWithAppleVision(canvas, options.signal);
      options.onProgress?.({ stage: 'recognize', current: 1, total: 1 });
      return attachOcrGlyphLayout(visionResult, canvas);
    } catch (error) {
      if (options.signal?.aborted || (error instanceof Error && error.name === 'AbortError')) {
        throw error;
      }
      if (enginePref === 'apple-vision') {
        throw error;
      }
      logEvent('warn', 'ocr', `Apple Vision fallback to NDLOCR-Lite: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  const { rgba, width, height } = readCanvasRgba(canvas);
  const client = await getLazyOcrWorkerClient();
  return client.recognizeRgba(rgba, width, height, {
    filterRuby,
    signal: options.signal,
    onProgress: options.onProgress,
    transfer: true,
  });
}

export interface RecognizePagesItem {
  pageIndex: number;
  canvas: HTMLCanvasElement;
}

export interface RecognizePagesOptions {
  signal?: AbortSignal;
  filterRuby?: boolean;
  engine?: 'auto' | OcrEngineUsed;
  chunkSize?: number;
  onPageDone?: (pageIndex: number, result: OcrPageResult) => void;
  onProgress?: (progress: { completed: number; total: number }) => void;
  /** Fractional page-equivalent progress (`0..items.length`), including NDLOCR sub-batch detect/recognize progress. */
  onBatchProgress?: (completedEquivalent: number) => void;
}

/**
 * Batch local OCR entrypoint for multi-page PDF / multi-image imports.
 * - Apple Vision: 2-way bounded concurrency (with automatic fallback to NDLOCR-Lite when `engine === 'auto'`).
 * - NDLOCR-Lite: chunked stage-batched execution (`RECOGNIZE_BATCH`) with zero-copy ImageData transfers.
 */
export async function recognizePagesWithService(
  items: readonly RecognizePagesItem[],
  options: RecognizePagesOptions = {},
): Promise<OcrPageResult[]> {
  throwIfAborted(options.signal);
  if (items.length === 0) return [];

  const settings = loadOcrSettings();
  const enginePref = options.engine ?? settings.engine;
  const filterRuby = options.filterRuby ?? settings.filterRuby;
  const total = items.length;
  const results = new Array<OcrPageResult | undefined>(total);
  let completed = 0;
  let reportedEquivalent = 0;

  const emitEquivalent = (value: number) => {
    if (!options.onBatchProgress) return;
    const clamped = Math.min(total, Math.max(reportedEquivalent, value));
    if (clamped <= reportedEquivalent) return;
    reportedEquivalent = clamped;
    options.onBatchProgress(reportedEquivalent);
  };

  const recordDone = (slot: number, pageIndex: number, res: OcrPageResult) => {
    const withIndex: OcrPageResult = { ...res, pageIndex };
    results[slot] = withIndex;
    completed += 1;
    emitEquivalent(completed);
    options.onPageDone?.(pageIndex, withIndex);
    options.onProgress?.({ completed, total });
  };

  const runNdlocrSlots = async (slots: number[]) => {
    if (slots.length === 0) return;
    const mod = await getLazyOcrClientModule();
    const client = mod.getOcrWorkerClient();
    const defaultChunkSize = mod.detectLowMemory() ? 6 : 8;
    const chunkSize = Math.max(1, Math.floor(options.chunkSize ?? defaultChunkSize));

    for (let offset = 0; offset < slots.length; offset += chunkSize) {
      throwIfAborted(options.signal);
      const chunkSlots = slots.slice(offset, offset + chunkSize);
      const chunkBaseCompleted = completed;
      const batchInputs = chunkSlots.map(slot => {
        const item = items[slot];
        const { rgba, width, height } = readCanvasRgba(item.canvas);
        return {
          pageIndex: item.pageIndex,
          rgba,
          width,
          height,
        };
      });

      const batchResults = await client.recognizeBatchRgba(batchInputs, {
        filterRuby,
        signal: options.signal,
        transfer: true,
        onProgress: options.onBatchProgress
          ? progress => {
              const denom = Math.max(1, progress.total ?? (progress.stage === 'detect' ? chunkSlots.length : 1));
              const ratio = Math.min(1, Math.max(0, progress.current / denom));
              const chunkFraction = progress.stage === 'recognize'
                ? 0.35 + 0.63 * ratio
                : 0.35 * ratio;
              emitEquivalent(chunkBaseCompleted + chunkSlots.length * chunkFraction);
            }
          : undefined,
      });

      for (let i = 0; i < chunkSlots.length; i += 1) {
        const slot = chunkSlots[i];
        const item = items[slot];
        const res = batchResults[i];
        if (!res) throw new Error('OCR worker returned an incomplete batch');
        recordDone(slot, item.pageIndex, res);
      }
    }
  };

  const tryVision = enginePref === 'apple-vision' || (enginePref === 'auto' && await isAppleVisionAvailable());
  if (tryVision) {
    let cursor = 0;
    let visionFallbackActive = false;
    let loggedFallback = false;
    const concurrency = Math.min(2, total);

    const runVisionWorker = async () => {
      for (;;) {
        throwIfAborted(options.signal);
        if (visionFallbackActive) return;
        const slot = cursor;
        if (slot >= total) return;
        cursor += 1;

        const item = items[slot];
        try {
          const visionResult = await recognizeCanvasWithAppleVision(item.canvas, options.signal);
          recordDone(slot, item.pageIndex, attachOcrGlyphLayout(visionResult, item.canvas));
        } catch (error) {
          visionFallbackActive = true;
          if (options.signal?.aborted || (error instanceof Error && error.name === 'AbortError')) {
            throw error;
          }
          if (enginePref === 'apple-vision') {
            throw error;
          }
          if (!loggedFallback) {
            loggedFallback = true;
            logEvent(
              'warn',
              'ocr',
              `Apple Vision batch fallback to NDLOCR-Lite: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
          return;
        }
      }
    };

    // A sibling can still be reading its canvas when the other request fails.
    // Drain in-flight jobs before the importer retries or releases those canvases.
    const workers = await Promise.allSettled(Array.from({ length: concurrency }, () => runVisionWorker()));
    throwIfAborted(options.signal);
    for (const worker of workers) {
      if (worker.status === 'rejected') throw worker.reason;
    }

    if (visionFallbackActive) {
      const remainingSlots: number[] = [];
      for (let slot = 0; slot < total; slot += 1) {
        if (!results[slot]) remainingSlots.push(slot);
      }
      await runNdlocrSlots(remainingSlots);
    }

    return results as OcrPageResult[];
  }

  const allSlots = Array.from({ length: total }, (_, idx) => idx);
  await runNdlocrSlots(allSlots);
  return results as OcrPageResult[];
}

/** Preserve finished pages across a batch failure. Import batches use distinct source page indices. */
export async function recognizeImportBatch(
  items: readonly RecognizePagesItem[],
  options: Pick<RecognizePagesOptions, 'signal' | 'engine' | 'filterRuby' | 'chunkSize' | 'onBatchProgress'> & {
    onPageSettled?: (pageIndex: number) => void;
    requireSuccess?: boolean;
  } = {},
): Promise<Array<OcrPageResult | null>> {
  const { onPageSettled, requireSuccess, ...settings } = options;
  const completed = new Map<number, OcrPageResult>();
  const checkFailure = (error: unknown) => {
    throwIfAborted(settings.signal);
    if (requireSuccess || isAbortError(error) || (error instanceof ImportError && error.code === 'cancelled')) throw error;
  };
  try {
    return await recognizePagesWithService(items, {
      ...settings,
      onPageDone: (index, result) => {
        completed.set(index, result);
        onPageSettled?.(index);
      },
    });
  } catch (error) {
    checkFailure(error);
  }

  const results: Array<OcrPageResult | null> = [];
  for (const { pageIndex, canvas } of items) {
    throwIfAborted(settings.signal);
    const done = completed.get(pageIndex);
    if (done) {
      results.push(done);
      continue;
    }
    let result: OcrPageResult | null = null;
    if (items.length > 1) {
      try {
        result = { ...await recognizeCanvas(canvas, settings), pageIndex };
      } catch (error) {
        checkFailure(error);
      }
    }
    results.push(result);
    onPageSettled?.(pageIndex);
  }
  return results;
}

export function releaseOcrResources(): void {
  loadedOcrClientModule?.getOcrWorkerClient().release();
  loadedPrecisionClientModule?.getLoadedPrecisionOcrClient()?.release();
}

/** Older cache entries and native OCR provide line boxes without glyph positions. */
export function attachOcrGlyphLayout(result: OcrPageResult, canvas: HTMLCanvasElement): OcrPageResult {
  if (!result.boxes.length) return result;
  try {
    const pixels = canvas.getContext('2d')?.getImageData(0, 0, canvas.width, canvas.height);
    return pixels ? withOcrGlyphLayout(result, pixels) : result;
  } catch {
    return result;
  }
}

/**
 * Refine only the active original page using the desktop on-demand precision detector.
 * The caller keeps the already visible standard layout on cancellation or failure.
 */
export async function refineReaderOcrLayout(
  result: OcrPageResult,
  canvas: HTMLCanvasElement,
  signal: AbortSignal,
): Promise<OcrPageResult> {
  throwIfAborted(signal);
  const pixels = canvas.getContext('2d')?.getImageData(0, 0, canvas.width, canvas.height);
  if (!pixels || !result.boxes.length) return result;
  if (!precisionClientModulePromise) {
    precisionClientModulePromise = import('./precisionOcrClient').then(mod => {
      loadedPrecisionClientModule = mod;
      return mod;
    });
  }
  const { getPrecisionOcrClient } = await precisionClientModulePromise;
  return getPrecisionOcrClient().refinePage(pixels.data, pixels.width, pixels.height, result, { signal });
}
