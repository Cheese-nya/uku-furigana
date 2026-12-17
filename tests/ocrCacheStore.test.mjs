import assert from 'node:assert/strict';
import { test } from 'node:test';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { loadTypescript } from './loadTypescript.mjs';

if (typeof globalThis.IDBKeyRange === 'undefined') {
  globalThis.IDBKeyRange = IDBKeyRange;
}

const {
  OcrCacheStore,
  saveBookOcrPage,
  saveBookOcrPages,
  loadBookOcrPage,
  loadBookOcrPages,
  deleteBookOcrCache,
} = loadTypescript('../app/utils/ocrCacheStore.ts');

const makePageResult = (text, pageIndex = 0) => ({
  pageIndex,
  pageWidth: 800,
  pageHeight: 1200,
  engineUsed: 'ndlocr-lite',
  elapsedMs: 15,
  warnings: [],
  boxes: [
    { x: 100, y: 120, width: 32, height: 300, text, confidence: 0.96, role: 'main', vertical: true },
  ],
});

test('OcrCacheStore IndexedDB single/batch round-trips, per-book isolation, overwrite, and prototype safety', async () => {
  const idb = new IDBFactory();
  const store = new OcrCacheStore({ indexedDB: idb, desktop: false });

  assert.equal(await store.loadBookOcrPage('book:missing', 'pdf:page:1'), null);
  assert.deepEqual(await store.loadBookOcrPages('book:missing'), {});
  await store.saveBookOcrPages('book:1', []);

  const page1 = makePageResult('一頁目の本文', 0);
  const epubImg = makePageResult('挿絵の台詞', 0);
  await store.saveBookOcrPage('book:1', 'pdf:page:1', page1);
  await store.saveBookOcrPages('book:1', [
    { pageKey: 'epub:OEBPS/page01.xhtml#img-0', pageResult: epubImg },
    // Malicious / invalid entries must be ignored
    { pageKey: '__proto__', pageResult: makePageResult('bad') },
    { pageKey: 'pdf:page:bad', pageResult: { pageWidth: Number.NaN, pageHeight: 100, boxes: [] } },
  ]);
  await store.saveBookOcrPage('book:2', 'pdf:page:1', makePageResult('別本の本文', 0));

  assert.deepEqual(await store.loadBookOcrPage('book:1', 'pdf:page:1'), page1);
  assert.deepEqual(await store.loadBookOcrPage('book:1', 'epub:OEBPS/page01.xhtml#img-0'), epubImg);
  assert.equal(await store.loadBookOcrPage('book:1', '__proto__'), null);

  const book1Pages = await store.loadBookOcrPages('book:1');
  assert.deepEqual(Object.keys(book1Pages).sort(), ['epub:OEBPS/page01.xhtml#img-0', 'pdf:page:1']);
  assert.equal(Object.prototype.hasOwnProperty.call(book1Pages, '__proto__'), false);

  // Overwrite single page without duplicating
  const page1v2 = makePageResult('更新された一頁目', 0);
  await store.saveBookOcrPage('book:1', 'pdf:page:1', page1v2);
  assert.deepEqual(await store.loadBookOcrPage('book:1', 'pdf:page:1'), page1v2);
  assert.deepEqual(Object.keys(await store.loadBookOcrPages('book:1')).sort(), ['epub:OEBPS/page01.xhtml#img-0', 'pdf:page:1']);

  // Deleting book:1 preserves book:2
  await store.deleteBookOcrCache('book:1');
  assert.deepEqual(await store.loadBookOcrPages('book:1'), {});
  assert.equal((await store.loadBookOcrPage('book:2', 'pdf:page:1'))?.boxes[0].text, '別本の本文');
});

test('damage inside an OCR cache page cannot break other pages or legacy results', async () => {
  const old = makePageResult('旧版の本文');
  const rows = {
    old,
    blank: { ...old, boxes: [] },
    brokenLine: { ...old, boxes: [null] },
    brokenText: { ...old, boxes: [{ ...old.boxes[0], text: 42 }] },
    brokenSize: { ...old, pageHeight: 0 },
    brokenMark: { ...old, printedRubies: [null] },
    brokenList: { ...old, printedRubies: {} },
    brokenFigure: { ...old, figures: [{ x: 2 }] },
  };
  const store = new OcrCacheStore({
    desktop: true,
    fetch: async url => {
      const key = new URL(url, 'https://example.invalid').searchParams.get('pageKey');
      return Response.json(key ? { pageResult: rows[key] } : { pages: rows });
    },
  });
  assert.deepEqual(await store.loadBookOcrPages('book'), { old, blank: rows.blank });
  assert.equal(await store.loadBookOcrPage('book', 'brokenLine'), null);
  assert.equal(await store.loadBookOcrPage('book', 'brokenList'), null);
});

test('OcrCacheStore routes Desktop HTTP endpoints with query-encoded pageKeys', async () => {
  const calls = [];
  const books = new Map();

  const fakeFetch = async (url, init = {}) => {
    const method = (init.method || 'GET').toUpperCase();
    const parsed = new URL(String(url), 'http://127.0.0.1');
    calls.push({ path: parsed.pathname, search: parsed.search, method, cache: init.cache });
    const bookId = decodeURIComponent(parsed.pathname.slice('/api/ocr-cache/'.length));

    if (method === 'PUT') {
      const payload = JSON.parse(init.body);
      const map = books.get(bookId) ?? new Map();
      for (const entry of payload.entries) {
        map.set(entry.pageKey, entry.pageResult);
      }
      books.set(bookId, map);
      return new Response(JSON.stringify({ ok: true, saved: payload.entries.length }), { status: 200 });
    }
    if (method === 'GET') {
      const pageKey = parsed.searchParams.get('pageKey');
      const map = books.get(bookId);
      if (pageKey !== null) {
        const result = map?.get(pageKey);
        if (!result) return new Response(JSON.stringify({ ok: false }), { status: 404 });
        return new Response(JSON.stringify({ bookId, pageKey, pageResult: result }), { status: 200 });
      }
      if (!map) return new Response(JSON.stringify({ ok: false }), { status: 404 });
      return new Response(JSON.stringify({ pages: Object.fromEntries(map) }), { status: 200 });
    }
    if (method === 'DELETE') {
      books.delete(bookId);
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    return new Response('method not allowed', { status: 405 });
  };

  const origWindow = globalThis.window;
  const origFetch = globalThis.fetch;
  globalThis.window = { pywebview: { api: {} }, location: { search: '' } };
  globalThis.fetch = fakeFetch;

  try {
    const pageResult = makePageResult('デスクトップOCR');
    await saveBookOcrPage('book:desk', 'epub:OEBPS/page01.xhtml#img-0', pageResult);
    await saveBookOcrPages('book:desk', [{ pageKey: 'pdf:page:2', pageResult: makePageResult('二頁目', 1) }]);

    assert.deepEqual(
      await loadBookOcrPage('book:desk', 'epub:OEBPS/page01.xhtml#img-0'),
      pageResult,
    );
    assert.equal(await loadBookOcrPage('book:desk', 'pdf:page:99'), null);

    const all = await loadBookOcrPages('book:desk');
    assert.deepEqual(Object.keys(all).sort(), ['epub:OEBPS/page01.xhtml#img-0', 'pdf:page:2']);
    assert.deepEqual(await loadBookOcrPages('book:none'), {});

    await deleteBookOcrCache('book:desk');
    assert.deepEqual(await loadBookOcrPages('book:desk'), {});
    assert.ok(calls.some(c => c.search.includes('pageKey=epub%3AOEBPS%2Fpage01.xhtml%23img-0') && c.cache === 'no-store'));
  } finally {
    if (origWindow === undefined) delete globalThis.window;
    else globalThis.window = origWindow;
    if (origFetch === undefined) delete globalThis.fetch;
    else globalThis.fetch = origFetch;
  }
});

test('OcrCacheStore treats unavailable indexedDB as a graceful no-op', async () => {
  const store = new OcrCacheStore({ indexedDB: () => undefined, desktop: false });
  await store.saveBookOcrPage('book:1', 'pdf:page:1', makePageResult('本文'));
  assert.equal(await store.loadBookOcrPage('book:1', 'pdf:page:1'), null);
  assert.deepEqual(await store.loadBookOcrPages('book:1'), {});
  await store.deleteBookOcrCache('book:1');
});
