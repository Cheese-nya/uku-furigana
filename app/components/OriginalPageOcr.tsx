'use client';

import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import type { RubyType, ScriptLine, Token } from '../utils/furigana';
import type { Translations } from '../utils/i18n';
import { logEvent } from '../utils/appLog';
import { loadBookOcrPage, saveBookOcrPage } from '../utils/ocrCacheStore';
import { deduplicateOcrLines, detectPageWritingMode, filterRubyBoxes, orderReadingBoxes } from '../utils/ocrLayout';
import { attachOcrGlyphLayout, recognizeCanvas } from '../utils/ocrService';
import { approximateOcrGlyphEdges, OCR_GLYPH_LAYOUT_VERSION } from '../utils/ocrGlyphLayout';
import { loadOcrSettings } from '../utils/ocrSettings';
import type { OcrPageResult } from '../utils/ocrTypes';
import type { ReaderTools } from '../utils/readingTools';
import { needsTranslation } from '../utils/translation';

export interface OriginalOcrSource {
  pageKey: string;
  rasterize: (signal: AbortSignal) => Promise<HTMLCanvasElement>;
  image?: { element: Element; iframe: HTMLIFrameElement };
}

interface OriginalPageOcrProps {
  bookId: string;
  sources: OriginalOcrSource[];
  active: boolean;
  automatic: boolean;
  controls: HTMLElement | null;
  showRuby: boolean;
  rubyType: RubyType;
  annotationRevision: string;
  annotateText?: (text: string, signal?: AbortSignal) => Promise<ScriptLine[]>;
  searchQuery?: string;
  bilingual: boolean;
  tools: ReaderTools | null;
  onLookup: (text: string, offset: number, anchor: HTMLElement) => void;
  t: Translations;
}

function pageBoxes(result: OcrPageResult, filterRuby: boolean) {
  if (result.pageWidth <= 0 || result.pageHeight <= 0) return [];
  const valid = result.boxes.filter(box => box && typeof box.text === 'string' &&
    [box.x, box.y, box.width, box.height].every(Number.isFinite) && box.width > 0 && box.height > 0);
  const vertical = detectPageWritingMode(valid);
  return orderReadingBoxes(deduplicateOcrLines(filterRubyBoxes(valid, vertical, filterRuby)), vertical);
}

function OcrTextLayer({ result, image, filterRuby, showRuby, rubyType, annotationRevision, annotateText, searchQuery, onLookup }:
  Pick<OriginalPageOcrProps, 'showRuby' | 'rubyType' | 'annotationRevision' | 'annotateText' | 'searchQuery' | 'onLookup'> & {
    result: OcrPageResult;
    image?: OriginalOcrSource['image'];
    filterRuby: boolean;
  }) {
  const layerRef = useRef<HTMLDivElement>(null);
  const boxes = useMemo(() => pageBoxes(result, filterRuby), [result, filterRuby]);
  const [annotation, setAnnotation] = useState<{ boxes: typeof boxes; key: string; lines: ScriptLine[] } | null>(null);
  const annotationKey = `${rubyType}:${annotationRevision}`;

  useEffect(() => {
    if (!annotateText || !showRuby || !boxes.length) return;
    const controller = new AbortController();
    void annotateText(boxes.map(box => box.text.trim().replace(/\s*[\r\n]+\s*/g, ' ')).join('\n'), controller.signal)
      .then(lines => {
        if (!controller.signal.aborted) setAnnotation({ boxes, key: annotationKey, lines });
      }).catch(() => undefined);
    return () => controller.abort();
  }, [annotateText, showRuby, boxes, annotationKey]);

  useEffect(() => {
    const layer = layerRef.current;
    if (!layer) return;
    if (!image) {
      const resize = new ResizeObserver(([entry]) => {
        layer.style.setProperty('--ocr-width', `${entry.contentRect.width}px`);
        layer.style.setProperty('--ocr-height', `${entry.contentRect.height}px`);
      });
      resize.observe(layer);
      return () => resize.disconnect();
    }
    const { element, iframe } = image;
    const doc = element.ownerDocument;
    let frame = 0;
    let disposed = false;
    const update = () => {
      const rect = element.getBoundingClientRect();
      const frameRect = iframe.getBoundingClientRect();
      const scaleX = frameRect.width / Math.max(1, iframe.offsetWidth);
      const scaleY = frameRect.height / Math.max(1, iframe.offsetHeight);
      let { width, height, left, top } = rect;
      const style = doc.defaultView?.getComputedStyle(element);
      const fit = style?.objectFit;
      if (element.localName === 'img' && (fit === 'contain' || fit === 'cover' || fit === 'scale-down' || fit === 'none')) {
        const img = element as HTMLImageElement;
        const fitScale = fit === 'cover' ? Math.max(width / img.naturalWidth, height / img.naturalHeight)
          : Math.min(width / img.naturalWidth, height / img.naturalHeight);
        const scale = fit === 'none' ? 1 : fit === 'scale-down' ? Math.min(1, fitScale) : fitScale;
        if (img.naturalWidth && img.naturalHeight) {
          const fittedWidth = img.naturalWidth * scale;
          const fittedHeight = img.naturalHeight * scale;
          const [x, y] = (style?.objectPosition ?? '50% 50%').split(' ');
          const position = (value: string, space: number) => value.endsWith('px') ? parseFloat(value)
            : value.endsWith('%') ? space * parseFloat(value) / 100 : space / 2;
          left += position(x, width - fittedWidth);
          top += position(y, height - fittedHeight);
          width = fittedWidth;
          height = fittedHeight;
        }
      }
      layer.style.setProperty('--ocr-width', `${width * scaleX}px`);
      layer.style.setProperty('--ocr-height', `${height * scaleY}px`);
      Object.assign(layer.style, {
        inset: 'auto', left: `${left * scaleX}px`, top: `${top * scaleY}px`,
        width: `${width * scaleX}px`, height: `${height * scaleY}px`,
        visibility: rect.width > 0 && rect.height > 0 ? 'visible' : 'hidden',
        clipPath: `inset(${Math.max(0, rect.top - top) * scaleY}px ${Math.max(0, left + width - rect.right) * scaleX}px ${Math.max(0, top + height - rect.bottom) * scaleY}px ${Math.max(0, rect.left - left) * scaleX}px)`,
      });
    };
    const schedule = () => {
      if (disposed) return;
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(update);
    };
    const resize = new ResizeObserver(schedule);
    resize.observe(element);
    resize.observe(iframe);
    const parent = iframe.parentElement;
    if (parent) resize.observe(parent);
    if (doc.body) resize.observe(doc.body);
    doc.addEventListener('scroll', schedule, true);
    doc.addEventListener('load', schedule, true);
    void doc.fonts?.ready.then(schedule);
    update();
    return () => {
      disposed = true;
      cancelAnimationFrame(frame);
      resize.disconnect();
      doc.removeEventListener('scroll', schedule, true);
      doc.removeEventListener('load', schedule, true);
    };
  }, [image]);

  const query = searchQuery?.trim().toLowerCase();
  const lines = annotation?.boxes === boxes && annotation.key === annotationKey ? annotation.lines : null;
  return (
    <div ref={layerRef} className="uku-ocr-text-layer" data-testid="original-ocr-overlay">
      {boxes.map((box, index) => {
        const text = box.text.trim();
        const tokens: Pick<Token, 'surface' | 'ruby'>[] = lines?.[index]?.tokens ?? [{ surface: text }];
        const matchingTokens = tokens.map(token => token.surface).join('') === text ? tokens : [{ surface: text }];
        const glyphs = Array.from(text);
        const glyphCount = glyphs.length;
        const storedEdges = box.glyphEdges;
        const edges = Array.isArray(storedEdges) && storedEdges.length === glyphCount + 1 &&
          storedEdges.every((edge, i) => Number.isFinite(edge) && edge >= 0 && edge <= 1 && (i === 0 || edge > storedEdges[i - 1]))
          ? storedEdges : approximateOcrGlyphEdges(text, box.vertical);
        let glyphIndex = 0;
        const positioned = matchingTokens.filter(token => token.surface).map(token => {
          const size = Array.from(token.surface).length;
          const start = edges[glyphIndex];
          glyphIndex += size;
          const end = edges[glyphIndex];
          return { token, start, end, center: (start + end) / 2 };
        });
        const annotated = positioned.filter(({ token }) => token.ruby);
        const rubyRooms = new Map(annotated.map((item, i) => {
          const previous = annotated[i - 1];
          const next = annotated[i + 1];
          const gap = Math.min(previous ? item.center - previous.center : Infinity, next ? next.center - item.center : Infinity);
          return [item, Math.min(item.end - item.start + 0.15, gap * 0.92)];
        }));
        return (
          <div key={index} data-testid="original-ocr-box" data-vertical={box.vertical || undefined}
            className={`uku-ocr-box${box.vertical ? ' uku-ocr-box-vertical' : ''}${query && text.toLowerCase().includes(query) ? ' uku-ocr-search-hit' : ''}`}
            onClick={event => {
              event.stopPropagation();
              if (window.getSelection()?.isCollapsed === false) return;
              const rect = event.currentTarget.getBoundingClientRect();
              const fraction = box.vertical ? (event.clientY - rect.top) / rect.height : (event.clientX - rect.left) / rect.width;
              const next = edges.findIndex(edge => edge > fraction);
              let at = next < 0 ? glyphCount - 1 : Math.max(0, next - 1);
              if (/\s/u.test(glyphs[at])) {
                const following = glyphs.findIndex((glyph, index) => index > at && !/\s/u.test(glyph));
                if (following !== -1) at = following;
              }
              const target = event.target instanceof Element ? event.target.closest<HTMLElement>('.uku-ocr-token') : null;
              onLookup(text, glyphs.slice(0, at).join('').length, target ?? event.currentTarget);
            }}
            style={{
              left: `${box.x / result.pageWidth * 100}%`, top: `${box.y / result.pageHeight * 100}%`,
              width: `${box.width / result.pageWidth * 100}%`, height: `${box.height / result.pageHeight * 100}%`,
              writingMode: box.vertical ? 'vertical-rl' : 'horizontal-tb',
              fontSize: box.vertical
                ? `calc(var(--ocr-width, 500px) * ${box.width / result.pageWidth * 0.9})`
                : `min(calc(var(--ocr-height, 500px) * ${box.height / result.pageHeight * 0.9}), calc(var(--ocr-width, 500px) * ${box.width / result.pageWidth / Math.max(1, Array.from(text).length)}))`,
            }}>
            {positioned.map((item, tokenIndex) => {
              const { token, start, end } = item;
              const axis = box.vertical ? 'height' : 'width';
              const inlineRatio = box.vertical ? box.height / result.pageHeight : box.width / result.pageWidth;
              const rubyWidth = (rubyRooms.get(item) ?? 0) * inlineRatio;
              const readingSize = token.ruby ? Array.from(token.ruby).length : 1;
              const style = {
                insetInlineStart: `${start * 100}%`,
                inlineSize: `${(end - start) * 100}%`,
                '--ocr-reading-room': `calc(var(--ocr-${axis}, 500px) * ${rubyWidth / readingSize})`,
              } as CSSProperties;
              return (
                <span key={tokenIndex} className="uku-ocr-token" style={style}>
                  {showRuby && token.ruby ? <ruby>{token.surface}<rt>{token.ruby}</rt></ruby> : token.surface}
                </span>
              );
            })}
          </div>
        );
      })}
    </div>
  );
}

export function OriginalPageOcr({ bookId, sources, active, automatic, controls, showRuby, rubyType,
  annotationRevision, annotateText, searchQuery, bilingual, tools, onLookup, t }: OriginalPageOcrProps) {
  const [settings] = useState(loadOcrSettings);
  const [pages, setPages] = useState<Record<string, OcrPageResult>>({});
  const [status, setStatus] = useState<'running' | 'failed' | 'empty' | null>(null);
  const [translations, setTranslations] = useState<Map<string, string> | null>(null);
  const controllerRef = useRef<AbortController | null>(null);

  const recognize = useCallback(async (refresh: boolean, controller: AbortController) => {
    const { signal } = controller;
    let failures = 0;
    let foundText = false;
    for (const source of sources) {
      if (signal.aborted) return;
      let result = refresh ? null : await loadBookOcrPage(bookId, source.pageKey).catch(() => null);
      if (signal.aborted) return;
      if (result?.boxes.length && result.glyphLayoutVersion !== OCR_GLYPH_LAYOUT_VERSION) {
        let canvas: HTMLCanvasElement | undefined;
        try {
          canvas = await source.rasterize(signal);
          if (!signal.aborted) result = attachOcrGlyphLayout(result, canvas);
        } catch {
          // Cached text remains usable when the older source cannot be rasterized again.
        } finally {
          if (canvas) canvas.width = canvas.height = 0;
        }
      }
      if (signal.aborted) return;
      if (!result && (refresh || (automatic && settings.autoOcrScannedPdf))) {
        setStatus('running');
        let canvas: HTMLCanvasElement | undefined;
        try {
          canvas = await source.rasterize(signal);
          result = await recognizeCanvas(canvas, { signal, engine: settings.engine, filterRuby: settings.filterRuby });
          if (signal.aborted) return;
          await saveBookOcrPage(bookId, source.pageKey, result).catch(error => {
            logEvent('warn', 'ocr', `Could not cache reader OCR: ${String(error)}`);
          });
        } catch (error) {
          if (signal.aborted) return;
          logEvent('warn', 'ocr', `Reader OCR failed: ${String(error)}`);
          failures += 1;
        } finally {
          if (canvas) canvas.width = canvas.height = 0;
        }
      }
      if (signal.aborted) return;
      if (result) {
        foundText ||= pageBoxes(result, settings.filterRuby).length > 0;
        const recognized = result;
        setPages(previous => ({ ...previous, [source.pageKey]: recognized }));
      }
    }
    if (signal.aborted) return;
    controllerRef.current = null;
    setStatus(failures ? 'failed' : (refresh || (automatic && settings.autoOcrScannedPdf)) && !foundText ? 'empty' : null);
  }, [sources, bookId, automatic, settings]);

  useEffect(() => {
    if (!active || !sources.length) return;
    const controller = new AbortController();
    controllerRef.current = controller;
    queueMicrotask(() => { void recognize(false, controller); });
    return () => {
      controllerRef.current?.abort();
      controllerRef.current = null;
    };
  }, [active, sources, recognize]);

  const texts = useMemo(() => sources.flatMap(({ pageKey }) => pages[pageKey]
    ? pageBoxes(pages[pageKey], settings.filterRuby).map(box => box.text.trim()).filter(needsTranslation)
    : []), [sources, pages, settings.filterRuby]);
  useEffect(() => {
    if (!active || !bilingual || !tools || !texts.length) return;
    const controller = new AbortController();
    void tools.translate(bookId, [...new Set(texts)], undefined, controller.signal)
      .then(values => { if (!controller.signal.aborted) setTranslations(values); }).catch(() => undefined);
    return () => controller.abort();
  }, [active, bilingual, bookId, texts, tools]);

  const busy = status === 'running' && active;
  const handleAction = () => {
    controllerRef.current?.abort();
    if (busy) {
      controllerRef.current = null;
      setStatus(null);
    } else {
      const controller = new AbortController();
      controllerRef.current = controller;
      void recognize(true, controller);
    }
  };

  return <>
    {active && controls && sources.length > 0 && createPortal(
      <div className="relative">
        <button type="button" data-testid="reader-ocr-page"
          data-page-key={sources.length === 1 ? sources[0].pageKey : undefined} aria-busy={busy}
          onClick={event => { event.stopPropagation(); handleAction(); }}
          aria-label={busy ? t.readerOcrCancel : t.readerOcrPageAction}
          className="h-7 rounded-full px-2 font-medium text-[var(--label)] hover:bg-[var(--item-hover)]">
          {busy ? t.cancel : t.readerOcrPageAction}
        </button>
        {status && <span role="status" data-testid="reader-ocr-status"
          className="glass glass-solid absolute right-0 top-full mt-2 w-max max-w-[min(15rem,calc(100vw-24px))] rounded-xl px-3 py-2 text-[var(--label)]">
          {status === 'running' ? t.readerOcrRunning : status === 'empty' ? t.readerOcrEmpty : t.importPreviewErrorOcrFailed}
        </span>}
      </div>, controls,
    )}
    {sources.map(source => pages[source.pageKey] && <OcrTextLayer key={source.pageKey}
      result={pages[source.pageKey]} image={source.image} filterRuby={settings.filterRuby}
      showRuby={showRuby} rubyType={rubyType} annotationRevision={annotationRevision} annotateText={annotateText}
      searchQuery={searchQuery} onLookup={onLookup} />)}
    {active && bilingual && translations && translations.size > 0 && <div
      className="glass glass-solid pointer-events-auto absolute inset-x-2 bottom-2 z-[5] max-h-28 overflow-auto rounded-xl px-3 py-2 text-xs text-[var(--label)]">
      {[...new Set(texts)].map(text => translations.get(text) && <p key={text}>{translations.get(text)}</p>)}
    </div>}
  </>;
}
