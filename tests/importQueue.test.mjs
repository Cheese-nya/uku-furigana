import assert from 'node:assert/strict';
import Module from 'node:module';
import { test } from 'node:test';
import { loadTypescript } from './loadTypescript.mjs';

function loadHookWithHarness(relativePath) {
  let states = [];
  let refs = [];
  let cleanups = [];
  let effects = [];
  let stateCursor = 0;
  let refCursor = 0;
  let effectCursor = 0;
  let hookFn = null;
  let hookArgs = [];
  let latestReturn = null;

  const reactStub = {
    useState(initial) {
      const idx = stateCursor++;
      if (!(idx in states)) {
        states[idx] = typeof initial === 'function' ? initial() : initial;
      }
      const setState = (updater) => {
        states[idx] = typeof updater === 'function' ? updater(states[idx]) : updater;
        render();
      };
      return [states[idx], setState];
    },
    useRef(initial) {
      const idx = refCursor++;
      if (!(idx in refs)) refs[idx] = { current: initial };
      return refs[idx];
    },
    useCallback(fn) {
      return fn;
    },
    useEffect(fn, deps) {
      const idx = effectCursor++;
      const prev = effects[idx];
      const changed = !prev || !deps || deps.some((d, i) => !Object.is(d, prev.deps?.[i]));
      if (changed) {
        effects[idx] = { deps };
        cleanups[idx]?.();
        const cleanup = fn();
        cleanups[idx] = typeof cleanup === 'function' ? cleanup : undefined;
      }
    },
  };

  function render() {
    stateCursor = 0;
    refCursor = 0;
    effectCursor = 0;
    latestReturn = hookFn(...hookArgs);
    return latestReturn;
  }

  const origLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === 'react') return reactStub;
    return origLoad.call(this, request, parent, isMain);
  };
  let mod;
  try {
    mod = loadTypescript(relativePath);
  } finally {
    Module._load = origLoad;
  }

  return {
    mount(name, ...args) {
      states = [];
      refs = [];
      cleanups = [];
      effects = [];
      hookFn = mod[name];
      hookArgs = args;
      return render();
    },
    latest: () => latestReturn,
    unmount() {
      for (const cleanup of cleanups) cleanup?.();
    },
  };
}

const harness = loadHookWithHarness('../app/hooks/useImportQueue.ts');

test('useImportQueue marks commit-review cancel as cancelled (not failed) and aborts in-flight parses on unmount', async () => {
  let finishedSummary = null;
  let abortedOnSignal = false;
  let resolveSlowParse;

  const queue = harness.mount('useImportQueue', {
    parse: async (file, opts) => {
      if (file.name === 'slow.txt') {
        opts?.signal?.addEventListener('abort', () => { abortedOnSignal = true; }, { once: true });
        return new Promise((resolve) => { resolveSlowParse = resolve; });
      }
      return {
        title: file.name,
        content: '本文',
        format: 'txt',
        category: 'script',
        sourceOverrides: [],
        srtCues: [],
        images: [],
        warnings: [],
      };
    },
    fingerprint: async () => 'sha256:0',
    findDuplicate: () => null,
    buildPreview: (file, parsed) => ({
      fileName: file.name,
      fileSize: file.size,
      format: parsed.format,
      title: parsed.title,
      author: '',
      category: parsed.category,
      folderId: null,
      description: '',
      language: '',
      publisher: '',
      publishedAt: '',
      series: '',
      seriesIndex: '',
      identifier: '',
      stats: { characters: 2, lines: 1, chapters: 0, images: 0, rubies: 0, pages: 0 },
      chapters: [],
      sampleLines: ['本文'],
      warnings: [],
      duplicate: null,
    }),
    commit: async () => {
      throw new Error('QuotaExceededError');
    },
    onFinished: (summary) => { finishedSummary = summary; },
  });

  // 1. Single-file commit failure -> user cancels during commit error review
  queue.enqueue([new File(['本文'], 'a.txt'), new File(['次'], 'b.txt')]);
  await new Promise(r => setTimeout(r, 20));
  assert.ok(harness.latest().review?.error);
  harness.latest().cancel();
  await new Promise(r => setTimeout(r, 20));
  assert.deepEqual(harness.latest().items.map(i => i.status), ['cancelled', 'cancelled']);
  assert.deepEqual(finishedSummary, { total: 2, success: 0, failed: 0, skipped: 0, cancelled: 2, failedNames: [] });

  // 2. Unmounting while a parse is active aborts its AbortSignal
  harness.latest().enqueue([new File(['遅い'], 'slow.txt')]);
  await new Promise(r => setTimeout(r, 10));
  assert.equal(abortedOnSignal, false);
  harness.unmount();
  assert.equal(abortedOnSignal, true);
  resolveSlowParse?.({
    title: 'slow',
    content: '遅い',
    format: 'txt',
    category: 'script',
    sourceOverrides: [],
    srtCues: [],
    images: [],
    warnings: [],
  });
});

test('useImportQueue reports smooth per-page OCR progress (200ms throttle) while keeping 5% buckets for non-OCR stages', async () => {
  const origDateNow = Date.now;
  let fakeNow = 1000;
  Date.now = () => fakeNow;

  const progressEvents = [];
  const itemOcrCurrents = [];

  try {
    const queue = harness.mount('useImportQueue', {
      parse: async (file, opts) => {
        // Non-OCR text stage: pages 1..4 all fall in 0-4% bucket (5% bucket 0) even with 300ms gaps.
        opts?.onProgress?.({ stage: 'text', current: 1, total: 200 });
        fakeNow += 300;
        opts?.onProgress?.({ stage: 'text', current: 2, total: 200 });
        fakeNow += 300;
        opts?.onProgress?.({ stage: 'text', current: 4, total: 200 });
        fakeNow += 300;
        // Page 10 hits 5% (bucket 1) -> should emit.
        opts?.onProgress?.({ stage: 'text', current: 10, total: 200 });

        // OCR stage: bypasses 5% bucket and emits per page throttled to 200ms (plus stage change & final page).
        fakeNow += 50;
        opts?.onProgress?.({ stage: 'ocr', current: 1, total: 200 });
        itemOcrCurrents.push(harness.latest().items[0]?.progress?.current);

        // Within 200ms -> throttled
        fakeNow += 50;
        opts?.onProgress?.({ stage: 'ocr', current: 2, total: 200 });

        // >= 200ms later, still inside 0-4% (2%) -> emitted!
        fakeNow += 200;
        opts?.onProgress?.({ stage: 'ocr', current: 3, total: 200 });
        itemOcrCurrents.push(harness.latest().items[0]?.progress?.current);

        // >= 200ms later, still inside 0-4% (2%) -> emitted!
        fakeNow += 250;
        opts?.onProgress?.({ stage: 'ocr', current: 4, total: 200 });
        itemOcrCurrents.push(harness.latest().items[0]?.progress?.current);

        // Final page (current === total) even 10ms later -> emitted immediately!
        fakeNow += 10;
        opts?.onProgress?.({ stage: 'ocr', current: 200, total: 200 });
        itemOcrCurrents.push(harness.latest().items[0]?.progress?.current);

        return {
          title: file.name,
          content: '本文',
          format: 'pdf',
          category: 'novel',
          sourceOverrides: [],
          srtCues: [],
          images: [],
          warnings: [],
        };
      },
      fingerprint: async () => 'sha256:ocr-progress',
      findDuplicate: () => null,
      buildPreview: (file, parsed) => ({
        fileName: file.name,
        fileSize: file.size,
        format: parsed.format,
        title: parsed.title,
        author: '',
        category: parsed.category,
        folderId: null,
        description: '',
        language: '',
        publisher: '',
        publishedAt: '',
        series: '',
        seriesIndex: '',
        identifier: '',
        stats: { characters: 2, lines: 1, chapters: 0, images: 0, rubies: 0, pages: 200 },
        chapters: [],
        sampleLines: ['本文'],
        warnings: [],
        duplicate: null,
      }),
      commit: async () => ({ id: 'b1' }),
      onProgress: p => progressEvents.push(`${p.stage}:${p.percent}`),
    });

    queue.enqueue([new File(['pdf'], 'scan200.pdf')]);
    await new Promise(r => setTimeout(r, 20));
    harness.latest().cancel();
    await new Promise(r => setTimeout(r, 10));

    // Text stage: only bucket 0 (1%) and bucket 1 (5%) emitted.
    assert.deepEqual(
      progressEvents.filter(e => e.startsWith('text:')),
      ['text:1', 'text:5'],
    );
    // OCR stage: emitted on stage change (page 1 -> 1%), page 3 (2%), page 4 (2%), and final page 200 (100%).
    assert.deepEqual(
      progressEvents.filter(e => e.startsWith('ocr:')),
      ['ocr:1', 'ocr:2', 'ocr:2', 'ocr:100'],
    );
    assert.deepEqual(itemOcrCurrents, [1, 3, 4, 200]);
  } finally {
    Date.now = origDateNow;
    harness.unmount();
  }
});

test('useImportQueue honors explicit whole-import percent (< 100%) and forwards sub-batch OCR percent updates', async () => {
  const origDateNow = Date.now;
  let fakeNow = 5000;
  Date.now = () => fakeNow;
  const emitted = [];

  try {
    const queue = harness.mount('useImportQueue', {
      parse: async (file, opts) => {
        // Pass 1 reaches current===total (200/200) at explicit 25% instead of 100%!
        opts?.onProgress?.({ stage: 'text', current: 1, total: 200, percent: 6 });
        opts?.onProgress?.({ stage: 'text', current: 200, total: 200, percent: 25 });
        // NDLOCR sub-batch advances percent while current stays 0 inside an 8-page chunk.
        fakeNow += 250;
        opts?.onProgress?.({ stage: 'ocr', current: 0, total: 8, percent: 26 });
        fakeNow += 250;
        opts?.onProgress?.({ stage: 'ocr', current: 0, total: 8, percent: 42 });
        fakeNow += 250;
        opts?.onProgress?.({ stage: 'ocr', current: 0, total: 8, percent: 68 });
        fakeNow += 250;
        opts?.onProgress?.({ stage: 'ocr', current: 8, total: 8, percent: 92 });
        opts?.onProgress?.({ stage: 'chapters', current: 1, total: 1, percent: 94 });
        opts?.onProgress?.({ stage: 'done', current: 1, total: 1, percent: 96 });
        return {
          title: file.name,
          content: '本文',
          format: 'pdf',
          category: 'novel',
          sourceOverrides: [],
          srtCues: [],
          images: [],
          warnings: [],
        };
      },
      fingerprint: async () => 'sha256:explicit-pct',
      findDuplicate: () => null,
      buildPreview: (file, parsed) => ({
        fileName: file.name,
        fileSize: file.size,
        format: parsed.format,
        title: parsed.title,
        author: '',
        category: parsed.category,
        folderId: null,
        description: '',
        language: '',
        publisher: '',
        publishedAt: '',
        series: '',
        seriesIndex: '',
        identifier: '',
        stats: { characters: 2, lines: 1, chapters: 0, images: 0, rubies: 0, pages: 8 },
        chapters: [],
        sampleLines: ['本文'],
        warnings: [],
        duplicate: null,
      }),
      commit: async () => ({ id: 'b2' }),
      onProgress: p => emitted.push(`${p.stage}:${p.percent}`),
    });

    queue.enqueue([new File(['pdf'], 'batch8.pdf')]);
    await new Promise(r => setTimeout(r, 20));
    harness.latest().cancel();
    await new Promise(r => setTimeout(r, 10));

    assert.deepEqual(emitted, [
      'text:6',
      'text:25',
      'ocr:26',
      'ocr:42',
      'ocr:68',
      'ocr:92',
      'chapters:94',
      'done:96',
    ]);
    assert.ok(emitted.every(entry => !entry.endsWith(':100')));
  } finally {
    Date.now = origDateNow;
    harness.unmount();
  }
});
