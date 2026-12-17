import type { OcrBackendKind, OcrPageResult, OcrProgress } from '../utils/ocrTypes';

export type OcrWorkerBackendKind = Exclude<OcrBackendKind, 'apple-vision'>;

export interface OcrWorkerBatchPagePayload {
  pageIndex: number;
  rgbaBuffer: ArrayBuffer;
  width: number;
  height: number;
}

export type OcrWorkerRequest =
  | {
      type: 'INIT';
      modelBaseUrl: string;
      ortBaseUrl: string;
      lowMemory: boolean;
      bundled?: boolean;
    }
  | {
      type: 'RECOGNIZE';
      taskId: number;
      rgbaBuffer: ArrayBuffer;
      width: number;
      height: number;
      filterRuby: boolean;
    }
  | {
      type: 'RECOGNIZE_BATCH';
      taskId: number;
      pages: OcrWorkerBatchPagePayload[];
      filterRuby: boolean;
    }
  | {
      type: 'CANCEL';
      taskId: number;
    }
  | {
      type: 'RELEASE';
    };

export type OcrWorkerResponse =
  | {
      type: 'READY';
      status: 'ready' | 'error';
      backend?: OcrWorkerBackendKind;
      numThreads?: number;
      error?: string;
    }
  | {
      type: 'PROGRESS';
      taskId: number;
      progress: OcrProgress;
    }
  | {
      type: 'RESULT';
      taskId: number;
      result: OcrPageResult;
    }
  | {
      type: 'BATCH_RESULT';
      taskId: number;
      results: OcrPageResult[];
    }
  | {
      type: 'ERROR';
      taskId: number;
      error: string;
    };
