import { extractGeometricRubyBoxes } from './ocrLayout';
import { measureOcrInk } from './ocrInkMask';
import type { OcrPageResult, OcrPrintedRubyBox, OcrRawBox } from './ocrTypes';

export const OCR_GLYPH_LAYOUT_VERSION = 6;

/** Approximate mixed Japanese/Latin advances when the scan has no useful inter-glyph gaps. */
export function approximateOcrGlyphEdges(text: string, vertical: boolean): number[] {
  const edges = [0];
  let width = 0;
  for (const char of text) {
    if (/\s/u.test(char) || (vertical && /["'()[\]{}]/u.test(char))) width += 0.5;
    else if (!vertical && /^[\x20-\x7e\uff61-\uff9f]$/u.test(char)) width += 0.58;
    else width += 1;
    edges.push(width);
  }
  return width ? edges.map(edge => edge / width) : edges;
}

export function getOcrGlyphEdges(box: OcrRawBox, text: string, glyphCount: number): number[] {
  const stored = box.glyphEdges;
  return Array.isArray(stored) && stored.length === glyphCount + 1 &&
    stored.every((edge, index) => Number.isFinite(edge) && edge >= 0 && edge <= 1 && (index === 0 || edge > stored[index - 1]))
    ? stored : approximateOcrGlyphEdges(text, box.vertical);
}

export function measureGlyphLayout(
  { data: rgba, width, height }: ImageData,
  page: Pick<OcrPageResult, 'pageWidth' | 'pageHeight'>,
  box: Pick<OcrRawBox, 'text' | 'x' | 'y' | 'width' | 'height' | 'vertical'>,
): Pick<OcrRawBox, 'glyphEdges' | 'inkAcross' | 'lineGeometry'> | undefined {
  const text = box.text.trim();
  const expected = approximateOcrGlyphEdges(text, box.vertical);
  if (expected.length < 2 || expected.length > 201 ||
      ![box.x, box.y, box.width, box.height].every(Number.isFinite) || box.width <= 0 || box.height <= 0) return;

  if (!(page.pageWidth > 0 && page.pageHeight > 0)) return;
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
  const ink = (light: number) => Math.max(0, Math.abs(light - background) - 38);
  // Fit the cross-axis drift of local ink centres with a median slope. Sampling broad
  // sections, rather than individual strokes, keeps punctuation and small ruby from
  // setting the angle of an entire line.
  const centres: Array<{ along: number; across: number }> = [];
  for (let group = 1; group < 11; group++) {
    const from = Math.floor(bins * group / 12);
    const to = Math.floor(bins * (group + 1) / 12);
    let weight = 0;
    let moment = 0;
    for (let i = from; i < to; i++) {
      for (let j = 0; j < samples; j++) {
        const strength = ink(luminance[i * samples + j]);
        weight += strength;
        moment += strength * (j + 0.5);
      }
    }
    if (weight > (to - from) * samples * 5) {
      centres.push({ along: (from + to) / (2 * bins), across: moment / (weight * samples) });
    }
  }
  const slopes = centres.flatMap((a, i) => centres.slice(i + 1)
    .filter(b => b.along - a.along >= 0.35)
    .map(b => (b.across - a.across) / (b.along - a.along))).sort((a, b) => a - b);
  const slope = centres.length >= 5 && slopes.length
    ? Math.max(-0.4, Math.min(0.4, slopes[Math.floor(slopes.length / 2)])) : 0;
  const drift = slope * crossPixels / inlinePixels;
  const angle = Math.abs(drift) >= 0.004 ? Math.atan(box.vertical ? -drift : drift) : 0;
  const projection = new Float32Array(bins);
  const crossProjection = new Float32Array(samples);
  const deskewed = new Float32Array(bins * samples);
  for (let i = 0; i < bins; i++) {
    const shift = angle ? Math.round(slope * ((i + 0.5) / bins - 0.5) * samples) : 0;
    for (let j = 0; j < samples; j++) {
      const row = j + shift;
      if (row < 0 || row >= samples) continue;
      const contrast = ink(luminance[i * samples + row]);
      projection[i] += contrast;
      crossProjection[j] += contrast;
      deskewed[i * samples + j] = contrast;
    }
  }
  const peak = Math.max(...projection);
  if (peak < samples * 12) return;
  const crossThreshold = Math.max(...crossProjection) * 0.14;
  const crossFirst = crossProjection.findIndex(val => val > crossThreshold);
  let crossLast = samples - 1;
  while (crossLast > crossFirst && crossProjection[crossLast] <= crossThreshold) crossLast--;
  const inkAcross: OcrRawBox['inkAcross'] = crossLast - crossFirst + 1 >= samples * 0.3
    ? [crossFirst / samples, (crossLast + 1) / samples] : undefined;
  const layout = inkAcross ? { inkAcross } : {};
  const threshold = peak * 0.12;
  const first = projection.findIndex(val => val > threshold);
  let last = bins - 1;
  while (last > first && projection[last] <= threshold) last--;
  const span = last + 1 - first;
  if (span < bins * 0.5 || span < expected.length * 2) return layout;

  const edges = [Math.max(0, first - 1) / bins];
  for (let i = 1; i < expected.length - 1; i++) {
    const nominal = first + span * expected[i];
    const radius = 0.23 * span * Math.min(expected[i] - expected[i - 1], expected[i + 1] - expected[i]);
    let best = nominal;
    let bestScore = Infinity;
    for (let j = Math.max(1, Math.ceil(nominal - radius)); j <= Math.min(bins - 2, nominal + radius); j++) {
      const gapInk = (projection[j - 1] + 2 * projection[j] + projection[j + 1]) / (4 * peak);
      const score = gapInk + 0.28 * Math.abs(j - nominal) / Math.max(1, radius);
      if (score < bestScore) {
        best = j;
        bestScore = score;
      }
    }
    edges.push(best / bins);
  }
  edges.push(Math.min(bins, last + 2) / bins);
  if (edges.some((edge, index) => index > 0 && edge <= edges[index - 1])) return layout;
  const cells = edges.slice(0, -1).map((start, index) => {
    const end = edges[index + 1];
    const profile = new Float32Array(samples);
    for (let i = Math.floor(start * bins); i < Math.ceil(end * bins) && i < bins; i++) {
      for (let j = 0; j < samples; j++) profile[j] += deskewed[i * samples + j];
    }
    const cellThreshold = Math.max(...profile) * 0.16;
    const low = profile.findIndex(value => value > cellThreshold);
    let high = samples - 1;
    while (high > low && profile[high] <= cellThreshold) high--;
    return {
      start, end,
      near: low >= 0 ? low / samples : inkAcross?.[0] ?? 0,
      far: low >= 0 ? (high + 1) / samples : inkAcross?.[1] ?? 1,
      reliable: low >= 0 && high > low,
    };
  });
  return { ...layout, glyphEdges: edges, lineGeometry: { angle, cells } };
}

function mergePrintedRubyBoxes(
  existing: readonly OcrPrintedRubyBox[] | undefined,
  heuristic: readonly OcrPrintedRubyBox[],
): OcrPrintedRubyBox[] | undefined {
  const base = existing ? [...existing] : [];
  for (const candidate of heuristic) {
    const duplicate = base.some(item => {
      const ix = Math.max(0, Math.min(item.x + item.width, candidate.x + candidate.width) - Math.max(item.x, candidate.x));
      const iy = Math.max(0, Math.min(item.y + item.height, candidate.y + candidate.height) - Math.max(item.y, candidate.y));
      const inter = ix * iy;
      const union = item.width * item.height + candidate.width * candidate.height - inter;
      return union > 0 && inter / union >= 0.4;
    });
    if (!duplicate) base.push(candidate);
  }
  return base.length ? base : undefined;
}

export function withOcrGlyphLayout(page: OcrPageResult, pixels: ImageData): OcrPageResult {
  if (!(page.pageWidth > 0 && page.pageHeight > 0) || !pixels.data.length) return page;
  const heuristicRubies = extractGeometricRubyBoxes(page.boxes);
  const printedRubies = mergePrintedRubyBoxes(page.printedRubies, heuristicRubies);
  return {
    ...page,
    glyphLayoutVersion: OCR_GLYPH_LAYOUT_VERSION,
    inkMask: measureOcrInk(pixels),
    ...(printedRubies ? { printedRubies } : {}),
    boxes: page.boxes.map(box => {
      if (!box || typeof box.text !== 'string') return box;
      const layout = measureGlyphLayout(pixels, page, box);
      return layout ? { ...box, ...layout } : box;
    }),
  };
}

export function lineFramePoint(
  box: OcrRawBox, angle: number, inline: number, cross: number, inverse = false,
): [number, number] {
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;
  const x = (box.vertical ? cross : inline) - cx;
  const y = (box.vertical ? inline : cross) - cy;
  const sin = Math.sin(inverse ? -angle : angle);
  const cos = Math.cos(angle);
  const px = cx + x * cos - y * sin;
  const py = cy + x * sin + y * cos;
  return box.vertical ? [py, px] : [px, py];
}

export function lineGeometryFor(box: OcrRawBox, precise = false): NonNullable<OcrRawBox['lineGeometry']> {
  const text = box.text.trim();
  const length = Array.from(text).length;
  const geometry = (precise && box.precisionGeometry) || box.lineGeometry;
  if (geometry && Number.isFinite(geometry.angle) && Math.abs(geometry.angle) <= 0.23
      && Array.isArray(geometry.cells) && geometry.cells.length === length
      && geometry.cells.every((cell, i) => cell && cell.start >= 0 && cell.end <= 1 &&
        cell.start < cell.end && (cell.centre === undefined || (cell.centre >= cell.start && cell.centre <= cell.end)) &&
        cell.near >= 0 && cell.far <= 1 && cell.near < cell.far &&
        (i === 0 || cell.start >= geometry.cells[i - 1].end - 1e-7))) return geometry;
  const edges = getOcrGlyphEdges(box, text, length);
  const [near, far] = box.inkAcross && box.inkAcross[0] >= 0 && box.inkAcross[0] < box.inkAcross[1] && box.inkAcross[1] <= 1
    ? box.inkAcross : [0, 1];
  return {
    angle: 0,
    cells: edges.slice(0, -1).map((start, index) => ({
      start, end: edges[index + 1], near, far, reliable: Boolean(box.glyphEdges),
    })),
  };
}
