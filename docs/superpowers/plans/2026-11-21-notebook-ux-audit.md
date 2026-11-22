# 笔记插件体验检查与优化

## 范围与验收

从真实 Electron 窗口逐项体验笔记库的创建、目录、多标签、写作、搜索、附件、导入导出、文档阅读及设置。使用独立 Host、资料库、插件状态和桌面配置；不修改日常笔记。保持现有 Core API、库格式、同步协议及全局玻璃/指针效果。

## 已复现的行为差距

- 输入时只筛选标题，但界面未持续说明；正文搜索返回后也不显示范围和数量，打开结果不定位查询词。自动保存前立即搜索还会读取旧正文，并保留过时的结果。
- 多文件导入遇到损坏 ZIP 后中断，后续正常文件不导入；界面只显示英文错误，无部分成功摘要。
- 导入进度在顶部单行显示完整文件名，需约束长名称并提供可达的停止入口、完成摘要与失败详情。
- 冲突处理原先仅有两种盲选。新增对照后，评审复现了处理失败把草稿基准推进到库中版本、重开后可能自动写入的问题；失败路径必须保留原基准和冲突状态。

## 修改边界

- `NotebookWorkspace.tsx`：搜索的保存顺序、范围反馈、结果定位请求；导入取消与摘要。
- `editor/NoteEditor.tsx`：复用 CodeMirror 查找定位搜索结果。
- `importNotes.ts`：逐文件错误隔离、安全停止及结构化结果。
- 插件 CSS：提示区与长名称布局，保持全局交互材质。
- `NoteConflictDialog` 与 `noteSession.resolve`：对照正文、校验已比较版本、失败后草稿恢复；不改变 Core API 或附件归属。
- 聚焦测试及桌面验收：覆盖实际缺陷和完整既有功能。

同步沿用现有协议，本次不扩展数据结构或重写同步机制。

## 验证计划

1. 新鲜构建：先生成插件，再编译 Core 的信任清单；构建 Web/Desktop。
2. `notebook-desktop.mjs`、`notebook-readers.mjs`、人工 CDP 坐标/键盘操作。
3. 聚焦回归、`check:web`、`check:desktop`、`check:ui-design`、全量 `npm test`。
4. OS backdrop 回归及宽/窄窗口截图；记录未能实际验证的外部条件。

## 逐项体验记录

本次使用真实 Core、Electron 和生产 Web bundle，另以受控组件测试验证失败、取消及竞态。日常资料库未参与测试。

| 功能组 | 操作与结果 |
| --- | --- |
| 启用与资源库 | 插件授权/启用、创建笔记库、与媒体库切换、停用与再次启用通过桌面验收。 |
| 目录 | 多级创建、重命名、删除空目录、移动、拖放、面包屑与当前笔记定位通过。 |
| 标签页 | 多篇打开、重复定位、重排、中键关闭、键盘切换与关闭、溢出、刷新恢复通过。 |
| Markdown | 实时/源码、标题与强调、列表、任务勾选、表格、引用、撤销、行号、大纲通过编辑器与桌面验收。 |
| HTML | 源码、对照、预览，脚本显式开关与隔离预览通过。 |
| 查找 | 标题筛选、全文搜索、Ctrl+K/Ctrl+F、正文定位通过；新增刚输入即搜索的真实 Core 回归。 |
| 附件 | 文件选择、图片粘贴/拖放、富文本本地图像、原件下载与插入点保持通过。 |
| 导入 | 文件与目录、本地图片/CSS/JS 关联、ZIP 往返通过；实际复验正常→损坏 ZIP→正常，结果为成功 2 篇、失败 1 个。 |
| 停止导入 | 实际暂停隔离 Core 的当前创建请求后点击停止，再恢复请求；当前文件完成、后续未处理，摘要为成功 1 篇、未导入 1 个。长文件名下停止按钮保持可达。 |
| 导出 | Markdown/HTML、带附件 ZIP、元素样式回导通过。 |
| 阅读器 | DOC/DOCX、XLS/XLSX、PPT/PPTX、中文 PDF 翻页、EPUB 章节/图片及预算降级在 dev/prod 两种资源路径均通过。此专项不等于每一种声明扩展名均有样本。 |
| 批注 | 文档原件与批注切换、保存通过既有桌面验收。 |
| 样式与设置 | 全局默认、单篇覆盖/重置、颜色预览与取消、跨窗口同步、设置滚动及分类导航通过。 |
| 保存与恢复 | 自动保存、立即保存、多写入者草稿、刷新恢复通过。冲突处理失败后的重开由新增回归验证，保留 conflict 且禁止自动覆盖。 |
| 冲突比较 | 实际 Core 写入另一版本后本机编辑，展示两份正文与时间；比较后再次更新会拒绝过时选择，重新读取后可采用资料库版本。宽窗并排、窄窗上下排列，操作区可达。 |
| 桌面布局 | 侧栏伸缩、分隔条、标题栏、紧凑工具栏、大纲、弹层布局通过桌面验收及人工截图。 |
| 同步 | 本次保留原同步契约，使用本地双版本与自动化覆盖；没有连接真实 OneDrive 账户，不宣称完成真实云端跨设备验收。 |

## 证据

以下目录记录了 2026-11-21 各次验收的本机输出。重新运行 `node tools/checks/notebook-desktop.mjs` 会生成新的桌面证据目录。阅读器样本的准备与运行命令见 `tools/checks/notebook-readers.mjs` 的文件说明。

- 完整桌面基线：`.tmp/notebook-desktop/run-1u1Dwr/`；改进后的完整桌面验收：`.tmp/notebook-desktop/run-Tr0lM4/`。
- 最终生产构建完整桌面验收：`.tmp/notebook-desktop/run-ecbP2s/`，退出码 0。
- 阅读器：`.tmp/notebook-reader-results/run-IS1bA1/`；Office 样本：`.tmp/notebook-ux-office/`。
- 人工操作截图：`.tmp/notebook-ux/search-guidance-after.png`、`search-result-after.png`、`mixed-import-before.png`、`mixed-import-after.png`、`import-compact-after.png`、`import-progress-compact.png`、`import-stopped.png`、`conflict-compare-final.png`、`conflict-compact-final.png`、`conflict-stale-final.png`。
- 初次并行启动两个桌面实例时，大纲精确标题等待曾超时；同一构建单独重跑及改进后回归均通过，未据此改动产品大纲逻辑。截图确认当时大纲已渲染，根因未确定。
- CDP 截图用于布局与状态判断，不代表实体显示器的抗锯齿观感。

## 最终检查记录

- Web 类型检查及 556 项测试通过，Desktop 240 项测试通过。
- `check:ui-design`、结构、插件产物、SDK、Core API/client、通知契约与 SQLite schema 检查通过。
- 新增导入 7 项、冲突 session 5 项及 mounted 冲突 1 项通过，包含在相应 Web 检查中；编辑器查找定位亦有 mounted 回归。
- 独立 `tools/checks/desktop-os-backdrop.mjs` 通过：透明根背景、原生 acrylic、窗口运行状态与 OS capture 均满足检查，证据 `.tmp/notebook-ux/os-native/`。
- `.tmp/visual-check/desktop-ui-regression.mjs` 两次未通过：独立 overlay appearance fixture 在 rAF/绘制等待处超时。第一次记录为 `visibility:hidden`、`painted:false`；sigma 0 下 `rootActive:false` 符合预期，并非失败原因。该 fixture 不加载笔记模块，本次未更改其断言或共享材质实现，也不将独立背景检查冒充此大范围专项通过。
- 首次 `npm test` 的 Rust Core 结果为 941 通过、8 失败、14 忽略：6 项在真实插件的信任校验处失败，2 项等待插件会话超时。该轮与桌面视觉启动器同时运行，后者会重建共享的插件产物；日志与清单/产物不一致的解释相符，但不据此认定根因。
- 停止其他构建和测试实例后，单独重跑 `npm run check:rust`，退出码 0：格式检查通过，Core 949 项通过、0 失败、14 忽略；其余 workspace 测试与文档测试全部通过。先前 8 项失败均通过；未修改 Rust 代码、测试或信任校验。以后应避免 Rust gate 与会重建插件产物的桌面启动器同时运行。
- `git diff --check` 通过。变更留在当前工作区，未提交。
- 全量输出保存在 `.tmp/notebook-ux/full-test.log`；Rust 独立复验为 `rust-serial.log`；大范围视觉输出为 `os-backdrop.log` 与 `os-backdrop-retry.log`。

## 本轮五职能复查

| 视角 | 实测问题与优化 | 验证 |
| --- | --- | --- |
| 平面设计 | 原先中心区的底色几乎遮住桌面，Office 和 EPUB 另有固定纸色。现在查看区沿用主窗口毛玻璃，文字、图片与 PDF 原页保持清晰。无页面配色的 HTML 跟随宿主，作者指定页面色时保留其配色。 | 生产 Electron 分别采样正文边缘与已显示文字的 Word 页面内部，两处透明度通道均为 122/255；原 Markdown 正文为 246/255。深浅宿主各验证 10 个配色样例，含透明背景及单独指定字色或底色的网页。 |
| 人机交互 | 打开下一篇失败时，已打开的篇目和焦点可以继续使用。切换期间点击搜索框能接着输入。清除搜索保留焦点，打开命中的文件夹可直接浏览其内容。 | 在真实组件窗口中模拟相邻篇读取失败并重试，使用原生 Enter、Esc 和键盘切换，验证标题、正文、焦点及持久化标签顺序。 |
| 产品 | 隐藏的目录曾影响下一次创建的位置。搜索现在列出命中文件夹并清理失效的目标。删除笔记采用统一确认框，显示篇名和附件数。文档首次批注有独立写作行。 | 实测筛选后立即创建、取消及确认删除、直接输入批注与返回原件；真实 Core 回读批注，单纯进入批注页再返回时版本号相同。 |
| 动效 | 读取等待复用宿主加载指示和减少动态效果设置。正文使用已有原生材质，避免在滚动的文字和画布上反复模糊。PDF 放大后翻页从新页左上角开始，保留阅读倍率。 | 窄窗双向滚动与翻页回归，检查快速缩放、切页后的最终像素及渲染取消。 |
| QA | 修正了粗斜体叠加、混合选区的标题和列表格式、已完成任务状态，以及重叠附件粘贴时失败详情被清掉的问题。补充了从键盘、鼠标到 Core 回读及原件下载的检查。 | 开发和生产阅读器各通过 25 个样本，其中包含 13 个实际由 Word、Excel、PowerPoint 生成的原件，覆盖 ODT、ODS、ODP、RTF 及宏格式容器。 |

生产桌面专项在独立资料库中通过 `node tools/checks/notebook-desktop.mjs --large`。覆盖建库与切换、目录及标签管理、写作与样式、查找替换、批注、附件、文件夹混合导入、Markdown/HTML 导出、带附件 ZIP 回读、并发编辑的版本选择、离线保存失败恢复、删除、插件启停，以及 5 MiB 长文末尾编辑回读。桌面截图及透明通道记录见 `.tmp/notebook-desktop/run-6wcTea/`，开发与生产阅读器明细见 `.tmp/notebook-reader-results/run-kHRb1z/`。真实云账号同步、实体输入法候选窗口和屏幕阅读器留待对应环境验收。

Windows 可见窗口实拍见 `.tmp/notebook-review/visible-notebook.png` 和 `.tmp/notebook-review/visible-office.png`。独立原生背景检查通过，结果见 `.tmp/notebook-review/os-native/os-backdrop-result.json`。通用桌面视觉回归在外观弹窗测试窗口变成隐藏状态时等待绘制超时；恢复该窗口后仍可复现，日志见 `.tmp/notebook-review/desktop-visual.log`。单独改变测试窗口背后色板的试验未测到采样点变化，不用它判断系统材质强度。

本轮 `npm test` 全量通过，含 Web 557 项、Desktop 240 项、Core Rust 949 项通过（14 项按仓库配置忽略），以及插件、契约、UI 与数据库检查。日志为 `.tmp/notebook-review/full-gate.log`。可见窗口截屏后的第二次生产桌面流程也通过，见 `.tmp/notebook-review/visible-reading.log`。
