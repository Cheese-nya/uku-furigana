import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadTypescript } from './loadTypescript.mjs';

const {
  deduplicateOcrLines,
  detectPageWritingMode,
  extractGeometricRubyBoxes,
  filterRubyBoxes,
  mergeCollinearFragments,
  normalizeOcrText,
  orderReadingBoxes,
  reconstructOcrDocument,
  weightedBodyThickness,
} = loadTypescript('../app/utils/ocrLayout.ts');

const { imageLine } = loadTypescript('../app/utils/bookAssets.ts');

const makePage = (pageNum, boxes, dims = { width: 1000, height: 1400 }) => ({
  pageIndex: pageNum - 1,
  pageWidth: dims.width,
  pageHeight: dims.height,
  boxes,
  engineUsed: 'ndlocr-lite',
  elapsedMs: 120,
  warnings: [],
});

test('detectPageWritingMode distinguishes tategaki vs horizontal pages', () => {
  const verticalBoxes = [
    { x: 400, y: 50, width: 32, height: 320, text: '今日は良い天気ですね。', confidence: 0.95, role: 'main', vertical: true },
    { x: 350, y: 50, width: 32, height: 300, text: '散歩に出かけましょう。', confidence: 0.95, role: 'main', vertical: true },
  ];
  const horizontalBoxes = [
    { x: 40, y: 80, width: 420, height: 28, text: '今日は良い天気ですね。', confidence: 0.95, role: 'main', vertical: false },
    { x: 40, y: 120, width: 400, height: 28, text: '散歩に出かけましょう。', confidence: 0.95, role: 'main', vertical: false },
  ];
  assert.equal(detectPageWritingMode(verticalBoxes), true);
  assert.equal(detectPageWritingMode(horizontalBoxes), false);
});

test('filterRubyBoxes strips semantic block_rubi and geometric furigana while keeping kana body lines', () => {
  // Vertical body columns at x=400 (width 36) and x=340 (width 36), plus geometric ruby right of x=400 (x=440, width 14)
  // and a normal kana body column at x=280 (width 36) which MUST be kept!
  const boxes = [
    { x: 400, y: 80, width: 36, height: 360, text: '漢字の読み方を学ぶ。', confidence: 0.96, role: 'main', vertical: true },
    { x: 440, y: 90, width: 14, height: 60, text: 'かんじ', confidence: 0.92, role: 'unknown', vertical: true },
    { x: 380, y: 90, width: 12, height: 48, text: 'よみかた', confidence: 0.91, role: 'ruby', vertical: true },
    { x: 280, y: 80, width: 36, height: 320, text: 'とてもたのしかったです。', confidence: 0.96, role: 'main', vertical: true },
    { x: 50, y: 760, width: 80, height: 20, text: 'イラスト', confidence: 0.9, role: 'figure', vertical: false },
  ];

  const filtered = filterRubyBoxes(boxes, true, true);
  assert.deepEqual(filtered.map(b => b.text), ['漢字の読み方を学ぶ。', 'とてもたのしかったです。']);

  // With filterRuby=false, semantic ruby & small geometric ruby stay, though figures still stay omitted
  const unfiltered = filterRubyBoxes(boxes, true, false);
  assert.equal(unfiltered.some(b => b.text === 'かんじ'), true);
  assert.equal(unfiltered.some(b => b.text === 'よみかた'), true);
  assert.equal(unfiltered.some(b => b.text === 'イラスト'), false);
});

test('orderReadingBoxes orders vertical columns right-to-left top-to-bottom via XY-Cut', () => {
  const boxes = [
    // Left column (lower right-to-left)
    { x: 100, y: 80, width: 34, height: 300, text: '三番目', confidence: 0.95, role: 'main', vertical: true },
    // Right column top-band & bottom-band split cleanly by XY-Cut
    { x: 500, y: 60, width: 34, height: 200, text: '一番目', confidence: 0.95, role: 'main', vertical: true },
    { x: 300, y: 60, width: 34, height: 200, text: '二番目', confidence: 0.95, role: 'main', vertical: true },
  ];
  const ordered = orderReadingBoxes(boxes, true);
  assert.deepEqual(ordered.map(b => b.text), ['一番目', '二番目', '三番目']);
});

test('reconstructOcrDocument merges lines, detects chapters, strips running heads, and computes pageStarts', () => {
  const pages = [
    makePage(1, [
      { x: 400, y: 30, width: 180, height: 18, text: '吾輩は猫である', confidence: 0.95, role: 'main', vertical: false }, // top running head
      { x: 80, y: 120, width: 400, height: 42, text: '第一章　はじまり', confidence: 0.96, role: 'title', vertical: false },
      { x: 80, y: 200, width: 700, height: 26, text: '吾輩は猫である。名前はまだ無い', confidence: 0.96, role: 'main', vertical: false },
      { x: 80, y: 240, width: 680, height: 26, text: 'どこで生れたかとんと見当がつかぬ。', confidence: 0.96, role: 'main', vertical: false },
      { x: 480, y: 1340, width: 40, height: 18, text: '1', confidence: 0.95, role: 'main', vertical: false }, // outer folio
    ]),
    makePage(2, [
      { x: 400, y: 30, width: 180, height: 18, text: '吾輩は猫である', confidence: 0.95, role: 'main', vertical: false },
      { x: 80, y: 200, width: 700, height: 26, text: '何でも薄暗いじめじめした所で', confidence: 0.95, role: 'main', vertical: false },
      { x: 80, y: 240, width: 600, height: 26, text: 'ニャーニャー泣いていた。', confidence: 0.95, role: 'main', vertical: false },
    ]),
    makePage(3, [
      { x: 400, y: 30, width: 180, height: 18, text: '吾輩は猫である', confidence: 0.95, role: 'main', vertical: false },
      { x: 80, y: 120, width: 400, height: 42, text: '第二章　主人', confidence: 0.96, role: 'title', vertical: false },
      { x: 80, y: 200, width: 700, height: 26, text: '主人はあまり口をきかない。', confidence: 0.96, role: 'main', vertical: false },
    ]),
  ];

  const doc = reconstructOcrDocument(pages, { filterRuby: true });
  const paras = doc.text.split('\n');
  assert.deepEqual(paras, [
    '第一章　はじまり',
    '吾輩は猫である。名前はまだ無いどこで生れたかとんと見当がつかぬ。',
    '何でも薄暗いじめじめした所でニャーニャー泣いていた。',
    '第二章　主人',
    '主人はあまり口をきかない。',
  ]);
  assert.equal(doc.defaultWritingMode, 'horizontal');
  assert.deepEqual(doc.pageStarts, [0, 2, 3]);
  assert.deepEqual(doc.chapters.map(c => [c.title, c.startLine]), [
    ['第一章　はじまり', 0],
    ['第二章　主人', 3],
  ]);
  assert.equal(doc.warnings.some(w => w.code === 'running-heads-removed' && w.count === 3), true);
  assert.equal(doc.warnings.some(w => w.code === 'ocr-recognized'), true);
});

test('normalizeOcrText strips CJK spaces, preserves ASCII & full-width spaces, and repairs katakana choonpu', () => {
  assert.equal(normalizeOcrText('  吾 輩 は 猫 で あ る 。  '), '吾輩は猫である。');
  assert.equal(normalizeOcrText('「 こんにちは 」 と言った ！'), '「こんにちは」と言った！');
  assert.equal(normalizeOcrText('第一章　はじまり'), '第一章　はじまり');
  assert.equal(normalizeOcrText('Chapter 1: Hello World 2026'), 'Chapter 1: Hello World 2026');
  assert.equal(normalizeOcrText('「 Hello World 」 、 （ Test ）'), '「Hello World」、（Test）');
  assert.equal(normalizeOcrText('コ|ヒーとケ｜キとス丨プとカ⼁ド'), 'コーヒーとケーキとスープとカード');
  assert.equal(normalizeOcrText('A|B 1｜2 漢字|漢字'), 'A|B 1｜2 漢字|漢字');
  assert.equal(normalizeOcrText('待って\u0000いた'), '待っていた');
});

test('weightedBodyThickness and filterRubyBoxes handle dense ruby pages, IoU duplicates, and minor ruby noise', () => {
  // 3 body lines (20 chars each, width 36) outnumbered 4:1 by 12 ruby boxes (3 chars each, width 14).
  const bodyLines = [
    { x: 600, y: 80, width: 36, height: 600, text: '漢字の多い日本の小説の本文一行目です。', confidence: 0.96, role: 'main', vertical: true },
    { x: 520, y: 80, width: 36, height: 600, text: '振仮名が非常に多く付いている二行目です。', confidence: 0.96, role: 'main', vertical: true },
    { x: 440, y: 80, width: 36, height: 600, text: 'とてもたのしかったですよ本当に最高でした。', confidence: 0.96, role: 'main', vertical: true },
  ];

  const denseRuby = [];
  for (let i = 0; i < 6; i += 1) {
    denseRuby.push({
      x: 642,
      y: 90 + i * 90,
      width: 14,
      height: 55,
      text: i === 0 ? 'かんじ1' : 'にほん', // 1-char OCR noise -> kanaRatio 0.75 >= 0.70
      confidence: 0.88,
      role: 'unknown',
      vertical: true,
    });
    denseRuby.push({
      x: 562,
      y: 90 + i * 90,
      width: 14,
      height: 55,
      text: 'ふりがな',
      confidence: 0.89,
      role: 'unknown',
      vertical: true,
    });
  }

  // Semantic ruby box + heavily overlapping duplicate unknown box (IoU >= 0.5)
  const semanticRuby = {
    x: 482,
    y: 120,
    width: 16,
    height: 70,
    text: 'さいこう',
    confidence: 0.9,
    role: 'ruby',
    vertical: true,
  };
  const duplicateUnknown = {
    x: 483,
    y: 122,
    width: 16,
    height: 68,
    text: '最高dup', // non-kana text that would survive geometric filter, but must drop via IoU >= 0.5 with semantic ruby
    confidence: 0.85,
    role: 'unknown',
    vertical: true,
  };

  // Horizontal ruby above a main line
  const allVertical = [...bodyLines, ...denseRuby, semanticRuby, duplicateUnknown];
  assert.equal(weightedBodyThickness(allVertical, true), 36);

  const filtered = filterRubyBoxes(allVertical, true, true);
  assert.deepEqual(
    filtered.map(b => b.text),
    bodyLines.map(b => b.text),
  );

  // Horizontal geometric ruby (slightly thicker 0.58 * bodyThick requires kanaRatio >= 0.80)
  const horizBoxes = [
    { x: 80, y: 200, width: 600, height: 30, text: '漢字の読み方を学ぶ文章です。', confidence: 0.96, role: 'main', vertical: false },
    { x: 85, y: 178, width: 70, height: 17, text: 'かんじ', confidence: 0.9, role: 'unknown', vertical: false }, // 17/30=0.567, kanaRatio=1.0 -> dropped
    { x: 200, y: 178, width: 90, height: 17, text: '注釈12', confidence: 0.9, role: 'unknown', vertical: false }, // 17/30=0.567, kanaRatio=0 -> kept
    { x: 80, y: 260, width: 600, height: 30, text: 'とてもたのしかったです。', confidence: 0.96, role: 'main', vertical: false },
  ];
  const filteredHoriz = filterRubyBoxes(horizBoxes, false, true);
  assert.deepEqual(
    filteredHoriz.map(b => b.text),
    ['漢字の読み方を学ぶ文章です。', '注釈12', 'とてもたのしかったです。'],
  );
});

test('mergeCollinearFragments merges same-line/column fragments and preserves headings & separate columns', () => {
  const verticalBoxes = [
    { x: 500, y: 80, width: 32, height: 120, text: '第一章', confidence: 0.96, role: 'title', vertical: true },
    { x: 500, y: 220, width: 32, height: 160, text: '見出し直下', confidence: 0.94, role: 'main', vertical: true },
    // Same column, 3 collinear fragments with small gaps
    { x: 420, y: 80, width: 32, height: 140, text: '今日は良い', confidence: 0.96, role: 'main', vertical: true },
    { x: 422, y: 235, width: 30, height: 140, text: '天気で', confidence: 0.90, role: 'main', vertical: true },
    { x: 421, y: 390, width: 32, height: 120, text: '散歩した。', confidence: 0.84, role: 'main', vertical: true },
    // Same column but huge gap (> 1.8 * bodyThick = 57.6) -> NOT merged
    { x: 420, y: 600, width: 32, height: 120, text: '下の脚注', confidence: 0.92, role: 'main', vertical: true },
    // Next column -> NOT merged
    { x: 350, y: 80, width: 32, height: 200, text: '次の行です。', confidence: 0.95, role: 'main', vertical: true },
  ];

  const mergedV = mergeCollinearFragments(verticalBoxes, true, 32);
  assert.deepEqual(
    mergedV.map(b => b.text),
    ['第一章', '見出し直下', '今日は良い天気で散歩した。', '下の脚注', '次の行です。'],
  );
  // Check combined bbox and exact 3-way confidence average (0.96 + 0.90 + 0.84) / 3 = 0.90
  assert.equal(mergedV[2].x, 420);
  assert.equal(mergedV[2].y, 80);
  assert.equal(mergedV[2].width, 33);
  assert.equal(mergedV[2].height, 430);
  assert.ok(Math.abs(mergedV[2].confidence - 0.9) < 1e-6);

  // Horizontal ASCII fragment merging with asciiJoin spacing
  const horizBoxes = [
    { x: 80, y: 200, width: 100, height: 26, text: 'Hello', confidence: 0.94, role: 'main', vertical: false },
    { x: 195, y: 202, width: 110, height: 26, text: 'world', confidence: 0.96, role: 'main', vertical: false },
    { x: 315, y: 200, width: 80, height: 26, text: '2026.', confidence: 0.98, role: 'main', vertical: false },
  ];
  const mergedH = mergeCollinearFragments(horizBoxes, false, 26);
  assert.equal(mergedH.length, 1);
  assert.equal(mergedH[0].text, 'Hello world 2026.');
  assert.ok(Math.abs(mergedH[0].confidence - 0.96) < 1e-6);
});

test('orderReadingBoxes handles vertical 二段組 (upper-then-lower) even across internal blank column gaps', () => {
  // Single vertical page (1000x1400) with upper tier (y=80..560) and lower tier (y=660..1180).
  // Deliberately include a wide blank column gap between x=740 and x=580 in BOTH tiers so naive X-cut would scramble tiers.
  const boxes = [
    // Lower tier
    { x: 520, y: 660, width: 32, height: 500, text: 'L4', confidence: 0.95, role: 'main', vertical: true },
    { x: 580, y: 660, width: 32, height: 500, text: 'L3', confidence: 0.95, role: 'main', vertical: true },
    { x: 740, y: 660, width: 32, height: 500, text: 'L2', confidence: 0.95, role: 'main', vertical: true },
    { x: 800, y: 660, width: 32, height: 500, text: 'L1', confidence: 0.95, role: 'main', vertical: true },
    // Upper tier
    { x: 520, y: 80, width: 32, height: 480, text: 'U4', confidence: 0.95, role: 'main', vertical: true },
    { x: 580, y: 80, width: 32, height: 480, text: 'U3', confidence: 0.95, role: 'main', vertical: true },
    { x: 740, y: 80, width: 32, height: 480, text: 'U2', confidence: 0.95, role: 'main', vertical: true },
    { x: 800, y: 80, width: 32, height: 480, text: 'U1', confidence: 0.95, role: 'main', vertical: true },
  ];

  const ordered = orderReadingBoxes(boxes, true, { width: 1000, height: 1400 });
  assert.deepEqual(ordered.map(b => b.text), ['U1', 'U2', 'U3', 'U4', 'L1', 'L2', 'L3', 'L4']);
});

test('orderReadingBoxes splits landscape 見開き two-page spreads (vertical R->L, horizontal L->R, and spread+二段組)', () => {
  const spreadDims = { width: 2000, height: 1400 };

  // Vertical spread where EACH half-page is 二段組: must read Right-Upper, Right-Lower, Left-Upper, Left-Lower!
  const verticalSpread = [
    // Left page upper & lower
    { x: 700, y: 80, width: 32, height: 480, text: 'LU1', confidence: 0.95, role: 'main', vertical: true },
    { x: 600, y: 80, width: 32, height: 480, text: 'LU2', confidence: 0.95, role: 'main', vertical: true },
    { x: 700, y: 680, width: 32, height: 480, text: 'LL1', confidence: 0.95, role: 'main', vertical: true },
    { x: 600, y: 680, width: 32, height: 480, text: 'LL2', confidence: 0.95, role: 'main', vertical: true },
    // Right page upper & lower (clean central gutter between x=732 and x=1200)
    { x: 1800, y: 80, width: 32, height: 480, text: 'RU1', confidence: 0.95, role: 'main', vertical: true },
    { x: 1700, y: 80, width: 32, height: 480, text: 'RU2', confidence: 0.95, role: 'main', vertical: true },
    { x: 1800, y: 680, width: 32, height: 480, text: 'RL1', confidence: 0.95, role: 'main', vertical: true },
    { x: 1700, y: 680, width: 32, height: 480, text: 'RL2', confidence: 0.95, role: 'main', vertical: true },
  ];
  assert.deepEqual(
    orderReadingBoxes(verticalSpread, true, spreadDims).map(b => b.text),
    ['RU1', 'RU2', 'RL1', 'RL2', 'LU1', 'LU2', 'LL1', 'LL2'],
  );

  // Horizontal spread: must read all Left-page lines top-to-bottom, then all Right-page lines top-to-bottom!
  const horizontalSpread = [
    { x: 1150, y: 100, width: 700, height: 28, text: 'R1', confidence: 0.95, role: 'main', vertical: false },
    { x: 120, y: 100, width: 700, height: 28, text: 'L1', confidence: 0.95, role: 'main', vertical: false },
    { x: 1150, y: 200, width: 700, height: 28, text: 'R2', confidence: 0.95, role: 'main', vertical: false },
    { x: 120, y: 200, width: 700, height: 28, text: 'L2', confidence: 0.95, role: 'main', vertical: false },
    { x: 1150, y: 300, width: 700, height: 28, text: 'R3', confidence: 0.95, role: 'main', vertical: false },
    { x: 120, y: 300, width: 700, height: 28, text: 'L3', confidence: 0.95, role: 'main', vertical: false },
  ];
  assert.deepEqual(
    orderReadingBoxes(horizontalSpread, false, spreadDims).map(b => b.text),
    ['L1', 'L2', 'L3', 'R1', 'R2', 'R3'],
  );
});

test('reconstructOcrDocument detects vertical & horizontal 一字下げ indentation and does not break indented lines reaching margin', () => {
  // Vertical book page: zoneStart=100, zoneEnd=420, bodyThick=32.
  // Even with a 3-char indent (y=196, height=224 -> span 224 < 320*0.72=230.4),
  // line reaches zoneEnd=420 so it MUST continue into the next line instead of falsely breaking!
  const verticalPage = makePage(1, [
    // Para 1: deeply indented first line reaching bottom margin y=420 -> merges with line 2
    { x: 800, y: 196, width: 32, height: 224, text: '最初の段落は字下げされて', confidence: 0.95, role: 'main', vertical: true },
    { x: 740, y: 100, width: 32, height: 320, text: 'いるが下端まで届いているので続く', confidence: 0.95, role: 'main', vertical: true },
    // Para 2: 一字下げ (indent = 34 >= 0.55*32=17.6) without prior 。 -> MUST start new paragraph!
    { x: 680, y: 134, width: 32, height: 286, text: '二番目の段落は一字下げで始まり', confidence: 0.95, role: 'main', vertical: true },
    { x: 620, y: 100, width: 32, height: 320, text: '次の行へ自然につながっていく', confidence: 0.95, role: 'main', vertical: true },
    // Short end line (ends at y=260, zoneEnd - prevEnd = 160 >= 1.5*32) without 。 -> next line starts Para 3
    { x: 560, y: 100, width: 32, height: 160, text: '途中で短く終わる行', confidence: 0.95, role: 'main', vertical: true },
    { x: 500, y: 100, width: 32, height: 320, text: '三番目の段落の本文です。', confidence: 0.95, role: 'main', vertical: true },
  ]);

  const vDoc = reconstructOcrDocument([verticalPage]);
  assert.equal(vDoc.defaultWritingMode, 'vertical');
  assert.deepEqual(vDoc.text.split('\n'), [
    '最初の段落は字下げされているが下端まで届いているので続く',
    '二番目の段落は一字下げで始まり次の行へ自然につながっていく途中で短く終わる行',
    '三番目の段落の本文です。',
  ]);

  // Horizontal book page: zoneStart=100, zoneEnd=700, bodyThick=28.
  const horizontalPage = makePage(1, [
    // Para 1: indented first line reaching right margin x=700 -> merges with line 2
    { x: 130, y: 100, width: 570, height: 28, text: '横書きの最初の段落は一字下げで', confidence: 0.95, role: 'main', vertical: false },
    { x: 100, y: 144, width: 600, height: 28, text: '右端まで続いているので次の行と結合する', confidence: 0.95, role: 'main', vertical: false },
    // Para 2: 一字下げ (indent = 30 >= 0.55*28=15.4) without prior 。 -> starts new paragraph
    { x: 130, y: 188, width: 570, height: 28, text: '次の段落も一字下げで始まり', confidence: 0.95, role: 'main', vertical: false },
    { x: 100, y: 232, width: 600, height: 28, text: 'そのまま最後まで続く。', confidence: 0.95, role: 'main', vertical: false },
  ]);

  const hDoc = reconstructOcrDocument([horizontalPage]);
  assert.equal(hDoc.defaultWritingMode, 'horizontal');
  assert.deepEqual(hDoc.text.split('\n'), [
    '横書きの最初の段落は一字下げで右端まで続いているので次の行と結合する',
    '次の段落も一字下げで始まりそのまま最後まで続く。',
  ]);
});

test('reconstructOcrDocument removes vertical left/right margin running heads, p-folios, and small kanji folios safely', () => {
  const makeVerticalPage = (pageNum, bodyText, folioBox, extraBoxes = []) =>
    makePage(pageNum, [
      // Vertical running head in left 8% margin (x=20 < 80, width=20 <= 34*0.95)
      { x: 20, y: 200, width: 20, height: 240, text: '坊っちゃん', confidence: 0.94, role: 'main', vertical: true },
      // Normal vertical body lines (width=34)
      { x: 700, y: 120, width: 34, height: 700, text: bodyText, confidence: 0.96, role: 'main', vertical: true },
      { x: 640, y: 120, width: 34, height: 700, text: '親譲りの無鉄砲で小供の時から損ばかりしている。', confidence: 0.96, role: 'main', vertical: true },
      folioBox,
      ...extraBoxes,
    ]);

  const pages = [
    makeVerticalPage(
      1,
      '一ページ目の本文です。',
      { x: 945, y: 1200, width: 20, height: 40, text: '十二', confidence: 0.93, role: 'main', vertical: true }, // right 8% small kanji folio -> dropped
      // Full-thickness kanji in left margin (width=34 > 34*0.85) -> MUST be kept!
      [{ x: 40, y: 120, width: 34, height: 40, text: '一', confidence: 0.95, role: 'main', vertical: true }],
    ),
    makeVerticalPage(
      2,
      '二ページ目の本文です。',
      { x: 940, y: 600, width: 20, height: 50, text: 'p. 24', confidence: 0.93, role: 'main', vertical: true }, // right 8% p-folio -> dropped
      // Small kanji in interior (NOT in outer 8% margin) -> MUST be kept!
      [{ x: 400, y: 500, width: 20, height: 40, text: '十五', confidence: 0.94, role: 'main', vertical: true }],
    ),
    makeVerticalPage(
      3,
      '三ページ目の本文です。',
      { x: 450, y: 1340, width: 60, height: 18, text: 'P.25', confidence: 0.93, role: 'main', vertical: false }, // bottom 8% P-folio -> dropped
    ),
  ];

  const doc = reconstructOcrDocument(pages);
  assert.equal(doc.warnings.some(w => w.code === 'running-heads-removed' && w.count === 3), true);
  assert.equal(doc.text.includes('坊っちゃん'), false);
  assert.equal(doc.text.includes('十二'), false);
  assert.equal(doc.text.includes('p. 24'), false);
  assert.equal(doc.text.includes('P.25'), false);
  assert.equal(doc.text.includes('一'), true);
  assert.equal(doc.text.includes('十五'), true);
});

test('reconstructOcrDocument inserts full-page and inline illustration anchors and shifts chapters & pageStarts', () => {
  // 4-page horizontal book:
  // Page 0: Chapter 1 + Para A + inline fig between Para A and Para B + Para B
  // Page 1: Full-page illustration only (no text!)
  // Page 2: Chapter 2 + Para C + trailing inline fig
  // Page 3: Para D
  const pages = [
    makePage(1, [
      { x: 80, y: 100, width: 400, height: 44, text: '第一章　旅立ち', confidence: 0.96, role: 'title', vertical: false },
      { x: 80, y: 180, width: 700, height: 26, text: '朝の光が差し込んだ。', confidence: 0.96, role: 'main', vertical: false },
      { x: 80, y: 620, width: 700, height: 26, text: '挿絵の後の段落です。', confidence: 0.96, role: 'main', vertical: false },
    ]),
    makePage(2, []), // Full-page illustration page
    makePage(3, [
      { x: 80, y: 100, width: 400, height: 44, text: '第二章　到着', confidence: 0.96, role: 'title', vertical: false },
      { x: 80, y: 180, width: 700, height: 26, text: '夕方に港へ着いた。', confidence: 0.96, role: 'main', vertical: false },
    ]),
    makePage(4, [
      { x: 80, y: 180, width: 700, height: 26, text: '静かな夜が始まった。', confidence: 0.96, role: 'main', vertical: false },
    ]),
  ];

  const images = [
    { id: 'img-1', pageIndex: 0, x: 100, y: 240, width: 600, height: 320 },
    { id: 'img-2', pageIndex: 1, fullPage: true },
    { id: 'img-3', pageIndex: 2, x: 100, y: 700, width: 600, height: 300 },
  ];

  const doc = reconstructOcrDocument(pages, { filterRuby: true, images });
  assert.deepEqual(doc.text.split('\n'), [
    '第一章　旅立ち',
    '朝の光が差し込んだ。',
    imageLine('img-1'),
    '挿絵の後の段落です。',
    imageLine('img-2'),
    '第二章　到着',
    '夕方に港へ着いた。',
    imageLine('img-3'),
    '静かな夜が始まった。',
  ]);
  assert.deepEqual(doc.pageStarts, [0, 4, 5, 8]);
  assert.deepEqual(
    doc.chapters.map(c => [c.title, c.startLine]),
    [
      ['第一章　旅立ち', 0],
      ['第二章　到着', 5],
    ],
  );

  // Vertical page inline figure placement: right column -> middle figure -> left column (NOT before right column!)
  const verticalPage = makePage(1, [
    { x: 760, y: 100, width: 34, height: 600, text: '右側の段落です。', confidence: 0.96, role: 'main', vertical: true },
    { x: 180, y: 100, width: 34, height: 600, text: '左側の段落です。', confidence: 0.96, role: 'main', vertical: true },
  ]);
  const vDoc = reconstructOcrDocument([verticalPage], {
    images: [{ id: 'img-10', pageIndex: 0, x: 350, y: 100, width: 300, height: 300 }],
  });
  assert.deepEqual(vDoc.text.split('\n'), [
    '右側の段落です。',
    imageLine('img-10'),
    '左側の段落です。',
  ]);
});

test('reconstructOcrDocument respects spread half-page, 二段組 tier, and vertical X-order for inline figures', () => {
  // 1. Vertical 見開き spread: lower-right paragraph on right page vs top-left figure on left page
  const verticalSpreadPage = makePage(
    1,
    [
      { x: 1500, y: 500, width: 34, height: 420, text: '右ページ下部の段落です。', confidence: 0.96, role: 'main', vertical: true },
      { x: 400, y: 520, width: 34, height: 420, text: '左ページ挿絵下の段落です。', confidence: 0.96, role: 'main', vertical: true },
    ],
    { width: 2000, height: 1400 },
  );
  const vsDoc = reconstructOcrDocument([verticalSpreadPage], {
    images: [{ id: 'img-20', pageIndex: 0, x: 250, y: 80, width: 360, height: 340 }],
  });
  assert.deepEqual(vsDoc.text.split('\n'), [
    '右ページ下部の段落です。',
    imageLine('img-20'),
    '左ページ挿絵下の段落です。',
  ]);

  // 2. Horizontal 見開き spread: bottom-left paragraph on left page vs top-right figure on right page
  const horizontalSpreadPage = makePage(
    1,
    [
      { x: 100, y: 700, width: 700, height: 28, text: '左ページ下部の段落です。', confidence: 0.96, role: 'main', vertical: false },
      { x: 1180, y: 520, width: 700, height: 28, text: '右ページ挿絵下の段落です。', confidence: 0.96, role: 'main', vertical: false },
    ],
    { width: 2000, height: 1400 },
  );
  const hsDoc = reconstructOcrDocument([horizontalSpreadPage], {
    images: [{ id: 'img-21', pageIndex: 0, x: 1200, y: 80, width: 600, height: 340 }],
  });
  assert.deepEqual(hsDoc.text.split('\n'), [
    '左ページ下部の段落です。',
    imageLine('img-21'),
    '右ページ挿絵下の段落です。',
  ]);

  // 3. Single-tier vertical page: short lower-right column vs top-left figure above left column
  const singleTierVertical = makePage(1, [
    { x: 760, y: 520, width: 34, height: 380, text: '右下の短い段落です。', confidence: 0.96, role: 'main', vertical: true },
    { x: 300, y: 460, width: 34, height: 420, text: '左上挿絵の直下の段落です。', confidence: 0.96, role: 'main', vertical: true },
  ]);
  const stDoc = reconstructOcrDocument([singleTierVertical], {
    images: [{ id: 'img-22', pageIndex: 0, x: 200, y: 80, width: 260, height: 300 }],
  });
  assert.deepEqual(stDoc.text.split('\n'), [
    '右下の短い段落です。',
    imageLine('img-22'),
    '左上挿絵の直下の段落です。',
  ]);

  // 4. Vertical 二段組: upper tier -> lower-right figure -> lower-left paragraphs
  const twoTierVertical = makePage(1, [
    { x: 760, y: 80, width: 34, height: 420, text: '上段右の段落です。', confidence: 0.96, role: 'main', vertical: true },
    { x: 260, y: 80, width: 34, height: 420, text: '上段左の段落です。', confidence: 0.96, role: 'main', vertical: true },
    { x: 520, y: 640, width: 34, height: 420, text: '下段中の段落です。', confidence: 0.96, role: 'main', vertical: true },
    { x: 260, y: 640, width: 34, height: 420, text: '下段左の段落です。', confidence: 0.96, role: 'main', vertical: true },
  ]);
  const ttDoc = reconstructOcrDocument([twoTierVertical], {
    images: [{ id: 'img-23', pageIndex: 0, x: 640, y: 640, width: 200, height: 340 }],
  });
  assert.deepEqual(ttDoc.text.split('\n'), [
    '上段右の段落です。',
    '上段左の段落です。',
    imageLine('img-23'),
    '下段中の段落です。',
    '下段左の段落です。',
  ]);
});

test('deduplicateOcrLines keeps the whole line and drops overlapping partial detections', () => {
  const full = { x: 10, y: 10, width: 170, height: 18, text: '吾輩は猫である', confidence: 0.94, vertical: false };
  const partial = { ...full, x: 14, y: 12, width: 100, text: '吾輩 は猫', confidence: 0.97 };
  const next = { ...full, y: 32, text: '名前はまだ無い' };
  assert.deepEqual(deduplicateOcrLines([partial, full, next]), [full, next]);
});

test('deduplicateOcrLines drops a detected region covering two separately detected columns', () => {
  const line = { x: 40, y: 12, width: 24, height: 220, text: '日本語の縦組み', confidence: 0.94, vertical: true };
  const columns = [line, { ...line, x: 76 }];
  const paragraph = { ...line, width: 60, text: '日本語日本語', confidence: 0.99 };
  assert.deepEqual(deduplicateOcrLines([paragraph, ...columns]), columns);
});

test('deduplicateOcrLines drops a horizontal region enclosing vertical columns and keeps the horizontal heading', () => {
  const line = { x: 40, y: 52, width: 24, height: 220, text: '日本語の縦組み', confidence: 0.94, vertical: true };
  const columns = [line, { ...line, x: 76 }, { ...line, x: 112 }];
  const region = { ...line, width: 290, text: '段全体の誤認識', confidence: 0.99, vertical: false };
  const heading = { ...region, y: 12, width: 130, height: 20, text: '青い花' };
  assert.deepEqual(deduplicateOcrLines([region, heading, ...columns]), [...columns, heading]);
});

test('OCR glyph edges follow the printed gap in horizontal and vertical scans', () => {
  const { withOcrGlyphLayout } = loadTypescript('../app/utils/ocrGlyphLayout.ts');
  for (const vertical of [false, true]) {
    const width = vertical ? 16 : 60;
    const height = vertical ? 60 : 16;
    const pixels = new Uint8ClampedArray(width * height * 4).fill(255);
    for (let along = 5; along < 54; along++) {
      if (along >= 25 && along < 29) continue;
      for (let across = 4; across < 12; across++) {
        const offset = vertical ? (along * width + across) * 4 : (across * width + along) * 4;
        pixels.fill(0, offset, offset + 3);
      }
    }
    const box = { x: 0, y: 0, width, height, text: '漢字', vertical };
    const result = withOcrGlyphLayout({ pageWidth: width, pageHeight: height, boxes: [box] }, { width, height, data: pixels });
    const edges = result.boxes[0].glyphEdges;
    assert.equal(edges.length, 3);
    assert.ok(edges[0] > 0 && edges[2] < 1);
    assert.ok(edges[1] >= 25 / 60 && edges[1] < 29 / 60);
    assert.deepEqual(result.boxes[0].inkAcross, [4 / 16, 12 / 16]);
  }
});

test('extractGeometricRubyBoxes captures semantic and thin adjacent ruby while ignoring body columns', () => {
  const boxes = [
    { x: 400, y: 80, width: 36, height: 360, text: '漢字の読み方を学ぶ。', confidence: 0.96, role: 'main', vertical: true },
    { x: 440, y: 90, width: 14, height: 60, text: 'かんじ', confidence: 0.92, role: 'unknown', vertical: true },
    { x: 380, y: 90, width: 12, height: 48, text: 'よみかた', confidence: 0.91, role: 'ruby', vertical: true },
    { x: 280, y: 80, width: 36, height: 320, text: 'とてもたのしかったです。', confidence: 0.96, role: 'main', vertical: true },
    { x: 50, y: 760, width: 80, height: 20, text: 'イラスト', confidence: 0.9, role: 'figure', vertical: false },
  ];
  const rubies = extractGeometricRubyBoxes(boxes, true);
  assert.deepEqual(rubies.map(r => r.text).sort(), ['かんじ', 'よみかた']);
  assert.ok(rubies.every(r => r.source === 'heuristic' && r.kind === 'ruby'));
});
