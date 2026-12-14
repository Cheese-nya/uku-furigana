import JSZip from 'jszip';
import type { DomParserLike } from './epubImporter';
import { ImportError } from './importErrors';
import { sanitizeText } from './textSanitize';

export interface EpubManifestItem {
  id: string;
  href: string;
  zipPath: string;
  mediaType: string;
  properties: string[];
}

export interface EpubSpineItem {
  index: number;
  idref: string;
  zipPath: string;
  mediaType: string;
  linear: boolean;
  properties: string[];
  layout: 'pre-paginated' | 'reflowable';
}

export interface EpubTocTarget {
  title: string;
  zipPath: string;
  fragment: string;
  level: number;
  spineIndex: number;
}

export interface EpubPackageMetadata {
  title: string;
  author: string;
  language: string;
  identifier: string;
  layout: 'pre-paginated' | 'reflowable';
  pageProgressionDirection: 'rtl' | 'ltr' | 'default';
}

export interface EpubRenderStyleOptions {
  readerTheme?: 'system' | 'paper' | 'sepia' | 'night';
  showRuby?: boolean;
}

export interface EpubRenderedImage {
  imageKey: string;
  zipPath: string;
  blobUrl: string;
  mimeType: string;
}

export interface RenderedSpineDocument {
  spineIndex: number;
  zipPath: string;
  layout: 'pre-paginated' | 'reflowable';
  html: string;
  plainTextLength: number;
  isImageOnly: boolean;
  images: EpubRenderedImage[];
  viewportWidth?: number;
  viewportHeight?: number;
}

export interface BlobUrlAdapter {
  createObjectURL(blob: Blob): string;
  revokeObjectURL(url: string): void;
}

export interface OpenEpubPackageOptions {
  parser?: DomParserLike;
  urlAdapter?: BlobUrlAdapter;
}

export interface EpubPackage {
  metadata: EpubPackageMetadata;
  manifest: EpubManifestItem[];
  spine: EpubSpineItem[];
  toc: EpubTocTarget[];
  renderSpineItem(spineIndex: number, styleOptions?: EpubRenderStyleOptions): Promise<RenderedSpineDocument>;
  findSpineIndexByPath(zipPath: string): number;
  /** Revoke rendered documents' URLs while leaving the ZIP open for the next spine. */
  releaseRenderedAssets(): void;
  dispose(): void;
}

const FONT_OBFUSCATION_ALGORITHMS = new Set([
  'http://www.idpf.org/2008/embedding',
  'http://ns.adobe.com/pdf/enc#RC',
]);

const INLINE_IMAGE_HINT_RE = /gaiji|emoji|glyph|\binline\b/i;

const DANGEROUS_ELEMENTS = new Set([
  'script',
  'noscript',
  'iframe',
  'frame',
  'frameset',
  'object',
  'embed',
  'applet',
  'base',
]);

const HTML_VOID_ELEMENTS = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
]);

const URI_ATTRIBUTES = new Set([
  'href',
  'src',
  'xlink:href',
  'poster',
  'data',
  'action',
  'formaction',
]);

const NAMED_ENTITIES: Record<string, string> = {
  nbsp: '\u00A0',
  ensp: '\u2002',
  emsp: '\u2003',
  thinsp: '\u2009',
  hellip: '\u2026',
  mdash: '\u2014',
  ndash: '\u2013',
  lsquo: '\u2018',
  rsquo: '\u2019',
  ldquo: '\u201C',
  rdquo: '\u201D',
};

function localTag(el: Element): string {
  const raw = el.localName || el.tagName || '';
  const colon = raw.indexOf(':');
  return (colon >= 0 ? raw.slice(colon + 1) : raw).toLowerCase();
}

function safeDecodeURI(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function dirname(filePath: string): string {
  const idx = filePath.lastIndexOf('/');
  return idx >= 0 ? filePath.slice(0, idx) : '';
}

function normalizeZipPath(rawPath: string): string {
  const parts = rawPath.split('/');
  const stack: string[] = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') {
      stack.pop();
    } else {
      stack.push(part);
    }
  }
  return stack.join('/');
}

function resolveHref(baseDir: string, href: string): { path: string; fragment: string } {
  const hashIdx = href.indexOf('#');
  const rawPart = hashIdx >= 0 ? href.slice(0, hashIdx) : href;
  const queryIdx = rawPart.indexOf('?');
  const pathPart = queryIdx >= 0 ? rawPart.slice(0, queryIdx) : rawPart;
  const fragment = hashIdx >= 0 ? safeDecodeURI(href.slice(hashIdx + 1)) : '';
  const decoded = safeDecodeURI(pathPart.trim());
  if (!decoded) {
    return { path: normalizeZipPath(baseDir), fragment };
  }
  const combined = decoded.startsWith('/')
    ? decoded.slice(1)
    : baseDir
      ? `${baseDir}/${decoded}`
      : decoded;
  return { path: normalizeZipPath(combined), fragment };
}

function replaceHtmlEntities(source: string): string {
  return source.replace(
    /&(nbsp|ensp|emsp|thinsp|hellip|mdash|ndash|lsquo|rsquo|ldquo|rdquo);/g,
    (full, name: string) => NAMED_ENTITIES[name] ?? full,
  );
}

function tryParseDoc(parser: DomParserLike, source: string, mimeType: string): Document | null {
  try {
    const doc = parser.parseFromString(source, mimeType);
    if (!doc || !doc.documentElement) return null;
    if (doc.getElementsByTagName('parsererror').length > 0) return null;
    if (localTag(doc.documentElement) === 'parsererror') return null;
    return doc;
  } catch {
    return null;
  }
}

function parseXml(source: string, parser: DomParserLike): Document | null {
  return (
    tryParseDoc(parser, source, 'application/xml') ||
    tryParseDoc(parser, replaceHtmlEntities(source), 'application/xml') ||
    tryParseDoc(parser, replaceHtmlEntities(source), 'text/html')
  );
}

function parseXhtml(source: string, parser: DomParserLike): Document {
  let doc = tryParseDoc(parser, source, 'application/xhtml+xml');
  if (doc) return doc;
  const replaced = replaceHtmlEntities(source);
  doc = tryParseDoc(parser, replaced, 'application/xhtml+xml');
  if (doc) return doc;
  return parser.parseFromString(replaced, 'text/html');
}

function findElements(root: Document | Element, name: string): Element[] {
  const target = name.toLowerCase();
  const all = Array.from(root.getElementsByTagName('*'));
  return all.filter(el => localTag(el) === target);
}

function directChildren(el: Element, name: string): Element[] {
  const target = name.toLowerCase();
  return Array.from(el.childNodes).filter(
    (node): node is Element => node.nodeType === 1 && localTag(node as Element) === target,
  );
}

async function readZipText(file: JSZip.JSZipObject): Promise<string> {
  const source = await file.async('string');
  return sanitizeText(source.charCodeAt(0) === 0xfeff ? source.slice(1) : source);
}

function mimeFromExtension(path: string): string {
  const ext = path.split('.').pop()?.toLowerCase() || '';
  switch (ext) {
    case 'css':
      return 'text/css';
    case 'woff2':
      return 'font/woff2';
    case 'woff':
      return 'font/woff';
    case 'ttf':
      return 'font/ttf';
    case 'otf':
      return 'font/otf';
    case 'eot':
      return 'application/vnd.ms-fontobject';
    case 'png':
      return 'image/png';
    case 'gif':
      return 'image/gif';
    case 'webp':
      return 'image/webp';
    case 'svg':
      return 'image/svg+xml';
    case 'avif':
      return 'image/avif';
    case 'bmp':
      return 'image/bmp';
    case 'mp3':
      return 'audio/mpeg';
    case 'm4a':
      return 'audio/mp4';
    case 'ogg':
      return 'audio/ogg';
    case 'mp4':
      return 'video/mp4';
    case 'webm':
      return 'video/webm';
    case 'xhtml':
    case 'html':
    case 'htm':
      return 'application/xhtml+xml';
    default:
      return 'application/octet-stream';
  }
}

function isTinySize(el: Element): boolean {
  const small = (raw: string | null) => {
    const m = /^\s*([\d.]+)\s*(px|em|rem|ex|%)?\s*$/i.exec(raw || '');
    if (!m) return false;
    const n = Number(m[1]);
    const unit = (m[2] || 'px').toLowerCase();
    if (unit === '%') return false;
    return unit === 'px' ? n <= 64 : n <= 3;
  };
  const style = el.getAttribute('style') || '';
  const styled = /(?:^|;)\s*(?:width|height)\s*:\s*([^;]+)/gi;
  let m: RegExpExecArray | null;
  while ((m = styled.exec(style))) if (small(m[1])) return true;
  return small(el.getAttribute('width')) || small(el.getAttribute('height'));
}

function isInlineImage(el: Element, src: string): boolean {
  if (INLINE_IMAGE_HINT_RE.test(`${el.getAttribute('class') || ''} ${src}`)) return true;
  return isTinySize(el);
}

/** Pure-JS synchronous SHA-1 (RFC 3174) returning a 20-byte Uint8Array. */
export function sha1Bytes(input: Uint8Array): Uint8Array {
  const msgLen = input.length;
  const bitLen = msgLen * 8;
  const paddedLen = Math.ceil((msgLen + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(input, 0);
  padded[msgLen] = 0x80;

  const view = new DataView(padded.buffer);
  const hiBits = Math.floor(bitLen / 0x100000000);
  const loBits = bitLen >>> 0;
  view.setUint32(paddedLen - 8, hiBits, false);
  view.setUint32(paddedLen - 4, loBits, false);

  let h0 = 0x67452301;
  let h1 = 0xefcdab89;
  let h2 = 0x98badcfe;
  let h3 = 0x10325476;
  let h4 = 0xc3d2e1f0;

  const w = new Int32Array(80);
  const rotl = (n: number, bits: number) => ((n << bits) | (n >>> (32 - bits))) | 0;

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getInt32(offset + i * 4, false);
    }
    for (let i = 16; i < 80; i += 1) {
      w[i] = rotl(w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16], 1);
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;

    for (let i = 0; i < 80; i += 1) {
      let f = 0;
      let k = 0;
      if (i < 20) {
        f = (b & c) | (~b & d);
        k = 0x5a827999;
      } else if (i < 40) {
        f = b ^ c ^ d;
        k = 0x6ed9eba1;
      } else if (i < 60) {
        f = (b & c) | (b & d) | (c & d);
        k = 0x8f1bbcdc;
      } else {
        f = b ^ c ^ d;
        k = 0xca62c1d6;
      }
      const temp = (rotl(a, 5) + f + e + k + w[i]) | 0;
      e = d;
      d = c;
      c = rotl(b, 30);
      b = a;
      a = temp;
    }

    h0 = (h0 + a) | 0;
    h1 = (h1 + b) | 0;
    h2 = (h2 + c) | 0;
    h3 = (h3 + d) | 0;
    h4 = (h4 + e) | 0;
  }

  const out = new Uint8Array(20);
  const outView = new DataView(out.buffer);
  outView.setUint32(0, h0, false);
  outView.setUint32(4, h1, false);
  outView.setUint32(8, h2, false);
  outView.setUint32(12, h3, false);
  outView.setUint32(16, h4, false);
  return out;
}

export function deobfuscateFontBytes(
  data: Uint8Array,
  algorithm: 'idpf' | 'adobe',
  identifier: string,
): Uint8Array {
  if (!identifier) return data;
  if (algorithm === 'idpf') {
    const cleaned = identifier.replace(/[ \t\r\n]/g, '');
    if (!cleaned) return data;
    const key = sha1Bytes(new TextEncoder().encode(cleaned));
    const out = new Uint8Array(data);
    const limit = Math.min(1040, out.length);
    for (let i = 0; i < limit; i += 1) {
      out[i] ^= key[i % 20];
    }
    return out;
  }

  const hex = identifier.replace(/^urn:uuid:/i, '').replace(/[-\s]/g, '');
  if (!/^[0-9a-f]{32}$/i.test(hex)) return data;
  const key = new Uint8Array(16);
  for (let i = 0; i < 16; i += 1) {
    key[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  const out = new Uint8Array(data);
  const limit = Math.min(1024, out.length);
  for (let i = 0; i < limit; i += 1) {
    out[i] ^= key[i % 16];
  }
  return out;
}

function normalizeUrlSchemeCheck(raw: string): string {
  return raw.replace(/[\u0000-\u0020]+/g, '').toLowerCase();
}

function isDangerousUri(raw: string): boolean {
  const norm = normalizeUrlSchemeCheck(raw);
  return (
    norm.startsWith('javascript:') ||
    norm.startsWith('vbscript:') ||
    norm.startsWith('data:text/html')
  );
}

function isExternalAssetUri(raw: string): boolean {
  const norm = normalizeUrlSchemeCheck(raw);
  return (
    norm.startsWith('http:') ||
    norm.startsWith('https:') ||
    norm.startsWith('//') ||
    norm.startsWith('blob:') ||
    norm.startsWith('filesystem:')
  );
}

function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function escapeHtmlText(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function serializeHtml5NodeFallback(node: Node): string {
  if (node.nodeType === 3) {
    return escapeHtmlText(node.nodeValue || '');
  }
  if (node.nodeType === 4) {
    return escapeHtmlText(node.nodeValue || '');
  }
  if (node.nodeType === 8) {
    return `<!--${node.nodeValue || ''}-->`;
  }
  if (node.nodeType !== 1) return '';

  const el = node as Element;
  const tag = localTag(el);
  const attrs: string[] = [];
  for (const attr of Array.from(el.attributes)) {
    const name = attr.name;
    if (!name || name === 'xmlns' || name.startsWith('xmlns:')) {
      if (tag !== 'svg' && name !== 'xmlns') continue;
    }
    attrs.push(`${name}="${escapeHtmlAttr(attr.value)}"`);
  }
  const openTag = attrs.length > 0 ? `<${tag} ${attrs.join(' ')}>` : `<${tag}>`;
  if (HTML_VOID_ELEMENTS.has(tag)) {
    return openTag;
  }
  if (tag === 'style' || tag === 'script') {
    return `${openTag}${el.textContent || ''}</${tag}>`;
  }
  const childrenHtml = Array.from(el.childNodes).map(serializeHtml5NodeFallback).join('');
  return `${openTag}${childrenHtml}</${tag}>`;
}

function serializeToHtml5(doc: Document): string {
  const root = doc.documentElement;
  if (!root) return '<!DOCTYPE html><html><head></head><body></body></html>';

  if (typeof document !== 'undefined' && document.implementation?.createHTMLDocument) {
    try {
      const htmlDoc = document.implementation.createHTMLDocument('');
      const imported = htmlDoc.importNode(root, true);
      htmlDoc.replaceChild(imported, htmlDoc.documentElement);
      return `<!DOCTYPE html>\n${htmlDoc.documentElement.outerHTML}`;
    } catch {
      // Fall through to deterministic HTML5 serializer
    }
  }

  return `<!DOCTYPE html>\n${serializeHtml5NodeFallback(root)}`;
}

function collectPlainText(node: Node): string {
  if (node.nodeType === 3 || node.nodeType === 4) return node.nodeValue || '';
  if (node.nodeType !== 1) return '';
  const tag = localTag(node as Element);
  if (tag === 'rt' || tag === 'rp' || tag === 'script' || tag === 'style') return '';
  return Array.from(node.childNodes).map(collectPlainText).join('');
}

function buildInjectedEpubCss(): string {
  return `
ruby[data-uku-tok]:not([data-uku-vertical]) { position: relative; }
ruby[data-uku-tok]:not([data-uku-vertical]) > rt { position: absolute; inset-block-end: 100%; inset-inline: 0; line-height: 1; text-align: center; white-space: nowrap; user-select: none; }
html[data-uku-show-ruby="false"] rt { visibility: hidden; }
.uku-lookup-hit { border-radius: 3px; background: rgba(128, 128, 128, 0.24); box-shadow: 0 0 0 2px rgba(128, 128, 128, 0.24); }
.uku-search-hit { border-radius: 3px; background: rgba(250, 204, 21, 0.38); box-shadow: 0 0 0 1px rgba(202, 138, 4, 0.4); }
.uku-tr { display: block; font-size: 0.8em; line-height: 1.6; opacity: 0.78; margin: 0.25em 0 0.7em; user-select: text; -webkit-user-select: text; }
html[data-uku-theme="paper"] { background: #fdfcf8 !important; color: #1c1917 !important; }
html[data-uku-theme="paper"] body { background: #fdfcf8 !important; color: #1c1917 !important; }
html[data-uku-theme="paper"] rt { color: #57534e !important; }
html[data-uku-theme="sepia"] { background: #f4ecd8 !important; color: #3a2e1f !important; }
html[data-uku-theme="sepia"] body { background: #f4ecd8 !important; color: #3a2e1f !important; }
html[data-uku-theme="sepia"] rt { color: #7c5e3c !important; }
html[data-uku-theme="night"] { background: #121417 !important; color: #e4e6eb !important; }
html[data-uku-theme="night"] body { background: #121417 !important; color: #e4e6eb !important; }
html[data-uku-theme="night"] :where(p, div, span, h1, h2, h3, h4, h5, h6, li, blockquote, dt, dd, td, th, figcaption) { color: inherit !important; background-color: transparent !important; }
html[data-uku-theme="night"] a { color: #93c5fd !important; }
html[data-uku-theme="night"] rt { color: #93c5fd !important; }
html[data-uku-theme="night"] img, html[data-uku-theme="night"] svg { background-color: transparent !important; }
`;
}

export async function openEpubPackage(
  source: Blob | ArrayBuffer,
  options: OpenEpubPackageOptions = {},
): Promise<EpubPackage> {
  const parser: DomParserLike =
    options.parser ??
    (typeof DOMParser !== 'undefined'
      ? new DOMParser()
      : (() => {
          throw new Error('DOMParser is unavailable');
        })());
  const urlAdapter: BlobUrlAdapter = options.urlAdapter ?? {
    createObjectURL: blob => URL.createObjectURL(blob),
    revokeObjectURL: url => URL.revokeObjectURL(url),
  };

  const buffer = source instanceof ArrayBuffer ? source : await source.arrayBuffer();
  const zip = await JSZip.loadAsync(buffer);

  const lowerPathMap = new Map<string, string>();
  for (const key of Object.keys(zip.files)) {
    const entry = zip.files[key];
    if (!entry || entry.dir) continue;
    const normalized = normalizeZipPath(key);
    lowerPathMap.set(normalized.toLowerCase(), key);
  }

  const findZipFile = (rawPath: string): JSZip.JSZipObject | null => {
    const cleaned = normalizeZipPath(rawPath);
    if (!cleaned) return null;
    const candidates = [cleaned, cleaned.normalize('NFC'), cleaned.normalize('NFD')];
    for (const candidate of candidates) {
      const exact = zip.file(candidate);
      if (exact && !exact.dir) return exact;
    }
    const caseHit = lowerPathMap.get(cleaned.toLowerCase()) ?? lowerPathMap.get(cleaned.normalize('NFC').toLowerCase());
    if (caseHit) {
      const hit = zip.file(caseHit);
      if (hit && !hit.dir) return hit;
    }
    return null;
  };

  const encryptionFile = findZipFile('META-INF/encryption.xml');
  const obfuscatedFonts = new Map<string, 'idpf' | 'adobe'>();
  if (encryptionFile) {
    const encXml = await readZipText(encryptionFile);
    const encDoc = parseXml(encXml, parser);
    const entries = encDoc ? findElements(encDoc, 'EncryptedData') : [];
    const encrypted = encDoc
      ? entries.some(entry => {
          const method = findElements(entry, 'EncryptionMethod')[0];
          const algo = method?.getAttribute('Algorithm')?.trim() || '';
          if (!FONT_OBFUSCATION_ALGORITHMS.has(algo)) return true;
          const cipherRef = findElements(entry, 'CipherReference')[0];
          const uri = cipherRef?.getAttribute('URI')?.trim() || '';
          if (uri) {
            const { path: fontPath } = resolveHref('', uri);
            obfuscatedFonts.set(
              fontPath,
              algo === 'http://www.idpf.org/2008/embedding' ? 'idpf' : 'adobe',
            );
          }
          return false;
        })
      : /<(?:\w+:)?EncryptedData\b/i.test(encXml) &&
        ![...FONT_OBFUSCATION_ALGORITHMS].some(algorithm => encXml.includes(algorithm));
    if (encrypted) {
      throw new ImportError('drm-protected', 'This EPUB is DRM protected');
    }
  }

  const containerFile = findZipFile('META-INF/container.xml');
  if (!containerFile) {
    throw new ImportError('corrupt-file', 'EPUB container.xml is missing');
  }
  const containerDoc = parseXml(await readZipText(containerFile), parser);
  if (!containerDoc) {
    throw new ImportError('corrupt-file', 'EPUB container.xml is invalid');
  }
  const rootfileEl = findElements(containerDoc, 'rootfile')[0];
  const opfPathRaw = rootfileEl?.getAttribute('full-path')?.trim() || '';
  if (!opfPathRaw) {
    throw new ImportError('corrupt-file', 'EPUB package path is missing');
  }

  const opfPath = normalizeZipPath(safeDecodeURI(opfPathRaw));
  const opfFile = findZipFile(opfPath) || findZipFile(opfPathRaw);
  if (!opfFile) {
    throw new ImportError('corrupt-file', 'EPUB package document is missing');
  }
  const opfDir = dirname(opfPath);
  const opfDoc = parseXml(await readZipText(opfFile), parser);
  if (!opfDoc) {
    throw new ImportError('corrupt-file', 'EPUB package document is invalid');
  }

  const dcText = (name: string): string => {
    const el = findElements(opfDoc, name).find(candidate => (candidate.textContent || '').trim().length > 0);
    return el ? (el.textContent || '').replace(/\s+/g, ' ').trim() : '';
  };

  const title = dcText('title') || 'EPUB';
  const author = dcText('creator');
  const language = dcText('language');

  const packageEl = findElements(opfDoc, 'package')[0];
  const uniqueIdentifier = packageEl?.getAttribute('unique-identifier')?.trim() || '';
  const identifierEls = findElements(opfDoc, 'identifier');
  const identifierEl = uniqueIdentifier
    ? identifierEls.find(el => el.getAttribute('id') === uniqueIdentifier)
    : undefined;
  const identifier = ((identifierEl ?? identifierEls[0])?.textContent || '').trim();

  let pkgLayout: 'pre-paginated' | 'reflowable' = 'reflowable';
  for (const metaEl of findElements(opfDoc, 'meta')) {
    const prop = (metaEl.getAttribute('property') || '').trim();
    const val = (metaEl.textContent || '').trim().toLowerCase();
    if (prop === 'rendition:layout' && val === 'pre-paginated') {
      pkgLayout = 'pre-paginated';
    }
  }

  const manifest: EpubManifestItem[] = [];
  const manifestById = new Map<string, EpubManifestItem>();
  const manifestByPath = new Map<string, EpubManifestItem>();
  for (const itemEl of findElements(opfDoc, 'item')) {
    const id = itemEl.getAttribute('id') || '';
    const href = itemEl.getAttribute('href') || '';
    if (!id || !href) continue;
    const mediaType = (itemEl.getAttribute('media-type') || '').trim();
    const properties = (itemEl.getAttribute('properties') || '').split(/\s+/).filter(Boolean);
    const { path: zipPath } = resolveHref(opfDir, href);
    const item: EpubManifestItem = { id, href, zipPath, mediaType, properties };
    manifest.push(item);
    manifestById.set(id, item);
    if (!manifestByPath.has(zipPath)) {
      manifestByPath.set(zipPath, item);
    }
  }

  const spineEl = findElements(opfDoc, 'spine')[0];
  const dirAttr = (spineEl?.getAttribute('page-progression-direction') || '').trim().toLowerCase();
  const pageProgressionDirection: 'rtl' | 'ltr' | 'default' =
    dirAttr === 'rtl' ? 'rtl' : dirAttr === 'ltr' ? 'ltr' : 'default';

  const rawSpineRefs = spineEl ? findElements(spineEl, 'itemref') : [];
  const linearRefs = rawSpineRefs.filter(el => el.getAttribute('linear')?.toLowerCase() !== 'no');
  const chosenRefs = linearRefs.length > 0 ? linearRefs : rawSpineRefs;

  const spine: EpubSpineItem[] = [];
  const spineIndexByPath = new Map<string, number>();
  for (const itemref of chosenRefs) {
    const idref = itemref.getAttribute('idref') || '';
    const manifestItem = manifestById.get(idref);
    if (!manifestItem) continue;
    if (manifestItem.properties.includes('nav')) continue;
    const refProps = (itemref.getAttribute('properties') || '').split(/\s+/).filter(Boolean);
    let itemLayout: 'pre-paginated' | 'reflowable' = pkgLayout;
    if (refProps.includes('rendition:layout-pre-paginated')) itemLayout = 'pre-paginated';
    else if (refProps.includes('rendition:layout-reflowable')) itemLayout = 'reflowable';
    const index = spine.length;
    spine.push({
      index,
      idref,
      zipPath: manifestItem.zipPath,
      mediaType: manifestItem.mediaType,
      linear: itemref.getAttribute('linear')?.toLowerCase() !== 'no',
      properties: [...manifestItem.properties, ...refProps],
      layout: itemLayout,
    });
    if (!spineIndexByPath.has(manifestItem.zipPath)) {
      spineIndexByPath.set(manifestItem.zipPath, index);
    }
  }

  const findSpineIndexByPath = (zipPath: string): number => {
    const normalized = normalizeZipPath(zipPath);
    const direct = spineIndexByPath.get(normalized);
    if (direct !== undefined) return direct;
    const lower = normalized.toLowerCase();
    for (const [key, idx] of spineIndexByPath.entries()) {
      if (key.toLowerCase() === lower) return idx;
    }
    return -1;
  };

  // Parse TOC (EPUB3 nav first, EPUB2 NCX fallback)
  const toc: EpubTocTarget[] = [];
  const navItem = manifest.find(item => item.properties.includes('nav'));
  if (navItem) {
    const navFile = findZipFile(navItem.zipPath);
    if (navFile) {
      const navDoc = parseXhtml(await readZipText(navFile), parser);
      const navDir = dirname(navItem.zipPath);
      const navEls = findElements(navDoc, 'nav');
      const tocNav =
        navEls.find(el => {
          const t =
            el.getAttribute('epub:type') ||
            el.getAttributeNS('http://www.idpf.org/2007/ops', 'type') ||
            el.getAttribute('type') ||
            '';
          return t.split(/\s+/).includes('toc');
        }) || navEls[0];
      if (tocNav) {
        const pushAnchor = (aEl: Element, level: number) => {
          const href = aEl.getAttribute('href')?.trim() || '';
          const label = collectPlainText(aEl).replace(/\s+/g, ' ').trim();
          if (!href || !label || isDangerousUri(href) || isExternalAssetUri(href)) return;
          const { path: zipPath, fragment } = resolveHref(navDir, href);
          if (!zipPath) return;
          toc.push({
            title: label,
            zipPath,
            fragment,
            level: Math.min(2, level),
            spineIndex: findSpineIndexByPath(zipPath),
          });
        };
        const firstAnchorOutsideSublists = (el: Element): Element | undefined => {
          for (const child of Array.from(el.childNodes)) {
            if (child.nodeType !== 1) continue;
            const childEl = child as Element;
            const tag = localTag(childEl);
            if (tag === 'a') return childEl;
            if (tag === 'ol' || tag === 'ul') continue;
            const found = firstAnchorOutsideSublists(childEl);
            if (found) return found;
          }
          return undefined;
        };
        const collectList = (list: Element, level: number) => {
          for (const li of directChildren(list, 'li')) {
            const anchor = firstAnchorOutsideSublists(li);
            if (anchor) pushAnchor(anchor, level);
            for (const nested of [...directChildren(li, 'ol'), ...directChildren(li, 'ul')]) {
              collectList(nested, level + 1);
            }
          }
        };
        const lists = [...directChildren(tocNav, 'ol'), ...directChildren(tocNav, 'ul')];
        if (lists.length > 0) {
          for (const list of lists) collectList(list, 0);
        } else {
          for (const aEl of findElements(tocNav, 'a')) pushAnchor(aEl, 0);
        }
      }
    }
  }

  if (toc.length === 0) {
    const tocId = spineEl?.getAttribute('toc')?.trim() || '';
    const ncxItem =
      (tocId ? manifestById.get(tocId) : undefined) ||
      manifest.find(item => item.mediaType === 'application/x-dtbncx+xml');
    if (ncxItem) {
      const ncxFile = findZipFile(ncxItem.zipPath);
      if (ncxFile) {
        const ncxDoc = parseXml(await readZipText(ncxFile), parser);
        if (ncxDoc) {
          const ncxDir = dirname(ncxItem.zipPath);
          const collectNavPoints = (parent: Element, level: number) => {
            for (const navPoint of directChildren(parent, 'navPoint')) {
              const childEls = Array.from(navPoint.childNodes).filter(
                (n): n is Element => n.nodeType === 1,
              );
              const navLabel = childEls.find(el => localTag(el) === 'navlabel');
              const contentEl = childEls.find(el => localTag(el) === 'content');
              const textEl = navLabel ? findElements(navLabel, 'text')[0] : undefined;
              const label = (textEl?.textContent || '').replace(/\s+/g, ' ').trim();
              const src = contentEl?.getAttribute('src')?.trim() || '';
              if (label && src && !isDangerousUri(src) && !isExternalAssetUri(src)) {
                const { path: zipPath, fragment } = resolveHref(ncxDir, src);
                if (zipPath) {
                  toc.push({
                    title: label,
                    zipPath,
                    fragment,
                    level: Math.min(2, level),
                    spineIndex: findSpineIndexByPath(zipPath),
                  });
                }
              }
              collectNavPoints(navPoint, level + 1);
            }
          };
          const navMap = findElements(ncxDoc, 'navMap')[0] ?? ncxDoc.documentElement;
          if (navMap) collectNavPoints(navMap, 0);
        }
      }
    }
  }

  const createdBlobUrls = new Set<string>();
  const assetUrlCache = new Map<string, string>();
  const cssUrlCache = new Map<string, string>();
  let disposed = false;

  const createTrackedBlobUrl = (bytes: Uint8Array, mimeType: string): string => {
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const url = urlAdapter.createObjectURL(new Blob([copy.buffer], { type: mimeType }));
    createdBlobUrls.add(url);
    return url;
  };

  const materializeAssetBlobUrl = async (zipPath: string): Promise<{ blobUrl: string; mimeType: string } | null> => {
    const normalized = normalizeZipPath(zipPath);
    const mimeType = manifestByPath.get(normalized)?.mediaType || mimeFromExtension(normalized);
    const cached = assetUrlCache.get(normalized);
    if (cached) return { blobUrl: cached, mimeType };

    const entry = findZipFile(normalized);
    if (!entry) return null;
    let bytes = await entry.async('uint8array');
    const obfuscationAlgo =
      obfuscatedFonts.get(normalized) ?? obfuscatedFonts.get(normalized.toLowerCase());
    if (obfuscationAlgo) {
      bytes = deobfuscateFontBytes(bytes, obfuscationAlgo, identifier);
    }
    const blobUrl = createTrackedBlobUrl(bytes, mimeType);
    assetUrlCache.set(normalized, blobUrl);
    return { blobUrl, mimeType };
  };

  const rewriteCssText = async (
    cssText: string,
    cssZipPath: string,
    importStack: Set<string>,
  ): Promise<string> => {
    let cleaned = cssText
      .replace(/expression\s*\(/gi, '/*blocked*/(')
      .replace(/javascript\s*:/gi, 'blocked:')
      .replace(/vbscript\s*:/gi, 'blocked:');

    const cssDir = dirname(cssZipPath);

    // 1. Rewrite @import rules recursively with cycle detection
    const importRegex = /@import\s+(?:url\(\s*(['"]?)([^)'"]+)\1\s*\)|(['"])([^'"]+)\3)([^;]*);/gi;
    const localImportUrls = new Set<string>();
    const importMatches: Array<{ full: string; rawHref: string; media: string }> = [];
    let m: RegExpExecArray | null;
    while ((m = importRegex.exec(cleaned))) {
      importMatches.push({
        full: m[0],
        rawHref: (m[2] ?? m[4] ?? '').trim(),
        media: m[5] || '',
      });
    }
    for (const match of importMatches) {
      if (!match.rawHref || isDangerousUri(match.rawHref) || isExternalAssetUri(match.rawHref)) {
        cleaned = cleaned.replace(match.full, '/* external import blocked */');
        continue;
      }
      const { path: targetPath } = resolveHref(cssDir, match.rawHref);
      if (!targetPath || importStack.has(targetPath)) {
        cleaned = cleaned.replace(match.full, '/* circular import skipped */');
        continue;
      }
      const nextStack = new Set(importStack);
      nextStack.add(targetPath);
      const importedBlobUrl = await materializeCssBlobUrl(targetPath, nextStack);
      if (!importedBlobUrl) {
        cleaned = cleaned.replace(match.full, '/* missing import */');
      } else {
        localImportUrls.add(importedBlobUrl);
        cleaned = cleaned.replace(match.full, `@import url("${importedBlobUrl}")${match.media};`);
      }
    }

    // 2. Rewrite url(...) references
    const urlRegex = /url\(\s*(['"]?)([^)'"]+)\1\s*\)/gi;
    const urlParts: string[] = [];
    let lastIdx = 0;
    while ((m = urlRegex.exec(cleaned))) {
      urlParts.push(cleaned.slice(lastIdx, m.index));
      const rawUrl = (m[2] || '').trim();
      if (!rawUrl || rawUrl.startsWith('#') || localImportUrls.has(rawUrl)) {
        urlParts.push(m[0]);
      } else if (isDangerousUri(rawUrl) || isExternalAssetUri(rawUrl)) {
        urlParts.push('none');
      } else if (/^data:/i.test(rawUrl)) {
        urlParts.push(`url("${rawUrl}")`);
      } else {
        const { path: targetPath, fragment } = resolveHref(cssDir, rawUrl);
        const materialized = targetPath ? await materializeAssetBlobUrl(targetPath) : null;
        if (materialized) {
          const fragSuffix = fragment ? `#${fragment}` : '';
          urlParts.push(`url("${materialized.blobUrl}${fragSuffix}")`);
        } else {
          urlParts.push('none');
        }
      }
      lastIdx = m.index + m[0].length;
    }
    urlParts.push(cleaned.slice(lastIdx));
    return urlParts.join('');
  };

  const materializeCssBlobUrl = async (
    cssZipPath: string,
    importStack: Set<string>,
  ): Promise<string | null> => {
    const normalized = normalizeZipPath(cssZipPath);
    const cached = cssUrlCache.get(normalized);
    if (cached) return cached;

    const cssFile = findZipFile(normalized);
    if (!cssFile) return null;
    const rawCss = await readZipText(cssFile);
    const rewritten = await rewriteCssText(rawCss, normalized, importStack);
    const blobUrl = createTrackedBlobUrl(new TextEncoder().encode(rewritten), 'text/css');
    cssUrlCache.set(normalized, blobUrl);
    return blobUrl;
  };

  const renderSpineItem = async (
    spineIndex: number,
    styleOptions: EpubRenderStyleOptions = {},
  ): Promise<RenderedSpineDocument> => {
    if (disposed) {
      throw new Error('EpubPackage has been disposed');
    }
    const item = spine[spineIndex];
    if (!item) {
      throw new Error(`Invalid EPUB spine index: ${spineIndex}`);
    }

    // Raw image spine item fallback
    if (item.mediaType.startsWith('image/') && item.mediaType !== 'image/svg+xml') {
      const mat = await materializeAssetBlobUrl(item.zipPath);
      const images: EpubRenderedImage[] = mat
        ? [{ imageKey: 'img-0', zipPath: item.zipPath, blobUrl: mat.blobUrl, mimeType: mat.mimeType }]
        : [];
      const imgTag = mat
        ? `<img data-uku-img-key="img-0" src="${escapeHtmlAttr(mat.blobUrl)}" alt="" style="max-width:100%;height:auto;display:block;margin:0 auto;" />`
        : '';
      const themeAttr = styleOptions.readerTheme && styleOptions.readerTheme !== 'system'
        ? ` data-uku-theme="${styleOptions.readerTheme}"`
        : '';
      const showRubyAttr = styleOptions.showRuby === false ? ' data-uku-show-ruby="false"' : ' data-uku-show-ruby="true"';
      const html = `<!DOCTYPE html>
<html${themeAttr}${showRubyAttr}>
<head><meta charset="utf-8" /><style data-uku-epub-style="1">${buildInjectedEpubCss()}</style></head>
<body>${imgTag}</body>
</html>`;
      return {
        spineIndex,
        zipPath: item.zipPath,
        layout: item.layout,
        html,
        plainTextLength: 0,
        isImageOnly: images.length > 0,
        images,
      };
    }

    const xhtmlFile = findZipFile(item.zipPath);
    if (!xhtmlFile) {
      throw new Error(`Spine document missing from archive: ${item.zipPath}`);
    }
    const xhtmlSource = await readZipText(xhtmlFile);
    const doc = parseXhtml(xhtmlSource, parser);
    const spineDir = dirname(item.zipPath);

    let viewportWidth: number | undefined;
    let viewportHeight: number | undefined;

    // 1. Remove dangerous elements before attribute rewriting
    for (const el of Array.from(doc.getElementsByTagName('*'))) {
      const tag = localTag(el);
      if (DANGEROUS_ELEMENTS.has(tag)) {
        el.parentNode?.removeChild(el);
        continue;
      }
      if (tag === 'meta') {
        const httpEquiv = (el.getAttribute('http-equiv') || '').trim().toLowerCase();
        if (httpEquiv === 'refresh') {
          el.parentNode?.removeChild(el);
          continue;
        }
        const metaName = (el.getAttribute('name') || '').trim().toLowerCase();
        if (metaName === 'viewport') {
          const content = el.getAttribute('content') || '';
          const wMatch = /\bwidth\s*=\s*(\d+)/i.exec(content);
          const hMatch = /\bheight\s*=\s*(\d+)/i.exec(content);
          if (wMatch) viewportWidth = Number(wMatch[1]);
          if (hMatch) viewportHeight = Number(hMatch[1]);
        }
      }
    }

    const renderedImages: EpubRenderedImage[] = [];
    const elements = Array.from(doc.getElementsByTagName('*'));

    for (const el of elements) {
      if (!el.parentNode && el !== doc.documentElement) continue;
      const tag = localTag(el);

      // Strip on* handlers, srcdoc, and dangerous URI schemes
      for (const attr of Array.from(el.attributes)) {
        const attrName = attr.name;
        const lowerAttr = attrName.toLowerCase();
        if (lowerAttr.startsWith('on') || lowerAttr === 'srcdoc') {
          el.removeAttribute(attrName);
          continue;
        }
        if (URI_ATTRIBUTES.has(lowerAttr) && isDangerousUri(attr.value)) {
          el.removeAttribute(attrName);
        }
      }

      if (tag === 'link') {
        const rel = (el.getAttribute('rel') || '').toLowerCase();
        const href = el.getAttribute('href')?.trim() || '';
        if (rel.split(/\s+/).includes('stylesheet')) {
          if (!href || isDangerousUri(href) || isExternalAssetUri(href)) {
            el.parentNode?.removeChild(el);
            continue;
          }
          const { path: cssPath } = resolveHref(spineDir, href);
          const cssBlobUrl = cssPath ? await materializeCssBlobUrl(cssPath, new Set([cssPath])) : null;
          if (cssBlobUrl) {
            el.setAttribute('href', cssBlobUrl);
          } else {
            el.parentNode?.removeChild(el);
          }
        } else if (href && isExternalAssetUri(href)) {
          el.parentNode?.removeChild(el);
        }
        continue;
      }

      if (tag === 'style') {
        const rewritten = await rewriteCssText(el.textContent || '', item.zipPath, new Set([item.zipPath]));
        el.textContent = rewritten;
        continue;
      }

      if (el.hasAttribute('style')) {
        const rawInline = el.getAttribute('style') || '';
        const rewrittenInline = await rewriteCssText(rawInline, item.zipPath, new Set([item.zipPath]));
        el.setAttribute('style', rewrittenInline);
      }

      if (tag === 'a') {
        const href = el.getAttribute('href')?.trim() || '';
        if (!href) continue;
        if (isDangerousUri(href)) {
          el.removeAttribute('href');
          continue;
        }
        if (/^https?:/i.test(normalizeUrlSchemeCheck(href))) {
          el.setAttribute('target', '_blank');
          el.setAttribute('rel', 'noopener noreferrer');
          continue;
        }
        if (isExternalAssetUri(href)) {
          el.removeAttribute('href');
          continue;
        }
        const resolved = href.startsWith('#')
          ? { path: item.zipPath, fragment: safeDecodeURI(href.slice(1)) }
          : resolveHref(spineDir, href);
        el.setAttribute('data-epub-zip', resolved.path);
        if (resolved.fragment) {
          el.setAttribute('data-epub-fragment', resolved.fragment);
        } else {
          el.removeAttribute('data-epub-fragment');
        }
        el.setAttribute('href', '#');
        continue;
      }

      if (tag === 'img' || tag === 'image') {
        const attrOrder = tag === 'img' ? ['src'] : ['href', 'xlink:href'];
        const rawSrc =
          el.getAttribute(attrOrder[0]) ||
          (attrOrder[1] ? el.getAttribute(attrOrder[1]) : null) ||
          el.getAttributeNS('http://www.w3.org/1999/xlink', 'href') ||
          '';
        const trimmed = rawSrc.trim();
        if (!trimmed) continue;
        if (isDangerousUri(trimmed) || isExternalAssetUri(trimmed)) {
          el.removeAttribute('src');
          el.removeAttribute('href');
          el.removeAttribute('xlink:href');
          continue;
        }
        if (/^data:/i.test(trimmed)) {
          if (!isInlineImage(el, trimmed)) {
            const imageKey = `img-${renderedImages.length}`;
            el.setAttribute('data-uku-img-key', imageKey);
            renderedImages.push({
              imageKey,
              zipPath: `${item.zipPath}#${imageKey}`,
              blobUrl: trimmed,
              mimeType: 'image/png',
            });
          }
          continue;
        }
        const { path: imgZipPath } = resolveHref(spineDir, trimmed);
        const mat = imgZipPath ? await materializeAssetBlobUrl(imgZipPath) : null;
        if (mat) {
          if (tag === 'img') {
            el.setAttribute('src', mat.blobUrl);
          } else {
            el.setAttribute('href', mat.blobUrl);
            if (el.hasAttribute('xlink:href')) {
              el.setAttribute('xlink:href', mat.blobUrl);
            }
          }
          if (!isInlineImage(el, imgZipPath)) {
            const imageKey = `img-${renderedImages.length}`;
            el.setAttribute('data-uku-img-key', imageKey);
            renderedImages.push({
              imageKey,
              zipPath: imgZipPath,
              blobUrl: mat.blobUrl,
              mimeType: mat.mimeType,
            });
          }
        }
        continue;
      }

      if (tag === 'source' || tag === 'audio' || tag === 'video' || tag === 'use') {
        const attrName = tag === 'use' ? (el.hasAttribute('href') ? 'href' : 'xlink:href') : 'src';
        const rawSrc = (el.getAttribute(attrName) || '').trim();
        if (rawSrc && !rawSrc.startsWith('#')) {
          if (isDangerousUri(rawSrc) || isExternalAssetUri(rawSrc)) {
            el.removeAttribute(attrName);
          } else if (!/^data:/i.test(rawSrc)) {
            const { path: assetPath, fragment } = resolveHref(spineDir, rawSrc);
            const mat = assetPath ? await materializeAssetBlobUrl(assetPath) : null;
            if (mat) {
              el.setAttribute(attrName, fragment ? `${mat.blobUrl}#${fragment}` : mat.blobUrl);
            }
          }
        }
        if (tag === 'video' && el.hasAttribute('poster')) {
          const poster = (el.getAttribute('poster') || '').trim();
          if (isDangerousUri(poster) || isExternalAssetUri(poster)) {
            el.removeAttribute('poster');
          } else if (poster && !/^data:/i.test(poster)) {
            const { path: posterPath } = resolveHref(spineDir, poster);
            const mat = posterPath ? await materializeAssetBlobUrl(posterPath) : null;
            if (mat) el.setAttribute('poster', mat.blobUrl);
          }
        }
      }
    }

    // Ensure <head> exists and inject reader stylesheet at end of <head>
    const rootEl = doc.documentElement;
    let headEl = findElements(doc, 'head')[0];
    if (!headEl) {
      headEl = doc.createElement('head');
      if (rootEl.firstChild) {
        rootEl.insertBefore(headEl, rootEl.firstChild);
      } else {
        rootEl.appendChild(headEl);
      }
    }
    const injectedStyle = doc.createElement('style');
    injectedStyle.setAttribute('data-uku-epub-style', '1');
    injectedStyle.textContent = buildInjectedEpubCss();
    headEl.appendChild(injectedStyle);

    // Apply initial data attributes on <html>
    if (styleOptions.readerTheme && styleOptions.readerTheme !== 'system') {
      rootEl.setAttribute('data-uku-theme', styleOptions.readerTheme);
    } else {
      rootEl.removeAttribute('data-uku-theme');
    }
    rootEl.setAttribute('data-uku-show-ruby', styleOptions.showRuby === false ? 'false' : 'true');

    const bodyEl = findElements(doc, 'body')[0] || rootEl;
    const plainTextLength = collectPlainText(bodyEl).replace(/\s+/g, '').length;
    const html = serializeToHtml5(doc);

    return {
      spineIndex,
      zipPath: item.zipPath,
      layout: item.layout,
      html,
      plainTextLength,
      isImageOnly: plainTextLength === 0 && renderedImages.length > 0,
      images: renderedImages,
      ...(viewportWidth ? { viewportWidth } : {}),
      ...(viewportHeight ? { viewportHeight } : {}),
    };
  };

  const releaseRenderedAssets = () => {
    for (const url of createdBlobUrls) {
      try {
        urlAdapter.revokeObjectURL(url);
      } catch {
        // Ignore cleanup errors
      }
    }
    createdBlobUrls.clear();
    assetUrlCache.clear();
    cssUrlCache.clear();
  };

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    releaseRenderedAssets();
  };

  return {
    metadata: {
      title,
      author,
      language,
      identifier,
      layout: pkgLayout,
      pageProgressionDirection,
    },
    manifest,
    spine,
    toc,
    renderSpineItem,
    findSpineIndexByPath,
    releaseRenderedAssets,
    dispose,
  };
}
