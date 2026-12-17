import type { OcrPageResult } from '../utils/ocrTypes';

export type PrecisionOcrWorkerRequest =
  | {
      type: 'INIT';
      ortBaseUrl: string;
      modelUrl: string;
      numThreads?: number;
    }
  | {
      type: 'REFINE';
      taskId: number;
      width: number;
      height: number;
      rgbaBuffer: ArrayBuffer;
      page: OcrPageResult;
    }
  | {
      type: 'CANCEL';
      taskId: number;
    }
  | {
      type: 'RELEASE';
    };

export type PrecisionOcrWorkerResponse =
  | {
      type: 'READY';
      status: 'ready' | 'error';
      error?: string;
    }
  | {
      type: 'RESULT';
      taskId: number;
      result: OcrPageResult;
    }
  | {
      type: 'ERROR';
      taskId: number;
      error: string;
    };
