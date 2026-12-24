import type { BookFormat } from './libraryDatabase';

type DocumentFormat = Exclude<BookFormat, 'image'>;
export type BatchExportFormat = DocumentFormat | 'original';

/** Android providers can supply a MIME type without a file extension. */
export function batchSourceName({ name, type }: Pick<File, 'name' | 'type'>): string {
  if (name.includes('.')) return name;
  switch (type.toLowerCase().split(';')[0]) {
    case 'text/markdown': return name + '.md';
    case 'text/vtt': return name + '.vtt';
    case 'application/x-subrip': return name + '.srt';
    default: return name;
  }
}

/** Library imports normalize Markdown and WebVTT to TXT and SRT respectively.
 * Direct file picks still have the original extension. */
export function resolveBatchExportFormat(
  target: BatchExportFormat,
  source: BookFormat,
  name: string,
): DocumentFormat | 'md' | 'vtt' {
  if (target !== 'original') return target;
  if (source === 'image') return 'txt';
  if (source === 'txt' && /\.md$/i.test(name)) return 'md';
  if (source === 'srt' && /\.vtt$/i.test(name)) return 'vtt';
  return source;
}
