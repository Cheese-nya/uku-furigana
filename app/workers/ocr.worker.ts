import type * as OrtTypes from 'onnxruntime-web';
import type { OcrWorkerBackendKind, OcrWorkerRequest, OcrWorkerResponse } from './ocrProtocol';
import {
  decodeParseqLogits,
  detectDeimPageVertical,
  detectionToRawBox,
  extractLineCropRgba,
  findMissingVerticalMark,
  isRecognizableRole,
  isVerticalOcrCrop,
  NDLOCR_RECOGNITION_VERSION,
  parseDeimOutput,
  prepareDeimInput,
  prepareParseqInput,
  recognitionRegions,
  routeParseqTier,
  verifyVerticalMark,
  type DeimDetection,
  type LineCropRgba,
} from '../utils/ndlocrCodec';
import { OcrModelStore, type OcrConfigData, type OcrModelKey } from '../utils/ocrModelStore';
import type { OcrFigureBox, OcrPageResult, OcrPrintedRubyBox, OcrRawBox } from '../utils/ocrTypes';
import { OCR_GLYPH_LAYOUT_VERSION, measureGlyphLayout } from '../utils/ocrGlyphLayout';
import { measureOcrInk } from '../utils/ocrInkMask';

type OrtModule = typeof OrtTypes;
type ParseqTier = Exclude<OcrModelKey, 'deim'>;

interface ManagedSession {
  key: OcrModelKey;
  session: OrtTypes.InferenceSession;
  lastUsed: number;
  usedWebgpu: boolean;
}

interface QueuedLineCrop {
  pageSlot: number;
  lineIdx: number;
  det: DeimDetection;
  crop: LineCropRgba | null;
  pageVertical: boolean;
  markCheck?: { position: number; first: ReturnType<typeof decodeParseqLogits> };
}

interface BatchPageState {
  pageIndex: number;
  pageWidth: number;
  pageHeight: number;
  figures: OcrFigureBox[];
  printedRubies: OcrPrintedRubyBox[];
  inkMask?: OcrPageResult['inkMask'];
  resultsByIndex: Array<OcrRawBox | null>;
}

const send = (msg: OcrWorkerResponse) => postMessage(msg);

let ort: OrtModule | null = null;
let modelBaseUrl = './vendor/ndlocr-lite/';
let ortBaseUrl = './vendor/ort/';
let lowMemoryMode = false;
let bundledRuntime = false;
let webgpuSupported = false;
let webgpuDisabled = false;
let configuredThreads = 1;
let activeBackend: OcrWorkerBackendKind = 'wasm-st';
let configData: OcrConfigData | null = null;
let store: OcrModelStore | null = null;
let initPromise: Promise<void> | null = null;

const activeSessions = new Map<OcrModelKey, ManagedSession>();
const cancelledTasks = new Set<number>();
let workQueue: Promise<void> = Promise.resolve();
let idleTimer: ReturnType<typeof setTimeout> | null = null;
let idleGeneration = 0;
const IDLE_RELEASE_MS = 60_000;

function enqueueWork(fn: () => Promise<void>): void {
  workQueue = workQueue.then(fn, fn);
}

const TIER_DIMS: Record<ParseqTier, [number, number]> = {
  parseq30: [256, 24],
  parseq50: [384, 24],
  parseq100: [768, 24],
};

function clearIdleTimer() {
  idleGeneration += 1;
  if (idleTimer !== null) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
}

function scheduleIdleRelease() {
  clearIdleTimer();
  const gen = idleGeneration;
  idleTimer = setTimeout(() => {
    idleTimer = null;
    enqueueWork(async () => {
      if (gen !== idleGeneration) return;
      await releaseAllSessions();
    });
  }, IDLE_RELEASE_MS);
}

async function probeWebGpu(): Promise<boolean> {
  try {
    if (typeof navigator === 'undefined' || !('gpu' in navigator)) return false;
    const gpu = (navigator as Navigator & { gpu?: { requestAdapter?: () => Promise<unknown | null> } }).gpu;
    if (!gpu || typeof gpu.requestAdapter !== 'function') return false;
    const adapter = await gpu.requestAdapter();
    return Boolean(adapter);
  } catch {
    return false;
  }
}

function resolveWasmNumThreads(): number {
  const canUseThreads =
    typeof SharedArrayBuffer !== 'undefined' &&
    typeof self !== 'undefined' &&
    Boolean((self as unknown as { crossOriginIsolated?: boolean }).crossOriginIsolated);
  if (!canUseThreads) return 1;
  const cores =
    typeof navigator !== 'undefined' && typeof navigator.hardwareConcurrency === 'number' && navigator.hardwareConcurrency > 0
      ? navigator.hardwareConcurrency
      : 4;
  return Math.max(1, Math.min(4, cores - 1));
}

function configureOrtEnv(module: OrtModule): void {
  module.env.wasm.wasmPaths = ortBaseUrl;
  module.env.wasm.simd = true;
  module.env.wasm.numThreads = configuredThreads;
}

async function loadWasmOnlyOrt(): Promise<OrtModule> {
  const mod = (await import('onnxruntime-web/wasm')) as unknown as OrtModule;
  configureOrtEnv(mod);
  return mod;
}

function resolveWasmBackendKind(): OcrWorkerBackendKind {
  return configuredThreads > 1 ? 'wasm-mt' : 'wasm-st';
}

async function releaseSession(key: OcrModelKey) {
  const entry = activeSessions.get(key);
  if (!entry) return;
  activeSessions.delete(key);
  try {
    await entry.session.release();
  } catch {
    // Ignore session release errors on shutdown.
  }
}

async function releaseAllSessions() {
  clearIdleTimer();
  const keys = Array.from(activeSessions.keys());
  for (const key of keys) {
    await releaseSession(key);
  }
}

async function disableWebGpuAndResetSessions() {
  webgpuDisabled = true;
  activeBackend = resolveWasmBackendKind();
  const keys = Array.from(activeSessions.entries())
    .filter(([, entry]) => entry.usedWebgpu)
    .map(([key]) => key);
  for (const key of keys) {
    await releaseSession(key);
  }
}

async function getManagedSession(key: OcrModelKey): Promise<ManagedSession> {
  clearIdleTimer();
  const existing = activeSessions.get(key);
  if (existing && (!existing.usedWebgpu || !webgpuDisabled)) {
    existing.lastUsed = Date.now();
    return existing;
  }
  if (existing) {
    await releaseSession(key);
  }

  // Desktop keeps all 4 sessions (deim + 3 parseq tiers) resident to avoid session thrashing;
  // low-memory devices hold at most 1 session at a time and rely on stage-batched chunk execution.
  const maxSessions = lowMemoryMode ? 1 : 4;
  while (activeSessions.size >= maxSessions) {
    let oldestKey: OcrModelKey | null = null;
    let oldestTime = Infinity;
    for (const [k, entry] of activeSessions) {
      if (entry.lastUsed < oldestTime) {
        oldestTime = entry.lastUsed;
        oldestKey = k;
      }
    }
    if (oldestKey) await releaseSession(oldestKey);
    else break;
  }

  if (!ort) {
    ort = await loadWasmOnlyOrt();
  }
  if (!store) store = new OcrModelStore({ bundled: bundledRuntime });
  const bytes = await store.loadAsset(modelBaseUrl, key);

  const tryWebgpu = webgpuSupported && !webgpuDisabled;
  if (tryWebgpu) {
    try {
      const session = await ort.InferenceSession.create(new Uint8Array(bytes), {
        executionProviders: ['webgpu', 'wasm'],
        graphOptimizationLevel: 'all',
      });
      const managed: ManagedSession = { key, session, lastUsed: Date.now(), usedWebgpu: true };
      activeSessions.set(key, managed);
      return managed;
    } catch {
      await disableWebGpuAndResetSessions();
    }
  }

  try {
    const session = await ort.InferenceSession.create(new Uint8Array(bytes), {
      executionProviders: ['wasm'],
      graphOptimizationLevel: 'all',
    });
    const managed: ManagedSession = { key, session, lastUsed: Date.now(), usedWebgpu: false };
    activeSessions.set(key, managed);
    return managed;
  } catch (wasmErr) {
    // If the webgpu/asyncify module failed to initialize even on WASM EP, switch cleanly to the pure WASM build
    // and release every session from the old ORT module so sessions and tensors never mix across modules.
    if (webgpuSupported) {
      webgpuSupported = false;
      webgpuDisabled = true;
      activeBackend = resolveWasmBackendKind();
      await releaseAllSessions();
      ort = await loadWasmOnlyOrt();
      const session = await ort.InferenceSession.create(new Uint8Array(bytes), {
        executionProviders: ['wasm'],
        graphOptimizationLevel: 'all',
      });
      const managed: ManagedSession = { key, session, lastUsed: Date.now(), usedWebgpu: false };
      activeSessions.set(key, managed);
      return managed;
    }
    throw wasmErr;
  }
}

async function runWithSessionFallback<T>(
  key: OcrModelKey,
  execute: (session: OrtTypes.InferenceSession, ortMod: OrtModule) => Promise<T>,
): Promise<T> {
  const managed = await getManagedSession(key);
  if (!ort) throw new Error('ONNX Runtime not initialized');
  try {
    return await execute(managed.session, ort);
  } catch (error) {
    if (!managed.usedWebgpu) throw error;
    await disableWebGpuAndResetSessions();
    const fallback = await getManagedSession(key);
    if (!ort) throw new Error('ONNX Runtime not initialized');
    return execute(fallback.session, ort);
  }
}

function resolveInputDims(
  session: OrtTypes.InferenceSession,
  fallbackW: number,
  fallbackH: number,
): { width: number; height: number } {
  const meta = (session as unknown as {
    inputMetadata?: Array<{ shape?: Array<number | string>; dimensions?: Array<number | string> }>;
  }).inputMetadata;
  const dims = meta?.[0]?.shape ?? meta?.[0]?.dimensions;
  if (Array.isArray(dims) && dims.length >= 4) {
    const h = Number(dims[2]);
    const w = Number(dims[3]);
    if (Number.isFinite(h) && h > 0 && Number.isFinite(w) && w > 0) {
      return { width: w, height: h };
    }
  }
  return { width: fallbackW, height: fallbackH };
}

function readDeimOutputs(session: OrtTypes.InferenceSession, results: Record<string, OrtTypes.Tensor>) {
  const names = session.outputNames;
  const labelsTensor = results[names[0]];
  const boxesTensor = results[names[1]];
  const scoresTensor = results[names[2]];
  const charCountsTensor = names.length >= 4 ? results[names[3]] : undefined;
  return {
    labels: labelsTensor.data as Float32Array | Int32Array | BigInt64Array,
    boxes: boxesTensor.data as Float32Array,
    scores: scoresTensor.data as Float32Array,
    charCounts: charCountsTensor?.data as Float32Array | Int32Array | BigInt64Array | undefined,
  };
}

function disposeTensors(tensors: Record<string, OrtTypes.Tensor>) {
  for (const tensor of Object.values(tensors)) {
    try {
      tensor.dispose();
    } catch {
      // Ignore already disposed tensors.
    }
  }
}

function extractFigureBoxes(detections: readonly DeimDetection[]): OcrFigureBox[] {
  const figures: OcrFigureBox[] = [];
  for (const det of detections) {
    if (det.role !== 'figure') continue;
    const [x1, y1, x2, y2] = det.box;
    figures.push({
      x: x1,
      y: y1,
      width: x2 - x1,
      height: y2 - y1,
      confidence: det.confidence,
      className: det.className,
    });
  }
  return figures;
}

function extractPrintedRubyBoxes(
  detections: readonly DeimDetection[],
  pageVertical: boolean,
): OcrPrintedRubyBox[] {
  const rubies: OcrPrintedRubyBox[] = [];
  for (const det of detections) {
    if (det.role !== 'ruby') continue;
    const [x1, y1, x2, y2] = det.box;
    const width = Math.max(0, x2 - x1);
    const height = Math.max(0, y2 - y1);
    if (width <= 0 || height <= 0) continue;
    rubies.push({
      x: x1,
      y: y1,
      width,
      height,
      confidence: det.confidence,
      vertical: height > width * 1.15 || (pageVertical && height >= width),
      kind: 'ruby',
      source: 'deim',
    });
  }
  return rubies;
}

async function runDeimOnPage(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  classes: string[],
): Promise<DeimDetection[]> {
  return runWithSessionFallback('deim', async (deimSession, ortMod) => {
    const { width: deimW, height: deimH } = resolveInputDims(deimSession, 800, 800);
    const prepared = prepareDeimInput(rgba, width, height, deimW, deimH);
    const imgTensor = new ortMod.Tensor('float32', prepared.tensor, [1, 3, deimH, deimW]);
    const sizeTensor = new ortMod.Tensor('int64', prepared.origTargetSizes, [1, 2]);
    const feeds: Record<string, OrtTypes.Tensor> = {
      [deimSession.inputNames[0]]: imgTensor,
    };
    if (deimSession.inputNames[1]) {
      feeds[deimSession.inputNames[1]] = sizeTensor;
    }

    let deimOutputs: Record<string, OrtTypes.Tensor> | null = null;
    try {
      deimOutputs = await deimSession.run(feeds);
      return parseDeimOutput(readDeimOutputs(deimSession, deimOutputs), {
        maxWh: prepared.maxWh,
        origWidth: width,
        origHeight: height,
        inputWidth: deimW,
        inputHeight: deimH,
        classes,
      });
    } finally {
      imgTensor.dispose();
      sizeTensor.dispose();
      if (deimOutputs) disposeTensors(deimOutputs);
    }
  });
}

async function runParseqOnCrop(
  tier: ParseqTier,
  rgba: Uint8ClampedArray,
  imgW: number,
  imgH: number,
  box: readonly [number, number, number, number],
  charset: readonly string[],
  pageVertical: boolean,
  padBox: boolean,
) {
  const [fallbackW, fallbackH] = TIER_DIMS[tier];
  return runWithSessionFallback(tier, async (session, ortMod) => {
    const { width: targetW, height: targetH } = resolveInputDims(session, fallbackW, fallbackH);
    const inputData = prepareParseqInput(rgba, imgW, imgH, box, targetW, targetH, {
      pageVertical,
      padBox,
    });
    const inputName = session.inputNames[0];
    const inputTensor = new ortMod.Tensor('float32', inputData, [1, 3, targetH, targetW]);
    let outputs: Record<string, OrtTypes.Tensor> | null = null;
    try {
      outputs = await session.run({ [inputName]: inputTensor });
      const outTensor = outputs[session.outputNames[0]];
      const dims = outTensor.dims;
      const seqLen = dims[1];
      const vocabSize = dims[2];
      return decodeParseqLogits(outTensor.data as Float32Array, seqLen, vocabSize, charset);
    } finally {
      inputTensor.dispose();
      if (outputs) disposeTensors(outputs);
    }
  });
}

async function runParseq100WithSplit(
  crop: LineCropRgba,
  pageVertical: boolean,
  charset: readonly string[],
): Promise<{ text: string; confidence: number }> {
  const fullBox: [number, number, number, number] = [0, 0, crop.width, crop.height];
  const rec = await runParseqOnCrop('parseq100', crop.rgba, crop.width, crop.height, fullBox, charset, pageVertical, false);
  if (rec.rawLength < 98) {
    return { text: rec.text, confidence: rec.confidence };
  }

  // Split extra-long (>= 98 char) lines along their reading axis:
  // horizontal lines split left+right; vertical lines split top+bottom.
  if (crop.height < crop.width && crop.width >= 2) {
    const midX = Math.floor(crop.width / 2);
    const left = await runParseqOnCrop(
      'parseq100',
      crop.rgba,
      crop.width,
      crop.height,
      [0, 0, midX, crop.height],
      charset,
      pageVertical,
      false,
    );
    const right = await runParseqOnCrop(
      'parseq100',
      crop.rgba,
      crop.width,
      crop.height,
      [midX, 0, crop.width, crop.height],
      charset,
      pageVertical,
      false,
    );
    return { text: left.text + right.text, confidence: Math.min(left.confidence, right.confidence) };
  }

  if (crop.height >= crop.width && crop.height >= 2) {
    const midY = Math.floor(crop.height / 2);
    const top = await runParseqOnCrop(
      'parseq100',
      crop.rgba,
      crop.width,
      crop.height,
      [0, 0, crop.width, midY],
      charset,
      pageVertical,
      false,
    );
    const bottom = await runParseqOnCrop(
      'parseq100',
      crop.rgba,
      crop.width,
      crop.height,
      [0, midY, crop.width, crop.height],
      charset,
      pageVertical,
      false,
    );
    return { text: top.text + bottom.text, confidence: Math.min(top.confidence, bottom.confidence) };
  }

  return { text: rec.text, confidence: rec.confidence };
}

async function runStageBatchedPages(
  taskId: number,
  pages: Array<{ pageIndex: number; rgbaBuffer: ArrayBuffer; width: number; height: number } | null>,
  filterRuby: boolean,
): Promise<OcrPageResult[] | null> {
  const start = performance.now();
  await initPromise;
  if (!configData) throw new Error('OCR config not initialized');
  const cfg = configData;

  const pageCount = pages.length;
  if (pageCount === 0) return [];
  if (cancelledTasks.has(taskId)) return null;

  const pageStates: BatchPageState[] = new Array(pageCount);
  const tierQueues: Record<ParseqTier, QueuedLineCrop[]> = {
    parseq30: [],
    parseq50: [],
    parseq100: [],
  };

  let totalLines = 0;

  try {
    // Stage 1: DEIM across all pages in the batch (loaded once). Immediately crop line strips
    // and release full-page RGBA buffers so peak memory stays bounded even for multi-page batches.
    send({ type: 'PROGRESS', taskId, progress: { stage: 'detect', current: 0, total: pageCount } });
    for (let p = 0; p < pageCount; p += 1) {
      if (cancelledTasks.has(taskId)) return null;
      const page = pages[p];
      if (!page) continue;
      const { pageIndex, width, height } = page;
      let rgba: Uint8ClampedArray | null = new Uint8ClampedArray(page.rgbaBuffer);
      // Drop the caller's payload reference right away so only `rgba` keeps it alive during DEIM + cropping.
      pages[p] = null;

      const detections = await runDeimOnPage(rgba, width, height, cfg.classes);
      if (cancelledTasks.has(taskId)) {
        rgba = null;
        return null;
      }

      const figures = extractFigureBoxes(detections);
      const regions = recognitionRegions(detections);
      const pageVertical = detectDeimPageVertical(regions);
      const printedRubies = extractPrintedRubyBoxes(detections, pageVertical);
      const inkMask = measureOcrInk({
        data: rgba as Uint8ClampedArray<ArrayBuffer>,
        width,
        height,
        colorSpace: 'srgb',
      });
      const textDetections = regions.filter(det => {
        if (!isRecognizableRole(det.role)) return false;
        if (filterRuby && (det.role === 'ruby' || det.role === 'ad')) return false;
        return true;
      });

      pageStates[p] = {
        pageIndex,
        pageWidth: width,
        pageHeight: height,
        figures,
        printedRubies,
        inkMask,
        resultsByIndex: new Array<OcrRawBox | null>(textDetections.length).fill(null),
      };

      for (let idx = 0; idx < textDetections.length; idx += 1) {
        const det = textDetections[idx];
        const crop = extractLineCropRgba(rgba, width, height, det.box, { padBox: true, pageVertical });
        const tier = routeParseqTier(det.predCharCount);
        tierQueues[tier].push({
          pageSlot: p,
          lineIdx: idx,
          det: { ...det, vertical: isVerticalOcrCrop(crop.width, crop.height, pageVertical) },
          crop,
          pageVertical,
        });
      }
      totalLines += textDetections.length;

      // Release full-page 14MB RGBA buffer immediately after extracting compact line crops.
      rgba = null;
      send({ type: 'PROGRESS', taskId, progress: { stage: 'detect', current: p + 1, total: pageCount } });
    }

    if (lowMemoryMode) {
      await releaseSession('deim');
    }
    if (cancelledTasks.has(taskId)) return null;

    send({ type: 'PROGRESS', taskId, progress: { stage: 'recognize', current: 0, total: totalLines } });
    let completed = 0;

    const buildBoxWithGlyphLayout = (
      det: DeimDetection,
      text: string,
      confidence: number,
      crop: LineCropRgba,
    ): OcrRawBox => {
      const box = detectionToRawBox(det, text, confidence);
      if (!box.text.trim()) return box;
      const [cropX1, cropY1] = crop.box;
      const localX = Math.max(0, box.x - cropX1);
      const localY = Math.max(0, box.y - cropY1);
      const localW = Math.min(box.width, Math.max(0, crop.width - localX));
      const localH = Math.min(box.height, Math.max(0, crop.height - localY));
      if (localW <= 0 || localH <= 0) return box;
      const layout = measureGlyphLayout(
        {
          data: crop.rgba as Uint8ClampedArray<ArrayBuffer>,
          width: crop.width,
          height: crop.height,
          colorSpace: 'srgb',
        },
        { pageWidth: crop.width, pageHeight: crop.height },
        { ...box, x: localX, y: localY, width: localW, height: localH },
      );
      return layout ? { ...box, ...layout } : box;
    };

    // Stage 2: PARSeq30 across all queued crops in the batch.
    if (tierQueues.parseq30.length > 0 && !cancelledTasks.has(taskId)) {
      for (const item of tierQueues.parseq30) {
        if (cancelledTasks.has(taskId)) return null;
        const crop = item.crop;
        if (!crop) continue;
        const rec = await runParseqOnCrop(
          'parseq30',
          crop.rgba,
          crop.width,
          crop.height,
          [0, 0, crop.width, crop.height],
          cfg.charset,
          item.pageVertical,
          false,
        );
        const position = item.det.vertical && rec.rawLength < 25 ? findMissingVerticalMark(crop, rec.text) : null;
        if (position !== null) item.markCheck = { position, first: rec };
        if (rec.rawLength >= 25 || item.markCheck) {
          tierQueues.parseq50.push(item);
        } else {
          pageStates[item.pageSlot].resultsByIndex[item.lineIdx] = buildBoxWithGlyphLayout(item.det, rec.text, rec.confidence, crop);
          item.crop = null;
          completed += 1;
          send({ type: 'PROGRESS', taskId, progress: { stage: 'recognize', current: completed, total: totalLines } });
        }
      }
      tierQueues.parseq30.length = 0;
      if (lowMemoryMode) await releaseSession('parseq30');
    }

    // Stage 3: PARSeq50 across all queued + cascaded crops in the batch.
    if (tierQueues.parseq50.length > 0 && !cancelledTasks.has(taskId)) {
      for (const item of tierQueues.parseq50) {
        if (cancelledTasks.has(taskId)) return null;
        const crop = item.crop;
        if (!crop) continue;
        const second = await runParseqOnCrop(
          'parseq50',
          crop.rgba,
          crop.width,
          crop.height,
          [0, 0, crop.width, crop.height],
          cfg.charset,
          item.pageVertical,
          false,
        ).catch(error => {
          // An optional check must never invalidate a successful first reading.
          if (item.markCheck) return item.markCheck.first;
          throw error;
        });
        const rec = item.markCheck ? verifyVerticalMark(item.markCheck.first, second, item.markCheck.position) : second;
        if (rec.rawLength >= 45) {
          tierQueues.parseq100.push(item);
        } else {
          pageStates[item.pageSlot].resultsByIndex[item.lineIdx] = buildBoxWithGlyphLayout(item.det, rec.text, rec.confidence, crop);
          item.crop = null;
          completed += 1;
          send({ type: 'PROGRESS', taskId, progress: { stage: 'recognize', current: completed, total: totalLines } });
        }
      }
      tierQueues.parseq50.length = 0;
      if (lowMemoryMode) await releaseSession('parseq50');
    }

    // Stage 4: PARSeq100 across all queued + cascaded crops, with horizontal & vertical >= 98 split.
    if (tierQueues.parseq100.length > 0 && !cancelledTasks.has(taskId)) {
      for (const item of tierQueues.parseq100) {
        if (cancelledTasks.has(taskId)) return null;
        const crop = item.crop;
        if (!crop) continue;
        const rec = await runParseq100WithSplit(crop, item.pageVertical, cfg.charset);
        pageStates[item.pageSlot].resultsByIndex[item.lineIdx] = buildBoxWithGlyphLayout(item.det, rec.text, rec.confidence, crop);
        item.crop = null;
        completed += 1;
        send({ type: 'PROGRESS', taskId, progress: { stage: 'recognize', current: completed, total: totalLines } });
      }
      tierQueues.parseq100.length = 0;
      if (lowMemoryMode) await releaseSession('parseq100');
    }

    if (cancelledTasks.has(taskId)) return null;

    const totalElapsedMs = Math.round(performance.now() - start);
    const perPageElapsedMs = Math.round(totalElapsedMs / pageCount);
    return pageStates.map(state => ({
      pageIndex: state.pageIndex,
      recognitionVersion: NDLOCR_RECOGNITION_VERSION,
      glyphLayoutVersion: OCR_GLYPH_LAYOUT_VERSION,
      ...(state.inkMask ? { inkMask: state.inkMask } : {}),
      pageWidth: state.pageWidth,
      pageHeight: state.pageHeight,
      boxes: state.resultsByIndex.filter((b): b is OcrRawBox => b !== null && b.text.trim().length > 0),
      ...(state.printedRubies.length > 0 ? { printedRubies: state.printedRubies } : {}),
      figures: state.figures,
      engineUsed: 'ndlocr-lite',
      elapsedMs: perPageElapsedMs,
      warnings: [],
    }));
  } finally {
    if (lowMemoryMode && activeSessions.size > 0) {
      await releaseAllSessions();
    } else if (activeSessions.size > 0) {
      scheduleIdleRelease();
    }
  }
}

async function handleRecognize(request: Extract<OcrWorkerRequest, { type: 'RECOGNIZE' }>) {
  const pages: Array<{ pageIndex: number; rgbaBuffer: ArrayBuffer; width: number; height: number } | null> = [
    {
      pageIndex: 0,
      rgbaBuffer: request.rgbaBuffer,
      width: request.width,
      height: request.height,
    },
  ];
  // Clear request's buffer reference so GC can reclaim the full-page RGBA right after DEIM.
  (request as { rgbaBuffer: ArrayBuffer | null }).rgbaBuffer = null;
  const results = await runStageBatchedPages(request.taskId, pages, request.filterRuby);
  if (!results || results.length === 0) return;
  const pageResult = results[0];
  send({
    type: 'RESULT',
    taskId: request.taskId,
    result: {
      recognitionVersion: pageResult.recognitionVersion,
      glyphLayoutVersion: pageResult.glyphLayoutVersion,
      ...(pageResult.inkMask ? { inkMask: pageResult.inkMask } : {}),
      pageWidth: pageResult.pageWidth,
      pageHeight: pageResult.pageHeight,
      boxes: pageResult.boxes,
      ...(pageResult.printedRubies?.length ? { printedRubies: pageResult.printedRubies } : {}),
      figures: pageResult.figures,
      engineUsed: pageResult.engineUsed,
      elapsedMs: pageResult.elapsedMs,
      warnings: pageResult.warnings,
    },
  });
}

async function handleRecognizeBatch(request: Extract<OcrWorkerRequest, { type: 'RECOGNIZE_BATCH' }>) {
  const pages: Array<{ pageIndex: number; rgbaBuffer: ArrayBuffer; width: number; height: number } | null> =
    request.pages.slice();
  // Clear original array so per-page RGBA buffers can be reclaimed immediately after DEIM.
  request.pages.length = 0;
  const results = await runStageBatchedPages(request.taskId, pages, request.filterRuby);
  if (!results) return;
  send({
    type: 'BATCH_RESULT',
    taskId: request.taskId,
    results,
  });
}

onmessage = (event: MessageEvent<OcrWorkerRequest>) => {
  const req = event.data;

  // CANCEL must be recorded immediately outside the workQueue so an in-flight task observes it ASAP.
  if (req.type === 'CANCEL') {
    cancelledTasks.add(req.taskId);
    return;
  }

  if (req.type === 'INIT') {
    enqueueWork(async () => {
      modelBaseUrl = req.modelBaseUrl;
      ortBaseUrl = req.ortBaseUrl;
      lowMemoryMode = req.lowMemory;
      bundledRuntime = Boolean(req.bundled);
      webgpuDisabled = false;
      configuredThreads = resolveWasmNumThreads();

      initPromise = (async () => {
        webgpuSupported = await probeWebGpu();
        if (webgpuSupported) {
          try {
            ort = (await import('onnxruntime-web/webgpu')) as unknown as OrtModule;
            configureOrtEnv(ort);
            activeBackend = 'webgpu';
          } catch {
            webgpuSupported = false;
            webgpuDisabled = true;
            ort = await loadWasmOnlyOrt();
            activeBackend = resolveWasmBackendKind();
          }
        } else {
          ort = await loadWasmOnlyOrt();
          activeBackend = resolveWasmBackendKind();
        }
        store = new OcrModelStore({ bundled: bundledRuntime });
        configData = await store.loadConfig(modelBaseUrl);
      })();

      try {
        await initPromise;
        send({
          type: 'READY',
          status: 'ready',
          backend: activeBackend,
          numThreads: configuredThreads,
        });
      } catch (error) {
        send({
          type: 'READY',
          status: 'error',
          error: error instanceof Error ? error.message : String(error),
        });
      }
    });
    return;
  }

  if (req.type === 'RELEASE') {
    enqueueWork(async () => {
      await releaseAllSessions();
    });
    return;
  }

  if (req.type === 'RECOGNIZE') {
    enqueueWork(async () => {
      try {
        await handleRecognize(req);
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
    return;
  }

  if (req.type === 'RECOGNIZE_BATCH') {
    enqueueWork(async () => {
      try {
        await handleRecognizeBatch(req);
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
