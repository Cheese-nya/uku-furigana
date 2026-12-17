import type { OcrPageResult } from './ocrTypes';

const MAX_DIMENSION = 800;
const BACKGROUND_TILE = 24;

export function measureOcrInk({ data, width, height }: ImageData): NonNullable<OcrPageResult['inkMask']> {
  const scale = Math.min(1, MAX_DIMENSION / Math.max(width, height));
  const w = Math.max(1, Math.round(width * scale));
  const h = Math.max(1, Math.round(height * scale));
  const gray = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const sourceY = Math.floor((y + 0.5) * height / h);
    for (let x = 0; x < w; x++) {
      const ix = (sourceY * width + Math.floor((x + 0.5) * width / w)) * 4;
      const alpha = data[ix + 3] / 255;
      const light = (77 * data[ix] + 150 * data[ix + 1] + 29 * data[ix + 2]) / 256;
      gray[y * w + x] = Math.round(light * alpha + 255 * (1 - alpha));
    }
  }
  const bits = new Uint8Array(Math.ceil(w * h / 8));
  const histogram = new Uint16Array(256);
  for (let top = 0; top < h; top += BACKGROUND_TILE) {
    for (let left = 0; left < w; left += BACKGROUND_TILE) {
      const right = Math.min(w, left + BACKGROUND_TILE);
      const bottom = Math.min(h, top + BACKGROUND_TILE);
      histogram.fill(0);
      for (let y = top; y < bottom; y++) {
        for (let x = left; x < right; x++) histogram[gray[y * w + x]]++;
      }
      const count = (right - left) * (bottom - top);
      let median = 0;
      let seen = histogram[0];
      while (median < 255 && seen < count * 0.5) seen += histogram[++median];
      let background = median;
      if (median > 85) {
        while (background < 255 && seen < count * 0.75) seen += histogram[++background];
      }
      for (let y = top; y < bottom; y++) {
        for (let x = left; x < right; x++) {
          const index = y * w + x;
          const contrast = median > 85 ? background - gray[index] : gray[index] - background;
          if (contrast >= 44) bits[index >> 3] |= 1 << (index & 7);
        }
      }
    }
  }
  let binary = '';
  for (let i = 0; i < bits.length; i += 8192) {
    binary += String.fromCharCode(...bits.subarray(i, i + 8192));
  }
  return { width: w, height: h, bits: btoa(binary) };
}

export function readOcrInk(mask: OcrPageResult['inkMask']): string | undefined {
  if (!mask || !Number.isInteger(mask.width) || !Number.isInteger(mask.height) ||
      mask.width < 1 || mask.height < 1 || mask.width > MAX_DIMENSION || mask.height > MAX_DIMENSION ||
      typeof mask.bits !== 'string' || mask.bits.length > Math.ceil(MAX_DIMENSION ** 2 / 24) * 4) return;
  try {
    const binary = atob(mask.bits);
    if (binary.length === Math.ceil(mask.width * mask.height / 8)) return binary;
  } catch {
    // An invalid cache entry can still use its line geometry.
  }
}
