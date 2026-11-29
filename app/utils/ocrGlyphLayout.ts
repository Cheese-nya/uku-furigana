import type { OcrPageResult, OcrRawBox } from './ocrTypes';

export const OCR_GLYPH_LAYOUT_VERSION = 1;

/** Approximate mixed Japanese/Latin advances when the scan has no useful inter-glyph gaps. */
export function approximateOcrGlyphEdges(text: string, vertical: boolean): number[] {
  const edges = [0];
  let width = 0;
  for (const char of text) {
    width += /\s/u.test(char) ? 0.5 : !vertical && /^[\x20-\x7e\uff61-\uff9f]$/u.test(char) ? 0.58 : 1;
    edges.push(width);
  }
  return width ? edges.map(edge => edge / width) : edges;
}

function measureGlyphEdges(
  rgba: Uint8ClampedArray, width: number, height: number, page: OcrPageResult, box: OcrRawBox,
): number[] | undefined {
  const text = box.text.trim();
  const expected = approximateOcrGlyphEdges(text, box.vertical);
  if (expected.length < 2 || expected.length > 201 ||
      ![box.x, box.y, box.width, box.height].every(Number.isFinite) || box.width <= 0 || box.height <= 0) return;

  const x = Math.max(0, Math.round(box.x * width / page.pageWidth));
  const y = Math.max(0, Math.round(box.y * height / page.pageHeight));
  const w = Math.min(width, Math.round((box.x + box.width) * width / page.pageWidth)) - x;
  const h = Math.min(height, Math.round((box.y + box.height) * height / page.pageHeight)) - y;
  const inlinePixels = box.vertical ? h : w;
  const crossPixels = box.vertical ? w : h;
  const bins = Math.min(600, inlinePixels);
  const samples = Math.min(32, crossPixels);
  if (bins < expected.length * 3 || samples < 5) return;

  const luminance = new Uint8Array(bins * samples);
  const histogram = new Uint32Array(256);
  for (let i = 0; i < bins; i++) {
    const along = Math.floor((i + 0.5) * inlinePixels / bins);
    for (let j = 0; j < samples; j++) {
      const across = Math.floor((j + 0.5) * crossPixels / samples);
      const px = x + (box.vertical ? across : along);
      const py = y + (box.vertical ? along : across);
      const offset = (py * width + px) * 4;
      const alpha = rgba[offset + 3] / 255;
      const light = (77 * rgba[offset] + 150 * rgba[offset + 1] + 29 * rgba[offset + 2]) / 256;
      const value = Math.round(light * alpha + 255 * (1 - alpha));
      luminance[i * samples + j] = value;
      histogram[value]++;
    }
  }

  // A scan can have dark ink on light paper or light ink on a dark page.
  let background = 0;
  let seen = 0;
  while (background < 255 && (seen += histogram[background]) < luminance.length / 2) background++;
  const projection = new Float32Array(bins);
  for (let i = 0; i < bins; i++) {
    let ink = 0;
    for (let j = 0; j < samples; j++) {
      ink += Math.max(0, Math.abs(luminance[i * samples + j] - background) - 38);
    }
    projection[i] = ink;
  }
  const peak = Math.max(...projection);
  if (peak < samples * 12) return;
  const threshold = peak * 0.12;
  const first = projection.findIndex(ink => ink > threshold);
  let last = bins - 1;
  while (last > first && projection[last] <= threshold) last--;
  const span = last + 1 - first;
  if (span < bins * 0.5 || span < expected.length * 2) return;

  const edges = [Math.max(0, first - 1) / bins];
  for (let i = 1; i < expected.length - 1; i++) {
    const nominal = first + span * expected[i];
    const radius = 0.23 * span * Math.min(expected[i] - expected[i - 1], expected[i + 1] - expected[i]);
    let best = nominal;
    let bestScore = Infinity;
    for (let j = Math.max(1, Math.ceil(nominal - radius)); j <= Math.min(bins - 2, nominal + radius); j++) {
      const ink = (projection[j - 1] + 2 * projection[j] + projection[j + 1]) / (4 * peak);
      const score = ink + 0.28 * Math.abs(j - nominal) / Math.max(1, radius);
      if (score < bestScore) {
        best = j;
        bestScore = score;
      }
    }
    edges.push(best / bins);
  }
  edges.push(Math.min(bins, last + 2) / bins);
  return edges;
}

export function withOcrGlyphLayout(page: OcrPageResult, pixels: ImageData): OcrPageResult {
  const { data, width, height } = pixels;
  if (!(page.pageWidth > 0 && page.pageHeight > 0) || !data.length) return page;
  return {
    ...page,
    glyphLayoutVersion: OCR_GLYPH_LAYOUT_VERSION,
    boxes: page.boxes.map(box => {
      if (!box || typeof box.text !== 'string') return box;
      const glyphEdges = measureGlyphEdges(data, width, height, page, box);
      return glyphEdges ? { ...box, glyphEdges } : box;
    }),
  };
}
