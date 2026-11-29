import { getPlatform } from './appInfo';

export interface BookSourceMeta {
  bookId: string;
  format: 'pdf' | 'epub';
  fileName: string;
  mimeType: string;
  byteLength: number;
  updatedAt: number;
}

export interface StoredBookSource {
  meta: BookSourceMeta;
  blob: Blob;
}

export interface SaveBookSourceInput {
  blob: Blob;
  format: 'pdf' | 'epub';
  fileName?: string;
  mimeType?: string;
}

interface IndexedDbFactory {
  open(name: string, version?: number): IDBOpenDBRequest;
}

type IndexedDbSource = IndexedDbFactory | (() => IndexedDbFactory | undefined);
type DesktopSource = boolean | (() => boolean);

export interface BookSourceStoreOptions {
  indexedDB?: IndexedDbSource;
  fetch?: typeof fetch;
  desktop?: DesktopSource;
}

interface BookSourceRecord extends BookSourceMeta {
  blob: Blob | Uint8Array | ArrayBuffer;
}

const DB_NAME = 'uku-book-sources';
const DB_VERSION = 1;
const STORE_NAME = 'sources';

function defaultMimeType(format: 'pdf' | 'epub'): string {
  return format === 'epub' ? 'application/epub+zip' : 'application/pdf';
}

function isValidFormat(value: unknown): value is 'pdf' | 'epub' {
  return value === 'pdf' || value === 'epub';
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

function safeDecodeURIComponent(raw: string | null): string {
  if (!raw) return '';
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function openDb(factory: IndexedDbFactory): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = factory.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: 'bookId' });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('书籍源文件数据库打开失败'));
  });
}

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('书籍源文件读取失败'));
  });
}

function transactionDone(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error || new Error('书籍源文件写入失败'));
    transaction.onabort = () => reject(transaction.error || new Error('书籍源文件写入失败'));
  });
}

function toBlob(raw: unknown, mimeType: string): Blob | null {
  if (typeof Blob !== 'undefined' && raw instanceof Blob) {
    if (!raw.type && mimeType) return new Blob([raw], { type: mimeType });
    return raw;
  }
  if (raw instanceof Uint8Array) {
    return new Blob([raw as BlobPart], { type: mimeType });
  }
  if (raw instanceof ArrayBuffer) {
    return new Blob([raw], { type: mimeType });
  }
  return null;
}

function sourceUrl(bookId: string): string {
  return `/api/book-source/${encodeURIComponent(bookId)}`;
}

export class BookSourceStore {
  private readonly options: BookSourceStoreOptions;

  constructor(options: BookSourceStoreOptions = {}) {
    this.options = options;
  }

  private isDesktop(): boolean {
    return resolveDesktop(this.options.desktop);
  }

  private async openIdb(): Promise<IDBDatabase | undefined> {
    const factory = resolveIndexedDb(this.options.indexedDB);
    if (!factory) return undefined;
    const db = await openDb(factory);
    db.onversionchange = () => db.close();
    return db;
  }

  async saveBookSource(bookId: string, source: SaveBookSourceInput): Promise<BookSourceMeta> {
    if (!bookId || !bookId.trim()) {
      throw new Error('bookId 不能为空');
    }
    if (!isValidFormat(source.format)) {
      throw new Error(`Unsupported book source format: ${String(source.format)}`);
    }
    if (!source.blob) {
      throw new Error('Book source blob is required');
    }

    const mimeType = source.mimeType?.trim() || source.blob.type || defaultMimeType(source.format);
    const fileName = source.fileName?.trim() || `${bookId}.${source.format}`;
    const meta: BookSourceMeta = {
      bookId,
      format: source.format,
      fileName,
      mimeType,
      byteLength: source.blob.size,
      updatedAt: Date.now(),
    };

    if (this.isDesktop()) {
      const fetchFn = resolveFetch(this.options.fetch);
      const response = await fetchFn(sourceUrl(bookId), {
        method: 'PUT',
        headers: {
          'Content-Type': mimeType,
          'X-Book-Format': source.format,
          'X-File-Name': encodeURIComponent(fileName),
        },
        body: source.blob,
      });
      if (!response.ok) {
        throw new Error(`Failed to save book source: HTTP ${response.status}`);
      }
      try {
        const parsed = await response.json() as Partial<BookSourceMeta>;
        return {
          bookId: typeof parsed.bookId === 'string' && parsed.bookId ? parsed.bookId : meta.bookId,
          format: isValidFormat(parsed.format) ? parsed.format : meta.format,
          fileName: typeof parsed.fileName === 'string' && parsed.fileName ? parsed.fileName : meta.fileName,
          mimeType: typeof parsed.mimeType === 'string' && parsed.mimeType ? parsed.mimeType : meta.mimeType,
          byteLength: typeof parsed.byteLength === 'number' && Number.isFinite(parsed.byteLength) ? parsed.byteLength : meta.byteLength,
          updatedAt: typeof parsed.updatedAt === 'number' && Number.isFinite(parsed.updatedAt) ? parsed.updatedAt : meta.updatedAt,
        };
      } catch {
        return meta;
      }
    }

    const db = await this.openIdb();
    if (!db) {
      throw new Error('IndexedDB 不可用');
    }
    try {
      const transaction = db.transaction(STORE_NAME, 'readwrite');
      const store = transaction.objectStore(STORE_NAME);
      const record: BookSourceRecord = { ...meta, blob: source.blob };
      store.put(record);
      await transactionDone(transaction);
      return meta;
    } finally {
      db.close();
    }
  }

  async loadBookSource(bookId: string): Promise<StoredBookSource | null> {
    if (!bookId || !bookId.trim()) return null;

    if (this.isDesktop()) {
      const fetchFn = resolveFetch(this.options.fetch);
      const response = await fetchFn(sourceUrl(bookId), { cache: 'no-store' });
      if (response.status === 404) return null;
      if (!response.ok) {
        throw new Error(`Failed to load book source: HTTP ${response.status}`);
      }
      const headerFormat = response.headers.get('X-Book-Format');
      const headerMime = response.headers.get('Content-Type') || '';
      const format: 'pdf' | 'epub' = isValidFormat(headerFormat)
        ? headerFormat
        : headerMime.toLowerCase().includes('epub')
          ? 'epub'
          : 'pdf';
      const mimeType = headerMime.split(';')[0].trim() || defaultMimeType(format);
      const fileName = safeDecodeURIComponent(response.headers.get('X-File-Name')).trim() || `${bookId}.${format}`;
      const rawBlob = await response.blob();
      const blob = toBlob(rawBlob, mimeType);
      if (!blob) return null;
      const rawByteLength = Number(response.headers.get('X-Book-Byte-Length'));
      const rawUpdatedAt = Number(response.headers.get('X-Book-Updated-At'));
      return {
        meta: {
          bookId,
          format,
          fileName,
          mimeType,
          byteLength: Number.isFinite(rawByteLength) && rawByteLength >= 0 ? rawByteLength : blob.size,
          updatedAt: Number.isFinite(rawUpdatedAt) && rawUpdatedAt > 0 ? rawUpdatedAt : Date.now(),
        },
        blob,
      };
    }

    const db = await this.openIdb();
    if (!db) return null;
    try {
      const store = db.transaction(STORE_NAME, 'readonly').objectStore(STORE_NAME);
      const record = await requestResult(store.get(bookId) as IDBRequest<BookSourceRecord | undefined>);
      if (!record || !isValidFormat(record.format)) return null;
      const mimeType = typeof record.mimeType === 'string' && record.mimeType ? record.mimeType : defaultMimeType(record.format);
      const blob = toBlob(record.blob, mimeType);
      if (!blob) return null;
      return {
        meta: {
          bookId: typeof record.bookId === 'string' ? record.bookId : bookId,
          format: record.format,
          fileName: typeof record.fileName === 'string' && record.fileName ? record.fileName : `${bookId}.${record.format}`,
          mimeType,
          byteLength: typeof record.byteLength === 'number' && Number.isFinite(record.byteLength) ? record.byteLength : blob.size,
          updatedAt: typeof record.updatedAt === 'number' && Number.isFinite(record.updatedAt) ? record.updatedAt : Date.now(),
        },
        blob,
      };
    } finally {
      db.close();
    }
  }

  async hasBookSource(bookId: string): Promise<boolean> {
    if (!bookId || !bookId.trim()) return false;

    if (this.isDesktop()) {
      const fetchFn = resolveFetch(this.options.fetch);
      const response = await fetchFn(`${sourceUrl(bookId)}/meta`, { cache: 'no-store' });
      if (response.status === 404) return false;
      if (response.ok) return true;
      throw new Error(`Failed to check book source: HTTP ${response.status}`);
    }

    const db = await this.openIdb();
    if (!db) return false;
    try {
      const store = db.transaction(STORE_NAME, 'readonly').objectStore(STORE_NAME);
      const keyOrRecord = typeof store.getKey === 'function'
        ? await requestResult(store.getKey(bookId))
        : await requestResult(store.get(bookId));
      return keyOrRecord !== undefined;
    } finally {
      db.close();
    }
  }

  async deleteBookSource(bookId: string): Promise<void> {
    if (!bookId || !bookId.trim()) return;

    if (this.isDesktop()) {
      const fetchFn = resolveFetch(this.options.fetch);
      const response = await fetchFn(sourceUrl(bookId), { method: 'DELETE' });
      if (response.status === 404 || response.ok) return;
      throw new Error(`Failed to delete book source: HTTP ${response.status}`);
    }

    const db = await this.openIdb();
    if (!db) return;
    try {
      const transaction = db.transaction(STORE_NAME, 'readwrite');
      transaction.objectStore(STORE_NAME).delete(bookId);
      await transactionDone(transaction);
    } finally {
      db.close();
    }
  }
}

const defaultStore = new BookSourceStore();

export function saveBookSource(bookId: string, source: SaveBookSourceInput): Promise<BookSourceMeta> {
  return defaultStore.saveBookSource(bookId, source);
}

export function loadBookSource(bookId: string): Promise<StoredBookSource | null> {
  return defaultStore.loadBookSource(bookId);
}

export function hasBookSource(bookId: string): Promise<boolean> {
  return defaultStore.hasBookSource(bookId);
}

export function deleteBookSource(bookId: string): Promise<void> {
  return defaultStore.deleteBookSource(bookId);
}
