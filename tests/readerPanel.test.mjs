import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadTypescript } from './loadTypescript.mjs';

const { plainScriptLines } = loadTypescript('../app/utils/plainScript.ts');
const { sameAnnotationDocument } = loadTypescript('../app/utils/annotationSnapshot.ts');
const {
  DEFAULT_READER_PREFS,
  READER_FONT_SIZE_MAX,
  READER_FONT_SIZE_MIN,
  READER_PREFS_KEY,
  clampReaderFontSize,
  parseReaderPrefs,
} = loadTypescript('../app/utils/readerPreferences.ts');

const source = readFileSync(
  fileURLToPath(new URL('../app/components/ReaderPanel.tsx', import.meta.url)),
  'utf8',
);

const line = readFileSync(fileURLToPath(new URL('../app/components/ReaderLine.tsx', import.meta.url)), 'utf8');

const read = path => readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8');
const typography = read('../app/components/TypographyPopover.tsx');
const settings = read('../app/components/SettingsMenu.tsx');
const editor = read('../app/components/EditorWorkspace.tsx');
const correction = read('../app/components/RubyCorrectionModal.tsx');
const mobileNav = read('../app/components/MobileNavBar.tsx');
const sidebar = read('../app/components/Sidebar.tsx');

test('阅读器：沉浸式正文 + 底部玻璃胶囊（返回、标题与进度、注音开关、Aa）', () => {
  assert.ok(source.includes('data-testid="reader-script-canvas"'));
  assert.match(source, /max-w-\[34em\]/, '34em reading column');
  assert.ok(source.includes('useGlass'), 'capsule uses the refracting glass material');
  assert.ok(source.includes('onGoToLibrary'), 'back button returns to the library');
  assert.ok(source.includes('<IconRuby'), 'ruby toggle');
  assert.ok(source.includes('<TypographyPopover'), 'Aa popover');
  assert.equal(source.includes('sticky top-0'), false, 'no sticky top header');
});

test('阅读器：下滑按累计距离隐藏胶囊，上滑/点按/到顶到底出现，隐藏时底部 2px 进度线', () => {
  assert.ok(/travel\s*>\s*24/.test(source) && /travel\s*<\s*-12/.test(source));
  assert.ok(source.includes('handleCanvasClick') && source.includes('setHudVisible(prev => !prev)'));
  assert.ok(source.includes('y >= max - 4 || y < 40'));
  assert.ok(source.includes('bottom-1 left-[22px] right-[22px]'), 'bottom progress line');
});

test('阅读器 Aa：注音方式、排版方向（竖排）、字体、字号、显示注音', () => {
  assert.ok(source.includes('writingMode={prefs.writingMode}'), 'reader passes the writing direction');
  assert.ok(source.includes('vertical-script-flow'), 'vertical writing kept');
  assert.equal(READER_PREFS_KEY, 'furigana_reader_prefs_v3', 'existing reader preferences keep their key');
  assert.ok(source.includes('maxFontSize={READER_FONT_SIZE_MAX}'), 'reader passes the larger upper bound');
  assert.equal(editor.includes('maxFontSize='), false, 'editor keeps the shared 14–26 px range for export');
  assert.ok(typography.includes('reader-writing-mode-toggle'), 'writing-direction segment');
  for (const key of ['t.fontLabel', 't.fontSizeLabel', 't.showRubyLabel', 'role="switch"', 'aria-valuetext']) {
    assert.ok(typography.includes(key), `typography popover needs ${key}`);
  }
});

test('阅读器字号：最大 40 px，旧偏好被钳制，工作台仍保持 14–26 px', () => {
  assert.equal(READER_FONT_SIZE_MIN, 14);
  assert.equal(READER_FONT_SIZE_MAX, 40);
  assert.equal(DEFAULT_READER_PREFS.fontSize, 19);
  assert.equal(typography.includes('maxFontSize = 26'), true, 'shared popover defaults to the editor bounds');
  assert.equal(clampReaderFontSize(40), 40);
  assert.equal(clampReaderFontSize(50), 40);
  assert.equal(clampReaderFontSize(8), 14);
  assert.equal(clampReaderFontSize(Number.NaN), 19);

  const parsed = parseReaderPrefs(JSON.stringify({ ...DEFAULT_READER_PREFS, fontSize: 40 }));
  assert.equal(parsed.fontSize, 40, 'a stored 40 px survives reload');
  assert.equal(parseReaderPrefs('{"fontSize":32}').fontSize, 32);
  assert.equal(parseReaderPrefs('{"fontSize":50}').fontSize, 40);
  assert.equal(parseReaderPrefs('not json').fontSize, 19);
  assert.deepEqual(parseReaderPrefs(null), DEFAULT_READER_PREFS);
  assert.ok(source.includes('fontAnchorRef'), 'size changes anchor the current line while reflowing');
});

test('阅读器：样稿以外的冗余开关仍保持精简，并支持主题与书签/检索', () => {
  for (const removed of ['showLineNumbers', 'textAlign', 'customRubyColor', 'RUBY_COLOR_SWATCHES', 'mint', 'requestFullscreen',
    'reader-fullscreen-btn', 'touch_reveal', 'review_only', 'speechSynthesis']) {
    assert.equal(source.includes(removed), false, `ReaderPanel must not contain ${removed}`);
  }
  assert.ok(source.includes('data-reader-theme='), 'ReaderPanel exposes reader theme attribute');
  assert.ok(source.includes('onAddBookmark') && source.includes('onRemoveBookmark'), 'ReaderPanel supports bookmarks');
  assert.ok(source.includes('searchHighlight'), 'ReaderPanel supports in-book search highlighting');
  const emojis = source.match(/\p{Extended_Pictographic}/gu) ?? [];
  assert.deepEqual(emojis, []);
});

test('阅读器：说话人标签与正文开头去重', () => {
  assert.ok(line.includes('const speaker = line.speaker || speakerMatch?.[1];'));
  assert.ok(line.includes('text.startsWith(speaker)'));
});

test('阅读器翻译按钮：仅首次显示一条可关闭的拖动提示', () => {
  const button = read('../app/components/FloatingTranslationButton.tsx');
  const css = read('../app/components/FloatingTranslationButton.css');
  const i18n = loadTypescript('../app/utils/i18n.ts').translations;
  for (const locale of ['zh-CN', 'en']) {
    assert.ok(i18n[locale].readerTranslationGuide.length > 0, `${locale} needs the guide copy`);
    assert.ok(i18n[locale].readerTranslationGuideDismiss.length > 0, `${locale} needs the dismiss label`);
  }
  assert.ok(source.includes('<FloatingTranslationButton') && source.includes('          t={t}'), 'reader passes its translations');
  for (const part of ['reader-translation-guide', 'TRANSLATION_GUIDE_KEY', 'translationGuideSeen', 'guideShownThisSession', 'GUIDE_VISIBLE_MS', 'translationGuidePosition']) {
    assert.ok(button.includes(part), `guide needs ${part}`);
  }
  assert.ok(button.includes('localStorage.setItem(TRANSLATION_GUIDE_KEY'), 'guide writes its once-only marker');
  assert.ok(button.includes('onDismiss={guide.complete}'), 'guide can be dismissed');
  assert.ok(css.includes('.ft-guide[data-side=') && css.includes('prefers-reduced-motion'), 'guide has both pointers and reduced-motion styling');
});

test('阅读器：注音失败或初次加载时显示台本库原文，而不是空白页', () => {
  assert.ok(source.includes('plainScriptLines'), 'ReaderPanel falls back to the stored text');
  assert.ok(source.includes('Boolean(error) && !isProcessing && annotatedLines.length === 0'), 'detects annotation failure cleanly');
  assert.ok(source.includes('annotatedLines.length > 0 ? annotatedLines : plainLines'), 'shows annotated lines once ready, plain lines beforehand or on failure');
  assert.ok(source.includes('readerPlainTextNote'), 'and says why the text is plain on error');
  assert.deepEqual(
    plainScriptLines('第一行\n\n第三行').map(entry => [entry.cleanText, entry.tokens.map(token => token.surface).join('')]),
    [['第一行', '第一行'], ['', ''], ['第三行', '第三行']],
  );
});

test('工作台：样稿工具条 + 导出选格式（含存入台本库）+ 右上角导入（文件 / 台本库）', () => {
  assert.ok(editor.includes('data-testid="workbench-export-submit-btn"'));
  assert.ok(editor.includes('export-format-option-'));
  assert.ok(editor.includes('handleExport(format)'));
  assert.ok(editor.includes('handleSaveToLibrary()'), 'save to library lives in the export menu');
  assert.ok(editor.includes('t.importFromLibrary') && editor.includes('t.chooseFile'), 'import: choose file or from library');
  assert.ok(editor.includes('t.annotateErrorTitle'), 'annotation failure is not reported as a dictionary failure');
  assert.ok(editor.includes('<IconMoreVertical'), 'round ⋮ settings button at top-left on phones');
  assert.ok(editor.includes('t.tapKanjiHint') && editor.includes('t.statAuto'), 'preview card header and stats');
  for (const removed of ['setPreviewWritingMode', 'rubyColor', 'setLineSpacing', 'editor-pixiv-toggle', 't.clearButton', "'split'", 'handleOpenInReader']) {
    assert.equal(editor.includes(removed), false, `EditorWorkspace must not contain ${removed}`);
  }
});

test('工作台：同一台本编辑原文时保留完成的预览快照，切换台本不保留', () => {
  const input = (text, documentId) => ({ text, documentId, rubyType: 'hiragana', glossary: [], sourceOverrides: [], overrides: [] });
  assert.equal(sameAnnotationDocument(input('号哭', 'script:1'), input('号哭が', 'script:1')), true);
  assert.equal(sameAnnotationDocument(input('号哭', 'script:1'), input('号哭が', 'script:2')), false);
  assert.equal(sameAnnotationDocument(input('号哭', ''), input('号哭が', '')), false, 'initial scratch document still uses the text identity');
  assert.equal(sameAnnotationDocument(input('号哭', ''), input('号哭', 'script:1')), false, 'a newly resolved document does not inherit scratch results');
  const hook = read('../app/hooks/useFuriganaWorker.ts');
  assert.ok(hook.includes('sameAnnotationDocument'), 'worker keeps the stable snapshot by document identity');
  assert.ok(editor.includes('key={documentId}'), 'switching documents still remounts the preview');
});

test('改读音面板：候选、自定义、仅此处/全文同词/记住、取消/应用', () => {
  for (const key of ['t.scopeOccurrence', 't.scopeDocument', 't.scopeRemember', 't.customRubyPlaceholder', 't.applyButton', 't.cancel']) {
    assert.ok(correction.includes(key), `correction sheet needs ${key}`);
  }
  for (const removed of ['restoreAutomaticRuby', 'saveAndOpenNextReview', 'resizeRubyRange']) {
    assert.equal(correction.includes(removed), false, `correction sheet must not contain ${removed}`);
  }
});

test('设置菜单：语言、外观（自动/浅色/深色）、学到的读音、专名词典、词典状态', () => {
  for (const key of ['t.languageLabel', 't.themeAuto', 't.themeLight', 't.themeDark', 't.learnedReadingsMenu', 't.properNounGlossary', 'dictionaryLabel']) {
    assert.ok(settings.includes(key), `settings menu needs ${key}`);
  }
  for (const removed of ['x.com', 'github.com', 'reward_qrcode', 'v1.2.0', 'sidebarDeps']) {
    assert.equal(settings.includes(removed), false, `settings menu must not contain ${removed}`);
  }
});

test('外壳：桌面玻璃侧栏，手机 52px 玻璃 Tab 栏（无额外按钮）', () => {
  assert.ok(sidebar.includes('data-testid="app-brand-icon"'), 'sidebar renders the app icon');
  assert.ok(sidebar.includes('src="./logo.png"'), 'sidebar icon points to ./logo.png');
  assert.equal(sidebar.includes('>ふ<'), false, 'sidebar must not use the old ふ placeholder badge');
  assert.ok(existsSync(fileURLToPath(new URL('../public/logo.png', import.meta.url))), 'public/logo.png must exist');
  assert.ok(sidebar.includes('data-testid="app-brand-title"'));
  assert.ok(sidebar.includes('t.settingsTitle'), 'sidebar keeps the mockup settings row');
  assert.ok(mobileNav.includes('h-[52px]') && mobileNav.includes('glass glass-solid glass-nav') && mobileNav.includes('<LiquidSelector'));
  assert.equal(mobileNav.includes('IconGear'), false, 'no extra settings button next to the tab bar');
});

test('iPhone 竖屏锁定', () => {
  const infoPlist = read('../ios/App/App/Info.plist');
  const sceneDelegate = read('../ios/App/App/SceneDelegate.swift');
  // 4. iPhone portrait-only orientation lock
  const iphoneOrientationBlock = infoPlist.slice(
    infoPlist.indexOf('<key>UISupportedInterfaceOrientations</key>'),
    infoPlist.indexOf('<key>UISupportedInterfaceOrientations~ipad</key>'),
  );
  assert.ok(
    iphoneOrientationBlock.includes('<string>UIInterfaceOrientationPortrait</string>'),
    'iPhone must support Portrait',
  );
  assert.equal(
    iphoneOrientationBlock.includes('UIInterfaceOrientationLandscapeLeft'),
    false,
    'iPhone must not support LandscapeLeft by default',
  );
  assert.equal(
    iphoneOrientationBlock.includes('UIInterfaceOrientationLandscapeRight'),
    false,
    'iPhone must not support LandscapeRight by default',
  );
  assert.ok(
    sceneDelegate.includes('supportedInterfaceOrientations'),
    'SceneDelegate FuriganaBridgeViewController must override supportedInterfaceOrientations',
  );
});

test('上下滑动到底防黑条：Web/iOS/Android 全链路同步画布底色并禁用原生外层回弹与安全区内边距错位', () => {
  const pageSource = readFileSync(
    fileURLToPath(new URL('../app/page.tsx', import.meta.url)),
    'utf8',
  );
  const themeHookSource = readFileSync(
    fileURLToPath(new URL('../app/hooks/useThemeMode.ts', import.meta.url)),
    'utf8',
  );
  const pageAndThemeSource = `${pageSource}\n${themeHookSource}`;
  const capacitorConfigSource = readFileSync(
    fileURLToPath(new URL('../capacitor.config.ts', import.meta.url)),
    'utf8',
  );
  // Generated by `cap sync` and git-ignored, so a fresh clone does not have it yet.
  const iosCapConfigPath = fileURLToPath(new URL('../ios/App/App/capacitor.config.json', import.meta.url));
  const iosCapConfig = existsSync(iosCapConfigPath) ? JSON.parse(readFileSync(iosCapConfigPath, 'utf8')) : null;
  const sceneDelegate = readFileSync(
    fileURLToPath(new URL('../ios/App/App/SceneDelegate.swift', import.meta.url)),
    'utf8',
  );
  const mainActivity = readFileSync(
    fileURLToPath(new URL('../android/src/com/cheese/uku/MainActivity.java', import.meta.url)),
    'utf8',
  );

  // 2. iOS Capacitor configures backgroundColor & disables outer UIScrollView bounce and syncs furiganaTheme
  assert.ok(
    capacitorConfigSource.includes("backgroundColor: '#F2F2F7'"),
    'capacitor.config.ts must set ios.backgroundColor to #F2F2F7',
  );
  if (iosCapConfig) {
    assert.equal(
      iosCapConfig.ios?.backgroundColor,
      '#F2F2F7',
      'ios/App/App/capacitor.config.json must set ios.backgroundColor to #F2F2F7 (re-run cap sync)',
    );
  }
  assert.ok(
    sceneDelegate.includes('capacitorDidLoad'),
    'SceneDelegate must override capacitorDidLoad to re-apply background after CAPBridgeViewController.prepareWebView',
  );
  assert.ok(
    sceneDelegate.includes('webView.scrollView.bounces = false'),
    'SceneDelegate must disable outer WKWebView scrollView bounce',
  );
  assert.ok(
    sceneDelegate.includes('furiganaTheme'),
    'SceneDelegate must register furiganaTheme WKScriptMessageHandler to sync native window/underPage color',
  );
  assert.ok(
    pageAndThemeSource.includes('furiganaTheme'),
    'app/page.tsx / useThemeMode.ts must notify native furiganaTheme handler when theme changes',
  );

  // 3. Android MainActivity disables WebView overscroll and syncs status/navigation bar color
  assert.ok(
    mainActivity.includes('OVER_SCROLL_NEVER'),
    'Android MainActivity must disable WebView overscroll glow',
  );
  assert.ok(
    mainActivity.includes('syncTheme'),
    'Android MainActivity must expose syncTheme on AndroidBridge',
  );
});

test('复合词基字不被宽读音撑开：globals.css 全局设置 ruby-align: center', () => {
  const globalsCss = readFileSync(
    fileURLToPath(new URL('../app/globals.css', import.meta.url)),
    'utf8',
  );

  // Chrome 默认 `space-around` 会在读音比基字宽时把「約束」「教室」撑成「約 束」「教 室」。
  const rubyAlignMatches = globalsCss.match(/^ruby\s*\{[^}]*ruby-align:\s*center;[^}]*\}/gm) ?? [];
  assert.equal(
    rubyAlignMatches.length > 0,
    true,
    'app/globals.css must declare a global `ruby { ruby-align: center; }` rule',
  );
  assert.equal(
    globalsCss.includes('ruby-align: space-around'),
    false,
    'app/globals.css must not opt back into space-around ruby alignment',
  );

  // 阅读器画布与工作台预览共用同一条全局规则，无需在 .script-line 之外重复声明。
  assert.ok(
    globalsCss.includes('.script-line ruby'),
    'app/globals.css must keep the scoped .script-line ruby rule',
  );
});

test('<ruby> 永远保持行内（WebKit 对块级 ruby 会丢失或错位 <rt>）', () => {
  for (const file of ['RubyCorrectionModal.tsx', 'EditorWorkspace.tsx', 'ReaderPanel.tsx']) {
    const component = readFileSync(fileURLToPath(new URL(`../app/components/${file}`, import.meta.url)), 'utf8');
    for (const match of component.matchAll(/<ruby\b[^>]*className="([^"]*)"/g)) {
      assert.doesNotMatch(match[1], /(^|\s)(block|inline-block|flex|grid)(\s|$)/, `${file}: <ruby> must not be block-level`);
    }
  }
});

test('Liquid Glass v2：弹窗无嵌套模糊、浮层自适应视口、目录与键盘导航完善', () => {
  const popover = read('../app/components/glass/GlassPopover.tsx');
  const selector = read('../app/components/glass/LiquidSelector.tsx');
  const feedback = read('../app/components/FeedbackModal.tsx');
  const glossary = read('../app/components/GlossaryModal.tsx');

  assert.ok(popover.includes('ResizeObserver') && popover.includes('maxHeight'), 'GlassPopover repositions on content resize and clamps height');
  assert.ok(selector.includes('ArrowLeft') && selector.includes('ArrowRight'), 'LiquidSelector supports arrow-key navigation');
  assert.equal(/backdrop-blur/.test(feedback), false, 'FeedbackModal must not nest backdrop-blur inside Modal');
  assert.equal(feedback.includes('text-white'), false, 'FeedbackModal must use design tokens instead of text-white');
  assert.ok(glossary.includes('visible.length === 0'), 'GlossaryModal renders an explicit empty state');
  assert.ok(source.includes('hudVisible || navigation.running || aaOpen || tocOpen'), 'ReaderPanel hides bottom progress bar when TOC is open');
  assert.ok(source.includes('{!isVertical && <div className="scroll-edge'), 'ReaderPanel omits top scroll-edge blur in vertical mode');
});

test('阅读器：M3 原版 PDF/EPUB 阅读器集成、降级提示、page.tsx 注音传递与多语言文案完整', () => {
  const pageSource = read('../app/page.tsx');
  const tocSource = read('../app/components/TocCard.tsx');
  const i18n = loadTypescript('../app/utils/i18n.ts').translations;

  assert.ok(source.includes('loadBookSource'), 'ReaderPanel loads stored book source binary');
  assert.ok(source.includes('<PdfOriginalReader'), 'ReaderPanel mounts PdfOriginalReader');
  assert.ok(source.includes('<EpubOriginalReader'), 'ReaderPanel mounts EpubOriginalReader');
  assert.ok(source.includes('data-testid="reader-legacy-fallback-notice"'), 'ReaderPanel renders legacy fallback notice');
  assert.ok(source.includes('data-testid="reader-switch-original-btn"'), 'ReaderPanel allows switching back from reflow to original');
  assert.ok(pageSource.includes('annotateText={annotateReaderText}'), 'app/page.tsx passes annotateText to ReaderPanel');
  assert.ok(pageSource.includes('annotationRevision={readerAnnotationRevision}'), 'app/page.tsx passes annotationRevision to ReaderPanel');
  assert.ok(tocSource.includes('totalSourcePages') && tocSource.includes('onJumpPage'), 'TocCard supports page jump without pageStarts');

  const requiredKeys = [
    'readerLoadingOriginal',
    'readerOriginalView',
    'readerReflowView',
    'readerLegacyFallbackNotice',
    'readerPdfZoomFitWidth',
    'readerPdfZoomFitPage',
    'readerPdfZoomIn',
    'readerPdfZoomOut',
    'readerPdfLoadError',
    'readerPdfPasswordPrompt',
    'readerEpubLoadError',
    'readerEpubPrevSpine',
    'readerEpubNextSpine',
    'readerEpubSpineOf',
    'readerOcrPageAction',
  ];
  for (const locale of ['zh-CN', 'en']) {
    for (const key of requiredKeys) {
      assert.ok(typeof i18n[locale][key] === 'string' && i18n[locale][key].length > 0, `${locale}.${key} must be non-empty`);
    }
  }
});

test('PDF stays in the source layout while EPUB keeps the reflow switch', () => {
  const pdfReader = read('../app/components/PdfOriginalReader.tsx');
  assert.doesNotMatch(pdfReader, /onSwitchToReflow|reader-switch-reflow-btn/);
  assert.match(source, /fixedLayout=\{book.format === 'pdf'\}/);
  assert.match(source, /book.format === 'pdf' \? \(\s*<div role="alert"[^>]*>\s*\{t.readerPdfLoadError\}/);
  assert.match(read('../app/components/EpubOriginalReader.tsx'), /reader-switch-reflow-btn/);
});
