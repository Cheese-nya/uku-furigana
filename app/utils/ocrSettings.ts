import { getPlatform } from './appInfo';
import type { OcrSettings } from './ocrTypes';

const SETTINGS_EVENT = 'uku-ocr-settings-change';
let desktopPrecision: boolean | undefined;
let desktopLoad: Promise<void> | undefined;
let desktopWrite: Promise<void> = Promise.resolve();
let revision = 0;

const STORAGE_KEY = 'uku_ocr_settings_v1';

export const DEFAULT_OCR_SETTINGS: OcrSettings = {
  engine: 'auto',
  preciseGlyphAlignment: false,
  filterRuby: true,
  autoOcrScannedPdf: true,
};

export function loadOcrSettings(): OcrSettings {
  if (typeof localStorage === 'undefined') {
    return { ...DEFAULT_OCR_SETTINGS, preciseGlyphAlignment: desktopPrecision ?? false };
  }
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_OCR_SETTINGS, preciseGlyphAlignment: desktopPrecision ?? false };
    const parsed = JSON.parse(raw) as Partial<OcrSettings>;
    const engine =
      parsed.engine === 'auto' || parsed.engine === 'ndlocr-lite' || parsed.engine === 'apple-vision'
        ? parsed.engine
        : DEFAULT_OCR_SETTINGS.engine;
    return {
      engine,
      preciseGlyphAlignment: desktopPrecision ?? parsed.preciseGlyphAlignment === true,
      filterRuby: typeof parsed.filterRuby === 'boolean' ? parsed.filterRuby : DEFAULT_OCR_SETTINGS.filterRuby,
      autoOcrScannedPdf:
        typeof parsed.autoOcrScannedPdf === 'boolean'
          ? parsed.autoOcrScannedPdf
          : DEFAULT_OCR_SETTINGS.autoOcrScannedPdf,
    };
  } catch {
    return { ...DEFAULT_OCR_SETTINGS, preciseGlyphAlignment: desktopPrecision ?? false };
  }
}

export function saveOcrSettings(next: OcrSettings): void {
  const previous = loadOcrSettings();
  if (typeof localStorage !== 'undefined') {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    } catch {
      // Private browsing or quota errors should never block OCR usage.
    }
  }
  if (typeof window === 'undefined') return;
  if (getPlatform() === 'desktop' && previous.preciseGlyphAlignment !== next.preciseGlyphAlignment) {
    revision++;
    desktopPrecision = next.preciseGlyphAlignment;
    desktopWrite = desktopWrite.then(async () => {
      await fetch('/api/ocr-preferences', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ preciseGlyphAlignment: next.preciseGlyphAlignment }),
      });
    }).catch(() => undefined);
  }
  window.dispatchEvent(new Event(SETTINGS_EVENT));
}

export function watchOcrSettings(onChange: (settings: OcrSettings) => void): () => void {
  let subscribed = true;
  const publish = () => {
    if (subscribed) onChange(loadOcrSettings());
  };
  window.addEventListener(SETTINGS_EVENT, publish);
  queueMicrotask(publish);
  if (getPlatform() === 'desktop' && !desktopLoad) {
    const current = revision;
    desktopLoad = fetch('/api/ocr-preferences').then(async response => {
      if (!response.ok) return;
      const value = await response.json();
      if (current === revision && typeof value?.preciseGlyphAlignment === 'boolean') {
        desktopPrecision = value.preciseGlyphAlignment;
        window.dispatchEvent(new Event(SETTINGS_EVENT));
      }
    }).catch(() => undefined);
  }
  return () => {
    subscribed = false;
    window.removeEventListener(SETTINGS_EVENT, publish);
  };
}
