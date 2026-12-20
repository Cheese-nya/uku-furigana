import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DOMParser } from '@xmldom/xmldom';
import JSZip from 'jszip';
import { loadTypescript } from './loadTypescript.mjs';

const { recognizeImportBatch } = loadTypescript('../app/utils/ocrService.ts');
const { prepareEpubOcr } = loadTypescript('../app/utils/epubOcr.ts');
const { importImagesAsBook } = loadTypescript('../app/utils/imageImporter.ts');

function installGlobals(t, values) {
  for (const [key, value] of Object.entries(values)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
    t.after(() => {
      if (original) Object.defineProperty(globalThis, key, original);
      else delete globalThis[key];
    });
  }
}

const nativePage = text => ({
  width: 600, height: 800,
  boxes: [{ x: 20, y: 20, width: 180, height: 30, text, confidence: 0.95, vertical: false }],
});
const makeItems = ids => ids.map(pageIndex => ({
  pageIndex,
  canvas: { toDataURL: () => String(pageIndex), getContext: () => null },
}));

test('batch recovery drains in-flight native calls and retries only unfinished pages in source order', async t => {
  const calls = [];
  const settled = [];
  let finishFirst;
  const first = new Promise(resolve => { finishFirst = resolve; });
  const recognize = async id => {
    calls.push(id);
    if (id === '5') return first;
    if (id === '9') {
      setImmediate(() => finishFirst(nativePage('先頭')));
      throw new Error('bad page');
    }
    return nativePage('末尾');
  };
  installGlobals(t, { window: { furiganaOcr: { isNative: true, recognize } } });
  const result = await recognizeImportBatch(makeItems([5, 9, 17]), {
    engine: 'apple-vision', onPageSettled: id => settled.push(id),
  });
  assert.deepEqual(calls, ['5', '9', '9', '17']);
  assert.deepEqual(settled, [5, 9, 17]);
  assert.deepEqual(result.map(p => p && [p.pageIndex, p.boxes[0].text]), [[5, '先頭'], null, [17, '末尾']]);
  await assert.rejects(recognizeImportBatch(makeItems([9]), { engine: 'apple-vision', requireSuccess: true }), /bad page/);
});

test('cancelling a native batch stops remaining pages without retrying or reporting completion', async t => {
  const abort = new AbortController();
  const calls = [];
  const settled = [];
  const recognize = async id => {
    calls.push(id);
    abort.abort();
    return nativePage('中止');
  };
  installGlobals(t, { window: { furiganaOcr: { isNative: true, recognize } } });
  await assert.rejects(recognizeImportBatch(makeItems([0, 1, 2]), {
    engine: 'apple-vision', signal: abort.signal, onPageSettled: id => settled.push(id),
  }), { name: 'AbortError' });
  assert.deepEqual(calls, ['0']);
  assert.deepEqual(settled, []);
});

test('cancelling an image-book batch keeps AbortError and releases every decoded canvas', async t => {
  const controller = new AbortController();
  const canvases = makeItems([0, 1, 2]).map(({ canvas }) => ({ ...canvas, width: 600, height: 800 }));
  const recognize = async () => {
    controller.abort();
    return nativePage('中止');
  };
  installGlobals(t, { window: { furiganaOcr: { isNative: true, recognize } } });
  const files = canvases.map((_, i) => new File(['data'], 'scan-' + i + '.png', { type: 'image/png' }));
  const progress = [];
  await assert.rejects(importImagesAsBook(files, {
    signal: controller.signal,
    decodeImageCanvas: async (_, i) => canvases[i],
    onProgress: e => progress.push(e.current),
  }), { name: 'AbortError' });
  assert.ok(canvases.every(c => !c.width && !c.height));
  assert.deepEqual(progress, [0]);
});

async function makeImageEpub(counts) {
  const zip = new JSZip();
  zip.file('META-INF/container.xml', '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>');
  const manifest = [];
  const spine = [];
  for (const [i, count] of counts.entries()) {
    manifest.push(`<item id="s${i}" href="s${i}.xhtml" media-type="application/xhtml+xml"/>`);
    spine.push(`<itemref idref="s${i}"/>`);
    const tags = [];
    for (let j = 0; j < count; j++) {
      const name = `page-${i}-${j}`;
      manifest.push(`<item id="${name}" href="${name}.png" media-type="image/png"/>`);
      zip.file(name + '.png', new Uint8Array([137, 80, 78, 71]));
      tags.push(`<img src="${name}.png" width="600" height="800"/>`);
    }
    zip.file(`s${i}.xhtml`, `<html xmlns="http://www.w3.org/1999/xhtml"><body>${tags.join('')}</body></html>`);
  }
  zip.file('book.opf', `<package><metadata/><manifest>${manifest.join('')}</manifest><spine>${spine.join('')}</spine></package>`);
  return zip.generateAsync({ type: 'arraybuffer' });
}

function installEpubCanvas(t, recognize) {
  const canvases = [];
  let peak = 0;
  installGlobals(t, {
    DOMParser,
    window: { furiganaOcr: { isNative: true, recognize } },
    Image: class {
      naturalWidth = 600;
      naturalHeight = 800;
      async decode() {}
      removeAttribute() {}
    },
    document: {
      createElement(tag) {
        assert.equal(tag, 'canvas');
        const id = canvases.length;
        const canvas = {
          width: 0, height: 0, toDataURL: () => String(id),
          getContext: () => ({ fillRect() {}, drawImage() {} }),
        };
        peak = Math.max(peak, 1 + canvases.filter(c => c.width && c.height).length);
        canvases.push(canvas);
        return canvas;
      },
    },
  });
  return { canvases, get peak() { return peak; } };
}

test('image EPUB limits decoded canvases inside a long chapter, preserves keys and reports each spine once', async t => {
  const data = await makeImageEpub([19, 1, 2]);
  const state = installEpubCanvas(t, async id => {
    if (id === '12') throw new Error('page failed');
    return nativePage('本文' + id);
  });
  // Use the explicit engine so the failed page is not redirected to a different engine.
  installGlobals(t, { localStorage: { getItem: () => JSON.stringify({ engine: 'apple-vision' }) } });
  const progress = [];
  const result = await prepareEpubOcr(data, new Set(['s0.xhtml', 's1.xhtml', 's2.xhtml']), {
    onProgress: e => progress.push([e.current, e.total]),
  });
  assert.deepEqual(progress, [[0, 3], [1, 3], [2, 3], [3, 3]]);
  assert.ok(state.peak <= 8, 'peak decoded canvases: ' + state.peak);
  assert.ok(state.canvases.every(c => c.width === 0 && c.height === 0));
  assert.equal(result.failed, 1);
  assert.equal(result.pages.length, 21);
  assert.deepEqual(result.pages.map(p => p.pageResult.pageIndex), Array.from({ length: 22 }, (_, i) => i).filter(i => i !== 12));
  assert.equal(result.pages[12].pageKey, 'epub:s0.xhtml#img-13');
  assert.equal(result.pages.at(-1).pageKey, 'epub:s2.xhtml#img-1');
});

test('aborting image EPUB pre-recognition releases the open batch and stops rasterizing', async t => {
  const data = await makeImageEpub([20]);
  const controller = new AbortController();
  const state = installEpubCanvas(t, async () => {
    controller.abort();
    return nativePage('中止');
  });
  await assert.rejects(prepareEpubOcr(data, new Set(['s0.xhtml']), { signal: controller.signal }), { name: 'AbortError' });
  assert.equal(state.canvases.length, 8);
  assert.ok(state.canvases.every(c => c.width === 0 && c.height === 0));
});

test('single-spine multi-image EPUB reports monotonic intra-spine fractions instead of jumping straight from 0 to 1', async t => {
  const data = await makeImageEpub([18]);
  installEpubCanvas(t, async id => nativePage('頁' + id));
  installGlobals(t, { localStorage: { getItem: () => JSON.stringify({ engine: 'apple-vision' }) } });

  const fractions = [];
  await prepareEpubOcr(
    data,
    new Set(['s0.xhtml']),
    {},
    {
      expectedImages: 18,
      onFraction: frac => fractions.push(frac),
    },
  );

  assert.ok(fractions.length >= 10, `expected smooth intra-spine updates, got ${fractions.length}`);
  assert.ok(fractions.some(f => f > 0.1 && f < 0.5), 'expected early intermediate progress');
  assert.ok(fractions.some(f => f >= 0.5 && f < 0.95), 'expected late intermediate progress');
  assert.equal(fractions.at(-1), 1);
  for (let i = 1; i < fractions.length; i += 1) {
    assert.ok(fractions[i] >= fractions[i - 1], `fraction regressed from ${fractions[i - 1]} to ${fractions[i]}`);
  }
});
