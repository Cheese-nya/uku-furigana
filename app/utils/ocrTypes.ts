export type OcrEnginePreference = 'auto' | 'ndlocr-lite' | 'apple-vision';
export type OcrEngineUsed = 'ndlocr-lite' | 'apple-vision';
export type OcrBackendKind = 'webgpu' | 'wasm-mt' | 'wasm-st' | 'apple-vision';

export interface OcrFigureBox {
  x: number;
  y: number;
  width: number;
  height: number;
  confidence: number;
  className?: string;
}

export type OcrLineRole =
  | 'main'
  | 'title'
  | 'caption'
  | 'note'
  | 'ruby'
  | 'ad'
  | 'figure'
  | 'running-head'
  | 'unknown';

/** Coordinates in a line's deskewed frame, normalized to its inline and cross lengths. */
export interface OcrGlyphCell {
  start: number;
  end: number;
  near: number;
  far: number;
  centre?: number;
  reliable: boolean;
  /** True when precision glyph detector flagged this character as a printed ruby base. */
  hasPrintedRubyBase?: boolean;
}

export interface OcrLineGeometry {
  /** Rotation in radians about the center of the source box. */
  angle: number;
  /** One cell for each Unicode code point in the trimmed text. */
  cells: OcrGlyphCell[];
}

export interface OcrPrintedRubyBox {
  /** Pixel coordinates in the source image (top-left origin). */
  x: number;
  y: number;
  width: number;
  height: number;
  confidence: number;
  vertical: boolean;
  kind?: 'ruby' | 'emphasis';
  source?: 'deim' | 'heuristic' | 'detector';
  text?: string;
}

export interface OcrRawBox {
  /** Pixel coordinates in the source image (top-left origin). */
  x: number;
  y: number;
  width: number;
  height: number;
  text: string;
  confidence: number;
  role: OcrLineRole;
  vertical: boolean;
  /** Optional NDLOCR-Lite DEIM predicted character bucket (3: <=30, 2: <=50, 1: <=100). */
  predCharCount?: number;
  /** Character boundaries along the line, in fractions of this box. */
  glyphEdges?: number[];
  /** Ink edges across the line, from left to right or top to bottom, in fractions of this box. */
  inkAcross?: [number, number];
  lineGeometry?: OcrLineGeometry;
  precisionGeometry?: OcrLineGeometry;
}

export interface OcrPageResult {
  pageIndex?: number;
  recognitionVersion?: string;
  glyphLayoutVersion?: number;
  precisionLayoutVersion?: string;
  inkMask?: { width: number; height: number; bits: string };
  pageWidth: number;
  pageHeight: number;
  boxes: OcrRawBox[];
  printedRubies?: OcrPrintedRubyBox[];
  figures?: OcrFigureBox[];
  engineUsed: OcrEngineUsed;
  elapsedMs: number;
  warnings: string[];
}

export interface OcrSettings {
  engine: OcrEnginePreference;
  preciseGlyphAlignment: boolean;
  /** Filter out furigana / ruby printed on the source image. */
  filterRuby: boolean;
  /** Automatically invoke local OCR when importing a scanned or mixed PDF. */
  autoOcrScannedPdf: boolean;
}

export interface OcrProgress {
  stage: 'loading-model' | 'detect' | 'recognize';
  current: number;
  total?: number;
}
