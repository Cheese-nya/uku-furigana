# 🎏 浮く Uku Furigana V2.1.1 发布说明 (Release Notes)

## 更新内容

- PDF 默认整页显示，为上下工具栏留出空间。上下滑动翻页，点「适合宽度」可切换到连续阅读。
- 修复放大后无法查看页面左侧的问题。现在可以左右拖到页面两端，点「整页适应」即可回到当前页全貌。
- 修复小屏幕上假名消失和竖排假名错位的问题。假名随正文缩放，并按原文位置和列间距排列。
- 补充部分汉字和口语词形的读音。

## English

- PDFs now open one page at a time, with space for the toolbars. Swipe up or down to turn pages, or choose Fit width for continuous reading.
- Fixed an issue that made the left edge of a zoomed page unreachable. Pan to either edge or choose Fit page to see the entire current page again.
- Fixed missing furigana on small screens and misaligned readings in vertical text. Readings scale with the original text and fit between columns.
- Added readings for some kanji and colloquial forms.

---

# 🎏 浮く Uku Furigana V2.1.0 发布说明 (Release Notes)

## 更新内容

- 软件更新改从 GitHub 公开仓库获取最新正式版，下载后校验 SHA-256。
- Gemini 现支持 Google 原生 API。在「设置 → 翻译与查词 → 大模型 API」中选择 Gemini，粘贴 Google AI Studio 的 API Key，即可选择模型、测试连接、翻译和校对读音。已有的 Key 和模型设置会保留。
- PDF 阅读器固定使用原页版式，修复部分日文竖排文档侧转和振假名错位。扫描页和图片型 EPUB 支持本地 OCR。
- 「全部导出」新增「按原格式」，可一次打包导出多种文件。导出的 PDF 会重新生成，版式可能与原件不同。
- 台本库恢复 JSON 备份导入与导出。请另行保存原始文档和图片。
- 改进 Pixiv 公开小说的免登录导入，优化批处理和大文件导入进度显示。
- 新增 Linux 压缩包和 Arch Linux 安装包。

## English

- The updater now checks the public GitHub repository for stable releases and verifies each downloaded package with SHA-256.
- Gemini now uses the native Google API. Choose Gemini in Settings → Translation & Lookup → LLM API and enter a Google AI Studio key to select models, test the connection, translate and review readings. Saved keys and model selections are preserved.
- The PDF reader keeps the original page layout. Fixed sideways vertical Japanese text and misplaced furigana. Local OCR supports scanned pages and image-only EPUBs.
- Export mixed batches in their original file formats in one archive. Exported PDFs are regenerated and may differ in layout from the originals.
- Restored JSON library backup and import. Keep your original documents and images separately.
- Improved signed-out imports of public Pixiv novels and progress reporting for large imports and batch exports.
- Added Linux archives and Arch Linux packages.

---

# 🎏 浮く Uku Furigana V1.9.0-rc.7 发布说明 (Release Notes)

## 导入与批处理进度条修复
- **全流程单调进度（不再提前卡在 100%）**：PDF、EPUB、图片导入及批处理导出改为按整次导入阶段推进单调百分比（解析期上限 `96%`，写库落盘推进 `97% → 98% → 99%`），并修复 EPUB 插图提取与 PDF 候选插图提取误报 `N/N (100%)` 的问题；`done` 提示文案改为「收尾整理」。
- **OCR 子批次进度与界面反馈**：接入 NDLOCR 检测/识别子批次与纯图 EPUB 单 spine 多图进度回调，浏览器解析循环适时让出主线程渲染中间帧；工作台导入条与全局进度 Toast 新增可视化进度条，批处理 ZIP 任务在真正保存完成后才标记 `100%`。

## English
- **Monotonic Whole-Import Progress (No Premature 100%)**: Switched PDF, EPUB, image import, and batch export pipelines to monotonic whole-import percentages (capped at `96%` during parsing and advancing `97% → 98% → 99%` through library commit). Fixed misleading `N/N (100%)` totals during EPUB/PDF image extraction and renamed the parser `done` stage label to `Finalizing`.
- **Sub-Batch OCR Progress & UI Feedback**: Added NDLOCR detect/recognize sub-batch and single-spine multi-image EPUB fraction callbacks with browser paint yields; added visual progress bars to the Workbench import banner and global progress toast, and deferred ZIP batch items from showing `100%` until saving succeeds.

---

# 🎏 浮く Uku Furigana V1.9.0-rc.6 发布说明 (Release Notes)

## 原图嵌字与密排优化
- **原印振假名边界修正**：收紧原书已印振假名的归属判定边界，修复已有振假名误吞相邻未注音汉字的问题。
- **密集排版避让与性能**：优化多词避让、页边对齐与字号缩让策略，减少密排场景下不必要的注音隐藏，并大幅降低遮挡检测中的字宽重复测量开销。

## 本地 OCR 识别与导入批处理
- **竖排漏标点复核**：对竖排短行增加漏标点复检机制（复检失败自动回退首次结果），改善后续分词、读音判定与注音定位偏移。
- **导入去重与内存边界**：消除扫描页重复 OCR 识别并收紧混合 PDF 未覆盖大图触发阈值，限制纯图 EPUB 导入批量光栅化的峰值内存占用；部分页面识别失败时保留已成功页面结果，非 Web 端启用内置模型缓存标记。

## English
- **Original-Page Furigana & Dense Typesetting**: Tightened printed-ruby attribution boundaries so adjacent unannotated kanji are no longer suppressed; refined dense-layout staggering, edge alignment, and sizing to retain more visible furigana while cutting redundant occlusion glyph measurements.
- **Vertical OCR Punctuation & Bounded Import Batches**: Added optional vertical punctuation re-verification for short vertical lines (safely falling back to the primary reading on error) to improve tokenization and placement; eliminated duplicate scan OCR passes, tightened uncovered raster thresholds on hybrid PDFs, bounded batch rasterization memory for image EPUBs, preserved partial page results on per-page errors, and enabled bundled model caching off-web.

---

# 🎏 浮く Uku Furigana V1.9.0-rc.5 发布说明 (Release Notes)

## 原图振假名重排与去重
- **原书印刷振假名归属去重**：自动识别并关联原书已有印刷振假名（含 `block_rubi` 与几何小字）和傍点；已有注音的汉字不重复叠加假名，插图内框与傍点（`emphasis`）仅参与避障而不会误吞汉字注音。
- **段落注音回投与联合避让排版**：按段落语境标注后再映射回原文行框，支持单字注音 / 熟字训整词标注、跨行词条点击查词提示，以及基于油墨掩码、`0.5x` 基准字号与 PAV 保序算法的多词错位避让；密排实在无法无遮挡落位的词条会给出弱视觉指示并支持直接点击查看读音。

## 混合 PDF 与纯图 EPUB
- **混合扫描 PDF 与纯图 EPUB 预处理**：自动检测透明隐藏 OCR 文字层并改用本地 OCR 替换，保留混合页未被可选文字覆盖大图的 OCR 缓存；纯图 EPUB 支持导入期批量光栅化与 OCR 预热，同时完整兼容旧版 OCR 缓存。

## 桌面端按需高精度字级定位（实验性）
- **按需精修（`linux-x86_64` 已验证）**：桌面端可在「阅读工具 → 本地 OCR」按需下载 `findtextCenterNet`（约 234 MB，支持断点续传、SHA-256 校验、取消与一键移除），仅针对当前阅读页的斜行、密排或原印振假名密集区域在后台独立 Worker 精修字框，空闲 90 秒自动释放内存。

## English
- **Original-Page Furigana Deduplication & Joint Placement**: Attributes printed rubies (including `block_rubi` and thin geometric marks) to base kanji to suppress duplicate furigana while keeping emphasis dots (bouten) and illustrations as obstacle-only; projects paragraph-level readings back to line boxes with mono-ruby vs jukujikun grouping, cross-line lookup hints, W3C `0.5x` baseline sizing, PAV collision staggering, ink-mask collision checks, and tap-to-view indicators when ultra-dense spans cannot fit without overlap.
- **Hybrid PDFs & Image EPUBs**: Replaces invisible embedded OCR text layers with clean local OCR, caches hybrid OCR outside selectable text on uncovered large raster regions, pre-OCRs image EPUBs on import, and remains backwards-compatible with legacy OCR caches.
- **On-Demand Desktop Precision Glyph Alignment (Verified on `linux-x86_64`)**: Optional on-demand download (~234 MB `findtextCenterNet`, with `Range` resume, SHA-256 verification, cancel, and removal) refines skewed, packed, or ruby-heavy regions on the active page in an isolated WASM worker and auto-releases idle sessions after 90s.

---

# 🎏 浮く Uku Furigana V1.9.0-rc.4 发布说明 (Release Notes)

## 本地 OCR 加速
- **消除模型反复重载与扫描 PDF 双重解码**：扫描版 PDF 导入先进行轻量文本探测，跳过无效全页拆图；桌面端 4 模型会话常驻缓存，低内存/移动端改用分块分阶段批处理（`DEIM → PARSeq30 → 50 → 100`），大幅降低整本扫描书导入耗时与峰值内存。
- **全平台硬件与并行加速**：支持 WebGPU 优先推理（不兼容设备自动静默回退 WASM）、桌面端启用跨源隔离多线程 WASM SIMD（`COOP` / `COEP: credentialless`）、零拷贝图像传输与向量化预处理/稀疏 Softmax，macOS / iOS Apple Vision 开启 2 路受控并发，OCR 进度逐页平滑刷新。

## 识别准确度与排版重建
- **识别纠偏**：修复横排单字/短词方框被误旋 90° 的问题，补充行裁剪安全留白与超长竖排行上下切分，清理多余 CJK 空格并保守修复片假名竖排长音；macOS / iOS Apple Vision 识别语言收紧为 `ja-JP` / `en-US` 并启用 Revision 3，消除简体汉字误偏；双页跨页（見開き）自动提升渲染分辨率至 2200px。
- **排版与插图保留**：升级 `ocrLayout` 支持日语首行缩进（一字下げ）与行尾留白分段、同行/同栏碎片拼接、見開き双页与二段组阅读顺序、字符加权正文厚度与增强双层去振假名、竖排左右外边距柱/页码清理；扫描版 PDF 与多图导入自动保留彩页与正文插图，同时继续兼容原版视图字形对齐注音与缓存预填充。

## English
- **Faster Local Offline OCR**: Eliminated redundant Pass-1 image decoding on scanned PDFs, kept all 4 NDLOCR-Lite sessions resident on desktop, added chunked stage-batched inference (`DEIM → PARSeq30 → 50 → 100`) on low-memory devices, enabled lazy WebGPU acceleration with safe WASM fallback, enabled cross-origin isolated multi-threaded WASM SIMD on desktop, vectorized preprocessing/softmax, added 2-way Apple Vision concurrency, and smoothed per-page OCR progress reporting.
- **Improved Recognition & Layout Reconstruction**: Fixed horizontal square-box over-rotation, added safe line-crop padding and vertical long-line splitting, tightened Apple Vision languages to `ja-JP`/`en-US` with Revision 3, boosted spread render resolution to 2200px, added first-line indent and end-margin paragraph detection, collinear fragment merging, spread/two-tier (二段組) reading order, weighted-body dual ruby filtering, vertical outer-margin folio cleanup, and scan illustration preservation alongside original-view glyph-aligned furigana.

---

# 🎏 浮く Uku Furigana V1.9.0-rc.3 发布说明 (Release Notes)

## Linux

- 新增 Linux 桌面版，内置日语词典和本地 OCR 模型。Arch Linux、CachyOS 可下载 `uku-furigana-1.9.0rc3-1-any.pkg.tar.zst`，运行 `sudo pacman -U ./uku-furigana-1.9.0rc3-1-any.pkg.tar.zst` 后从应用菜单启动。
- 其他 Linux 发行版可使用 `Uku-Furigana-v1.9.0-rc.3-linux.tar.gz`。运行环境与启动方式见 [Linux 安装说明](https://github.com/Cheese-nya/uku-furigana/blob/v1.9.0-rc.3/docs/LINUX.md)。

## 阅读器

- PDF 原版视图按印刷字形对齐假名，修正 PDF 隐藏文字层多余空格造成的偏移和误读。
- 扫描页的假名使用透明底。横排显示在正文上方，竖排显示在正文右侧。混合 PDF 已有可选文字的区域只显示一层注音。
- 补齐 PDF 图像解码资源，改善 JBIG2 扫描书页的渲染。

## English

- Added a Linux desktop build, a native pacman package for Arch Linux and CachyOS, and a tarball for other distributions. The bundles include Japanese dictionaries and local OCR models.
- Aligned original-layout PDF furigana to printed glyphs and corrected readings affected by spaces in extracted text.
- Kept OCR furigana transparent and filtered duplicate readings where a mixed PDF has selectable text. Included the decoder assets needed for JBIG2 scanned pages.

---

# 🎏 浮く Uku Furigana V1.9.0-rc.2 发布说明 (Release Notes)

## 改进与修复

- PDF 和 EPUB 原版阅读保留页面图像和书籍排版，可切换到重排视图。
- 扫描页经过本地 OCR 后，假名以透明底叠加在原页上。横排读音在原字上方，竖排读音在原字右侧。
- 修复竖排 EPUB 注音造成的正文重叠，支持按 Escape 关闭查词浮层，并恢复 EPUB 内嵌样式表的多级引用。

## English

- The original PDF and EPUB reader preserves page images and book layout and offers a reflowed view.
- After local OCR, furigana appears on a transparent overlay above horizontal text and to the right of vertical text.
- Fixed overlapping base text under ruby in vertical EPUBs, enabled Escape to close word lookup, and restored nested EPUB stylesheet imports.

---

# 🎏 浮く Uku Furigana V1.9.0-rc.1 发布说明 (Release Notes)

> **版本标签 (Tag)**: `v1.9.0-rc.1`
> **发布标题 (Title)**: `浮く Uku Furigana V1.9.0-rc.1 — 本地离线日语 OCR 识别与导出封面保留（测试草稿）`
> **发布日期 (Date)**: 2026-11-28

## ✨ 改进与修复 (Improvements & Fixes)
- **完全离线日语本地 OCR**：内置完整 NDLOCR-Lite 四模型（`onnxruntime-web/wasm`），iOS / macOS 支持优先调用系统 Apple Vision 加速；Web 端首次识别自动下载并加密校验缓存在本机，桌面与移动端开箱离线可用。
- **竖排 / 横排识别与原文注音过滤**：支持竖排书页、横排图文混排、XY-Cut 栏序重建，以及语义与几何双层振假名过滤，导入后交由本应用统一精确标注读音。
- **图片、扫描版与混合版 PDF 导入**：工作台支持直接选图、粘贴截图或拖拽图片/多图导入（带实时进度与取消）；书库与批处理支持扫描版 PDF 全量 OCR、混合 PDF 稀疏页定向 OCR，以及多图按自然页码顺序合并成书并自动提取封面。
- **导出保留原书封面**：EPUB、PDF 与 Word (.docx) 在批处理及工作台导出时完整保留原书封面（含双语逐句翻译导出场景）。

## English
- **Fully Offline Local Japanese OCR**: Bundles the complete NDLOCR-Lite 4-model pipeline (`onnxruntime-web/wasm`), with native Apple Vision (`VNRecognizeTextRequest`) preference on iOS and macOS; web builds lazily cache and SHA-256 verify models in IndexedDB while desktop/mobile builds work 100% offline out of the box.
- **Tategaki/Horizontal Layout & Source Furigana Filtering**: Reconstructs vertical and horizontal reading order via XY-Cut and filters printed ruby annotations using semantic + geometric checks so Uku Furigana re-annotates cleanly.
- **Image, Scanned PDF & Hybrid PDF Import**: Supports picking, pasting screenshots, or dropping single/multiple images in Workbench with live progress & cancellation; imports scanned PDFs, OCRs sparse scanned pages in hybrid PDFs, and merges naturally ordered image sets into a single library book with a Page-1 cover.
- **Export Cover Preservation**: Preserves book covers across EPUB (`OEBPS/cover.xhtml` & `cover-image`), PDF (proportional cover page), and Word `.docx` exports, alongside `v1.8.8` bilingual line-by-line translation exports.

---

# 🎏 浮く Uku Furigana V1.8.8 发布说明 (Release Notes)

> **版本标签 (Tag)**: `v1.8.8`
> **发布标题 (Title)**: `浮く Uku Furigana V1.8.8 — 全部格式支持可选逐句翻译导出`
> **发布日期 (Date)**: 2026-11-27

## ✨ 改进与修复 (Improvements & Fixes)
- **双语逐句翻译导出（全格式）**：工作台单文件导出与批处理导出新增「附带逐句翻译」开关，全面支持 TXT、SRT、Word (.docx)、EPUB 与 PDF（横排紧随原句、竖排左侧辅助列，按需子集化嵌入 Noto Sans SC 中文字体）。
- **默认自动补翻与缓存共享**：导出直接复用阅读器已有句级译文缓存，默认自动调用当前翻译引擎补翻缺失句并写回缓存；支持切换「仅用已有译文」、实时进度与中断取消、以及大模型大量缺失句确认弹窗。
- **工作台细节修复**：修复导入按钮左侧在无状态时显示空胶囊条的问题。

## English
- **Bilingual Export Across All 5 Formats**: Added an "Include line-by-line translation" toggle to both Workbench and Batch export menus with full support for TXT, SRT, DOCX (`keepNext`), EPUB (`.bilingual`), and horizontal/vertical PDF (with lazy Noto Sans SC subsetting).
- **Auto-Translate Missing & Cache Sharing**: Shares sentence-level IndexedDB cache directly with the Reader, auto-translates uncached sentences by default (or uses cached-only mode), and provides live translation progress, cancellation, and large-LLM confirmation.
- **UI Polish**: Fixed the empty status capsule rendered beside the editor Import button when idle.

---

# 🎏 浮く Uku Furigana V1.8.7 发布说明 (Release Notes)

> **版本标签 (Tag)**: `v1.8.7`
> **发布标题 (Title)**: `浮く Uku Furigana V1.8.7 — PDF/EPUB 沉浸式阅读体验与假名/AI 标注引擎升级`
> **发布日期 (Date)**: 2026-11-27

## ✨ 改进与修复 (Improvements & Fixes)
- **PDF & EPUB 导入**：按 PDF 页面实际纵坐标排序插图并保留图文混排页插图，过滤横排小字号原生注音，支持竖排 PDF 自动分章；优化 EPUB 复合 `<ruby>`、`<hr>` 分隔符、目录回退与 RTL 排版识别。
- **沉浸式阅读体验**：升级三标签导航（目录 / 书签 / 全书搜索）与 PDF 页码跳转，新增纸张 / 护眼 / 夜间主题、行距与栏宽预设、书签切换、全书进度滑块、桌面端快捷键及阅读器内直接改读音，大书打开首章即可流式预览。
- **本地假名标注引擎**：支持 `々/〆/〇` 叠字分组与多解送假名对齐评分，扩展 15+ 语境规则与更多助数词音变，增强词典熟字训合并恢复，并通过前缀索引提升人名与大书优先分块注音速度。
- **AI 辅助读音校对**：新增消歧 + 读音推理双模式与严格假名校验，注入前后句上下文与术语表提示，新增 IndexedDB 持久缓存、2 路并发与独立的模型密钥配置支持。

## English
- **PDF & EPUB Import**: Ordered PDF illustrations by CTM page coordinates, preserved images on text-dense pages, filtered horizontal PDF ruby lines, added vertical PDF chapter detection, and improved EPUB compound `<ruby>`, `<hr>`, TOC fallback, and RTL detection.
- **Immersive Reader**: Added 3-tab navigation (TOC / Bookmarks / Full-book Search), PDF source-page jump, paper/sepia/night themes, line-height & column-width presets, HUD progress scrubber, keyboard shortcuts, in-reader ruby correction, and instant active-chapter rendering.
- **Local Furigana Engine**: Added `々/〆/〇` iteration grouping, multi-solution okurigana alignment scoring, 15+ contextual rules, expanded euphonic counters, compound jukujikun recovery, and prefix-bucketed name matching.
- **AI Reading Review**: Added dual choose/infer modes with strict kana/okurigana validation, neighbor context & glossary hints, persistent IndexedDB caching, and 2-way batch concurrency.

---

# 🎏 浮く Uku Furigana V1.8.6 发布说明 (Release Notes)

> **版本标签 (Tag)**: `v1.8.6`
> **发布标题 (Title)**: `浮く Uku Furigana V1.8.6 — 假名标注、翻译、导入导出与界面体验优化`
> **发布日期 (Date)**: 2026-11-26

## ✨ 改进与修复 (Improvements & Fixes)
- **假名标注**：优化 `ヶ月` 系列量词与「数字＋人」等读音规则，减少无关待复核提示；修复 AI 读音复核在拆分送假名与多汉字词上的跳过或不同步问题，并优化长文流式注音与批量取消处理。
- **翻译与双语对照**：支持章节切换和写法切换时自动重新跟踪可视行，新增请求/流式超时自动重试与切换中止控制；修复微软快速草稿并发与覆盖问题，并增强 IndexedDB 大书缓存分批读取与降级恢复。
- **导入与导出**：修复竖排 PDF 长假名碰撞与控制字符导致的导出异常，完善 EPUB/DOCX 特殊字符清理与空行保留，补全文件保存格式筛选与非法文件名过滤；加固 EPUB/PDF/SRT/Pixiv 解析、超时与队列取消（并包含匿名导入时对 Pixiv 年龄限制的明确提示）。
- **界面与兼容**：浮层卡片随内容动态重定位并限制高度可滚动，修复词典复制状态残留、反馈弹窗嵌套玻璃与阅读器目录/竖排边缘细节；优化窄屏工具栏适配、键盘焦点导航及 Chrome 92 WebView 样式兼容。

## English
- **Furigana**: Added `ヶ月` duration counter variants and reduced false-positive reviews on `数+人` and unambiguous usages; fixed AI reading review for split okurigana words and multi-kanji spans, and improved streaming annotation and batch cancellation.
- **Translation & Bilingual**: Re-observes reader lines dynamically across chapter/writing-mode changes, adds request/SSE stall timeouts, retries and abort propagation, runs Microsoft quick drafts concurrently without overwriting LLM results, and chunks/hardens IndexedDB caching.
- **Import & Export**: Fixed vertical PDF long-ruby collisions and HarfBuzz WASM cleanup, hardened EPUB/DOCX XML sanitization, save-picker filters and filename sanitization, and improved EPUB/PDF/SRT/Pixiv parsing, timeouts, queue cancellation, and Pixiv age-restriction reporting.
- **UI & Compatibility**: Popovers dynamically reposition and scroll within short viewports, toolbars adapt cleanly on narrow screens, reader edge blur/progress-line/HUD interactions and keyboard accessibility are refined, and Chrome >= 92 WebView compatibility is hardened.

---

# 🎏 浮く Uku Furigana V1.8.5 发布说明 (Release Notes)

> **版本标签 (Tag)**: `v1.8.5`
> **发布标题 (Title)**: `浮く Uku Furigana V1.8.5 — 侧边翻页更稳妥`
> **发布日期 (Date)**: 2026-11-14

## 🐛 修复 (Fixes)
- 点击侧边翻页改为默认关闭，需要在阅读设置中手动开启。
- 开启后只在正文最外侧的窄边触发，不再占用文字区域；中间区域仍可正常点词查词。
- 横排、竖排方向与声音键翻页行为保持不变，已保存的明确开关选择继续保留。

## English
- Side-tap page turning is now off by default and must be enabled in reader settings.
- When enabled, only a narrow strip at the outer edge of the text viewport turns pages, leaving the text area available for word lookup.
- Horizontal and vertical directions and volume-key paging remain unchanged; an explicitly saved preference is preserved.

---

# 🎏 浮く Uku Furigana V1.8.4 发布说明 (Release Notes)

> **版本标签 (Tag)**: `v1.8.4`
> **发布标题 (Title)**: `浮く Uku Furigana V1.8.4 — Pixiv 登录、姓名读音与阅读体验改进`
> **发布日期 (Date)**: 2026-11-14

## 本次阅读与工作台更新

- 修复工作台预览翻页后停留在页底的问题，跨页搜索仍准确定位。
- 阅读器支持点击左右侧边翻一屏，横排和竖排自动对应阅读方向，并支持跨章节。
- 新增连续滚动和定时翻页两种自动阅读模式，可调速度与间隔；手动操作暂停，后台停止。
- Android 可在阅读设置开启音量键翻页，默认关闭；阅读偏好在本机保存。

## Reader and workbench updates

- Workbench preview returns to the top after paging while cross-page search keeps its target visible.
- Tap the sides to move one screen in either writing direction, including chapter boundaries.
- Choose adjustable continuous scrolling or timed page turns; manual interaction pauses and backgrounding stops auto-reading.
- Android volume-key page turning is available in reader settings and off by default; reading preferences stay local.

## ✨ 新功能 (Features)
- 新增 Pixiv 本机账号登录、退出与登录限制引导，修复空正文误入库及导入等待；网页版提供 Chrome / Edge 浏览器助手，登录态不上传服务器。
- 长按阅读器翻译按钮可拖出圆形悬浮开关：无状态文字，仅以图标明暗表示开关；自由停放，本设备记住位置，横竖屏分别保存；拖近工具栏原位置时随距离逐渐让位与融入，松手或通过排版设置可收回，无凹槽占位。
- 读音工具支持在本机导入 Yomitan 词典 ZIP（如 JMnedict、Pixiv、明镜），补全人名、专名和普通词读音；词典不上传、不随软件分发，歧义读音进入待复核，人工校对与原文注音始终优先。
- 内置「峰岸美丘 → みねぎし　みおか」等姓名读音；名字或词条中间出现半角、全角、连续空格时，保留原空格并为各文字段分别标注读音。

## 🐛 修复 (Fixes)
- 开关对照翻译、异步译文返回时保持上方可见原文位置；滑动期间暂缓显示新译文，停稳后合并更新，减少阅读跳动。
- 限制移动端整页手势缩放，减少误触导致的界面放大；Android 原生 WebView 同时关闭缩放支持。
- 阅读字号仍可在阅读设置中调整。部分浏览器可能按无障碍设置保留页面缩放能力。
- 自定义大模型接口可留空 API Key，以便连接无需鉴权的本地或局域网模型服务；请求不会发送空的鉴权头。
- 修复个别模型回显翻译提示并截断结果时，提示语被误当作译文显示和缓存；已存的坏译文会在读取时修复或重新请求。
- 修复保存 Safari 生成的 EPUB 时无法直接写入目标文件，以及部分被拆分词条的读音恢复问题。

---

# 🎏 浮く Uku Furigana V1.8.3 发布说明 (Release Notes)

> **版本标签 (Tag)**: `v1.8.3`
> **发布标题 (Title)**: `浮く Uku Furigana V1.8.3 — 精确查找、可靠修订与旧版 WebView 兼容`
> **发布日期 (Date)**: 2026-11-07

---

## ✨ 新功能 (Features)
- 工作台新增整篇原文与读音查找：可逐处定位、跨分页导航，直接打开命中位置的注音编辑；查找只在本机进行，不上传正文或搜索词。
- 「全文同词」改为「全文相同文字」并增加执行前确认：显示命中、将修改和跳过的人工注音数量；默认不覆盖已有人工修改，批量修改先确认再原子写入。
- 新增独立的注音「修改记录」：支持操作级撤销/重做、跨重启保留，以及单处或按查找结果恢复自动注音；后来被改过的冲突项会明确列出，不会被静默覆盖。
- 「仅此处」现在按当前文档、当前行和字符范围精确生效；相同原文的其他行不再被联动修改。重新导入时保留人工校对，并提供明确的恢复入口。

## 🐛 修复 (Fixes)
- 修改读音或执行批量操作后，工作台会保留当前行、分页、滚动位置和查找命中；注音重新计算时不再清空预览并跳回文章开头。
- 兼容 Chrome 92 / 部分 HarmonyOS 4 WebView：客户端脚本降级到可用语法，样式增加 `dvh`、独立 transform、`linear()` 缓动和 `color-mix()` 回退，避免旧版 WebView 无法完成页面初始化或面板错位。
- 修正旧版数据标识和搜索/撤销边界条件，减少重复行、历史冲突和旧标识符造成的误修改。

---

# 🎏 浮く Uku Furigana V1.8.2 发布说明 (Release Notes)

> **版本标签 (Tag)**: `v1.8.2`  
> **发布标题 (Title)**: `浮く Uku Furigana V1.8.2 — 更大的阅读字号，更快的网页词典`  
> **发布日期 (Date)**: 2026-11-06  

---

## ✨ 新功能 (Features)
- 阅读器字号上限从 26 px 提升到 40 px，可在 14–40 px 之间调整；横排、竖排和双语对照都生效，调整时当前阅读行保持不动。工作台与导出仍保持 26 px 上限。
- 网页版词典加载明显加快：注音词典改为 Brotli 压缩，点词词典的日中/日英分片并发下载；不支持 Brotli 的浏览器会自动回退到 gzip。

## ⚡ 改进 (Improvements)
- 注音词典会缓存在浏览器中，刷新或重新打开页面不再重复下载和解压那份约 100 MB 的数据。
- 点词词典升级改为原子替换：下载或校验失败时旧词典仍可继续查询，不会留下半套词典；同时移除了会在慢网络下反复重启下载的 60 秒超时。

---

# 🎏 浮く Uku Furigana V1.8.1 发布说明 (Release Notes)

> **版本标签 (Tag)**: `v1.8.1`  
> **发布标题 (Title)**: `浮く Uku Furigana V1.8.1 — 菜单与浮动面板不再透明到看不清`  
> **发布日期 (Date)**: 2026-11-02  

---

## 🐛 修复 (Fixes)
- 菜单、右键菜单与设置面板的底色固定下来：压在深色书封上时不再跟着背景一起变暗，文字始终看得清。
- 手机端底部 Tab 栏与阅读器底部的进度条不再让书封和正文透上来；Tab 选中项在浅色底上改为灰色胶囊，不再是一块看不见的白。
- 面板里的次要说明文字加深到 WCAG AA 对比度（深色封面背景上 5:1 以上）。

## ⚡ 改进 (Improvements)
- 材质分层规范化：只浮在空白画布上的导航栏仍保留透视玻璃，需要承载文字的界面统一使用可读材质层，不再出现「同一块面板浅色正常、深色灾难」的情况。

---

# 🎏 浮く Uku Furigana V1.8.0 发布说明 (Release Notes)

> **版本标签 (Tag)**: `v1.8.0`  
> **发布标题 (Title)**: `浮く Uku Furigana V1.8.0 — 完整的 PDF/EPUB 导入：先预览，再入库`  
> **发布日期 (Date)**: 2026-11-01  

---

## ✨ 新功能 (Features)
- 导入单个 PDF 或 EPUB 时先预览：可以修改书名、作者、分类、文件夹和出版信息，确认章节、字数与图片数量后再入库。
- 批量导入多个文件：正常的文件自动处理，只有遇到重复、扫描版、加密或解析失败时才停下来询问。
- 重复的书可以选「合并导入」，更新内容的同时保留原来的文件夹、分类和阅读进度；也可以保留两份。
- 解析过程显示进度并可随时取消；加密 PDF 会提示输入密码，输错可以重试。

## 🐛 修复 (Fixes)
- PDF 插图完整提取：测试的 366 页竖排小说中 23 张插图全部保留，包括没有文字层的纯图片页。
- 导入时生成的封面现在会真正保存到台本库，不再退回默认封面。
- PDF 书签指向同一页时不再丢章节，这本小说从 9 章恢复为 10 章。
- 横排书名页与竖排正文不再粘成一段，作者名单独成行；文件名里的下载站标签会从书名中去掉。
- 阅读器底部的「原书页码」现在也包含纯图片页，跳章时会立即更新。

## ⚡ 改进 (Improvements)
- 导入失败的提示更具体：扫描版 PDF、DRM 保护、文件损坏、密码错误、内存不足等都有单独说明，能重试的直接提供重试。
- EPUB 与 PDF 使用同一套预览、重复检测和错误提示流程。

---

# 🎏 浮く Uku Furigana V1.7.4 发布说明 (Release Notes)

> **版本标签 (Tag)**: `v1.7.4`  
> **发布标题 (Title)**: `浮く Uku Furigana V1.7.4 — 修复竖排文库本 PDF 假名缺失与原书注音混入`  
> **发布日期 (Date)**: 2026-10-31  

---

## 🐛 修复 (Fixes)
- 修复部分竖排（縦書き）轻小说与文库本 PDF 导入后假名、标点缺失或注音失败的问题：使用 Type3 字形与 `/ActualText` 标记保存文字的 PDF 现在能完整还原正文。
- 修复竖排 PDF 中原书自带的小号注音（ルビ）混入正文汉字、90° 旋转的省略号与破折号脱离所在竖列，以及行内数字被当作页码误删的问题。
- 修复安卓无扩展名文件导入时的标题占位符清理，以及特殊字符文本层下自定义读音与原书注音的匹配问题。

---

# 🎏 浮く Uku Furigana V1.7.3 发布说明 (Release Notes)

> **版本标签 (Tag)**: `v1.7.3`  
> **发布标题 (Title)**: `浮く Uku Furigana V1.7.3 — 横排 PDF 也不再一字一行`  
> **发布日期 (Date)**: 2026-10-30  

---

## 🐛 修复 (Fixes)
- 修复部分横排 PDF 导入后整页变成一行一个字的问题：被拆成单个字符的文字现在会重新拼回整行，两端对齐的宽字距也不会再被拆开。
- 修复行数较少的横排页面被误判成竖排、读起来顺序错乱的问题。

---

# 🎏 浮く Uku Furigana V1.7.2 发布说明 (Release Notes)

> **版本标签 (Tag)**: `v1.7.2`  
> **发布标题 (Title)**: `浮く Uku Furigana V1.7.2 — 竖排 PDF 导入不再一字一行`  
> **发布日期 (Date)**: 2026-10-30  

---

## 🐛 修复 (Fixes)
- 修复导入竖排（縦書き）PDF 后正文变成一行一个字的问题：竖排文字现在会按从右到左的列重新拼成段落，阅读器里和横排书一样正常排版。
- 竖排 PDF 里的空列和段首缩进现在也能正确分段。

---

# 🎏 浮く Uku Furigana V1.7.1 发布说明 (Release Notes)

> **版本标签 (Tag)**: `v1.7.1`  
> **发布标题 (Title)**: `浮く Uku Furigana V1.7.1 — 修复安卓导入 PDF 后注音失败`  
> **发布日期 (Date)**: 2026-10-29  

---

## 🐛 修复 (Fixes)
- 修复安卓上从文件管理器选择 PDF 后注音失败、阅读器空白的问题：没有扩展名的文件也能按内容识别为 PDF、EPUB 或 DOCX。
- PDF 文本层里的无效字符不再让整篇注音失败；连续的 emoji 或生僻字后面的文字不再丢失。
- 注音没有完成时，阅读器显示原文并说明原因，不再是空白页；编辑器不再把它误报成「词典没有加载成功」。

## ⚡ 改进 (Improvements)
- 注音颜色更深、字号略大，手机上更容易看清。

---

# 🎏 浮く Uku Furigana V1.7.0 发布说明 (Release Notes)

> **版本标签 (Tag)**: `v1.7.0`  
> **发布标题 (Title)**: `浮く Uku Furigana V1.7.0 — 台本库文件夹，EPUB 导入更干净`  
> **发布日期 (Date)**: 2026-10-28  

---

## ✨ 新功能 (Features)
- 台本库新增文件夹：可以新建、重命名、删除，把书移进不同文件夹（比如严肃文学和轻小说）。
- 在某个文件夹里导入文件、导入 Pixiv 或新建书，会直接放进当前文件夹；删除文件夹不会删书。
- 备份导出和导入会带上文件夹和书的归属。

## ⚡ 改进 (Improvements)
- EPUB 导入更干净：外字保留在句子里，着重点、页码标记和隐藏文字不再混入正文，目录页被跳过，脚注接在章节之后；只有字体混淆的 EPUB 也能导入。
- 目录之前的扉页等内容现在会单独成章，不再读不到。

---

# 🎏 浮く Uku Furigana V1.6.0 发布说明 (Release Notes)

> **版本标签 (Tag)**: `v1.6.0`  
> **发布标题 (Title)**: `浮く Uku Furigana V1.6.0 — 台本库批量导出 EPUB/PDF，注音更准，翻译更快`  
> **发布日期 (Date)**: 2026-10-26  

---

## ✨ 新功能 (Features)
- 批处理可以从台本库多选书目加入队列，处理后不会改动库里的原书。
- 批量导出新增 EPUB 和 PDF，都带注音；从 PDF 导入的书，导出时保持原 PDF 的纸张大小、横排/竖排和字号。
- 设置里新增「更新内容」，可以随时查看每个版本改了什么。
- 「AI 判读多音词」（默认关闭）：注音后把拿不准的读音交给你配置的模型判断。

## ⚡ 改进 (Improvements)
- 注音更准：用内置的 Jitendex 词典核对自动读音，词典里没有的读音会标为待复核并给出候选；今日、明日、人気、市場、何で、何時等二十多个多音词按上下文判断。
- 模型翻译边生成边显示，并为支持的模型关闭「思考」；等待模型时先用微软翻译显示草稿，模型译完再替换（可在设置里关闭）。
- 硅基流动默认改用 Xing4.0-29B，比 Hunyuan-MT 快约 5 倍。

---

# 🎏 浮く Uku Furigana V1.5.5 发布说明 (Release Notes)

> **版本标签 (Tag)**: `v1.5.5`  
> **发布标题 (Title)**: `浮く Uku Furigana V1.5.5 — 对照翻译更快，Pixiv 在国内也能导入`  
> **发布日期 (Date)**: 2026-10-25  

---

## ⚡ 改进 (Improvements)
- 对照翻译更快：每批译文回来就立即显示，屏幕上的句子优先翻译，第一批更小、更快出现；各翻译平台按各自的额度同时发出多个请求。
- 修复对照翻译的预读一直没有生效的问题：现在会提前翻译下方的内容，往下滚动时基本不用再等。

## 🐞 修复 (Fixes)
- 安卓和 Windows 版在本机连不上 Pixiv 时（例如中国大陆未开代理），会自动通过 uku.saiaino.xyz 服务器中转导入。
- Pixiv 导入失败时显示能看懂的原因，不再只显示「Failed to fetch」；失败情况会写进「上传报错日志」。

---

# 🎏 浮く Uku Furigana V1.5.4 发布说明 (Release Notes)

> **版本标签 (Tag)**: `v1.5.4`  
> **发布标题 (Title)**: `浮く Uku Furigana V1.5.4 — 修复鸿蒙等旧系统内核上打不开的问题`  
> **发布日期 (Date)**: 2026-10-25  

---

## 🐞 修复 (Fixes)
- 修复在鸿蒙 4.x 等系统内核较旧的安卓设备上，切换底部标签或选项时整个软件变成「This page couldn't load」的问题。
- 软件万一出错，会显示自己的出错页面：可以重新加载，也可以直接「上传报错日志」，错误信息会记进日志，方便我们定位。

---

# 🎏 浮く Uku Furigana V1.5.3 发布说明 (Release Notes)

> **版本标签 (Tag)**: `v1.5.3`  
> **发布标题 (Title)**: `浮く Uku Furigana V1.5.3 — 大模型翻译更稳定，模型检测显示真实原因`  
> **发布日期 (Date)**: 2026-10-25  

---

## 🐞 修复 (Fixes)
- 大模型翻译不再因为「模型返回的 JSON 无法解析」而失败：能处理推理模型的思考过程、译文里的引号等各种格式；仍读不出来时自动拆成更小的批次，最后逐句翻译。
- 模型检测里，平台返回 402 时改标「账户受限」（例如未实名认证、没有余额，免费模型也会这样），不再误写「需付费」；每个失败的模型下面会显示平台给出的原因。
- 遇到限流时按平台要求的时间等待后再重试。
- 硅基流动：免费标记改为按官方价格页（目前只有翻译专用的 Hunyuan-MT-7B 和 Xing4.0-29B），`Pro/` 和 `LoRA/` 版本标为付费；默认模型改为 Hunyuan-MT-7B；过滤掉 OCR、语音识别、视频等非对话模型；平台以 402「余额不足」拒绝整个账号时（欠费、未实名或 Key 不属于该账号，免费模型也会这样），会直接提示去控制台检查这几项。
- 翻译专用模型（如 Hunyuan-MT-7B）的特殊回复格式现在可以一次读出；免费模型较慢时，模型检测最多等 90 秒，并显示大约每句几秒。
- Groq：修正模型的免费标记（全部为免费额度），过滤掉语音类模型；默认模型改为 `openai/gpt-oss-20b`。已下架的模型会自动换成第一个可用的模型；只回日文、并没有翻译的模型会标「翻译不了」。
- 模型偶尔返回空白译文时，会单独重新翻译这一句。
- 「上传报错日志」现在包含翻译、模型检测、查词和导入的失败记录（只记录平台、模型和错误码，不含 Key 和正文）。

---

# 🎏 浮く Uku Furigana V1.5.2 发布说明 (Release Notes)

> **版本标签 (Tag)**: `v1.5.2`  
> **发布标题 (Title)**: `浮く Uku Furigana V1.5.2 — 切换翻译模型后直接重新翻译`  
> **发布日期 (Date)**: 2026-10-25  

---

## 🐞 修复 (Fixes)
- 切换翻译引擎或模型（例如从微软翻译换成 AI 模型）后，已翻译过的句子会用新的引擎/模型重新翻译，不再继续显示旧的译文。
- 切回之前用过的引擎或模型时，原来的译文仍然保留，无需重新请求。

---

# 🎏 浮く Uku Furigana V1.5.1 发布说明 (Release Notes)

> **版本标签 (Tag)**: `v1.5.1`  
> **发布标题 (Title)**: `浮く Uku Furigana V1.5.1 — 自动检测可用模型，标记免费模型`  
> **发布日期 (Date)**: 2026-10-25  

---

## 🌟 核心更新亮点 (Highlights)

### 🤖 自动检测可用模型
- 「设置 → 翻译与查词 → 大模型 API」：填好 Key 后会自动读取平台的模型列表，只保留能用于翻译的文本模型。
- 每个模型标注 **免费 / 免费额度 / 付费**。
- 免费模型会自动各发一句测试，标出 **✓ 可用** 或失败原因（Key 无效、限流、不存在、需付费、超时）；付费模型不会自动测试，不会产生费用。
- OpenRouter 默认改用 `openrouter/free`，自动挑选当前可用的免费模型。

---

# 🎏 浮く Uku Furigana V1.5.0 发布说明 (Release Notes)

> **版本标签 (Tag)**: `v1.5.0`  
> **发布标题 (Title)**: `浮く Uku Furigana V1.5.0 — 接入免费 AI 翻译平台，移动网络下可手动下载更新`  
> **发布日期 (Date)**: 2026-10-25  

---

## 🌟 核心更新亮点 (Highlights)

### 1. 🤖 免费 AI 翻译平台
- 「设置 → 翻译与查词 → 大模型 API」新增平台预设：**硅基流动、通义、OpenRouter、Gemini、Groq、DeepSeek**，也可以自定义。
- 每个平台都标注了能否国内直连、免费情况，并有「获取 Key」链接；选好平台后只需粘贴 Key。
- 模型可以从平台的模型列表里直接选，免费模型排在前面。
- 「测试连接」会实际翻译一句，马上知道能不能用。
- **OpenRouter 可用账号一键登录**（网页版和电脑版），Key 自动保存。
- 每个平台的 Key 和模型分别保存，切换平台不会丢失。

### 2. 🐞 修复
- 安卓：在移动网络下点击「下载」更新时会直接失败，现在可以正常下载（自动下载仍然只在 Wi-Fi 下进行）。(#28)

---

# 🎏 浮く Uku Furigana V1.4.0 发布说明 (Release Notes)

> **版本标签 (Tag)**: `v1.4.0`  
> **发布标题 (Title)**: `浮く Uku Furigana V1.4.0 — PDF/EPUB 导入、点词查词、逐句对照翻译、按章节阅读与流畅度大幅提升`  
> **发布日期 (Date)**: 2026-10-25  

---

## 🌟 核心更新亮点 (Highlights)

### 1. 📚 PDF / EPUB 导入
- 台本库、工作台、批处理都可以导入 `.epub` 和 `.pdf`。
- **EPUB**：保留书名、作者、封面、目录、插图（在阅读器原位显示）和书中自带的注音（ルビ）。
- **PDF**：自动把折行拼回段落，按 PDF 目录分章；扫描版（没有文字层）会直接提示无法导入。

### 2. 🔍 点词查词
- 在阅读器里点一下词语：电脑上在词旁弹出卡片，手机从底部弹出（可上拉展开）。
- 自动还原活用形，例如「死にます → 死ぬ · ます形」。
- 内置**日中词典**（维基词典）和**日英词典 Jitendex**，日中查不到时由日英补充。
- 「设置 → 翻译与查词」可以导入任意 Yomitan 格式的词典（.zip）；导入日中词典后会排在第一位并替代内置日中词典。

### 3. 🌐 逐句对照翻译
- 阅读器底部胶囊新增「译」按钮：每一句原文下面紧跟它的译文，竖排时译文在该句左侧。
- 默认使用微软翻译（免费、无需注册），也可以填写 OpenAI 兼容的大模型 API（DeepSeek 等）；译文可选简中、繁中或英文。
- 「Aa」面板里可以**整本翻译**（可暂停 / 继续），译文缓存在本机，之后离线也能看对照。

### 4. 📖 按章节阅读
- 有目录的小说一次只显示当前这一章；点胶囊里的「☰」或书名打开目录，可直接跳到任意一章。
- 每章末尾有「上一章 / 下一章」；重新打开会回到上次读到的那一章那一行。

### 5. ⚡ 流畅度
- 长篇小说滚动明显更顺：开启对照翻译后不再卡顿（测试中从约 17 fps 提升到 60 fps）。
- 玻璃效果在滚动和动画进行时自动换成模糊玻璃，静止后恢复，切换页面和弹出菜单更流畅。

---

## 📝 说明
- 内置词典数据：维基词典（CC BY-SA 4.0）、Jitendex（CC BY-SA 4.0，基于 JMdict 与 Tatoeba），署名见 `THIRD_PARTY_NOTICES.md`。
- 首次查词需要把词典装进本机：日中词典约十几秒即可使用，日英词典在后台继续安装。

---

# 🎏 浮く Uku Furigana V1.3.0 发布说明 (Release Notes)

> **版本标签 (Tag)**: `v1.3.0`  
> **发布标题 (Title)**: `浮く Uku Furigana V1.3.0 — Bug 反馈与在线更新，记住阅读位置，手机返回键与面板手势`  
> **发布日期 (Date)**: 2026-10-24  

---

## 🌟 核心更新亮点 (Highlights)

### 1. 🐞 Bug 反馈（无需登录 GitHub）
- 左上角 ⋮ 菜单（桌面端在侧边栏「设置」）新增「反馈与更新」：**上传报错日志**、**提交问题**、**加入 QQ 群 1040467160**。
- 反馈会自动提交为本仓库的 issue，用户不需要登录 GitHub。
- 日志只含版本、设备与错误信息，**不含台本文字**；发送前可预览，且必须勾选同意（内容会公开发布到 GitHub issue）。
- Android 会额外记录渲染进程被杀、以及系统记录的进程退出原因（如因内存不足被杀），方便定位崩溃。

### 2. ⬆️ 在线更新（Android / Windows）
- 启动后自动检查 GitHub Releases，有新版本时在 ⋮ 按钮右上角（桌面端为「设置」旁）出现**小黄点**；菜单里的「检查更新」可手动检查。
- 优先直连 GitHub，不通时自动改走镜像；下载后会校验 SHA-256。
- **Android**：仅在 Wi-Fi 下后台下载；点击后由系统安装器确认安装，首次需要允许「安装未知应用」。
- **Windows**：后台下载，点击后退出、替换并自动重启。
- iOS 与网页版只提示有新版本并跳转到下载页。

### 3. 📖 记住阅读位置
- 退出阅读器后再打开同一本书，会回到上次读到的位置（横排、竖排都支持，切换排版或注音类型也不会丢）。
- 书库里的「已读 N%」改为按行计算（原来单章节的书一滚动就显示 100%）。

### 4. 📱 手机体验
- **Android 返回键**：现在先关闭弹窗，再按「阅读器 → 台本库 → 工作台」逐级返回，只有在工作台才会退出应用。
- **面板可下拉关闭**：手机上所有底部面板的顶部把手与标题栏都可以向下拖动关闭，跟手、弹性回弹。
- 「提交问题」面板与应用其它面板的视觉、动效保持一致。

### 5. 🛠 稳定性
- 离线词典的加载改为逐个文件、流式解压，降低内存占用；Android WebView 渲染进程被系统杀掉后会自动恢复，不再停在「This page couldn't load」。
- 修复桌面版与 pywebview 接口就绪时序相关的若干问题（校对记录、书库读取偶发报「请更新桌面程序」）。

---

## ⚠️ 升级须知 (Upgrade Notes)

- **本版是第一个带在线更新的版本**：v1.2.1 及更早版本没有更新功能，需要**手动下载安装本版一次**，之后才会自动检查更新。
- **Android 覆盖安装要求签名一致**：请继续使用 Releases 里已签名的 APK；用其它签名安装的版本需要先卸载。
- **Windows**：exe 暂未做代码签名，首次运行或自动更新后 SmartScreen 可能再次提示，选择「仍要运行」即可。
- **隐私**：反馈内容会**公开**发布到 GitHub issue，请勿填写隐私信息。

---

# 🎏 浮く Uku Furigana V1.2.1 发布说明 (Release Notes)

> **版本标签 (Tag)**: `v1.2.1`  
> **发布标题 (Title)**: `浮く Uku Furigana V1.2.1 — 修复「修改读音」面板假名与汉字错位`  
> **发布日期 (Date)**: 2026-10-22  

---

## 🛠 修复 (Fixes)

- **假名与汉字错位**：「修改读音」面板里的假名在 iOS / iPadOS / macOS（WebKit）上会偏到汉字右上方甚至消失。原因是该处的 `<ruby>` 被设成了块级元素，WebKit 不再按注音排版；现改为居中的行内注音，假名回到汉字正上方。

---

# 🎏 浮く Uku Furigana V1.2.0 发布说明 (Release Notes)

> **版本标签 (Tag)**: `v1.2.0`  
> **发布标题 (Title)**: `浮く Uku Furigana V1.2.0 — 全新名称与 Liquid Glass 界面，书库、阅读器与 Android / iOS 版`  
> **发布日期 (Date)**: 2026-10-22  

---

## 🌟 核心更新亮点 (Highlights)

### 1. 🎐 更名为「浮く」（Uku Furigana）
- 取「假名如浮动般标注于汉字之上」之意，原名 Furigana Dubbing Studio。
- 全新极简图标：フリガナ 四字呈正方形排列，「ガ」的浊点为朱红色。
- 应用标识（Android / iOS）改为 `com.cheese.uku`。

### 2. 🪟 Liquid Glass 界面全面重做
- 悬浮玻璃侧边栏（桌面）与底部标签栏（手机），外观可选自动 / 浅色 / 深色，跟随系统。
- 工作台、校对浮窗、书库、阅读器、批量处理按统一设计重绘。

### 3. 📚 书库、阅读器与批量处理
- 内置台本书库、沉浸式假名阅读器（字体、字号、注音显示、竖排）。
- 批量导入 `.txt` / `.srt` / `.vtt` / `.docx`，一键导出全部。
- 支持从 Pixiv 导入小说（需联网）。

### 4. 📱 Android 与 iOS 版本
- 基于 Capacitor 的原生外壳，离线可用；本版起 Releases 提供已签名的 APK。
- 已移除不需要的麦克风权限，并拒绝网页的权限请求。

### 5. 🎯 注音准确度
- 补全数词与量词音变：七時、四時間、一日中、一通り、3月 等。
- 改进「辛い」等多音字的上下文判断；Word 注音导入导出往返、行内注音、SRT / VTT 解析的若干修复。
- 「恢复自动」会同时清除手动覆盖与已学语境。

---

## ⚠️ 升级须知 (Upgrade Notes)

- **许可证变更**：自本版起源代码以 [PolyForm Noncommercial 1.0.0](LICENSE) 发布，允许非商业使用，**禁止商用**。v1.1.0 及更早版本仍适用 MIT。名称与图标另见 [TRADEMARKS.md](TRADEMARKS.md)。
- **Windows 数据迁移**：桌面版首次启动会把旧的 `FuriganaDubbingStudio` 数据目录自动迁移为 `UkuFurigana`，校对记录与书库不丢失。
- **Android / iOS**：应用标识已更改，会被系统视为新应用，旧测试版的数据不会自动带入。
- **已移除**：书库的 JSON 备份与恢复入口、打赏入口、诊断与修复页。

---

# 🎏 Furigana Dubbing Studio V1.1.0 发布说明 (Release Notes)

> **版本标签 (Tag)**: `v1.1.0`  
> **发布标题 (Title)**: `Furigana V1.1.0 — UI 全面升级 Clean / Shadcn 现代设计系统与体验优化`  
> **发布日期 (Date)**: 2026-10-12  

---

## 🌟 核心更新亮点 (Highlights)

### 1. 🎨 全站 UI 重构：拥抱 Clean / Shadcn 现代设计系统
- **告别低对比度拟物**：重构原有新拟物（Neumorphism）光影体系，全面接入现代 Shadcn 设计规范，显著提升日语长文及台本排版的可读性与辨识度。
- **结构化视觉分层**：
  - 侧边栏（Sidebar）、复核卡片、文本编辑区及校对浮窗统一采用轻量中性色底（Slate/Zinc）、精细边界线与柔和弥散阴影。
  - 改善在不同显示器与屏幕亮度下的视觉表现，长时间台本校对更舒适。
- **精致交互与微动效**：
  - 所有按钮与选项卡采用全新平滑过渡态，强化悬浮、点击与禁用状态反馈。
  - 注音来源标签、多音字标记及快捷校对按钮更直观清晰。

### 2. ⚡ 保持 100% 离线与内核兼容性
- **全测试用例通过**：完全兼容 62 项离线分词消歧、多格式导出（Word Ruby/SRT/TXT）及上下文校对算法测试。
- **零中断升级**：原有校对数据库 `v2`、专名义项及已学语境完全平滑继承。

---

# 🎌 Furigana Dubbing Studio V1.0.1 发布说明 (Release Notes)

> **版本标签 (Tag)**: `v1.0.1`  
> **发布标题 (Title)**: `Furigana V1.0.1 — 上下文消歧重构、动态台本标题与极简本地化`  
> **发布日期 (Date)**: 2026-09-19  

---

## 🌟 核心更新亮点 (Highlights)

### 1. 🎯 上下文（前后文）假名高精度消歧引擎
- **根除分词破坏 Bug**：形态素分析全面切换为以上下文 Viterbi 最优路径读音为基准，彻底杜绝单字字典暴力覆盖多音词。
- **双向滑动窗口消歧**：针对常见同形異音語（如 `辛い(からい/つらい)`、`何(なん/なに)`、`角(かど/つの/かく)`、`風(ふう/かぜ)`、`方(かた/ほう)`、`一日(いちにち/ついたち)` 等），结合前后文语义与句法结构自动精准定音。
- **熟字训与送假名精准保护**：优化动词/形容词送假名剥离对齐，`日本人(にっぽんじん)`、`大人(おとな)`、`山田先生(やまだせんせい)` 完美逐字切分。
- **Python 原生模式升级**：同步接入系统 `fugashi` + `unidic_lite` 原生形态素引擎。

### 2. 📝 导出 Word 大标题与导入文件名智能联动
- **文件名自适应标题**：导入文本文件（如 `歪な鳥籠.txt`、`歪な鳥籠.docx`）时，导出的 Word 配音台本一级大标题自动命名为 **「歪な鳥籠」**，彻底告别硬编码的“日语假名配音台本”。
- **台本标题实时编辑**：在台本输入卡片顶部新增 **「台本标题」输入框** 与 **「📂 导入文本」按钮**，方便导入后随时二次自定义。
- **批量处理中心同步**：批量处理队列中每一个任务，导出 Word 文档均独立对应其原始文件的文件名。

### 3. ⚡ 取消 AI 智能注音与翻译，回归极简极速
- **纯粹本地注音**：移除了顶部复杂的“AI 智能注音与翻译”开关、“AI 引擎配置”模态框与依赖外部 API 的校对按钮。
- **净化台本排版**：移除了预览区与导出文件中的机器翻译副行，界面更加清爽专注，配音与台词一目了然。
- **零网络依赖**：全流程毫秒级本地响应，断网环境下依然稳定可靠。

### 4. 🎨 新拟物派 (Neumorphism) 物理触感反馈修复
- **修复导出按钮常凹缺陷**：修复了「导出 Word (.docx)」按钮误用选中态样式导致默认常态凹陷的显示错误；恢复为立体凸起外观，按下凹陷、松开自然回弹。
- **规范全站按钮动作**：批量处理、保存修改、弹窗关闭等操作按钮统一交互反馈规范。

### 5. 🏷️ 新增版本号徽章
- 在左侧抽屉侧边栏底部（作者推特 `チーズ@beimisama` 下方），新增 **`Furigana V1.0.1`** 新拟物凹凸质感版本号徽章。

---

## 📋 详细变更清单 (Detailed Changelog)

### 引擎与核心算法
- 🔄 **[furigana.ts]** 重构形态素注音管道，新增 `disambiguateToken` 与 `parseCompoundToTokens` 算法。
- 🔄 **[furigana_engine.py]** 接入 `fugashi` 原生分词器并同步上下文消歧规则。
- 🔄 **[docxExporter.ts]** `buildDocxBlob` 接入动态 `title` 参数，生成标准 `<w:ruby>` 节点。

### 界面与交互体验
- ➕ **[app/page.tsx]** 新增单文件编辑区 `docTitle` 状态、标题输入框与文件快速导入通道。
- ➖ **[app/page.tsx]** 移除 AI 翻译副行、配置模态框及冗余请求轮询代码。
- 💄 **[app/page.tsx]** 修正「导出 Word (.docx)」按钮样式为 `neuButton`，恢复自然回弹。
- 🏷️ **[app/components/Sidebar.tsx]** 抽屉侧边栏底部加入 `Furigana V1.0.1` 徽章。

### 桌面端与可执行程序
- 📦 重新打包并发布独立的 Windows 原生运行程序 **`FuriganaDubbingStudio.exe`**。

---

## 💾 运行与下载 (Download & Usage)

- **直接运行**：在 Release 附件中下载 `FuriganaDubbingStudio.exe`，双击即可直接在 Windows 运行（免配置 Node/Python 环境）。
- **源码启动**：
  ```bash
  git clone https://github.com/Cheese-nya/furigana.git
  cd furigana
  npm install
  npm run dev
  ```
