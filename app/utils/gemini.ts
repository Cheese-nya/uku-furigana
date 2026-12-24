/** Google AI Studio keys are sent only to Google's native Gemini endpoint. */
export const GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';

export function geminiModelId(value: string): string {
  return value.trim().replace(/^models\//, '');
}

export function geminiHeaders(key: string): Record<string, string> {
  return { 'x-goog-api-key': key.trim() };
}

interface GoogleModel {
  name?: string;
  supportedGenerationMethods?: string[];
}

export async function listGeminiModels(key: string, fetchImpl: typeof fetch, signal: AbortSignal): Promise<string[]> {
  if (!key.trim()) throw new Error('请先填写 Google AI Studio API Key');
  const models = new Set<string>();
  const tokens = new Set<string>();
  let next = '';
  do {
    const url = new URL(`${GEMINI_BASE_URL}/models`);
    if (next) url.searchParams.set('pageToken', next);
    const response = await fetchImpl(url.href, { headers: geminiHeaders(key), signal, redirect: 'error' });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const page = await response.json() as { models?: GoogleModel[]; nextPageToken?: string };
    if (!Array.isArray(page?.models)) throw new Error('模型列表返回了无法解析的数据');
    for (const model of page.models) {
      if (typeof model?.name !== 'string' || !model.supportedGenerationMethods?.includes('generateContent')) continue;
      const id = geminiModelId(model.name);
      if (/^[\w.-]+$/.test(id) && !/live|robotics|computer-use|deep-research/i.test(id)) models.add(id);
    }
    next = typeof page.nextPageToken === 'string' ? page.nextPageToken : '';
    if (next && tokens.has(next)) throw new Error('模型列表返回了重复的分页标记');
    tokens.add(next);
  } while (next);
  return [...models];
}

export function geminiRequest(
  model: string,
  messages: { role: string; content: string }[],
  stream: boolean,
  options: Record<string, unknown>,
) {
  const method = stream ? 'streamGenerateContent?alt=sse' : 'generateContent';
  const system = messages.filter(m => m.role === 'system').map(m => ({ text: m.content }));
  return {
    url: `${GEMINI_BASE_URL}/models/${encodeURIComponent(model)}:${method}`,
    body: {
      ...(system.length ? { systemInstruction: { parts: system } } : {}),
      contents: messages.filter(m => m.role !== 'system').map(m => ({
        role: m.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: m.content }],
      })),
      generationConfig: { temperature: 0.3, ...options },
    },
  };
}

interface GeminiResponse {
  promptFeedback?: { blockReason?: string };
  candidates?: { finishReason?: string; content?: { parts?: { text?: string; thought?: boolean }[] } }[];
}

/** One JSON response or a single SSE event. Only return the visible text of the first candidate. */
export function geminiOutput(payload: unknown) {
  const data = payload as GeminiResponse | null;
  const candidate = data?.candidates?.[0];
  const reason = candidate?.finishReason;
  const blocked = data?.promptFeedback?.blockReason
    || (reason && !['STOP', 'MAX_TOKENS', 'FINISH_REASON_UNSPECIFIED'].includes(reason) ? reason : undefined);
  const parts = candidate?.content?.parts;
  const text = Array.isArray(parts)
    ? parts.filter(part => !part?.thought && typeof part?.text === 'string').map(part => part.text).join('')
    : '';
  return { text, blocked, truncated: reason === 'MAX_TOKENS' };
}
