import type { HostPluginProjection } from "@mangoo/core-client";
import { CheckSquare, Cloud, Database, FileCode2, Images, LayoutGrid, Notepad, Plug, RefreshCw, Translate } from "../../design/icons";
import type { KeyboardEvent } from "react";
import { presentationCapability } from "./pluginPresentation";
import { StatusPill } from "./StatusPill";

interface PluginCardProps {
  plugin: HostPluginProjection;
  selected: boolean;
  onSelect: () => void;
}

export function pluginTabId(pluginId: string) {
  return `plugin-tab-${pluginId}`;
}

export function pluginPanelId(pluginId: string) {
  return `plugin-panel-${pluginId}`;
}

function handleTabKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
  const tabList = event.currentTarget.closest(".plugins-list");
  const tabs = tabList ? [...tabList.querySelectorAll<HTMLButtonElement>('.plugin-card-body[role="tab"]')] : [];
  const currentIndex = tabs.indexOf(event.currentTarget);
  if (currentIndex < 0 || tabs.length < 2) return;

  let nextIndex: number | null = null;
  if (event.key === "ArrowDown" || event.key === "ArrowRight") nextIndex = (currentIndex + 1) % tabs.length;
  if (event.key === "ArrowUp" || event.key === "ArrowLeft") nextIndex = (currentIndex - 1 + tabs.length) % tabs.length;
  if (event.key === "Home") nextIndex = 0;
  if (event.key === "End") nextIndex = tabs.length - 1;
  if (nextIndex === null) return;

  event.preventDefault();
  tabs[nextIndex]?.focus();
  tabs[nextIndex]?.click();
}

export function PluginCard({
  plugin,
  selected,
  onSelect
}: PluginCardProps) {
  const errorTooltip = plugin.lastErrorDetail ?? undefined;
  const icon = plugin.contributions?.presentation?.icon;
  const capability = presentationCapability(plugin);
  const PluginIcon = capability ? {
    "image-viewer.v1": Images,
    "todo-notes.v1": CheckSquare,
    "notebook.v1": Notepad,
    "infinite-desktop.v1": LayoutGrid,
    "manga-translator.v1": Translate,
    "file-decoder.v1": FileCode2,
    "sync-provider.v1": plugin.requestedPermissions.some(p => p.kind === "sync-folder") ? RefreshCw : Cloud
  }[capability] : (icon === "storage" ? Database : icon === "cloud" ? Cloud : Plug);

  return (
    <div
      className={`plugin-card${selected ? " selected" : ""}`}
      data-pointer-glow="off"
      role="presentation"
    >
      <button
        aria-controls={selected ? pluginPanelId(plugin.pluginId) : undefined}
        className="plugin-card-body"
        data-direct-contact-feedback="foreground"
        onClick={onSelect}
        onKeyDown={handleTabKeyDown}
        role="tab"
        aria-selected={selected}
        id={pluginTabId(plugin.pluginId)}
        tabIndex={selected ? 0 : -1}
        type="button"
        title={plugin.name}
      >
        <span data-button-content className="plugin-card-icon" data-capability={capability} data-direct-contact-content>
          <PluginIcon aria-hidden="true" size={21} weight="regular" />
        </span>
        <span data-button-content className="plugin-card-identity" data-direct-contact-content>
          <span className="plugin-card-name">{plugin.name}</span>
          <span className="plugin-card-version">v{plugin.selectedVersion}</span>
        </span>
        <StatusPill status={plugin.runtimeState} title={errorTooltip} />
      </button>
    </div>
  );
}
