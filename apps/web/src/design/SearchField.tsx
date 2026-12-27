import {
  useCallback,
  useId,
  useRef,
  type KeyboardEvent as ReactKeyboardEvent,
  type MutableRefObject,
  type ReactNode,
  type Ref
} from "react";
import { Search, X } from "./icons";
import "./SearchField.css";

export interface SearchFieldProps {
  value: string;
  onChange: (value: string) => void;
  ariaLabel: string;
  placeholder?: string;
  id?: string;
  className?: string;
  size?: "sm" | "md";
  shortcutHint?: string;
  busy?: boolean;
  busyIndicator?: ReactNode;
  autoFocus?: boolean;
  inputRef?: Ref<HTMLInputElement>;
  onKeyDown?: (event: ReactKeyboardEvent<HTMLInputElement>) => void;
  onClear?: () => void;
}

export function SearchField({
  value,
  onChange,
  ariaLabel,
  placeholder = "搜索…",
  id,
  className = "",
  size = "sm",
  shortcutHint,
  busy = false,
  busyIndicator,
  autoFocus = false,
  inputRef: externalRef,
  onKeyDown,
  onClear
}: SearchFieldProps) {
  const generatedId = useId();
  const localRef = useRef<HTMLInputElement | null>(null);
  const inputId = id ?? `search-field-${generatedId}`;
  const hasValue = value.length > 0;

  const setInputNode = useCallback(
    (node: HTMLInputElement | null) => {
      localRef.current = node;
      if (!externalRef) return;
      if (typeof externalRef === "function") {
        externalRef(node);
      } else {
        (externalRef as MutableRefObject<HTMLInputElement | null>).current = node;
      }
    },
    [externalRef]
  );

  return (
    <div
      className={`search-field search-field--${size}${className ? ` ${className}` : ""}`}
      data-has-value={hasValue ? "true" : undefined}
    >
      <span aria-hidden="true" className="search-field-leading">
        <Search aria-hidden="true" size={size === "md" ? 14 : 13} />
      </span>
      <input
        aria-label={ariaLabel}
        autoComplete="off"
        autoFocus={autoFocus}
        className="search-field-input"
        data-pointer-glow="off"
        id={inputId}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Escape" && hasValue) {
            event.preventDefault();
            event.stopPropagation();
            onChange("");
            onClear?.();
            return;
          }
          onKeyDown?.(event);
        }}
        placeholder={placeholder}
        ref={setInputNode}
        spellCheck={false}
        type="search"
        value={value}
      />
      {(busy && busyIndicator) || hasValue || shortcutHint ? (
        <span className="search-field-trailing">
          {busy && busyIndicator ? (
            <span aria-label="正在搜索" className="search-field-busy" role="status">
              {busyIndicator}
            </span>
          ) : null}
          {shortcutHint && !hasValue ? (
            <kbd aria-hidden="true" className="search-field-shortcut">
              {shortcutHint}
            </kbd>
          ) : null}
          {hasValue ? (
            <button
              aria-label="清空搜索"
              className="search-field-clear"
              onClick={() => {
                onChange("");
                onClear?.();
                localRef.current?.focus();
              }}
              onMouseDown={(event) => event.preventDefault()}
              type="button"
            >
              <X aria-hidden="true" size={12} />
            </button>
          ) : null}
        </span>
      ) : null}
    </div>
  );
}
