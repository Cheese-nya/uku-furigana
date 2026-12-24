import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadTypescript } from './loadTypescript.mjs';

const { batchSourceName, resolveBatchExportFormat } = loadTypescript('../app/utils/batchExport.ts');
const { generateMarkdown, generateVTT, parseVTT } = loadTypescript('../app/utils/srt.ts');
const { importTextScript, scriptSourceFormat } = loadTypescript('../app/utils/inlineRuby.ts');

test('original picks each item independently, including detected files and library formats', () => {
  const queue = [
    ['txt', 'story.txt'], ['epub', 'story.epub'], ['pdf', 'document:123'],
    ['docx', 'novel.docx'], ['srt', 'dialogue.SRT'], ['image', 'scene.jpg'],
    ['txt', 'notes.MD'], ['srt', 'movie.VTT'],
  ];
  const formats = target => queue.map(([source, name]) => resolveBatchExportFormat(target, source, name));
  assert.deepEqual(formats('original'), ['txt', 'epub', 'pdf', 'docx', 'srt', 'txt', 'md', 'vtt']);
  for (const target of ['txt', 'srt', 'docx', 'epub', 'pdf']) {
    assert.deepEqual(formats(target), queue.map(() => target));
  }
});

test('extensionless subtitle and markdown picks use their MIME types before parsing', () => {
  for (const [type, ext, source] of [
    ['text/vtt', 'vtt', 'srt'], ['text/markdown', 'md', 'txt'], ['application/x-subrip', 'srt', 'srt'],
  ]) {
    const name = batchSourceName({ name: 'document:12', type });
    assert.equal(scriptSourceFormat(name), source);
    assert.equal(resolveBatchExportFormat('original', source, name), ext);
  }
  assert.equal(batchSourceName({ name: 'a.txt', type: 'text/vtt' }), 'a.txt');
});

test('WebVTT export keeps timing, grouped lines, readings and translations', () => {
  const { cues } = importTextScript('movie.vtt', 'WEBVTT\n\n00:05.100 --> 00:07.860\n海\n空\n');
  const lines = [{ tokens: [{ surface: '海', ruby: 'うみ' }] }, { tokens: [{ surface: '空', ruby: 'そら' }] }];
  const output = generateVTT(lines, cues, ['sea & sky', '<blue>']);
  assert.match(output, /^WEBVTT\n\n1\n00:00:05\.100 --> 00:00:07\.860\n/);
  assert.match(output, /sea &amp; sky\n&lt;blue&gt;/);
  assert.deepEqual(parseVTT(output).cues[0].lines, ['海(うみ)', '空(そら)', 'sea & sky', '<blue>']);
});

test('Markdown preserves adjacent lines and inline readings', () => {
  const lines = ['海', '空'].map(surface => ({ tokens: [{ surface: '- ' }, { surface, ruby: 'かな' }] }));
  assert.equal(generateMarkdown(lines), '- 海(かな)\n- 空(かな)');
});
