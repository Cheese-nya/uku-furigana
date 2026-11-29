import assert from 'node:assert/strict';
import { test } from 'node:test';
import { IDBFactory } from 'fake-indexeddb';
import { loadTypescript } from './loadTypescript.mjs';

const {
  BookSourceStore,
  saveBookSource,
  loadBookSource,
  hasBookSource,
  deleteBookSource,
} = loadTypescript('../app/utils/bookSourceStore.ts');

test('BookSourceStore IndexedDB CRUD, binary fidelity, overwrite, isolation, and delete', async () => {
  const idb = new IDBFactory();
  const store = new BookSourceStore({ indexedDB: idb, desktop: false });

  assert.equal(await store.hasBookSource('book:missing'), false);
  assert.equal(await store.loadBookSource('book:missing'), null);
  await store.deleteBookSource('book:missing');

  const pdfBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0x00, 0xff]);
  const epubBytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x01, 0x02]);

  const savedPdf = await store.saveBookSource('book:1', {
    blob: new Blob([pdfBytes], { type: 'application/pdf' }),
    format: 'pdf',
    fileName: '吾輩は猫である.pdf',
  });
  assert.equal(savedPdf.bookId, 'book:1');
  assert.equal(savedPdf.format, 'pdf');
  assert.equal(savedPdf.fileName, '吾輩は猫である.pdf');
  assert.equal(savedPdf.mimeType, 'application/pdf');
  assert.equal(savedPdf.byteLength, pdfBytes.byteLength);
  assert.ok(savedPdf.updatedAt > 0);

  await store.saveBookSource('book:2', {
    blob: new Blob([epubBytes]),
    format: 'epub',
  });

  assert.equal(await store.hasBookSource('book:1'), true);
  assert.equal(await store.hasBookSource('book:2'), true);

  const loadedPdf = await store.loadBookSource('book:1');
  assert.ok(loadedPdf);
  assert.equal(loadedPdf.meta.fileName, '吾輩は猫である.pdf');
  assert.equal(loadedPdf.meta.format, 'pdf');
  assert.equal(loadedPdf.meta.mimeType, 'application/pdf');
  assert.deepEqual(new Uint8Array(await loadedPdf.blob.arrayBuffer()), pdfBytes);

  const loadedEpub = await store.loadBookSource('book:2');
  assert.ok(loadedEpub);
  assert.equal(loadedEpub.meta.format, 'epub');
  assert.equal(loadedEpub.meta.fileName, 'book:2.epub');
  assert.equal(loadedEpub.meta.mimeType, 'application/epub+zip');
  assert.deepEqual(new Uint8Array(await loadedEpub.blob.arrayBuffer()), epubBytes);

  // Overwrite book:1 cleanly without affecting book:2
  const updatedBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x32]);
  await store.saveBookSource('book:1', {
    blob: new Blob([updatedBytes], { type: 'application/pdf' }),
    format: 'pdf',
    fileName: 'updated.pdf',
  });
  const reloadedPdf = await store.loadBookSource('book:1');
  assert.equal(reloadedPdf?.meta.fileName, 'updated.pdf');
  assert.deepEqual(new Uint8Array(await reloadedPdf.blob.arrayBuffer()), updatedBytes);

  await store.deleteBookSource('book:1');
  assert.equal(await store.hasBookSource('book:1'), false);
  assert.equal(await store.loadBookSource('book:1'), null);
  assert.equal(await store.hasBookSource('book:2'), true);
});

test('BookSourceStore routes Desktop HTTP endpoints with URI-encoded Unicode filenames and raw binary bodies', async () => {
  const idb = new IDBFactory();
  const requests = [];
  const remoteStore = new Map();

  const fakeFetch = async (url, init = {}) => {
    const method = (init.method || 'GET').toUpperCase();
    requests.push({ url: String(url), method, headers: init.headers || {}, cache: init.cache });

    if (String(url) === '/api/book-source/book%3Afail' && method === 'GET') {
      return new Response('server error', { status: 500 });
    }
    if (String(url).endsWith('/meta') && method === 'GET') {
      const bookId = decodeURIComponent(String(url).slice('/api/book-source/'.length, -'/meta'.length));
      const entry = remoteStore.get(bookId);
      if (!entry) return new Response(JSON.stringify({ ok: false }), { status: 404 });
      return new Response(JSON.stringify(entry.meta), {
        status: 200,
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
      });
    }

    const bookId = decodeURIComponent(String(url).slice('/api/book-source/'.length));
    if (method === 'PUT') {
      assert.ok(init.body instanceof Blob, 'Desktop PUT must stream raw Blob without JSON/base64');
      const bytes = new Uint8Array(await init.body.arrayBuffer());
      const format = init.headers['X-Book-Format'];
      const fileName = decodeURIComponent(init.headers['X-File-Name']);
      const mimeType = init.headers['Content-Type'];
      const meta = {
        bookId,
        format,
        fileName,
        mimeType,
        byteLength: bytes.byteLength,
        updatedAt: 1700000000000,
      };
      remoteStore.set(bookId, { meta, bytes });
      return new Response(JSON.stringify(meta), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (method === 'GET') {
      const entry = remoteStore.get(bookId);
      if (!entry) return new Response(JSON.stringify({ ok: false }), { status: 404 });
      return new Response(entry.bytes, {
        status: 200,
        headers: {
          'Content-Type': entry.meta.mimeType,
          'X-Book-Format': entry.meta.format,
          'X-File-Name': encodeURIComponent(entry.meta.fileName),
          'X-Book-Byte-Length': String(entry.meta.byteLength),
          'X-Book-Updated-At': String(entry.meta.updatedAt),
          'Cache-Control': 'no-store',
        },
      });
    }
    if (method === 'DELETE') {
      remoteStore.delete(bookId);
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    return new Response('method not allowed', { status: 405 });
  };

  const origWindow = globalThis.window;
  const origFetch = globalThis.fetch;
  const origIdb = globalThis.indexedDB;
  globalThis.window = { location: { search: '?desktop=1' } };
  globalThis.fetch = fakeFetch;
  globalThis.indexedDB = idb;

  try {
    const payload = new Uint8Array([10, 20, 30, 40]);
    const saved = await saveBookSource('book:desk-1', {
      blob: new Blob([payload], { type: 'application/pdf' }),
      format: 'pdf',
      fileName: '銀河鉄道の夜.pdf',
    });
    assert.equal(saved.fileName, '銀河鉄道の夜.pdf');
    assert.equal(await hasBookSource('book:desk-1'), true);
    assert.equal(await hasBookSource('book:missing'), false);

    const loaded = await loadBookSource('book:desk-1');
    assert.ok(loaded);
    assert.equal(loaded.meta.fileName, '銀河鉄道の夜.pdf');
    assert.equal(loaded.meta.byteLength, 4);
    assert.deepEqual(new Uint8Array(await loaded.blob.arrayBuffer()), payload);

    assert.equal(await loadBookSource('book:missing'), null);
    await assert.rejects(() => loadBookSource('book:fail'), /HTTP 500/);

    await deleteBookSource('book:desk-1');
    assert.equal(await hasBookSource('book:desk-1'), false);
    await deleteBookSource('book:desk-1');

    // Ensure IndexedDB was bypassed in Desktop mode
    const webStore = new BookSourceStore({ indexedDB: idb, desktop: false });
    assert.equal(await webStore.hasBookSource('book:desk-1'), false);
    assert.ok(requests.some(r => r.method === 'PUT' && r.url === '/api/book-source/book%3Adesk-1'));
    assert.ok(requests.some(r => r.method === 'GET' && r.url === '/api/book-source/book%3Adesk-1/meta' && r.cache === 'no-store'));
  } finally {
    if (origWindow === undefined) delete globalThis.window;
    else globalThis.window = origWindow;
    if (origFetch === undefined) delete globalThis.fetch;
    else globalThis.fetch = origFetch;
    if (origIdb === undefined) delete globalThis.indexedDB;
    else globalThis.indexedDB = origIdb;
  }
});

test('BookSourceStore handles missing indexedDB gracefully on reads/deletes and rejects on save', async () => {
  const store = new BookSourceStore({ indexedDB: () => undefined, desktop: false });
  assert.equal(await store.hasBookSource('book:1'), false);
  assert.equal(await store.loadBookSource('book:1'), null);
  await store.deleteBookSource('book:1');
  await assert.rejects(
    () => store.saveBookSource('book:1', { blob: new Blob([new Uint8Array([1])]), format: 'pdf' }),
    /IndexedDB/,
  );
});
