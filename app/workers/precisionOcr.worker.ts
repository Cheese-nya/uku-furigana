import type * as OrtTypes from 'onnxruntime-web';
import type { PrecisionOcrWorkerRequest, PrecisionOcrWorkerResponse } from './precisionOcrProtocol';
import {
  alignFindtextDetectionsToPage,
  decodeFindtextHeatmap,
  deduplicateFindtextDetections,
  FINDTEXT_INPUT_SIZE,
  prepareFindtextTile,
  selectPrecisionRegions,
  type FindtextDetection,
} from '../utils/findtextDetector';
import { PRECISION_LAYOUT_VERSION } from '../utils/precisionModelSpec';

type OrtModule = typeof OrtTypes;

const IDLE_RELEASE_MS = 90_000;

const send = (msg: PrecisionOcrWorkerResponse) => postMessage(msg);

let ort: OrtModule | null = null;
let ortBaseUrl = './vendor/ort/';
let modelUrl = '/api/ocr-precision-model/weights.onnx';
let configuredThreads = 1;
let session: OrtTypes.InferenceSession | null = null;
let sessionPromise: Promise<OrtTypes.InferenceSession> | null = null;
let idleTimer: ReturnType<typeof setTimeout> | null = null;
let idleGeneration = 0;
let workQueue: Promise<void> = Promise.resolve();
const cancelledTasks = new Set<number>();

function enqueueWork(fn: () => Promise<void>): void {
  workQueue = workQueue.then(fn, fn);
}

function clearIdleTimer() {
  idleGeneration += 1;
  if (idleTimer !== null) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
}

async function releaseSession(): Promise<void> {
  clearIdleTimer();
  sessionPromise = null;
  const current = session;
  session = null;
  if (current) {
    try {
      await current.release();
    } catch {
      // Ignore release errors during worker teardown.
    }
  }
}

function scheduleIdleRelease(): void {
  clearIdleTimer();
  const gen = idleGeneration;
  idleTimer = setTimeout(() => {
    idleTimer = null;
    enqueueWork(async () => {
      if (gen !== idleGeneration) return;
      await releaseSession();
    });
  }, IDLE_RELEASE_MS);
}

function resolveThreads(requested?: number): number {
  const canUseThreads =
    typeof SharedArrayBuffer !== 'undefined' &&
    typeof self !== 'undefined' &&
    Boolean((self as unknown as { crossOriginIsolated?: boolean }).crossOriginIsolated);
  if (!canUseThreads) return 1;
  if (typeof requested === 'number' && requested > 0) return Math.min(4, Math.floor(requested));
  const cores =
    typeof navigator !== 'undefined' && typeof navigator.hardwareConcurrency === 'number' && navigator.hardwareConcurrency > 0
      ? navigator.hardwareConcurrency
      : 4;
  return Math.max(1, Math.min(4, cores - 1));
}

async function ensureOrt(): Promise<OrtModule> {
  if (ort) return ort;
  const mod = (await import('onnxruntime-web/wasm')) as unknown as OrtModule;
  mod.env.wasm.wasmPaths = ortBaseUrl;
  mod.env.wasm.simd = true;
  mod.env.wasm.numThreads = configuredThreads;
  ort = mod;
  return mod;
}

async function ensureSession(): Promise<OrtTypes.InferenceSession> {
  if (session) return session;
  if (sessionPromise) return sessionPromise;

  sessionPromise = (async () => {
    const mod = await ensureOrt();
    const res = await fetch(modelUrl, { cache: 'no-store' });
    if (!res.ok) {
      throw new Error(`Failed to fetch precision weights: HTTP ${res.status}`);
    }
    const weights = new Uint8Array(await res.arrayBuffer());
    const created = await mod.InferenceSession.create(weights, {
      executionProviders: ['wasm'],
    });
    session = created;
    return created;
  })().catch(error => {
    sessionPromise = null;
    throw error;
  });

  return sessionPromise;
}

const yieldMacrotask = () => new Promise<void>(resolve => setTimeout(resolve, 0));

async function handleRefine(req: Extract<PrecisionOcrWorkerRequest, { type: 'REFINE' }>): Promise<void> {
  if (cancelledTasks.has(req.taskId)) return;

  const regions = selectPrecisionRegions(req.page, req.width, req.height);
  if (regions.length === 0) {
    send({
      type: 'RESULT',
      taskId: req.taskId,
      result: { ...req.page, precisionLayoutVersion: PRECISION_LAYOUT_VERSION },
    });
    return;
  }

  clearIdleTimer();
  const mod = await ensureOrt();
  const activeSession = await ensureSession();
  const rgba = new Uint8ClampedArray(req.rgbaBuffer);
  const rawDetections: FindtextDetection[] = [];
  const coveredBoxIndices = new Set<number>();

  for (const region of regions) {
    await yieldMacrotask();
    if (cancelledTasks.has(req.taskId)) return;
    for (const boxIndex of region.boxIndices) coveredBoxIndices.add(boxIndex);

    const tileData = prepareFindtextTile(rgba, req.width, req.height, region);
    const inputTensor = new mod.Tensor('float32', tileData, [1, 3, FINDTEXT_INPUT_SIZE, FINDTEXT_INPUT_SIZE]);
    let outputMap: Record<string, OrtTypes.Tensor> | null = null;
    try {
      outputMap = await activeSession.run({ image: inputTensor }, ['heatmap']);
      const heatmapTensor = outputMap.heatmap;
      if (heatmapTensor?.data instanceof Float32Array) {
        rawDetections.push(...decodeFindtextHeatmap(heatmapTensor.data, region));
      }
    } finally {
      inputTensor.dispose();
      if (outputMap) {
        for (const tensor of Object.values(outputMap)) {
          tensor.dispose();
        }
      }
    }
  }

  if (cancelledTasks.has(req.taskId)) return;

  const deduped = deduplicateFindtextDetections(rawDetections);
  const refined = alignFindtextDetectionsToPage(req.page, deduped, req.width, req.height, {
    coveredBoxIndices,
  });
  scheduleIdleRelease();
  send({
    type: 'RESULT',
    taskId: req.taskId,
    result: refined,
  });
}

self.onmessage = (event: MessageEvent<PrecisionOcrWorkerRequest>) => {
  const req = event.data;
  if (req.type === 'CANCEL') {
    cancelledTasks.add(req.taskId);
    return;
  }

  if (req.type === 'INIT') {
    ortBaseUrl = req.ortBaseUrl;
    modelUrl = req.modelUrl;
    configuredThreads = resolveThreads(req.numThreads);
    send({ type: 'READY', status: 'ready' });
    return;
  }

  if (req.type === 'RELEASE') {
    enqueueWork(async () => {
      await releaseSession();
    });
    return;
  }

  if (req.type === 'REFINE') {
    enqueueWork(async () => {
      try {
        await handleRefine(req);
      } catch (error) {
        if (!cancelledTasks.has(req.taskId)) {
          send({
            type: 'ERROR',
            taskId: req.taskId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      } finally {
        cancelledTasks.delete(req.taskId);
      }
    });
  }
};
