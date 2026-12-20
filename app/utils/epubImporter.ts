import JSZip from 'jszip';
import {
  createPaintYielder,
  imageLine,
  type ImportOptions,
  type ImportProgress,
  type ImportWarning,
  type ImportedBook,
  type ImportedBookImage,
  type ImportedChapter,
} from './bookAssets';
import { ImportError, throwIfAborted } from './importErrors';
import { katakanaToHiragana } from './furigana';
import type { RubyOverride } from './rubyOverrides';
import { sanitizeText } from './textSanitize';

export interface DomParserLike {
  parseFromString(source: string, type: string): Document;
}

const BLOCK_TAGS = new Set([
  'p',
  'div',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'li',
  'blockquote',
  'dt',
  'dd',
  'tr',
  'section',
  'article',
  'figure',
  'figcaption',
  'pre',
  'aside',
  'header',
  'footer',
  'main',
  'nav',
  'details',
  'summary',
  'caption',
  'address',
  'center',
  'td',
  'th',
  'hr',
]);

/** Fonts are obfuscated (not encrypted) by most editors and stores: the text stays readable. */
const FONT_OBFUSCATION_ALGORITHMS = new Set([
  'http://www.idpf.org/2008/embedding',
  'http://ns.adobe.com/pdf/enc#RC',
]);

/** Emphasis dots and similar marks that publishers put in <rt>; they are not readings. */
const MARK_ONLY_READING_RE = /^[\s・･﹅﹆●○◎◉▲△▼▽◆◇★☆※＊*•·.。、,､﹏]+$/;

const INLINE_IMAGE_HINT_RE = /gaiji|emoji|glyph|\binline\b/i;
const ALL_BLANK_RE = /^[\u3000\u00A0\s]*$/;

const HEADING_TAGS = new Set(['h1', 'h2', 'h3', 'h4']);
const SKIP_TAGS = new Set(['script', 'style', 'rt', 'rp', 'head']);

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

const CJK_CHAR_RE =
  /[\u2E80-\u2FFF\u3000-\u303F\u3040-\u309F\u30A0-\u30FF\u3100-\u312F\u31F0-\u31FF\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFFEF\u{20000}-\u{2FA1F}]/u;

function isAsciiWs(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f';
}

function isCjk(ch: string | undefined): boolean {
  return Boolean(ch && CJK_CHAR_RE.test(ch));
}

function localTag(el: Element): string {
  const raw = el.localName || el.tagName || '';
  const colon = raw.indexOf(':');
  return (colon >= 0 ? raw.slice(colon + 1) : raw).toLowerCase();
}

async function readZipText(file: JSZip.JSZipObject): Promise<string> {
  const source = await file.async('string');
  return sanitizeText(source.charCodeAt(0) === 0xfeff ? source.slice(1) : source);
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

function stripExtension(fileName: string): string {
  const base = fileName.replace(/^.*[/\\]/, '');
  const stripped = base.replace(/\.[^.]+$/, '').trim() || base;
  return /^(?:document|msf|primary|raw|image|video|audio|downloads?):\d+$/i.test(stripped) ? 'Untitled' : stripped;
}

function mimeFromExtension(path: string): string {
  const ext = path.split('.').pop()?.toLowerCase() || '';
  switch (ext) {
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
    default:
      return 'image/jpeg';
  }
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

interface RawRuby {
  rawStart: number;
  surface: string;
  reading: string;
}

interface FinalizedTextLine {
  line: string;
  overrides: RubyOverride[];
}

function collapseInlineString(raw: string): string {
  let start = 0;
  let end = raw.length;
  while (start < end && isAsciiWs(raw[start])) start += 1;
  while (end > start && isAsciiWs(raw[end - 1])) end -= 1;
  if (start >= end) return '';

  let out = '';
  let i = start;
  while (i < end) {
    if (!isAsciiWs(raw[i])) {
      out += raw[i];
      i += 1;
      continue;
    }
    let j = i + 1;
    while (j < end && isAsciiWs(raw[j])) j += 1;
    const prev = out[out.length - 1];
    const next = raw[j];
    if (!(isCjk(prev) && isCjk(next))) {
      out += ' ';
    }
    i = j;
  }
  return out;
}

function finalizeTextLine(rawText: string, rawRubies: RawRuby[]): FinalizedTextLine | null {
  let start = 0;
  let end = rawText.length;
  while (start < end && isAsciiWs(rawText[start])) start += 1;
  while (end > start && isAsciiWs(rawText[end - 1])) end -= 1;
  if (start >= end) return null;
  if (ALL_BLANK_RE.test(rawText)) return null;

  const offsetMap = new Int32Array(rawText.length + 1);
  let out = '';
  let i = start;
  while (i < end) {
    if (!isAsciiWs(rawText[i])) {
      offsetMap[i] = out.length;
      out += rawText[i];
      i += 1;
      continue;
    }
    let j = i + 1;
    while (j < end && isAsciiWs(rawText[j])) j += 1;
    for (let k = i; k < j; k += 1) {
      offsetMap[k] = out.length;
    }
    const prev = out[out.length - 1];
    const next = rawText[j];
    if (!(isCjk(prev) && isCjk(next))) {
      out += ' ';
    }
    i = j;
  }
  offsetMap[end] = out.length;

  const overrides: RubyOverride[] = [];
  for (const ruby of rawRubies) {
    if (ruby.rawStart < start || ruby.rawStart >= end) continue;
    const mappedStart = offsetMap[ruby.rawStart];
    overrides.push({
      line: out,
      start: mappedStart,
      surface: ruby.surface,
      reading: ruby.reading,
      type: 'hiragana',
    });
  }
  return { line: out, overrides };
}

function epubType(el: Element): string {
  return (
    el.getAttribute('epub:type') ||
    el.getAttributeNS('http://www.idpf.org/2007/ops', 'type') ||
    el.getAttribute('role') ||
    ''
  ).toLowerCase();
}

function report(options: ImportOptions, progress: ImportProgress): void {
  options.onProgress?.(progress);
}

function directChildren(el: Element, name: string): Element[] {
  const target = name.toLowerCase();
  return Array.from(el.childNodes).filter(
    (node): node is Element => node.nodeType === 1 && localTag(node as Element) === target,
  );
}

/**
 * Class selectors whose rules hide content (`display:none` / `visibility:hidden`). Publishers use
 * these for page-break scaffolding and duplicate alt text; inline styles cover the rest.
 */
function collectHiddenClasses(source: string, hidden: Set<string>): void {
  const rule = /([^{}]+)\{([^}]*)\}/g;
  let match: RegExpExecArray | null;
  while ((match = rule.exec(source))) {
    const declarations = match[2];
    if (!/(?:display\s*:\s*none|visibility\s*:\s*hidden)/i.test(declarations)) continue;
    const classNames = match[1].match(/\.([A-Za-z_][\w-]*)/g) ?? [];
    for (const className of classNames) hidden.add(className.slice(1));
  }
}

/** Page-break markers, inline hidden styles and publisher-hidden classes are not story text. */
function isHiddenElement(el: Element, hiddenClasses: Set<string>): boolean {
  if (el.hasAttribute('hidden')) return true;
  const style = el.getAttribute('style') || '';
  if (/display\s*:\s*none|visibility\s*:\s*hidden/i.test(style)) return true;
  if (/\bpagebreak\b/.test(epubType(el))) return true;
  const classes = (el.getAttribute('class') || '').split(/\s+/).filter(Boolean);
  return classes.some(className => hiddenClasses.has(className));
}

/** A declared size small enough to be a glyph (<= 64px or <= 3em) rather than an illustration. */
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

/**
 * Gaiji / emoji / small icons sit inside a sentence and must not break the paragraph; a real
 * illustration (no such marker) still becomes its own image line.
 */
function isInlineImage(el: Element, src: string): boolean {
  if (INLINE_IMAGE_HINT_RE.test(`${el.getAttribute('class') || ''} ${src}`)) return true;
  return isTinySize(el);
}

/** Visible text without ruby annotations or scripts. */
function ownText(node: Node, hiddenClasses: Set<string>): string {
  if (node.nodeType === 3 || node.nodeType === 4) return node.nodeValue || '';
  if (node.nodeType !== 1) return '';
  const el = node as Element;
  if (SKIP_TAGS.has(localTag(el)) || isHiddenElement(el, hiddenClasses)) return '';
  return Array.from(el.childNodes).map(child => ownText(child, hiddenClasses)).join('');
}

/**
 * A printed contents page inside the spine: almost all of its text is internal links. Importing it
 * would put the chapter list in front of the story as if it were prose.
 */
function isLinkIndexPage(body: Element, hiddenClasses: Set<string>): boolean {
  const compact = (value: string) => value.replace(/\s+/g, '');
  const links = findElements(body, 'a').filter(a => {
    const href = (a.getAttribute('href') || '').trim();
    return href && !/^[a-z][a-z0-9+.-]*:/i.test(href);
  });
  if (links.length < 2) return false;
  const headingLen = [...HEADING_TAGS].reduce(
    (sum, tag) => sum + findElements(body, tag).reduce((n, h) => n + compact(ownText(h, hiddenClasses)).length, 0),
    0,
  );
  const total = compact(ownText(body, hiddenClasses)).length - headingLen;
  const linked = links.reduce((n, a) => n + compact(ownText(a, hiddenClasses)).length, 0);
  return total > 0 && linked / total >= 0.8;
}

function collectTextContent(node: Node, includeRt: boolean): string {
  if (node.nodeType === 3 || node.nodeType === 4) return node.nodeValue || '';
  if (node.nodeType !== 1) return '';
  const el = node as Element;
  const tag = localTag(el);
  if (tag === 'rp' || tag === 'script' || tag === 'style' || (!includeRt && tag === 'rt')) return '';
  return Array.from(el.childNodes).map(child => collectTextContent(child, includeRt)).join('');
}

function extractRubySegments(rubyEl: Element): Array<{ base: string; reading: string }> {
  const rbTexts: string[] = [];
  const rtTexts: string[] = [];
  const interleaved: Array<{ base: string; reading: string }> = [];
  let pendingBase = '';
  let sawNonSequentialRt = false;

  for (const child of Array.from(rubyEl.childNodes)) {
    if (child.nodeType === 3 || child.nodeType === 4) {
      pendingBase += child.nodeValue || '';
      continue;
    }
    if (child.nodeType !== 1) continue;
    const el = child as Element;
    const tag = localTag(el);
    if (tag === 'rp' || tag === 'script' || tag === 'style') continue;
    if (tag === 'rt') {
      const rtText = collapseInlineString(collectTextContent(el, true));
      rtTexts.push(rtText);
      const basePiece = collapseInlineString(pendingBase);
      pendingBase = '';
      if (basePiece) {
        interleaved.push({ base: basePiece, reading: rtText });
      } else {
        sawNonSequentialRt = true;
      }
      continue;
    }
    if (tag === 'rb') {
      const rbText = collapseInlineString(collectTextContent(el, false));
      if (rbText) rbTexts.push(rbText);
      pendingBase += rbText;
      continue;
    }
    pendingBase += collectTextContent(el, false);
  }

  const trailingBase = collapseInlineString(pendingBase);
  const fullBase = collapseInlineString(collectTextContent(rubyEl, false));
  const fullReading = collapseInlineString(rtTexts.join(''));
  if (!sawNonSequentialRt && interleaved.length >= 1) {
    // Split compound <ruby> when there are bare base gaps (okurigana like 食<rt>た</rt>べる) or
    // empty <rt> pieces. When every segment has a reading (e.g. 魔<rt>ま</rt>術<rt>じゅつ</rt>), keep joined.
    const hasGap = Boolean(trailingBase) || (interleaved.length > 1 && interleaved.some(seg => !seg.reading));
    if (hasGap) {
      if (trailingBase) interleaved.push({ base: trailingBase, reading: '' });
      return interleaved;
    }
    return fullBase ? [{ base: fullBase, reading: fullReading }] : [];
  }
  if (rbTexts.length > 1 && rbTexts.length === rtTexts.length && !trailingBase) {
    const hasGap = rtTexts.some(r => !r);
    if (hasGap) {
      return rbTexts.map((base, idx) => ({ base, reading: rtTexts[idx] || '' }));
    }
    return fullBase ? [{ base: fullBase, reading: fullReading }] : [];
  }

  return fullBase ? [{ base: fullBase, reading: fullReading }] : [];
}

interface ManifestItem {
  id: string;
  href: string;
  zipPath: string;
  mediaType: string;
  properties: string[];
}

type SpineEntry =
  | { kind: 'text'; line: string; overrides: RubyOverride[]; headingLevel?: number }
  | { kind: 'image'; zipPath: string };

export async function importEpub(
  data: ArrayBuffer,
  fileName: string,
  parser: DomParserLike = new DOMParser(),
  options: ImportOptions = {},
): Promise<ImportedBook> {
  const maybeYield = createPaintYielder();
  let highWaterPercent = 0;
  const emitProgress = (progress: ImportProgress, targetPercent?: number) => {
    if (targetPercent !== undefined && Number.isFinite(targetPercent)) {
      highWaterPercent = Math.max(highWaterPercent, Math.min(96, Math.max(1, Math.round(targetPercent))));
    }
    report(options, highWaterPercent > 0 ? { ...progress, percent: highWaterPercent } : progress);
  };

  emitProgress({ stage: 'reading', current: 0 }, 2);
  await maybeYield(true);
  throwIfAborted(options.signal);
  const zip = await JSZip.loadAsync(data);
  emitProgress({ stage: 'reading', current: 0 }, 8);
  await maybeYield();

  const encryptionFile = zip.file('META-INF/encryption.xml');
  if (encryptionFile) {
    const encXml = await readZipText(encryptionFile);
    const encDoc = parseXml(encXml, parser);
    const entries = encDoc ? findElements(encDoc, 'EncryptedData') : [];
    const encrypted = encDoc
      ? entries.some(entry => {
          const method = findElements(entry, 'EncryptionMethod')[0];
          return !FONT_OBFUSCATION_ALGORITHMS.has(method?.getAttribute('Algorithm')?.trim() || '');
        })
      : /<(?:\w+:)?EncryptedData\b/i.test(encXml) &&
        ![...FONT_OBFUSCATION_ALGORITHMS].some(algorithm => encXml.includes(algorithm));
    if (encrypted) {
      throw new ImportError('drm-protected', 'This EPUB is DRM protected');
    }
  }

  const containerFile = zip.file('META-INF/container.xml');
  if (!containerFile) {
    throw new ImportError('corrupt-file', 'EPUB container.xml is missing');
  }
  const containerDoc = parseXml(await readZipText(containerFile), parser);
  if (!containerDoc) {
    throw new ImportError('corrupt-file', 'EPUB container.xml is invalid');
  }
  const rootfileEl = findElements(containerDoc, 'rootfile')[0];
  const opfPath = rootfileEl?.getAttribute('full-path')?.trim() || '';
  if (!opfPath) {
    throw new ImportError('corrupt-file', 'EPUB package path is missing');
  }

  const opfFile = zip.file(normalizeZipPath(safeDecodeURI(opfPath))) || zip.file(opfPath);
  if (!opfFile) {
    throw new ImportError('corrupt-file', 'EPUB package document is missing');
  }
  const opfDir = dirname(normalizeZipPath(safeDecodeURI(opfPath)));
  const opfDoc = parseXml(await readZipText(opfFile), parser);
  if (!opfDoc) {
    throw new ImportError('corrupt-file', 'EPUB package document is invalid');
  }

  const fallbackTitle = stripExtension(fileName);
  const dcText = (name: string): string => {
    const el = findElements(opfDoc, name).find(candidate => (candidate.textContent || '').trim().length > 0);
    return el ? collapseInlineString(el.textContent || '') : '';
  };
  const title = dcText('title') || fallbackTitle;
  const author = dcText('creator');
  const language = dcText('language');
  const publisher = dcText('publisher');
  const publishedAt = dcText('date');
  const description = dcText('description');

  const packageEl = findElements(opfDoc, 'package')[0];
  const uniqueIdentifier = packageEl?.getAttribute('unique-identifier')?.trim() || '';
  const identifierEls = findElements(opfDoc, 'identifier');
  const identifierEl = uniqueIdentifier
    ? identifierEls.find(el => el.getAttribute('id') === uniqueIdentifier)
    : undefined;
  const identifier = collapseInlineString((identifierEl ?? identifierEls[0])?.textContent || '');

  const metaEls = findElements(opfDoc, 'meta');
  let series = '';
  let seriesIndex = '';
  let seriesMetaId = '';
  let fixedLayout = false;
  for (const metaEl of metaEls) {
    const property = (metaEl.getAttribute('property') || '').trim();
    const name = (metaEl.getAttribute('name') || '').trim();
    const content = collapseInlineString(metaEl.getAttribute('content') || '');
    const text = collapseInlineString(metaEl.textContent || '');
    if (property === 'belongs-to-collection' && text) {
      const id = metaEl.getAttribute('id') || '';
      const typeEl = metaEls.find(candidate =>
        candidate.getAttribute('refines') === (id ? `#${id}` : '') && candidate.getAttribute('property') === 'collection-type');
      const collectionType = collapseInlineString(typeEl?.textContent || '');
      if (series && seriesMetaId) continue;
      if (!collectionType || collectionType === 'series') {
        series = text;
        seriesMetaId = id;
      }
    } else if (property === 'group-position' && !seriesIndex) {
      seriesIndex = text;
    } else if (name === 'calibre:series' && content && !series) {
      series = content;
    } else if (name === 'calibre:series_index' && content && !seriesIndex) {
      seriesIndex = content;
    } else if (property === 'rendition:layout' && text === 'pre-paginated') {
      fixedLayout = true;
    }
  }
  const warnings: ImportWarning[] = [];
  if (fixedLayout) warnings.push({ code: 'fixed-layout' });

  const manifestById = new Map<string, ManifestItem>();
  const manifestByPath = new Map<string, ManifestItem>();
  for (const itemEl of findElements(opfDoc, 'item')) {
    const id = itemEl.getAttribute('id') || '';
    const href = itemEl.getAttribute('href') || '';
    if (!id || !href) continue;
    const mediaType = (itemEl.getAttribute('media-type') || '').trim();
    const propsAttr = itemEl.getAttribute('properties') || '';
    const properties = propsAttr.split(/\s+/).filter(Boolean);
    const { path: zipPath } = resolveHref(opfDir, href);
    const item: ManifestItem = { id, href, zipPath, mediaType, properties };
    manifestById.set(id, item);
    if (!manifestByPath.has(zipPath)) {
      manifestByPath.set(zipPath, item);
    }
  }

  // Publisher CSS uses .hidden/.none classes for page-break scaffolding; collect them once.
  const hiddenClasses = new Set<string>();
  for (const item of manifestById.values()) {
    if (item.mediaType !== 'text/css') continue;
    const cssFile = zip.file(item.zipPath);
    if (cssFile) collectHiddenClasses(await readZipText(cssFile), hiddenClasses);
  }

  let coverItem: ManifestItem | undefined;
  for (const item of manifestById.values()) {
    if (item.properties.includes('cover-image') && item.mediaType.startsWith('image/')) {
      coverItem = item;
      break;
    }
  }
  if (!coverItem) {
    for (const metaEl of findElements(opfDoc, 'meta')) {
      if (metaEl.getAttribute('name')?.toLowerCase() === 'cover') {
        const coverId = metaEl.getAttribute('content')?.trim() || '';
        const candidate = manifestById.get(coverId);
        if (candidate && candidate.mediaType.startsWith('image/')) {
          coverItem = candidate;
          break;
        }
      }
    }
  }

  // EPUB2 guide fallback: <guide><reference type="cover" href="…">, either an image or a cover XHTML.
  let guideCoverPath: string | undefined;
  let guideCoverMime = '';
  if (!coverItem) {
    for (const reference of findElements(opfDoc, 'reference')) {
      if ((reference.getAttribute('type') || '').toLowerCase() !== 'cover') continue;
      const href = reference.getAttribute('href')?.trim() || '';
      if (!href) continue;
      const resolved = resolveHref(opfDir, href);
      const manifestItem = manifestByPath.get(resolved.path);
      if (manifestItem?.mediaType.startsWith('image/')) {
        coverItem = manifestItem;
        break;
      }
      const coverDocFile = zip.file(resolved.path);
      if (!coverDocFile) continue;
      const coverDoc = parseXhtml(await readZipText(coverDocFile), parser);
      const imageEl = findElements(coverDoc, 'img')[0] || findElements(coverDoc, 'image')[0];
      const rawSrc = imageEl?.getAttribute('src') || imageEl?.getAttribute('href')
        || imageEl?.getAttribute('xlink:href')
        || imageEl?.getAttributeNS('http://www.w3.org/1999/xlink', 'href');
      if (!rawSrc) continue;
      const imageResolved = resolveHref(dirname(resolved.path), rawSrc);
      const imageItem = manifestByPath.get(imageResolved.path);
      if (imageItem?.mediaType.startsWith('image/')) {
        coverItem = imageItem;
      } else if (zip.file(imageResolved.path)) {
        guideCoverPath = imageResolved.path;
        guideCoverMime = mimeFromExtension(imageResolved.path);
      }
      break;
    }
  }

  let cover: { mime: string; data: Uint8Array } | undefined;
  let coverZipPath: string | undefined;
  const coverPath = coverItem?.zipPath ?? guideCoverPath;
  const coverMime = coverItem?.mediaType ?? guideCoverMime;
  if (coverPath) {
    const coverZipFile = zip.file(coverPath);
    if (coverZipFile) {
      cover = {
        mime: coverMime || mimeFromExtension(coverPath),
        data: await coverZipFile.async('uint8array'),
      };
      coverZipPath = coverPath;
    }
  }
  if (!cover) warnings.push({ code: 'missing-cover' });

  const spineEl = findElements(opfDoc, 'spine')[0];
  const spineItems: ManifestItem[] = [];
  if (spineEl) {
    for (const itemref of findElements(spineEl, 'itemref')) {
      if (itemref.getAttribute('linear')?.toLowerCase() === 'no') continue;
      const idref = itemref.getAttribute('idref') || '';
      const item = manifestById.get(idref);
      if (item) spineItems.push(item);
    }
  }

  const nonNavSpineCount = spineItems.filter(item => !item.properties.includes('nav')).length;
  const hasManifestImages = [...manifestById.values()].some(
    item => item.mediaType.startsWith('image/') && item.zipPath !== coverZipPath,
  );
  emitProgress({ stage: 'reading', current: 0 }, 12);
  await maybeYield();

  const lines: string[] = [];
  const overrides: RubyOverride[] = [];
  const images: ImportedBookImage[] = [];
  const pendingImages: Array<{ id: string; mime: string; zipFile: JSZip.JSZipObject }> = [];
  const imageIdByPath = new Map<string, string>();
  const fileStartLine = new Map<string, number>();
  const elementStartLine = new Map<string, number>();
  const headingFallbackChapters: ImportedChapter[] = [];
  let textLineCount = 0;
  let hasVisualSpineItem = false;
  const imageSpines = new Set<string>();
  let ocrExpectedImageCount = 0;
  const textStageEnd = hasManifestImages ? 42 : 86;

  for (let spineIndex = 0; spineIndex < spineItems.length; spineIndex += 1) {
    throwIfAborted(options.signal);
    emitProgress(
      { stage: 'text', current: spineIndex + 1, total: spineItems.length },
      12 + ((spineIndex + 1) / Math.max(1, spineItems.length)) * (textStageEnd - 12),
    );
    await maybeYield();
    const spineItem = spineItems[spineIndex];
    // The generated navigation page only repeats the chapter list; reading it as story text is clutter.
    if (spineItem.properties.includes('nav')) continue;
    const xhtmlFile = zip.file(spineItem.zipPath);
    if (!xhtmlFile) continue;

    if (spineItem.mediaType.startsWith('image/') && spineItem.mediaType !== 'image/svg+xml') {
      hasVisualSpineItem = true;
      imageSpines.add(spineItem.zipPath);
      ocrExpectedImageCount += 1;
      if (coverZipPath && nonNavSpineCount > 1 && spineItem.zipPath === coverZipPath) {
        continue;
      }
      fileStartLine.set(spineItem.zipPath, lines.length);
      let imgId = imageIdByPath.get(spineItem.zipPath);
      if (!imgId) {
        imgId = `img-${pendingImages.length + 1}`;
        imageIdByPath.set(spineItem.zipPath, imgId);
        pendingImages.push({
          id: imgId,
          mime: spineItem.mediaType || mimeFromExtension(spineItem.zipPath),
          zipFile: xhtmlFile,
        });
      }
      lines.push(imageLine(imgId));
      continue;
    }

    const xhtmlSource = await readZipText(xhtmlFile);
    const doc = parseXhtml(xhtmlSource, parser);
    const body = findElements(doc, 'body')[0] || doc.documentElement;
    if (!body) continue;
    if (spineItem.properties.includes('svg') || spineItem.mediaType === 'image/svg+xml' || findElements(body, 'svg').length > 0) {
      hasVisualSpineItem = true;
    }

    const spineDir = dirname(spineItem.zipPath);
    for (const styleEl of findElements(doc, 'style')) {
      collectHiddenClasses(styleEl.textContent || '', hiddenClasses);
    }
    if (isLinkIndexPage(body, hiddenClasses)) continue;

    const spineEntries: SpineEntry[] = [];
    // Footnote bodies are collected here and appended after the chapter text instead of interrupting it.
    const deferredEntries: SpineEntry[] = [];
    let sink = spineEntries;
    const pendingAnchors: { id: string; entryIndex: number }[] = [];

    let rawLine = '';
    let rawRubies: RawRuby[] = [];
    let headingLevel = 0;

    const flushCurrentLine = () => {
      const finalized = finalizeTextLine(rawLine, rawRubies);
      rawLine = '';
      rawRubies = [];
      if (!finalized) return;
      sink.push({
        kind: 'text',
        line: finalized.line,
        overrides: finalized.overrides,
        ...(headingLevel ? { headingLevel } : {}),
      });
    };

    const recordIdIfPresent = (el: Element) => {
      const id = el.getAttribute('id')?.trim() || (localTag(el) === 'a' ? el.getAttribute('name')?.trim() : '');
      if (id && sink === spineEntries) {
        pendingAnchors.push({ id, entryIndex: spineEntries.length });
      }
    };

    const walk = (node: Node) => {
      if (node.nodeType === 3 || node.nodeType === 4) {
        rawLine += node.nodeValue || '';
        return;
      }
      if (node.nodeType !== 1) return;
      const el = node as Element;
      const tag = localTag(el);
      if (SKIP_TAGS.has(tag) || isHiddenElement(el, hiddenClasses)) return;

      const isBlock = BLOCK_TAGS.has(tag);
      const isHeading = HEADING_TAGS.has(tag);

      if (sink === spineEntries && /\b(?:footnote|endnote|rearnote|doc-footnote|doc-endnote)\b/.test(epubType(el))) {
        flushCurrentLine();
        sink = deferredEntries;
        for (const child of Array.from(el.childNodes)) walk(child);
        flushCurrentLine();
        sink = spineEntries;
        return;
      }

      if (isBlock) {
        flushCurrentLine();
      }

      recordIdIfPresent(el);

      if (tag === 'hr') {
        flushCurrentLine();
        sink.push({ kind: 'text', line: '---', overrides: [] });
        return;
      }

      if (tag === 'br') {
        flushCurrentLine();
        return;
      }

      if (tag === 'img' || tag === 'image') {
        const rawSrc =
          tag === 'img'
            ? el.getAttribute('src')
            : el.getAttribute('href') ||
              el.getAttribute('xlink:href') ||
              el.getAttributeNS('http://www.w3.org/1999/xlink', 'href');
        if (rawSrc) {
          const { path: imgZipPath } = resolveHref(spineDir, rawSrc);
          if (isInlineImage(el, imgZipPath)) {
            // Keep the sentence in one piece: a gaiji glyph becomes its alt text, or 〓 when it has none.
            const alt = collapseInlineString(el.getAttribute('alt') || '');
            if (alt && alt.length <= 4) rawLine += alt;
            else if (INLINE_IMAGE_HINT_RE.test(el.getAttribute('class') || '')) rawLine += '〓';
          } else if (zip.file(imgZipPath)) {
            flushCurrentLine();
            sink.push({ kind: 'image', zipPath: imgZipPath });
          }
        }
        return;
      }

      if (tag === 'ruby') {
        for (const { base, reading } of extractRubySegments(el)) {
          if (!base) continue;
          const hiraReading = katakanaToHiragana(reading);
          if (hiraReading && reading !== base && hiraReading !== base && !MARK_ONLY_READING_RE.test(hiraReading)) {
            rawRubies.push({
              rawStart: rawLine.length,
              surface: base,
              reading: hiraReading,
            });
          }
          rawLine += base;
        }
        return;
      }

      const previousHeadingLevel = headingLevel;
      if (isHeading) headingLevel = Math.min(3, Number(tag[1]) || 1);
      for (const child of Array.from(el.childNodes)) {
        walk(child);
      }
      if (isBlock) {
        flushCurrentLine();
      }
      headingLevel = previousHeadingLevel;
    };

    recordIdIfPresent(body);
    for (const child of Array.from(body.childNodes)) {
      walk(child);
    }
    flushCurrentLine();
    spineEntries.push(...deferredEntries);

    if (!spineEntries.some(entry => entry.kind === 'text') &&
        (findElements(body, 'img').length || findElements(body, 'image').length)) {
      imageSpines.add(spineItem.zipPath);
      ocrExpectedImageCount += Math.max(
        1,
        findElements(body, 'img').length + findElements(body, 'image').length,
      );
    }
    if (spineEntries.some(entry => entry.kind === 'image')) {
      hasVisualSpineItem = true;
    }

    if (
      coverZipPath &&
      nonNavSpineCount > 1 &&
      spineEntries.length === 1 &&
      spineEntries[0].kind === 'image' &&
      spineEntries[0].zipPath === coverZipPath
    ) {
      continue;
    }

    if (spineEntries.length === 0) continue;

    const spineStartLine = lines.length;
    fileStartLine.set(spineItem.zipPath, spineStartLine);

    const entryLineIndices: number[] = [];
    for (const entry of spineEntries) {
      entryLineIndices.push(lines.length);
      if (entry.kind === 'text') {
        if (entry.headingLevel) {
          headingFallbackChapters.push({
            title: entry.line,
            startLine: lines.length,
            level: Math.min(2, entry.headingLevel - 1),
          });
        }
        lines.push(entry.line);
        overrides.push(...entry.overrides);
        textLineCount += 1;
      } else {
        throwIfAborted(options.signal);
        let imgId = imageIdByPath.get(entry.zipPath);
        if (!imgId) {
          const imgZipFile = zip.file(entry.zipPath);
          if (!imgZipFile) continue;
          imgId = `img-${pendingImages.length + 1}`;
          imageIdByPath.set(entry.zipPath, imgId);
          const mime =
            manifestByPath.get(entry.zipPath)?.mediaType || mimeFromExtension(entry.zipPath);
          pendingImages.push({
            id: imgId,
            mime,
            zipFile: imgZipFile,
          });
        }
        lines.push(imageLine(imgId));
      }
    }

    for (const anchor of pendingAnchors) {
      const key = `${spineItem.zipPath}#${anchor.id}`;
      if (elementStartLine.has(key)) continue;
      if (anchor.entryIndex < entryLineIndices.length) {
        elementStartLine.set(key, entryLineIndices[anchor.entryIndex]);
      }
    }
  }

  if (textLineCount === 0 && pendingImages.length === 0 && !hasVisualSpineItem) {
    throw new ImportError('empty-book', 'EPUB has no reading text');
  }
  if (textLineCount === 0 && !fixedLayout) {
    warnings.push({ code: 'low-text' });
  }

  let willRunEpubOcr = false;
  if (imageSpines.size && typeof document !== 'undefined' && options.ocr !== 'off') {
    const { loadOcrSettings } = await import('./ocrSettings');
    willRunEpubOcr = options.ocr === 'force' || loadOcrSettings().autoOcrScannedPdf;
  }

  if (pendingImages.length > 0) {
    const imgStart = highWaterPercent;
    const imgEnd = willRunEpubOcr ? 54 : 88;
    emitProgress({ stage: 'images', current: 0, total: pendingImages.length }, imgStart + 1);
    await maybeYield();
    for (let i = 0; i < pendingImages.length; i += 1) {
      throwIfAborted(options.signal);
      const pending = pendingImages[i];
      images.push({
        id: pending.id,
        mime: pending.mime,
        data: await pending.zipFile.async('uint8array'),
      });
      emitProgress(
        { stage: 'images', current: i + 1, total: pendingImages.length },
        imgStart + ((i + 1) / pendingImages.length) * (imgEnd - imgStart),
      );
      await maybeYield();
    }
  }

  emitProgress({ stage: 'chapters', current: 1, total: 1 }, willRunEpubOcr ? 56 : 92);
  await maybeYield();
  const tocTargets = await extractTocTargets(zip, parser, manifestById, spineEl);
  const chapters: ImportedChapter[] = [];

  if (tocTargets.length > 0) {
    const seenLines = new Set<number>();
    const resolvedTargets: ImportedChapter[] = [];
    for (const target of tocTargets) {
      let startLine = target.fragment
        ? elementStartLine.get(`${target.zipPath}#${target.fragment}`)
        : fileStartLine.get(target.zipPath);
      if (startLine === undefined && target.fragment) {
        startLine = fileStartLine.get(target.zipPath);
      }
      if (startLine === undefined || seenLines.has(startLine)) continue;
      seenLines.add(startLine);
      resolvedTargets.push({ title: target.title, startLine, level: Math.min(2, target.level) });
    }
    resolvedTargets.sort((a, b) => a.startLine - b.startLine);
    chapters.push(...resolvedTargets);
  }
  if (chapters.length === 0 && headingFallbackChapters.length > 0) {
    const seenLines = new Set<number>();
    for (const chapter of headingFallbackChapters) {
      if (seenLines.has(chapter.startLine)) continue;
      seenLines.add(chapter.startLine);
      chapters.push(chapter);
    }
    if (chapters.length > 0) warnings.push({ code: 'auto-chapters', count: chapters.length });
  }

  const spineDirAttr = (spineEl?.getAttribute('page-progression-direction') || '').trim().toLowerCase();
  const defaultWritingMode: 'vertical' | undefined = spineDirAttr === 'rtl' ? 'vertical' : undefined;

  let ocrPages: ImportedBook['ocrPages'];
  if (willRunEpubOcr) {
    emitProgress({ stage: 'ocr', current: 0, total: imageSpines.size }, 58);
    await maybeYield(true);
    const { prepareEpubOcr } = await import('./epubOcr');
    const result = await prepareEpubOcr(
      data,
      imageSpines,
      {
        ...options,
        onProgress: progress => {
          const ratio = progress.total && progress.total > 0 ? progress.current / progress.total : 0;
          emitProgress(progress, 58 + ratio * 36);
        },
      },
      {
        expectedImages: Math.max(imageSpines.size, ocrExpectedImageCount),
        onFraction: (fraction, currentSpine, totalSpines) => {
          emitProgress({ stage: 'ocr', current: currentSpine, total: totalSpines }, 58 + fraction * 36);
        },
      },
    );
    ocrPages = result.pages;
    const recognized = ocrPages.filter(entry => entry.pageResult.boxes.length).length;
    if (recognized) warnings.push({ code: 'ocr-recognized', count: recognized });
    if (result.failed) warnings.push({ code: 'ocr-pages-failed', count: result.failed });
  }
  emitProgress({ stage: 'done', current: 1, total: 1 }, 96);
  return {
    title,
    author,
    ...(ocrPages?.length ? { ocrPages } : {}),
    text: lines.join('\n'),
    overrides,
    chapters,
    images,
    warnings,
    ...(description ? { description } : {}),
    ...(language ? { language } : {}),
    ...(publisher ? { publisher } : {}),
    ...(publishedAt ? { publishedAt } : {}),
    ...(series ? { series } : {}),
    ...(seriesIndex ? { seriesIndex } : {}),
    ...(identifier ? { identifier } : {}),
    ...(cover ? { cover } : {}),
    ...(defaultWritingMode ? { defaultWritingMode } : {}),
  };
}

interface TocTarget {
  title: string;
  zipPath: string;
  fragment: string;
  level: number;
}

async function extractTocTargets(
  zip: JSZip,
  parser: DomParserLike,
  manifestById: Map<string, ManifestItem>,
  spineEl: Element | undefined,
): Promise<TocTarget[]> {
  let navItem: ManifestItem | undefined;
  for (const item of manifestById.values()) {
    if (item.properties.includes('nav')) {
      navItem = item;
      break;
    }
  }

  if (navItem) {
    const navFile = zip.file(navItem.zipPath);
    if (navFile) {
      const navDoc = parseXhtml(await readZipText(navFile), parser);
      const navDir = dirname(navItem.zipPath);
      const navEls = findElements(navDoc, 'nav');
      const tocNav =
        navEls.find(el => {
          const epubType =
            el.getAttribute('epub:type') ||
            el.getAttributeNS('http://www.idpf.org/2007/ops', 'type') ||
            el.getAttribute('type') ||
            '';
          return epubType.split(/\s+/).includes('toc');
        }) || navEls[0];

      if (tocNav) {
        const targets: TocTarget[] = [];
        const pushAnchor = (aEl: Element, level: number) => {
          const href = aEl.getAttribute('href')?.trim() || '';
          const label = collapseInlineString(ownText(aEl, new Set()));
          if (!href || !label) return;
          const { path: zipPath, fragment } = resolveHref(navDir, href);
          if (!zipPath) return;
          targets.push({ title: label, zipPath, fragment, level: Math.min(2, level) });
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
        if (targets.length > 0) return targets;
      }
    }
  }

  const tocId = spineEl?.getAttribute('toc')?.trim() || '';
  let ncxItem = tocId ? manifestById.get(tocId) : undefined;
  if (!ncxItem) {
    for (const item of manifestById.values()) {
      if (item.mediaType === 'application/x-dtbncx+xml') {
        ncxItem = item;
        break;
      }
    }
  }

  if (ncxItem) {
    const ncxFile = zip.file(ncxItem.zipPath);
    if (ncxFile) {
      const ncxDoc = parseXml(await readZipText(ncxFile), parser);
      if (ncxDoc) {
        const ncxDir = dirname(ncxItem.zipPath);
        const targets: TocTarget[] = [];
        const collectNavPoints = (parent: Element, level: number) => {
          for (const navPoint of directChildren(parent, 'navPoint')) {
            const childEls = Array.from(navPoint.childNodes).filter(
              (n): n is Element => n.nodeType === 1,
            );
            const navLabel = childEls.find(el => localTag(el) === 'navlabel');
            const contentEl = childEls.find(el => localTag(el) === 'content');
            const textEl = navLabel ? findElements(navLabel, 'text')[0] : undefined;
            const label = collapseInlineString(textEl?.textContent || '');
            const src = contentEl?.getAttribute('src')?.trim() || '';
            if (label && src) {
              const { path: zipPath, fragment } = resolveHref(ncxDir, src);
              if (zipPath) targets.push({ title: label, zipPath, fragment, level: Math.min(2, level) });
            }
            collectNavPoints(navPoint, level + 1);
          }
        };
        const navMap = findElements(ncxDoc, 'navMap')[0] ?? ncxDoc.documentElement;
        if (navMap) collectNavPoints(navMap, 0);
        if (targets.length > 0) return targets;
      }
    }
  }

  return [];
}
