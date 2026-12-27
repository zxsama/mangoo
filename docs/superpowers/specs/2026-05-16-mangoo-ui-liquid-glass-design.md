# Mangoo UI Layered Acrylic Frosted Glass Design

Updated: 2026-12-28

## 1. 背景

Mangoo 是一个 Windows-first 的本地媒体浏览与管理工具。它索引用户已有目录，不导入原始文件到私有库中；左侧目录树映射真实文件夹；中间区域承担高密度媒体浏览；右侧区域承担元数据、操作和上下文说明。

当前项目文档已经确定以下基础约束：

- 桌面壳使用 Electron。
- 主界面使用 React + TypeScript。
- Core 使用 Rust，UI 只通过 Core API 访问数据。
- UI 交互参考 Eagle 的高效率资产管理工作流。
- UI 风格采用分层亚克力毛玻璃设计（Layered Acrylic / Frosted Glass），但不能破坏高密度媒体浏览性能。
- 首版是 Windows 桌面版，但后续需要复用同一套 React UI 支撑 Web/Docker 部署。

本设计文档在此基础上，定义 Mangoo 的统一 UI 设计方向、组件语法和实现路线。

## 2. 设计目标

Mangoo 的 UI 必须同时满足 5 个目标：

1. 保留接近 Eagle 的高密度资产管理效率。
2. 整个应用的界面、菜单和交互使用同一套分层亚克力毛玻璃设计语言。
3. 玻璃效果只增强导航和控制层，不干扰媒体内容本身。
4. 所有页面共享同一套桌面工作台壳层，而不是各页单独设计。
5. 风格系统必须可工程化，能够拆成 tokens、primitives 和 product components。

## 3. 非目标

- 不复制 Eagle 的视觉细节、资源、布局像素或品牌表达。
- 不把 Apple 的系统界面逐像素搬到 Windows 上。
- 不将整个内容区做成高强度毛玻璃界面。
- 不为了玻璃效果降低媒体网格密度、预览清晰度和键盘操作效率。
- 不让设置页、插件页、通知中心退化为另一套“普通后台 UI”。

## 4. 最终设计方向

采用：

`Eagle-like information architecture + Frameless Electron desktop chrome + Layered Acrylic / Frosted Glass design system + Dense dark content stage`

这意味着：

- 信息架构参考高效率本地资产管理工具。
- Electron 使用自绘无边框窗口，不保留原生 Windows 标题栏和系统菜单外观。
- 整个应用属于同一套分层玻璃材质语言，但按层级控制亚克力与毛玻璃强度。
- 媒体网格、预览画布、列表内容区属于稳定深色工作台，不覆盖大面积 blur。

## 5. 核心原则

### 5.1 分层而不是铺满

Mangoo 统一的是语言，不是把所有区域变成同一种材质。

- 控制层：窗口 chrome、工具栏、侧栏、检视器、菜单、右键菜单、弹层、全局悬停/聚焦提示、通知中心、设置页、插件页。
- 内容层：媒体网格、缩略图墙、预览画布、列表主体、日志主体。

控制层使用亚克力毛玻璃材质。内容层使用高对比、低噪声、深色工作台材质。

### 5.2 内容优先

所有视觉决策都必须服从媒体浏览与操作效率：

- 缩略图必须稳定、不跳动。
- 媒体预览必须清晰、不被背景干扰。
- 右键、搜索、筛选、批量操作必须在高频使用时保持直接。

### 5.3 全应用统一

“统一设计语言”在 Mangoo 中意味着：

- 同一套 token。
- 同一套圆角、边线、阴影、玻璃层级。
- 同一套交互反馈、焦点态、危险态和加载态。
- 同一套桌面壳层与导航层级。

主工作区、设置页、插件页、通知中心、新建/打开库向导、内置插件浮层与确认对话框都必须属于同一套系统。

用户可以在「偏好设置 → 外观 → 主题色」统一调整强调色。主界面、独立窗口与插件的选中、焦点、开关和指针高光均从同一颜色派生。「状态与标记颜色」默认收起，可分别设置成功、警告、错误、信息、收藏和评分的颜色。颜色选择器保留所选色值，深色界面上的文字和图标使用可读的前景色。「恢复默认外观」同时重置主题色、六种状态和标记颜色与四套玻璃材质参数。资源库标识及用户文档保留自选颜色。

主工作区的相邻两栏共用一条低对比度的 1 px 竖线。拖动命中区域保持 10 px，键盘聚焦和拖动时加深同一条分隔线，双击分隔线可将对应栏宽恢复默认值。

每个参数的名称、滑条和数值输入框从左到右排在同一行，垂直居中。同组同列的参数共用名称与数值列，名称列约占四分之一，遇到长名称时按文字宽度扩展。滑条占用余下空间，与右侧输入框间隔 4px。常规数值框宽 46px，含 MB 单位的输入框宽 72px。拖动滑条时同步更新数字，直接输入后按 Enter 或离开输入框提交，按 Esc 取消。提交值遵循参数的范围和步长。参数说明放在下一行。宽面板可并排展示两项参数，窄面板每行展示一项。宿主设置沿用原有胶囊滑条、轨道、圆形滑块及统一指针高光。在滑条上双击或聚焦后按 Enter 恢复该参数的产品默认值。悬停和无障碍说明应给出这个值。时间轴或帧序号沿用各自的导航交互。

偏好设置与插件设置使用相同的单页阅读方式。右侧在同一滚动区域内按顺序排列全部可用分类。点击左侧分类跳到对应标题，连续滚动时导航高亮跟随当前章节。分类跳转保留各组的展开状态。将同一任务的模式选择、进度、统计与操作放在一起。高级材质参数按对象折叠。操作按钮使用与设置正文协调的紧凑字号，按钮组在窄窗口中允许换行。

主程序偏好设置沿用看图与便笺的布局。分类标题用小图标和名称，标题下的设置行共用一个面板。组内用小标题与浅分隔线区分任务，说明紧随对应的设置名。空间充足时控件右对齐，窄窗口中的长路径和成组操作排到下一行。目录固定在视口左侧。鼠标位于目录、正文或右侧滚动条上时，均可从第一项连续滚到末项。设置页打开即显示共用滚动条，拖动滚动条可以随时接管分类跳转。

设置中的色块与 HEX 色值是同一个按钮。自由选色弹层将色域与饱和度、明度输入并排，色相条显示角度，原色与新色紧邻对照。拖动色域、调色相和输入 HEX 时实时预览，确认后保存。取消、关闭、Esc、点击外部或窗口失焦均撤回本次预览。跨窗口显示的主题色遵循同一规则。

主程序与内置插件的按钮、菜单项、标签和展开栏使用同一套操作图标。共享图标在这些控件中使用 Phosphor 的粗体字形，按原图轮廓校准，保留原始宽高、可见边界和点击区域。收藏、固定等填充状态保留自己的字形。资源库身份图、文件封面和正文插图由内容决定。新增操作图标时运行 `node tools/build/generate-button-icon-transforms.mjs` 更新校准样式，并在桌面实际尺寸复查。

按钮静止时，图标和对应文字沿按钮内容区的垂直中线对齐。悬停时两者一起向上移动 1 个 CSS 像素，按下回到中线，松开后按指针位置恢复。外框、底色、玻璃材质、点击区域及相邻按钮的位置始终固定。色块、开关轨道和媒体封面也保持原位。启用系统“减少动态效果”时，前景在悬停和复位时直接到达目标位置，省略过渡动画。禁用按钮始终保持静止。

玻璃按钮通过共用的 `.liquid-glass-content` 承载前景。原生按钮使用直接子 SVG 或文字 `span`。复杂控件把 `data-button-content` 标在可动的文字或图形上。使用原生 `label` 实现的工具栏按钮用 `data-button-feedback` 接入相同规则。直接子 SVG 属于固定表盘或边框时可使用 `data-button-motion="static"`。新增按钮在实际尺寸下核对悬停、按下和移出三个状态，并保留图标原始宽高。

### 5.4 性能是硬约束

亚克力与毛玻璃效果只能建立在已验证的性能底线上：

- 不能对媒体网格区域施加持续大面积 `backdrop-filter`。
- 不能让预览切换依赖高成本动画。
- 不能让菜单、Inspector、Dialog 的样式影响滚动和选择响应。
- 必须提供 Performance Mode 和 Reduced Transparency 降级路径。

## 6. 全局信息架构

所有页面共用统一桌面工作台壳层：

1. `Window Chrome + Global Toolbar`
2. `Primary Navigation / Library Sidebar`
3. `Content Stage`
4. `Context Inspector`
5. `Unified Notification Center`（标题栏紧凑浮层 + 独立通知窗口）
6. `Global Overlay & Tooltip Layer`

其中：

- `Window Chrome + Global Toolbar` 负责窗口操作、全局搜索、筛选/排序/布局切换、通知入口和当前上下文。
- `Primary Navigation / Library Sidebar` 负责资源库切换与真实目录树层级结构（支持拖拽手动排序与就地重命名）。
- `Content Stage` 负责主要工作对象，例如媒体网格（含子文件夹条与默认自动播放动图缩略图）、预览主舞台（单页 / 漫画 / 双页）、设置面板、插件列表。
- `Context Inspector` 负责当前对象的库信息（收藏图标与评分同行以细线分隔、标签弹层、备注与链接）、基本信息（含文件夹重命名）、实时画面分析（直方图 / 波形 / 矢量示波器）与 EXIF / 视频及音频信息。
- `Unified Notification Center` 统一呈现跨库后台任务进度、文件操作历史与本地进程日志（旧的独立任务中心、任务抽屉与最近操作面板已退役）。
- `Global Overlay & Tooltip Layer` 统一承载 menus、context menus、popovers、dialogs、quick search、frame stepper 与全局悬停/聚焦提示。

## 7. 页面布局规则

### 7.1 Library 主工作区

Library 使用 Eagle 式三栏骨架：

- 左栏：资源库切换器、真实目录树、根目录管理与文件夹手动排序。
- 中栏：子文件夹条、媒体网格 / 瀑布流 / 自适应 / 列表与预览主舞台。
- 右栏：库信息、基本信息、实时画面分析（直方图 / 波形 / 矢量）、EXIF / 视频音频信息。
- 顶栏：搜索框、快速搜索入口、筛选、排序、布局切换、缩放、通知浮层入口与自绘窗口控制。

布局规则：

- 左栏和右栏使用侧栏玻璃材质（`--glass-side-*`）。
- 中栏是深色内容工作台（`--glass-center-*`），媒体网格与预览画布保持清晰稳定。
- 媒体内容不能被厚玻璃包裹。
- 任意窗口宽度下，中栏优先保面积；双击左中或中右分隔线恢复默认列宽。

### 7.2 Preview 模式

Preview 模式保留同一套顶栏语言，并以内容为中心：

- 单页、漫画、双页三种浏览模式合并在同一设置框内切换，不拆分额外子框，且模式与布局变化均采用非线性缓动动画与退出快照平滑过渡。
- 顶部和底部控件（包括底部光学磨砂快速浏览条与视频/动图逐帧调整小窗口）轻量悬浮并沿用统一玻璃材质与非遮挡交互。
- 所有浏览模式下的视频播放统一通过隐藏 `<video>` 解码并绘制至不透明 2D `<canvas>`（`alpha: false`、`object-fit: cover`），避免 Windows DirectComposition 视频层在 1:1 或缩放比例下出现黑边闪烁；当前启动会话内自动记录视频播放位置。
- Inspector 可折叠，并在图片与视频/音频之间切换对应技术信息与实时示波器视图。

### 7.3 Settings

Settings 使用独立无边框亚克力窗口（`SecondaryWindowFrame`）：

- 左侧为固定目录导航，使用侧栏玻璃材质。
- 右侧为连续滚动的单页设置正文，包含外观材质（侧栏 / 中央工作区 / 弹窗 / 菜单四套独立材质与 5 项语义圆角）、滚动备份等配置。

Settings 不是单独的一套后台风格，而是 Mangoo 桌面工作台的一等组成部分。

### 7.4 Plugin Manager

Plugin Manager 使用统一二级无边框亚克力窗口：

- 左侧插件列表与状态筛选。
- 右侧插件详情、权限、设置面板、诊断和启停状态。
- 内置插件（看图、便笺、笔记、无限桌面、漫画翻译）的浮层与工具面板同样遵循主界面的玻璃材质、语义圆角与图标校准规范，空白背景上的浮层必须保持磨砂通透效果。

### 7.5 Unified Notification Center

通知中心取代原有的任务页与最近操作面板，由两部分构成：

- **标题栏紧凑浮层（`NotificationPopover`）**：沿用菜单玻璃材质与区域 SVG 模糊，展示当前有效进度与最近关键操作，避免低价值通知噪音。
- **独立通知窗口（`NotificationWindow`）**：沿用主界面双栏玻璃骨架，提供跨库持久化状态、分页历史与本地进程日志。

### 7.6 Library Creation / Root Management

新建资源库、打开已有库、删除确认等流程统一使用共享模态弹窗与折叠展开栏：

- 新建资源库面板在「数据库」区域标注重要性标记并在悬停提示中说明数据库用于存储文件元数据，确认按钮复用标准主按钮图标对齐与单细描边规范。
- 所有高风险或不可逆操作均使用高对比度 `OverlayDialog`，明确区分回收站与永久删除边界。

## 8. 导航与交互层级

导航只保留 3 层：

1. 一级入口：主工作区（Library / Preview）+ 独立辅助窗口（Settings / Plugins / Notification Center / 内置插件窗口）
2. 当前区域结构：目录树、子文件夹条、插件列表、设置分组
3. 当前对象上下文：Inspector、右键菜单、二级子菜单、紧凑弹层与模态弹窗

不引入第四层持久导航。二级子菜单紧贴一级菜单边缘，间距紧凑一致；更深路径只通过 popover、dialog 或快速搜索面板进入。

## 9. 视觉系统

### 9.1 字体

Mangoo 使用专业工具导向的排版体系：

- UI 主字体：系统无衬线与 `Geist Sans` 回退栈
- 技术信息与快捷键字体：等宽字体（`JetBrains Mono` / 等宽回退栈）
- 主要字号层级：`11 / 12 / 13 / 14 / 16 / 20`

文件名、标签、元数据、示波器刻度与快捷键标签优先保证扫描效率、基线对齐与对比度。

### 9.2 色彩与四层玻璃材质 tokens

所有主题色、状态色与玻璃材质参数由 `apps/web/src/features/settings/interfaceStyle.ts` 统一计算并下发为 CSS 变量，跨主窗口与独立窗口通过 `BroadcastChannel` 实时同步：

- **侧栏材质（`--glass-side-*`）**：侧栏与辅助窗口左侧导航（默认 `sideOpacity: 0.3`、`sideStrokeOpacity: 1`、`sideOverlayColor: #080c10`）。
- **中央工作区材质（`--glass-center-*`）**：主内容面板与可读卡片底色（默认 `centerOpacity: 0.8`、`centerStrokeOpacity: 1`、`centerOverlayColor: #080c10`）。
- **弹窗材质（`--glass-dialog-*`）**：模态对话框与重型弹层（默认 `dialogBlur: 1` 对应 `34px`、`dialogSaturation: 1.55`、`dialogOpacity: 1`、`dialogBackdropDim: 0.52`）。
- **菜单材质（`--glass-menu-*`）**：标题栏下拉菜单、右键菜单、二级子菜单、紧凑浮层与全局悬停/聚焦提示（默认 `menuOpacity: 0.6`、`menuStrokeOpacity: 0.6`、`menuOverlayColor: #080c10`），可在「偏好设置 → 外观 → 菜单材质」中独立调节。

色彩方向：

- 深墨灰内容工作台，偏冷中性玻璃层
- 冰青主强调色（默认 `#97dbe2`），所有可读文字、图标与次级强调色由此派生
- 语义色：成功 `#8fd3a2`、警告 `#e7b66b`、错误 `#ef8d7f`、收藏 `#ff6384`、评分 `#ffc857`

### 9.3 五项语义圆角与单细描边

所有容器与控件的圆角由 5 项可配置语义 token 驱动（禁止在业务样式中写死不统一的圆角值）：

- `--radius-window`（默认 `8px`，与 Windows 11 DWM 无边框窗口原生圆角严格一致）
- `--radius-panel` / `--radius-overlay` / `--radius-surface`（面板与弹层圆角，默认 `8px`）
- `--radius-control` / `--radius-control-inner`（按钮、输入框与右侧信息栏图标按钮圆角，默认 `8px`）
- `--radius-content`（媒体缩略图卡片圆角，默认 `8px`）
- `--radius-tight` / `--radius-micro`（菜单项、小标签、徽章与快捷键胶囊圆角，默认 `4px` / `3px`）

同一表面或控件形状仅允许 **1 条细描边**；选中态使用柔和底色填充而非额外描边环。

### 9.4 区域 SVG 模糊与全局悬停/聚焦提示

Chromium 的 CSS `backdrop-filter: blur()` 在复杂媒体网格上无法将独立 `<img>` 与文字层正确展平，且在 Windows 亚克力窗口上叠加固定定位弹层时容易诱发整屏竖条合成伪影。因此所有门户浮层（`OverlaySurface`）与全局提示（`GlobalTooltipHost`）必须遵循以下材质契约：

- 门户表面本身保持 `backdrop-filter: none`，由 `OverlayProvider` + `overlayRegionalBlur.ts` 对 `#root` 及下层浮层应用同步源裁剪 SVG 区域高斯模糊，并确保模糊范围与圆角外框 0 像素误差对齐。
- **全局统一悬停/聚焦提示（`GlobalTooltipHost` + `tooltipModel.ts`）**：统一接管全应用 `data-tooltip`、`data-shortcut-action`、`data-shortcut` 及被拦截的原生 `title` 属性；复用 `--glass-menu-*` 材质与 `placement: "above-layers"` 的被动区域 SVG 模糊，内置文字与 `<kbd>` 快捷键胶囊垂直对齐，并配有非线性淡入/位移过渡动画。禁止引入第二套提示组件或暴露未样式化的原生浏览器 tooltip。

### 9.5 图标

图标系统使用 `apps/web/src/design/icons.ts` 管理的 Phosphor 粗体语义字形并经由统一轮廓校准样式对齐；收藏、评分、置顶等状态图标保留语义填充字形。

### 9.6 非线性动效与无闪烁过渡

所有瞬时 UI、布局、几何与视觉状态切换（缩略图尺寸刷新重排、网格布局与缩放切换、浏览模式切换、示波器切换、快速浏览条拖拽与悬停预览、预览进入/退出缩放、逐帧面板显隐、全局提示与菜单开关）均必须使用非线性缓动曲线（`cubic-bezier(0.22, 1, 0.36, 1)`、`cubic-bezier(0.32, 0.72, 0, 1)`）或指数阻尼（`1 - exp(-dt / tau)`），并响应 `prefers-reduced-motion: reduce`。

所有媒体与视图切换遵循“新帧就绪再撤旧帧”原则：保留旧帧快照或缩略图底垫直到新图片、双页跨页或视频首帧解码可绘，禁止闪烁空白背景或 `#000` 黑帧。

## 10. 组件系统

组件系统分为三层，直接落地在 `apps/web/src/design/`、`apps/web/src/app-shell/` 与 `packages/plugin-sdk/`：

### 10.1 共享基础层（`apps/web/src/design/`）

- `tokens.ts`、`themeColors.ts`、`icons.ts`、`buttonIconArtwork.css`
- `liquid-glass/LiquidGlassSurface.tsx`（唯一全局指针高光驱动 + 玻璃容器原语）
- `overlays/`：`OverlayProvider`、`overlayRegionalBlur.ts`、`AnchoredOverlay`、`OverlaySurface`、`OverlayMenu`、`OverlayDialog`、`OverlayField`、`GlobalTooltipHost`、`tooltipModel.ts`
- `SettingsControls.tsx`、`SearchField.tsx`、`ColorPicker.tsx`、`layoutModeGlyphs.tsx`

### 10.2 壳层与窗口原语（`apps/web/src/app-shell/`）

- `AppShell`、`ShellTopBar`、`ShellOverlayHost`、`SecondaryWindowFrame`
- `useOverlayScrollbars`（全局无占位自绘覆盖滚动条）、`useDampedWheelScroll`

### 10.3 业务组合组件（`apps/web/src/features/`）

- `LibraryView`、`LibrarySidebar`、`SubfolderStrip`、`LibrarySwitcher`、`QuickSearchDialog`
- `MediaGrid`、`AnimatedThumbnailPlayback`、`VideoThumbnailHover`
- `CentralPreviewStage`、`PreviewCanvas`、`MangaScrollStage`、`DoublePageSpreadStage`、`StageVideoSurface`、`PreviewScrubberBar`、`PreviewRenderMenu`、`FrameStepperPanel`
- `InspectorMetadata`、`InspectorHistogram`、`InspectorSection`
- `NotificationPopover`、`NotificationWindow`、`NotificationStatusView`、`NotificationHistoryView`、`ProcessLogView`
- `SettingsWindow`、`DatabaseBackupSection`、`PluginsView`、`PluginDetail`、`ManagedLibraryWizard`

## 11. UI 数据流

Mangoo 的 UI 数据流必须严格服从三层架构：

1. Electron Desktop Shell（窗口生命周期、原生亚克力、拖放、系统对话框、通知跨库镜像与 session token）
2. React UI（呈现与交互，所有业务数据通过 `@mangoo/core-client` 或类型化 preload 契约）
3. Rust Host Core API（单常驻进程管理多库切换、扫描、缩略图、解码、文件操作、同步、滚动备份与插件运行时）

关键约束：

- UI 不直接访问文件系统，不调用裸 `fetch`，不重复声明 Core DTO。
- 业务数据经由 `@mangoo/core-client` + `TanStack Query` / 专用 hooks；通知数据经由 `@mangoo/notification-contract` preload 桥接；网格虚拟化由 `TanStack Virtual` 负责。
- 文件操作由 Core 原子执行并写入 `file_operations` 与 `notification_outbox`，通过统一通知中心汇总进度与历史。

## 12. 关键交互规则

### 12.1 Window Chrome

Electron 使用自绘无边框窗口：

- 自定义标题栏
- 自定义窗口控制按钮
- 明确拖拽区与非拖拽区
- 顶栏整合全局搜索、区域切换和高频命令

不保留默认 Windows 标题栏外观。

### 12.2 菜单

菜单规则：

- 顶部主菜单负责应用级动作，数量少且稳定
- 工具栏下拉菜单负责视图、排序、筛选模板
- 右键菜单只放当前上下文高频动作
- 危险动作不直接一级执行，必须进入确认层

### 12.3 选择与状态

- `hover`：全局鼠标邻近层负责同一光标中心的柔和光晕与径向边缘高光；承载径向边缘高光的伪元素只能绘制遮罩后的局部渐变，必须清除继承的整圈边框与内阴影；光标真正进入控件后只增强前景/图标，不再叠加整块背景、边框或阴影变化
- `selected`：清晰填充状态，不增加描边环
- `focus-visible`：强调同一条细边界，保持清晰的键盘焦点提示，不叠加内外多圈
- `pressed`：短促压感反馈
- `disabled`：降低饱和和对比，但保持可读
- `error`：统一危险语义，不做刺眼纯红面板

同一控件或表面轮廓只允许一条细描边。禁止基础边框、内凹/斜面高光、零模糊阴影环和外层焦点环叠加形成复合描边，尤其禁止厚重内圈。鼠标径向高光只可沿同一边界变化，不可再生成同心轮廓；柔和的悬浮投影及不同父子控件各自的边界不属于此限制。共享样式与 UI-design 检查必须共同防止该模式再次引入。

### 12.4 危险操作

重命名、移动、删除、批量覆盖等操作必须使用统一危险语义：

- 高对比 `OverlayDialog`
- 明确结果说明
- 明确可恢复与不可恢复边界
- 操作完成后进入统一通知中心历史与状态体系，而不是只弹一次一次性 toast

### 12.5 表单与面板的展开栏

新建库的“数据库”、插件的“技术信息”和内置插件的可折叠分组使用共享展开栏。整行均可点击，保持透明、无描边、无阴影。收起时箭头朝右，展开时朝下，箭头紧邻标题。路径等附加信息放在标题之后。窄窗口中优先省略长路径，保留标题与箭头。

使用原生 `details/summary`，或使用带 `aria-expanded` 的按钮。Tab 聚焦时给标题加下划线，Enter 和空格均可切换状态。导航树、菜单触发器及带独立操作的记录行使用各自的交互规则。

## 13. 错误处理与空状态

Mangoo 的错误处理不应打断主工作流，也不能只靠一次性 toast。

规则：

- 浏览错误：显示在当前内容区的空状态或轻量错误区，并提供重试
- 扫描与后台任务错误：进入统一通知中心，保留错误详情与恢复动作
- 文件操作失败：必须记录在操作日志与通知历史里，并在相关对象上下文中可追踪
- 插件错误：局部隔离在插件详情和日志区，不能污染主工作区
- 危险确认失败：明确告诉用户哪些文件已成功、哪些失败、是否可恢复

空状态必须使用同一套视觉语言：

- Library 空库状态
- 空文件夹状态
- 无搜索结果状态
- 无插件状态
- 无通知状态

这些状态仍属于统一壳层，不能退化成另一套占位页风格。

## 14. 无障碍与可配置项

Mangoo 必须在设计系统级别支持：

- `Reduced Motion`
- `Reduced Transparency`
- `High Contrast`
- `Performance Mode`
- 完整键盘导航
- 清晰 `focus-visible`
- 不依赖颜色单独表达状态

这些能力必须是 tokens 和组件级能力，而不是页面特判。

## 15. 性能约束

UI 设计必须服从现有性能基线：

- 选中更新目标小于 50ms
- 缓存预览需要快速可见
- 网格滚动不因玻璃效果掉帧
- 缩略图加载不能造成布局抖动
- 菜单、Inspector、Dialog 的效果不能把性能问题传导到内容层

硬性规则：

- 媒体网格区不允许长期悬挂大面积 blur 图层
- 预览舞台不允许因玻璃动画触发高成本重绘链
- 所有 blur、阴影、动画参数必须有降级配置

## 16. 工程落地架构

### 16.1 当前代码组织

设计系统与壳层基础设施已直接落地在以下位置，禁止在业务页面重复造轮子：

```text
apps/
  desktop/
    src/                Electron 原生亚克力无边框窗口、通知镜像、IPC 桥接与 Core 生命周期
  web/
    src/
      design/           tokens、themeColors、icons、SettingsControls、SearchField、liquid-glass/、overlays/
      app-shell/        AppShell、ShellTopBar、SecondaryWindowFrame、overlay scrollbars、damped scroll
      features/         library、media-grid、preview、notifications、file-ops、plugins、settings、shortcuts
packages/
  plugin-sdk/           面向插件导出的受控桥接与规范化设计原语包
```

技术基线：

- 样式与材质：原生 CSS 变量 tokens（由 `interfaceStyle.ts` 运行时同步）+ `LiquidGlassSurface` + `OverlayProvider` 区域 SVG 模糊
- 图标：Phosphor，通过 `apps/web/src/design/icons.ts` 统一语义映射与轮廓校准；创建资源库及图标规范见 [2026-10-31 改版规范](2026-10-31-onboarding-and-icons.md)
- 远程数据与虚拟化：`@mangoo/core-client` + `TanStack Query` + `TanStack Virtual` + `Zustand`

## 17. 验证与守护策略

设计系统的持续一致性由四层自动化和实机检查共同守护：

1. **静态设计守护（`npm run check:ui-design`）**：校验原生亚克力窗口选项、零背景遮板、单细描边、唯一指针高光系统、共享 overlay 表面与滚动条契约。
2. **结构与隐私守护（`npm run check:structure`、`npm run check:privacy`）**：确保退役界面不回潮、目录边界清晰且无敏感路径泄露。
3. **单元与集成测试（`npm run check:web`、`npm run check:desktop`）**：覆盖 `interfaceStyle`、`tooltipModel`、`overlayPosition`、区域模糊生命周期、预览模式与主进程窗口材质。
4. **Windows OS 实窗视觉回归（`npm run test:visual`）**：在真实 Windows 亚克力合成器下核验 100%/125%/150% DPI 区域模糊边界与交互状态；涉及圆角抗锯齿的改动须由用户在实窗确认。

## 18. 参考文档

- [Unified Overlay UI Design](2026-07-27-unified-overlay-ui-design.md)
- [Overlay Frosted Material and Radius Unification](2026-08-09-overlay-frosted-material-and-radius-unification-design.md)
- [Overlay Regional Mask Edge Alignment](2026-08-10-overlay-regional-mask-edge-alignment-design.md)
- [Onboarding and Icons Spec](2026-10-31-onboarding-and-icons.md)
- [Architecture](../../architecture.md)
- [Project Structure](../../project-structure.md)
- [Testing Strategy](../../testing-strategy.md)
