import { createPortal } from "react-dom";
import { useLayoutEffect, useState, type ReactNode } from "react";
import type { CameraControls } from "./useCameraMotion.ts";
import { icons, LiquidGlassButton, type AppIcon } from "@mangoo/web/plugin-host";
import { ZOOM_MAX, ZOOM_MIN } from "./layout.ts";
import "./titlebar.css";

type CommandMenu = "layouts" | "add" | "arrange" | "locate";

interface Props {
  target: HTMLElement;
  layoutName?: string;
  modified: boolean;
  selection: number;
  canFit: boolean;
  canFocus: boolean;
  selectionTools?: { group?: () => void; ungroup?: () => void; minimize?: () => void };
  maximized: boolean;
  menu?: string;
  openMenu(menu: CommandMenu, button: HTMLButtonElement): void;
  collectWindows(): void;
  autoCollect: boolean;
  toggleAutoCollect(): void;
  fullscreen: boolean;
  toggleFullscreen?: () => void;
  directions: boolean;
  toggleDirections(): void;
  cycle(step: number): void;
  canCycle: boolean;
  ready: boolean;
  busy: boolean;
  collecting: boolean;
  working: boolean;
  canPair: boolean;
  enterPair(): void;
  returnToCanvas(): void;
  scale: number;
  zoom(factor: number | "reset"): void;
  showScale: CameraControls["showScale"];
  previousView?: () => void;
  fitAll(): void;
  fitSelection(): void;
  restoreSize(): void;
  mapOpen: boolean;
  toggleMap(): void;
}

function Tool({ label, hint, shortcut, icon: Icon, children, onClick, active, popup, pressed, disabled, returnAction, size = 16 }: {
  label: string;
  hint?: string;
  shortcut?: string;
  icon?: AppIcon;
  size?: number;
  children?: ReactNode;
  onClick(el: HTMLButtonElement): void;
  active?: boolean;
  popup?: "menu" | "dialog";
  pressed?: boolean;
  disabled?: boolean;
  returnAction?: boolean;
}) {
  return <LiquidGlassButton
    className={children ? "titlebar-icon-button infd-titlebar-label" : "titlebar-icon-button"}
    title={hint ?? label} aria-label={label} aria-keyshortcuts={shortcut} type="button" tone="control" active={active}
    aria-haspopup={popup} aria-expanded={popup && active !== undefined ? active : undefined}
    aria-pressed={pressed} disabled={disabled} data-infd-return={returnAction || undefined}
    onClick={e => onClick(e.currentTarget)}
  >
    {Icon && <Icon aria-hidden="true" size={size} />}
    {children}
  </LiquidGlassButton>;
}

function ZoomControls(p: Pick<Props, "showScale" | "scale" | "zoom"> & { disabled: boolean }) {
  const [live, setLive] = useState<number | null>(null);
  useLayoutEffect(() => {
    const ref = p.showScale;
    if (!ref) return;
    ref.current = setLive;
    return () => { ref.current = null; };
  }, [p.showScale]);
  const percent = live ?? Math.round(p.scale * 100);
  const scale = live === null ? p.scale : live / 100;
  return <div className="infd-zoom" role="group" aria-label="画布缩放">
    <Tool label="缩小画布" hint="缩小画布 (-)" shortcut="-" icon={icons.Minus} onClick={() => p.zoom(1 / 1.2)} disabled={p.disabled || scale <= ZOOM_MIN} />
    <Tool label={`当前缩放 ${percent}%，恢复 100%`} hint="恢复 100% (0)" shortcut="0" onClick={() => p.zoom("reset")} disabled={p.disabled}>
      <span className="infd-titlebar-scale">{percent}%</span>
    </Tool>
    <Tool label="放大画布" hint="放大画布 (+)" shortcut="Plus" icon={icons.Plus} onClick={() => p.zoom(1.2)} disabled={p.disabled || scale >= ZOOM_MAX} />
  </div>;
}

export function WorkspaceTitlebar(p: Props) {
  const disabled = !p.ready || p.busy;
  const layout = p.layoutName ? "工作区 · " + p.layoutName : "工作区";
  const command = (menu: CommandMenu) => ({
    active: p.menu === menu, popup: menu === "locate" ? "dialog" as const : "menu" as const,
    disabled: disabled || (menu === "layouts" && p.collecting),
    onClick: (button: HTMLButtonElement) => p.openMenu(menu, button)
  });
  return createPortal(
    <div className="infd-toolbar" role="toolbar" aria-label="无限桌面工具栏" data-fullscreen={p.fullscreen || undefined}>
      <div className="infd-titlebar-group no-drag" data-no-drag="true" role="group" aria-label="桌面操作">
        <Tool label={layout} icon={icons.Layers} hint={p.modified ? layout + " · 布局有更改" : "保存和切换布局、设置画布显示"} {...command("layouts")}>
          <span className="infd-command-caption">{p.layoutName ?? "工作区"}</span>
          {p.modified && <span aria-hidden="true" className="infd-modified" />}
          <icons.ChevronDown aria-hidden="true" size={11} className="infd-command-caret" />
        </Tool>
        <span className="shell-titlebar-utility-separator" aria-hidden="true" />
        <Tool label="收纳窗口" hint={p.collecting ? "正在收纳窗口" : "选择 Windows 中已打开的窗口 (Ctrl+O)"} shortcut="Control+O" icon={icons.Inbox}
          popup="dialog" onClick={p.collectWindows} disabled={disabled || p.collecting}>
          <span className="infd-command-caption infd-compact-caption">{p.collecting ? "收纳中…" : "收纳窗口"}</span>
        </Tool>
        <Tool label="自动收录" hint={p.autoCollect ? "自动收录已开启 · 点击暂停收录新窗口" : "自动收录已暂停 · 点击收录之后打开的窗口"}
          icon={p.autoCollect ? icons.Lightning : icons.Pause} pressed={p.autoCollect} active={p.autoCollect}
          onClick={p.toggleAutoCollect} disabled={!p.ready} />
        <span className="shell-titlebar-utility-separator" aria-hidden="true" />
        <Tool label="添加内容" hint="启动应用、添加目录或磁贴" icon={icons.Plus} {...command("add")}>
          <span className="infd-command-caption">添加内容</span>
          <icons.ChevronDown aria-hidden="true" size={11} className="infd-command-caret" />
        </Tool>
        <Tool label="排列" icon={icons.LayoutGrid} hint={p.selection > 1 ? `排列 · 已选 ${p.selection} 项` : undefined} {...command("arrange")}>
          <span className="infd-command-caption infd-compact-caption">排列{p.selection > 1 && <span className="infd-selection-count">{p.selection}</span>}</span>
          <icons.ChevronDown aria-hidden="true" size={11} className="infd-command-caret" />
        </Tool>
        {p.working ? <Tool label="返回画布" icon={icons.ArrowLeft} onClick={p.returnToCanvas} returnAction>
          <span className="infd-command-caption infd-pair-caption">返回画布</span>
        </Tool> : p.canPair && <Tool label="并排工作" icon={icons.GalleryVerticalEnd} onClick={p.enterPair} disabled={p.busy}>
          <span className="infd-command-caption infd-pair-caption">并排工作</span>
        </Tool>}
        {p.selectionTools && (p.selectionTools.group || p.selectionTools.ungroup || p.selectionTools.minimize) &&
          <div className="infd-selection-tools" role="group" aria-label={`已选择 ${p.selection} 项`}>
            <span className="shell-titlebar-utility-separator" aria-hidden="true" />
            {p.selectionTools.group ? <Tool label="编组" hint="编组 (Shift+G 或 Ctrl+G)" shortcut="Shift+G Control+G"
              icon={icons.Layers3} disabled={disabled} onClick={p.selectionTools.group}><span className="infd-selection-label">编组</span></Tool>
              : p.selectionTools.ungroup && <Tool label="取消编组" hint="取消编组 (Ctrl+Shift+G)" shortcut="Control+Shift+G"
                icon={icons.Layers} disabled={disabled} onClick={p.selectionTools.ungroup}><span className="infd-selection-label">取消编组</span></Tool>}
            {p.selectionTools.minimize && <Tool label="最小化所选窗口" hint="最小化所选窗口 (M)" shortcut="M"
              icon={icons.Minus} disabled={disabled} onClick={p.selectionTools.minimize}><span className="infd-selection-label">最小化</span></Tool>}
          </div>}
      </div>
      <div className="infd-titlebar-drag" aria-hidden="true" />
      <div className="infd-titlebar-group no-drag" data-no-drag="true" role="group" aria-label="画布视角">
        <Tool label="定位对象" hint="定位对象 (Ctrl+F)" shortcut="Control+F" icon={icons.Search} {...command("locate")} />
        {p.maximized ? <Tool label="还原画布" icon={icons.Minimize2} onClick={p.restoreSize}>
          <span className="infd-command-caption">还原画布</span>
        </Tool> : <>
          <Tool label="上一视角" hint="上一视角 (Backspace)" shortcut="Backspace" icon={icons.History}
            onClick={() => p.previousView?.()} disabled={disabled || !p.previousView} />
          <div className="infd-cycle" role="group" aria-label="切换窗口">
            <Tool label="上一个窗口" hint="上一个窗口 ([)" shortcut="[" icon={icons.ChevronLeft} onClick={() => p.cycle(-1)} disabled={disabled || !p.canCycle} />
            <Tool label="下一个窗口" hint="下一个窗口 (])" shortcut="]" icon={icons.ChevronRight} onClick={() => p.cycle(1)} disabled={disabled || !p.canCycle} />
          </div>
          <span className="shell-titlebar-utility-separator" aria-hidden="true" />
          <Tool label="漫游画布" hint="显示方向标签 (H) · Win + 滚轮缩放，中键拖动画布" shortcut="H"
            icon={icons.Compass} onClick={p.toggleDirections} active={p.directions} pressed={p.directions} disabled={disabled} />
          <ZoomControls showScale={p.showScale} scale={p.scale} zoom={p.zoom} disabled={disabled} />
          <Tool label="查看全部" hint="缩放画布以查看全部 (1)" shortcut="1" icon={icons.Maximize2} onClick={p.fitAll} disabled={disabled || !p.canFit} />
          <Tool label="聚焦所选" hint="将所选对象移至视野中央 (2)" shortcut="2" icon={icons.LocateFixed} onClick={p.fitSelection} disabled={disabled || !p.canFocus} />
        </>}
        <span className="shell-titlebar-utility-separator" aria-hidden="true" />
        <Tool label={p.mapOpen ? "收起小地图" : "展开小地图"} hint={p.mapOpen ? "收起小地图 (Shift+M)" : "展开小地图 (Shift+M)"}
          shortcut="Shift+M" icon={icons.MapTrifold} pressed={p.mapOpen}
          active={p.mapOpen} onClick={p.toggleMap} disabled={disabled} />
        {p.toggleFullscreen && <Tool label={p.fullscreen ? "退出全屏" : "全屏画布"} hint={p.fullscreen ? "退出全屏 (F11)" : "全屏画布 (F11)"}
          shortcut="F11" icon={p.fullscreen ? icons.ExitFullscreen : icons.Fullscreen} onClick={p.toggleFullscreen} disabled={!p.ready} />}
      </div>
    </div>, p.target
  );
}
