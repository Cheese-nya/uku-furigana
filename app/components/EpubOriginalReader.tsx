'use client';

import React, {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from 'react';
import { KANJI_REGEX, type ScriptLine } from '../utils/furigana';
import { OriginalPageOcr, type OriginalOcrSource } from './OriginalPageOcr';
import { throwIfAborted } from '../utils/importErrors';
import type { Translations } from '../utils/i18n';
import type { BookItem } from '../utils/libraryDatabase';
import type { ReaderPrefs } from '../utils/readerPreferences';
import type { ReaderTools } from '../utils/readingTools';
import { splitSentences } from '../utils/sentences';
import { needsTranslation } from '../utils/translation';
import {
  openEpubPackage,
  type EpubPackage,
  type EpubRenderedImage,
  type RenderedSpineDocument,
} from '../utils/epubPackage';
import {
  buildEpubSpineRanges,
  computeIframeScrollMetrics,
  computePrePaginatedScale,
  lineForSpineScroll,
  spineForLine,
  type EpubSpineRange,
} from '../utils/epubReaderUtils';

export interface EpubImageElementInfo extends EpubRenderedImage {
  element: Element;
  width: number;
  height: number;
}

export interface EpubSpineRenderContext {
  spineIndex: number;
  zipPath: string;
  layout: 'pre-paginated' | 'reflowable';
  doc: Document;
  iframeEl: HTMLIFrameElement;
  isImageOnly: boolean;
  images: EpubImageElementInfo[];
}

async function rasterizeEpubImage(image: EpubImageElementInfo, signal: AbortSignal): Promise<HTMLCanvasElement> {
  const img = new Image();
  const cancel = () => img.removeAttribute('src');
  signal.addEventListener('abort', cancel, { once: true });
  try {
    throwIfAborted(signal);
    img.src = image.blobUrl;
    await img.decode();
    throwIfAborted(signal);
    if (!img.naturalWidth || !img.naturalHeight) throw new Error('EPUB image has no intrinsic dimensions');
    const scale = Math.min(1, 1800 / Math.max(img.naturalWidth, img.naturalHeight));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Canvas 2D context unavailable for EPUB OCR');
    context.fillStyle = '#fff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(img, 0, 0, canvas.width, canvas.height);
    return canvas;
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}

export interface EpubOriginalReaderHandle {
  jumpToLine: (lineIndex: number, searchMatch?: { start: number; end: number }) => void;
  jumpToChapter: (chapterIndex: number) => void;
  jumpToOcrImage: (pageKey: string) => void;
  jumpToSpine: (spineIndex: number, fragment?: string) => void;
  turnPage: (direction: -1 | 1) => void;
  getSpineInfo: () => { spineIndex: number; spineCount: number };
}

export interface EpubOriginalReaderProps {
  book: BookItem;
  sourceBlob: Blob;
  prefs: ReaderPrefs;
  rubyType: 'hiragana' | 'katakana' | 'romaji';
  annotationRevision?: string;
  tools: ReaderTools | null;
  annotateText?: (text: string, signal?: AbortSignal) => Promise<ScriptLine[]>;
  initialLineIndex: number;
  hudVisible?: boolean;
  searchQuery?: string;
  onProgressChange: (info: {
    spineIndex: number;
    spineCount: number;
    chapterIndex: number;
    lineIndex: number;
    totalLines: number;
    percent: number;
    ranges: EpubSpineRange[];
  }) => void;
  onLookup: (text: string, offset: number, anchor: HTMLElement) => void;
  onTapCanvas: () => void;
  onToggleHud?: () => void;
  onKeyCommand?: (command: 'toc' | 'search' | 'bookmark' | 'escape') => void;
  onLoadFailed?: (reason: string) => void;
  onSwitchToReflow?: () => void;
  onSpineRendered?: (ctx: EpubSpineRenderContext) => void;
  renderImageOverlay?: (ctx: EpubSpineRenderContext) => React.ReactNode;
  t: Translations;
}

const SKIP_WALK_SELECTOR =
  'ruby, rt, rp, rb, rtc, code, pre, kbd, samp, script, style, noscript, textarea, input, select, svg, math, [data-uku-annotated], [data-uku-tr]';

const BLOCK_ANCESTOR_SELECTOR =
  'p, div, li, h1, h2, h3, h4, h5, h6, blockquote, dd, dt, td, th, figcaption, section, article, body';

const fill = (template: string, values: Record<string, string | number>) =>
  template.replace(/\{(\w+)\}/g, (_, key: string) => String(values[key] ?? ''));

function unwrapPreviousAnnotations(body: HTMLElement): void {
  const annotated = body.querySelectorAll('[data-uku-annotated="1"]');
  if (annotated.length === 0) return;
  annotated.forEach(span => {
    const parent = span.parentNode;
    if (!parent) return;
    const text = span.ownerDocument.createTextNode(extractPlainTextWithoutRt(span));
    parent.replaceChild(text, span);
    parent.normalize();
  });
}

function extractPlainTextWithoutRt(root: Node): string {
  if (root.nodeType === 3 || root.nodeType === 4) return root.nodeValue || '';
  if (root.nodeType !== 1) return '';
  const el = root as Element;
  const tag = el.tagName.toLowerCase();
  if (tag === 'rt' || tag === 'rp' || tag === 'script' || tag === 'style' || el.hasAttribute('data-uku-tr')) {
    return '';
  }
  let out = '';
  for (const child of Array.from(el.childNodes)) {
    out += extractPlainTextWithoutRt(child);
  }
  return out;
}

function collectBlockTextAndOffset(
  blockEl: HTMLElement,
  hitNode: Node,
  hitOffset: number,
): { text: string; offset: number } {
  const doc = blockEl.ownerDocument;
  const walker = doc.createTreeWalker(blockEl, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const parent = node.parentElement;
      if (!parent) return NodeFilter.FILTER_REJECT;
      if (parent.closest('rt, rp, script, style, [data-uku-tr]')) {
        return NodeFilter.FILTER_REJECT;
      }
      return NodeFilter.FILTER_ACCEPT;
    },
  });

  let text = '';
  let resolvedOffset = -1;
  let current: Node | null;
  while ((current = walker.nextNode())) {
    const val = current.nodeValue || '';
    if (current === hitNode) {
      resolvedOffset = text.length + Math.max(0, Math.min(val.length, hitOffset));
    }
    text += val;
  }

  if (resolvedOffset < 0 && hitNode.nodeType === 1) {
    // When hitNode is an element, count text before child index `hitOffset`
    const el = hitNode as Element;
    const targetChild = el.childNodes[hitOffset] ?? null;
    if (targetChild) {
      const range = doc.createRange();
      range.setStart(blockEl, 0);
      range.setEndBefore(targetChild);
      const frag = range.cloneContents();
      const tmp = doc.createElement('div');
      tmp.appendChild(frag);
      resolvedOffset = extractPlainTextWithoutRt(tmp).length;
    }
  }

  if (resolvedOffset < 0) resolvedOffset = 0;
  return { text, offset: Math.max(0, Math.min(Math.max(0, text.length - 1), resolvedOffset)) };
}

function highlightSearchInDocument(doc: Document, query: string): HTMLElement | null {
  doc.querySelectorAll('mark.uku-search-hit').forEach(mark => {
    const parent = mark.parentNode;
    if (!parent) return;
    parent.replaceChild(doc.createTextNode(mark.textContent || ''), mark);
    parent.normalize();
  });

  const q = query.trim();
  if (!q || !doc.body) return null;
  const lowerQ = q.toLowerCase();

  const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const parent = node.parentElement;
      if (!parent) return NodeFilter.FILTER_REJECT;
      if (parent.closest('rt, rp, script, style, [data-uku-tr]')) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    },
  });

  let firstMark: HTMLElement | null = null;
  const matches: Array<{ node: Text; start: number; len: number }> = [];
  let node: Node | null;
  while ((node = walker.nextNode())) {
    const textNode = node as Text;
    const value = textNode.nodeValue || '';
    const idx = value.toLowerCase().indexOf(lowerQ);
    if (idx >= 0) {
      matches.push({ node: textNode, start: idx, len: q.length });
      break;
    }
  }

  for (const m of matches) {
    const value = m.node.nodeValue || '';
    const before = value.slice(0, m.start);
    const hit = value.slice(m.start, m.start + m.len);
    const after = value.slice(m.start + m.len);
    const mark = doc.createElement('mark');
    mark.className = 'uku-search-hit';
    mark.textContent = hit;
    const frag = doc.createDocumentFragment();
    if (before) frag.appendChild(doc.createTextNode(before));
    frag.appendChild(mark);
    if (after) frag.appendChild(doc.createTextNode(after));
    m.node.parentNode?.replaceChild(frag, m.node);
    if (!firstMark) firstMark = mark;
  }

  return firstMark;
}

export const EpubOriginalReader = forwardRef<EpubOriginalReaderHandle, EpubOriginalReaderProps>(
  function EpubOriginalReader(
    {
      book,
      sourceBlob,
      prefs,
      rubyType,
      annotationRevision = '',
      tools,
      annotateText,
      initialLineIndex,
      hudVisible = true,
      searchQuery,
      onProgressChange,
      onLookup,
      onTapCanvas,
      onToggleHud,
      onKeyCommand,
      onLoadFailed,
      onSwitchToReflow,
      onSpineRendered,
      renderImageOverlay,
      t,
    },
    ref,
  ) {
    const [containerEl, setContainerEl] = useState<HTMLDivElement | null>(null);
    const iframeRef = useRef<HTMLIFrameElement | null>(null);
    const anchorProxyRef = useRef<HTMLDivElement | null>(null);

    const [pkg, setPkg] = useState<EpubPackage | null>(null);
    const [spineIndex, setSpineIndex] = useState(0);
    const [renderedDoc, setRenderedDoc] = useState<RenderedSpineDocument | null>(null);
    const [loadError, setLoadError] = useState('');
    const [containerSize, setContainerSize] = useState({ width: 800, height: 600 });
    const [spineContext, setSpineContext] = useState<EpubSpineRenderContext | null>(null);
    const [ocrControls, setOcrControls] = useState<HTMLDivElement | null>(null);
    const ocrSources = useMemo<OriginalOcrSource[]>(() => spineContext?.images.map(image => ({
      pageKey: `epub:${spineContext.zipPath}#${image.imageKey}`,
      rasterize: signal => rasterizeEpubImage(image, signal),
      image: { element: image.element, iframe: spineContext.iframeEl },
    })) ?? [], [spineContext]);
    const [loadedDocSeq, setLoadedDocSeq] = useState(0);
    const [fixedTranslations, setFixedTranslations] = useState<Array<{ source: string; translated?: string }>>([]);

    const pendingScrollRef = useRef<{ ratio?: number; fragment?: string; searchQuery?: string; ocrImage?: string } | null>(null);
    const activeLookupHitRef = useRef<HTMLElement | null>(null);
    const isVerticalRtlRef = useRef(false);
    const stylePrefsRef = useRef(prefs);
    stylePrefsRef.current = prefs;

    const onProgressChangeRef = useRef(onProgressChange);
    const onLoadFailedRef = useRef(onLoadFailed);
    const onLookupRef = useRef(onLookup);
    const onTapCanvasRef = useRef(onTapCanvas);
    const onToggleHudRef = useRef(onToggleHud);
    const onKeyCommandRef = useRef(onKeyCommand);
    const onSpineRenderedRef = useRef(onSpineRendered);
    useEffect(() => {
      onProgressChangeRef.current = onProgressChange;
      onLoadFailedRef.current = onLoadFailed;
      onLookupRef.current = onLookup;
      onTapCanvasRef.current = onTapCanvas;
      onToggleHudRef.current = onToggleHud;
      onKeyCommandRef.current = onKeyCommand;
      onSpineRenderedRef.current = onSpineRendered;
    });

    const totalLines = useMemo(
      () => Math.max(1, book.content.replace(/\r\n?/g, '\n').split('\n').length),
      [book.content],
    );
    const initNavRef = useRef({ chapters: book.chapters, initialLineIndex, totalLines });
    useEffect(() => {
      initNavRef.current = { chapters: book.chapters, initialLineIndex, totalLines };
    });

    const spineRanges = useMemo(
      () => (pkg ? buildEpubSpineRanges(pkg.spine, pkg.toc, book.chapters, totalLines) : []),
      [pkg, book.chapters, totalLines],
    );

    // Open EPUB package and dispose Blob URLs cleanly on unmount/book switch
    useEffect(() => {
      let cancelled = false;
      let openedPkg: EpubPackage | null = null;

      void openEpubPackage(sourceBlob)
        .then(nextPkg => {
          if (cancelled) {
            nextPkg.dispose();
            return;
          }
          openedPkg = nextPkg;
          if (nextPkg.spine.length === 0) {
            throw new Error(t.readerEpubLoadError);
          }
          const navInit = initNavRef.current;
          const initialRanges = buildEpubSpineRanges(
            nextPkg.spine,
            nextPkg.toc,
            navInit.chapters,
            navInit.totalLines,
          );
          const initialPos = spineForLine(initialRanges, navInit.initialLineIndex);
          pendingScrollRef.current = initialPos.scrollRatio > 0 ? { ratio: initialPos.scrollRatio } : null;
          setLoadError('');
          setSpineContext(null);
          setRenderedDoc(null);
          setSpineIndex(initialPos.spineIndex);
          setPkg(nextPkg);
        })
        .catch(err => {
          if (cancelled) return;
          const msg = err instanceof Error ? err.message : String(err);
          setLoadError(msg || t.readerEpubLoadError);
          onLoadFailedRef.current?.(msg || 'epub-load-error');
        });

      return () => {
        cancelled = true;
        if (openedPkg) openedPkg.dispose();
      };
    }, [sourceBlob, book.bookId, t.readerEpubLoadError]);

    // Measure container for pre-paginated scaling
    useEffect(() => {
      const el = containerEl;
      if (!el) return;
      const update = () => {
        const w = el.clientWidth;
        const h = el.clientHeight;
        if (w > 0 && h > 0) {
          setContainerSize(prev =>
            Math.abs(prev.width - w) > 2 || Math.abs(prev.height - h) > 2 ? { width: w, height: h } : prev,
          );
        }
      };
      update();
      if (typeof ResizeObserver === 'undefined') return;
      const ro = new ResizeObserver(update);
      ro.observe(el);
      return () => ro.disconnect();
    }, [containerEl]);

    // Render active spine item into srcDoc HTML5 string
    useEffect(() => {
      if (!pkg) return;
      let cancelled = false;
      setSpineContext(null);
      setFixedTranslations([]);

      const currentPrefs = stylePrefsRef.current;
      void pkg
        .renderSpineItem(spineIndex, {
          readerTheme: currentPrefs.readerTheme,
          showRuby: currentPrefs.showRuby,
        })
        .then(doc => {
          if (cancelled) return;
          setRenderedDoc(doc);
        })
        .catch(err => {
          if (cancelled) return;
          const msg = err instanceof Error ? err.message : String(err);
          setLoadError(msg || t.readerEpubLoadError);
          onLoadFailedRef.current?.(msg || 'epub-spine-error');
        });

      return () => {
        cancelled = true;
      };
    }, [pkg, spineIndex, t.readerEpubLoadError]);

    // Apply the reader theme and ruby preference without reloading srcDoc.
    useEffect(() => {
      const doc = iframeRef.current?.contentDocument;
      if (!doc?.documentElement || !renderedDoc) return;
      const root = doc.documentElement;
      if (prefs.readerTheme && prefs.readerTheme !== 'system') {
        root.dataset.ukuTheme = prefs.readerTheme;
      } else {
        delete root.dataset.ukuTheme;
      }
      root.dataset.ukuShowRuby = prefs.showRuby ? 'true' : 'false';
    }, [prefs.readerTheme, prefs.showRuby, renderedDoc]);

    const reportSpineProgress = useCallback(
      (ratio: number) => {
        if (!pkg) return;
        const mapped = lineForSpineScroll(spineRanges, spineIndex, ratio);
        const percent =
          totalLines > 1
            ? Math.round((mapped.lineIndex / (totalLines - 1)) * 100)
            : pkg.spine.length <= 1
              ? 100
              : Math.round((spineIndex / Math.max(1, pkg.spine.length - 1)) * 100);
        onProgressChangeRef.current({
          spineIndex,
          spineCount: pkg.spine.length,
          chapterIndex: mapped.chapterIndex,
          lineIndex: mapped.lineIndex,
          totalLines,
          percent,
          ranges: spineRanges,
        });
      },
      [pkg, spineRanges, spineIndex, totalLines],
    );

    const turnPageInIframe = useCallback(
      (direction: -1 | 1) => {
        if (!pkg) return;
        const doc = iframeRef.current?.contentDocument;
        const scroller = doc?.scrollingElement as HTMLElement | null;
        if (scroller && renderedDoc?.layout === 'reflowable') {
          const verticalRtl = isVerticalRtlRef.current;
          const metrics = computeIframeScrollMetrics({
            verticalRtl,
            scrollLeft: scroller.scrollLeft,
            scrollTop: scroller.scrollTop,
            scrollWidth: scroller.scrollWidth,
            scrollHeight: scroller.scrollHeight,
            clientWidth: scroller.clientWidth,
            clientHeight: scroller.clientHeight,
          });
          const viewportSpan = verticalRtl ? scroller.clientWidth : scroller.clientHeight;
          const atStart = metrics.position <= 2;
          const atEnd = metrics.position >= metrics.max - 2;
          if (direction === 1 && !atEnd) {
            const step = Math.max(120, viewportSpan * 0.9);
            if (verticalRtl) scroller.scrollLeft -= step;
            else scroller.scrollTop += step;
            return;
          }
          if (direction === -1 && !atStart) {
            const step = Math.max(120, viewportSpan * 0.9);
            if (verticalRtl) scroller.scrollLeft += step;
            else scroller.scrollTop -= step;
            return;
          }
        }
        const nextSpine = spineIndex + direction;
        if (nextSpine >= 0 && nextSpine < pkg.spine.length) {
          pendingScrollRef.current = { ratio: direction === -1 ? 1 : 0 };
          setSpineIndex(nextSpine);
        }
      },
      [pkg, spineIndex, renderedDoc?.layout],
    );

    const jumpToSpine = useCallback(
      (targetSpineIndex: number, fragment?: string) => {
        if (!pkg) return;
        const clamped = Math.max(0, Math.min(pkg.spine.length - 1, targetSpineIndex));
        if (clamped === spineIndex) {
          const doc = iframeRef.current?.contentDocument;
          if (doc && fragment) {
            doc.getElementById(fragment)?.scrollIntoView({ block: 'start' });
          } else if (doc?.scrollingElement) {
            doc.scrollingElement.scrollTop = 0;
            doc.scrollingElement.scrollLeft = 0;
          }
          return;
        }
        pendingScrollRef.current = fragment ? { fragment } : { ratio: 0 };
        setSpineIndex(clamped);
      },
      [pkg, spineIndex],
    );

    const jumpToLine = useCallback(
      (targetLineIndex: number, searchMatch?: { start: number; end: number }) => {
        if (!pkg) return;
        const pos = spineForLine(spineRanges, targetLineIndex);
        if (pos.spineIndex === spineIndex) {
          const doc = iframeRef.current?.contentDocument;
          if (doc) {
            if (searchMatch && searchQuery) {
              const mark = highlightSearchInDocument(doc, searchQuery);
              if (mark) {
                mark.scrollIntoView({ block: 'center' });
                return;
              }
            }
            const scroller = doc.scrollingElement as HTMLElement | null;
            if (scroller) {
              if (isVerticalRtlRef.current) {
                const max = Math.max(0, scroller.scrollWidth - scroller.clientWidth);
                scroller.scrollLeft = -Math.round(pos.scrollRatio * max);
              } else {
                const max = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
                scroller.scrollTop = Math.round(pos.scrollRatio * max);
              }
            }
          }
        } else {
          pendingScrollRef.current = {
            ratio: pos.scrollRatio,
            ...(searchMatch && searchQuery ? { searchQuery } : {}),
          };
          setSpineIndex(pos.spineIndex);
        }
      },
      [pkg, spineRanges, spineIndex, searchQuery],
    );

    const jumpToChapter = useCallback(
      (chapterIndex: number) => {
        if (!pkg) return;
        const tocTarget = pkg.toc[chapterIndex];
        if (tocTarget && tocTarget.spineIndex >= 0) {
          jumpToSpine(tocTarget.spineIndex, tocTarget.fragment);
          return;
        }
        const chap = book.chapters[chapterIndex];
        if (chap) {
          jumpToLine(chap.startLine);
        }
      },
      [pkg, book.chapters, jumpToSpine, jumpToLine],
    );

    const jumpToOcrImage = useCallback((pageKey: string) => {
      const match = /^epub:(.+)#(img-\d+)$/.exec(pageKey);
      if (!match || !pkg) return;
      const target = pkg.spine.findIndex(item => item.zipPath === match[1]);
      if (target < 0) return;
      if (target === spineIndex) {
        iframeRef.current?.contentDocument?.querySelector(`[data-uku-img-key="${match[2]}"]`)
          ?.scrollIntoView({ block: 'center', inline: 'center' });
      } else {
        pendingScrollRef.current = { ocrImage: match[2] };
        setSpineIndex(target);
      }
    }, [pkg, spineIndex]);

    useImperativeHandle(
      ref,
      () => ({
        jumpToLine,
        jumpToChapter,
        jumpToOcrImage,
        jumpToSpine,
        turnPage: turnPageInIframe,
        getSpineInfo: () => ({ spineIndex, spineCount: pkg?.spine.length ?? 0 }),
      }),
      [jumpToLine, jumpToChapter, jumpToOcrImage, jumpToSpine, turnPageInIframe, spineIndex, pkg?.spine.length],
    );

    // Annotate Japanese text nodes inside loaded iframe via TreeWalker (skipping existing <ruby>)
    const runIframeAnnotation = useCallback(
      (doc: Document, signal: AbortSignal) => {
        if (!annotateText || !doc.body) return;
        unwrapPreviousAnnotations(doc.body);

        const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
        const targets: Text[] = [];
        let node: Node | null;
        while ((node = walker.nextNode())) {
          const parent = node.parentElement;
          if (!parent) continue;
          if (parent.closest(SKIP_WALK_SELECTOR)) continue;
          const val = node.nodeValue || '';
          if (val.trim().length > 0 && KANJI_REGEX.test(val)) {
            targets.push(node as Text);
          }
        }
        if (targets.length === 0) return;

        const batchInput = targets.map(tNode => (tNode.nodeValue || '').replace(/\r?\n/g, ' ')).join('\n');
        void annotateText(batchInput, signal)
          .then(lines => {
            if (signal.aborted || iframeRef.current?.contentDocument !== doc) return;
            for (let i = 0; i < targets.length && i < lines.length; i += 1) {
              const textNode = targets[i];
              if (!textNode.isConnected) continue;
              const line = lines[i];
              if (!line || !line.tokens.some(tok => tok.hasKanji && tok.ruby)) continue;

              const source = textNode.data;
              const trimmed = source.trim();
              if (line.tokens.map(token => token.surface).join('') !== trimmed) continue;
              const parent = textNode.parentElement;
              const writingMode = parent ? doc.defaultView?.getComputedStyle(parent).writingMode : '';
              const vertical = writingMode?.startsWith('vertical-') || writingMode?.startsWith('sideways-');
              const span = doc.createElement('span');
              span.setAttribute('data-uku-annotated', '1');
              const start = source.length - source.trimStart().length;
              if (start) span.append(source.slice(0, start));
              for (const token of line.tokens) {
                if (token.hasKanji && token.ruby) {
                  const rubyEl = doc.createElement('ruby');
                  rubyEl.setAttribute('data-uku-tok', '1');
                  if (vertical) rubyEl.setAttribute('data-uku-vertical', '1');
                  rubyEl.appendChild(doc.createTextNode(token.surface));
                  const rtEl = doc.createElement('rt');
                  rtEl.textContent = token.ruby;
                  rubyEl.appendChild(rtEl);
                  span.appendChild(rubyEl);
                } else {
                  span.appendChild(doc.createTextNode(token.surface));
                }
              }
              const end = start + trimmed.length;
              if (end < source.length) span.append(source.slice(end));
              textNode.parentNode?.replaceChild(span, textNode);
            }
          })
          .catch(() => undefined);
      },
      [annotateText],
    );

    // Re-run DOM annotation after iframe onLoad and when rubyType or annotationRevision changes
    useEffect(() => {
      if (loadedDocSeq === 0) return;
      const doc = iframeRef.current?.contentDocument;
      if (!doc || !renderedDoc || !annotateText) return;
      const ctrl = new AbortController();
      runIframeAnnotation(doc, ctrl.signal);
      return () => ctrl.abort();
    }, [loadedDocSeq, rubyType, annotationRevision, renderedDoc, annotateText, runIframeAnnotation]);

    // Bilingual translation inside loaded iframe (or below pre-paginated frame)
    useEffect(() => {
      if (loadedDocSeq === 0) return;
      const doc = iframeRef.current?.contentDocument;
      if (!doc?.body || !renderedDoc) return;

      doc.querySelectorAll('[data-uku-tr="1"]').forEach(el => el.remove());

      if (!prefs.bilingual || !tools) {
        return;
      }

      const blockEls = Array.from(
        doc.body.querySelectorAll<HTMLElement>('p, h1, h2, h3, h4, h5, h6, li, blockquote, figcaption'),
      ).filter(el => !el.querySelector('p, h1, h2, h3, h4, h5, h6, li, blockquote'));

      const blockPairs: Array<{ el: HTMLElement; text: string }> = [];
      const uniqueSentences: string[] = [];
      const seen = new Set<string>();

      for (const el of blockEls) {
        const clean = extractPlainTextWithoutRt(el).trim();
        if (!clean || !needsTranslation(clean)) continue;
        blockPairs.push({ el, text: clean });
        for (const s of splitSentences(clean)) {
          const st = s.text.trim();
          if (st && needsTranslation(st) && !seen.has(st)) {
            seen.add(st);
            uniqueSentences.push(st);
          }
        }
      }

      if (uniqueSentences.length === 0) return;

      let cancelled = false;
      const ctrl = new AbortController();
      const applyToDoc = (map: Map<string, string>) => {
        if (cancelled || iframeRef.current?.contentDocument !== doc) return;
        if (renderedDoc.layout === 'pre-paginated') {
          setFixedTranslations(
            uniqueSentences.slice(0, 12).map(source => ({ source, translated: map.get(source) })),
          );
          return;
        }
        doc.querySelectorAll('[data-uku-tr="1"]').forEach(el => el.remove());
        for (const pair of blockPairs) {
          const parts = splitSentences(pair.text)
            .map(s => map.get(s.text.trim()))
            .filter(Boolean);
          if (parts.length === 0) continue;
          const trSpan = doc.createElement('span');
          trSpan.className = 'uku-tr';
          trSpan.setAttribute('data-uku-tr', '1');
          trSpan.textContent = parts.join(' ');
          pair.el.appendChild(trSpan);
        }
      };

      void tools
        .translate(
          book.bookId,
          uniqueSentences.slice(0, 40),
          {
            leading: Math.min(12, uniqueSentences.length),
            onPartial: partial => applyToDoc(partial),
          },
          ctrl.signal,
        )
        .then(full => applyToDoc(full))
        .catch(() => undefined);

      return () => {
        cancelled = true;
        ctrl.abort();
      };
    }, [loadedDocSeq, prefs.bilingual, tools, book.bookId, renderedDoc]);

    // Highlight active search query inside loaded document
    useEffect(() => {
      if (loadedDocSeq === 0) return;
      const doc = iframeRef.current?.contentDocument;
      if (!doc || !renderedDoc) return;
      highlightSearchInDocument(doc, searchQuery || '');
    }, [loadedDocSeq, searchQuery, renderedDoc]);

    // Attach iframe DOM listeners + initial scroll/M4 hook on iframe load
    const handleIframeLoad = useCallback(() => {
      const iframe = iframeRef.current;
      const doc = iframe?.contentDocument;
      if (!iframe || !doc || !renderedDoc || !pkg) return;

      const root = doc.documentElement;
      if (stylePrefsRef.current.readerTheme !== 'system') {
        root.dataset.ukuTheme = stylePrefsRef.current.readerTheme;
      } else {
        delete root.dataset.ukuTheme;
      }
      root.dataset.ukuShowRuby = stylePrefsRef.current.showRuby ? 'true' : 'false';

      const bodyStyle = doc.body ? doc.defaultView?.getComputedStyle(doc.body) : null;
      const rootStyle = doc.defaultView?.getComputedStyle(root);
      const wm = (bodyStyle?.writingMode || rootStyle?.writingMode || '').toLowerCase();
      isVerticalRtlRef.current =
        wm.includes('vertical-rl') || pkg.metadata.pageProgressionDirection === 'rtl';

      // Apply pending scroll (fragment, ratio, or search)
      const pending = pendingScrollRef.current;
      pendingScrollRef.current = null;
      if (pending?.ocrImage) {
        doc.querySelector(`[data-uku-img-key="${pending.ocrImage}"]`)?.scrollIntoView({ block: 'center', inline: 'center' });
      } else if (pending?.fragment) {
        const fragEl = doc.getElementById(pending.fragment);
        if (fragEl) fragEl.scrollIntoView({ block: 'start' });
      } else if (pending?.searchQuery) {
        const mark = highlightSearchInDocument(doc, pending.searchQuery);
        if (mark) mark.scrollIntoView({ block: 'center' });
      } else if (pending?.ratio !== undefined && doc.scrollingElement) {
        const scroller = doc.scrollingElement as HTMLElement;
        if (isVerticalRtlRef.current) {
          const max = Math.max(0, scroller.scrollWidth - scroller.clientWidth);
          scroller.scrollLeft = -Math.round(pending.ratio * max);
        } else {
          const max = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
          scroller.scrollTop = Math.round(pending.ratio * max);
        }
      }

      // Report initial spine progress
      const initialScroller = doc.scrollingElement as HTMLElement | null;
      const initialRatio = initialScroller
        ? computeIframeScrollMetrics({
            verticalRtl: isVerticalRtlRef.current,
            scrollLeft: initialScroller.scrollLeft,
            scrollTop: initialScroller.scrollTop,
            scrollWidth: initialScroller.scrollWidth,
            scrollHeight: initialScroller.scrollHeight,
            clientWidth: initialScroller.clientWidth,
            clientHeight: initialScroller.clientHeight,
          }).ratio
        : 0;
      reportSpineProgress(initialRatio);

      // Scroll listener
      let scrollRaf: number | null = null;
      const onDocScroll = () => {
        if (scrollRaf !== null) return;
        scrollRaf = requestAnimationFrame(() => {
          scrollRaf = null;
          const sc = doc.scrollingElement as HTMLElement | null;
          if (!sc) return;
          const m = computeIframeScrollMetrics({
            verticalRtl: isVerticalRtlRef.current,
            scrollLeft: sc.scrollLeft,
            scrollTop: sc.scrollTop,
            scrollWidth: sc.scrollWidth,
            scrollHeight: sc.scrollHeight,
            clientWidth: sc.clientWidth,
            clientHeight: sc.clientHeight,
          });
          reportSpineProgress(m.ratio);
        });
      };
      doc.addEventListener('scroll', onDocScroll, { passive: true });

      // Click listener: links, side-page-turn, tap-to-lookup, HUD toggle
      const onDocClick = (event: MouseEvent) => {
        if (doc.getSelection()?.toString()) return;
        const target = event.target as HTMLElement | null;
        if (!target) return;

        const link = target.closest<HTMLAnchorElement>('a[data-epub-zip]');
        if (link) {
          event.preventDefault();
          const zipPath = link.getAttribute('data-epub-zip') || '';
          const fragment = link.getAttribute('data-epub-fragment') || '';
          const targetIdx = pkg.findSpineIndexByPath(zipPath);
          if (targetIdx >= 0) {
            jumpToSpine(targetIdx, fragment);
          }
          return;
        }

        if (stylePrefsRef.current.sidePageTurn) {
          const w = doc.documentElement.clientWidth || iframe.clientWidth;
          const dir =
            event.clientX < 24
              ? isVerticalRtlRef.current
                ? 1
                : -1
              : event.clientX >= w - 24
                ? isVerticalRtlRef.current
                  ? -1
                  : 1
                : null;
          if (dir !== null) {
            turnPageInIframe(dir as -1 | 1);
            return;
          }
        }

        if (!target.closest('rt, rp, .uku-tr') && tools) {
          const docAny = doc as Document & {
            caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
          };
          const caret = docAny.caretPositionFromPoint?.(event.clientX, event.clientY);
          const caretRange = caret ? null : doc.caretRangeFromPoint?.(event.clientX, event.clientY);
          const hitNode = caret?.offsetNode ?? caretRange?.startContainer;
          const hitOffset = caret?.offset ?? caretRange?.startOffset ?? 0;

          const blockEl = target.closest<HTMLElement>(BLOCK_ANCESTOR_SELECTOR) || doc.body;
          if (hitNode && blockEl) {
            const { text, offset } = collectBlockTextAndOffset(blockEl, hitNode, hitOffset);
            const ch = text[offset] || text[Math.max(0, offset - 1)] || '';
            if (text.trim().length > 0 && ch.trim().length > 0) {
              // Measure rect in iframe coordinates and project onto parent anchorProxyRef
              let targetRect: DOMRect | null = null;
              const rubyEl = target.closest<HTMLElement>('ruby');
              if (rubyEl) {
                targetRect = rubyEl.getBoundingClientRect();
              } else if (hitNode.nodeType === 3) {
                try {
                  const r = doc.createRange();
                  const len = hitNode.nodeValue?.length ?? 0;
                  const s = Math.max(0, Math.min(len - 1, hitOffset));
                  const e = Math.min(len, s + 1);
                  if (e > s) {
                    r.setStart(hitNode, s);
                    r.setEnd(hitNode, e);
                    targetRect = r.getBoundingClientRect();
                  }
                } catch {
                  targetRect = null;
                }
              }
              if (!targetRect || (targetRect.width === 0 && targetRect.height === 0)) {
                targetRect = target.getBoundingClientRect();
              }

              const proxy = anchorProxyRef.current;
              if (proxy) {
                const frameRect = iframe.getBoundingClientRect();
                const sx = iframe.offsetWidth > 0 ? frameRect.width / iframe.offsetWidth : 1;
                const sy = iframe.offsetHeight > 0 ? frameRect.height / iframe.offsetHeight : 1;
                proxy.style.left = `${frameRect.left + targetRect.left * sx}px`;
                proxy.style.top = `${frameRect.top + targetRect.top * sy}px`;
                proxy.style.width = `${Math.max(1, targetRect.width * sx)}px`;
                proxy.style.height = `${Math.max(1, targetRect.height * sy)}px`;

                if (activeLookupHitRef.current) {
                  activeLookupHitRef.current.classList.remove('uku-lookup-hit');
                }
                const hitTarget = rubyEl || target;
                hitTarget.classList.add('uku-lookup-hit');
                activeLookupHitRef.current = hitTarget;

                onLookupRef.current(text, offset, proxy);
                return;
              }
            }
          }
        }

        if (onToggleHudRef.current) onToggleHudRef.current();
        else onTapCanvasRef.current();
      };
      doc.addEventListener('click', onDocClick);

      // Keyboard forwarding from iframe to reader navigation
      const onDocKeyDown = (event: KeyboardEvent) => {
        if (event.defaultPrevented) return;
        if (event.key === 'Escape') {
          onKeyCommandRef.current?.('escape');
          return;
        }
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') {
          event.preventDefault();
          onKeyCommandRef.current?.('search');
          return;
        }
        if (event.key === '/' && !event.ctrlKey && !event.metaKey) {
          event.preventDefault();
          onKeyCommandRef.current?.('search');
        } else if ((event.key === 'b' || event.key === 'B') && !event.ctrlKey && !event.metaKey) {
          event.preventDefault();
          onKeyCommandRef.current?.('bookmark');
        } else if ((event.key === 't' || event.key === 'T') && !event.ctrlKey && !event.metaKey) {
          event.preventDefault();
          onKeyCommandRef.current?.('toc');
        } else if (event.key === 'PageDown' || (event.key === ' ' && !event.shiftKey)) {
          event.preventDefault();
          turnPageInIframe(1);
        } else if (event.key === 'PageUp' || (event.key === ' ' && event.shiftKey)) {
          event.preventDefault();
          turnPageInIframe(-1);
        } else if (event.key === 'ArrowRight') {
          event.preventDefault();
          turnPageInIframe(isVerticalRtlRef.current ? -1 : 1);
        } else if (event.key === 'ArrowLeft') {
          event.preventDefault();
          turnPageInIframe(isVerticalRtlRef.current ? 1 : -1);
        }
      };
      doc.addEventListener('keydown', onDocKeyDown);

      // Emit M4 SpineRenderContext with decorative <=64px icon filtering
      const substantialImages: EpubImageElementInfo[] = [];
      for (const imgMeta of renderedDoc.images) {
        const el = doc.querySelector(`[data-uku-img-key="${imgMeta.imageKey}"]`);
        if (!el) continue;
        const rect = el.getBoundingClientRect();
        const htmlImg = el as HTMLImageElement;
        const natW = typeof htmlImg.naturalWidth === 'number' ? htmlImg.naturalWidth : 0;
        const natH = typeof htmlImg.naturalHeight === 'number' ? htmlImg.naturalHeight : 0;
        const effW = Math.max(rect.width, natW);
        const effH = Math.max(rect.height, natH);
        if ((effW > 0 && effW <= 64) || (effH > 0 && effH <= 64)) continue;
        substantialImages.push({
          ...imgMeta,
          element: el,
          width: effW,
          height: effH,
        });
      }

      const ctx: EpubSpineRenderContext = {
        spineIndex: renderedDoc.spineIndex,
        zipPath: renderedDoc.zipPath,
        layout: renderedDoc.layout,
        doc,
        iframeEl: iframe,
        isImageOnly: renderedDoc.isImageOnly,
        images: substantialImages,
      };
      setSpineContext(ctx);
      setLoadedDocSeq(seq => seq + 1);
      onSpineRenderedRef.current?.(ctx);
    }, [renderedDoc, pkg, tools, reportSpineProgress, jumpToSpine, turnPageInIframe]);

    const prePaginatedMetrics = useMemo(() => {
      if (!renderedDoc || renderedDoc.layout !== 'pre-paginated') return null;
      const pageW = renderedDoc.viewportWidth || 800;
      const pageH = renderedDoc.viewportHeight || 1200;
      const scale = computePrePaginatedScale({
        pageWidth: pageW,
        pageHeight: pageH,
        containerWidth: containerSize.width,
        containerHeight: containerSize.height,
      });
      return {
        pageW,
        pageH,
        scale,
        scaledW: Math.round(pageW * scale),
        scaledH: Math.round(pageH * scale),
      };
    }, [renderedDoc, containerSize.width, containerSize.height]);

    if (loadError) {
      return (
        <div data-testid="epub-original-reader" className="grid min-h-[50vh] place-items-center px-6 text-center">
          <p className="text-sm text-[var(--label-2)]">{loadError}</p>
        </div>
      );
    }

    if (!pkg || !renderedDoc || renderedDoc.spineIndex !== spineIndex) {
      return (
        <div data-testid="epub-original-reader" className="grid min-h-[50vh] place-items-center px-6 text-center">
          <p className="text-sm text-[var(--label-2)]">{t.readerLoadingOriginal}</p>
        </div>
      );
    }

    const imageOverlay = spineContext?.spineIndex === spineIndex && (
      <div className="pointer-events-none absolute inset-0 z-[4] overflow-hidden">
        <OriginalPageOcr key={`${book.bookId}:${spineIndex}`} bookId={book.bookId} sources={ocrSources}
          active automatic={spineContext.isImageOnly} controls={ocrControls} showRuby={prefs.showRuby}
          rubyType={rubyType} annotationRevision={annotationRevision} annotateText={annotateText}
          bilingual={prefs.bilingual} tools={tools} searchQuery={searchQuery} onLookup={onLookup} t={t} />
        {renderImageOverlay?.(spineContext)}
      </div>
    );

    return (
      <div
        ref={setContainerEl}
        data-testid="epub-original-reader"
        className="relative flex h-full min-h-0 w-full flex-1 flex-col items-center overflow-hidden"
      >
        {/* Fixed proxy anchor in parent document coordinates for LookupCard */}
        <div
          ref={anchorProxyRef}
          aria-hidden="true"
          className="pointer-events-none fixed z-0"
          style={{ left: 0, top: 0, width: 1, height: 1 }}
        />

        {/* Compact floating section & view controls */}
        <div
          data-testid="epub-reader-controls"
          className={`glass fixed right-3 top-3 z-30 flex max-w-[calc(100%-24px)] flex-wrap items-center justify-end gap-1 rounded-2xl px-2 py-1 text-xs transition-opacity duration-200 ${
            hudVisible ? 'opacity-100' : 'pointer-events-none opacity-0'
          }`}
          onClick={e => e.stopPropagation()}
        >
          {pkg.spine.length > 1 && (
            <>
              <button
                type="button"
                disabled={spineIndex <= 0}
                onClick={() => jumpToSpine(spineIndex - 1)}
                className="h-7 rounded-full px-2 font-medium text-[var(--label)] hover:bg-[var(--item-hover)] disabled:opacity-40"
              >
                {t.readerEpubPrevSpine}
              </button>
              <span className="px-1 tabular-nums text-[var(--label-2)]">
                {fill(t.readerEpubSpineOf, { current: spineIndex + 1, total: pkg.spine.length })}
              </span>
              <button
                type="button"
                disabled={spineIndex + 1 >= pkg.spine.length}
                onClick={() => jumpToSpine(spineIndex + 1)}
                className="h-7 rounded-full px-2 font-medium text-[var(--label)] hover:bg-[var(--item-hover)] disabled:opacity-40"
              >
                {t.readerEpubNextSpine}
              </button>
            </>
          )}
          <div ref={setOcrControls} />
          {onSwitchToReflow && (
            <button
              type="button"
              data-testid="reader-switch-reflow-btn"
              onClick={onSwitchToReflow}
              className="h-7 rounded-full px-2 font-medium text-[var(--label-2)] hover:bg-[var(--item-hover)] hover:text-[var(--label)]"
            >
              {t.readerReflowView}
            </button>
          )}
        </div>

        <div className="uku-epub-frame-wrap pt-12 pb-[88px]">
          {prePaginatedMetrics ? (
            <div className="flex min-h-0 flex-1 flex-col items-center justify-center overflow-auto p-2">
              <div
                className="relative shrink-0 overflow-hidden rounded-md shadow-[var(--card-shadow)]"
                style={{
                  width: prePaginatedMetrics.scaledW,
                  height: prePaginatedMetrics.scaledH,
                }}
              >
                <iframe
                  ref={iframeRef}
                  key={`${book.bookId}:${spineIndex}`}
                  sandbox="allow-same-origin"
                  srcDoc={renderedDoc.html}
                  title={book.title}
                  onLoad={handleIframeLoad}
                  className="border-0 bg-transparent"
                  style={{
                    width: prePaginatedMetrics.pageW,
                    height: prePaginatedMetrics.pageH,
                    transform: `scale(${prePaginatedMetrics.scale})`,
                    transformOrigin: 'top left',
                  }}
                />
                {imageOverlay}
              </div>
              {prefs.bilingual && fixedTranslations.length > 0 && (
                <div
                  className="mt-3 max-h-36 w-full overflow-y-auto rounded-xl bg-[var(--surface)] px-3 py-2 text-xs shadow-[var(--card-shadow)]"
                  style={{ maxWidth: prePaginatedMetrics.scaledW }}
                >
                  {fixedTranslations.map((item, idx) => (
                    <p key={idx} className="mb-1 last:mb-0 text-[var(--label)]">
                      {item.translated || item.source}
                    </p>
                  ))}
                </div>
              )}
            </div>
          ) : (
            <div className="relative h-full min-h-0 w-full max-w-[920px] flex-1">
              <iframe
                ref={iframeRef}
                key={`${book.bookId}:${spineIndex}`}
                sandbox="allow-same-origin"
                srcDoc={renderedDoc.html}
                title={book.title}
                onLoad={handleIframeLoad}
                className="uku-epub-iframe"
              />
              {imageOverlay}
            </div>
          )}
        </div>
      </div>
    );
  },
);
