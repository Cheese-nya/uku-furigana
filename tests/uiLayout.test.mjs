import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const path = relativePath => fileURLToPath(new URL(`../${relativePath}`, import.meta.url));
const read = relativePath => readFileSync(path(relativePath), 'utf8');

test('Sidebar replaces ふ badge with ./logo.png app icon and preserves brand title', () => {
  const sidebar = read('app/components/Sidebar.tsx');
  const logoBytes = readFileSync(path('public/logo.png'));

  assert.equal(logoBytes.subarray(1, 4).toString('latin1'), 'PNG', 'public/logo.png must be a valid PNG');
  assert.deepEqual(
    { width: logoBytes.readUInt32BE(16), height: logoBytes.readUInt32BE(20) },
    { width: 1024, height: 1024 },
    'public/logo.png must be 1024x1024',
  );

  assert.match(sidebar, /<img[\s\S]*src="\.\/logo\.png"[\s\S]*data-testid="app-brand-icon"/);
  assert.match(sidebar, /data-testid="app-brand-icon"[\s\S]*h-\[30px\] w-\[30px\] shrink-0 rounded-lg/);
  assert.ok(sidebar.includes('data-testid="app-brand-title"'), 'Sidebar must preserve app-brand-title');
  assert.equal(sidebar.includes('>ふ<'), false, 'Sidebar must not contain old ふ placeholder badge');
});

test('Static export copies logo.png into out/ when out/index.html is present', t => {
  if (!existsSync(path('out/index.html'))) {
    t.skip('out/index.html not built; run npm run build:web to check static export');
    return;
  }
  assert.ok(existsSync(path('out/logo.png')), 'out/logo.png must exist alongside out/index.html');
});

test('Modal body prevents horizontal overflow while preserving legacy overflow-y-auto prefix', () => {
  const modal = read('app/components/Modal.tsx');
  assert.match(modal, /className="modal-body overflow-y-auto[^"]*overflow-x-hidden/);
  assert.match(modal, /className="modal-body overflow-y-auto[^"]*min-w-0/);
});

test('ReadingToolsSheet constrains OCR engine, segmented selectors, buttons, and cache status', () => {
  const sheet = read('app/components/ReadingToolsSheet.tsx');

  // OCR engine selector switches to axis="y" with full width and wrapping
  const ocrSectionIndex = sheet.indexOf('t.toolsOcrSection');
  assert.ok(ocrSectionIndex >= 0);
  const ocrSlice = sheet.slice(ocrSectionIndex);
  assert.match(ocrSlice, /<LiquidSelector[\s\S]*?axis="y"[\s\S]*?ariaLabel=\{t\.toolsOcrEngine\}[\s\S]*?w-full/);
  assert.match(ocrSlice, /\[&>\[data-opt\]\]:w-full/);
  assert.match(ocrSlice, /\[&>\[data-opt\]\]:whitespace-normal/);

  // toolsEngine and toolsTarget selectors constrain children with min-w-0 and flex-1
  const engineMatch = sheet.match(/<LiquidSelector[\s\S]*?ariaLabel=\{t\.toolsEngine\}[\s\S]*?\/>/);
  assert.ok(engineMatch, 'toolsEngine LiquidSelector must exist');
  assert.match(engineMatch[0], /min-w-0/);
  assert.match(engineMatch[0], /\[&>\[data-opt\]\]:min-w-0/);

  const targetMatch = sheet.match(/<LiquidSelector[\s\S]*?ariaLabel=\{t\.toolsTarget\}[\s\S]*?\/>/);
  assert.ok(targetMatch, 'toolsTarget LiquidSelector must exist');
  assert.match(targetMatch[0], /min-w-0/);
  assert.match(targetMatch[0], /\[&>\[data-opt\]\]:min-w-0/);

  // Dictionary import buttons allow multi-line wrapping on narrow viewports
  const importButtons = sheet.match(/className="btn[^"]*"[^>]*onClick=\{\(\) => (?:fileRef|nameFileRef)\.current\?\.click\(\)\}/g) ?? [];
  assert.equal(importButtons.length, 2, 'expected both dictionary import buttons');
  for (const btn of importButtons) {
    assert.match(btn, /h-auto/);
    assert.match(btn, /min-h-\[34px\]/);
    assert.match(btn, /max-w-full/);
  }

  // ocrCacheStatus uses break-words instead of truncate
  assert.match(ocrSlice, /className="min-w-0 flex-1 break-words leading-snug"/);
  assert.equal(ocrSlice.includes('min-w-0 flex-1 truncate'), false, 'ocrCacheStatus must not truncate');
});

test('LlmFields wraps long error and connection test status strings', () => {
  const llm = read('app/components/LlmFields.tsx');
  assert.match(llm, /modelsError && <p role="alert" className="[^"]*break-words \[overflow-wrap:anywhere\]/);
  assert.match(llm, /<span className="min-w-0 flex-1">\{[^<]*fill\([^<]*toolsModelSummary[^<]*<\/span>/);
  assert.match(llm, /min-w-0 break-words \[overflow-wrap:anywhere\]/);
});
