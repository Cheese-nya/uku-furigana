'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { getPlatform } from '../utils/appInfo';
import { logEvent } from '../utils/appLog';
import type { RubyType, ScriptLine } from '../utils/furigana';
import type { Translations } from '../utils/i18n';
import { projectOcrReadingsWithHints, ocrAnnotationParagraphs, type ProjectedOcrWord } from '../utils/ocrAnnotation';
import { loadBookOcrPage, saveBookOcrPage } from '../utils/ocrCacheStore';
import { lineGeometryFor, OCR_GLYPH_LAYOUT_VERSION } from '../utils/ocrGlyphLayout';
import {
  deduplicateOcrLines,
  detectPageWritingMode,
  extractGeometricRubyBoxes,
  filterRubyBoxes,
  orderReadingBoxes,
} from '../utils/ocrLayout';
import { glyphOffsetAt, layoutOcrReadings, ocrLookupContext, type OcrRubyWord } from '../utils/ocrPagePlacement';
import { associatePrintedRubies } from '../utils/ocrPrintedRuby';
import { attachOcrGlyphLayout, recognizeCanvas, refineReaderOcrLayout } from '../utils/ocrService';
import { loadOcrSettings, watchOcrSettings } from '../utils/ocrSettings';
import type { OcrPageResult, OcrPrintedRubyBox, OcrRawBox } from '../utils/ocrTypes';
import { getPrecisionModelStatus } from '../utils/precisionModelClient';
import { PRECISION_LAYOUT_VERSION } from '../utils/precisionModelSpec';
import type { ReaderTools } from '../utils/readingTools';
import { needsTranslation } from '../utils/translation';

export interface OcrLookupReadingHint {
  surface: string;
  reading: string;
}

export interface OriginalOcrSource {
  pageKey: string;
  rasterize: (signal: AbortSignal) => Promise<HTMLCanvasElement>;
  image?: { element: Element; iframe: HTMLIFrameElement };
}

type OcrLineFilter = (line: OcrRawBox, page: OcrPageResult) => OcrRawBox[];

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
  filterOcrLine?: OcrLineFilter;
  bilingual: boolean;
  tools: ReaderTools | null;
  onLookup: (
    text: string,
    offset: number,
    anchor: HTMLElement,
    source: 'ocr',
    readingHint?: OcrLookupReadingHint,
  ) => void;
  t: Translations;
}

function pageBoxes(result: OcrPageResult, filterRuby: boolean) {
  if (result.pageWidth <= 0 || result.pageHeight <= 0) return [];
  const valid = result.boxes.filter(box =>
    box &&
    typeof box.text === 'string' &&
    [box.x, box.y, box.width, box.height].every(Number.isFinite) &&
    box.width > 0 &&
    box.height > 0,
  );
  const vertical = detectPageWritingMode(valid);
  return orderReadingBoxes(deduplicateOcrLines(filterRubyBoxes(valid, vertical, filterRuby)), vertical);
}

function collectPrintedRubies(result: OcrPageResult): OcrPrintedRubyBox[] {
  const base = result.printedRubies ? [...result.printedRubies] : [];
  const vertical = detectPageWritingMode(result.boxes);
  for (const cand of extractGeometricRubyBoxes(result.boxes, vertical)) {
    const dup = base.some(item => {
      const ix = Math.max(0, Math.min(item.x + item.width, cand.x + cand.width) - Math.max(item.x, cand.x));
      const iy = Math.max(0, Math.min(item.y + item.height, cand.y + cand.height) - Math.max(item.y, cand.y));
      const inter = ix * iy;
      const union = item.width * item.height + cand.width * cand.height - inter;
      return union > 0 && inter / union >= 0.4;
    });
    if (!dup) base.push(cand);
  }
  return base;
}

function OcrPrecisionTask({ source, result, onResult }: {
  source: OriginalOcrSource;
  result: OcrPageResult;
  onResult: (pageKey: string, previous: OcrPageResult, result: OcrPageResult) => void;
}) {
  useEffect(() => {
    let controller: AbortController | null = null;
    let finished = false;
    const start = () => {
      if (controller || finished) return;
      const job = new AbortController();
      controller = job;
      const { signal } = job;
      void (async () => {
        let canvas: HTMLCanvasElement | undefined;
        try {
          canvas = await source.rasterize(signal);
          const refined = await refineReaderOcrLayout(result, canvas, signal);
          if (!signal.aborted && refined !== result) onResult(source.pageKey, result, refined);
        } catch (error) {
          if (!signal.aborted) logEvent('warn', 'ocr', `Reader OCR precision failed: ${String(error)}`);
        } finally {
          if (canvas) canvas.width = canvas.height = 0;
          if (!signal.aborted) finished = true;
        }
      })();
    };
    const stop = () => {
      controller?.abort();
      controller = null;
    };
    if (!source.image) {
      start();
      return stop;
    }
    // An implicit viewport root clips the image through its iframe and scrolling ancestors.
    const observer = new IntersectionObserver(entries => {
      if (entries.at(-1)?.isIntersecting) start();
      else stop();
    });
    observer.observe(source.image.element);
    return () => {
      observer.disconnect();
      stop();
    };
  }, [source, result, onResult]);
  return null;
}

export function OcrTextLayer({
  result,
  image,
  precise,
  filterRuby,
  filterOcrLine,
  showRuby,
  rubyType,
  annotationRevision,
  annotateText,
  searchQuery,
  onLookup,
}: Pick<OriginalPageOcrProps, 'showRuby' | 'rubyType' | 'annotationRevision' | 'annotateText' | 'searchQuery' | 'filterOcrLine'> & {
  onLookup?: OriginalPageOcrProps['onLookup'];
  result: OcrPageResult;
  image?: OriginalOcrSource['image'];
  filterRuby: boolean;
  precise: boolean;
}) {
  const layerRef = useRef<HTMLDivElement>(null);
  const lookupAnchor = useRef<HTMLSpanElement>(null);
  const detectedBoxes = useMemo(() => pageBoxes(result, filterRuby), [result, filterRuby]);
  const boxes = useMemo(
    () => (filterOcrLine ? detectedBoxes.flatMap(box => filterOcrLine(box, result)) : detectedBoxes),
    [detectedBoxes, filterOcrLine, result],
  );
  const geometries = useMemo(() => boxes.map(box => lineGeometryFor(box, precise)), [boxes, precise]);
  const [layerSize, setLayerSize] = useState({ width: 0, height: 0 });
  const paragraphs = useMemo(() => ocrAnnotationParagraphs(boxes), [boxes]);
  const annotationText = useMemo(() => paragraphs.map(p => p.text).join('\n'), [paragraphs]);
  const [annotation, setAnnotation] = useState<{ text: string; key: string; lines: ScriptLine[] } | null>(null);
  const annotationKey = `${rubyType}:${annotationRevision}`;

  useEffect(() => {
    if (!annotateText || !showRuby || !annotationText) return;
    const controller = new AbortController();
    const started = performance.now();
    void annotateText(annotationText, controller.signal)
      .then(lines => {
        performance.measure('uku.ocr.annotation', { start: started });
        if (!controller.signal.aborted) setAnnotation({ text: annotationText, key: annotationKey, lines });
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [annotateText, showRuby, annotationText, annotationKey]);

  useEffect(() => {
    const layer = layerRef.current;
    if (!layer) return;
    const updateSize = (width: number, height: number) => {
      setLayerSize(previous => (previous.width === width && previous.height === height ? previous : { width, height }));
    };
    if (!image) {
      const resize = new ResizeObserver(([entry]) => {
        updateSize(entry.contentRect.width, entry.contentRect.height);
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
        const fitScale = fit === 'cover'
          ? Math.max(width / img.naturalWidth, height / img.naturalHeight)
          : Math.min(width / img.naturalWidth, height / img.naturalHeight);
        const scale = fit === 'none' ? 1 : fit === 'scale-down' ? Math.min(1, fitScale) : fitScale;
        if (img.naturalWidth && img.naturalHeight) {
          const fittedWidth = img.naturalWidth * scale;
          const fittedHeight = img.naturalHeight * scale;
          const [x, y] = (style?.objectPosition ?? '50% 50%').split(' ');
          const position = (value: string, space: number) =>
            value.endsWith('px') ? parseFloat(value) : value.endsWith('%') ? (space * parseFloat(value)) / 100 : space / 2;
          left += position(x, width - fittedWidth);
          top += position(y, height - fittedHeight);
          width = fittedWidth;
          height = fittedHeight;
        }
      }
      updateSize(width * scaleX, height * scaleY);
      Object.assign(layer.style, {
        inset: 'auto',
        left: `${left * scaleX}px`,
        top: `${top * scaleY}px`,
        width: `${width * scaleX}px`,
        height: `${height * scaleY}px`,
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
  const lines = showRuby && annotation?.text === annotationText && annotation.key === annotationKey ? annotation.lines : null;
  const scaleX = layerSize.width / result.pageWidth;
  const scaleY = layerSize.height / result.pageHeight;

  const { fontSizes, textWidths, wordsByLine, lookupHintsByLine, placements, unplacedKeys } = useMemo(() => {
    const context = typeof document === 'undefined' ? null : document.createElement('canvas').getContext('2d');
    const measure = (text: string, vertical: boolean, font: number, ruby: boolean) => {
      const estimate = Array.from(text).length * font;
      if (!context) return estimate;
      context.font = `${ruby ? 650 : 400} ${Math.max(1, font)}px system-ui, "Noto Sans JP", sans-serif`;
      const width = context.measureText(text).width;
      return vertical ? Math.max(width, estimate) : width;
    };
    const fontSizes = boxes.map((box, i) =>
      Math.min(
        (box.vertical ? box.width * scaleX : box.height * scaleY) * 0.9,
        (box.vertical ? box.height * scaleY : box.width * scaleX) / Math.max(1, geometries[i].cells.length),
      ),
    );
    const textWidths = boxes.map((box, i) => measure(box.text.trim(), box.vertical, Math.max(1, fontSizes[i]), false));

    const printed = filterRuby ? collectPrintedRubies(result) : [];
    const { coveredKanjiByLine, obstacleBoxes } = associatePrintedRubies(
      boxes,
      geometries,
      printed,
      result.figures,
    );
    const projected = projectOcrReadingsWithHints(
      paragraphs,
      lines ?? [],
      boxes.length,
      rubyType,
      filterRuby ? coveredKanjiByLine : undefined,
    );
    const wordsByLine = projected.wordsByLine.map((words, line) =>
      words.map((word, index): OcrRubyWord & ProjectedOcrWord => ({
        ...word,
        line,
        key: `${line}:${index}`,
        fontSize: fontSizes[line],
      })),
    );
    const layoutResult = layoutOcrReadings(
      boxes,
      geometries,
      wordsByLine.flat(),
      result.pageWidth,
      result.pageHeight,
      scaleX,
      scaleY,
      (text, vertical, font) => measure(text, vertical, font, true),
      {
        inkMask: result.inkMask,
        printedRubies: obstacleBoxes,
        figures: result.figures,
      },
    );
    return {
      fontSizes,
      textWidths,
      wordsByLine,
      lookupHintsByLine: projected.lookupHintsByLine,
      placements: layoutResult.placements,
      unplacedKeys: layoutResult.unplacedKeys,
    };
  }, [boxes, paragraphs, geometries, lines, rubyType, scaleX, scaleY, result, filterRuby]);

  return (
    <div
      ref={layerRef}
      className="uku-ocr-text-layer"
      data-testid="original-ocr-overlay"
      data-precision={precise && result.precisionLayoutVersion === PRECISION_LAYOUT_VERSION ? 'ready' : undefined}
    >
      <span ref={lookupAnchor} aria-hidden="true" className="pointer-events-none absolute size-px" />
      {boxes.map((box, index) => {
        const text = box.text.trim();
        const geometry = geometries[index];
        const first = geometry.cells[0]?.start ?? 0;
        const last = geometry.cells.at(-1)?.end ?? 1;
        const font = Math.max(1, fontSizes[index]);
        const along = box.vertical ? box.height * scaleY : box.width * scaleX;
        const fit = Math.max(0.1, (along * (last - first)) / Math.max(1, textWidths[index]));
        const sin = Math.sin(geometry.angle);
        const cos = Math.cos(geometry.angle);
        const rotation =
          geometry.angle && scaleX > 0 && scaleY > 0
            ? `matrix(${cos},${(sin * scaleY) / scaleX},${(-sin * scaleX) / scaleY},${cos},0,0)`
            : undefined;
        return (
          <div
            key={index}
            data-testid="original-ocr-box"
            data-vertical={box.vertical || undefined}
            data-precision-line={(precise && geometry === box.precisionGeometry) || undefined}
            className={`uku-ocr-box${box.vertical ? ' uku-ocr-box-vertical' : ''}${
              query && text.toLowerCase().includes(query) ? ' uku-ocr-search-hit' : ''
            }`}
            onClick={event => {
              if (!onLookup) return;
              event.stopPropagation();
              if (window.getSelection()?.isCollapsed === false) return;
              const rect = layerRef.current?.getBoundingClientRect();
              if (!rect?.width || !rect.height) return;
              const x = (event.clientX - rect.left) / rect.width;
              const y = (event.clientY - rect.top) / rect.height;
              const offset = glyphOffsetAt(box, geometry, x * result.pageWidth, y * result.pageHeight);
              const glyphIdx = Array.from(text.slice(0, offset)).length;
              const hintWord =
                wordsByLine[index].find(w => glyphIdx >= w.begin && glyphIdx < w.end) ??
                lookupHintsByLine[index]?.find(h => glyphIdx >= h.begin && glyphIdx < h.end);
              const readingHint: OcrLookupReadingHint | undefined = hintWord
                ? { surface: hintWord.fullSurface, reading: hintWord.fullReading }
                : undefined;

              const anchor = lookupAnchor.current;
              if (anchor) {
                anchor.style.left = `${x * 100}%`;
                anchor.style.top = `${y * 100}%`;
              }
              const paragraph = paragraphs.find(p => p.spans.length > 1 && p.spans.some(span => span.line === index));
              const span = paragraph?.spans.find(part => part.line === index);
              const match =
                paragraph && span
                  ? { text: paragraph.text, offset: span.utf16Start + offset }
                  : ocrLookupContext(boxes, index, offset);
              onLookup(match.text, match.offset, anchor ?? event.currentTarget, 'ocr', readingHint);
            }}
            style={{
              left: `${(box.x / result.pageWidth) * 100}%`,
              top: `${(box.y / result.pageHeight) * 100}%`,
              width: `${(box.width / result.pageWidth) * 100}%`,
              height: `${(box.height / result.pageHeight) * 100}%`,
              writingMode: box.vertical ? 'vertical-rl' : 'horizontal-tb',
              fontSize: font,
              transform: rotation,
            }}
          >
            <span
              className="uku-ocr-token"
              style={{
                insetInlineStart: `${first * 100}%`,
                transform: box.vertical ? `translateX(50%) scaleY(${fit})` : `translateY(-50%) scaleX(${fit})`,
              }}
            >
              {text}
            </span>
            {wordsByLine[index].map(word => {
              const placement = placements.get(word.key);
              if (!placement) {
                if (!unplacedKeys.has(word.key)) return null;
                const cellStart = geometry.cells[word.begin]?.start ?? 0;
                const cellEnd = geometry.cells[word.end - 1]?.end ?? cellStart;
                const spanPct = Math.max(0.5, (cellEnd - cellStart) * 100);
                return (
                  <span
                    key={word.key}
                    data-testid="ocr-unplaced-ruby"
                    data-reading={word.fullReading}
                    aria-hidden="true"
                    className="uku-ocr-unplaced-word"
                    style={{
                      insetInlineStart: `${cellStart * 100}%`,
                      inlineSize: `${spanPct}%`,
                    }}
                  />
                );
              }
              const centre = `${placement.centre * 100}%`;
              const edge = `calc(100% + ${placement.gap}px)`;
              return (
                <ruby
                  key={word.key}
                  className="uku-ocr-reading"
                  aria-hidden="true"
                  style={{
                    ...(box.vertical ? { top: centre, left: edge } : { left: centre, bottom: edge }),
                    fontSize: placement.fontSize,
                    transform:
                      placement.inlineScale < 1
                        ? box.vertical
                          ? `translateY(-50%) scaleY(${placement.inlineScale})`
                          : `translateX(-50%) scaleX(${placement.inlineScale})`
                        : undefined,
                  }}
                >
                  <rt>{word.reading}</rt>
                </ruby>
              );
            })}
          </div>
        );
      })}
    </div>
  );
}

export function OriginalPageOcr({
  bookId,
  sources,
  active,
  automatic,
  controls,
  showRuby,
  rubyType,
  annotationRevision,
  annotateText,
  searchQuery,
  filterOcrLine,
  bilingual,
  tools,
  onLookup,
  t,
}: OriginalPageOcrProps) {
  const [settings, setSettings] = useState(loadOcrSettings);
  useEffect(
    () =>
      watchOcrSettings(next =>
        setSettings(previous =>
          previous.engine === next.engine &&
          previous.filterRuby === next.filterRuby &&
          previous.autoOcrScannedPdf === next.autoOcrScannedPdf &&
          previous.preciseGlyphAlignment === next.preciseGlyphAlignment
            ? previous
            : next,
        ),
      ),
    [],
  );
  const [precisionReady, setPrecisionReady] = useState(false);
  const precisionEnabledOnDesktop = settings.preciseGlyphAlignment && getPlatform() === 'desktop';
  useEffect(() => {
    if (!precisionEnabledOnDesktop) return;
    const ctrl = new AbortController();
    void getPrecisionModelStatus(ctrl.signal).then(status => {
      if (!ctrl.signal.aborted) {
        setPrecisionReady(status.supported && status.phase === 'ready');
      }
    });
    return () => ctrl.abort();
  }, [precisionEnabledOnDesktop]);

  const [pages, setPages] = useState<Record<string, OcrPageResult>>({});
  const [manualRefresh, setManualRefresh] = useState(false);
  const [status, setStatus] = useState<'running' | 'failed' | 'empty' | null>(null);
  const [translations, setTranslations] = useState<Map<string, string> | null>(null);
  const controllerRef = useRef<AbortController | null>(null);

  const { engine, filterRuby, autoOcrScannedPdf } = settings;
  const acceptPrecision = useCallback(
    (pageKey: string, previous: OcrPageResult, result: OcrPageResult) => {
      setPages(current => (current[pageKey] === previous ? { ...current, [pageKey]: result } : current));
      void saveBookOcrPage(bookId, pageKey, result).catch(error => {
        logEvent('warn', 'ocr', `Could not cache reader OCR precision: ${String(error)}`);
      });
    },
    [bookId],
  );

  const recognize = useCallback(
    async (refresh: boolean, controller: AbortController) => {
      const { signal } = controller;
      let failures = 0;
      let foundText = false;
      for (const source of sources) {
        if (signal.aborted) return;
        let result = refresh ? null : await loadBookOcrPage(bookId, source.pageKey).catch(() => null);
        if (signal.aborted) return;
        const publish = (value: OcrPageResult) => {
          if (signal.aborted) return;
          foundText ||= pageBoxes(value, filterRuby).length > 0;
          setPages(previous => ({ ...previous, [source.pageKey]: value }));
        };
        const cache = (value: OcrPageResult) =>
          saveBookOcrPage(bookId, source.pageKey, value).catch(error => {
            logEvent('warn', 'ocr', `Could not cache reader OCR: ${String(error)}`);
          });
        let canvas: HTMLCanvasElement | undefined;
        try {
          if (result) {
            publish(result);
            if (result.boxes.length && result.glyphLayoutVersion !== OCR_GLYPH_LAYOUT_VERSION) {
              canvas = await source.rasterize(signal);
              if (signal.aborted) return;
              const measured = attachOcrGlyphLayout(result, canvas);
              if (measured !== result) {
                result = measured;
                publish(result);
                await cache(result);
              }
            }
          } else if (refresh || (automatic && autoOcrScannedPdf)) {
            setStatus('running');
            canvas = await source.rasterize(signal);
            result = await recognizeCanvas(canvas, { signal, engine, filterRuby });
            if (signal.aborted) return;
            publish(result);
            setStatus(null);
            await cache(result);
          }
        } catch (error) {
          if (signal.aborted) return;
          if (!result) failures += 1;
          logEvent('warn', 'ocr', `Reader OCR layout or recognition failed: ${String(error)}`);
        } finally {
          if (canvas) canvas.width = canvas.height = 0;
        }
      }
      if (signal.aborted) return;
      controllerRef.current = null;
      setManualRefresh(false);
      setStatus(failures ? 'failed' : (refresh || (automatic && autoOcrScannedPdf)) && !foundText ? 'empty' : null);
    },
    [sources, bookId, automatic, autoOcrScannedPdf, engine, filterRuby],
  );

  useEffect(() => {
    if (!active || !sources.length) return;
    const controller = new AbortController();
    controllerRef.current = controller;
    queueMicrotask(() => {
      void recognize(false, controller);
    });
    return () => {
      controllerRef.current?.abort();
      controllerRef.current = null;
    };
  }, [active, sources, recognize]);

  const texts = useMemo(
    () =>
      sources.flatMap(({ pageKey }) => {
        const result = pages[pageKey];
        if (!result) return [];
        const boxes = pageBoxes(result, settings.filterRuby);
        return (filterOcrLine ? boxes.flatMap(box => filterOcrLine(box, result)) : boxes)
          .map(box => box.text.trim())
          .filter(needsTranslation);
      }),
    [sources, pages, settings.filterRuby, filterOcrLine],
  );
  useEffect(() => {
    if (!active || !bilingual || !tools || !texts.length) return;
    const controller = new AbortController();
    void tools
      .translate(bookId, [...new Set(texts)], undefined, controller.signal)
      .then(values => {
        if (!controller.signal.aborted) setTranslations(values);
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [active, bilingual, bookId, texts, tools]);

  const busy = status === 'running' && active;
  const handleAction = () => {
    controllerRef.current?.abort();
    if (busy) {
      controllerRef.current = null;
      setManualRefresh(false);
      setStatus(null);
    } else {
      const controller = new AbortController();
      controllerRef.current = controller;
      setManualRefresh(true);
      void recognize(true, controller);
    }
  };

  return (
    <>
      {active &&
        controls &&
        sources.length > 0 &&
        createPortal(
          <div className="relative">
            <button
              type="button"
              data-testid="reader-ocr-page"
              data-page-key={sources.length === 1 ? sources[0].pageKey : undefined}
              aria-busy={busy}
              onClick={event => {
                event.stopPropagation();
                handleAction();
              }}
              aria-label={busy ? t.cancel : t.readerOcrPageAction}
              className="h-7 rounded-full px-2 font-medium text-[var(--label)] hover:bg-[var(--item-hover)]"
            >
              {busy ? t.cancel : t.readerOcrPageAction}
            </button>
            {status && (
              <span
                role="status"
                data-testid="reader-ocr-status"
                className="glass glass-solid absolute right-0 top-full mt-2 w-max max-w-[min(15rem,calc(100vw-24px))] rounded-xl px-3 py-2 text-[var(--label)]"
              >
                {status === 'running'
                  ? t.readerOcrRunning
                  : status === 'empty'
                    ? t.readerOcrEmpty
                    : t.importPreviewErrorOcrFailed}
              </span>
            )}
          </div>,
          controls,
        )}
      {active &&
        precisionEnabledOnDesktop &&
        precisionReady &&
        !manualRefresh &&
        sources.map(source => {
          const result = pages[source.pageKey];
          return result?.boxes.length &&
            result.glyphLayoutVersion === OCR_GLYPH_LAYOUT_VERSION &&
            result.precisionLayoutVersion !== PRECISION_LAYOUT_VERSION &&
            (!filterOcrLine || pageBoxes(result, filterRuby).some(box => filterOcrLine(box, result).length > 0)) ? (
            <OcrPrecisionTask key={source.pageKey} source={source} result={result} onResult={acceptPrecision} />
          ) : null;
        })}
      {sources.map(
        source =>
          pages[source.pageKey] && (
            <OcrTextLayer
              key={source.pageKey}
              result={pages[source.pageKey]}
              image={source.image}
              precise={settings.preciseGlyphAlignment}
              filterRuby={settings.filterRuby}
              showRuby={showRuby}
              rubyType={rubyType}
              annotationRevision={annotationRevision}
              annotateText={annotateText}
              searchQuery={searchQuery}
              filterOcrLine={filterOcrLine}
              onLookup={onLookup}
            />
          ),
      )}
      {active && bilingual && texts.length > 0 && translations && translations.size > 0 && (
        <div className="glass glass-solid pointer-events-auto absolute inset-x-2 bottom-2 z-[5] max-h-28 overflow-auto rounded-xl px-3 py-2 text-xs text-[var(--label)]">
          {[...new Set(texts)].map(text => translations.get(text) && <p key={text}>{translations.get(text)}</p>)}
        </div>
      )}
    </>
  );
}
