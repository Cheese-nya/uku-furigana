import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { DOMParser } from '@xmldom/xmldom';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import JSZip from 'jszip';
import { loadTypescript } from './loadTypescript.mjs';

const { loadLibraryWithFallback, saveLibraryWithFallback } = loadTypescript('../app/utils/libraryStorage.ts');
const { upsertBook, validateLibraryDatabase } = loadTypescript('../app/utils/libraryDatabase.ts');
const { fingerprintText } = loadTypescript('../app/utils/correctionDatabase.ts');
const { parseBookFile } = loadTypescript('../app/utils/bookImport.ts');
const { loadBookSource, hasBookSource } = loadTypescript('../app/utils/bookSourceStore.ts');
const { saveBookOcrPages, loadBookOcrPages, loadBookOcrPage } = loadTypescript('../app/utils/ocrCacheStore.ts');

const STORAGE_KEY = 'furigana-library-v1';

/** Minimal DOM shims: window, localStorage and IndexedDB (queueMicrotask async). */
function installBrowserShims() {
  const records = new Map(); // localStorage records
  const idb = new Map(); // IndexedDB record store
  globalThis.window = { location: { search: '' } };
  globalThis.localStorage = {
    getItem: key => records.get(key) ?? null,
    setItem: (key, value) => records.set(key, value),
  };
  globalThis.indexedDB = {
    open() {
      const request = {};
      queueMicrotask(() => {
        request.result = {
          objectStoreNames: { contains: () => true },
          transaction() {
            return { objectStore: () => ({
              get() { const get = {}; queueMicrotask(() => { get.result = idb.get('database'); get.onsuccess?.(); }); return get; },
              put(value) { idb.set('database', value); const put = {}; queueMicrotask(() => put.onsuccess?.()); return put; },
            }) };
          },
          close() {},
        };
        request.onsuccess?.();
      });
      return request;
    },
  };
  return {
    records,
    idb,
    cleanup() {
      delete globalThis.window;
      delete globalThis.localStorage;
      delete globalThis.indexedDB;
    },
  };
}

test('loadLibraryWithFallback seeds starter books into localStorage on first run', async () => {
  const shims = installBrowserShims();
  try {
    assert.equal(shims.records.get(STORAGE_KEY), undefined);
    const db = await loadLibraryWithFallback();
    const raw = shims.records.get(STORAGE_KEY);
    assert.ok(raw, 'starter books must be persisted to localStorage');
    const persisted = JSON.parse(raw);
    assert.equal(persisted.version, 2);
    assert.equal(persisted.books['book:starter-dubbing'].category, 'script');
    assert.equal(Object.keys(db.books).length, 3);
    assert.deepEqual(Object.keys(db.books).sort(), ['book:starter-dubbing', 'book:starter-miyazawa', 'book:starter-soseki']);
  } finally {
    shims.cleanup();
  }
});

test('loadLibraryWithFallback prefers the desktop pywebview API', async () => {
  const shims = installBrowserShims();
  const desktop = new Map();
  globalThis.window.pywebview = { api: {
    async load_library_database() { return desktop.get('db') ?? null; },
    async save_library_database(data) { desktop.set('db', data); return { success: true }; },
  } };
  try {
    const seeded = await loadLibraryWithFallback();
    // On first desktop run the loader seeds starter books back via save_library_database.
    assert.ok(desktop.get('db'), 'first desktop load must persist starter books through the API');
    assert.equal(desktop.get('db').books['book:starter-dubbing'].category, 'script');
    assert.equal(seeded.books['book:starter-soseki'].author, '夏目漱石');
    assert.equal(shims.records.size, 0, 'desktop mode must not fall back to localStorage');

    const custom = await upsertBook(seeded, { bookId: 'book:custom', title: '桌面保存测试', content: '本文', now: 5 });
    assert.equal(await saveLibraryWithFallback(custom), true);
    assert.equal(desktop.get('db').books['book:custom'].title, '桌面保存测试');

    const reloaded = await loadLibraryWithFallback();
    assert.equal(reloaded.books['book:custom'].bookId, 'book:custom');
  } finally {
    shims.cleanup();
  }
});

test('loadLibraryWithFallback recovers starter books when localStorage JSON is corrupt', async () => {
  const shims = installBrowserShims();
  try {
    shims.records.set(STORAGE_KEY, '{not valid jsonizm!!');
    // Corrupt JSON must never crash the app: fall back to starter books and keep the UI usable.
    const db = await loadLibraryWithFallback();
    assert.equal(Object.keys(db.books).length, 3);
    assert.ok(db.books['book:starter-dubbing'].content.length > 0);
    assert.ok(db.books['book:starter-miyazawa'].content.length > 0);
  } finally {
    shims.cleanup();
  }
});

test('loadLibraryWithFallback round-trips custom data through saveLibraryWithFallback', async () => {
  const shims = installBrowserShims();
  try {
    const seeded = await loadLibraryWithFallback();
    const custom = await upsertBook(seeded, { bookId: 'book:roundtrip', title: '往返测试', content: '本文', now: 7 });
    shims.records.clear();
    shims.idb.clear();
    assert.equal(await saveLibraryWithFallback(custom), true);
    const reloaded = await loadLibraryWithFallback();
    assert.equal(reloaded.books['book:roundtrip'].title, '往返测试');
  } finally {
    shims.cleanup();
  }
});

test('saveLibraryWithFallback returns false without throwing on write failure', async () => {
  const shims = installBrowserShims();
  globalThis.window.pywebview = { api: {
    async load_library_database() { return null; },
    async save_library_database() { return { success: false, error: '桌面写入失败' }; },
  } };
  try {
    const data = await loadLibraryWithFallback();
    assert.equal(await saveLibraryWithFallback(data), false);
  } finally {
    shims.cleanup();
  }
});

test('manifest.json declares standalone display, relative start_url and valid icons', () => {
  const manifestPath = fileURLToPath(new URL('../public/manifest.json', import.meta.url));
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  assert.equal(manifest.display, 'standalone');
  assert.equal(manifest.start_url, './');
  assert.ok(Array.isArray(manifest.icons) && manifest.icons.length > 0, 'manifest must list icons');
  for (const icon of manifest.icons) {
    assert.match(icon.src, /\.(png|jpg|jpeg|webp|svg)$/);
    assert.match(icon.sizes, /^\d+x\d+$/);
    assert.ok(typeof icon.type === 'string' && icon.type.startsWith('image/'), 'icon must declare an image MIME type');
  }
  assert.ok(manifest.icons.some(icon => parseInt(icon.sizes, 10) >= 192), 'manifest must include a 192px+ icon');
});

test('Settings menu has no external links (removed with the mockup rebuild)', () => {
  const settings = readFileSync(fileURLToPath(new URL('../app/components/SettingsMenu.tsx', import.meta.url)), 'utf8');
  assert.equal(/<a\s/.test(settings), false);
});

let activeHookRuntime = null;
const sharedReactStub = {
  useState: initial => activeHookRuntime.useState(initial),
  useRef: initial => activeHookRuntime.useRef(initial),
  useCallback: fn => activeHookRuntime.useCallback(fn),
  useMemo: (fn, deps) => activeHookRuntime.useMemo(fn, deps),
  useEffect: (fn, deps) => activeHookRuntime.useEffect(fn, deps),
};

function loadHookWithHarness(relativePath) {
  const runtime = {
    states: [],
    refs: [],
    memos: [],
    cleanups: [],
    effects: [],
    stateCursor: 0,
    refCursor: 0,
    memoCursor: 0,
    effectCursor: 0,
    hookFn: null,
    hookArgs: [],
    latestReturn: null,
    useState(initial) {
      const idx = runtime.stateCursor++;
      if (!(idx in runtime.states)) {
        runtime.states[idx] = typeof initial === 'function' ? initial() : initial;
      }
      const setState = (updater) => {
        runtime.states[idx] = typeof updater === 'function' ? updater(runtime.states[idx]) : updater;
        render();
      };
      return [runtime.states[idx], setState];
    },
    useRef(initial) {
      const idx = runtime.refCursor++;
      if (!(idx in runtime.refs)) runtime.refs[idx] = { current: initial };
      return runtime.refs[idx];
    },
    useCallback(fn) {
      return fn;
    },
    useMemo(fn, deps) {
      const idx = runtime.memoCursor++;
      const prev = runtime.memos[idx];
      const changed = !prev || !deps || deps.some((d, i) => !Object.is(d, prev.deps?.[i]));
      if (changed) {
        runtime.memos[idx] = { value: fn(), deps };
      }
      return runtime.memos[idx].value;
    },
    useEffect(fn, deps) {
      const idx = runtime.effectCursor++;
      const prev = runtime.effects[idx];
      const changed = !prev || !deps || deps.some((d, i) => !Object.is(d, prev.deps?.[i]));
      if (changed) {
        runtime.effects[idx] = { deps };
        runtime.cleanups[idx]?.();
        const cleanup = fn();
        runtime.cleanups[idx] = typeof cleanup === 'function' ? cleanup : undefined;
      }
    },
  };

  function render() {
    activeHookRuntime = runtime;
    runtime.stateCursor = 0;
    runtime.refCursor = 0;
    runtime.memoCursor = 0;
    runtime.effectCursor = 0;
    runtime.latestReturn = runtime.hookFn(...runtime.hookArgs);
    return runtime.latestReturn;
  }

  const origLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === 'react') return sharedReactStub;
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
      runtime.states = [];
      runtime.refs = [];
      runtime.memos = [];
      runtime.cleanups = [];
      runtime.effects = [];
      runtime.hookFn = mod[name];
      runtime.hookArgs = args;
      return render();
    },
    latest: () => runtime.latestReturn,
    unmount() {
      for (const cleanup of runtime.cleanups) cleanup?.();
    },
  };
}

function installControllerShims() {
  const localMap = new Map();
  const idbFactory = new IDBFactory();
  const origWindow = globalThis.window;
  const origDocument = globalThis.document;
  const origLocalStorage = globalThis.localStorage;
  const origIndexedDB = globalThis.indexedDB;
  const origKeyRange = globalThis.IDBKeyRange;

  globalThis.window = {
    location: { search: '' },
    addEventListener() {},
    removeEventListener() {},
  };
  globalThis.document = {
    visibilityState: 'visible',
    addEventListener() {},
    removeEventListener() {},
  };
  globalThis.localStorage = {
    getItem: key => localMap.get(key) ?? null,
    setItem: (key, value) => localMap.set(key, value),
    removeItem: key => localMap.delete(key),
  };
  globalThis.indexedDB = idbFactory;
  globalThis.IDBKeyRange = IDBKeyRange;

  return {
    idbFactory,
    localMap,
    cleanup() {
      if (origWindow === undefined) delete globalThis.window;
      else globalThis.window = origWindow;
      if (origDocument === undefined) delete globalThis.document;
      else globalThis.document = origDocument;
      if (origLocalStorage === undefined) delete globalThis.localStorage;
      else globalThis.localStorage = origLocalStorage;
      if (origIndexedDB === undefined) delete globalThis.indexedDB;
      else globalThis.indexedDB = origIndexedDB;
      if (origKeyRange === undefined) delete globalThis.IDBKeyRange;
      else globalThis.IDBKeyRange = origKeyRange;
    },
  };
}

function makeControllerOptions() {
  const t = new Proxy({}, { get: (_, prop) => String(prop) });
  return {
    t,
    rubyType: 'hiragana',
    docTitle: 'Demo',
    rawText: '本文',
    sourceOverrides: [],
    srtCues: [],
    documentId: 'script:demo',
    databaseRef: { current: { version: 2, glossary: {}, scripts: {} } },
    setDatabase() {},
    setDocumentId() {},
    setDocTitle() {},
    setRawText() {},
    setSourceOverrides() {},
    setSrtCues() {},
    setEditingToken() {},
    setActiveTab() {},
    setImportError() {},
  };
}

function makeFileList(files) {
  const list = [...files];
  list.item = idx => list[idx] ?? null;
  return list;
}

async function buildSampleEpubFile(name, title, bodyText) {
  const zip = new JSZip();
  zip.file('mimetype', 'application/epub+zip', { compression: 'STORE' });
  zip.file('META-INF/container.xml', `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>
</container>`);
  zip.file('OEBPS/content.opf', `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" xmlns:dc="http://purl.org/dc/elements/1.1/" version="3.0">
  <metadata><dc:title>${title}</dc:title><dc:creator>テスト著者</dc:creator></metadata>
  <manifest><item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/></manifest>
  <spine><itemref idref="ch1"/></spine>
</package>`);
  zip.file('OEBPS/ch1.xhtml', `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml"><body><p>${bodyText}</p></body></html>`);
  const bytes = await zip.generateAsync({ type: 'uint8array' });
  return new File([bytes], name, { type: 'application/epub+zip' });
}

test('parseBookFile retains sourceFile for EPUB imports and omits it for TXT imports', async () => {
  const origDomParser = globalThis.DOMParser;
  globalThis.DOMParser = DOMParser;
  try {
    const epubFile = await buildSampleEpubFile('sample.epub', 'テスト小説', '吾輩は猫である。');
    const parsedEpub = await parseBookFile(epubFile);
    assert.equal(parsedEpub.format, 'epub');
    assert.ok(parsedEpub.sourceFile);
    assert.deepEqual(
      new Uint8Array(await parsedEpub.sourceFile.arrayBuffer()),
      new Uint8Array(await epubFile.arrayBuffer()),
    );

    const txtFile = new File(['吾輩は猫である。'], 'sample.txt', { type: 'text/plain' });
    const parsedTxt = await parseBookFile(txtFile);
    assert.equal(parsedTxt.format, 'txt');
    assert.equal(parsedTxt.sourceFile, undefined);
  } finally {
    if (origDomParser === undefined) delete globalThis.DOMParser;
    else globalThis.DOMParser = origDomParser;
  }
});

test('useImportQueue forwards original File alongside parsed.sourceFile and parsed.ocrPages to commit', async () => {
  const harness = loadHookWithHarness('../app/hooks/useImportQueue.ts');
  let receivedArgs = null;
  const sourceFile = new File([new Uint8Array([0x25, 0x50, 0x44, 0x46])], 'scan.pdf', { type: 'application/pdf' });
  const ocrPages = [{
    pageKey: 'pdf:page:1',
    pageResult: { pageIndex: 0, pageWidth: 800, pageHeight: 1200, boxes: [], engineUsed: 'ndlocr-lite', elapsedMs: 5, warnings: [] },
  }];

  try {
    const queue = harness.mount('useImportQueue', {
      parse: async file => ({
        title: 'Scan Book',
        content: '本文',
        format: 'pdf',
        category: 'novel',
        sourceOverrides: [],
        srtCues: [],
        images: [],
        warnings: [],
        sourceFile: file,
        ocrPages,
      }),
      fingerprint: async () => 'sha256:scan',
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
      commit: async args => {
        receivedArgs = args;
        return { bookId: 'book:scan-1', title: args.edit.title };
      },
    });

    queue.enqueue([sourceFile]);
    await new Promise(r => setTimeout(r, 20));
    const review = harness.latest().review;
    assert.ok(review?.preview);
    harness.latest().resolveReview({
      action: 'confirm',
      edit: {
        title: 'Scan Book',
        author: '',
        category: 'novel',
        folderId: null,
        description: '',
        language: '',
        publisher: '',
        publishedAt: '',
        series: '',
        seriesIndex: '',
        identifier: '',
      },
      duplicateMode: 'keep-both',
    });
    await new Promise(r => setTimeout(r, 20));

    assert.equal(receivedArgs?.file, sourceFile);
    assert.equal(receivedArgs?.parsed.sourceFile, sourceFile);
    assert.deepEqual(receivedArgs?.parsed.ocrPages, ocrPages);
  } finally {
    harness.unmount();
  }
});

test('useLibraryController persists source binary and OCR cache across fresh import, merge, keep-both, delete, and quota errors', async () => {
  const shims = installControllerShims();
  const origDomParser = globalThis.DOMParser;
  globalThis.DOMParser = DOMParser;
  const harness = loadHookWithHarness('../app/hooks/useLibraryController.ts');

  try {
    harness.mount('useLibraryController', makeControllerOptions());
    await new Promise(r => setTimeout(r, 30));

    // 1. Fresh EPUB import persists book metadata + source binary
    const epubFile1 = await buildSampleEpubFile('novel.epub', '風立ちぬ', '風立ちぬ、いざ生きめやも。');
    await harness.latest().importLibraryFiles(makeFileList([epubFile1]));
    for (let i = 0; i < 20 && !harness.latest().importReview; i += 1) {
      await new Promise(r => setTimeout(r, 15));
    }
    const review1 = harness.latest().importReview;
    assert.ok(review1?.preview, `unexpected review1: ${JSON.stringify(review1)}`);
    harness.latest().resolveImportReview({
      action: 'confirm',
      edit: {
        title: review1.preview.title,
        author: review1.preview.author,
        category: review1.preview.category,
        folderId: null,
        description: '',
        language: '',
        publisher: '',
        publishedAt: '',
        series: '',
        seriesIndex: '',
        identifier: '',
      },
      duplicateMode: 'keep-both',
    });
    for (let i = 0; i < 20 && harness.latest().importQueueRunning; i += 1) {
      await new Promise(r => setTimeout(r, 15));
    }

    const firstBook = harness.latest().activeBook;
    assert.ok(firstBook);
    assert.equal(firstBook.format, 'epub');
    assert.equal(await hasBookSource(firstBook.bookId), true);
    const loaded1 = await loadBookSource(firstBook.bookId);
    assert.equal(loaded1?.meta.fileName, 'novel.epub');
    assert.deepEqual(
      new Uint8Array(await loaded1.blob.arrayBuffer()),
      new Uint8Array(await epubFile1.arrayBuffer()),
    );

    // Seed an OCR cache entry on firstBook (simulating import-time or reader-time OCR) and add bookmark/progress
    await saveBookOcrPages(firstBook.bookId, [
      {
        pageKey: 'epub:OEBPS/stale.xhtml#img-0',
        pageResult: { pageIndex: 0, pageWidth: 600, pageHeight: 800, boxes: [], engineUsed: 'ndlocr-lite', elapsedMs: 10, warnings: [] },
      },
    ]);
    harness.latest().handleReaderProgress(0, 0, 1);
    harness.latest().handleAddBookmark(0, '栞');
    await new Promise(r => setTimeout(r, 10));

    // 2. Duplicate import with "merge" replaces source binary, clears stale OCR cache, and preserves bookmarks
    const epubFile2 = await buildSampleEpubFile('novel-v2.epub', '風立ちぬ', '風立ちぬ、いざ生きめやも。');
    await harness.latest().importLibraryFiles(makeFileList([epubFile2]));
    for (let i = 0; i < 20 && !harness.latest().importReview; i += 1) {
      await new Promise(r => setTimeout(r, 15));
    }
    const review2 = harness.latest().importReview;
    assert.ok(review2?.preview?.duplicate);
    harness.latest().resolveImportReview({
      action: 'confirm',
      edit: {
        title: review2.preview.title,
        author: review2.preview.author,
        category: review2.preview.category,
        folderId: null,
        description: '',
        language: '',
        publisher: '',
        publishedAt: '',
        series: '',
        seriesIndex: '',
        identifier: '',
      },
      duplicateMode: 'merge',
    });
    for (let i = 0; i < 20 && harness.latest().importQueueRunning; i += 1) {
      await new Promise(r => setTimeout(r, 15));
    }

    const mergedBook = harness.latest().libraryDb.books[firstBook.bookId];
    assert.ok(mergedBook);
    assert.equal(mergedBook.bookmarks.length, 1);
    assert.equal(mergedBook.bookmarks[0].label, '栞');
    const loadedMerged = await loadBookSource(firstBook.bookId);
    assert.equal(loadedMerged?.meta.fileName, 'novel-v2.epub');
    assert.deepEqual(
      new Uint8Array(await loadedMerged.blob.arrayBuffer()),
      new Uint8Array(await epubFile2.arrayBuffer()),
    );
    assert.deepEqual(await loadBookOcrPages(firstBook.bookId), {});

    // Add fresh OCR cache to mergedBook, then test keep-both creates independent second book
    await saveBookOcrPages(firstBook.bookId, [
      {
        pageKey: 'pdf:page:1',
        pageResult: { pageIndex: 0, pageWidth: 700, pageHeight: 900, boxes: [], engineUsed: 'ndlocr-lite', elapsedMs: 9, warnings: [] },
      },
    ]);
    const epubFile3 = await buildSampleEpubFile('novel-copy.epub', '風立ちぬ', '風立ちぬ、いざ生きめやも。');
    await harness.latest().importLibraryFiles(makeFileList([epubFile3]));
    for (let i = 0; i < 20 && !harness.latest().importReview; i += 1) {
      await new Promise(r => setTimeout(r, 15));
    }
    const review3 = harness.latest().importReview;
    assert.ok(review3?.preview?.duplicate);
    harness.latest().resolveImportReview({
      action: 'confirm',
      edit: {
        title: '風立ちぬ (別版)',
        author: review3.preview.author,
        category: review3.preview.category,
        folderId: null,
        description: '',
        language: '',
        publisher: '',
        publishedAt: '',
        series: '',
        seriesIndex: '',
        identifier: '',
      },
      duplicateMode: 'keep-both',
    });
    for (let i = 0; i < 20 && harness.latest().importQueueRunning; i += 1) {
      await new Promise(r => setTimeout(r, 15));
    }
    const secondBookId = harness.latest().activeBookId;
    assert.ok(secondBookId && secondBookId !== firstBook.bookId);
    assert.equal((await loadBookSource(secondBookId))?.meta.fileName, 'novel-copy.epub');
    assert.equal((await loadBookSource(firstBook.bookId))?.meta.fileName, 'novel-v2.epub');
    assert.ok(await loadBookOcrPage(firstBook.bookId, 'pdf:page:1'));

    // 3. Deleting firstBook deletes both its binary source and OCR cache while keeping secondBook intact
    harness.latest().handleDeleteBook(firstBook.bookId);
    await new Promise(r => setTimeout(r, 30));
    assert.equal(harness.latest().libraryDb.books[firstBook.bookId], undefined);
    assert.equal(await hasBookSource(firstBook.bookId), false);
    assert.equal(await loadBookSource(firstBook.bookId), null);
    assert.deepEqual(await loadBookOcrPages(firstBook.bookId), {});
    assert.equal(await hasBookSource(secondBookId), true);

    // 4. QuotaExceededError / store write failure must NOT abort BookItem metadata persistence
    const realOpen = shims.idbFactory.open.bind(shims.idbFactory);
    globalThis.indexedDB = {
      open(name, version) {
        if (name === 'uku-book-sources') {
          const req = { error: Object.assign(new Error('QuotaExceededError'), { name: 'QuotaExceededError' }), onsuccess: null, onerror: null, onupgradeneeded: null };
          queueMicrotask(() => req.onerror?.());
          return req;
        }
        return realOpen(name, version);
      },
    };
    const epubFile4 = await buildSampleEpubFile('quota-test.epub', '容量制限テスト', '別の本文です。');
    await harness.latest().importLibraryFiles(makeFileList([epubFile4]));
    for (let i = 0; i < 20 && !harness.latest().importReview; i += 1) {
      await new Promise(r => setTimeout(r, 15));
    }
    const review4 = harness.latest().importReview;
    assert.ok(review4?.preview);
    harness.latest().resolveImportReview({
      action: 'confirm',
      edit: {
        title: '容量制限テスト',
        author: '',
        category: 'novel',
        folderId: null,
        description: '',
        language: '',
        publisher: '',
        publishedAt: '',
        series: '',
        seriesIndex: '',
        identifier: '',
      },
      duplicateMode: 'keep-both',
    });
    for (let i = 0; i < 20 && harness.latest().importQueueRunning; i += 1) {
      await new Promise(r => setTimeout(r, 15));
    }
    const quotaBook = harness.latest().activeBook;
    assert.equal(quotaBook?.title, '容量制限テスト');
    assert.ok(harness.latest().libraryDb.books[quotaBook.bookId]);
  } finally {
    harness.unmount();
    if (origDomParser === undefined) delete globalThis.DOMParser;
    else globalThis.DOMParser = origDomParser;
    shims.cleanup();
  }
});

test('parseBookFile (pdf) and useLibraryController seed ocrPages into ocrCacheStore on import', async () => {
  const shims = installControllerShims();
  const pdfFile = new File([new TextEncoder().encode('%PDF-1.7\n1 0 obj\n')], 'scanned-novel.pdf', { type: 'application/pdf' });
  const seededPageResult = {
    pageIndex: 0,
    pageWidth: 800,
    pageHeight: 1200,
    engineUsed: 'ndlocr-lite',
    elapsedMs: 12,
    warnings: [],
    boxes: [{ x: 600, y: 120, width: 32, height: 320, text: 'スキャンされた本文です。', confidence: 0.96, role: 'main', vertical: true }],
  };
  const pdfImporterMod = loadTypescript('../app/utils/pdfImporter.ts');
  const origImportPdf = pdfImporterMod.importPdf;
  pdfImporterMod.importPdf = async () => ({
    title: 'スキャン文庫',
    author: '著者',
    text: 'スキャンされた本文です。',
    overrides: [],
    chapters: [],
    images: [],
    warnings: [{ code: 'ocr-recognized', count: 1 }],
    pageStarts: [0],
    ocrPages: [{ pageKey: 'pdf:page:1', pageResult: seededPageResult }],
  });

  const harness = loadHookWithHarness('../app/hooks/useLibraryController.ts');
  try {
    const parsedPdf = await parseBookFile(pdfFile);
    assert.equal(parsedPdf.format, 'pdf');
    assert.equal(parsedPdf.sourceFile, pdfFile);
    assert.equal(parsedPdf.ocrPages?.length, 1);

    harness.mount('useLibraryController', makeControllerOptions());
    await new Promise(r => setTimeout(r, 30));

    await harness.latest().importLibraryFiles(makeFileList([pdfFile]));
    for (let i = 0; i < 20 && !harness.latest().importReview; i += 1) {
      await new Promise(r => setTimeout(r, 15));
    }
    const review = harness.latest().importReview;
    assert.ok(review?.preview, `unexpected review: ${JSON.stringify(review)}`);
    harness.latest().resolveImportReview({
      action: 'confirm',
      edit: {
        title: review.preview.title,
        author: review.preview.author,
        category: review.preview.category,
        folderId: null,
        description: '',
        language: '',
        publisher: '',
        publishedAt: '',
        series: '',
        seriesIndex: '',
        identifier: '',
      },
      duplicateMode: 'keep-both',
    });
    for (let i = 0; i < 20 && harness.latest().importQueueRunning; i += 1) {
      await new Promise(r => setTimeout(r, 15));
    }

    const pdfBook = harness.latest().activeBook;
    assert.ok(pdfBook);
    assert.equal(pdfBook.format, 'pdf');
    assert.equal(await hasBookSource(pdfBook.bookId), true);
    assert.deepEqual(await loadBookOcrPage(pdfBook.bookId, 'pdf:page:1'), seededPageResult);
  } finally {
    pdfImporterMod.importPdf = origImportPdf;
    harness.unmount();
    shims.cleanup();
  }
});

test('Legacy PDF/EPUB BookItem metadata validates cleanly and reports missing stored source for reflow fallback', async () => {
  const shims = installControllerShims();
  try {
    const fingerprint = await fingerprintText('一行目\n二行目');
    const validated = validateLibraryDatabase({
      version: 2,
      books: {
        'book:legacy-pdf': {
          bookId: 'book:legacy-pdf',
          title: '旧PDF',
          author: '著者',
          category: 'novel',
          format: 'pdf',
          coverTheme: 'indigo',
          content: '一行目\n二行目',
          fingerprint,
          sourceOverrides: [],
          pdfLayout: { pageWidth: 595, pageHeight: 842, vertical: false, fontSize: 12 },
          pageStarts: [0, 1],
          pageLabels: ['1', '2'],
          chapters: [{ id: 'ch-1', title: '第一章', startLine: 0, endLine: 1, page: 1 }],
          readingProgress: { chapterIndex: 0, lineIndex: 1, percentage: 100, updatedAt: 1 },
          bookmarks: [],
          favorite: false,
          createdAt: 1,
          updatedAt: 1,
          lastReadAt: 1,
        },
      },
      folders: {},
    });
    const legacyBook = validated.books['book:legacy-pdf'];
    assert.equal(legacyBook.format, 'pdf');
    assert.deepEqual(legacyBook.pageStarts, [0, 1]);
    assert.deepEqual(legacyBook.pageLabels, ['1', '2']);
    assert.equal(await hasBookSource('book:legacy-pdf'), false);
    assert.equal(await loadBookSource('book:legacy-pdf'), null);
  } finally {
    shims.cleanup();
  }
});
