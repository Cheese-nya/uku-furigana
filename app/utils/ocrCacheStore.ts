import { getPlatform } from './appInfo';
import type { OcrPageResult } from './ocrTypes';

export interface CachedBookOcrPage {
  bookId: string;
  pageKey: string;
  pageResult: OcrPageResult;
  updatedAt: number;
}

export interface BookOcrPageEntry {
  pageKey: string;
  pageResult: OcrPageResult;
}

interface IndexedDbFactory {
  open(name: string, version?: number): IDBOpenDBRequest;
}

type IndexedDbSource = IndexedDbFactory | (() => IndexedDbFactory | undefined);
type DesktopSource = boolean | (() => boolean);

export interface OcrCacheStoreOptions {
  indexedDB?: IndexedDbSource;
  fetch?: typeof fetch;
  desktop?: DesktopSource;
}

const DB_NAME = 'uku-ocr-cache';
const DB_VERSION = 1;
const STORE_NAME = 'pages';
const BOOK_INDEX = 'book';
const IDB_CHUNK_SIZE = 100;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isSafePageKey(pageKey: unknown): pageKey is string {
  return typeof pageKey === 'string' && pageKey.length > 0 && !FORBIDDEN_KEYS.has(pageKey);
}

function isOcrRect(box: { x: number; y: number; width: number; height: number }): boolean {
  return Boolean(box) && Number.isFinite(box.x) && Number.isFinite(box.y) &&
    Number.isFinite(box.width) && box.width > 0 && Number.isFinite(box.height) && box.height > 0;
}

export function isValidOcrPageResult(value: unknown): value is OcrPageResult {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<OcrPageResult>;
  return (
    typeof candidate.pageWidth === 'number' &&
    Number.isFinite(candidate.pageWidth) && candidate.pageWidth > 0 &&
    typeof candidate.pageHeight === 'number' &&
    Number.isFinite(candidate.pageHeight) && candidate.pageHeight > 0 &&
    Array.isArray(candidate.boxes) && candidate.boxes.every(box => isOcrRect(box) && typeof box.text === 'string') &&
    (candidate.printedRubies === undefined || (Array.isArray(candidate.printedRubies) && candidate.printedRubies.every(isOcrRect))) &&
    (candidate.figures === undefined || (Array.isArray(candidate.figures) && candidate.figures.every(isOcrRect)))
  );
}

function resolveIndexedDb(source?: IndexedDbSource): IndexedDbFactory | undefined {
  const factory = typeof source === 'function'
    ? source()
    : source ?? (globalThis as { indexedDB?: IndexedDbFactory }).indexedDB;
  return factory && typeof factory.open === 'function' ? factory : undefined;
}

function resolveFetch(source?: typeof fetch): typeof fetch {
  const fn = source ?? (globalThis as { fetch?: typeof fetch }).fetch;
  if (typeof fn !== 'function') {
    throw new Error('fetch 不可用');
  }
  return fn;
}

function resolveDesktop(source?: DesktopSource): boolean {
  if (typeof source === 'function') return Boolean(source());
  if (typeof source === 'boolean') return source;
  return getPlatform() === 'desktop';
}

function openDb(factory: IndexedDbFactory): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = factory.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        const store = db.createObjectStore(STORE_NAME, { keyPath: ['bookId', 'pageKey'] });
        store.createIndex(BOOK_INDEX, 'bookId', { unique: false });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('OCR 缓存数据库打开失败'));
  });
}

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('OCR 缓存读取失败'));
  });
}

function transactionDone(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error || new Error('OCR 缓存写入失败'));
    transaction.onabort = () => reject(transaction.error || new Error('OCR 缓存写入失败'));
  });
}

function cacheUrl(bookId: string): string {
  return `/api/ocr-cache/${encodeURIComponent(bookId)}`;
}

function setSafeRecordField(target: Record<string, OcrPageResult>, pageKey: string, pageResult: OcrPageResult): void {
  Object.defineProperty(target, pageKey, {
    value: pageResult,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

export class OcrCacheStore {
  private readonly options: OcrCacheStoreOptions;

  constructor(options: OcrCacheStoreOptions = {}) {
    this.options = options;
  }

  private isDesktop(): boolean {
    return resolveDesktop(this.options.desktop);
  }

  private async openIdb(): Promise<IDBDatabase | undefined> {
    const factory = resolveIndexedDb(this.options.indexedDB);
    if (!factory) return undefined;
    try {
      const db = await openDb(factory);
      db.onversionchange = () => db.close();
      return db;
    } catch {
      return undefined;
    }
  }

  async saveBookOcrPage(bookId: string, pageKey: string, pageResult: OcrPageResult): Promise<void> {
    await this.saveBookOcrPages(bookId, [{ pageKey, pageResult }]);
  }

  async saveBookOcrPages(bookId: string, entries: BookOcrPageEntry[]): Promise<void> {
    if (!bookId || !bookId.trim() || !entries.length) return;
    const validEntries = entries.filter(
      entry => entry && isSafePageKey(entry.pageKey) && isValidOcrPageResult(entry.pageResult),
    );
    if (!validEntries.length) return;

    if (this.isDesktop()) {
      const fetchFn = resolveFetch(this.options.fetch);
      // The desktop server caps each request at 32 MiB. Dense books can exceed this in aggregate.
      let batch: string[] = [];
      let bytes = 0;
      const flush = async () => {
        const response = await fetchFn(cacheUrl(bookId), {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: '{"entries":[' + batch.join(',') + ']}',
        });
        if (!response.ok) {
          throw new Error(`Failed to save OCR cache: HTTP ${response.status}`);
        }
        batch = [];
        bytes = 0;
      };
      for (const entry of validEntries) {
        const json = JSON.stringify(entry);
        const size = new Blob([json]).size + 1;
        if (batch.length && bytes + size > 16 * 1024 * 1024) {
          await flush();
        }
        batch.push(json);
        bytes += size;
      }
      await flush();
      return;
    }

    const db = await this.openIdb();
    if (!db) return;
    try {
      for (let start = 0; start < validEntries.length; start += IDB_CHUNK_SIZE) {
        const chunk = validEntries.slice(start, start + IDB_CHUNK_SIZE);
        const transaction = db.transaction(STORE_NAME, 'readwrite');
        const store = transaction.objectStore(STORE_NAME);
        const updatedAt = Date.now();
        for (const entry of chunk) {
          const record: CachedBookOcrPage = {
            bookId,
            pageKey: entry.pageKey,
            pageResult: entry.pageResult,
            updatedAt,
          };
          store.put(record);
        }
        await transactionDone(transaction);
      }
    } finally {
      db.close();
    }
  }

  async loadBookOcrPage(bookId: string, pageKey: string): Promise<OcrPageResult | null> {
    if (!bookId || !bookId.trim() || !isSafePageKey(pageKey)) return null;

    if (this.isDesktop()) {
      const fetchFn = resolveFetch(this.options.fetch);
      const response = await fetchFn(`${cacheUrl(bookId)}?pageKey=${encodeURIComponent(pageKey)}`, {
        cache: 'no-store',
      });
      if (response.status === 404) return null;
      if (!response.ok) {
        throw new Error(`Failed to load OCR cache page: HTTP ${response.status}`);
      }
      const payload = await response.json() as { pageResult?: unknown };
      return isValidOcrPageResult(payload?.pageResult) ? payload.pageResult : null;
    }

    const db = await this.openIdb();
    if (!db) return null;
    try {
      const store = db.transaction(STORE_NAME, 'readonly').objectStore(STORE_NAME);
      const record = await requestResult(
        store.get([bookId, pageKey]) as IDBRequest<CachedBookOcrPage | undefined>,
      );
      return record && isValidOcrPageResult(record.pageResult) ? record.pageResult : null;
    } finally {
      db.close();
    }
  }

  async loadBookOcrPages(bookId: string): Promise<Record<string, OcrPageResult>> {
    const pages: Record<string, OcrPageResult> = {};
    if (!bookId || !bookId.trim()) return pages;

    if (this.isDesktop()) {
      const fetchFn = resolveFetch(this.options.fetch);
      const response = await fetchFn(cacheUrl(bookId), { cache: 'no-store' });
      if (response.status === 404) return pages;
      if (!response.ok) {
        throw new Error(`Failed to load OCR cache pages: HTTP ${response.status}`);
      }
      const payload = await response.json() as { pages?: Record<string, unknown> };
      const rawPages = payload?.pages;
      if (!rawPages || typeof rawPages !== 'object') return pages;
      for (const [pageKey, pageResult] of Object.entries(rawPages)) {
        if (isSafePageKey(pageKey) && isValidOcrPageResult(pageResult)) {
          setSafeRecordField(pages, pageKey, pageResult);
        }
      }
      return pages;
    }

    const db = await this.openIdb();
    if (!db) return pages;
    try {
      const index = db.transaction(STORE_NAME, 'readonly').objectStore(STORE_NAME).index(BOOK_INDEX);
      const range = typeof IDBKeyRange !== 'undefined' ? IDBKeyRange.only(bookId) : (bookId as unknown as IDBKeyRange);
      let records: CachedBookOcrPage[] = [];
      if (typeof index.getAll === 'function') {
        records = await requestResult(index.getAll(range) as IDBRequest<CachedBookOcrPage[]>);
      } else {
        records = await new Promise<CachedBookOcrPage[]>((resolve, reject) => {
          const collected: CachedBookOcrPage[] = [];
          const request = index.openCursor(range);
          request.onsuccess = () => {
            const cursor = request.result;
            if (!cursor) {
              resolve(collected);
              return;
            }
            collected.push(cursor.value as CachedBookOcrPage);
            cursor.continue();
          };
          request.onerror = () => reject(request.error || new Error('OCR 缓存游标读取失败'));
        });
      }
      for (const record of records) {
        if (record && isSafePageKey(record.pageKey) && isValidOcrPageResult(record.pageResult)) {
          setSafeRecordField(pages, record.pageKey, record.pageResult);
        }
      }
      return pages;
    } finally {
      db.close();
    }
  }

  async deleteBookOcrCache(bookId: string): Promise<void> {
    if (!bookId || !bookId.trim()) return;

    if (this.isDesktop()) {
      const fetchFn = resolveFetch(this.options.fetch);
      const response = await fetchFn(cacheUrl(bookId), { method: 'DELETE' });
      if (response.status === 404 || response.ok) return;
      throw new Error(`Failed to delete OCR cache: HTTP ${response.status}`);
    }

    const db = await this.openIdb();
    if (!db) return;
    try {
      const transaction = db.transaction(STORE_NAME, 'readwrite');
      const store = transaction.objectStore(STORE_NAME);
      const range = typeof IDBKeyRange !== 'undefined' ? IDBKeyRange.only(bookId) : (bookId as unknown as IDBKeyRange);
      const request = store.index(BOOK_INDEX).openKeyCursor(range);
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) return;
        store.delete(cursor.primaryKey);
        cursor.continue();
      };
      await transactionDone(transaction);
    } finally {
      db.close();
    }
  }
}

const defaultStore = new OcrCacheStore();

export function saveBookOcrPage(bookId: string, pageKey: string, pageResult: OcrPageResult): Promise<void> {
  return defaultStore.saveBookOcrPage(bookId, pageKey, pageResult);
}

export function saveBookOcrPages(bookId: string, entries: BookOcrPageEntry[]): Promise<void> {
  return defaultStore.saveBookOcrPages(bookId, entries);
}

export function loadBookOcrPage(bookId: string, pageKey: string): Promise<OcrPageResult | null> {
  return defaultStore.loadBookOcrPage(bookId, pageKey);
}

export function loadBookOcrPages(bookId: string): Promise<Record<string, OcrPageResult>> {
  return defaultStore.loadBookOcrPages(bookId);
}

export function deleteBookOcrCache(bookId: string): Promise<void> {
  return defaultStore.deleteBookOcrCache(bookId);
}
