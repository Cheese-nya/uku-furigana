'use client';

import React, {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from 'react';
import type { ScriptLine } from '../utils/furigana';
import { OriginalPageOcr, type OcrLookupReadingHint, type OriginalOcrSource } from './OriginalPageOcr';
import { throwIfAborted } from '../utils/importErrors';
import type { Translations } from '../utils/i18n';
import type { BookItem } from '../utils/libraryDatabase';
import type { OcrPageResult, OcrRawBox } from '../utils/ocrTypes';
import type { ReaderPrefs } from '../utils/readerPreferences';
import type { ReaderTools } from '../utils/readingTools';
import { hasInvisibleTranscript, hasUncoveredLargeRasterImage } from '../utils/pdfImageExtractor';
import { installPdfJsCompat } from '../utils/pdfjsCompat';
import { splitSentences } from '../utils/sentences';
import { needsTranslation } from '../utils/translation';
import {
  alignPdfTextToInk,
  computePdfPageLayout,
  computeVisiblePageWindow,
  groupPdfTextContent,
  keepOcrOutsidePdfText,
  layoutPdfRubyPage,
  pdfItemsInViewport,
  pdfReadingRotation,
  pdfRubySize,
  PDF_PAGE_INSETS,
  pdfTextForAnnotation,
  lineForPage,
  pageForLine,
  type PdfRawTextItem,
  type PdfRubyPlacement,
  type PdfTextGroup,
  type PdfTextSpanMeta,
  type PdfZoomMode,
} from '../utils/pdfReaderUtils';

export interface PdfPageOverlayContext {
  pageNumber: number;
  pageKey: string;
  pageWidth: number;
  pageHeight: number;
  scale: number;
  canvasEl: HTMLCanvasElement | null;
  textContentLength: number;
  hasEmbeddedText: boolean;
}

export interface PdfOriginalReaderHandle {
  jumpToPage: (pageNumber: number) => void;
  turnPage: (direction: -1 | 1) => void;
  getPageCount: () => number;
  getCurrentPage: () => number;
}

export interface PdfOriginalReaderProps {
  book: BookItem;
  sourceBlob: Blob;
  prefs: ReaderPrefs;
  rubyType: 'hiragana' | 'katakana' | 'romaji';
  annotationRevision?: string;
  tools: ReaderTools | null;
  annotateText?: (text: string, signal?: AbortSignal) => Promise<ScriptLine[]>;
  scrollerRef: RefObject<HTMLDivElement | null>;
  initialPage: number;
  hudVisible?: boolean;
  searchQuery?: string;
  searchHighlightPage?: number | null;
  onPageChange: (info: {
    pageNumber: number;
    numPages: number;
    pageLabel: string;
    lineIndex: number;
    totalLines: number;
    scrollPercent: number;
  }) => void;
  onLookup: (
    text: string,
    offset: number,
    anchor: HTMLElement,
    source?: 'ocr' | 'pdf',
    readingHint?: OcrLookupReadingHint,
  ) => void;
  onTapCanvas: () => void;
  onLoadFailed?: (reason: string) => void;
  renderPageOverlay?: (ctx: PdfPageOverlayContext) => React.ReactNode;
  t: Translations;
}

interface PdfPageLike {
  rotate: number;
  getViewport(params: { scale: number; rotation?: number }): {
    width: number;
    height: number;
    scale: number;
    rotation: number;
    rawDims: { pageWidth: number; pageHeight: number; pageX: number; pageY: number };
    transform: number[];
  };
  render(params: {
    canvas: HTMLCanvasElement;
    viewport: unknown;
    transform?: number[];
  }): { promise: Promise<void>; cancel(): void };
  getOperatorList(): Promise<{ fnArray: number[]; argsArray: unknown[][] }>;
  getTextContent(params?: { includeMarkedContent?: boolean }): Promise<{
    items: PdfRawTextItem[];
    styles?: Record<string, { vertical?: boolean; ascent?: number }>;
  }>;
  cleanup?: () => void;
}

interface PdfDocumentLike {
  numPages: number;
  getPage(pageNumber: number): Promise<PdfPageLike>;
  cleanup?: () => Promise<void> | void;
  destroy?: () => Promise<void> | void;
}

interface PdfJsModuleLike {
  OPS: Record<string, number>;
  GlobalWorkerOptions: { workerSrc: string };
  PasswordResponses?: { NEED_PASSWORD: number; INCORRECT_PASSWORD: number };
  RenderingCancelledException?: new (...args: unknown[]) => Error;
  AbortException?: new (...args: unknown[]) => Error;
  TextLayer: new (params: {
    textContentSource: unknown;
    container: HTMLElement;
    viewport: unknown;
  }) => {
    render(): Promise<void>;
    cancel(): void;
    textDivs: HTMLElement[];
  };
  getDocument(params: Record<string, unknown>): {
    promise: Promise<PdfDocumentLike>;
    destroy(): Promise<void> | void;
    onPassword: ((updatePassword: (password: string) => void, reason: number) => void) | null;
  };
}

async function readPageOrientation(page: PdfPageLike) {
  // Text extraction can fail even when a page can still be painted.
  const content = await page.getTextContent({ includeMarkedContent: true }).catch(() => null);
  const rotation = content ? pdfReadingRotation(content.items, content.styles, page.rotate) : page.rotate;
  return { content, rotation, baseVp: page.getViewport({ scale: 1, rotation }) };
}

interface PageTextState {
  rotation: number;
  scanned: boolean;
  hasHybridScanRegion: boolean;
  groups: PdfTextGroup[];
  spanMetaByItemIndex: Map<number, PdfTextSpanMeta>;
  nonWhitespaceLength: number;
}

interface PdfPageViewProps {
  pageNumber: number;
  doc: PdfDocumentLike;
  pdfjs: PdfJsModuleLike;
  defaultDims: { width: number; height: number };
  containerSize: { width: number; height: number };
  zoomMode: PdfZoomMode;
  shouldRender: boolean;
  shouldKeep: boolean;
  ocrActive: boolean;
  ocrControls: HTMLElement | null;
  prefs: ReaderPrefs;
  rubyType: 'hiragana' | 'katakana' | 'romaji';
  annotationRevision: string;
  annotateText?: (text: string, signal?: AbortSignal) => Promise<ScriptLine[]>;
  searchQuery?: string;
  isSearchPage: boolean;
  tools: ReaderTools | null;
  bookId: string;
  onLookup: (
    text: string,
    offset: number,
    anchor: HTMLElement,
    source?: 'ocr' | 'pdf',
    readingHint?: OcrLookupReadingHint,
  ) => void;
  onTapCanvas: () => void;
  onRegisterEl: (pageNumber: number, el: HTMLDivElement | null) => void;
  renderPageOverlay?: (ctx: PdfPageOverlayContext) => React.ReactNode;
  t: Translations;
}

function PdfPageView({
  pageNumber,
  doc,
  pdfjs,
  defaultDims,
  containerSize,
  zoomMode,
  shouldRender,
  shouldKeep,
  ocrActive,
  ocrControls,
  prefs,
  rubyType,
  annotationRevision,
  annotateText,
  searchQuery,
  isSearchPage,
  tools,
  bookId,
  onLookup,
  onTapCanvas,
  onRegisterEl,
  renderPageOverlay,
  t,
}: PdfPageViewProps) {
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const textLayerRef = useRef<HTMLDivElement | null>(null);

  const [rawDims, setRawDims] = useState(defaultDims);
  const [textState, setTextState] = useState<PageTextState | null>(null);
  const [rubyOverlaysState, setRubyOverlaysState] = useState<{
    key: string;
    items: Array<PdfRubyPlacement & { readingWidthEm: number }>;
  }>({
    key: '',
    items: [],
  });
  const [renderedCanvasEl, setRenderedCanvasEl] = useState<HTMLCanvasElement | null>(null);

  const renderTaskRef = useRef<{ promise: Promise<void>; cancel(): void } | null>(null);
  const textLayerInstRef = useRef<{ cancel(): void } | null>(null);
  const pageProxyRef = useRef<PdfPageLike | null>(null);
  const rubyCacheRef = useRef<Map<string, ScriptLine[]>>(new Map());
  const textStateRef = useRef<PageTextState | null>(null);
  const alignedTextStateRef = useRef<PageTextState | null>(null);

  const [pageTranslations, setPageTranslations] = useState<Array<{ source: string; translated?: string; failed?: boolean }>>([]);
  const [trRetrySeq, setTrRetrySeq] = useState(0);

  const metrics = useMemo(
    () =>
      computePdfPageLayout({
        pageWidthPt: rawDims.width,
        pageHeightPt: rawDims.height,
        containerWidth: containerSize.width,
        containerHeight: containerSize.height,
        zoomMode,
        devicePixelRatio: typeof window !== 'undefined' ? window.devicePixelRatio : 1,
        maxCanvasDim: 2400,
      }),
    [rawDims.width, rawDims.height, containerSize.width, containerSize.height, zoomMode],
  );

  useEffect(() => {
    rubyCacheRef.current.clear();
  }, [doc, annotationRevision]);

  const setRef = useCallback(
    (node: HTMLDivElement | null) => {
      wrapperRef.current = node;
      onRegisterEl(pageNumber, node);
    },
    [onRegisterEl, pageNumber],
  );

  // Release memory when page leaves keepPages window
  useEffect(() => {
    if (shouldKeep) return;
    if (renderTaskRef.current) {
      try {
        renderTaskRef.current.cancel();
      } catch {
        // Ignore cancel errors
      }
      renderTaskRef.current = null;
    }
    if (textLayerInstRef.current) {
      try {
        textLayerInstRef.current.cancel();
      } catch {
        // Ignore cancel errors
      }
      textLayerInstRef.current = null;
    }
    if (canvasRef.current) {
      canvasRef.current.width = 0;
      canvasRef.current.height = 0;
    }
    if (textLayerRef.current) {
      textLayerRef.current.replaceChildren();
    }
    if (pageProxyRef.current) {
      try {
        pageProxyRef.current.cleanup?.();
      } catch {
        // Ignore cleanup errors
      }
    }
  }, [shouldKeep]);

  // Render canvas + TextLayer when inside renderPages window
  useEffect(() => {
    if (!shouldRender) return;
    let cancelled = false;
    const abortCtrl = new AbortController();

    const run = async () => {
      try {
        // Cancel any previous render task and await its settlement before touching canvas
        if (renderTaskRef.current) {
          const prev = renderTaskRef.current;
          renderTaskRef.current = null;
          try {
            prev.cancel();
          } catch {
            // ignore
          }
          await prev.promise.catch(() => undefined);
        }
        if (textLayerInstRef.current) {
          const prevText = textLayerInstRef.current;
          textLayerInstRef.current = null;
          try {
            prevText.cancel();
          } catch {
            // ignore
          }
        }
        if (cancelled) return;

        const page = pageProxyRef.current ?? (await doc.getPage(pageNumber));
        pageProxyRef.current = page;
        if (cancelled) return;

        const { content: textContent, rotation, baseVp } = await readPageOrientation(page);
        if (cancelled) return;
        if (baseVp.width > 0 && baseVp.height > 0) {
          if (Math.abs(baseVp.width - rawDims.width) > 0.5 || Math.abs(baseVp.height - rawDims.height) > 0.5) {
            setRawDims({ width: baseVp.width, height: baseVp.height });
            return;
          }
        }

        const canvas = canvasRef.current;
        const textLayerEl = textLayerRef.current;
        if (!canvas || !textLayerEl) return;

        canvas.width = metrics.canvasWidth;
        canvas.height = metrics.canvasHeight;

        const viewport = page.getViewport({ scale: metrics.scale, rotation });
        const transform =
          Math.abs(metrics.outputScale - 1) > 0.001
            ? [metrics.outputScale, 0, 0, metrics.outputScale, 0, 0]
            : undefined;

        const renderTask = page.render({
          canvas,
          viewport,
          ...(transform ? { transform } : {}),
        });
        renderTaskRef.current = renderTask;

        try {
          await renderTask.promise;
        } catch (err) {
          const name = err instanceof Error ? err.name : '';
          if (
            name === 'RenderingCancelledException' ||
            (pdfjs.RenderingCancelledException && err instanceof pdfjs.RenderingCancelledException)
          ) {
            return;
          }
          throw err;
        } finally {
          if (renderTaskRef.current === renderTask) {
            renderTaskRef.current = null;
          }
        }

        if (cancelled) return;
        if (renderPageOverlay) setRenderedCanvasEl(canvas);

        // Render native selectable TextLayer
        textLayerEl.replaceChildren();
        if (!textContent) {
          setTextState(null);
          return;
        }
        const tl = new pdfjs.TextLayer({
          textContentSource: textContent,
          container: textLayerEl,
          viewport,
        });
        // PDF.js positions spans in unrotated page space. Rotate their
        // container as a unit so selection and measured boxes match the canvas.
        const swapped = rotation === 90 || rotation === 270;
        textLayerEl.style.width = (swapped ? metrics.cssHeight : metrics.cssWidth) + 'px';
        textLayerEl.style.height = (swapped ? metrics.cssWidth : metrics.cssHeight) + 'px';
        textLayerInstRef.current = tl;
        try {
          await tl.render();
        } catch (err) {
          const name = err instanceof Error ? err.name : '';
          if (
            name === 'AbortException' ||
            (pdfjs.AbortException && err instanceof pdfjs.AbortException)
          ) {
            return;
          }
          throw err;
        } finally {
          if (textLayerInstRef.current === tl) {
            textLayerInstRef.current = null;
          }
        }
        if (cancelled) return;

        // Group text items for lookup & furigana overlay
        const grouped = groupPdfTextContent(
          pdfItemsInViewport(textContent.items, baseVp),
          textContent.styles,
          baseVp.width || rawDims.width,
          baseVp.height || rawDims.height,
          rotation !== page.rotate,
        );

        const strItemIndices: number[] = [];
        for (let i = 0; i < textContent.items.length; i += 1) {
          if (typeof textContent.items[i].str === 'string') {
            strItemIndices.push(i);
          }
        }

        const q = (searchQuery || '').trim().toLowerCase();
        const textLayerBounds = textLayerEl.getBoundingClientRect();
        for (let k = 0; k < tl.textDivs.length && k < strItemIndices.length; k += 1) {
          const itemIdx = strItemIndices[k];
          const div = tl.textDivs[k];
          const meta = grouped.spanMetaByItemIndex.get(itemIdx);
          if (meta) {
            // PDF.js already applied the font ascent, text scaling and rotation to this span.
            // Mobile font substitution can change the selectable span's box.
            // Keep the original PDF cell for explicitly positioned glyphs.
            const rect = meta.fixedGlyph ? null : div.getBoundingClientRect();
            if (rect && textLayerBounds.width > 0 && textLayerBounds.height > 0 && rect.width > 0 && rect.height > 0) {
              if (!grouped.groups[meta.groupIndex]?.vertical) {
                meta.sourceInline = { start: meta.xPct, size: meta.widthPct };
              }
              meta.xPct = (rect.left - textLayerBounds.left) / textLayerBounds.width * 100;
              meta.yPct = (rect.top - textLayerBounds.top) / textLayerBounds.height * 100;
              meta.widthPct = rect.width / textLayerBounds.width * 100;
              meta.heightPct = rect.height / textLayerBounds.height * 100;
            }
            div.dataset.itemIdx = String(itemIdx);
            div.dataset.pdfGroup = String(meta.groupIndex);
            if (q && (isSearchPage || grouped.groups[meta.groupIndex]?.text.toLowerCase().includes(q))) {
              if (meta.text.toLowerCase().includes(q) || grouped.groups[meta.groupIndex]?.text.toLowerCase().includes(q)) {
                div.classList.add('uku-pdf-search-hit');
              }
            }
          }
        }

        const opList = await page.getOperatorList();
        if (cancelled) return;
        const scanned = grouped.nonWhitespaceLength > 0 && hasInvisibleTranscript(pdfjs.OPS, opList);
        const spanCoveragePct = grouped.groups.flatMap(g => g.spans.filter(s => s.text.trim()));
        const hasHybridScanRegion =
          !scanned &&
          grouped.nonWhitespaceLength >= 10 &&
          hasUncoveredLargeRasterImage(
            pdfjs.OPS,
            opList,
            baseVp,
            spanCoveragePct,
          );
        const nextState: PageTextState = {
          rotation,
          scanned,
          hasHybridScanRegion,
          groups: grouped.groups,
          spanMetaByItemIndex: grouped.spanMetaByItemIndex,
          nonWhitespaceLength: grouped.nonWhitespaceLength,
        };
        textStateRef.current = nextState;
        setTextState(nextState);
      } catch {
        // Individual page render failures should not crash reader
      }
    };

    void run();

    return () => {
      cancelled = true;
      abortCtrl.abort();
      if (renderTaskRef.current) {
        try {
          renderTaskRef.current.cancel();
        } catch {
          // ignore
        }
      }
      if (textLayerInstRef.current) {
        try {
          textLayerInstRef.current.cancel();
        } catch {
          // ignore
        }
      }
    };
  }, [
    shouldRender,
    doc,
    pdfjs,
    pageNumber,
    metrics.cssWidth,
    metrics.cssHeight,
    metrics.canvasWidth,
    metrics.canvasHeight,
    metrics.scale,
    metrics.outputScale,
    rawDims.width,
    rawDims.height,
    searchQuery,
    isSearchPage,
    renderPageOverlay,
  ]);

  const activeRubyKey = `${pageNumber}:${rubyType}:${annotationRevision}`;
  const visibleRubyOverlays =
    prefs.showRuby && shouldKeep && rubyOverlaysState.key === activeRubyKey ? rubyOverlaysState.items : [];

  // Separate effect for furigana annotation overlay so toggling showRuby / rubyType never re-renders PDF canvas
  useEffect(() => {
    if (!shouldRender || !textState || !prefs.showRuby || !annotateText || !textState.nonWhitespaceLength) {
      return;
    }

    const validGroups = textState.groups.filter(g => g.text.trim().length > 0);
    if (validGroups.length === 0) return;

    let cancelled = false;
    const applyReadings = (lines: ScriptLine[]) => {
      if (cancelled) return;
      if (alignedTextStateRef.current !== textState && lines.some(line => line.tokens.some(token => token.ruby))) {
        const canvas = canvasRef.current;
        let pixels: ImageData | undefined;
        try {
          if (canvas?.width && canvas.height && !renderTaskRef.current &&
              validGroups.some(group => group.spans.some(span => !span.fixedGlyph && span.text.trim().length > 1))) {
            pixels = canvas.getContext('2d')?.getImageData(0, 0, canvas.width, canvas.height);
          }
        } catch {
          // The selectable text geometry still gives a fallback if pixels are unavailable.
        }
        alignPdfTextToInk(validGroups, pixels);
        alignedTextStateRef.current = textState;
      }
      const context = document.createElement('canvas').getContext('2d');
      if (context) context.font = '650 20px system-ui, "Noto Sans JP", sans-serif';
      const widths = new Map<string, number>();
      const items = layoutPdfRubyPage(validGroups, lines).map(overlay => {
        // Upright kana advance by one em regardless of horizontal font metrics.
        if (overlay.vertical && rubyType !== 'romaji') {
          return { ...overlay, readingWidthEm: Array.from(overlay.ruby).length };
        }
        let readingWidthEm = widths.get(overlay.ruby);
        if (readingWidthEm === undefined) {
          const width = context?.measureText(overlay.ruby).width ?? 0;
          readingWidthEm = width > 0 ? width / 20 : Array.from(overlay.ruby).length;
          widths.set(overlay.ruby, readingWidthEm);
        }
        return { ...overlay, readingWidthEm };
      });
      setRubyOverlaysState({ key: activeRubyKey, items });
    };

    const cached = rubyCacheRef.current.get(activeRubyKey);
    if (cached) {
      queueMicrotask(() => applyReadings(cached));
      return () => {
        cancelled = true;
      };
    }

    const abortCtrl = new AbortController();
    const joined = validGroups.map(group => pdfTextForAnnotation(group.text).text).join('\n');

    void annotateText(joined, abortCtrl.signal)
      .then(lines => {
        if (cancelled) return;
        rubyCacheRef.current.set(activeRubyKey, lines);
        applyReadings(lines);
      })
      .catch(() => undefined);

    return () => {
      cancelled = true;
      abortCtrl.abort();
    };
  }, [shouldRender, textState, prefs.showRuby, activeRubyKey, annotateText, rubyType]);

  const visibleTranslations = prefs.bilingual && shouldRender ? pageTranslations : [];

  // Bilingual translation footer card per rendered page when enabled
  useEffect(() => {
    if (!shouldRender || !prefs.bilingual || !tools || !textState || textState.groups.length === 0) {
      return;
    }
    const rawText = textState.groups.map(g => g.text.trim()).filter(Boolean).join(' ');
    const sentences = splitSentences(rawText)
      .map(s => s.text.trim())
      .filter(s => s.length > 0 && needsTranslation(s));
    const uniqueSentences = [...new Set(sentences)].slice(0, 18);
    if (uniqueSentences.length === 0) {
      return;
    }

    let cancelled = false;
    const abortCtrl = new AbortController();
    void Promise.resolve().then(() => {
      if (!cancelled) setPageTranslations(uniqueSentences.map(source => ({ source })));
    });

    void tools
      .translate(
        bookId,
        uniqueSentences,
        {
          leading: uniqueSentences.length,
          onPartial: partial => {
            if (cancelled) return;
            setPageTranslations(prev =>
              prev.map(entry => {
                const tr = partial.get(entry.source);
                return tr ? { ...entry, translated: tr, failed: false } : entry;
              }),
            );
          },
        },
        abortCtrl.signal,
      )
      .then(resultMap => {
        if (cancelled) return;
        setPageTranslations(
          uniqueSentences.map(source => {
            const tr = resultMap.get(source);
            return tr ? { source, translated: tr } : { source, failed: true };
          }),
        );
      })
      .catch(() => {
        if (cancelled) return;
        setPageTranslations(prev =>
          prev.map(entry => (entry.translated ? entry : { ...entry, failed: true })),
        );
      });

    return () => {
      cancelled = true;
      abortCtrl.abort();
    };
  }, [shouldRender, prefs.bilingual, tools, bookId, textState, trRetrySeq]);

  const handlePageClick = (event: React.MouseEvent<HTMLDivElement>) => {
    if (String(window.getSelection() || '')) return;
    const target = event.target as HTMLElement;
    const span = target.closest<HTMLElement>('.uku-pdf-text-layer span[data-item-idx]');
    const currentText = textStateRef.current;
    if (span && tools && currentText) {
      const itemIdx = Number(span.dataset.itemIdx);
      const meta = currentText.spanMetaByItemIndex.get(itemIdx);
      const group = meta ? currentText.groups[meta.groupIndex] : undefined;
      if (meta && group) {
        let localOffset = 0;
        const docRef = document as Document & {
          caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
        };
        const caret = docRef.caretPositionFromPoint?.(event.clientX, event.clientY);
        const caretRange = caret ? null : document.caretRangeFromPoint?.(event.clientX, event.clientY);
        const node = caret?.offsetNode ?? caretRange?.startContainer;
        const within = caret?.offset ?? caretRange?.startOffset ?? 0;
        if (node && node.nodeType === Node.TEXT_NODE && span.contains(node)) {
          localOffset = Math.min(within, Math.max(0, (node.textContent?.length ?? 1) - 1));
        }
        const offset = Math.max(0, Math.min(group.text.length - 1, meta.startOffset + localOffset));
        onLookup(group.text, offset, span, 'pdf');
        return;
      }
    }
    onTapCanvas();
  };

  const ocrReady = textState !== null;
  const ocrRotation = textState?.rotation;
  const filterOcrLine = useCallback((box: OcrRawBox, page: OcrPageResult) =>
    keepOcrOutsidePdfText(box, page, textState?.groups ?? []), [textState]);
  const ocrSources = useMemo<OriginalOcrSource[]>(() => ocrReady ? [{
    pageKey: `pdf:page:${pageNumber}`,
    pageAspectRatio: rawDims.width / rawDims.height,
    async rasterize(signal) {
      const page = await doc.getPage(pageNumber);
      throwIfAborted(signal);
      const base = page.getViewport({ scale: 1, rotation: ocrRotation });
      const viewport = page.getViewport({ rotation: ocrRotation, scale: Math.min(2.5, 1800 / Math.max(1, base.width, base.height)) });
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.ceil(viewport.width));
      canvas.height = Math.max(1, Math.ceil(viewport.height));
      const task = page.render({ canvas, viewport });
      const cancel = () => task.cancel();
      signal.addEventListener('abort', cancel, { once: true });
      try {
        await task.promise;
        return canvas;
      } finally {
        signal.removeEventListener('abort', cancel);
      }
    },
  }] : [], [doc, pageNumber, ocrReady, ocrRotation, rawDims.width, rawDims.height]);

  return (
    <div ref={setRef} data-pdf-page-wrapper={pageNumber} className="flex shrink-0 flex-col items-center"
      style={zoomMode !== 'fit-width' ? {
        minHeight: containerSize.height,
        paddingTop: PDF_PAGE_INSETS.top,
        paddingBottom: PDF_PAGE_INSETS.bottom,
        justifyContent: 'center',
        scrollSnapAlign: zoomMode === 'fit-page' ? 'start' : undefined,
      } : undefined}>
      <div
        data-testid={`pdf-page-${pageNumber}`}
        data-pdf-page={pageNumber}
        data-searchable-scan={textState?.scanned || undefined}
        onClick={handlePageClick}
        className="uku-pdf-page"
        style={{
          width: metrics.cssWidth,
          height: metrics.cssHeight,
          marginBottom: zoomMode === 'fit-width' ? undefined : 0,
          ['--total-scale-factor' as string]: metrics.scale,
        }}
      >
        {shouldKeep && <>
          <canvas ref={canvasRef} className="uku-pdf-canvas" />
          <div ref={textLayerRef} className="uku-pdf-text-layer" />
        </>}
        {visibleRubyOverlays.length > 0 && (
          <div className="uku-pdf-ruby-layer" aria-hidden="true">
            {visibleRubyOverlays.map((ov, idx) => {
              const { size, gap } = pdfRubySize(ov, metrics, ov.readingWidthEm);
              return <ruby
                key={`${pageNumber}-${idx}-${ov.surface}`}
                className="uku-pdf-reading"
                data-vertical={ov.vertical || undefined}
                style={{
                  ['--reading-scale' as string]: size / 20,
                  ...(ov.vertical
                    ? { left: `calc(${ov.crossAnchorPct}% + ${gap}px)`, top: `${ov.inlineCenterPct}%` }
                    : { left: `${ov.inlineCenterPct}%`, bottom: `calc(${100 - ov.crossAnchorPct}% + ${gap}px)` }),
                }}
              >
                <rt>{ov.ruby}</rt>
              </ruby>;
            })}
          </div>
        )}
        {shouldKeep && ocrReady && (
          <OriginalPageOcr bookId={bookId} sources={ocrSources} active={ocrActive}
            automatic={textState.scanned || textState.hasHybridScanRegion || textState.nonWhitespaceLength < 10}
            controls={ocrControls} showRuby={prefs.showRuby} rubyType={rubyType}
            annotationRevision={annotationRevision} annotateText={annotateText}
            bilingual={prefs.bilingual} tools={tools} searchQuery={searchQuery}
            filterOcrLine={!textState.scanned && textState.groups.length ? filterOcrLine : undefined}
            onLookup={onLookup} t={t} />
        )}
        {renderPageOverlay && (
          <div className="pointer-events-none absolute inset-0 z-[4]">
            {renderPageOverlay({
              pageNumber,
              pageKey: `pdf:page:${pageNumber}`,
              pageWidth: metrics.cssWidth,
              pageHeight: metrics.cssHeight,
              scale: metrics.scale,
              canvasEl: shouldKeep ? renderedCanvasEl : null,
              textContentLength: textState?.nonWhitespaceLength ?? 0,
              hasEmbeddedText: (textState?.nonWhitespaceLength ?? 0) >= 10,
            })}
          </div>
        )}
      </div>

      {visibleTranslations.length > 0 && (
        <div
          className="mb-5 rounded-xl bg-[var(--surface)] px-4 py-3 text-sm shadow-[var(--card-shadow)]"
          style={{ width: metrics.cssWidth, maxWidth: '100%' }}
        >
          {visibleTranslations.map((item, idx) => (
            <div key={`${pageNumber}-tr-${idx}`} className="mb-2 last:mb-0">
              <p className="text-xs text-[var(--label-2)]">{item.source}</p>
              {item.translated ? (
                <p className="reader-tr !my-0.5">{item.translated}</p>
              ) : item.failed ? (
                <p className="reader-tr-err mt-0.5">
                  <span>{t.translationLineFailed}</span>
                  <button type="button" onClick={() => setTrRetrySeq(n => n + 1)}>
                    {t.translationRetry}
                  </button>
                </p>
              ) : (
                <div className="reader-tr-skel" />
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export const PdfOriginalReader = forwardRef<PdfOriginalReaderHandle, PdfOriginalReaderProps>(
  function PdfOriginalReader(
    {
      book,
      sourceBlob,
      prefs,
      rubyType,
      annotationRevision = '',
      tools,
      annotateText,
      scrollerRef,
      initialPage,
      hudVisible = true,
      searchQuery,
      searchHighlightPage,
      onPageChange,
      onLookup,
      onTapCanvas,
      onLoadFailed,
      renderPageOverlay,
      t,
    },
    ref,
  ) {
    const [rawPdfState, setRawPdfState] = useState<{
      sourceBlob: Blob;
      bookId: string;
      doc: PdfDocumentLike;
      pdfjs: PdfJsModuleLike;
      numPages: number;
      defaultDims: { width: number; height: number };
    } | null>(null);
    const pdfState =
      rawPdfState && rawPdfState.sourceBlob === sourceBlob && rawPdfState.bookId === book.bookId
        ? rawPdfState
        : null;
    const [passwordPrompt, setPasswordPrompt] = useState<{
      wrong: boolean;
      updatePassword: (pw: string) => void;
    } | null>(null);
    const [passwordInput, setPasswordInput] = useState('');
    const [loadError, setLoadError] = useState('');
    const [zoomMode, setZoomMode] = useState<PdfZoomMode>('fit-page');
    const [containerSize, setContainerSize] = useState({ width: 800, height: 600 });
    const [visiblePages, setVisiblePages] = useState<number[]>([Math.max(1, initialPage)]);
    const [ocrControls, setOcrControls] = useState<HTMLDivElement | null>(null);
    const [currentPage, setCurrentPage] = useState<number>(Math.max(1, initialPage));

    const pageElsRef = useRef<Map<number, HTMLDivElement>>(new Map());
    const zoomAnchor = useRef<{ page: number; x: number; y: number } | null>(null);
    const didJumpInitialRef = useRef(false);
    const initialPageRef = useRef(initialPage);
    const onPageChangeRef = useRef(onPageChange);
    const onLoadFailedRef = useRef(onLoadFailed);
    useEffect(() => {
      initialPageRef.current = initialPage;
      onPageChangeRef.current = onPageChange;
      onLoadFailedRef.current = onLoadFailed;
    });

    const totalLines = useMemo(
      () => Math.max(1, book.content.replace(/\r\n?/g, '\n').split('\n').length),
      [book.content],
    );

    const registerPageEl = useCallback((pageNum: number, el: HTMLDivElement | null) => {
      if (el) pageElsRef.current.set(pageNum, el);
      else pageElsRef.current.delete(pageNum);
    }, []);

    // Load PDF document from sourceBlob
    useEffect(() => {
      let cancelled = false;
      let activeLoadingTask: ReturnType<PdfJsModuleLike['getDocument']> | null = null;
      let activeDoc: PdfDocumentLike | null = null;
      didJumpInitialRef.current = false;

      const load = async () => {
        try {
          installPdfJsCompat();
          const pdfjs = (await import('pdfjs-dist/legacy/build/pdf.mjs')) as unknown as PdfJsModuleLike;
          if (cancelled) return;

          const base = new URL('./vendor/pdfjs/', window.location.href.split(/[?#]/)[0]).href;
          pdfjs.GlobalWorkerOptions.workerSrc = `${base}pdf.worker.min.js`;

          const data = new Uint8Array(await sourceBlob.arrayBuffer());
          if (cancelled) return;

          const loadingTask = pdfjs.getDocument({
            data,
            cMapUrl: `${base}cmaps/`,
            standardFontDataUrl: `${base}standard_fonts/`,
            wasmUrl: `${base}wasm/`,
            cMapPacked: true,
            isEvalSupported: false,
          });
          activeLoadingTask = loadingTask;

          loadingTask.onPassword = (updatePassword, reason) => {
            if (cancelled) return;
            const incorrect = reason === (pdfjs.PasswordResponses?.INCORRECT_PASSWORD ?? 2);
            setPasswordPrompt({ wrong: incorrect, updatePassword });
          };

          const doc = await loadingTask.promise;
          if (cancelled) {
            if (typeof doc.destroy === 'function') {
              void Promise.resolve(doc.destroy()).catch(() => undefined);
            } else if (typeof doc.cleanup === 'function') {
              void Promise.resolve(doc.cleanup()).catch(() => undefined);
            }
            return;
          }
          activeDoc = doc;
          setPasswordPrompt(null);
          setLoadError('');

          const firstPage = await doc.getPage(1);
          if (cancelled) return;
          const { baseVp: vp } = await readPageOrientation(firstPage);
          if (cancelled) return;
          const defaultDims = {
            width: vp.width > 0 ? vp.width : 595,
            height: vp.height > 0 ? vp.height : 842,
          };

          setRawPdfState({
            sourceBlob,
            bookId: book.bookId,
            doc,
            pdfjs,
            numPages: doc.numPages,
            defaultDims,
          });
          const startPage = Math.max(1, Math.min(doc.numPages, initialPageRef.current || 1));
          setCurrentPage(startPage);
          setVisiblePages([startPage]);
        } catch (err) {
          if (cancelled) return;
          const msg = err instanceof Error ? err.message : String(err);
          setLoadError(msg || t.readerPdfLoadError);
          onLoadFailedRef.current?.(msg || 'load-error');
        }
      };

      void load();

      return () => {
        cancelled = true;
        if (activeLoadingTask && typeof activeLoadingTask.destroy === 'function') {
          void Promise.resolve(activeLoadingTask.destroy()).catch(() => undefined);
        }
        if (activeDoc) {
          if (typeof activeDoc.destroy === 'function') {
            void Promise.resolve(activeDoc.destroy()).catch(() => undefined);
          } else if (typeof activeDoc.cleanup === 'function') {
            void Promise.resolve(activeDoc.cleanup()).catch(() => undefined);
          }
        }
      };
    }, [sourceBlob, book.bookId, t.readerPdfLoadError]);

    // Track scroller dimensions via ResizeObserver
    useEffect(() => {
      const scroller = scrollerRef.current;
      if (!scroller) return;
      const update = () => {
        const w = scroller.clientWidth;
        const h = scroller.clientHeight;
        if (w > 0 && h > 0) {
          setContainerSize(prev =>
            Math.abs(prev.width - w) > 2 || Math.abs(prev.height - h) > 2 ? { width: w, height: h } : prev,
          );
        }
      };
      update();
      if (typeof ResizeObserver === 'undefined') return;
      const ro = new ResizeObserver(update);
      ro.observe(scroller);
      return () => ro.disconnect();
    }, [scrollerRef]);

    const jumpToPage = useCallback(
      (pageNumber: number) => {
        if (!pdfState) return;
        const target = Math.max(1, Math.min(pdfState.numPages, Math.round(pageNumber || 1)));
        const el = pageElsRef.current.get(target);
        const scroller = scrollerRef.current;
        if (el && scroller) {
          const sRect = scroller.getBoundingClientRect();
          const eRect = el.getBoundingClientRect();
          scroller.scrollTop += eRect.top - sRect.top - (zoomMode === 'fit-width' ? PDF_PAGE_INSETS.top : 0);
        } else if (el) {
          el.scrollIntoView({ block: 'start' });
        }
        setCurrentPage(target);
        setVisiblePages([target]);
      },
      [pdfState, scrollerRef, zoomMode],
    );

    const turnPage = useCallback(
      (direction: -1 | 1) => {
        if (!pdfState) return;
        if (zoomMode === 'fit-page' && !prefs.bilingual) {
          jumpToPage(currentPage + direction);
          return;
        }
        const scroller = scrollerRef.current;
        if (scroller) {
          const step = Math.max(200, scroller.clientHeight * 0.85);
          const nextTop = scroller.scrollTop + direction * step;
          const maxTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
          scroller.scrollTop = Math.max(0, Math.min(maxTop, nextTop));
        } else {
          jumpToPage(currentPage + direction);
        }
      },
      [pdfState, scrollerRef, currentPage, jumpToPage, zoomMode, prefs.bilingual],
    );

    useImperativeHandle(
      ref,
      () => ({
        jumpToPage,
        turnPage,
        getPageCount: () => pdfState?.numPages ?? 0,
        getCurrentPage: () => currentPage,
      }),
      [jumpToPage, turnPage, pdfState?.numPages, currentPage],
    );

    // Jump to initial page once page placeholders mount
    useEffect(() => {
      if (!pdfState || didJumpInitialRef.current) return;
      didJumpInitialRef.current = true;
      const target = Math.max(1, Math.min(pdfState.numPages, initialPage || 1));
      if (target > 1) {
        requestAnimationFrame(() => jumpToPage(target));
      }
    }, [pdfState, initialPage, jumpToPage]);

    // Observe intersecting pages inside scroller
    useEffect(() => {
      if (!pdfState) return;
      const scroller = scrollerRef.current;
      if (!scroller || typeof IntersectionObserver === 'undefined') return;

      const ratios = new Map<number, number>();
      const observer = new IntersectionObserver(
        entries => {
          for (const entry of entries) {
            const p = Number((entry.target as HTMLElement).dataset.pdfPageWrapper);
            if (!p) continue;
            if (entry.isIntersecting) ratios.set(p, entry.intersectionRatio);
            else ratios.delete(p);
          }
          const intersecting = [...ratios.keys()].sort((a, b) => a - b);
          if (intersecting.length > 0) {
            setVisiblePages(intersecting);
            let bestPage = intersecting[0];
            let bestScore = -1;
            for (const p of intersecting) {
              const score = ratios.get(p) ?? 0;
              if (score > bestScore) {
                bestScore = score;
                bestPage = p;
              }
            }
            setCurrentPage(bestPage);
          }
        },
        { root: scroller, threshold: [0, 0.1, 0.25, 0.5, 0.75, 1] },
      );

      for (const el of pageElsRef.current.values()) {
        observer.observe(el);
      }

      return () => observer.disconnect();
    }, [pdfState, scrollerRef]);

    // Sync current page back to ReaderPanel
    useEffect(() => {
      if (!pdfState) return;
      const hasStarts = Boolean(book.pageStarts?.some(s => Number.isInteger(s) && s >= 0));
      const lineIndex = lineForPage(book.pageStarts, currentPage, totalLines, pdfState.numPages);
      const effectiveTotal = hasStarts && totalLines > 1 ? totalLines : pdfState.numPages;
      const reportedLine = hasStarts && totalLines > 1 ? lineIndex : currentPage - 1;
      const pageLabel = book.pageLabels?.[currentPage - 1]?.trim() || String(currentPage);
      const scrollPercent =
        pdfState.numPages <= 1
          ? 100
          : Math.round(((currentPage - 1) / Math.max(1, pdfState.numPages - 1)) * 100);

      onPageChangeRef.current({
        pageNumber: currentPage,
        numPages: pdfState.numPages,
        pageLabel,
        lineIndex: reportedLine,
        totalLines: effectiveTotal,
        scrollPercent,
      });
    }, [pdfState, currentPage, book.pageStarts, book.pageLabels, totalLines]);

    const { renderPages, keepPages } = useMemo(
      () => computeVisiblePageWindow(visiblePages, pdfState?.numPages ?? 0, 2, 3),
      [visiblePages, pdfState?.numPages],
    );

    const zoomNumeric = useMemo(() => {
      if (typeof zoomMode === 'number') return zoomMode;
      if (!pdfState) return 1;
      return computePdfPageLayout({
        pageWidthPt: pdfState.defaultDims.width,
        pageHeightPt: pdfState.defaultDims.height,
        containerWidth: containerSize.width,
        containerHeight: containerSize.height,
        zoomMode,
      }).scale;
    }, [zoomMode, pdfState, containerSize.width, containerSize.height]);

    const changeZoom = (next: PdfZoomMode) => {
      if (next === zoomMode) return;
      const scroller = scrollerRef.current;
      const page = pageElsRef.current.get(currentPage)?.querySelector('[data-pdf-page]');
      if (scroller && page) {
        const viewport = scroller.getBoundingClientRect();
        const rect = page.getBoundingClientRect();
        zoomAnchor.current = {
          page: currentPage,
          x: rect.width <= scroller.clientWidth ? 0.5 : (viewport.left + scroller.clientWidth / 2 - rect.left) / rect.width,
          y: rect.height <= scroller.clientHeight ? 0.5 : (viewport.top + scroller.clientHeight / 2 - rect.top) / rect.height,
        };
      }
      setZoomMode(next);
    };

    // Re-anchor after all preceding page placeholders have changed size.
    useLayoutEffect(() => {
      const scroller = scrollerRef.current;
      if (!scroller || !pdfState) return;
      const previousSnap = scroller.style.scrollSnapType;
      if (zoomMode === 'fit-page' && !prefs.bilingual) scroller.style.scrollSnapType = 'y mandatory';
      const anchor = zoomAnchor.current;
      zoomAnchor.current = null;
      if (anchor) {
        const wrapper = pageElsRef.current.get(anchor.page);
        const page = wrapper?.querySelector('[data-pdf-page]');
        if (wrapper && page) {
          const viewport = scroller.getBoundingClientRect();
          const rect = page.getBoundingClientRect();
          scroller.scrollLeft += rect.left - viewport.left + rect.width * anchor.x - scroller.clientWidth / 2;
          if (zoomMode === 'fit-width') {
            scroller.scrollTop += rect.top - viewport.top - PDF_PAGE_INSETS.top;
          } else if (zoomMode === 'fit-page' || wrapper.offsetHeight <= scroller.clientHeight) {
            scroller.scrollTop += wrapper.getBoundingClientRect().top - viewport.top;
          } else {
            scroller.scrollTop += rect.top - viewport.top + rect.height * anchor.y - scroller.clientHeight / 2;
          }
        }
      }
      return () => { scroller.style.scrollSnapType = previousSnap; };
    }, [zoomMode, pdfState, prefs.bilingual, scrollerRef]);

    const stepZoom = (delta: number) => {
      const next = Math.max(0.25, Math.min(3.0, Math.round((zoomNumeric + delta) * 100) / 100));
      if (delta < 0 && next >= zoomNumeric) return;
      changeZoom(next);
    };

    const pageNumbers = useMemo(
      () => (pdfState ? Array.from({ length: pdfState.numPages }, (_, i) => i + 1) : []),
      [pdfState],
    );

    const effectiveSearchPage = useMemo(() => {
      if (searchHighlightPage) return searchHighlightPage;
      const q = (searchQuery || '').trim();
      if (!q || !pdfState) return null;
      return pageForLine(book.pageStarts, 0, totalLines, pdfState.numPages);
    }, [searchHighlightPage, searchQuery, pdfState, book.pageStarts, totalLines]);

    if (passwordPrompt) {
      return (
        <div data-testid="pdf-original-reader" className="grid min-h-[60vh] place-items-center px-4 py-12">
          <form
            onSubmit={e => {
              e.preventDefault();
              if (!passwordInput.trim()) return;
              passwordPrompt.updatePassword(passwordInput);
            }}
            className="w-full max-w-sm rounded-2xl bg-[var(--surface)] p-6 shadow-[var(--card-shadow)]"
          >
            <h3 className="text-base font-semibold text-[var(--label)]">{t.importPreviewPasswordTitle}</h3>
            <p className="mt-1.5 text-xs text-[var(--label-2)]">
              {passwordPrompt.wrong ? t.importPreviewPasswordWrong : t.readerPdfPasswordPrompt}
            </p>
            <input
              type="password"
              value={passwordInput}
              onChange={e => setPasswordInput(e.target.value)}
              placeholder={t.importPreviewPasswordPlaceholder}
              autoFocus
              className="mt-3 h-9 w-full rounded-xl border border-[var(--sep)] bg-[var(--fill-2)] px-3 text-sm text-[var(--label)] focus:outline-none"
            />
            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                className="btn text-xs"
                onClick={() => onLoadFailed?.('password-cancelled')}
              >
                {t.cancel}
              </button>
              <button type="submit" className="btn btn-ink text-xs" disabled={!passwordInput.trim()}>
                {t.importPreviewPasswordSubmit}
              </button>
            </div>
          </form>
        </div>
      );
    }

    if (loadError) {
      return (
        <div data-testid="pdf-original-reader" className="grid min-h-[50vh] place-items-center px-6 text-center">
          <p className="text-sm text-[var(--label-2)]">{loadError}</p>
        </div>
      );
    }

    if (!pdfState) {
      return (
        <div data-testid="pdf-original-reader" className="grid min-h-[50vh] place-items-center px-6 text-center">
          <p className="text-sm text-[var(--label-2)]">{t.readerLoadingOriginal}</p>
        </div>
      );
    }

    return (
      <div data-testid="pdf-original-reader" className="relative flex w-max min-w-full flex-col items-center"
        style={{
          paddingInline: PDF_PAGE_INSETS.side,
          paddingTop: zoomMode === 'fit-width' ? PDF_PAGE_INSETS.top : 0,
          paddingBottom: zoomMode === 'fit-width' ? PDF_PAGE_INSETS.bottom : 0,
          overflowAnchor: 'none',
        }}>
        {/* Compact floating zoom & view controls */}
        <div
          data-testid="pdf-zoom-controls"
          className={`glass fixed right-3 top-3 z-30 flex max-w-[calc(100%-24px)] flex-wrap items-center justify-end gap-1 rounded-2xl px-2 py-1 text-xs transition-opacity duration-200 ${
            hudVisible ? 'opacity-100' : 'pointer-events-none opacity-0'
          }`}
          onClick={e => e.stopPropagation()}
        >
          <button
            type="button"
            aria-label={t.readerPdfZoomOut}
            onClick={() => stepZoom(-0.15)}
            className="flex h-7 w-7 items-center justify-center rounded-full font-semibold text-[var(--label)] hover:bg-[var(--item-hover)]"
          >
            -
          </button>
          <span className="min-w-[42px] text-center tabular-nums font-medium text-[var(--label)]">
            {Math.round(zoomNumeric * 100)}%
          </span>
          <button
            type="button"
            aria-label={t.readerPdfZoomIn}
            onClick={() => stepZoom(0.15)}
            className="flex h-7 w-7 items-center justify-center rounded-full font-semibold text-[var(--label)] hover:bg-[var(--item-hover)]"
          >
            +
          </button>
          <button
            type="button"
            onClick={() => changeZoom(zoomMode === 'fit-page' ? 'fit-width' : 'fit-page')}
            className="h-7 rounded-full px-2 font-medium text-[var(--label-2)] hover:bg-[var(--item-hover)] hover:text-[var(--label)]"
          >
            {zoomMode === 'fit-page' ? t.readerPdfZoomFitWidth : t.readerPdfZoomFitPage}
          </button>
          <div ref={setOcrControls} />
        </div>

        {pageNumbers.map(pageNum => (
          <PdfPageView
            key={`${book.bookId}-page-${pageNum}`}
            pageNumber={pageNum}
            doc={pdfState.doc}
            pdfjs={pdfState.pdfjs}
            defaultDims={pdfState.defaultDims}
            containerSize={containerSize}
            zoomMode={zoomMode}
            shouldRender={renderPages.has(pageNum)}
            shouldKeep={keepPages.has(pageNum)}
            ocrActive={currentPage === pageNum}
            ocrControls={ocrControls}
            prefs={prefs}
            rubyType={rubyType}
            annotationRevision={annotationRevision}
            annotateText={annotateText}
            searchQuery={searchQuery}
            isSearchPage={effectiveSearchPage === pageNum}
            tools={tools}
            bookId={book.bookId}
            onLookup={onLookup}
            onTapCanvas={onTapCanvas}
            onRegisterEl={registerPageEl}
            renderPageOverlay={renderPageOverlay}
            t={t}
          />
        ))}
      </div>
    );
  },
);
