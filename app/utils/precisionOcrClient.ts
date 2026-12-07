import type {
  PrecisionOcrWorkerRequest,
  PrecisionOcrWorkerResponse,
} from '../workers/precisionOcrProtocol';
import type { OcrPageResult } from './ocrTypes';

interface PendingTask {
  resolve: (result: OcrPageResult) => void;
  reject: (error: unknown) => void;
  cleanup: () => void;
}

function resolveOrtBaseUrl(): string {
  if (typeof window !== 'undefined' && window.location?.href) {
    return new URL('./vendor/ort/', window.location.href.split(/[?#]/)[0]).href;
  }
  return './vendor/ort/';
}

function resolveModelUrl(): string {
  if (typeof window !== 'undefined' && window.location?.origin) {
    return new URL('/api/ocr-precision-model/weights.onnx', window.location.origin).href;
  }
  return '/api/ocr-precision-model/weights.onnx';
}

export class PrecisionOcrClient {
  private worker: Worker | null = null;
  private readyPromise: Promise<void> | null = null;
  private readyReject: ((error: unknown) => void) | null = null;
  private tasks = new Map<number, PendingTask>();
  private sequence = 0;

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
        const worker = new Worker(new URL('../workers/precisionOcr.worker.ts', import.meta.url));
        this.worker = worker;

        worker.onmessage = (event: MessageEvent<PrecisionOcrWorkerResponse>) => {
          const msg = event.data;
          if (msg.type === 'READY') {
            if (!settled) {
              if (msg.status === 'ready') {
                settled = true;
                this.readyReject = null;
                resolve();
              } else {
                this.resetWorker(new Error(msg.error || 'Precision OCR worker initialization failed'));
              }
            }
            return;
          }

          const task = this.tasks.get(msg.taskId);
          if (!task) return;
          this.tasks.delete(msg.taskId);
          task.cleanup();
          if (msg.type === 'RESULT') {
            task.resolve(msg.result);
          } else if (msg.type === 'ERROR') {
            task.reject(new Error(msg.error));
          }
        };

        worker.onerror = event => {
          event.preventDefault();
          this.resetWorker(new Error('Precision OCR worker terminated unexpectedly'));
        };

        worker.onmessageerror = () => {
          this.resetWorker(new Error('Precision OCR worker message error'));
        };

        const initReq: PrecisionOcrWorkerRequest = {
          type: 'INIT',
          ortBaseUrl: resolveOrtBaseUrl(),
          modelUrl: resolveModelUrl(),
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
    if (pendingReadyReject) {
      pendingReadyReject(error);
    }
    for (const task of this.tasks.values()) {
      task.cleanup();
      task.reject(error);
    }
    this.tasks.clear();
  }

  async refinePage(
    rgba: Uint8ClampedArray,
    width: number,
    height: number,
    page: OcrPageResult,
    options: { signal?: AbortSignal } = {},
  ): Promise<OcrPageResult> {
    if (options.signal?.aborted) {
      throw new DOMException('Precision OCR aborted', 'AbortError');
    }
    await this.ensureWorker();
    if (options.signal?.aborted) {
      throw new DOMException('Precision OCR aborted', 'AbortError');
    }
    const worker = this.worker;
    if (!worker) throw new Error('Precision OCR worker unavailable');

    const taskId = ++this.sequence;
    const buffer = rgba.slice().buffer;

    return new Promise<OcrPageResult>((resolve, reject) => {
      const onAbort = () => {
        this.tasks.delete(taskId);
        this.worker?.postMessage({ type: 'CANCEL', taskId } satisfies PrecisionOcrWorkerRequest);
        cleanup();
        reject(new DOMException('Precision OCR aborted', 'AbortError'));
      };
      const cleanup = () => options.signal?.removeEventListener('abort', onAbort);

      this.tasks.set(taskId, { resolve, reject, cleanup });
      options.signal?.addEventListener('abort', onAbort, { once: true });

      const req: PrecisionOcrWorkerRequest = {
        type: 'REFINE',
        taskId,
        width,
        height,
        rgbaBuffer: buffer,
        page,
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

  release(): void {
    if (!this.worker) return;
    if (this.tasks.size === 0) {
      this.worker.postMessage({ type: 'RELEASE' } satisfies PrecisionOcrWorkerRequest);
    }
  }
}

let singleton: PrecisionOcrClient | null = null;

export function getPrecisionOcrClient(): PrecisionOcrClient {
  if (!singleton) {
    singleton = new PrecisionOcrClient();
  }
  return singleton;
}

export function getLoadedPrecisionOcrClient(): PrecisionOcrClient | null {
  return singleton;
}
