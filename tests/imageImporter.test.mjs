import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadTypescript } from './loadTypescript.mjs';

const {
  sortImageFilesNaturally,
  recognizeImageToText,
  importImagesAsBook,
  computeOcrTargetLongSide,
  isBlankCanvas,
} = loadTypescript('../app/utils/imageImporter.ts');
const { imageLine } = loadTypescript('../app/utils/bookAssets.ts');
const { detectBookFormat } = loadTypescript('../app/utils/bookImport.ts');

test('sortImageFilesNaturally orders numbered pages numerically regardless of zero padding', () => {
  const names = ['page_10.png', 'page_2.png', 'page_1.png', 'page_20.png'];
  const files = names.map(name => new File(['x'], name, { type: 'image/png' }));
  const sorted = sortImageFilesNaturally(files);
  assert.deepEqual(sorted.map(f => f.name), ['page_1.png', 'page_2.png', 'page_10.png', 'page_20.png']);
});

test('detectBookFormat detects PNG, JPEG, WEBP, GIF, and BMP by MIME and magic bytes', async () => {
  const samples = [
    ['png', [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]],
    ['jpg', [0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0]],
    ['webp', [0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]],
    ['gif', [0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0, 0, 0, 0, 0, 0]],
    ['bmp', [0x42, 0x4d, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]],
  ];
  for (const [label, bytes] of samples) {
    // No extension and generic MIME simulates Android content:// URIs
    const blobless = new File([new Uint8Array(bytes)], 'content:1234', { type: '' });
    assert.equal(await detectBookFormat(blobless), 'image', `magic detection failed for ${label}`);
  }
  const byExt = new File(['abc'], 'scan.PNG', { type: '' });
  assert.equal(await detectBookFormat(byExt), 'image');
});

test('recognizeImageToText & importImagesAsBook reconstruct ordered pages, pageStarts, and chapters via recognizePage seam', async () => {
  const f2 = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'novel_page2.png', { type: 'image/png' });
  const f1 = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'novel_page1.png', { type: 'image/png' });

  const single = await recognizeImageToText(f1, {
    recognizePage: async () => ({
      pageIndex: 0,
      pageWidth: 800,
      pageHeight: 1200,
      engineUsed: 'ndlocr-lite',
      elapsedMs: 12,
      warnings: [],
      boxes: [
        { x: 600, y: 100, width: 30, height: 300, text: 'これはテストです。', confidence: 0.95, role: 'main', vertical: true },
      ],
    }),
  });
  assert.equal(single.text, 'これはテストです。');
  assert.equal(single.defaultWritingMode, 'vertical');

  const progressLog = [];
  const book = await importImagesAsBook([f2, f1], {
    onProgress: p => progressLog.push(p),
    recognizePage: async ({ pageIndex }) => ({
      pageIndex,
      pageWidth: 800,
      pageHeight: 1200,
      engineUsed: 'ndlocr-lite',
      elapsedMs: 15,
      warnings: [],
      boxes: pageIndex === 0
        ? [
            { x: 100, y: 100, width: 300, height: 40, text: '第一章　朝', confidence: 0.96, role: 'title', vertical: false },
            { x: 100, y: 200, width: 500, height: 24, text: '朝日が昇る。', confidence: 0.95, role: 'main', vertical: false },
          ]
        : [
            { x: 100, y: 100, width: 300, height: 40, text: '第二章　夜', confidence: 0.96, role: 'title', vertical: false },
            { x: 100, y: 200, width: 500, height: 24, text: '月が輝く。', confidence: 0.95, role: 'main', vertical: false },
          ],
    }),
  });

  assert.equal(book.title, 'novel_page1');
  assert.deepEqual(book.text.split('\n'), ['第一章　朝', '朝日が昇る。', '第二章　夜', '月が輝く。']);
  assert.deepEqual(book.pageStarts, [0, 2]);
  assert.deepEqual(book.chapters.map(c => c.title), ['第一章　朝', '第二章　夜']);
  assert.ok(progressLog.some(p => p.stage === 'ocr' && p.current === 1 && p.total === 2));
});

function makeTestCanvas(width, height, bg = [255, 255, 255], patch = null) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    data[i * 4] = bg[0];
    data[i * 4 + 1] = bg[1];
    data[i * 4 + 2] = bg[2];
    data[i * 4 + 3] = 255;
  }
  if (patch) {
    for (let y = patch.y; y < patch.y + patch.h; y += 1) {
      for (let x = patch.x; x < patch.x + patch.w; x += 1) {
        const off = (y * width + x) * 4;
        data[off] = patch.rgb[0];
        data[off + 1] = patch.rgb[1];
        data[off + 2] = patch.rgb[2];
        data[off + 3] = 255;
      }
    }
  }
  return {
    width,
    height,
    getContext: () => ({
      getImageData: () => ({ data }),
    }),
  };
}

test('computeOcrTargetLongSide adapts to landscape two-page spreads and isBlankCanvas detects uniform vs illustrated pages', () => {
  assert.equal(computeOcrTargetLongSide(2400, 1400), 2200);
  assert.equal(computeOcrTargetLongSide(1200, 1800), 1600);
  assert.equal(computeOcrTargetLongSide(1500, 1300), 1600);

  const blankWhite = makeTestCanvas(64, 64, [255, 255, 255]);
  const blankCreamWithDust = makeTestCanvas(64, 64, [246, 242, 232], { x: 0, y: 0, w: 2, h: 2, rgb: [10, 10, 10] });
  const illustrated = makeTestCanvas(64, 64, [255, 255, 255], { x: 12, y: 12, w: 30, h: 30, rgb: [20, 30, 80] });

  assert.equal(isBlankCanvas(blankWhite), true);
  assert.equal(isBlankCanvas(blankCreamWithDust), true);
  assert.equal(isBlankCanvas(illustrated), false);
});

test('importImagesAsBook preserves full-page & inline DEIM illustrations, skips cover/blank pages, and releases canvases', async () => {
  const files = ['p1.png', 'p2.png', 'p3.png', 'p4.png'].map(
    name => new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], name, { type: 'image/png' }),
  );
  const canvases = [
    makeTestCanvas(64, 64, [255, 255, 255], { x: 8, y: 8, w: 40, h: 40, rgb: [40, 40, 40] }), // p1 cover
    makeTestCanvas(64, 64, [255, 255, 255], { x: 8, y: 8, w: 48, h: 48, rgb: [15, 60, 130] }), // p2 full-page illustration
    makeTestCanvas(64, 64, [255, 255, 255]), // p3 blank white
    makeTestCanvas(64, 64, [255, 255, 255], { x: 10, y: 10, w: 36, h: 36, rgb: [90, 20, 20] }), // p4 text + DEIM figure
  ];

  const book = await importImagesAsBook(files, {
    decodeImageCanvas: async (_file, pageIndex) => canvases[pageIndex],
    encodeOcrFigure: async (pageIndex, _canvas, rect) => ({
      mime: 'image/jpeg',
      data: new Uint8Array([pageIndex + 1, rect ? 2 : 1]),
    }),
    recognizePage: async ({ pageIndex }) => {
      if (pageIndex === 0) {
        return {
          pageIndex,
          pageWidth: 1000,
          pageHeight: 1400,
          engineUsed: 'ndlocr-lite',
          elapsedMs: 10,
          warnings: [],
          boxes: [
            { x: 100, y: 100, width: 300, height: 40, text: '表紙', confidence: 0.96, role: 'title', vertical: false },
          ],
        };
      }
      if (pageIndex === 1 || pageIndex === 2) {
        return {
          pageIndex,
          pageWidth: 1000,
          pageHeight: 1400,
          engineUsed: 'ndlocr-lite',
          elapsedMs: 10,
          warnings: [],
          boxes: [],
        };
      }
      return {
        pageIndex,
        pageWidth: 1000,
        pageHeight: 1400,
        engineUsed: 'ndlocr-lite',
        elapsedMs: 14,
        warnings: [],
        boxes: [
          { x: 80, y: 100, width: 800, height: 32, text: '見開き後の本文です。十分な長さを確保しています。', confidence: 0.95, role: 'main', vertical: false },
          { x: 80, y: 1050, width: 800, height: 32, text: '図版の下に続く本文です。こちらも十分な長さです。', confidence: 0.95, role: 'main', vertical: false },
        ],
        figures: [
          // Valid figure: 600x450 = 270,000 / 1,400,000 = 19.3% >= 12%, 0 text overlap.
          { x: 200, y: 300, width: 600, height: 450, confidence: 0.92, className: 'block_fig' },
          // Rejected small decoration: 80x80 < 120.
          { x: 80, y: 800, width: 80, height: 80, confidence: 0.9, className: 'block_fig' },
        ],
      };
    },
  });

  assert.deepEqual(book.images.map(img => img.id), ['img-1', 'img-2']);
  assert.deepEqual(book.text.split('\n'), [
    '表紙',
    imageLine('img-1'),
    '見開き後の本文です。十分な長さを確保しています。',
    imageLine('img-2'),
    '図版の下に続く本文です。こちらも十分な長さです。',
  ]);
  for (const canvas of canvases) {
    assert.equal(canvas.width, 0);
    assert.equal(canvas.height, 0);
  }
});
