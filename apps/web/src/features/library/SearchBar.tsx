import { Search, X } from "../../design/icons";
import { useRef } from "react";
import { OverlayField } from "../../design/overlays";
import "../../design/SearchField.css";
import { formatShortcutDisplay, useShortcutBindings } from "../shortcuts/shortcutBindings";

interface SearchBarProps {
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
}

export function SearchBar({ value, onChange, placeholder = "搜索文件名、标签和备注" }: SearchBarProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const { bindings } = useShortcutBindings();
  const hasValue = value.length > 0;
  const quickSearchHint = formatShortcutDisplay(bindings.quickSearch);
  const trailingAction = (
    <span className="search-bar-trailing">
      <kbd
        aria-hidden="true"
        className="search-bar-shortcut-hint"
        data-shortcut-action="quickSearch"
        data-tooltip="全局快速搜索"
      >
        {quickSearchHint}
      </kbd>
      {hasValue ? (
        <button
          aria-label="Clear search"
          className="search-bar-clear"
          onClick={() => {
            onChange("");
            inputRef.current?.focus();
          }}
          onMouseDown={(event) => event.preventDefault()}
          type="button"
        >
          <X aria-hidden="true" size={12} />
        </button>
      ) : null}
    </span>
  );

  return (
    <div
      className="search-bar no-drag"
      data-has-value={hasValue ? "true" : undefined}
      data-shortcut-action="focusSearch"
      data-titlebar-control="library-search"
      data-titlebar-search="true"
      data-tooltip="聚焦顶部搜索栏"
    >
      <OverlayField
        aria-label="Search library"
        inputRef={inputRef}
        leadingIcon={<Search aria-hidden="true" size={13} />}
        onChange={(event) => onChange(event.target.value)}
        placeholder={placeholder}
        trailingAction={trailingAction}
        type="search"
        value={value}
      />
    </div>
  );
}
