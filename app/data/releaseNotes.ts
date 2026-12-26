/**
 * In-app release notes ("更新内容"). Shown only from Settings — never as a popup.
 * Bullets are short, user-facing sentences: what changed for the reader, not the commit log.
 * Newest first; `RELEASE_NOTES[0].version` is the version the yellow dot keys on.
 */
export interface ReleaseNote {
  version: string;
  /** ISO date, e.g. "2026-10-26". */
  date: string;
  items: Record<'zh-CN' | 'en', string[]>;
}

export const RELEASE_NOTES: ReleaseNote[] = [
  {
    version: '2.1.1',
    date: '2026-12-26',
    items: {
      'zh-CN': [
        'PDF 默认整页显示，上下滑动翻页。点「适合宽度」可切换到连续阅读。',
        '放大后可以左右拖到页面两端。点「整页适应」即可回到当前页全貌。',
        '修复小屏幕上假名消失和竖排假名错位的问题，补充部分汉字和口语词形的读音。',
      ],
      en: [
        'PDFs now open one page at a time. Swipe up or down to turn pages, or choose Fit width for continuous reading.',
        'Pan to either edge after zooming in. Choose Fit page to see the entire current page again.',
        'Fixed missing furigana on small screens and misaligned readings in vertical text. Added readings for some kanji and colloquial forms.',
      ],
    },
  },
  {
    version: '2.1.0',
    date: '2026-12-24',
    items: {
      'zh-CN': [
        '软件更新改从 GitHub 公开仓库获取最新正式版，下载后校验 SHA-256。',
        'Gemini 现支持 Google 原生 API。在「设置 → 翻译与查词 → 大模型 API」中选择 Gemini，粘贴 Google AI Studio 的 API Key，即可选择模型、测试连接、翻译和校对读音。已有的 Key 和模型设置会保留。',
        'PDF 阅读器固定使用原页版式，修复部分日文竖排文档侧转和振假名错位。扫描页和图片型 EPUB 支持本地 OCR。',
        '「全部导出」新增「按原格式」，可一次打包导出多种文件。导出的 PDF 会重新生成，版式可能与原件不同。',
        '台本库恢复 JSON 备份导入与导出。请另行保存原始文档和图片。',
        '改进 Pixiv 公开小说的免登录导入，优化批处理和大文件导入进度显示。',
        '新增 Linux 压缩包和 Arch Linux 安装包。',
      ],
      en: [
        'The updater now checks the public GitHub repository for stable releases and verifies each downloaded package with SHA-256.',
        'Gemini now uses the native Google API. Choose Gemini in Settings → Translation & Lookup → LLM API and enter a Google AI Studio key to select models, test the connection, translate and review readings. Saved keys and model selections are preserved.',
        'The PDF reader keeps the original page layout. Fixed sideways vertical Japanese text and misplaced furigana. Local OCR supports scanned pages and image-only EPUBs.',
        'Export mixed batches in their original file formats in one archive. Exported PDFs are regenerated and may differ in layout from the originals.',
        'Restored JSON library backup and import. Keep your original documents and images separately.',
        'Improved signed-out imports of public Pixiv novels and progress reporting for large imports and batch exports.',
        'Added Linux archives and Arch Linux packages.',
      ],
    },
  },
  {
    version: '1.9.0-rc.7',
    date: '2026-12-20',
    items: {
      'zh-CN': [
        '导入与批处理进度条修复：PDF、EPUB、图片导入及批处理导出改为全流程单调百分比（解析期上限 96%、写库落盘 97%–99%），修复插图提取误报 100% 的问题，ZIP 批处理保存完成后才显示 100%。',
        'OCR 子批次进度与可视化反馈：接入 NDLOCR 子批次与纯图 EPUB 单 spine 多图进度回调，工作台与全局 Toast 新增进度条，并将收尾阶段文案调整为「收尾整理」。',
        '原图嵌字与密排优化：收紧原印振假名归属边界避免相邻汉字漏标，优化密排避让、页边对齐与字号缩让以减少注音隐藏，并大幅降低遮挡字宽测量开销；无法无遮挡落位的词条仍支持点按直接查看读音。',
        '本地 OCR 识别与导入边界：为竖排短行补充漏标点复检与安全回退、消除扫描页重复识别并收紧混合 PDF 未覆盖大图阈值，限制纯图 EPUB 批量光栅化内存占用并保留部分成功页面结果，非 Web 端启用内置模型缓存标记。',
        '桌面端按需高精度字级定位（实验性）：支持离线下载/断点续传/移除 `findtextCenterNet` 定位模型，按页局部精修难点汉字框并在空闲时自动释放内存。',
      ],
      en: [
        'Monotonic import & batch progress: PDF, EPUB, image import, and batch export now track monotonic whole-import progress (capped at 96% while parsing and 97%–99% through commit), eliminating premature 100% stalls during image extraction and ZIP saving.',
        'Sub-batch OCR & visual progress feedback: added NDLOCR sub-batch and single-spine multi-image EPUB progress callbacks, progress bars in the Workbench banner and global toast, and renamed the finalizing stage label.',
        'Original-page furigana & dense typesetting: tightened printed-ruby boundaries so adjacent unannotated kanji keep their readings, refined staggering, edge alignment, and sizing to reduce hidden rubies, cut occlusion measurement overhead, and keep dense unplaced words tappable.',
        'Vertical OCR & bounded import batches: added vertical punctuation re-verification with safe fallback, removed duplicate scan OCR passes, tightened uncovered raster thresholds on hybrid PDFs, bounded image-EPUB batch rasterization memory while retaining partial page results, and enabled bundled model caching off-web.',
        'Desktop precision glyph alignment (experimental): optional on-demand findtextCenterNet model download/resume/removal refines skewed, dense, or ruby-heavy lines per active page and releases memory when idle.',
      ],
    },
  },
  {
    version: '1.8.8',
    date: '2026-11-27',
    items: {
      'zh-CN': [
        '双语逐句翻译导出：工作台与批处理导出面板新增「附带逐句翻译」开关，支持 TXT、SRT、Word (.docx)、EPUB 与 PDF（横排/竖排自动按需嵌入 Noto Sans SC 字体）全部格式。',
        '智能补翻与缓存共享：与阅读器共用本地译文缓存，默认自动补翻缺失句子并写回缓存（也可切换仅用已有译文），支持实时进度展示、随时取消导出与大批量调用确认。',
        '工作台细节修复：隐藏导入按钮左侧无状态时的空胶囊占位条。',
      ],
      en: [
        'Bilingual Line-by-Line Export: Added an optional "Include line-by-line translation" toggle in both Workbench and Batch export popovers across TXT, SRT, Word (.docx), EPUB, and horizontal/vertical PDF (with lazy Noto Sans SC subsetting).',
        'Cache Sharing & Auto-Fill: Reuses Reader translations from IndexedDB, auto-translates missing sentences with cached-only fallback, and adds live translation progress, cancellation, and large-LLM confirmation.',
        'Toolbar Polish: Hid the empty status capsule next to the editor Import button when idle.',
      ],
    },
  },
  {
    version: '1.8.7',
    date: '2026-11-27',
    items: {
      'zh-CN': [
        'PDF / EPUB 导入修复：按页面实际纵坐标排序插图并保留图文混排插图，过滤横排 PDF 小号原生注音，支持竖排 PDF 自动识别章节与 RTL 阅读方向。',
        '沉浸式阅读体验：新增目录/书签/全书搜索三标签面板、PDF 原书页码跳转、纸张/护眼/夜间主题、行距与栏宽预设、进度滑块、桌面快捷键以及阅读器内直接改读音，大书打开首章即刻响应。',
        '本地假名引擎：支持 々/〆/〇 叠字对齐与多解送假名评分，新增 15+ 语境消歧与全量助数词音变、生僻熟字训合并恢复，以及按首字前缀分桶加速人名匹配。',
        'AI 辅助校音：支持双模式消歧与生僻读音推理、严格假名/送假名校验、前后句上下文与专名术语表提示、IndexedDB 持久缓存及双路并发校对。',
      ],
      en: [
        'PDF & EPUB Import: Positioned extracted PDF images by true vertical page coordinates, kept illustrations on dense pages, filtered horizontal PDF small ruby text, added vertical PDF chapter detection, and preserved EPUB <hr>/compound <ruby>/RTL direction.',
        'Immersive Reader: Added TOC/Bookmarks/Search panel, PDF source-page jump, paper/sepia/night themes, line-height & column-width presets, HUD progress scrubber, keyboard shortcuts, in-reader ruby correction, and instant first-chapter rendering.',
        'Local Furigana Engine: Added 々/〆/〇 iteration handling, multi-solution okurigana scoring, 15+ context rules, extended counter & irregular jukujikun recovery, and prefix-bucketed name matching.',
        'AI Reading Review: Added dual choose/infer modes with strict kana validation, neighbor-sentence context & glossary hints, persistent IndexedDB caching, and 2-way concurrent batching.',
      ],
    },
  },
  {
    version: '1.8.6',
    date: '2026-11-26',
    items: {
      'zh-CN': [
        '假名标注：补全 ヶ月 系列量词并减少常见读音误报，修复 AI 读音复核对拆分送假名与多汉字词的处理，优化长文流式注音与批量取消。',
        '翻译对照：切换章节或横竖排后自动重新跟踪屏幕段落，新增超时重试与取消中止，并发显示快速草稿且不覆盖精译，提升大书缓存稳定性。',
        '导入导出：修复竖排 PDF 长假名重叠与特殊字符异常，完善 EPUB/DOCX 清理与保存命名过滤，加强 EPUB/PDF/SRT/Pixiv 解析与年龄限制提示。',
        '界面体验：查词浮层与菜单支持动态重定位和视口内滚动，优化中窄屏工具栏、键盘导航与阅读器边缘细节，并加固旧版 WebView 样式兼容。',
      ],
      en: [
        'Furigana: Added ヶ月 counter variants, reduced false review alerts, fixed AI reading review on split okurigana/multi-kanji words, and improved streaming and batch cancellation.',
        'Translation: Re-tracks visible lines across chapter/writing-mode switches, adds timeouts/retries/abort propagation, runs quick drafts concurrently without clobbering LLM output, and chunks large caches.',
        'Import & Export: Fixed vertical PDF long-ruby collisions, hardened EPUB/DOCX XML sanitization and save filename filtering, and improved EPUB/PDF/SRT/Pixiv parsing and age-restriction reporting.',
        'UI & Polish: Popovers dynamically reposition and scroll within the viewport, narrow toolbars adapt cleanly, reader HUD/edge interactions and keyboard navigation are refined, and Chrome 92+ compatibility is hardened.',
      ],
    },
  },
  {
    version: '1.8.5',
    date: '2026-11-14',
    items: {
      'zh-CN': [
        '点击侧边翻页改为默认关闭，需要在阅读设置中手动开启。',
        '开启后只在正文最外侧的窄边触发，不再占用文字区域；中间区域仍可正常点词查词。',
        '横排、竖排方向与音量键翻页行为保持不变，已保存的明确开关选择继续保留。',
      ],
      en: [
        'Side-tap page turning is now off by default and must be enabled in reader settings.',
        'When enabled, only a narrow strip at the outer edge of the text viewport turns pages, leaving the text area available for word lookup.',
        'Horizontal and vertical directions and volume-key paging remain unchanged; an explicitly saved preference is preserved.',
      ],
    },
  },
  {
    version: '1.8.4',
    date: '2026-11-14',
    items: {
      'zh-CN': [
        "修复工作台预览翻页后停留在页底的问题，跨页搜索仍准确定位。",
        "阅读器支持点击左右侧边翻一屏，横排和竖排自动对应阅读方向，并支持跨章节。",
        "新增连续滚动和定时翻页两种自动阅读模式，可调速度与间隔；手动操作暂停，后台停止。",
        "Android 可在阅读设置开启音量键翻页，默认关闭；阅读偏好在本机保存。",
        '新增 Pixiv 账号登录与退出，登录限制错误可直达设置；网页版可安装浏览器助手，使用本机登录态导入，Cookie 不经过服务器。',
        '读音工具可在本机导入 Yomitan 词典 ZIP，补全人名、专名和普通词读音；词典不上传、不随软件分发，歧义读音进入待复核。',
        '内置「峰岸美丘 → みねぎし　みおか」等姓名读音；名字或词条中含半角、全角、连续空格时，保留空格并分别标注各段读音。',
        '开关对照翻译与译文陆续出现时保持上方原文位置；滑动期间等停稳再显示新译文，减少阅读跳动。',
        '长按翻译按钮可拖出圆形悬浮开关，仅以图标明暗表示状态；自由放置并记住横竖屏位置，靠近工具栏原位置时随距离渐进让位，松手或通过排版设置可收回，无凹槽占位。',
        '限制移动端整页手势缩放，减少误触导致的界面放大；阅读字号仍可在阅读设置中调整。',
        '自定义大模型接口可留空 API Key，以便连接无需鉴权的本地或局域网模型服务。',
        '修复个别模型回显翻译提示并截断结果时，提示语被误当作译文显示和缓存。',
        '修复保存 Safari 生成的 EPUB 时无法直接写入目标文件，以及部分被拆分词条的读音恢复问题。',
      ],
      en: [
        "Workbench preview returns to the top after paging while cross-page search keeps its target visible.",
        "Tap the sides to move one screen in either writing direction, including chapter boundaries.",
        "Choose adjustable continuous scrolling or timed page turns; manual interaction pauses and backgrounding stops auto-reading.",
        "Android volume-key page turning is available in reader settings and off by default; reading preferences stay local.",
        'Sign in to Pixiv under Settings and recover from login-required imports. The web browser helper imports with your local session without sending cookies to a server.',
        'Reading Tools can import a Yomitan ZIP on this device to improve name, proper-noun and ordinary word readings. Dictionaries are never uploaded or redistributed, and ambiguous readings go to review.',
        'Built-in readings such as 峰岸美丘 → みねぎし　みおか are authoritative. Half-width, full-width or repeated spaces inside a name or term are preserved, with separate ruby for each visible part.',
        'Keep the visible source passage in place when toggling bilingual reading or receiving translations; new translations appear after scrolling settles.',
        'Hold and drag out a circular translation toggle with brightness-only state. Place it freely, remember separate portrait and landscape positions, and return it near its original toolbar position with distance-driven reflow and blending, or through typography settings.',
        'Limit whole-page gesture zoom on mobile to reduce accidental enlargement; reader text size remains adjustable in reading settings.',
        'Custom LLM endpoints can now leave the API key empty for local or LAN model servers that require no authentication.',
        'Stop showing or caching a model’s echoed translation prompt when its answer is truncated; recover or refetch affected cached rows.',
        'Save EPUBs generated in Safari directly to the chosen file and restore readings for words that the tokenizer split into several parts.',
      ],
    },
  },
  {
    version: '1.8.3',
    date: '2026-11-07',
    items: {
      'zh-CN': [
        '工作台新增整篇原文与读音查找：可逐处定位、跨分页导航，直接打开命中位置的注音编辑；查找只在本机进行，不上传正文或搜索词。',
        '「全文同词」改为「全文相同文字」并增加执行前确认：显示命中、将修改和跳过的人工注音数量；默认不覆盖已有人工修改。',
        '新增独立的注音「修改记录」，支持撤销/重做、跨重启保留，以及单处或按查找结果恢复自动注音；后来被改过的冲突项不会被静默覆盖。',
        '「仅此处」现在精确作用于当前行和字符范围；修改后保留当前位置，重新导入时保留人工校对并提供明确的恢复入口。',
        '兼容 Chrome 92 与部分 HarmonyOS 4 WebView：脚本和样式增加旧版回退，避免页面初始化失败以及弹层、导航栏和动画错位。',
      ],
      en: [
        'The workbench now searches the full source text or readings, navigates hits across pages, and opens the exact furigana occurrence for editing. Search stays on the device; text and queries are never uploaded.',
        '“Apply to all matching words” is now clearly labelled as matching identical literal text and asks for confirmation first, showing affected and skipped counts while preserving existing manual corrections by default.',
        'A dedicated furigana modification history adds undo/redo, persistence across restarts, and restoring automatic readings for one hit or a whole result set; later conflicting edits are listed rather than silently overwritten.',
        '“Only here” now targets the exact line and character range, keeps the current page, scroll position and search hit after an edit, and preserves manual corrections on re-import with an explicit restore option.',
        'Chrome 92 and some HarmonyOS 4 WebViews are supported with downgraded client JavaScript and CSS fallbacks, preventing hydration failures and misplaced panels, navigation and animations.',
      ],
    },
  },
  {
    version: '1.8.2',
    date: '2026-11-06',
    items: {
      'zh-CN': [
        '阅读器字号上限从 26 px 提升到 40 px，可在 14–40 px 之间调整；横排、竖排和双语对照都生效，调整时当前阅读行保持不动。工作台与导出仍保持 26 px 上限。',
        '网页版词典加载明显加快：注音词典改为 Brotli 压缩，点词词典的日中/日英分片并发下载；不支持 Brotli 的浏览器会自动回退到 gzip。',
        '注音词典会缓存在浏览器中，刷新或重新打开页面不再重复下载和解压那份约 100 MB 的数据。',
        '点词词典升级改为原子替换：下载或校验失败时旧词典仍可继续查询，不会留下半套词典；同时移除了会在慢网络下反复重启下载的 60 秒超时。',
      ],
      en: [
        'Reader type now goes up to 40 px (adjustable from 14–40 px) in horizontal, vertical and bilingual reading, and the current line stays in place while resizing. The editor and exports keep their 26 px limit.',
        'Web dictionary loading is much faster: the tokenizer dictionary is Brotli-compressed and the ja–zh/ja–en shards download concurrently, with an automatic gzip fallback for browsers without Brotli support.',
        'The tokenizer dictionary is cached in the browser, so a reload no longer downloads and unpacks the same ~100 MB again.',
        'Point-dictionary upgrades now install atomically: if a download or check fails, the previous dictionary stays usable instead of leaving half an install. The 60-second timeout that restarted slow downloads is gone.',
      ],
    },
  },
  {
    version: '1.8.1',
    date: '2026-11-02',
    items: {
      'zh-CN': [
        '菜单、右键菜单与设置面板的底色固定下来：压在深色书封上不再跟着背景一起变暗，文字始终看得清。',
        '手机端底部 Tab 栏与阅读器底部的进度条不再让书封和正文透上来；Tab 选中项在浅色底上改为灰色胶囊。',
        '面板内的次要说明文字加深到 WCAG AA 对比度（深色封面背景上 5:1 以上）。',
      ],
      en: [
        'Menu, context-menu and settings panels now keep a fixed fill, so they no longer darken along with a dark book cover and their labels stay readable.',
        'The phone tab bar and the reader\'s bottom progress bar no longer let covers or page text show through, and the selected tab uses a grey capsule on a light bar.',
        'Secondary text inside panels is darkened to WCAG AA contrast (5:1 and above over a dark cover).',
      ],
    },
  },
  {
    version: '1.8.0',
    date: '2026-11-01',
    items: {
      'zh-CN': [
        '导入单个 PDF 或 EPUB 时先预览：可以改书名、作者、分类、文件夹和出版信息，确认章节、字数与图片数量后再入库。',
        '批量导入多个文件：正常的文件自动处理，只有重复、扫描版、加密或解析失败时才停下来询问；解析可随时取消，加密 PDF 输错密码可以重试。',
        '重复的书可以选「合并导入」，更新内容的同时保留文件夹、分类和阅读进度；也可以保留两份。',
        'PDF 插图提取修复：测试的 366 页竖排小说里 23 张插图全部保留，包括没有文字层的纯图片页；导入时生成的封面会真正保存，不再退回默认封面。',
        'PDF 书签指向同一页时不再丢章节；横排书名页与竖排正文不再粘在一起；文件名里的下载站标签会从书名去掉。',
        '阅读器底部的「原书页码」现在包含纯图片页，跳章时立即更新；导入失败的提示也更具体（扫描版、DRM、损坏、密码、内存不足）。',
      ],
      en: [
        'Preview a PDF or EPUB before it enters the library: edit the title, author, category, folder and publication details, and check chapters, character count and images first.',
        'Import several files at once: normal files run automatically and the queue stops only for duplicates, scanned PDFs, encrypted files or parse failures. Parsing can be cancelled, and a wrong PDF password can be retried.',
        'Merge a duplicate import to refresh its content while keeping the folder, category and reading progress — or keep both copies.',
        'PDF illustrations are now extracted completely, including image-only pages with no text layer, and the cover generated during import is actually saved instead of falling back to the default cover.',
        'PDF bookmarks that point two chapters at the same page no longer drop one; a horizontal title page no longer glues its author line to vertical body text; download-site tags are stripped from file-name titles.',
        'The reader\'s source-page label now includes image-only pages and updates immediately when jumping chapters, and import failures explain scanned PDFs, DRM, corrupt files, wrong passwords and out-of-memory separately.',
      ],
    },
  },
  {
    version: '1.7.4',
    date: '2026-10-31',
    items: {
      'zh-CN': [
        '修复部分竖排轻小说与文库本 PDF 导入后假名、标点缺失或注音失败的问题：使用 Type3 字形与 /ActualText 标记的 PDF 现在能完整还原正文。',
        '修复竖排 PDF 中原书自带的小号注音混入正文汉字、旋转的省略号与破折号脱离所在竖列，以及行内数字被误删的问题。',
        '优化安卓无扩展名文件导入时的书名提取与特殊字符文本清理。',
      ],
      en: [
        'Fixed vertical light-novel and bunkobon PDFs losing kana and punctuation or failing annotation when text is stored in Type3 glyphs and /ActualText spans.',
        'Prevented small source ruby in vertical PDFs from merging into base kanji, kept rotated ellipses and dashes inside their columns, and preserved inline numbers.',
        'Cleaned up Android content:// placeholder titles and hardened control-character sanitization across importers.',
      ],
    },
  },
  {
    version: '1.7.3',
    date: '2026-10-30',
    items: {
      'zh-CN': [
        '修复部分横排 PDF 导入后一行一个字的问题：被拆成单个字符的文字会重新拼回整行，两端对齐的宽字距也不会再被拆开。',
        '行数较少的横排页面不再被误判成竖排、读起来顺序错乱。',
      ],
      en: [
        'Fixed some horizontal PDFs importing one character per line: runs split into single glyphs are rejoined, and the wide spacing of justified text no longer breaks a line apart.',
        'Short horizontal pages are no longer mistaken for vertical columns and read out of order.',
      ],
    },
  },
  {
    version: '1.7.2',
    date: '2026-10-30',
    items: {
      'zh-CN': [
        '修复导入竖排（縦書き）PDF 后正文变成一行一个字的问题：竖排文字现在会按从右到左的列重新拼成段落。',
        '竖排 PDF 里的空列和段首缩进现在也能正确分段。',
      ],
      en: [
        'Fixed vertical (tategaki) PDFs importing one character per line: the columns are now rebuilt and read right to left into paragraphs.',
        'Blank columns and indented first lines in a vertical PDF now start new paragraphs.',
      ],
    },
  },
  {
    version: '1.7.1',
    date: '2026-10-29',
    items: {
      'zh-CN': [
        '修复安卓上从文件管理器选择 PDF 后注音失败、阅读器空白的问题：没有扩展名的文件也能按内容识别为 PDF、EPUB 或 DOCX。',
        'PDF 文本层里的无效字符不再让整篇注音失败；连续的 emoji 或生僻字后面的文字不再丢失。',
        '注音没有完成时，阅读器显示原文并说明原因，不再是空白页。',
        '注音颜色更深、字号略大，手机上更容易看清。',
      ],
      en: [
        'Fixed PDFs picked from the Android file manager failing to annotate and leaving the reader blank: files without an extension are now recognised as PDF, EPUB or DOCX by their content.',
        'Invalid characters in a PDF text layer no longer make the whole annotation fail, and text after a run of emoji or rare kanji is no longer lost.',
        'When annotation does not finish, the reader shows the plain text and says why instead of a blank page.',
        'Furigana is darker and slightly larger, easier to read on a phone.',
      ],
    },
  },
  {
    version: '1.7.0',
    date: '2026-10-28',
    items: {
      'zh-CN': [
        '台本库新增文件夹：可以新建、重命名、删除，把书移进不同文件夹（比如严肃文学和轻小说）。',
        '在某个文件夹里导入文件、导入 Pixiv 或新建书，会直接放进当前文件夹；删除文件夹不会删书。',
        '备份导出和导入会带上文件夹和书的归属。',
        'EPUB 导入更干净：外字保留在句子里，着重点、页码标记和隐藏文字不再混入正文，目录页被跳过，脚注接在章节之后。',
        '目录之前的扉页等内容现在会单独成章，不再读不到。',
      ],
      en: [
        'The library now has folders: create, rename and delete them, and move books between them (for example literature and light novels).',
        'Importing a file, a Pixiv novel or a new book while a folder is open puts it straight into that folder; deleting a folder keeps its books.',
        'Library backups now include folders and which folder each book is in.',
        'Cleaner EPUB import: gaiji stay inside the sentence, emphasis dots, page markers and hidden text no longer leak into the text, contents pages are skipped, and footnotes follow their chapter.',
        'Front matter before the first table-of-contents entry now gets its own chapter instead of being unreachable.',
      ],
    },
  },
  {
    version: '1.6.0',
    date: '2026-10-26',
    items: {
      'zh-CN': [
        '批处理：可以从台本库多选书目，一次加入队列。',
        '批量导出新增 EPUB 和 PDF，导出的文件带注音。',
        '从 PDF 导入的书，导出时保持原 PDF 的纸张、横排竖排和字号。',
        '设置里新增「更新内容」，每个版本改了什么都能随时回看。',
      ],
      en: [
        'Batch: pick several books from the library and queue them in one go.',
        'Batch export now also writes EPUB and PDF, furigana included.',
        'Books imported from PDF keep the original paper size, writing direction and font size when exported.',
        'Settings now has release notes, so you can read back what changed in every version.',
      ],
    },
  },
  {
    version: '1.5.5',
    date: '2026-10-25',
    items: {
      'zh-CN': [
        '设备连不上 pixiv 时（例如未开代理），会自动通过中转服务器导入。',
        'pixiv 导入失败时显示具体原因，不再只说网络错误。',
      ],
      en: [
        'When pixiv cannot be reached directly (for example without a proxy), imports go through the relay server automatically.',
        'A failed pixiv import now shows the actual reason instead of a generic network error.',
      ],
    },
  },
  {
    version: '1.5.4',
    date: '2026-10-25',
    items: {
      'zh-CN': [
        '修复在鸿蒙 4 等旧版系统内核的 WebView 上，界面动画导致的崩溃。',
        '应用出错时显示自己的错误页，可以重新加载，也可以直接上传报错日志。',
        '对照翻译逐批显示：第一批更小、回来得快，屏幕上的句子优先翻译。',
      ],
      en: [
        'Fixed crashes caused by interface animations on older WebViews such as HarmonyOS 4.',
        'Errors now open the built-in error page, with a reload button and a one-tap log upload.',
        'Parallel translation now appears batch by batch, so the first lines show up much sooner.',
      ],
    },
  },
];
