'use client';

import React, { useEffect, useRef, useState } from 'react';
import { Modal } from './Modal';
import { LiquidSelector } from './glass/LiquidSelector';
import { IconDictionary, IconImport, IconTrash } from './glass/icons';
import type { Translations } from '../utils/i18n';
import type { DictionaryInfo } from '../utils/readingTools';
import type { TranslationSettings } from '../utils/translation';
import { llmNeedsApiKey } from '../utils/translation';
import { getOcrModelStore, type OcrModelCacheStatus } from '../utils/ocrModelStore';
import { isAppleVisionAvailable } from '../utils/ocrService';
import { loadOcrSettings, saveOcrSettings, watchOcrSettings } from '../utils/ocrSettings';
import type { OcrEnginePreference, OcrSettings } from '../utils/ocrTypes';
import {
  cancelPrecisionModelDownload,
  deletePrecisionModel,
  getPrecisionModelStatus,
  startPrecisionModelDownload,
  type PrecisionModelStatus,
} from '../utils/precisionModelClient';
import { LlmFields } from './LlmFields';

export interface ReadingToolsSheetProps {
  open: boolean;
  onClose: () => void;
  t: Translations;
  locale: string;
  settings: TranslationSettings;
  onSettingsChange: (settings: TranslationSettings) => void;
  dictionaries: DictionaryInfo[];
  onToggleDictionary: (id: string, enabled: boolean) => void;
  onReorderDictionaries: (ids: string[]) => void;
  onRemoveDictionary: (id: string) => void;
  onImportDictionary: (file: File) => void;
  /** 0–1 while a dictionary zip is being imported. */
  importProgress: number | null;
  importError: string;
  onImportNameDictionary: (file: File) => void;
  onRemoveNameDictionary: (id: string) => void;
  nameDictionaries: Array<{ id: string; title: string }>;
  nameImportProgress: number | null;
  nameImportError: string;
  nameImportMessage: string;
  /** Result of an OpenRouter sign-in that just came back, shown under the fields. */
  loginNotice?: { ok: boolean; text: string };
}

const fill = (template: string, values: Record<string, string | number>) =>
  template.replace(/\{(\w+)\}/g, (_, key: string) => String(values[key] ?? ''));

export function entryCount(t: Translations, locale: string, count: number): string {
  return fill(t.toolsDictCount, { count: locale === 'en' ? Math.round(count / 1000) : (count / 10000).toFixed(1) });
}

function Section({ children }: { children: React.ReactNode }) {
  return <div className="mx-0.5 mb-2 mt-4 text-xs font-semibold text-[var(--label-2)] first:mt-0">{children}</div>;
}



/** Translation & lookup settings (mockup v3 sheet): engine, LLM endpoint, target language, dictionaries. */
export function ReadingToolsSheet({
  open, onClose, t, locale, settings, onSettingsChange, dictionaries, onToggleDictionary, onReorderDictionaries,
  onRemoveDictionary, onImportDictionary, importProgress, importError, loginNotice,
  onImportNameDictionary, onRemoveNameDictionary, nameDictionaries, nameImportProgress, nameImportError, nameImportMessage,
}: ReadingToolsSheetProps) {
  const fileRef = useRef<HTMLInputElement | null>(null);
  const nameFileRef = useRef<HTMLInputElement | null>(null);
  const [order, setOrder] = useState<DictionaryInfo[]>(dictionaries);
  const drag = useRef<{ id: string; y: number } | null>(null);
  const [ocrSettings, setOcrSettings] = useState<OcrSettings>(() => loadOcrSettings());
  const [appleVisionAvailable, setAppleVisionAvailable] = useState(false);
  const [ocrCacheStatus, setOcrCacheStatus] = useState<OcrModelCacheStatus | null>(null);
  const [precisionStatus, setPrecisionStatus] = useState<PrecisionModelStatus | null>(null);
  const [precisionBusy, setPrecisionBusy] = useState(false);
  const [precisionError, setPrecisionError] = useState('');

  useEffect(() => {
    if (!open) return;
    let active = true;
    const stopWatch = watchOcrSettings(next => {
      if (active) setOcrSettings(next);
    });
    void isAppleVisionAvailable().then(available => {
      if (active) setAppleVisionAvailable(available);
    }).catch(() => {
      if (active) setAppleVisionAvailable(false);
    });
    void getOcrModelStore().getStatus().then(status => {
      if (active) setOcrCacheStatus(status);
    }).catch(() => {
      if (active) setOcrCacheStatus(null);
    });
    void getPrecisionModelStatus().then(status => {
      if (active) setPrecisionStatus(status);
    }).catch(() => {
      if (active) setPrecisionStatus(null);
    });
    return () => {
      active = false;
      stopWatch();
    };
  }, [open]);

  const precisionActive = precisionStatus?.phase === 'downloading' || precisionStatus?.phase === 'verifying';
  useEffect(() => {
    if (!open || !precisionActive) return;
    let active = true;
    const timer = window.setInterval(() => {
      void getPrecisionModelStatus().then(status => {
        if (active) setPrecisionStatus(status);
      }).catch(() => undefined);
    }, 600);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [open, precisionActive]);

  const updateOcr = (patch: Partial<OcrSettings>) => {
    const next = { ...ocrSettings, ...patch };
    saveOcrSettings(next);
    setOcrSettings(next);
  };
  const listRef = useRef<HTMLDivElement | null>(null);
  const [source, setSource] = useState(dictionaries);
  if (source !== dictionaries) { setSource(dictionaries); setOrder(dictionaries); }

  const set = (patch: Partial<TranslationSettings>) => onSettingsChange({ ...settings, ...patch });

  // Drag a row by its icon: rows swap as the pointer crosses a neighbour's middle; the order is saved on release.
  const onDragMove = (event: React.PointerEvent) => {
    const current = drag.current;
    const list = listRef.current;
    if (!current || !list) return;
    const rows = Array.from(list.querySelectorAll<HTMLElement>('[data-dict]'));
    const index = order.findIndex(item => item.id === current.id);
    const target = rows.findIndex(row => {
      const rect = row.getBoundingClientRect();
      return event.clientY >= rect.top && event.clientY < rect.bottom;
    });
    if (target < 0 || target === index) return;
    const next = [...order];
    const [moved] = next.splice(index, 1);
    next.splice(target, 0, moved);
    setOrder(next);
  };
  const onDragEnd = () => {
    if (!drag.current) return;
    drag.current = null;
    onReorderDictionaries(order.map(item => item.id));
  };

  const canAiReview = Boolean(settings.llm.apiKey.trim()) || !llmNeedsApiKey(settings.llm);

  return (
    <Modal isOpen={open} onClose={onClose} title={t.toolsTitle} maxWidth="sm" hideHeader>
      <h3 className="mb-3.5 text-center text-lg font-semibold text-[var(--label)]">{t.toolsTitle}</h3>
      <Section>{t.toolsEngine}</Section>
      <LiquidSelector
        variant="solid"
        className="flex w-full min-w-0 items-stretch [&>[data-opt]]:flex [&>[data-opt]]:h-auto [&>[data-opt]]:min-h-[30px] [&>[data-opt]]:min-w-0 [&>[data-opt]]:flex-1 [&>[data-opt]]:items-center [&>[data-opt]]:justify-center [&>[data-opt]]:whitespace-normal [&>[data-opt]]:px-2 [&>[data-opt]]:py-1 [&>[data-opt]]:text-center [&>[data-opt]]:text-[13px] [&>[data-opt]]:leading-tight sm:[&>[data-opt]]:px-[13px] sm:[&>[data-opt]]:text-sm"
        ariaLabel={t.toolsEngine}
        value={settings.engine}
        onChange={engine => set({ engine })}
        options={[{ value: 'microsoft', label: t.toolsEngineMicrosoft }, { value: 'llm', label: t.toolsEngineLlm }]}
      />
      {settings.engine === 'llm' ? (
        <>
          <LlmFields settings={settings} onSettingsChange={onSettingsChange} locale={locale} t={t} loginNotice={loginNotice} />
          <div className="mt-2.5 flex items-center justify-between gap-2.5 rounded-[14px] bg-[var(--fill-2)] px-3 py-2.5">
            <div className="min-w-0 flex-1">
              <div className="text-sm font-semibold text-[var(--label)]">{t.quickDraft}</div>
              <div className="text-xs text-[var(--label-2)]">{t.quickDraftHint}</div>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={settings.quickDraft !== false}
              aria-label={t.quickDraft}
              className="switch reading-tools-switch shrink-0 origin-right scale-[.85]"
              onClick={() => set({ quickDraft: settings.quickDraft === false })}
            ><i /></button>
          </div>
        </>
      ) : (
        <p className="mx-0.5 mt-2 text-xs leading-normal text-[var(--label-3)]">{t.toolsMsNote}</p>
      )}
      {canAiReview && (
        <div className="mt-2.5 flex items-center justify-between gap-2.5 rounded-[14px] bg-[var(--fill-2)] px-3 py-2.5">
          <div className="min-w-0 flex-1">
            <div className="text-sm font-semibold text-[var(--label)]">{t.aiReadingReview}</div>
            <div className="text-xs text-[var(--label-2)]">{t.aiReadingReviewHint}</div>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={Boolean(settings.aiReadingReview)}
            aria-label={t.aiReadingReview}
            className="switch reading-tools-switch shrink-0 origin-right scale-[.85]"
            onClick={() => set({ aiReadingReview: !settings.aiReadingReview })}
          ><i /></button>
        </div>
      )}

      <Section>{t.toolsTarget}</Section>
      <LiquidSelector
        variant="solid"
        className="flex w-full min-w-0 items-stretch [&>[data-opt]]:flex [&>[data-opt]]:h-auto [&>[data-opt]]:min-h-[30px] [&>[data-opt]]:min-w-0 [&>[data-opt]]:flex-1 [&>[data-opt]]:items-center [&>[data-opt]]:justify-center [&>[data-opt]]:whitespace-normal [&>[data-opt]]:px-2 [&>[data-opt]]:py-1 [&>[data-opt]]:text-center [&>[data-opt]]:text-[13px] [&>[data-opt]]:leading-tight sm:[&>[data-opt]]:px-[13px] sm:[&>[data-opt]]:text-sm"
        ariaLabel={t.toolsTarget}
        value={settings.target}
        onChange={target => set({ target })}
        options={[{ value: 'zh-Hans', label: '简体中文' }, { value: 'zh-Hant', label: '繁體中文' }, { value: 'en', label: 'English' }]}
      />

      <Section>{t.toolsDicts}</Section>
      <div ref={listRef} className="rounded-[14px] bg-[var(--fill-2)]" onPointerMove={onDragMove} onPointerUp={onDragEnd} onPointerCancel={onDragEnd}>
        {order.map((dict, index) => (
          <div key={dict.id} data-dict={dict.id} className={`flex min-h-[52px] items-center gap-2.5 px-3 py-2.5 ${index ? 'border-t border-[var(--sep)]' : ''}`}>
            <span
              className="flex cursor-grab touch-none text-[var(--label)] active:cursor-grabbing"
              onPointerDown={event => { if (order.length > 1) { drag.current = { id: dict.id, y: event.clientY }; (event.currentTarget.parentElement?.parentElement as HTMLElement | null)?.setPointerCapture(event.pointerId); } }}
            >
              <IconDictionary size={18} />
            </span>
            <div className="min-w-0 flex-1">
              <div className="truncate text-sm font-semibold text-[var(--label)]">{dict.title}</div>
              <div className="truncate text-xs text-[var(--label-2)]">
                {dict.builtin
                  ? fill(t.toolsDictBuiltin, { count: entryCount(t, locale, dict.count), license: dict.license || 'CC BY-SA' })
                  : fill(t.toolsDictImported, { count: entryCount(t, locale, dict.count) })}
              </div>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={dict.enabled}
              aria-label={dict.title}
              className="switch reading-tools-switch shrink-0 origin-right scale-[.85]"
              onClick={() => onToggleDictionary(dict.id, !dict.enabled)}
            ><i /></button>
            {!dict.builtin && (
              <button type="button" aria-label={t.toolsDeleteDict} className="shrink-0 p-1 text-[var(--label-3)]" onClick={() => onRemoveDictionary(dict.id)}>
                <IconTrash size={18} />
              </button>
            )}
          </div>
        ))}
      </div>
      <input
        ref={fileRef}
        type="file"
        accept=".zip,application/zip"
        className="hidden"
        onChange={event => { const file = event.target.files?.[0]; if (file) onImportDictionary(file); event.target.value = ''; }}
      />
      <div className="mb-1 mt-3 flex justify-center">
        <button type="button" className="btn h-auto min-h-[34px] max-w-full py-1.5 text-center leading-snug" disabled={importProgress !== null} onClick={() => fileRef.current?.click()}>
          <IconImport size={17} />
          {importProgress !== null ? fill(t.toolsImportingDict, { percent: Math.round(importProgress * 100) }) : t.toolsImportDict}
        </button>
      </div>
      {importError && <p role="alert" className="break-words text-center text-xs text-[var(--danger)]">{importError}</p>}
      {order.length > 1 && <p className="text-center text-xs text-[var(--label-3)]">{t.toolsDictOrderNote}</p>}

      <Section>{t.toolsNameDicts}</Section>
      <p className="mx-0.5 mb-2 text-xs leading-normal text-[var(--label-3)]">{t.toolsNameDictHint}</p>
      {nameDictionaries.length > 0 && (
        <div className="mb-2 rounded-[14px] bg-[var(--fill-2)]">
          {nameDictionaries.map((item, index) => (
            <div key={item.id} className={`flex min-h-[44px] items-center gap-2.5 px-3 py-2 ${index ? 'border-t border-[var(--sep)]' : ''}`}>
              <span className="min-w-0 flex-1 truncate text-xs font-medium text-[var(--label)]">{item.title}</span>
              <button type="button" aria-label={`${t.toolsDeleteDict} ${item.title}`} className="shrink-0 p-1 text-[var(--label-3)]" onClick={() => onRemoveNameDictionary(item.id)}>
                <IconTrash size={17} />
              </button>
            </div>
          ))}
        </div>
      )}
      <input
        ref={nameFileRef}
        type="file"
        accept=".zip,application/zip"
        className="hidden"
        onChange={event => { const file = event.target.files?.[0]; if (file) onImportNameDictionary(file); event.target.value = ''; }}
      />
      <div className="mb-1 mt-3 flex justify-center">
        <button type="button" className="btn h-auto min-h-[34px] max-w-full py-1.5 text-center leading-snug" disabled={nameImportProgress !== null} onClick={() => nameFileRef.current?.click()}>
          <IconImport size={17} />
          {nameImportProgress !== null ? fill(t.toolsNameDictImporting, { percent: Math.round(nameImportProgress * 100) }) : t.toolsNameDictImport}
        </button>
      </div>
      {nameImportError && <p role="alert" className="break-words text-center text-xs text-[var(--danger)]">{nameImportError}</p>}
      {nameImportMessage && <p role="status" className="break-words text-center text-xs text-[var(--ok)]">{nameImportMessage}</p>}

      <Section>{t.toolsOcrSection}</Section>
      <div className="rounded-[14px] bg-[var(--fill-2)] px-3 py-2.5">
        {appleVisionAvailable && (
          <div className="mb-2.5 border-b border-[var(--sep)] pb-2.5">
            <div className="mb-1.5 text-xs font-medium text-[var(--label-2)]">{t.toolsOcrEngine}</div>
            <LiquidSelector
              axis="y"
              variant="solid"
              ariaLabel={t.toolsOcrEngine}
              className="flex w-full !rounded-[14px] [&>[data-opt]]:h-auto [&>[data-opt]]:min-h-[34px] [&>[data-opt]]:w-full [&>[data-opt]]:whitespace-normal [&>[data-opt]]:!rounded-[11px] [&>[data-opt]]:px-3 [&>[data-opt]]:py-1.5 [&>[data-opt]]:text-left [&>[data-opt]]:text-[13px] [&>[data-opt]]:leading-snug"
              indicatorClassName="!rounded-[11px]"
              value={ocrSettings.engine}
              onChange={value => updateOcr({ engine: value as OcrEnginePreference })}
              options={[
                { value: 'auto', label: t.toolsOcrEngineAuto },
                { value: 'ndlocr-lite', label: t.toolsOcrEngineNdlocr },
                { value: 'apple-vision', label: t.toolsOcrEngineAppleVision },
              ]}
            />
          </div>
        )}
        <div className="flex min-h-[40px] items-center justify-between gap-2.5">
          <div className="min-w-0 flex-1">
            <div className="text-sm font-medium text-[var(--label)]">{t.toolsOcrFilterRuby}</div>
            <div className="text-xs leading-normal text-[var(--label-3)]">{t.toolsOcrFilterRubyHint}</div>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={ocrSettings.filterRuby}
            aria-label={t.toolsOcrFilterRuby}
            className="switch reading-tools-switch shrink-0 origin-right scale-[.85]"
            onClick={() => updateOcr({ filterRuby: !ocrSettings.filterRuby })}
          ><i /></button>
        </div>
        <div className="mt-2 flex min-h-[40px] items-center justify-between gap-2.5 border-t border-[var(--sep)] pt-2">
          <div className="min-w-0 flex-1 text-sm font-medium text-[var(--label)]">{t.toolsOcrAutoScannedPdf}</div>
          <button
            type="button"
            role="switch"
            aria-checked={ocrSettings.autoOcrScannedPdf}
            aria-label={t.toolsOcrAutoScannedPdf}
            className="switch reading-tools-switch shrink-0 origin-right scale-[.85]"
            onClick={() => updateOcr({ autoOcrScannedPdf: !ocrSettings.autoOcrScannedPdf })}
          ><i /></button>
        </div>
        <div className="mt-2 border-t border-[var(--sep)] pt-2">
          <div className="flex min-h-[40px] items-center justify-between gap-2.5">
            <div className="min-w-0 flex-1">
              <div className="text-sm font-medium text-[var(--label)]">{t.toolsOcrPrecision}</div>
              <div className="text-xs leading-normal text-[var(--label-3)]">{t.toolsOcrPrecisionHint}</div>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={ocrSettings.preciseGlyphAlignment && precisionStatus?.phase === 'ready'}
              aria-label={t.toolsOcrPrecision}
              disabled={precisionStatus?.phase !== 'ready'}
              className="switch reading-tools-switch shrink-0 origin-right scale-[.85] disabled:opacity-45"
              onClick={() => updateOcr({ preciseGlyphAlignment: !ocrSettings.preciseGlyphAlignment })}
            ><i /></button>
          </div>
          <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--label-2)]">
            {!precisionStatus?.supported ? (
              <span className="min-w-0 flex-1 break-words leading-snug text-[var(--label-3)]">{t.toolsOcrPrecisionWebHint}</span>
            ) : precisionStatus.phase === 'unverified' ? (
              <span className="min-w-0 flex-1 break-words leading-snug text-[var(--label-3)]">{t.toolsOcrPrecisionUnverified}</span>
            ) : precisionStatus.phase === 'ready' ? (
              <>
                <span className="min-w-0 flex-1 break-words leading-snug">
                  {fill(t.toolsOcrPrecisionReady, { size: Math.max(1, Math.round(precisionStatus.totalBytes / (1024 * 1024))) })}
                </span>
                <button
                  type="button"
                  className="btn shrink-0 !h-7 !px-2.5 text-xs"
                  disabled={precisionBusy}
                  onClick={async () => {
                    setPrecisionBusy(true);
                    setPrecisionError('');
                    try {
                      if (ocrSettings.preciseGlyphAlignment) updateOcr({ preciseGlyphAlignment: false });
                      setPrecisionStatus(await deletePrecisionModel());
                    } catch (error) {
                      setPrecisionError(error instanceof Error ? error.message : String(error));
                    } finally {
                      setPrecisionBusy(false);
                    }
                  }}
                >
                  {t.toolsOcrPrecisionDelete}
                </button>
              </>
            ) : precisionStatus.phase === 'downloading' || precisionStatus.phase === 'verifying' ? (
              <>
                <span className="min-w-0 flex-1 break-words leading-snug">
                  {precisionStatus.phase === 'verifying'
                    ? t.toolsOcrPrecisionVerifying
                    : fill(t.toolsOcrPrecisionDownloading, { percent: Math.round(precisionStatus.progress * 100) })}
                </span>
                <button
                  type="button"
                  className="btn shrink-0 !h-7 !px-2.5 text-xs"
                  disabled={precisionBusy}
                  onClick={async () => {
                    setPrecisionBusy(true);
                    try {
                      setPrecisionStatus(await cancelPrecisionModelDownload());
                    } finally {
                      setPrecisionBusy(false);
                    }
                  }}
                >
                  {t.toolsOcrPrecisionCancel}
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  className="btn shrink-0 !h-7 !px-2.5 text-xs"
                  disabled={precisionBusy}
                  onClick={async () => {
                    setPrecisionBusy(true);
                    setPrecisionError('');
                    try {
                      setPrecisionStatus(await startPrecisionModelDownload());
                    } catch (error) {
                      setPrecisionError(error instanceof Error ? error.message : String(error));
                    } finally {
                      setPrecisionBusy(false);
                    }
                  }}
                >
                  {t.toolsOcrPrecisionDownload}
                </button>
                {(precisionError || precisionStatus.error) && (
                  <span role="alert" className="min-w-0 flex-1 break-words text-[var(--danger)]">
                    {fill(t.toolsOcrPrecisionError, { error: precisionError || precisionStatus.error || 'unknown' })}
                  </span>
                )}
              </>
            )}
          </div>
        </div>
        {ocrCacheStatus && !ocrCacheStatus.bundled && (
          <div className="mt-2 flex items-center justify-between gap-2 border-t border-[var(--sep)] pt-2 text-xs text-[var(--label-2)]">
            <span className="min-w-0 flex-1 break-words leading-snug">
              {ocrCacheStatus.cached && ocrCacheStatus.cachedBytes > 0
                ? fill(t.toolsOcrCacheStatus, { size: Math.max(1, Math.round(ocrCacheStatus.cachedBytes / (1024 * 1024))) })
                : t.toolsOcrCacheNotDownloaded}
            </span>
            {ocrCacheStatus.cached && (
              <button
                type="button"
                className="btn shrink-0 !h-7 !px-2.5 text-xs"
                onClick={async () => {
                  await getOcrModelStore().clearCache();
                  const next = await getOcrModelStore().getStatus();
                  setOcrCacheStatus(next);
                }}
              >
                {t.toolsOcrClearCache}
              </button>
            )}
          </div>
        )}
      </div>

      <div className="mt-4 flex">
        <button type="button" className="btn btn-ink h-11 flex-1 justify-center" onClick={onClose}>{t.toolsDone}</button>
      </div>
    </Modal>
  );
}
