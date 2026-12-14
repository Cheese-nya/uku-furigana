import type {
  OcrWorkerBackendKind,
  OcrWorkerBatchPagePayload,
  OcrWorkerRequest,
  OcrWorkerResponse,
} from '../workers/ocrProtocol';
import { getPlatform } from './appInfo';
import type { OcrPageResult, OcrProgress } from './ocrTypes';

type PendingTask =
  | {
      kind: 'single';
      resolve: (result: OcrPageResult) => void;
      reject: (error: unknown) => void;
      onProgress?: (progress: OcrProgress) => void;
      cleanup: () => void;
    }
  | {
      kind: 'batch';
      resolve: (results: OcrPageResult[]) => void;
      reject: (error: unknown) => void;
      onProgress?: (progress: OcrProgress) => void;
      cleanup: () => void;
    };

export interface OcrRecognizeRgbaOptions {
  filterRuby?: boolean;
  signal?: AbortSignal;
  transfer?: boolean;
  onProgress?: (progress: OcrProgress) => void;
}

export interface OcrBatchPageInput {
  pageIndex: number;
  rgba: Uint8ClampedArray;
  width: number;
  height: number;
}

function resolveVendorUrl(subpath: string): string {
  if (typeof window !== 'undefined' && window.location?.href) {
    return new URL(`./vendor/${subpath}/`, window.location.href.split(/[?#]/)[0]).href;
  }
  return `./vendor/${subpath}/`;
}

export function detectLowMemory(): boolean {
  if (typeof navigator === 'undefined') return true;
  const mem = (navigator as unknown as { deviceMemory?: number }).deviceMemory;
  if (typeof mem === 'number' && mem < 6) return true;
  const ua = navigator.userAgent || '';
  return /Android|iPhone|iPad|iPod|HarmonyOS|Mobile/i.test(ua);
}

function toTransferableBuffer(rgba: Uint8ClampedArray, transfer?: boolean): ArrayBuffer {
  if (
    transfer &&
    rgba.buffer instanceof ArrayBuffer &&
    rgba.byteOffset === 0 &&
    rgba.byteLength === rgba.buffer.byteLength
  ) {
    return rgba.buffer;
  }
  return rgba.slice().buffer;
}

/**
 * Lazy-started singleton client for the NDLOCR-Lite Web Worker. Spawns nothing until the first
 * OCR call so users who never import images or scanned PDFs pay zero memory/startup cost.
 *
 * When running on a non-low-memory desktop in single-threaded WASM mode (`wasm-st`), lazily
 * pairs with a second worker for multi-page batches (`>= 4` pages) to double throughput.
 */
export class OcrWorkerClient {
  private worker: Worker | null = null;
  private readyPromise: Promise<void> | null = null;
  private readyReject: ((error: unknown) => void) | null = null;
  private tasks = new Map<number, PendingTask>();
  private sequence = 0;
  private backend: OcrWorkerBackendKind | null = null;
  private numThreads = 1;
  private readonly allowSecondaryPool: boolean;
  private secondaryClient: OcrWorkerClient | null = null;

  constructor(options: { allowSecondaryPool?: boolean } = {}) {
    this.allowSecondaryPool = options.allowSecondaryPool ?? true;
  }

  getBackend(): OcrWorkerBackendKind | null {
    return this.backend;
  }

  getNumThreads(): number {
    return this.numThreads;
  }

  private ensureWorker(): Promise<void> {
    if (this.readyPromise) return this.readyPromise;
    this.readyPromise = new Promise<void>((resolve, reject) => {
      let settled = false;
      const rejectReady = (error: unknown) => {
        if (!settled) {
          settled = true;
          this.readyReject = null;
          reject(error);
        }
      };
      this.readyReject = rejectReady;

      try {
        const worker = new Worker(new URL('../workers/ocr.worker.ts', import.meta.url));
        this.worker = worker;

        worker.onmessage = (event: MessageEvent<OcrWorkerResponse>) => {
          const msg = event.data;
          if (msg.type === 'READY') {
            if (!settled) {
              if (msg.status === 'ready') {
                settled = true;
                this.readyReject = null;
                this.backend = msg.backend ?? 'wasm-st';
                this.numThreads = msg.numThreads ?? 1;
                resolve();
              } else {
                const err = new Error(msg.error || 'OCR worker initialization failed');
                this.resetWorker(err);
              }
            }
            return;
          }

          const task = this.tasks.get(msg.taskId);
          if (!task) return;

          if (msg.type === 'PROGRESS') {
            task.onProgress?.(msg.progress);
            return;
          }
          this.tasks.delete(msg.taskId);
          task.cleanup();
          if (msg.type === 'RESULT' && task.kind === 'single') {
            task.resolve(msg.result);
          } else if (msg.type === 'BATCH_RESULT' && task.kind === 'batch') {
            task.resolve(msg.results);
          } else if (msg.type === 'ERROR') {
            task.reject(new Error(msg.error));
          } else {
            task.reject(new Error(`Unexpected OCR worker response: ${msg.type}`));
          }
        };

        worker.onerror = event => {
          event.preventDefault();
          const err = new Error('本地 OCR 线程异常退出');
          this.resetWorker(err);
        };

        worker.onmessageerror = () => {
          const err = new Error('无法读取 OCR 线程消息');
          this.resetWorker(err);
        };

        const initReq: OcrWorkerRequest = {
          type: 'INIT',
          modelBaseUrl: resolveVendorUrl('ndlocr-lite'),
          ortBaseUrl: resolveVendorUrl('ort'),
          lowMemory: detectLowMemory(),
          bundled: getPlatform() !== 'web',
        };
        worker.postMessage(initReq);
      } catch (error) {
        this.resetWorker(error);
      }
    });
    return this.readyPromise;
  }

  private resetWorker(error: unknown) {
    const pendingReadyReject = this.readyReject;
    this.readyReject = null;
    this.worker?.terminate();
    this.worker = null;
    this.readyPromise = null;
    this.backend = null;
    this.numThreads = 1;
    if (pendingReadyReject) {
      pendingReadyReject(error);
    }
    for (const task of this.tasks.values()) {
      task.cleanup();
      task.reject(error);
    }
    this.tasks.clear();
  }

  async recognizeRgba(
    rgba: Uint8ClampedArray,
    width: number,
    height: number,
    options: OcrRecognizeRgbaOptions = {},
  ): Promise<OcrPageResult> {
    if (options.signal?.aborted) {
      throw new DOMException('OCR aborted', 'AbortError');
    }
    await this.ensureWorker();
    if (options.signal?.aborted) {
      throw new DOMException('OCR aborted', 'AbortError');
    }
    const worker = this.worker;
    if (!worker) throw new Error('OCR worker unavailable');

    const taskId = ++this.sequence;
    const buffer = toTransferableBuffer(rgba, options.transfer);

    return new Promise<OcrPageResult>((resolve, reject) => {
      const onAbort = () => {
        this.tasks.delete(taskId);
        this.worker?.postMessage({ type: 'CANCEL', taskId } satisfies OcrWorkerRequest);
        cleanup();
        reject(new DOMException('OCR aborted', 'AbortError'));
      };
      const cleanup = () => options.signal?.removeEventListener('abort', onAbort);

      this.tasks.set(taskId, {
        kind: 'single',
        resolve,
        reject,
        onProgress: options.onProgress,
        cleanup,
      });
      options.signal?.addEventListener('abort', onAbort, { once: true });

      const req: OcrWorkerRequest = {
        type: 'RECOGNIZE',
        taskId,
        rgbaBuffer: buffer,
        width,
        height,
        filterRuby: options.filterRuby ?? true,
      };
      try {
        worker.postMessage(req, [buffer]);
      } catch (error) {
        this.tasks.delete(taskId);
        cleanup();
        reject(error);
      }
    });
  }

  private async recognizeBatchOnSelf(
    pages: readonly OcrBatchPageInput[],
    options: OcrRecognizeRgbaOptions = {},
  ): Promise<OcrPageResult[]> {
    if (pages.length === 0) return [];
    if (options.signal?.aborted) {
      throw new DOMException('OCR aborted', 'AbortError');
    }
    await this.ensureWorker();
    if (options.signal?.aborted) {
      throw new DOMException('OCR aborted', 'AbortError');
    }
    const worker = this.worker;
    if (!worker) throw new Error('OCR worker unavailable');

    const taskId = ++this.sequence;
    const payloadPages: OcrWorkerBatchPagePayload[] = [];
    const transferables: ArrayBuffer[] = [];
    for (const page of pages) {
      const rgbaBuffer = toTransferableBuffer(page.rgba, options.transfer);
      payloadPages.push({
        pageIndex: page.pageIndex,
        rgbaBuffer,
        width: page.width,
        height: page.height,
      });
      transferables.push(rgbaBuffer);
    }

    return new Promise<OcrPageResult[]>((resolve, reject) => {
      const onAbort = () => {
        this.tasks.delete(taskId);
        this.worker?.postMessage({ type: 'CANCEL', taskId } satisfies OcrWorkerRequest);
        cleanup();
        reject(new DOMException('OCR aborted', 'AbortError'));
      };
      const cleanup = () => options.signal?.removeEventListener('abort', onAbort);

      this.tasks.set(taskId, {
        kind: 'batch',
        resolve,
        reject,
        onProgress: options.onProgress,
        cleanup,
      });
      options.signal?.addEventListener('abort', onAbort, { once: true });

      const req: OcrWorkerRequest = {
        type: 'RECOGNIZE_BATCH',
        taskId,
        pages: payloadPages,
        filterRuby: options.filterRuby ?? true,
      };
      try {
        worker.postMessage(req, transferables);
      } catch (error) {
        this.tasks.delete(taskId);
        cleanup();
        reject(error);
      }
    });
  }

  async recognizeBatchRgba(
    pages: readonly OcrBatchPageInput[],
    options: OcrRecognizeRgbaOptions = {},
  ): Promise<OcrPageResult[]> {
    if (pages.length === 0) return [];
    if (options.signal?.aborted) {
      throw new DOMException('OCR aborted', 'AbortError');
    }
    await this.ensureWorker();
    if (options.signal?.aborted) {
      throw new DOMException('OCR aborted', 'AbortError');
    }

    const useTwoWorkers =
      this.allowSecondaryPool &&
      !detectLowMemory() &&
      this.backend === 'wasm-st' &&
      this.numThreads <= 1 &&
      pages.length >= 4;

    if (!useTwoWorkers) {
      return this.recognizeBatchOnSelf(pages, options);
    }

    const secondary = (this.secondaryClient ??= new OcrWorkerClient({ allowSecondaryPool: false }));
    const mid = Math.ceil(pages.length / 2);
    const firstHalf = pages.slice(0, mid);
    const secondHalf = pages.slice(mid);

    // Link a batch-scoped AbortController so if either worker rejects/crashes,
    // the sibling worker receives CANCEL immediately instead of running orphaned work.
    const batchAbort = new AbortController();
    const forwardAbort = () => batchAbort.abort();
    if (options.signal) {
      if (options.signal.aborted) {
        batchAbort.abort();
      } else {
        options.signal.addEventListener('abort', forwardAbort, { once: true });
      }
    }

    let progressA: OcrProgress | null = null;
    let progressB: OcrProgress | null = null;
    const emitCombinedProgress = () => {
      if (!options.onProgress) return;
      const stage: OcrProgress['stage'] =
        progressA?.stage === 'recognize' || progressB?.stage === 'recognize' ? 'recognize' : 'detect';
      const current = (progressA?.current ?? 0) + (progressB?.current ?? 0);
      const totalA = progressA?.total;
      const totalB = progressB?.total;
      const total = totalA !== undefined || totalB !== undefined ? (totalA ?? 0) + (totalB ?? 0) : undefined;
      options.onProgress({ stage, current, total });
    };

    try {
      const runHalf = (fn: () => Promise<OcrPageResult[]>) =>
        fn().catch(err => {
          batchAbort.abort();
          throw err;
        });

      const [resultsA, resultsB] = await Promise.all([
        runHalf(() =>
          this.recognizeBatchOnSelf(firstHalf, {
            ...options,
            signal: batchAbort.signal,
            onProgress: options.onProgress
              ? p => {
                  progressA = p;
                  emitCombinedProgress();
                }
              : undefined,
          }),
        ),
        runHalf(() =>
          secondary.recognizeBatchOnSelf(secondHalf, {
            ...options,
            signal: batchAbort.signal,
            onProgress: options.onProgress
              ? p => {
                  progressB = p;
                  emitCombinedProgress();
                }
              : undefined,
          }),
        ),
      ]);

      return [...resultsA, ...resultsB];
    } finally {
      options.signal?.removeEventListener('abort', forwardAbort);
    }
  }

  release(): void {
    this.worker?.postMessage({ type: 'RELEASE' } satisfies OcrWorkerRequest);
    this.secondaryClient?.release();
  }

  dispose(): void {
    this.secondaryClient?.dispose();
    this.secondaryClient = null;
    this.resetWorker(new DOMException('OCR client disposed', 'AbortError'));
  }
}

let sharedClient: OcrWorkerClient | null = null;
export const getOcrWorkerClient = () => (sharedClient ??= new OcrWorkerClient());
