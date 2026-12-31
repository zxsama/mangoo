import {
  Activity,
  Check,
  Copy,
  Database,
  FolderOpen,
  Gauge,
  Images,
  Keyboard,
  Library,
  Notepad,
  Palette,
  Pencil,
  RefreshCw,
  RotateCcw,
  ScrollText,
  Settings2,
  Square,
  Trash2
} from "../../design/icons";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode
} from "react";
import {
  copyText,
  deleteLibraryFile,
  getDesktopBridge,
  listLibraries,
  openNotificationsWindow,
  renameLibraryEntry,
  revealPath,
  setLibraryIcon,
  subscribeLibraryRegistry,
  switchLibrary,
  type MainWindowCloseAction
} from "../../core/desktop";
import type { LibrarySummary } from "../../core/libraryTypes";
import { prefersReducedMotion } from "../../core/motion";
import type {
  CoreDiagnosticsStatus,
  ThumbnailCacheActionFeedback,
  ThumbnailCacheManagerState
} from "../../core/useThumbnailCacheManager";
import type { LibraryState } from "../../core/useLibraryData";
import { DEFAULT_INTERFACE_STYLE, LiquidGlassButton, type InterfaceStyleController } from "../../design/liquid-glass";
import { ColorPicker } from "../../design/ColorPicker";
import { ParameterSlider } from "../../design/ParameterSlider";
import { SearchField } from "../../design/SearchField";
import { DisclosureSummary } from "../../design/SectionDisclosure";
import { SettingRow, SettingsSegmented, SettingsSwitch, useSettingsNavigation } from "../../design/SettingsControls";
import { useOverlayStack } from "../../design/overlays";
import { deriveThemeColorPalette } from "../../design/themeColors";
import { INTERFACE_COLOR_ROLES } from "./interfaceStyle";
import { thumbnailFailureLogIntentForLibrary } from "../notifications/notificationModel";
import { LibraryGlyph } from "../library/libraryGlyph";
import { LibraryAppearanceEditor } from "../library/LibraryAppearanceEditor";
import { reportAppearanceFailure } from "../library/libraryOperationError";
import { ManagedLibraryWizard } from "../library/ManagedLibraryWizard";
import { useHostCapability } from "../plugins/hostPlugins";
import { PluginContributionsSlot } from "../plugins/PluginContributionsSlot";
import { formatByteSize } from "../media-grid/fileFormat";
import {
  DEFAULT_LIBRARY_GRID_PREFERENCES,
  LIBRARY_GRID_PREFERENCE_LIMITS,
  type LibraryGridPreferences
} from "../media-grid/gridPreferences";
import {
  DEFAULT_PREVIEW_PREFERENCES,
  PREVIEW_PREFERENCE_LIMITS,
  type PreviewPreferences
} from "../preview/previewPreferences";
import {
  DOUBLE_PAGE_DIRECTIONS,
  PREVIEW_READING_MODES
} from "../preview/previewReadingMode";
import { PREVIEW_RENDER_FILTERS } from "../preview/previewRenderSettings";
import {
  DEFAULT_SHORTCUT_BINDINGS,
  formatShortcutDisplay,
  formatShortcutKey,
  normalizeShortcutEvent,
  useShortcutBindings,
  type ShortcutActionId
} from "../shortcuts/shortcutBindings";

import { DatabaseBackupSection } from "./DatabaseBackupSection";
import "./hostSettings.css";

const SHORTCUT_GROUPS = [
  "导航与视图",
  "目录操作",
  "预览与缩放",
  "媒体播放",
  "文件操作"
] as const;

type ShortcutGroup = (typeof SHORTCUT_GROUPS)[number];

const SHORTCUT_ACTIONS: Record<ShortcutActionId, { label: string; group: ShortcutGroup }> = {
  focusSearch: { label: "聚焦顶部搜索栏", group: "导航与视图" },
  quickSearch: { label: "全局快速搜索", group: "导航与视图" },
  closeOrReturn: { label: "关闭 / 返回", group: "导航与视图" },
  closeOrReturnSecondary: { label: "关闭 / 返回", group: "导航与视图" },
  toggleSidebars: { label: "切换左右侧栏", group: "导航与视图" },
  openSettings: { label: "打开偏好设置", group: "导航与视图" },
  expandFolderRecursive: { label: "递归展开当前文件夹", group: "目录操作" },
  collapseFolderRecursive: { label: "递归折叠当前文件夹", group: "目录操作" },
  navigateFolderBack: { label: "返回上一目录", group: "目录操作" },
  navigateFolderForward: { label: "前进下一目录", group: "目录操作" },
  toggleSubfolderContents: { label: "切换显示子文件夹内容", group: "目录操作" },
  previewPrevious: { label: "上一张预览", group: "预览与缩放" },
  previewNext: { label: "下一张预览", group: "预览与缩放" },
  zoomIn: { label: "放大预览", group: "预览与缩放" },
  zoomOut: { label: "缩小预览", group: "预览与缩放" },
  zoomReset: { label: "自适应窗口大小", group: "预览与缩放" },
  zoomActualSize: { label: "实际像素 1:1", group: "预览与缩放" },
  previewToggleScrubber: { label: "固定 / 取消固定底部浏览条", group: "预览与缩放" },
  videoTogglePlayback: { label: "播放 / 暂停（视频/动图）", group: "媒体播放" },
  videoToggleMute: { label: "静音 / 取消静音", group: "媒体播放" },
  videoToggleLoop: { label: "开关循环播放（视频/动图）", group: "媒体播放" },
  videoToggleFullscreen: { label: "切换视频全屏", group: "媒体播放" },
  previewPreviousFrame: { label: "上一帧（视频/动图）", group: "媒体播放" },
  previewNextFrame: { label: "下一帧（视频/动图）", group: "媒体播放" },
  renameSelected: { label: "重命名所选文件", group: "文件操作" },
  recycleDelete: { label: "移到回收站", group: "文件操作" },
  permanentDelete: { label: "永久删除", group: "文件操作" }
};

type ShortcutRowDescriptor =
  | {
      kind: "single";
      id: ShortcutActionId;
      label: string;
      group: ShortcutGroup;
    }
  | {
      kind: "pair";
      primaryId: ShortcutActionId;
      secondaryId: ShortcutActionId;
      label: string;
      description: string;
      group: ShortcutGroup;
    };

const SHORTCUT_ROWS: ReadonlyArray<ShortcutRowDescriptor> = [
  { kind: "single", id: "focusSearch", label: "聚焦顶部搜索栏", group: "导航与视图" },
  { kind: "single", id: "quickSearch", label: "全局快速搜索", group: "导航与视图" },
  {
    kind: "pair",
    primaryId: "closeOrReturn",
    secondaryId: "closeOrReturnSecondary",
    label: "关闭 / 返回",
    description: "主快捷键与备选快捷键均可退出预览或关闭浮层。",
    group: "导航与视图"
  },
  { kind: "single", id: "toggleSidebars", label: "切换左右侧栏", group: "导航与视图" },
  { kind: "single", id: "openSettings", label: "打开偏好设置", group: "导航与视图" },
  { kind: "single", id: "expandFolderRecursive", label: "递归展开当前文件夹", group: "目录操作" },
  { kind: "single", id: "collapseFolderRecursive", label: "递归折叠当前文件夹", group: "目录操作" },
  { kind: "single", id: "navigateFolderBack", label: "返回上一目录", group: "目录操作" },
  { kind: "single", id: "navigateFolderForward", label: "前进下一目录", group: "目录操作" },
  { kind: "single", id: "toggleSubfolderContents", label: "切换显示子文件夹内容", group: "目录操作" },
  { kind: "single", id: "previewPrevious", label: "上一张预览", group: "预览与缩放" },
  { kind: "single", id: "previewNext", label: "下一张预览", group: "预览与缩放" },
  { kind: "single", id: "zoomIn", label: "放大预览", group: "预览与缩放" },
  { kind: "single", id: "zoomOut", label: "缩小预览", group: "预览与缩放" },
  { kind: "single", id: "zoomReset", label: "自适应窗口大小", group: "预览与缩放" },
  { kind: "single", id: "zoomActualSize", label: "实际像素 1:1", group: "预览与缩放" },
  { kind: "single", id: "previewToggleScrubber", label: "固定 / 取消固定底部浏览条", group: "预览与缩放" },
  { kind: "single", id: "videoTogglePlayback", label: "播放 / 暂停（视频/动图）", group: "媒体播放" },
  { kind: "single", id: "videoToggleMute", label: "静音 / 取消静音", group: "媒体播放" },
  { kind: "single", id: "videoToggleLoop", label: "开关循环播放（视频/动图）", group: "媒体播放" },
  { kind: "single", id: "videoToggleFullscreen", label: "切换视频全屏", group: "媒体播放" },
  { kind: "single", id: "previewPreviousFrame", label: "上一帧（视频/动图）", group: "媒体播放" },
  { kind: "single", id: "previewNextFrame", label: "下一帧（视频/动图）", group: "媒体播放" },
  { kind: "single", id: "renameSelected", label: "重命名所选文件", group: "文件操作" },
  { kind: "single", id: "recycleDelete", label: "移到回收站", group: "文件操作" },
  { kind: "single", id: "permanentDelete", label: "永久删除", group: "文件操作" }
];

type SettingsLibraryAdapter = Pick<
  ThumbnailCacheManagerState,
  | "thumbnailCacheStats"
  | "thumbnailCacheStatsLibraryId"
  | "thumbnailCacheStatsLoading"
  | "thumbnailCacheActionBusy"
  | "diagnostics"
  | "diagnosticsProbed"
  | "refreshThumbnailCacheStats"
  | "generateAllThumbnailCache"
  | "retryThumbnailCacheFailures"
  | "clearThumbnailCache"
> & {
  thumbnailCacheStatsLibraryName?: string | null;
  thumbnailCacheActionFeedback?: ThumbnailCacheActionFeedback | null;
  diagnosticsLoading?: boolean;
  coreStatus?: CoreDiagnosticsStatus;
  rootsCount?: number | null;
  roots?: LibraryState["roots"];
  selectedFolderId?: number | null;
  generateCurrentFolderThumbnailCache?: () => Promise<void>;
  generateCurrentTreeThumbnailCache?: () => Promise<void>;
  cancelBulkThumbnailCache?: () => Promise<void>;
  probeDiagnostics?: () => Promise<void>;
};

interface SettingsPanelsProps {
  activeLibraryName?: string | null;
  gridPreferences: LibraryGridPreferences;
  interfaceStyle: InterfaceStyleController;
  library: SettingsLibraryAdapter;
  onGridPreferencesChange: (patch: Partial<LibraryGridPreferences>) => void;
  onPreviewPreferencesChange: (patch: Partial<PreviewPreferences>) => void;
  onShowChildFolderContentsChange?: (next: boolean) => void;
  previewPreferences: PreviewPreferences;
  showChildFolderContents?: boolean;
}

const TABS = [
  { id: "general", label: "常用", icon: Settings2 },
  { id: "libraries", label: "资源库", icon: Library },
  { id: "database", label: "数据库与备份", icon: Database },
  { id: "thumbnails", label: "缩略图", icon: Images },
  { id: "appearance", label: "外观", icon: Palette },
  { id: "shortcuts", label: "快捷键", icon: Keyboard },
  { id: "diagnostics", label: "诊断", icon: Gauge }
] as const;

const TABS_WITH_NOTEBOOK = [...TABS, { id: "notebook", label: "笔记", icon: Notepad }] as const;
type SectionId = (typeof TABS_WITH_NOTEBOOK)[number]["id"];
const NotebookSettings = lazy(() =>
  import("@mangoo/plugin-notebook/settings").then(({ NotebookSettings }) => ({
    default: NotebookSettings
  }))
);

interface SettingsSearchEntry {
  id: string;
  sectionId: SectionId;
  group: string;
  title: string;
  description: string;
  keywords: string;
  targetSelector?: string;
}

const STATIC_SEARCH_ENTRIES: ReadonlyArray<SettingsSearchEntry> = [
  {
    id: "general-close-action",
    sectionId: "general",
    group: "窗口与浏览默认",
    title: "关闭主窗口时",
    description: "退出程序或最小化到系统托盘",
    keywords: "窗口 托盘 tray exit minimize close",
    targetSelector: '[data-setting-id="main-window-close-action"]'
  },
  {
    id: "general-subfolder-contents",
    sectionId: "general",
    group: "窗口与浏览默认",
    title: "默认显示子文件夹内容",
    description: "选中文件夹时一并展示下级子文件夹中的媒体文件",
    keywords: "子文件夹 递归 subfolder descendants",
    targetSelector: '[data-setting-id="show-child-folder-contents"]'
  },
  {
    id: "general-reading-mode",
    sectionId: "general",
    group: "预览默认设置",
    title: "默认阅读模式",
    description: "单页模式、漫画上下滚动模式、双页左右翻页模式",
    keywords: "预览 阅读 单页 漫画 双页 manga single double-page",
    targetSelector: '[data-setting-id="preview-reading-mode"]'
  },
  {
    id: "general-double-page-direction",
    sectionId: "general",
    group: "预览默认设置",
    title: "双页翻页方向",
    description: "从左到右（书籍）或从右到左（日漫）",
    keywords: "双页 翻页 方向 日漫 rtl ltr",
    targetSelector: '[data-setting-id="preview-double-page-direction"]'
  },
  {
    id: "general-double-page-cover",
    sectionId: "general",
    group: "预览默认设置",
    title: "双页首页单独显示",
    description: "双页模式下将第一页作为封面单独呈现",
    keywords: "双页 封面 首页 cover solo",
    targetSelector: '[data-setting-id="preview-double-page-cover"]'
  },
  {
    id: "general-scrubber-enabled",
    sectionId: "general",
    group: "预览默认设置",
    title: "启用预览底部快速浏览条",
    description: "开启或关闭预览底部的快速浏览条",
    keywords: "预览 浏览条 快速浏览条 快速滑动条 开关 启用 scrubber enable toggle",
    targetSelector: '[data-setting-id="preview-scrubber-enabled"]'
  },
  {
    id: "general-scrubber-pinned",
    sectionId: "general",
    group: "预览默认设置",
    title: "固定预览底部浏览条",
    description: "预览时始终保持底部缩略图浏览条可见",
    keywords: "预览 浏览条 固定 scrubber pin",
    targetSelector: '[data-setting-id="preview-scrubber-pinned"]'
  },
  {
    id: "general-preserve-position",
    sectionId: "general",
    group: "预览默认设置",
    title: "切换图片保持位置",
    description: "切换上下张图片或拖动浏览条时按比例保持当前缩放与画面位置",
    keywords: "预览 保持位置 相对定位 缩放 对照 preserve position zoom pan",
    targetSelector: '[data-setting-id="preview-preserve-position"]'
  },
  {
    id: "general-render-filter",
    sectionId: "general",
    group: "预览默认设置",
    title: "默认缩放插值",
    description: "Lanczos3、漫画优化、双线性、最近邻",
    keywords: "缩放 插值 采样 清晰 锐化 lanczos manga bilinear nearest",
    targetSelector: '[data-setting-id="preview-render-filter"]'
  },
  {
    id: "general-preview-buffer",
    sectionId: "general",
    group: "性能与缓存",
    title: "预览缓冲区",
    description: "浏览时可在内存中保留的原图数据量",
    keywords: "内存 缓冲 原图 缓存 memory buffer preview mb",
    targetSelector: "#preview-buffer-limit"
  },
  {
    id: "general-thumbnail-ram-cache",
    sectionId: "general",
    group: "性能与缓存",
    title: "缩略图内存缓存",
    description: "本次会话内可在内存中保留的缩略图数据量",
    keywords: "内存 缩略图 缓存 会话 ram cache mb",
    targetSelector: "#thumbnail-cache-limit"
  },
  {
    id: "general-keep-acrylic",
    sectionId: "general",
    group: "性能与缓存",
    title: "失焦时保留背景磨砂",
    description: "窗口失焦时保持亚克力磨砂或切为纯色以降低开销",
    keywords: "性能 磨砂 亚克力 透明 失焦 acrylic backdrop",
    targetSelector: "#keep-acrylic-when-inactive"
  },
  {
    id: "libraries-manage",
    sectionId: "libraries",
    group: "资源库管理",
    title: "切换、重命名、创建与删除资源库",
    description: "管理本机已登记的资源库、图标和数据库路径",
    keywords: "资源库 切换 创建 删除 重命名 图标 library database",
    targetSelector: "#settings-libraries"
  },
  {
    id: "database-optimize",
    sectionId: "database",
    group: "数据库健康与优化",
    title: "优化数据库与回收空闲空间",
    description: "查看核心数据与可再生缓存占用，执行 WAL 截断、统计刷新与 VACUUM 空间回收",
    keywords: "数据库 优化 整理 空间 回收 vacuum wal sqlite optimize",
    targetSelector: '[data-setting-id="database-optimize"]'
  },
  {
    id: "database-core-backup",
    sectionId: "database",
    group: "核心内容滚动备份",
    title: "定时滚动备份核心内容",
    description: "按时间周期自动滚动备份标签、评分、备注与目录索引，支持保留份数、目录配置与安全恢复",
    keywords: "备份 滚动备份 定时 核心内容 恢复 快照 backup rolling restore snapshot",
    targetSelector: '[data-setting-id="core-backup-config"]'
  },
  {
    id: "thumbnails-mode",
    sectionId: "thumbnails",
    group: "持久化策略",
    title: "缩略图持久化模式",
    description: "浏览时入库、全库自动入库或仅会话内存缓存",
    keywords: "缩略图 入库 生成 模式 全库 内存 renderedOnly allPersist cacheOnly",
    targetSelector: '[data-setting-id="thumbnail-generation-mode"]'
  },
  {
    id: "thumbnails-auto-refresh",
    sectionId: "thumbnails",
    group: "持久化策略",
    title: "自动刷新过期缩略图",
    description: "源文件变更时在后台自动更新缩略图",
    keywords: "缩略图 自动 刷新 过期 stale auto refresh",
    targetSelector: "#persistent-thumbnail-auto-refresh"
  },
  {
    id: "thumbnails-status",
    sectionId: "thumbnails",
    group: "缩略图库状态",
    title: "持久化缩略图进度与体积统计",
    description: "查看已持久化数量、待生成、失败记录与占用空间",
    keywords: "缩略图 进度 统计 失败 数据库 体积 占用 stats failed",
    targetSelector: '[data-setting-id="thumbnail-cache-status"]'
  },
  {
    id: "thumbnails-actions",
    sectionId: "thumbnails",
    group: "缩略图库维护",
    title: "预生成全库、重试失败与清空缩略图库",
    description: "手动触发全库缩略图生成、停止后台任务或清空持久化库",
    keywords: "缩略图 生成 重试 清空 停止 维护 generate retry clear cancel",
    targetSelector: '[data-setting-id="thumbnail-cache-actions"]'
  },
  {
    id: "appearance-color",
    sectionId: "appearance",
    group: "颜色",
    title: "主题色、功能色与表面叠加色",
    description: "自定义主强调色、状态色与侧栏/中央/菜单表面叠加色调",
    keywords: "颜色 主题 强调色 叠加色 菜单叠加色 accent color palette menu",
    targetSelector: "#theme-accent-color"
  },
  {
    id: "appearance-grid",
    sectionId: "appearance",
    group: "网格",
    title: "缩略图间距、名称行高与子文件夹展开阴影",
    description: "调整媒体网格卡片间距、标题行高与子文件夹阴影",
    keywords: "网格 间距 行高 阴影 grid gap line height shadow",
    targetSelector: "#library-grid-gap"
  },
  {
    id: "appearance-radius",
    sectionId: "appearance",
    group: "圆角",
    title: "窗口、面板、控件与缩略图圆角",
    description: "调整各层级圆角半径",
    keywords: "圆角 radius corner window panel control",
    targetSelector: "#window-corner-radius"
  },
  {
    id: "appearance-materials",
    sectionId: "appearance",
    group: "材质与交互",
    title: "侧栏、中央与菜单材质、玻璃平滑度、指针高光与对话框材质",
    description: "调整侧栏/中央/菜单的透明度与描边、左右渐变与分割线渐变、抖动、背景渐变、指针光晕与对话框模糊",
    keywords: "材质 磨砂 透明 描边 菜单 菜单材质 渐变 左右 分割线 光晕 指针 对话框 模糊 gradient horizontal divider menu halo pointer blur",
    targetSelector: "#menu-opacity"
  },
  {
    id: "appearance-scrubber",
    sectionId: "appearance",
    group: "材质与交互",
    title: "快速浏览条视觉参数",
    description: "调整快速浏览条的毛玻璃磨砂、底层图像扭曲、光谱色散及律动参数",
    keywords: "快速浏览条 快速滑动条 浏览条 磨砂 扭曲 范围 色散 律动 幅度 速度 scrubber frost distort prism wave",
    targetSelector: "#scrubber-frost-strength"
  },
  {
    id: "diagnostics-core",
    sectionId: "diagnostics",
    group: "运行状态",
    title: "Core 服务状态、资源库概况与 FFmpeg 检测",
    description: "查看 Core 在线延迟、当前库根目录数及 FFmpeg 可用性",
    keywords: "诊断 core 服务 状态 延迟 ffmpeg 视频 健康 health",
    targetSelector: '[data-setting-id="diagnostics-status"]'
  },
  {
    id: "diagnostics-paths",
    sectionId: "diagnostics",
    group: "数据与目录路径",
    title: "数据库文件与插件目录路径",
    description: "一键复制路径、在资源管理器中显示及打开运行日志",
    keywords: "路径 数据库 插件 目录 日志 复制 资源管理器 path db plugins logs",
    targetSelector: '[data-setting-id="diagnostics-paths"]'
  }
];

export function SettingsPanels({
  activeLibraryName = null,
  gridPreferences,
  interfaceStyle,
  library,
  onGridPreferencesChange,
  onPreviewPreferencesChange,
  onShowChildFolderContentsChange,
  previewPreferences,
  showChildFolderContents = false
}: SettingsPanelsProps) {
  const notebookEnabled = useHostCapability("notebook.v1");
  const tabs = notebookEnabled ? TABS_WITH_NOTEBOOK : TABS;
  const sectionIds = useMemo(() => tabs.map(({ id }) => id), [tabs]);
  const { active, jumpTo, scrollRef } = useSettingsNavigation(sectionIds);
  const shortcutBindings = useShortcutBindings();
  const { onReset, bindings } = shortcutBindings;
  const [searchQuery, setSearchQuery] = useState("");
  const highlightTimerRef = useRef<number | null>(null);
  const highlightedElRef = useRef<HTMLElement | null>(null);

  const trimmedQuery = searchQuery.trim();

  const allSearchEntries = useMemo<SettingsSearchEntry[]>(() => {
    const shortcutEntries: SettingsSearchEntry[] = SHORTCUT_ROWS.map((row) => {
      if (row.kind === "pair") {
        const keys = `${formatShortcutDisplay(bindings[row.primaryId])} ${formatShortcutDisplay(bindings[row.secondaryId])}`;
        return {
          id: `shortcut-${row.primaryId}`,
          sectionId: "shortcuts",
          group: `快捷键 · ${row.group}`,
          title: row.label,
          description: `${row.description}（当前：${keys}）`,
          keywords: `快捷键 shortcut ${row.primaryId} ${row.secondaryId} ${bindings[row.primaryId]} ${bindings[row.secondaryId]} ${keys}`,
          targetSelector: `[data-shortcut-row="${row.primaryId}"]`
        };
      }
      const keyDisplay = formatShortcutDisplay(bindings[row.id]);
      return {
        id: `shortcut-${row.id}`,
        sectionId: "shortcuts",
        group: `快捷键 · ${row.group}`,
        title: row.label,
        description: `当前快捷键：${keyDisplay}`,
        keywords: `快捷键 shortcut ${row.id} ${bindings[row.id]} ${keyDisplay}`,
        targetSelector: `[data-shortcut-row="${row.id}"]`
      };
    });
    const notebookEntries: SettingsSearchEntry[] = notebookEnabled
      ? [
          {
            id: "notebook-settings",
            sectionId: "notebook",
            group: "笔记",
            title: "笔记插件设置",
            description: "配置笔记库存储与编辑器选项",
            keywords: "笔记 notebook plugin",
            targetSelector: "#settings-notebook"
          }
        ]
      : [];
    return [...STATIC_SEARCH_ENTRIES, ...shortcutEntries, ...notebookEntries];
  }, [bindings, notebookEnabled]);

  const matchedEntries = useMemo(() => {
    if (!trimmedQuery) return [];
    const tokens = trimmedQuery.toLowerCase().split(/\s+/).filter(Boolean);
    if (tokens.length === 0) return [];
    const tabLabelById = new Map<SectionId, string>(tabs.map((tab) => [tab.id, tab.label]));
    return allSearchEntries.filter((entry) => {
      const haystack = `${tabLabelById.get(entry.sectionId) ?? ""} ${entry.group} ${entry.title} ${entry.description} ${entry.keywords}`.toLowerCase();
      return tokens.every((token) => haystack.includes(token));
    });
  }, [allSearchEntries, tabs, trimmedQuery]);

  const matchCountBySection = useMemo(() => {
    const counts = new Map<SectionId, number>();
    for (const entry of matchedEntries) {
      counts.set(entry.sectionId, (counts.get(entry.sectionId) ?? 0) + 1);
    }
    return counts;
  }, [matchedEntries]);

  const groupedMatches = useMemo(() => {
    const tabMap = new Map<SectionId, { label: string; items: SettingsSearchEntry[] }>();
    for (const tab of tabs) {
      const items = matchedEntries.filter((entry) => entry.sectionId === tab.id);
      if (items.length > 0) {
        tabMap.set(tab.id, { label: tab.label, items });
      }
    }
    return [...tabMap.entries()];
  }, [matchedEntries, tabs]);

  const jumpToSearchResult = useCallback(
    (entry: SettingsSearchEntry) => {
      const scroller = scrollRef.current;
      jumpTo(entry.sectionId);
      if (!scroller || !entry.targetSelector) return;

      const target = scroller.querySelector<HTMLElement>(entry.targetSelector);
      if (!target) return;

      const parentDetails = target.closest("details");
      if (parentDetails && !parentDetails.open) {
        parentDetails.open = true;
      }

      const highlightTarget =
        target.closest<HTMLElement>(".settings-control-row") ??
        target.closest<HTMLElement>(".host-settings-group") ??
        target;

      window.requestAnimationFrame(() => {
        const top =
          highlightTarget.getBoundingClientRect().top -
          scroller.getBoundingClientRect().top +
          scroller.scrollTop -
          56;
        scroller.scrollTo({
          top: Math.max(0, top),
          behavior: prefersReducedMotion() ? "instant" : "smooth"
        });
        if (highlightedElRef.current) {
          highlightedElRef.current.removeAttribute("data-search-highlight");
        }
        highlightTarget.setAttribute("data-search-highlight", "true");
        highlightedElRef.current = highlightTarget;
        if (highlightTimerRef.current !== null) {
          window.clearTimeout(highlightTimerRef.current);
        }
        highlightTimerRef.current = window.setTimeout(() => {
          highlightTarget.removeAttribute("data-search-highlight");
          if (highlightedElRef.current === highlightTarget) {
            highlightedElRef.current = null;
          }
          highlightTimerRef.current = null;
        }, 1250);
      });
    },
    [jumpTo, scrollRef]
  );

  useEffect(() => {
    return () => {
      if (highlightTimerRef.current !== null) {
        window.clearTimeout(highlightTimerRef.current);
      }
    };
  }, []);

  const content: Record<SectionId, ReactNode> = {
    general: (
      <GeneralTab
        onNavigate={jumpTo}
        onPreviewPreferencesChange={onPreviewPreferencesChange}
        onShowChildFolderContentsChange={onShowChildFolderContentsChange}
        previewPreferences={previewPreferences}
        showChildFolderContents={showChildFolderContents}
      />
    ),
    libraries: <LibrariesTab />,
    database: <DatabaseBackupSection active={active === "database"} />,
    thumbnails: (
      <ThumbnailsTab
        current={active === "thumbnails"}
        library={library}
        onPreviewPreferencesChange={onPreviewPreferencesChange}
        previewPreferences={previewPreferences}
      />
    ),
    appearance: (
      <AppearanceTab
        gridPreferences={gridPreferences}
        interfaceStyle={interfaceStyle}
        onGridPreferencesChange={onGridPreferencesChange}
      />
    ),
    shortcuts: <ShortcutsTab shortcutBindings={shortcutBindings} />,
    diagnostics: <DiagnosticsTab activeLibraryName={activeLibraryName} library={library} />,
    notebook: (
      <Suspense fallback={<p role="status">正在载入笔记设置…</p>}>
        <NotebookSettings />
      </Suspense>
    )
  };

  return (
    <div aria-label="偏好设置" className="settings-layout-scroll host-settings" ref={scrollRef} role="region" tabIndex={0}>
      <div className="settings-layout-body host-settings-columns">
        <nav className="settings-layout-nav settings-dialog-nav" aria-label="设置分类">
          <div className="settings-nav-search">
            <SearchField
              ariaLabel="搜索设置项与快捷键"
              onChange={setSearchQuery}
              placeholder="搜索设置…"
              value={searchQuery}
            />
          </div>
          {tabs.map(({ id, label, icon: Icon }) => {
            const matchCount = matchCountBySection.get(id) ?? 0;
            const dimmed = Boolean(trimmedQuery) && matchCount === 0;
            return (
              <button
                aria-controls={`settings-${id}`}
                aria-current={active === id ? "location" : undefined}
                className="settings-layout-nav-item settings-dialog-nav-item"
                data-active={active === id}
                data-dimmed={dimmed ? "true" : undefined}
                key={id}
                onClick={() => jumpTo(id)}
                type="button"
              >
                <Icon aria-hidden="true" size={15} />
                <span>{label}</span>
                {trimmedQuery && matchCount > 0 ? (
                  <span className="settings-nav-match-count">{matchCount}</span>
                ) : null}
              </button>
            );
          })}
        </nav>
        <main className="settings-dialog-content settings-dialog-main">
          <div className="settings-layout-form host-settings-page">
            {trimmedQuery ? (
              <section aria-label="设置搜索结果" className="host-settings-search-results">
                <header className="host-settings-search-header">
                  <span>
                    {matchedEntries.length > 0
                      ? `找到 ${matchedEntries.length} 项与“${trimmedQuery}”相关的设置`
                      : `未找到与“${trimmedQuery}”匹配的设置项`}
                  </span>
                  <LiquidGlassButton onClick={() => setSearchQuery("")} type="button">
                    清空搜索
                  </LiquidGlassButton>
                </header>
                {groupedMatches.length > 0 ? (
                  <div className="host-settings-search-groups">
                    {groupedMatches.map(([sectionId, group]) => (
                      <div className="host-settings-search-group" key={sectionId}>
                        <div className="host-settings-search-group-title">{group.label}</div>
                        <div className="host-settings-search-list">
                          {group.items.map((entry) => (
                            <button
                              className="host-settings-search-item"
                              key={entry.id}
                              onClick={() => jumpToSearchResult(entry)}
                              type="button"
                            >
                              <span className="host-settings-search-item-main">
                                <span className="host-settings-search-item-title">{entry.title}</span>
                                <span className="host-settings-search-item-desc">{entry.description}</span>
                              </span>
                              <span className="host-settings-search-item-group">{entry.group}</span>
                            </button>
                          ))}
                        </div>
                      </div>
                    ))}
                  </div>
                ) : (
                  <p className="host-settings-search-empty">
                    可尝试搜索功能名称、中文关键词（如“磨砂”、“快捷键”、“双页”、“缩略图”）或按键名。
                  </p>
                )}
              </section>
            ) : null}

            {tabs.map(({ id, label, icon: Icon }) => (
              <section aria-labelledby={`settings-heading-${id}`} className="host-settings-category" data-section={id} id={`settings-${id}`} key={id}>
                <header className="host-settings-heading">
                  <h2 className="settings-control-heading" id={`settings-heading-${id}`}>
                    <Icon aria-hidden="true" size={14} /><span>{label}</span>
                  </h2>
                  {id === "appearance" && (
                    <LiquidGlassButton onClick={interfaceStyle.resetInterfaceStyle} type="button">恢复默认外观</LiquidGlassButton>
                  )}
                  {id === "shortcuts" && (
                    <LiquidGlassButton onClick={onReset} type="button">恢复默认快捷键</LiquidGlassButton>
                  )}
                </header>
                <div className="settings-control-rows host-settings-sheet">{content[id]}</div>
              </section>
            ))}
          </div>
        </main>
      </div>
    </div>
  );
}

function SettingsGroup({ title, children, className = "", collapsible = false, dataSettingId, groupRef }: {
  title?: string;
  children: ReactNode;
  className?: string;
  collapsible?: boolean;
  dataSettingId?: string;
  groupRef?: (element: HTMLElement | null) => void;
}) {
  const classes = `settings-control-section host-settings-group ${className}`.trimEnd();
  const body = <div className="settings-control-rows settings-group-body">{children}</div>;
  if (collapsible && title) {
    return (
      <details className={classes} data-setting-id={dataSettingId} ref={groupRef}>
        <DisclosureSummary label={title} />
        {body}
      </details>
    );
  }
  if (!title) return <div className={classes} data-setting-id={dataSettingId} ref={groupRef}>{body}</div>;
  return (
    <section className={classes} data-setting-id={dataSettingId} ref={groupRef}>
      <h3 className="settings-control-heading">{title}</h3>
      {body}
    </section>
  );
}

const mainWindowCloseOptions = [
  { value: "exit", label: "退出程序", title: "关闭主窗口时结束 Mangoo 及其后台核心进程。" },
  { value: "minimize-to-tray", label: "最小化到托盘", title: "关闭主窗口时隐藏到系统托盘，可随时从托盘恢复或退出。" }
] as const;

const compactReadingModeOptions = PREVIEW_READING_MODES.map((mode) => ({
  value: mode.value,
  label: mode.value === "single" ? "单页" : mode.value === "manga" ? "漫画滚动" : "双页翻页",
  title: mode.label
}));

const compactDoublePageDirectionOptions = DOUBLE_PAGE_DIRECTIONS.map((dir) => ({
  value: dir.value,
  label: dir.value === "ltr" ? "从左到右" : "从右到左",
  title: dir.label
}));

function MainWindowCloseSettingRow() {
  const desktop = getDesktopBridge();
  const [action, setAction] = useState<MainWindowCloseAction | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!desktop?.getMainWindowCloseAction) return;
    let cancelled = false;
    void desktop.getMainWindowCloseAction().then(
      (value) => { if (!cancelled) setAction(value); },
      () => { if (!cancelled) setError("无法读取主窗口关闭行为设置，请重新打开设置。"); }
    );
    return () => { cancelled = true; };
  }, [desktop]);

  if (!desktop?.getMainWindowCloseAction || !desktop.setMainWindowCloseAction) return null;
  const save = desktop.setMainWindowCloseAction;
  async function change(next: MainWindowCloseAction) {
    if (next === action) return;
    setSaving(true);
    setError("");
    try {
      await save(next);
      setAction(next);
    } catch {
      setError("无法保存主窗口关闭行为设置，请重试。");
    } finally {
      setSaving(false);
    }
  }

  const currentDescription =
    mainWindowCloseOptions.find((option) => option.value === (action ?? "exit"))?.title;

  return (
    <SettingRow
      title="关闭主窗口时"
      description={error ? <span role="alert">{error}</span> : currentDescription}
    >
      <div data-setting-id="main-window-close-action">
        <SettingsSegmented
          disabled={action === null || saving}
          label="关闭主窗口时的行为"
          onChange={change}
          options={mainWindowCloseOptions}
          value={action ?? "exit"}
        />
      </div>
    </SettingRow>
  );
}

function KeepAcrylicSettingRow() {
  const desktop = getDesktopBridge();
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!desktop?.getKeepAcrylicWhenInactive) return;
    let cancelled = false;
    void desktop.getKeepAcrylicWhenInactive().then(
      (value) => { if (!cancelled) setEnabled(value); },
      () => { if (!cancelled) setError("无法读取背景磨砂设置，请重新打开设置。"); }
    );
    return () => { cancelled = true; };
  }, [desktop]);

  if (!desktop?.getKeepAcrylicWhenInactive || !desktop.setKeepAcrylicWhenInactive) return null;
  const save = desktop.setKeepAcrylicWhenInactive;
  async function change(next: boolean) {
    setSaving(true);
    setError("");
    try {
      await save(next);
      setEnabled(next);
    } catch {
      setError("无法保存背景磨砂设置，请重试。");
    } finally {
      setSaving(false);
    }
  }

  const label = "失焦时保留背景磨砂";
  return (
    <SettingRow
      title={label}
      htmlFor="keep-acrylic-when-inactive"
      description={error ? <span role="alert">{error}</span> : "关闭后，主窗口和插件窗口失焦时改用纯色背景，重新聚焦时恢复磨砂。"}
    >
      <SettingsSwitch
        id="keep-acrylic-when-inactive"
        label={label}
        checked={enabled ?? true}
        disabled={enabled === null || saving}
        onChange={change}
      />
    </SettingRow>
  );
}

function GeneralTab({
  onNavigate,
  onPreviewPreferencesChange,
  onShowChildFolderContentsChange,
  previewPreferences,
  showChildFolderContents
}: {
  onNavigate: (id: SectionId) => void;
  onPreviewPreferencesChange: (patch: Partial<PreviewPreferences>) => void;
  onShowChildFolderContentsChange?: (next: boolean) => void;
  previewPreferences: PreviewPreferences;
  showChildFolderContents: boolean;
}) {
  return (
    <>
      <SettingsGroup title="窗口与浏览默认">
        <MainWindowCloseSettingRow />
        {onShowChildFolderContentsChange ? (
          <SettingRow
            title="默认显示子文件夹内容"
            htmlFor="show-child-folder-contents"
            description="开启后，选中任意文件夹时一并展示其下级子文件夹中的全部媒体文件。"
          >
            <div data-setting-id="show-child-folder-contents">
              <SettingsSwitch
                checked={showChildFolderContents}
                id="show-child-folder-contents"
                label="默认显示子文件夹内容"
                onChange={onShowChildFolderContentsChange}
              />
            </div>
          </SettingRow>
        ) : null}
      </SettingsGroup>

      <SettingsGroup title="预览默认设置">
        <SettingRow
          title="默认阅读模式"
          description="打开媒体预览时默认使用的阅读与排版方式。"
        >
          <div data-setting-id="preview-reading-mode">
            <SettingsSegmented
              label="默认阅读模式"
              onChange={(previewReadingMode) => onPreviewPreferencesChange({ previewReadingMode })}
              options={compactReadingModeOptions}
              value={previewPreferences.previewReadingMode}
            />
          </div>
        </SettingRow>
        <SettingRow
          title="双页翻页方向"
          description="双页模式下左右两页的排版顺序（普通书籍从左到右，日漫从右到左）。"
        >
          <div data-setting-id="preview-double-page-direction">
            <SettingsSegmented
              label="双页翻页方向"
              onChange={(previewDoublePageDirection) =>
                onPreviewPreferencesChange({ previewDoublePageDirection })
              }
              options={compactDoublePageDirectionOptions}
              value={previewPreferences.previewDoublePageDirection}
            />
          </div>
        </SettingRow>
        <SettingRow
          title="双页首页单独显示"
          htmlFor="preview-double-page-cover"
          description="双页模式下将第一页作为封面单页展示，从第二页起两两配对。"
        >
          <div data-setting-id="preview-double-page-cover">
            <SettingsSwitch
              checked={previewPreferences.previewDoublePageCoverSolo}
              id="preview-double-page-cover"
              label="双页首页单独显示"
              onChange={(previewDoublePageCoverSolo) =>
                onPreviewPreferencesChange({ previewDoublePageCoverSolo })
              }
            />
          </div>
        </SettingRow>
        <SettingRow
          title="启用预览底部快速浏览条"
          htmlFor="preview-scrubber-enabled"
          description="开启后，预览底部支持悬停呼出快速浏览条以预览缩略图并快速切换媒体。"
        >
          <div data-setting-id="preview-scrubber-enabled">
            <SettingsSwitch
              checked={previewPreferences.previewScrubberEnabled}
              id="preview-scrubber-enabled"
              label="启用预览底部快速浏览条"
              onChange={(previewScrubberEnabled) =>
                onPreviewPreferencesChange({ previewScrubberEnabled })
              }
            />
          </div>
        </SettingRow>
        <SettingRow
          title="固定预览底部浏览条"
          htmlFor="preview-scrubber-pinned"
          description="开启后，预览底部的快速切换缩略图条始终显示，不再自动隐藏。"
        >
          <div data-setting-id="preview-scrubber-pinned">
            <SettingsSwitch
              checked={previewPreferences.previewScrubberPinned}
              disabled={!previewPreferences.previewScrubberEnabled}
              id="preview-scrubber-pinned"
              label="固定预览底部浏览条"
              onChange={(previewScrubberPinned) =>
                onPreviewPreferencesChange({ previewScrubberPinned })
              }
            />
          </div>
        </SettingRow>
        <SettingRow
          title="切换图片保持位置"
          htmlFor="preview-preserve-position"
          description="开启后，切换上下张图片或拖动快速浏览条时按比例保持当前缩放与画面位置，方便对照。"
        >
          <div data-setting-id="preview-preserve-position">
            <SettingsSwitch
              checked={previewPreferences.previewPreservePosition}
              id="preview-preserve-position"
              label="切换图片保持位置"
              onChange={(previewPreservePosition) =>
                onPreviewPreferencesChange({ previewPreservePosition })
              }
            />
          </div>
        </SettingRow>
        <SettingRow
          title="默认缩放插值"
          description="预览缩放图片时使用的采样算法；Lanczos3 与漫画优化由 GPU 着色器加速。"
        >
          <div data-setting-id="preview-render-filter">
            <SettingsSegmented
              label="默认缩放插值"
              onChange={(previewRenderFilter) => onPreviewPreferencesChange({ previewRenderFilter })}
              options={PREVIEW_RENDER_FILTERS}
              value={previewPreferences.previewRenderFilter}
            />
          </div>
        </SettingRow>
      </SettingsGroup>

      <SettingsGroup className="host-settings-parameters" title="性能与浏览缓存">
        <StyleSlider
          id="preview-buffer-limit"
          label="预览缓冲区"
          description="浏览原图时可在会话内存中保留的解码数据上限。"
          max={PREVIEW_PREFERENCE_LIMITS.previewBufferLimitMb.max}
          min={PREVIEW_PREFERENCE_LIMITS.previewBufferLimitMb.min}
          onChange={(previewBufferLimitMb) => onPreviewPreferencesChange({ previewBufferLimitMb })}
          step={PREVIEW_PREFERENCE_LIMITS.previewBufferLimitMb.step}
          unit="MB"
          resetValue={DEFAULT_PREVIEW_PREFERENCES.previewBufferLimitMb}
          value={previewPreferences.previewBufferLimitMb}
        />
        <StyleSlider
          id="thumbnail-cache-limit"
          label="缩略图缓存"
          description="本次会话内保留在内存中的缩略图上限（关闭应用后释放，区别于磁盘持久化缩略图库）。"
          max={PREVIEW_PREFERENCE_LIMITS.thumbnailCacheLimitMb.max}
          min={PREVIEW_PREFERENCE_LIMITS.thumbnailCacheLimitMb.min}
          onChange={(thumbnailCacheLimitMb) => onPreviewPreferencesChange({ thumbnailCacheLimitMb })}
          step={PREVIEW_PREFERENCE_LIMITS.thumbnailCacheLimitMb.step}
          unit="MB"
          resetValue={DEFAULT_PREVIEW_PREFERENCES.thumbnailCacheLimitMb}
          value={previewPreferences.thumbnailCacheLimitMb}
        />
        <KeepAcrylicSettingRow />
      </SettingsGroup>

      <div className="host-settings-jumps" role="group" aria-label="常用操作">
        <span>快速前往</span>
        <div className="settings-action-row">
          <button onClick={() => onNavigate("libraries")} type="button"><Library aria-hidden="true" size={15} /><span data-button-content>管理资源库</span></button>
          <button onClick={() => onNavigate("thumbnails")} type="button"><Images aria-hidden="true" size={15} /><span data-button-content>缩略图库管理</span></button>
          <button onClick={() => onNavigate("appearance")} type="button"><Palette aria-hidden="true" size={15} /><span data-button-content>调整外观</span></button>
          <button onClick={() => onNavigate("shortcuts")} type="button"><Keyboard aria-hidden="true" size={15} /><span data-button-content>自定义快捷键</span></button>
        </div>
      </div>
    </>
  );
}

// ---- Thumbnails tab: persistent SQLite thumbnail cache ---------------------

const thumbnailModes = [
  {
    value: "renderedOnly",
    label: "浏览时入库",
    title: "默认仅已刷新缩略图入库，跳过尚未浏览的媒体，兼顾打开速度与磁盘占用。"
  },
  {
    value: "allPersist",
    label: "全库自动入库",
    title: "打开资源库后自动后台生成全部缩略图并写入数据库，优先响应当前浏览内容。"
  },
  {
    value: "cacheOnly",
    label: "仅内存缓存",
    title: "只缓存不入库，仅保留在本次会话内存中，关闭应用后释放。"
  }
] as const;

function ThumbnailsTab({
  current,
  library,
  onPreviewPreferencesChange,
  previewPreferences
}: {
  current: boolean;
  library: SettingsLibraryAdapter;
  onPreviewPreferencesChange: (patch: Partial<PreviewPreferences>) => void;
  previewPreferences: PreviewPreferences;
}) {
  const stats = library.thumbnailCacheStats;
  const busy = library.thumbnailCacheActionBusy;
  const activeBulk = stats?.activeBulkTaskCount ?? 0;
  const refreshThumbnailCacheStats = library.refreshThumbnailCacheStats;
  const statsPollActive = activeBulk > 0 || busy;
  const [statsGroup, setStatsGroup] = useState<HTMLElement | null>(null);
  const [statsVisible, setStatsVisible] = useState(false);
  const [confirmingClear, setConfirmingClear] = useState(false);

  useEffect(() => {
    if (!statsGroup) return;
    const observer = new IntersectionObserver(([entry]) => setStatsVisible(entry.isIntersecting));
    observer.observe(statsGroup);
    return () => observer.disconnect();
  }, [statsGroup]);

  useEffect(() => {
    if (!confirmingClear) return;
    const timer = window.setTimeout(() => setConfirmingClear(false), 4500);
    return () => window.clearTimeout(timer);
  }, [confirmingClear]);

  const pollStats = current || statsVisible;
  useEffect(() => {
    if (!pollStats) return;
    void refreshThumbnailCacheStats();
    const interval = window.setInterval(
      () => {
        void refreshThumbnailCacheStats();
      },
      statsPollActive ? 8000 : 20000
    );
    return () => window.clearInterval(interval);
  }, [pollStats, refreshThumbnailCacheStats, statsPollActive]);

  const cached = stats?.cachedCount ?? 0;
  const remaining = stats ? stats.missingCount + stats.staleCount : 0;
  const failed = stats?.failedCount ?? 0;
  const total = cached + remaining + failed;
  const rawPercent = total > 0 ? Math.round((cached / total) * 100) : 0;
  const percent = failed > 0 && rawPercent >= 100 ? 99 : Math.min(100, rawPercent);
  const failedBarPercent = total > 0 && failed > 0 ? Math.max(1.5, Math.min(100 - percent, (failed / total) * 100)) : 0;

  let progressCaption = "正在读取当前资源库的持久化缩略图统计…";
  if (activeBulk > 0) {
    progressCaption = `后台生成进行中 · ${activeBulk.toLocaleString()} 个活动任务${remaining > 0 ? `，剩余 ${remaining.toLocaleString()} 项` : ""}`;
  } else if (remaining > 0 && failed > 0) {
    progressCaption = `待生成或过期 ${remaining.toLocaleString()} 项，另有 ${failed.toLocaleString()} 项生成失败`;
  } else if (remaining > 0) {
    progressCaption = `尚有 ${remaining.toLocaleString()} 项待生成或已过期`;
  } else if (failed > 0) {
    progressCaption = `其余项目已入库，有 ${failed.toLocaleString()} 项生成失败（点击下方失败数可查看详情）`;
  } else if (stats) {
    progressCaption = total > 0 ? "全部媒体缩略图已持久化就绪" : "当前资源库暂无可生成缩略图的媒体";
  }

  const generationMode = previewPreferences.thumbnailGenerationMode;

  const openFailureLogs = useCallback(() => {
    void library
      .refreshThumbnailCacheStats({
        requireNotificationPersistence: true
      })
      .then((freshStats) => {
        if (!freshStats) return;
        const intent = thumbnailFailureLogIntentForLibrary(
          library.thumbnailCacheStatsLibraryId,
          freshStats.failedCount,
          freshStats.failureDetails.length,
          freshStats.failureDetailsTruncated
        );
        if (intent) void openNotificationsWindow(intent);
      });
  }, [library]);

  return (
    <>
      <SettingsGroup title="持久化策略">
        <SettingRow
          title="持久化模式"
          description={thumbnailModes.find((mode) => mode.value === generationMode)?.title}
        >
          <div data-setting-id="thumbnail-generation-mode">
            <SettingsSegmented
              label="持久化缩略图模式"
              onChange={(thumbnailGenerationMode) =>
                onPreviewPreferencesChange({ thumbnailGenerationMode })
              }
              options={thumbnailModes}
              value={generationMode}
            />
          </div>
        </SettingRow>
        <SettingRow
          title="自动刷新过期缩略图"
          htmlFor="persistent-thumbnail-auto-refresh"
          description="检测到源文件修改时间或体积变化时，在后台自动重新生成缩略图并覆盖旧记录。"
        >
          <SettingsSwitch
            checked={previewPreferences.persistentThumbnailCacheAutoRefresh}
            id="persistent-thumbnail-auto-refresh"
            label="自动刷新过期缩略图"
            onChange={(persistentThumbnailCacheAutoRefresh) =>
              onPreviewPreferencesChange({ persistentThumbnailCacheAutoRefresh })
            }
          />
        </SettingRow>
      </SettingsGroup>

      <SettingsGroup
        className="host-settings-cache"
        dataSettingId="thumbnail-cache-status"
        groupRef={setStatsGroup}
        title="持久化缩略图生成状况"
      >
        <div className="host-settings-cache-status">
          <div className="settings-progress">
            <div className="settings-progress-head">
              <span className="settings-progress-label">
                已持久化 {cached.toLocaleString()} / {total.toLocaleString()}
                {failed > 0 ? `（含 ${failed.toLocaleString()} 项失败）` : ""}
              </span>
              <span className="settings-progress-percent">{percent}%</span>
            </div>
            <div
              aria-label="持久化缩略图完成进度"
              aria-valuemax={100}
              aria-valuemin={0}
              aria-valuenow={percent}
              className="settings-progress-track"
              role="progressbar"
            >
              <div className="settings-progress-fill" style={{ width: `${percent}%` }} />
              {failedBarPercent > 0 ? (
                <div
                  className="settings-progress-fill-failed"
                  style={{ left: `${percent}%`, width: `${failedBarPercent}%` }}
                />
              ) : null}
            </div>
            <div className="settings-progress-caption">{progressCaption}</div>
          </div>
          <LiquidGlassButton
            disabled={library.thumbnailCacheStatsLoading}
            onClick={() => void library.refreshThumbnailCacheStats()}
            type="button"
          >
            <RefreshCw aria-hidden="true" className={library.thumbnailCacheStatsLoading ? "spin" : undefined} size={13} />
            <span>{library.thumbnailCacheStatsLoading ? "刷新中…" : "刷新统计"}</span>
          </LiquidGlassButton>
        </div>
        <dl className="settings-stat-grid">
          <StatCell label="已持久化" value={stats ? cached.toLocaleString() : "-"} />
          <StatCell label="待生成 / 过期" value={stats ? remaining.toLocaleString() : "-"} />
          <StatCell
            label="失败"
            onActivate={failed > 0 ? openFailureLogs : undefined}
            tone={failed > 0 ? "danger" : undefined}
            value={stats ? failed.toLocaleString() : "-"}
          />
          <StatCell label="后台任务" value={stats ? activeBulk.toLocaleString() : "-"} />
          <StatCell
            label="缩略图库体积"
            value={stats ? formatByteSize(stats.totalBlobBytes) : "-"}
          />
        </dl>
      </SettingsGroup>

      <SettingsGroup
        className="host-settings-actions"
        dataSettingId="thumbnail-cache-actions"
        title="缩略图库维护"
      >
        {library.generateCurrentFolderThumbnailCache && library.generateCurrentTreeThumbnailCache ? (
          <SettingRow
            title="按当前目录生成"
            description={library.selectedFolderId === null ? "选择文件夹后可按目录生成。" : undefined}
          >
            <LiquidGlassButton
              disabled={library.selectedFolderId === null || busy}
              onClick={() => void library.generateCurrentFolderThumbnailCache?.()}
              type="button"
            >
              生成当前文件夹
            </LiquidGlassButton>
            <LiquidGlassButton
              disabled={library.selectedFolderId === null || busy}
              onClick={() => void library.generateCurrentTreeThumbnailCache?.()}
              type="button"
            >
              生成当前目录树
            </LiquidGlassButton>
          </SettingRow>
        ) : null}
        <SettingRow
          title="全库生成与修复"
          description="对当前活动资源库中的所有媒体执行后台缩略图预生成，或仅重试失败与过期项目。"
        >
          <LiquidGlassButton
            disabled={busy}
            onClick={() => void library.generateAllThumbnailCache()}
            tone="primary"
            type="button"
          >
            {busy ? "生成中…" : "生成全部缩略图"}
          </LiquidGlassButton>
          <LiquidGlassButton
            disabled={busy}
            onClick={() => void library.retryThumbnailCacheFailures()}
            type="button"
          >
            重试失败与过期项
          </LiquidGlassButton>
          {(activeBulk > 0 || busy) && library.cancelBulkThumbnailCache ? (
            <LiquidGlassButton
              onClick={() => void library.cancelBulkThumbnailCache?.()}
              type="button"
            >
              <Square aria-hidden="true" size={12} />
              <span>停止后台任务</span>
            </LiquidGlassButton>
          ) : null}
        </SettingRow>
        <SettingRow
          title="清理持久化库"
          description="移除资源库数据库中已存储的全部缩略图数据，不影响原始媒体文件与本次会话内存缓存。"
        >
          {confirmingClear ? (
            <div className="host-settings-inline-confirm" role="alert">
              <span className="host-settings-inline-confirm-text">确认清空？</span>
              <LiquidGlassButton
                disabled={busy}
                onClick={() => {
                  setConfirmingClear(false);
                  void library.clearThumbnailCache();
                }}
                tone="danger"
                type="button"
              >
                <Trash2 aria-hidden="true" size={13} />
                <span>确认清空</span>
              </LiquidGlassButton>
              <LiquidGlassButton
                disabled={busy}
                onClick={() => setConfirmingClear(false)}
                type="button"
              >
                取消
              </LiquidGlassButton>
            </div>
          ) : (
            <LiquidGlassButton
              disabled={busy}
              onClick={() => setConfirmingClear(true)}
              tone="danger"
              type="button"
            >
              <Trash2 aria-hidden="true" size={13} />
              <span>清空持久缓存</span>
            </LiquidGlassButton>
          )}
        </SettingRow>
        {library.thumbnailCacheActionFeedback ? (
          <div
            className="host-settings-action-feedback"
            data-tone={library.thumbnailCacheActionFeedback.tone}
            role="status"
          >
            {library.thumbnailCacheActionFeedback.message}
          </div>
        ) : null}
      </SettingsGroup>
    </>
  );
}

function StatCell({
  label,
  onActivate,
  tone,
  value
}: {
  label: string;
  onActivate?: () => void;
  tone?: "danger";
  value: string;
}) {
  return (
    <div className="settings-stat-cell" data-tone={tone}>
      <dt>{label}</dt>
      <dd>
        {onActivate ? (
          <LiquidGlassButton aria-label={`查看 ${value} 项失败记录`} onClick={onActivate} tone={tone} type="button">
            {value}
          </LiquidGlassButton>
        ) : value}
      </dd>
    </div>
  );
}

// ---- Appearance tab: liquid-glass interface style --------------------------

function AppearanceTab({
  interfaceStyle,
  gridPreferences,
  onGridPreferencesChange
}: {
  interfaceStyle: InterfaceStyleController;
  gridPreferences: LibraryGridPreferences;
  onGridPreferencesChange: (patch: Partial<LibraryGridPreferences>) => void;
}) {
  const { limits, value, setInterfaceStyle, previewInterfaceColor } = interfaceStyle;
  const derivedPalette = useMemo(
    () => deriveThemeColorPalette(value.accentColor, value.centerOverlayColor),
    [value.accentColor, value.centerOverlayColor]
  );
  const derivedSwatches = [
    { label: "主强调", color: derivedPalette.accent.foreground },
    { label: "信息", color: derivedPalette.info },
    { label: "文字高光", color: derivedPalette.textHighlight },
    { label: "浮层衬底", color: derivedPalette.surfaceElevated },
    { label: "文档底色", color: derivedPalette.docBackground }
  ];
  return (
    <>
      <SettingsGroup title="颜色">
        <ColorField
          id="theme-accent-color"
          label="主题色"
          description="主色调与同色系衍生色（选中、焦点、信息提示、文字高光、主光泽与深色文档衬底）均由此色自动计算。"
          onChange={(accentColor) => setInterfaceStyle({ accentColor })}
          onPreview={(color) => previewInterfaceColor("accentColor", color)}
          resetValue={DEFAULT_INTERFACE_STYLE.accentColor}
          value={value.accentColor}
        />
        <div className="settings-control-row host-settings-derived-row" aria-label="同色系自动派生颜色">
          <div className="settings-control-copy">
            <span className="settings-control-label">同色系派生</span>
            <p className="settings-control-description">跟随主题色自动调整明暗与饱和度，无需逐项维护。</p>
          </div>
          <div className="host-settings-derived-swatches">
            {derivedSwatches.map(({ label, color }) => (
              <span className="host-settings-derived-swatch" key={label} title={`${label} ${color.toUpperCase()}`}>
                <i style={{ backgroundColor: color }} aria-hidden="true" />
                <span>{label}</span>
              </span>
            ))}
          </div>
        </div>
        <details className="settings-control-group host-settings-role-colors">
          <DisclosureSummary label="独立功能色" />
          <div className="host-settings-palette">
            {INTERFACE_COLOR_ROLES.map(({ role, label, defaultColor }) => (
              <ColorField
                key={role}
                id={`theme-role-${role}`}
                label={label}
                onChange={(color) => setInterfaceStyle({ roleColors: { [role]: color } })}
                onPreview={(color) => previewInterfaceColor(role, color)}
                resetValue={defaultColor}
                value={value.roleColors[role]}
              />
            ))}
          </div>
        </details>
        <details className="settings-control-group host-settings-role-colors">
          <DisclosureSummary label="表面叠加色" />
          <div className="host-settings-palette">
            <ColorField
              id="side-overlay-color"
              label="侧栏叠加色"
              onChange={(sideOverlayColor) => setInterfaceStyle({ sideOverlayColor })}
              onPreview={(color) => previewInterfaceColor("sideOverlayColor", color)}
              resetValue={DEFAULT_INTERFACE_STYLE.sideOverlayColor}
              value={value.sideOverlayColor}
            />
            <ColorField
              id="center-overlay-color"
              label="中央工作区叠加色"
              onChange={(centerOverlayColor) => setInterfaceStyle({ centerOverlayColor })}
              onPreview={(color) => previewInterfaceColor("centerOverlayColor", color)}
              resetValue={DEFAULT_INTERFACE_STYLE.centerOverlayColor}
              value={value.centerOverlayColor}
            />
            <ColorField
              id="menu-overlay-color"
              label="菜单叠加色"
              onChange={(menuOverlayColor) => setInterfaceStyle({ menuOverlayColor })}
              onPreview={(color) => previewInterfaceColor("menuOverlayColor", color)}
              resetValue={DEFAULT_INTERFACE_STYLE.menuOverlayColor}
              value={value.menuOverlayColor}
            />
          </div>
        </details>
      </SettingsGroup>
      <SettingsGroup className="host-settings-parameters" title="网格">
        <StyleSlider
          description="相邻文件与文件夹卡片之间的水平及垂直留白。"
          id="library-grid-gap"
          label="缩略图间距"
          max={LIBRARY_GRID_PREFERENCE_LIMITS.tileGap.max}
          min={LIBRARY_GRID_PREFERENCE_LIMITS.tileGap.min}
          onChange={(tileGap) => onGridPreferencesChange({ tileGap })}
          step={LIBRARY_GRID_PREFERENCE_LIMITS.tileGap.step}
          unit="px"
          resetValue={DEFAULT_LIBRARY_GRID_PREFERENCES.tileGap}
          value={gridPreferences.tileGap}
        />
        <StyleSlider
          description="缩略图底部到标题文字顶部之间的垂直间距。"
          id="library-grid-label-gap"
          label="名称与缩略图间距"
          max={LIBRARY_GRID_PREFERENCE_LIMITS.labelGap.max}
          min={LIBRARY_GRID_PREFERENCE_LIMITS.labelGap.min}
          onChange={(labelGap) => onGridPreferencesChange({ labelGap })}
          step={LIBRARY_GRID_PREFERENCE_LIMITS.labelGap.step}
          unit="px"
          resetValue={DEFAULT_LIBRARY_GRID_PREFERENCES.labelGap}
          value={gridPreferences.labelGap}
        />
        <StyleSlider
          description="双行标题文字的行高，确保上下两行不重叠且完整保留字母下伸部分。"
          id="library-grid-label-line-height"
          label="名称行高"
          max={LIBRARY_GRID_PREFERENCE_LIMITS.labelLineHeight.max}
          min={LIBRARY_GRID_PREFERENCE_LIMITS.labelLineHeight.min}
          onChange={(labelLineHeight) => onGridPreferencesChange({ labelLineHeight })}
          step={LIBRARY_GRID_PREFERENCE_LIMITS.labelLineHeight.step}
          unit="px"
          resetValue={DEFAULT_LIBRARY_GRID_PREFERENCES.labelLineHeight}
          value={gridPreferences.labelLineHeight}
        />
        <StyleSlider
          description="展开子文件夹层级区域时的左右边缘渐变阴影深度。"
          id="library-folder-edge-shadow-alpha"
          label="子文件夹展开阴影"
          max={LIBRARY_GRID_PREFERENCE_LIMITS.folderEdgeShadowAlpha.max}
          min={LIBRARY_GRID_PREFERENCE_LIMITS.folderEdgeShadowAlpha.min}
          onChange={(folderEdgeShadowAlpha) => onGridPreferencesChange({ folderEdgeShadowAlpha })}
          step={LIBRARY_GRID_PREFERENCE_LIMITS.folderEdgeShadowAlpha.step}
          unit="%"
          resetValue={DEFAULT_LIBRARY_GRID_PREFERENCES.folderEdgeShadowAlpha}
          value={gridPreferences.folderEdgeShadowAlpha}
        />
      </SettingsGroup>
      <SettingsGroup className="host-settings-parameters" title="圆角">
        <StyleSlider
          id="window-corner-radius"
          label="窗口圆角"
          max={limits.windowCornerRadius.max}
          min={limits.windowCornerRadius.min}
          onChange={(windowCornerRadius) => setInterfaceStyle({ windowCornerRadius })}
          step={limits.windowCornerRadius.step}
          unit="px"
          resetValue={DEFAULT_INTERFACE_STYLE.windowCornerRadius}
          value={value.windowCornerRadius}
        />
        <StyleSlider
          id="panel-corner-radius"
          label="面板与浮层圆角"
          max={limits.panelCornerRadius.max}
          min={limits.panelCornerRadius.min}
          onChange={(panelCornerRadius) => setInterfaceStyle({ panelCornerRadius })}
          step={limits.panelCornerRadius.step}
          unit="px"
          resetValue={DEFAULT_INTERFACE_STYLE.panelCornerRadius}
          value={value.panelCornerRadius}
        />
        <StyleSlider
          id="control-corner-radius"
          label="控件与按钮圆角"
          max={limits.controlCornerRadius.max}
          min={limits.controlCornerRadius.min}
          onChange={(controlCornerRadius) => setInterfaceStyle({ controlCornerRadius })}
          step={limits.controlCornerRadius.step}
          unit="px"
          resetValue={DEFAULT_INTERFACE_STYLE.controlCornerRadius}
          value={value.controlCornerRadius}
        />
        <StyleSlider
          id="content-corner-radius"
          label="缩略图与卡片圆角"
          max={limits.contentCornerRadius.max}
          min={limits.contentCornerRadius.min}
          onChange={(contentCornerRadius) => setInterfaceStyle({ contentCornerRadius })}
          step={limits.contentCornerRadius.step}
          unit="px"
          resetValue={DEFAULT_INTERFACE_STYLE.contentCornerRadius}
          value={value.contentCornerRadius}
        />
        <StyleSlider
          id="compact-corner-radius"
          label="标签与微件圆角"
          max={limits.compactCornerRadius.max}
          min={limits.compactCornerRadius.min}
          onChange={(compactCornerRadius) => setInterfaceStyle({ compactCornerRadius })}
          step={limits.compactCornerRadius.step}
          unit="px"
          resetValue={DEFAULT_INTERFACE_STYLE.compactCornerRadius}
          value={value.compactCornerRadius}
        />
      </SettingsGroup>
      <div className="host-settings-materials">
        <h3>材质与交互</h3>
        <SettingsGroup className="host-settings-parameters" title="侧栏材质" collapsible>
          <StyleSlider id="side-opacity" label="叠加不透明度" max={limits.sideOpacity.max} min={limits.sideOpacity.min} onChange={(sideOpacity) => setInterfaceStyle({ sideOpacity })} step={limits.sideOpacity.step} resetValue={DEFAULT_INTERFACE_STYLE.sideOpacity} value={value.sideOpacity} />
          <StyleSlider id="side-stroke-opacity" label="描边不透明度" max={limits.sideStrokeOpacity.max} min={limits.sideStrokeOpacity.min} onChange={(sideStrokeOpacity) => setInterfaceStyle({ sideStrokeOpacity })} step={limits.sideStrokeOpacity.step} resetValue={DEFAULT_INTERFACE_STYLE.sideStrokeOpacity} value={value.sideStrokeOpacity} />
        </SettingsGroup>
        <SettingsGroup className="host-settings-parameters" title="中央工作区材质" collapsible>
          <StyleSlider id="center-opacity" label="叠加不透明度" max={limits.centerOpacity.max} min={limits.centerOpacity.min} onChange={(centerOpacity) => setInterfaceStyle({ centerOpacity })} step={limits.centerOpacity.step} resetValue={DEFAULT_INTERFACE_STYLE.centerOpacity} value={value.centerOpacity} />
          <StyleSlider id="center-stroke-opacity" label="描边不透明度" max={limits.centerStrokeOpacity.max} min={limits.centerStrokeOpacity.min} onChange={(centerStrokeOpacity) => setInterfaceStyle({ centerStrokeOpacity })} step={limits.centerStrokeOpacity.step} resetValue={DEFAULT_INTERFACE_STYLE.centerStrokeOpacity} value={value.centerStrokeOpacity} />
        </SettingsGroup>
        <SettingsGroup className="host-settings-parameters" title="菜单材质" collapsible>
          <StyleSlider id="menu-opacity" label="叠加不透明度" max={limits.menuOpacity.max} min={limits.menuOpacity.min} onChange={(menuOpacity) => setInterfaceStyle({ menuOpacity })} step={limits.menuOpacity.step} resetValue={DEFAULT_INTERFACE_STYLE.menuOpacity} value={value.menuOpacity} />
          <StyleSlider id="menu-stroke-opacity" label="描边不透明度" max={limits.menuStrokeOpacity.max} min={limits.menuStrokeOpacity.min} onChange={(menuStrokeOpacity) => setInterfaceStyle({ menuStrokeOpacity })} step={limits.menuStrokeOpacity.step} resetValue={DEFAULT_INTERFACE_STYLE.menuStrokeOpacity} value={value.menuStrokeOpacity} />
          <StyleSlider id="horizontal-gradient-strength" label="左右渐变强度" max={limits.horizontalGradientStrength.max} min={limits.horizontalGradientStrength.min} onChange={(horizontalGradientStrength) => setInterfaceStyle({ horizontalGradientStrength })} step={limits.horizontalGradientStrength.step} resetValue={DEFAULT_INTERFACE_STYLE.horizontalGradientStrength} value={value.horizontalGradientStrength} />
          <StyleSlider id="divider-gradient-strength" label="分割线渐变强度" max={limits.dividerGradientStrength.max} min={limits.dividerGradientStrength.min} onChange={(dividerGradientStrength) => setInterfaceStyle({ dividerGradientStrength })} step={limits.dividerGradientStrength.step} resetValue={DEFAULT_INTERFACE_STYLE.dividerGradientStrength} value={value.dividerGradientStrength} />
        </SettingsGroup>
        <SettingsGroup className="host-settings-parameters" title="玻璃平滑度" collapsible>
          <StyleSlider id="dither-opacity" label="抖动强度" max={limits.ditherOpacity.max} min={limits.ditherOpacity.min} onChange={(ditherOpacity) => setInterfaceStyle({ ditherOpacity })} step={limits.ditherOpacity.step} resetValue={DEFAULT_INTERFACE_STYLE.ditherOpacity} value={value.ditherOpacity} />
          <StyleSlider id="backdrop-gradient-strength" label="背景渐变强度" max={limits.backdropGradientStrength.max} min={limits.backdropGradientStrength.min} onChange={(backdropGradientStrength) => setInterfaceStyle({ backdropGradientStrength })} step={limits.backdropGradientStrength.step} resetValue={DEFAULT_INTERFACE_STYLE.backdropGradientStrength} value={value.backdropGradientStrength} />
        </SettingsGroup>
        <SettingsGroup className="host-settings-parameters" title="交互高光" collapsible>
          <StyleSlider id="edge-highlight-brightness" label="边缘高光亮度" max={limits.edgeHighlightBrightness.max} min={limits.edgeHighlightBrightness.min} onChange={(edgeHighlightBrightness) => setInterfaceStyle({ edgeHighlightBrightness })} step={limits.edgeHighlightBrightness.step} resetValue={DEFAULT_INTERFACE_STYLE.edgeHighlightBrightness} value={value.edgeHighlightBrightness} />
          <StyleSlider id="halo-brightness" label="光晕亮度" max={limits.haloBrightness.max} min={limits.haloBrightness.min} onChange={(haloBrightness) => setInterfaceStyle({ haloBrightness })} step={limits.haloBrightness.step} resetValue={DEFAULT_INTERFACE_STYLE.haloBrightness} value={value.haloBrightness} />
          <StyleSlider id="pointer-response-radius" label="指针响应半径" max={limits.pointerResponseRadius.max} min={limits.pointerResponseRadius.min} onChange={(pointerResponseRadius) => setInterfaceStyle({ pointerResponseRadius })} step={limits.pointerResponseRadius.step} resetValue={DEFAULT_INTERFACE_STYLE.pointerResponseRadius} value={value.pointerResponseRadius} />
          <StyleSlider id="pointer-sensing-distance" label="感应距离" max={limits.pointerSensingDistance.max} min={limits.pointerSensingDistance.min} onChange={(pointerSensingDistance) => setInterfaceStyle({ pointerSensingDistance })} step={limits.pointerSensingDistance.step} resetValue={DEFAULT_INTERFACE_STYLE.pointerSensingDistance} value={value.pointerSensingDistance} />
          <StyleSlider id="pointer-falloff" label="衰减曲线" max={limits.pointerFalloff.max} min={limits.pointerFalloff.min} onChange={(pointerFalloff) => setInterfaceStyle({ pointerFalloff })} step={limits.pointerFalloff.step} resetValue={DEFAULT_INTERFACE_STYLE.pointerFalloff} value={value.pointerFalloff} />
        </SettingsGroup>
        <SettingsGroup className="host-settings-parameters" title="快速浏览条" collapsible>
          <StyleSlider id="scrubber-frost-strength" label="毛玻璃磨砂强度" max={limits.scrubberFrostStrength.max} min={limits.scrubberFrostStrength.min} onChange={(scrubberFrostStrength) => setInterfaceStyle({ scrubberFrostStrength })} step={limits.scrubberFrostStrength.step} resetValue={DEFAULT_INTERFACE_STYLE.scrubberFrostStrength} value={value.scrubberFrostStrength} />
          <StyleSlider id="scrubber-distort-strength" label="底层图像扭曲强度" max={limits.scrubberDistortStrength.max} min={limits.scrubberDistortStrength.min} onChange={(scrubberDistortStrength) => setInterfaceStyle({ scrubberDistortStrength })} step={limits.scrubberDistortStrength.step} resetValue={DEFAULT_INTERFACE_STYLE.scrubberDistortStrength} value={value.scrubberDistortStrength} />
          <StyleSlider id="scrubber-distort-range" label="扭曲范围" max={limits.scrubberDistortRange.max} min={limits.scrubberDistortRange.min} onChange={(scrubberDistortRange) => setInterfaceStyle({ scrubberDistortRange })} step={limits.scrubberDistortRange.step} resetValue={DEFAULT_INTERFACE_STYLE.scrubberDistortRange} value={value.scrubberDistortRange} />
          <StyleSlider id="scrubber-prism-strength" label="光谱色散程度" max={limits.scrubberPrismStrength.max} min={limits.scrubberPrismStrength.min} onChange={(scrubberPrismStrength) => setInterfaceStyle({ scrubberPrismStrength })} step={limits.scrubberPrismStrength.step} resetValue={DEFAULT_INTERFACE_STYLE.scrubberPrismStrength} value={value.scrubberPrismStrength} />
          <StyleSlider id="scrubber-wave-amp" label="律动幅度" max={limits.scrubberWaveAmp.max} min={limits.scrubberWaveAmp.min} onChange={(scrubberWaveAmp) => setInterfaceStyle({ scrubberWaveAmp })} step={limits.scrubberWaveAmp.step} resetValue={DEFAULT_INTERFACE_STYLE.scrubberWaveAmp} value={value.scrubberWaveAmp} />
          <StyleSlider id="scrubber-wave-speed" label="律动速度" max={limits.scrubberWaveSpeed.max} min={limits.scrubberWaveSpeed.min} onChange={(scrubberWaveSpeed) => setInterfaceStyle({ scrubberWaveSpeed })} step={limits.scrubberWaveSpeed.step} resetValue={DEFAULT_INTERFACE_STYLE.scrubberWaveSpeed} value={value.scrubberWaveSpeed} />
        </SettingsGroup>
        <SettingsGroup className="host-settings-parameters" title="对话框材质" collapsible>
          <StyleSlider id="dialog-blur" label="模糊强度" max={limits.dialogBlur.max} min={limits.dialogBlur.min} onChange={(dialogBlur) => setInterfaceStyle({ dialogBlur })} step={limits.dialogBlur.step} resetValue={DEFAULT_INTERFACE_STYLE.dialogBlur} value={value.dialogBlur} />
          <StyleSlider id="dialog-saturation" label="背景饱和度" max={limits.dialogSaturation.max} min={limits.dialogSaturation.min} onChange={(dialogSaturation) => setInterfaceStyle({ dialogSaturation })} step={limits.dialogSaturation.step} resetValue={DEFAULT_INTERFACE_STYLE.dialogSaturation} value={value.dialogSaturation} />
          <StyleSlider id="dialog-opacity" label="叠加不透明度" max={limits.dialogOpacity.max} min={limits.dialogOpacity.min} onChange={(dialogOpacity) => setInterfaceStyle({ dialogOpacity })} step={limits.dialogOpacity.step} resetValue={DEFAULT_INTERFACE_STYLE.dialogOpacity} value={value.dialogOpacity} />
          <StyleSlider id="dialog-backdrop-dim" label="背景变暗" max={limits.dialogBackdropDim.max} min={limits.dialogBackdropDim.min} onChange={(dialogBackdropDim) => setInterfaceStyle({ dialogBackdropDim })} step={limits.dialogBackdropDim.step} resetValue={DEFAULT_INTERFACE_STYLE.dialogBackdropDim} value={value.dialogBackdropDim} />
        </SettingsGroup>
      </div>
    </>
  );
}

// ---- Shortcuts tab ---------------------------------------------------------

function ShortcutsTab({
  shortcutBindings
}: {
  shortcutBindings: ReturnType<typeof useShortcutBindings>;
}) {
  const { bindings, conflicts, setBinding, resetBinding } = shortcutBindings;
  const [capturing, setCapturing] = useState<ShortcutActionId | null>(null);
  const captureButton = useRef<HTMLButtonElement>(null);
  const labelFor = (id: ShortcutActionId) => SHORTCUT_ACTIONS[id].label;

  useEffect(() => {
    if (!capturing || !captureButton.current) return;
    // A wheel scroll can take the focused capture button out of view without a blur.
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) setCapturing(null);
    });
    observer.observe(captureButton.current);
    return () => observer.disconnect();
  }, [capturing]);

  function handleCaptureKeyDown(
    event: KeyboardEvent<HTMLButtonElement>,
    actionId: ShortcutActionId
  ) {
    if (capturing !== actionId) return;
    event.preventDefault();
    event.stopPropagation();
    const nextBinding = normalizeShortcutEvent(event);
    if (!nextBinding) return;
    setBinding(actionId, nextBinding);
    setCapturing(null);
  }

  function renderCaptureButton(actionId: ShortcutActionId, ariaLabelPrefix: string) {
    const isCapturing = capturing === actionId;
    const binding = bindings[actionId];
    return (
      <LiquidGlassButton
        active={isCapturing}
        aria-label={`${ariaLabelPrefix}：${isCapturing ? "请按下快捷键" : formatShortcutDisplay(binding)}`}
        className="shortcut-binding-capture"
        data-shortcut-capture="true"
        onBlur={() => {
          if (capturing === actionId) setCapturing(null);
        }}
        onClick={() => setCapturing(actionId)}
        onKeyDown={(event) => handleCaptureKeyDown(event, actionId)}
        ref={isCapturing ? captureButton : undefined}
        type="button"
      >
        {isCapturing ? "请按下快捷键" : (
          <span className="host-settings-keys" aria-hidden="true">
            {binding.split("+").map((key, index) => (
              <span key={index}>
                {index > 0 && <small>+</small>}
                <kbd>{formatShortcutKey(key)}</kbd>
              </span>
            ))}
          </span>
        )}
      </LiquidGlassButton>
    );
  }

  function renderShortcutRow(row: ShortcutRowDescriptor) {
    if (row.kind === "pair") {
      const mergedConflicts = Array.from(
        new Set([
          ...(conflicts[row.primaryId] ?? []),
          ...(conflicts[row.secondaryId] ?? [])
        ])
      ).filter((id) => id !== row.primaryId && id !== row.secondaryId);
      const isModified =
        bindings[row.primaryId] !== DEFAULT_SHORTCUT_BINDINGS[row.primaryId] ||
        bindings[row.secondaryId] !== DEFAULT_SHORTCUT_BINDINGS[row.secondaryId];

      return (
        <SettingRow
          key={row.primaryId}
          title={row.label}
          description={
            mergedConflicts.length > 0 ? (
              <span className="shortcut-binding-conflict">
                与 {mergedConflicts.map(labelFor).join("、")} 冲突
              </span>
            ) : (
              row.description
            )
          }
        >
          <div className="host-settings-shortcut-controls" data-shortcut-row={row.primaryId}>
            <div className="host-settings-shortcut-pair">
              {renderCaptureButton(row.primaryId, `${row.label}（主）`)}
              {renderCaptureButton(row.secondaryId, `${row.label}（备选）`)}
            </div>
            {isModified ? (
              <LiquidGlassButton
                aria-label={`恢复${row.label}默认快捷键`}
                className="host-settings-shortcut-reset"
                onClick={() => {
                  resetBinding(row.primaryId);
                  resetBinding(row.secondaryId);
                }}
                title="恢复默认"
                type="button"
              >
                <RotateCcw aria-hidden="true" size={12} />
              </LiquidGlassButton>
            ) : null}
          </div>
        </SettingRow>
      );
    }

    const actionConflicts = conflicts[row.id] ?? [];
    const isModified = bindings[row.id] !== DEFAULT_SHORTCUT_BINDINGS[row.id];
    return (
      <SettingRow
        key={row.id}
        title={row.label}
        description={
          actionConflicts.length ? (
            <span className="shortcut-binding-conflict">
              与 {actionConflicts.map(labelFor).join("、")} 冲突
            </span>
          ) : undefined
        }
      >
        <div className="host-settings-shortcut-controls" data-shortcut-row={row.id}>
          {renderCaptureButton(row.id, row.label)}
          {isModified ? (
            <LiquidGlassButton
              aria-label={`恢复${row.label}默认快捷键`}
              className="host-settings-shortcut-reset"
              onClick={() => resetBinding(row.id)}
              title="恢复默认"
              type="button"
            >
              <RotateCcw aria-hidden="true" size={12} />
            </LiquidGlassButton>
          ) : null}
        </div>
      </SettingRow>
    );
  }

  return (
    <>
      {SHORTCUT_GROUPS.map((group) => (
        <SettingsGroup key={group} title={group}>
          {SHORTCUT_ROWS.filter((row) => row.group === group).map(renderShortcutRow)}
        </SettingsGroup>
      ))}
    </>
  );
}

// ---- Libraries tab: full library management (superset of the switcher) -----

function LibrariesTab() {
  const overlays = useOverlayStack();
  const [libs, setLibs] = useState<LibrarySummary[]>([]);
  const [appearanceTarget, setAppearanceTarget] = useState<LibrarySummary | null>(null);
  const appearanceRestoreFocusRef = useRef<HTMLElement | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deleteConfirmText, setDeleteConfirmText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [wizardOpen, setWizardOpen] = useState(false);
  const wizardRestoreFocusRef = useRef<HTMLElement | null>(null);
  const registryMountedRef = useRef(false);
  const registryReloadGenerationRef = useRef(0);

  const openManagedLibraryWizard = (source: HTMLButtonElement) => {
    wizardRestoreFocusRef.current = source;
    overlays.openRoot("managed-library");
    setWizardOpen(true);
  };

  const closeManagedLibraryWizard = () => {
    setWizardOpen(false);
    overlays.closeRoot("managed-library");
  };

  const reload = () => {
    if (!registryMountedRef.current) return;
    const generation = ++registryReloadGenerationRef.current;
    void listLibraries()
      .then((nextLibraries) => {
        if (!registryMountedRef.current || generation !== registryReloadGenerationRef.current) return;
        setLibs(nextLibraries);
        const listed = new Set(nextLibraries.map((entry) => entry.libraryUuid));
        setAppearanceTarget((current) => (current && listed.has(current.libraryUuid) ? current : null));
        setRenamingId((current) => (current && listed.has(current) ? current : null));
        setConfirmDeleteId((current) => (current && listed.has(current) ? current : null));
      })
      .catch((cause: unknown) => {
        if (!registryMountedRef.current || generation !== registryReloadGenerationRef.current) return;
        setError(cause instanceof Error ? cause.message : "资源库列表加载失败");
      });
  };

  useEffect(() => {
    registryMountedRef.current = true;
    reload();
    const unsubscribe = subscribeLibraryRegistry(reload);
    return () => {
      registryMountedRef.current = false;
      registryReloadGenerationRef.current += 1;
      unsubscribe();
    };
  }, []);

  async function onSwitch(l: LibrarySummary) {
    if (l.active || l.availability !== "available") return;
    setAppearanceTarget(null);
    setConfirmDeleteId(null);
    const res = await switchLibrary(l.libraryUuid);
    if (!res.ok) setError(res.error ?? "切换失败");
    reload();
  }

  async function commitRename(l: LibrarySummary) {
    const name = renameValue.trim();
    if (name && name !== l.name) {
      await renameLibraryEntry(l.libraryUuid, name);
    }
    setRenamingId(null);
    reload();
  }

  async function onDeleteFile(l: LibrarySummary) {
    if (l.active) return;
    const res = await deleteLibraryFile(l.libraryUuid);
    if (!res.ok) setError(res.error ?? "删除失败");
    setConfirmDeleteId(null);
    setDeleteConfirmText("");
    reload();
  }

  return (
    <>
      {appearanceTarget ? (
        <LibraryAppearanceEditor
          anchor={appearanceRestoreFocusRef.current}
          color={appearanceTarget.color}
          icon={appearanceTarget.icon}
          id="settings-library-appearance"
          name={appearanceTarget.name}
          targetKey={"library:" + appearanceTarget.libraryUuid}
          onApply={async (icon, color) => {
            await setLibraryIcon(appearanceTarget.libraryUuid, icon, color);
            if (registryMountedRef.current) {
              setLibs((current) =>
                current.map((entry) =>
                  entry.libraryUuid === appearanceTarget.libraryUuid ? { ...entry, icon, color } : entry
                )
              );
            }
          }}
          onFailure={(cause) =>
            reportAppearanceFailure(
              { libraryId: appearanceTarget.libraryUuid, libraryName: appearanceTarget.name },
              "library-set-icon",
              appearanceTarget.libraryUuid,
              cause
            )
          }
          onClose={() => setAppearanceTarget(null)}
          open
          restoreFocusRef={appearanceRestoreFocusRef}
          rootId="library"
        />
      ) : null}
      {error ? <div className="settings-inline-error">{error}</div> : null}
      <SettingsGroup>
        <ul className="settings-library-list">
          {libs.map((l) => (
            <li
              key={l.libraryUuid}
              className={`settings-library-row${l.active ? " active" : ""}${
                l.availability === "available" ? "" : " unavailable"
              }`}
            >
              <div className="settings-library-main">
                <div className="settings-library-icon-anchor">
                  <button
                    type="button"
                    className="settings-library-icon"
                    aria-label="更改图标"
                    aria-haspopup="dialog"
                    onClick={(event) => {
                      appearanceRestoreFocusRef.current = event.currentTarget;
                      setAppearanceTarget(l);
                    }}
                  >
                    <LibraryGlyph icon={l.icon ?? undefined} color={l.color ?? undefined} size={18} />
                  </button>
                </div>
                <div className="settings-library-info">
                  {renamingId === l.libraryUuid ? (
                    <input
                      aria-label="资源库名称"
                      className="settings-library-rename"
                      autoFocus
                      value={renameValue}
                      onChange={(event) => setRenameValue(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === "Enter") void commitRename(l);
                        if (event.key === "Escape") setRenamingId(null);
                      }}
                      onBlur={() => void commitRename(l)}
                    />
                  ) : (
                    <div className="settings-library-name">
                      <span title={l.name}>{l.name}</span>
                      {l.active ? (
                        <span className="settings-library-badge active">
                          <Check size={12} aria-hidden="true" /> 当前
                        </span>
                      ) : null}
                      {l.availability !== "available" ? (
                        <span className="settings-library-badge missing">文件缺失</span>
                      ) : null}
                    </div>
                  )}
                  <div className="settings-library-path" title={l.databasePath}>
                    {l.databasePath}
                  </div>
                </div>
                <div className="settings-library-actions">
                  <LiquidGlassButton
                    type="button"
                    disabled={l.active || l.availability !== "available"}
                    onClick={() => void onSwitch(l)}
                  >
                    切换
                  </LiquidGlassButton>
                  <LiquidGlassButton
                    type="button"
                    aria-label="重命名"
                    title="重命名"
                    onClick={() => {
                      setRenamingId(l.libraryUuid);
                      setRenameValue(l.name);
                    }}
                  >
                    <Pencil size={14} aria-hidden="true" />
                  </LiquidGlassButton>
                  <LiquidGlassButton
                    type="button"
                    disabled={l.active}
                    aria-label="删除库文件"
                    title={l.active ? "无法删除当前资源库" : "删除库文件（不可撤销）"}
                    onClick={() => {
                      setConfirmDeleteId((cur) => (cur === l.libraryUuid ? null : l.libraryUuid));
                      setDeleteConfirmText("");
                    }}
                    tone="danger"
                  >
                    <Trash2 size={14} aria-hidden="true" />
                  </LiquidGlassButton>
                </div>
              </div>
              {confirmDeleteId === l.libraryUuid ? (
                <div className="settings-library-delete-confirm">
                  <p>
                    永久删除库文件并从磁盘移除，此操作不可撤销。输入库名{" "}
                    <code>{l.name}</code> 以确认。
                  </p>
                  <div className="settings-library-delete-confirm-row">
                    <input
                      autoFocus
                      aria-label="输入库名以确认删除"
                      value={deleteConfirmText}
                      placeholder={l.name}
                      onChange={(event) => setDeleteConfirmText(event.target.value)}
                    />
                    <LiquidGlassButton
                      type="button"
                      onClick={() => {
                        setConfirmDeleteId(null);
                        setDeleteConfirmText("");
                      }}
                    >
                      取消
                    </LiquidGlassButton>
                    <LiquidGlassButton
                      type="button"
                      disabled={deleteConfirmText.trim() !== l.name}
                      onClick={() => void onDeleteFile(l)}
                      tone="danger"
                    >
                      删除
                    </LiquidGlassButton>
                  </div>
                </div>
              ) : null}
            </li>
          ))}
        </ul>
        <div className="host-settings-library-footer">
          <span>{libs.length ? `已登记 ${libs.length} 个资源库` : "本机资源库"}</span>
          <LiquidGlassButton type="button" onClick={(event) => openManagedLibraryWizard(event.currentTarget)}>
            创建资源库…
          </LiquidGlassButton>
        </div>
      </SettingsGroup>
      <div className="host-settings-contributions"><PluginContributionsSlot slot="library-settings" /></div>
      <ManagedLibraryWizard
        onClose={closeManagedLibraryWizard}
        onCreated={reload}
        onFailure={(cause) => setError(cause instanceof Error ? cause.message : String(cause))}
        open={wizardOpen}
        restoreFocusRef={wizardRestoreFocusRef}
      />
    </>
  );
}

// ---- Diagnostics tab -------------------------------------------------------

function DiagnosticsTab({
  activeLibraryName,
  library
}: {
  activeLibraryName: string | null;
  library: SettingsLibraryAdapter;
}) {
  const diagnostics = library.diagnostics;
  const probed = library.diagnosticsProbed;
  const ffmpegAvailable = diagnostics?.ffmpegAvailable;
  const dbPath = diagnostics?.dbPath ?? null;
  const pluginsDir = diagnostics?.pluginsDir ?? null;
  const stats = library.thumbnailCacheStats;
  const coreStatus: CoreDiagnosticsStatus = library.coreStatus ?? {
    state: probed ? "online" : "checking",
    latencyMs: null,
    error: null
  };
  const rootsCount = library.rootsCount ?? library.roots?.length ?? null;
  const diagnosticsLoading = library.diagnosticsLoading ?? false;
  const libraryLabel = activeLibraryName ?? library.thumbnailCacheStatsLibraryName ?? "当前资源库";
  const [copiedKey, setCopiedKey] = useState<"db" | "plugins" | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const handleCopyPath = useCallback((key: "db" | "plugins", pathValue: string) => {
    void copyText(pathValue).then((ok) => {
      if (!ok) return;
      setCopiedKey(key);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        setCopiedKey(null);
        copyTimerRef.current = null;
      }, 1800);
    });
  }, []);

  const librarySummaryParts: string[] = [];
  if (rootsCount !== null) {
    librarySummaryParts.push(`${rootsCount} 个根目录`);
  }
  if (stats) {
    librarySummaryParts.push(
      `${stats.cachedCount.toLocaleString()} 项缩略图（${formatByteSize(stats.totalBlobBytes)}）`
    );
  }

  return (
    <>
      <SettingsGroup dataSettingId="diagnostics-status" title="运行状态">
        <SettingRow
          title="Core 本地服务"
          description={
            coreStatus.state === "offline" && coreStatus.error
              ? coreStatus.error
              : "负责索引、缩略图持久化与插件宿主的本地核心进程。"
          }
        >
          {coreStatus.state === "checking" ? (
            <span className="settings-badge settings-badge-pending">检测中…</span>
          ) : coreStatus.state === "online" ? (
            <span className="settings-badge settings-badge-ok">
              <Activity aria-hidden="true" size={11} />
              <span>{coreStatus.latencyMs !== null ? `在线 · ${coreStatus.latencyMs} ms` : "在线"}</span>
            </span>
          ) : (
            <span className="settings-badge settings-badge-missing">连接异常</span>
          )}
        </SettingRow>
        <SettingRow
          title="当前资源库概况"
          description={librarySummaryParts.join(" · ") || "等待读取资源库统计信息…"}
        >
          <span className="host-settings-diag-summary">{libraryLabel}</span>
        </SettingRow>
        <SettingRow title="FFmpeg" description="视频缩略图与媒体转码检测。">
          {ffmpegAvailable == null ? (
            <span className="settings-badge settings-badge-pending">{probed ? "未取得检测结果" : "检测中…"}</span>
          ) : ffmpegAvailable ? (
            <span className="settings-badge settings-badge-ok">可用</span>
          ) : (
            <span className="settings-badge settings-badge-missing" title="ffmpeg 不在 PATH 中">缺失</span>
          )}
        </SettingRow>
      </SettingsGroup>

      <SettingsGroup className="host-settings-paths" dataSettingId="diagnostics-paths" title="数据与目录路径">
        <SettingRow title="数据库文件" stacked>
          <div className="host-settings-path-row">
            <PathDisplay probed={probed} value={dbPath} />
            {dbPath ? (
              <div className="host-settings-path-actions">
                <LiquidGlassButton
                  onClick={() => handleCopyPath("db", dbPath)}
                  type="button"
                >
                  {copiedKey === "db" ? <Check aria-hidden="true" size={12} /> : <Copy aria-hidden="true" size={12} />}
                  <span>{copiedKey === "db" ? "已复制" : "复制路径"}</span>
                </LiquidGlassButton>
                <LiquidGlassButton
                  onClick={() => void revealPath(dbPath)}
                  type="button"
                >
                  <FolderOpen aria-hidden="true" size={12} />
                  <span>打开位置</span>
                </LiquidGlassButton>
              </div>
            ) : null}
          </div>
        </SettingRow>
        <SettingRow title="插件目录" stacked>
          <div className="host-settings-path-row">
            <PathDisplay probed={probed} value={pluginsDir} />
            {pluginsDir ? (
              <div className="host-settings-path-actions">
                <LiquidGlassButton
                  onClick={() => handleCopyPath("plugins", pluginsDir)}
                  type="button"
                >
                  {copiedKey === "plugins" ? <Check aria-hidden="true" size={12} /> : <Copy aria-hidden="true" size={12} />}
                  <span>{copiedKey === "plugins" ? "已复制" : "复制路径"}</span>
                </LiquidGlassButton>
                <LiquidGlassButton
                  onClick={() => void revealPath(pluginsDir)}
                  type="button"
                >
                  <FolderOpen aria-hidden="true" size={12} />
                  <span>打开位置</span>
                </LiquidGlassButton>
              </div>
            ) : null}
          </div>
        </SettingRow>
      </SettingsGroup>

      <div className="host-settings-diagnostics-actions">
        {library.probeDiagnostics ? (
          <LiquidGlassButton
            disabled={diagnosticsLoading}
            onClick={() => {
              void library.probeDiagnostics?.();
              void library.refreshThumbnailCacheStats();
            }}
            type="button"
          >
            <RefreshCw aria-hidden="true" className={diagnosticsLoading ? "spin" : undefined} size={13} />
            <span>{diagnosticsLoading ? "检测中…" : "重新检测"}</span>
          </LiquidGlassButton>
        ) : null}
        <LiquidGlassButton
          onClick={() => void openNotificationsWindow()}
          type="button"
        >
          <ScrollText aria-hidden="true" size={13} />
          <span>打开运行日志</span>
        </LiquidGlassButton>
      </div>
    </>
  );
}

// ---- Shared controls -------------------------------------------------------

function ColorField({
  description,
  id,
  label,
  onChange,
  onPreview,
  resetValue,
  value
}: {
  description?: string;
  id: string;
  label: string;
  onChange: (value: string) => void;
  onPreview: (value: string | null) => void;
  resetValue: string;
  value: string;
}) {
  return (
    <SettingRow htmlFor={id} title={label} description={description}>
      <div className="host-settings-field no-drag">
        <ColorPicker
          id={id}
          label={label}
          onChange={onChange}
          onPreview={onPreview}
          resetValue={resetValue}
          showValue
          value={value}
          zh
        />
      </div>
    </SettingRow>
  );
}

function StyleSlider({
  description,
  disabled = false,
  id,
  label,
  max,
  min,
  onChange,
  resetValue,
  step,
  unit = "x",
  value
}: {
  description?: string;
  disabled?: boolean;
  id: string;
  label: string;
  max: number;
  min: number;
  onChange: (value: number) => void;
  resetValue: number;
  step: number;
  unit?: "%" | "MB" | "px" | "x";
  value: number;
}) {
  const numberInput = useRef<HTMLInputElement>(null);

  // Let the native editor keep partial decimals until the preference changes or editing ends.
  useLayoutEffect(() => {
    if (numberInput.current) numberInput.current.value = String(value);
  }, [value, disabled]);

  function commitNumber(input: HTMLInputElement) {
    const entered = input.valueAsNumber;
    if (disabled || !Number.isFinite(entered) || entered === value) {
      input.value = String(value);
      return;
    }

    // Use the slider's native rounding, including fractional steps and an off-step maximum.
    const range = document.createElement("input");
    range.type = "range";
    range.min = input.min;
    range.max = input.max;
    range.step = input.step;
    range.valueAsNumber = entered;
    const next = range.valueAsNumber;
    input.value = String(next);
    if (next !== value) onChange(next);
  }

  return (
    <div className="settings-control-row host-settings-parameter no-drag">
      <label className="settings-control-label" htmlFor={id}>{label}</label>
      <span className="settings-style-slider-control" data-settings-slider-control={id}>
        <ParameterSlider
          aria-describedby={description ? `${id}-description` : undefined}
          aria-valuetext={formatStyleValue(value, unit)}
          disabled={disabled}
          id={id}
          max={max}
          min={min}
          onChange={onChange}
          resetLabel={formatStyleValue(resetValue, unit)}
          resetValue={resetValue}
          step={step}
          value={value}
        />
      </span>
      <label className="host-settings-parameter-value" data-unit={unit} htmlFor={`${id}-value`}>
        <input
          aria-describedby={description ? `${id}-description` : undefined}
          aria-label={`${label}数值（${unit === "x" ? "倍" : unit}）`}
          defaultValue={value}
          disabled={disabled}
          id={`${id}-value`}
          max={max}
          min={min}
          onBlur={(event) => commitNumber(event.currentTarget)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || (event.key !== "Enter" && event.key !== "Escape")) return;
            event.preventDefault();
            event.stopPropagation();
            if (event.key === "Enter") commitNumber(event.currentTarget);
            else event.currentTarget.value = String(value);
          }}
          ref={numberInput}
          step={step}
          type="number"
        />
        <span aria-hidden="true">{unit}</span>
      </label>
      {description && <p className="settings-control-description" id={`${id}-description`}>{description}</p>}
    </div>
  );
}

function PathDisplay({ value, probed }: { value: string | null; probed: boolean }) {
  if (!probed) {
    return <span className="settings-path-pending">检测中…</span>;
  }
  if (!value) {
    return <span className="settings-path-pending">未提供路径</span>;
  }
  return (
    <code className="settings-path" title={value}>
      {value}
    </code>
  );
}

function formatStyleValue(value: number, unit: "%" | "MB" | "px" | "x") {
  const rounded = Number.isInteger(value) ? String(value) : value.toFixed(2);
  if (unit === "%") return `${rounded}%`;
  if (unit === "MB") return `${rounded} MB`;
  return unit === "px" ? `${rounded}px` : `${rounded}x`;
}

export type { SettingsPanelsProps };
