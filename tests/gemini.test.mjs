import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadTypescript } from './loadTypescript.mjs';

const { listModels, providerById, testConnection } = loadTypescript('../app/utils/aiProviders.ts');
const { translateLlm, validateTranslationSettings } = loadTypescript('../app/utils/translation.ts');
const { reviewReadings } = loadTypescript('../app/utils/aiReadingReview.ts');
const endpoint = 'https://generativelanguage.googleapis.com/v1beta';
const llm = { provider: 'gemini', baseUrl: endpoint + '/openai/', model: 'models/gemini-2.5-flash', apiKey: ' demo-only ' };
const result = (...parts) => ({ candidates: [{ content: { parts } }] });

function checkGoogle(url, init) {
  assert(url.startsWith(endpoint + '/models'));
  assert.equal(init.headers['x-goog-api-key'], 'demo-only');
  assert(!('Authorization' in init.headers));
  assert(!url.includes('demo-only'));
  assert.equal(init.redirect, 'error');
}

test('native Gemini preset upgrades active and saved profiles, leaving custom compat endpoints alone', () => {
  const input = { llm, saved: { gemini: llm, custom: { ...llm, provider: 'custom' } } };
  const migrated = validateTranslationSettings(input);
  assert.equal(providerById('gemini').baseUrl, endpoint);
  assert.deepEqual(migrated.llm, { ...llm, model: 'gemini-2.5-flash', baseUrl: endpoint });
  assert.deepEqual(migrated.saved.gemini, migrated.llm);
  assert.deepEqual(migrated.saved.custom, input.saved.custom);
});

test('Google lists generative text models with encoded pagination and no chat probes', async () => {
  let n = 0;
  const models = await listModels(llm, async (url, init) => {
    checkGoogle(url, init);
    assert.equal(new URL(url).searchParams.get('pageToken'), n ? 'a+/=' : null);
    const entry = name => ({ name: 'models/' + name, supportedGenerationMethods: ['generateContent'] });
    return Response.json(n++ ? { models: [entry('gemini-flash'), entry('gemini-pro')] } : {
      models: [entry('gemini-flash'), entry('gemini-image'), { name: 'models/other', supportedGenerationMethods: ['embedContent'] }],
      nextPageToken: 'a+/=',
    });
  });
  assert.equal(n, 2);
  assert.deepEqual(models.map(x => x.id), ['gemini-flash', 'gemini-pro']);
});

test('Google connection test uses systemInstruction, no OpenAI fields, and visible response parts', async () => {
  const text = await testConnection(llm, 'zh-Hans', async (url, init) => {
    checkGoogle(url, init);
    assert.equal(url, endpoint + '/models/gemini-2.5-flash:generateContent');
    const body = JSON.parse(init.body);
    assert.deepEqual(Object.keys(body).sort(), ['contents', 'generationConfig', 'systemInstruction']);
    assert(body.systemInstruction.parts[0].text.length);
    assert.equal(body.contents[0].role, 'user');
    assert.match(body.contents[0].parts[0].text, /こんにちは/);
    assert.deepEqual(body.generationConfig.thinkingConfig, { thinkingBudget: 0 });
    return Response.json(result({ thought: true, text: 'hidden' }, { text: '["你' }, { text: '好。"]' }));
  });
  assert.equal(text, '你好。');
});

test('Gemini SSE emits each item once even with split UTF-8 and metadata-only chunks', async () => {
  const emitted = [];
  const texts = await translateLlm(['春','夏'], 'zh-Hans', { ...llm, model: 'gemini-flash-latest' }, async (url, init) => {
    checkGoogle(url, init);
    assert.equal(url, endpoint + '/models/gemini-flash-latest:streamGenerateContent?alt=sse');
    assert.equal(JSON.parse(init.body).generationConfig.thinkingConfig, undefined);
    const bytes = new TextEncoder().encode([result({ text: '["春天",' }), result({ text: '"夏天"]' }), { usageMetadata: {} }]
      .map(payload => 'data: ' + JSON.stringify(payload)).join('\r\n\r\n'));
    return new Response(new ReadableStream({ start(controller) {
      for (let i = 0; i < bytes.length; i += 2) controller.enqueue(bytes.slice(i, i+2));
      controller.close();
    } }), { headers: { 'Content-Type': 'text/event-stream' } });
  }, undefined, [], (i, value) => emitted.push([i,value]));
  assert.deepEqual(texts, ['春天','夏天']);
  assert.deepEqual(emitted, [[0,'春天'],[1,'夏天']]);
});

test('Gemini reading review uses the native endpoint and parses its JSON text', async () => {
  const lines = [{ id: '1', rawText: '辛い', cleanText: '辛い', isAction: false, tokens: [
    { surface: '辛い', ruby: 'つらい', hasKanji: true, needsReview: true, readingSource: 'automatic', alternatives: ['ツライ','カライ'] },
  ] }];
  const got = await reviewReadings(lines, llm, undefined, async (url, init) => {
    checkGoogle(url, init);
    assert(url.endsWith(':generateContent'));
    assert.equal(JSON.parse(JSON.parse(init.body).contents[0].parts[0].text)[0].word, '辛い');
    return Response.json(result({ text: '{"0":"からい"}' }));
  });
  assert.deepEqual(got, [{ lineIndex: 0, tokenIndex: 0, reading: 'からい' }]);
});

test('Gemini handles content blocks, redacts echoed keys and respects rate limits', async () => {
  await assert.rejects(testConnection(llm, 'en', async () => Response.json({ promptFeedback: { blockReason: 'SAFETY' } })), /SAFETY/);
  await assert.rejects(testConnection(llm, 'en', async () => Response.json({ error: { message: 'quota for demo-only' } },
    { status: 429, headers: { 'Retry-After': '2' } })), error => {
    assert(!error.message.includes('demo-only'));
    return error.retryable && error.retryAfterMs === 2000;
  });
  await assert.rejects(testConnection({ ...llm, model: '../bad?key=x' }, 'en', async () => assert.fail()), /模型名称/);
});
