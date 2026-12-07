import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadTypescript } from './loadTypescript.mjs';

const {
  ocrAnnotationParagraphs,
  projectOcrReadingsWithHints,
} = loadTypescript('../app/utils/ocrAnnotation.ts');

test('ocrAnnotationParagraphs groups aligned prose lines and breaks on headings or sentence ends', () => {
  const boxes = [
    { x: 400, y: 80, width: 32, height: 180, text: '第一章　海', confidence: 0.96, role: 'title', vertical: true },
    { x: 350, y: 100, width: 32, height: 220, text: '今日は良い天気', confidence: 0.96, role: 'main', vertical: true },
    { x: 310, y: 100, width: 32, height: 200, text: 'ですね。', confidence: 0.96, role: 'main', vertical: true },
    { x: 270, y: 120, width: 32, height: 200, text: '明日は晴れる。', confidence: 0.96, role: 'main', vertical: true },
  ];
  const paragraphs = ocrAnnotationParagraphs(boxes);
  assert.equal(paragraphs.length, 3);
  assert.equal(paragraphs[0].text, '第一章　海');
  assert.equal(paragraphs[1].text, '今日は良い天気ですね。');
  assert.deepEqual(
    paragraphs[1].spans.map(s => [s.line, s.start, s.end]),
    [[1, 0, 7], [2, 7, 11]],
  );
  assert.equal(paragraphs[2].text, '明日は晴れる。');
});

test('projectOcrReadingsWithHints handles jukujikun group ruby, partial printed ruby suppression, and cross-line lookup hints', () => {
  const boxes = [
    { x: 400, y: 100, width: 32, height: 180, text: '今日、図書', confidence: 0.96, role: 'main', vertical: true },
    { x: 360, y: 100, width: 32, height: 180, text: '館に行く。', confidence: 0.96, role: 'main', vertical: true },
  ];
  const paragraphs = ocrAnnotationParagraphs(boxes);
  assert.equal(paragraphs.length, 1);
  assert.equal(paragraphs[0].text, '今日、図書館に行く。');

  const lines = [
    {
      tokens: [
        { surface: '今日', ruby: 'きょう', hasKanji: true },
        { surface: '、', hasKanji: false },
        { surface: '図書館', ruby: 'としょかん', hasKanji: true },
        { surface: 'に', hasKanji: false },
        { surface: '行', ruby: 'い', hasKanji: true },
        { surface: 'く。', hasKanji: false },
      ],
    },
  ];

  // Cover line 0 index 0 ('今') only (<50% of 2-kanji '今日' -> NOT skipped), while covering '図書' on line 0 indices 3..4 (>=50% of cross-line '図書館' piece!)
  const covered = [new Set([3, 4]), new Set()];
  const { wordsByLine, lookupHintsByLine } = projectOcrReadingsWithHints(paragraphs, lines, 2, 'hiragana', covered);

  // Line 0 keeps group-ruby '今日' ('きょう') because jukujikun stays unified and <50% was covered.
  assert.equal(wordsByLine[0].length, 1);
  assert.equal(wordsByLine[0][0].reading, 'きょう');
  assert.deepEqual([wordsByLine[0][0].begin, wordsByLine[0][0].end], [0, 2]);

  // Cross-line '図書館' was split across lines 0 & 1; line 0 had >=50% kanji covered so ruby was suppressed,
  // while lookupHintsByLine STILL attaches fullSurface/fullReading to both pieces for tap-to-lookup!
  assert.equal(lookupHintsByLine[0].some(h => h.fullSurface === '図書館' && h.fullReading === 'としょかん'), true);
  assert.equal(lookupHintsByLine[1].some(h => h.fullSurface === '図書館' && h.fullReading === 'としょかん'), true);

  // Line 1 keeps '行' -> 'い'
  assert.equal(wordsByLine[1].some(w => w.reading === 'い' && w.begin === 2 && w.end === 3), true);
});
