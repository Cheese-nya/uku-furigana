import { getPlatform } from './appInfo';

export type PrecisionModelPhase =
  | 'unsupported'
  | 'unverified'
  | 'idle'
  | 'downloading'
  | 'verifying'
  | 'ready'
  | 'error';

export interface PrecisionModelStatus {
  supported: boolean;
  platformKey: string;
  verifiedPlatform: boolean;
  downloadAllowed: boolean;
  phase: PrecisionModelPhase;
  downloadedBytes: number;
  totalBytes: number;
  progress: number;
  error?: string;
}

const UNSUPPORTED_STATUS: PrecisionModelStatus = {
  supported: false,
  platformKey: 'web',
  verifiedPlatform: false,
  downloadAllowed: false,
  phase: 'unsupported',
  downloadedBytes: 0,
  totalBytes: 0,
  progress: 0,
};

export async function getPrecisionModelStatus(signal?: AbortSignal): Promise<PrecisionModelStatus> {
  if (typeof window === 'undefined' || getPlatform() !== 'desktop') {
    return UNSUPPORTED_STATUS;
  }
  try {
    const res = await fetch('/api/ocr-precision-model/status', { cache: 'no-store', signal });
    if (!res.ok) return UNSUPPORTED_STATUS;
    const data = (await res.json()) as Partial<PrecisionModelStatus>;
    return {
      supported: true,
      platformKey: String(data.platformKey ?? 'desktop'),
      verifiedPlatform: Boolean(data.verifiedPlatform),
      downloadAllowed: Boolean(data.downloadAllowed),
      phase: (data.phase as PrecisionModelPhase) ?? 'idle',
      downloadedBytes: Number(data.downloadedBytes) || 0,
      totalBytes: Number(data.totalBytes) || 0,
      progress: Number(data.progress) || 0,
      ...(data.error ? { error: String(data.error) } : {}),
    };
  } catch {
    return UNSUPPORTED_STATUS;
  }
}

export async function startPrecisionModelDownload(): Promise<PrecisionModelStatus> {
  if (typeof window === 'undefined' || getPlatform() !== 'desktop') {
    return UNSUPPORTED_STATUS;
  }
  const res = await fetch('/api/ocr-precision-model/download', { method: 'POST' });
  const data = (await res.json().catch(() => ({}))) as Partial<PrecisionModelStatus> & { error?: string };
  if (!res.ok) {
    throw new Error(data.error || `Precision model download failed: HTTP ${res.status}`);
  }
  return getPrecisionModelStatus();
}

export async function cancelPrecisionModelDownload(): Promise<PrecisionModelStatus> {
  if (typeof window === 'undefined' || getPlatform() !== 'desktop') {
    return UNSUPPORTED_STATUS;
  }
  await fetch('/api/ocr-precision-model/cancel', { method: 'POST' }).catch(() => undefined);
  return getPrecisionModelStatus();
}

export async function deletePrecisionModel(): Promise<PrecisionModelStatus> {
  if (typeof window === 'undefined' || getPlatform() !== 'desktop') {
    return UNSUPPORTED_STATUS;
  }
  const res = await fetch('/api/ocr-precision-model', { method: 'DELETE' });
  if (!res.ok && res.status !== 404) {
    throw new Error(`Failed to remove precision model: HTTP ${res.status}`);
  }
  return getPrecisionModelStatus();
}
