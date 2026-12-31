import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  AnchoredOverlay,
  OverlayMenuExpandableSection,
  OverlayMenuItem,
  OverlayMenuList,
  pointOverlayAnchor,
  useOverlayStack,
} from "../../design/overlays";

const SUBMENU_HOVER_CLOSE_DELAY_MS = 180;

export interface ContextMenuItem {
  id: string;
  label?: ReactNode;
  icon?: ReactNode;
  separator?: boolean;
  disabled?: boolean;
  danger?: boolean;
  onSelect?: () => void;
  renderSubmenu?: (
    anchor: HTMLElement,
    onClose: () => void,
    onDismissAll: () => void,
    options?: { autoFocus: boolean; open?: boolean },
  ) => ReactNode;
  renderExpandable?: (onDismissAll: () => void) => ReactNode;
  expandedWidth?: number;
  expandableId?: string;
  expandableClassName?: string;
  expandableAriaLabel?: string;
}

interface ContextMenuProps {
  x: number;
  y: number;
  items: ContextMenuItem[];
  onDismiss: () => void;
  open?: boolean;
  restoreFocusTarget?: HTMLElement | null;
  /** Accessible label for the menu wrapper (`role="menu"`). */
  ariaLabel?: string;
}

export function ContextMenu({
  x,
  y,
  items,
  onDismiss,
  open = true,
  restoreFocusTarget,
  ariaLabel = "文件与目录操作",
}: ContextMenuProps) {
  const overlays = useOverlayStack();
  const retainedPropsRef = useRef<{ x: number; y: number; items: ContextMenuItem[] }>({
    x,
    y,
    items,
  });
  if (open) {
    retainedPropsRef.current = { x, y, items };
  }
  const activeX = open ? x : retainedPropsRef.current.x;
  const activeY = open ? y : retainedPropsRef.current.y;
  const activeItems = open ? items : retainedPropsRef.current.items;
  const anchor = useMemo(() => pointOverlayAnchor(activeX, activeY), [activeX, activeY]);
  const [submenu, setSubmenu] = useState<{
    item: ContextMenuItem;
    anchor: HTMLElement;
    autoFocus: boolean;
  } | null>(null);
  const lastSubmenuRef = useRef<{
    item: ContextMenuItem;
    anchor: HTMLElement;
    autoFocus: boolean;
  } | null>(null);
  if (open && submenu) {
    lastSubmenuRef.current = submenu;
  }
  const [expandedItemId, setExpandedItemId] = useState<string | null>(null);
  const closeTimerRef = useRef<number | null>(null);

  const cancelSubmenuClose = () => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  };

  const dismissOpenSubmenuSync = () => {
    const openNestedCount = document.querySelectorAll(
      '[data-overlay-layer-kind="nested"]:not([aria-hidden="true"]):not([data-overlay-state="closing"])',
    ).length;
    for (let index = 0; index < openNestedCount; index += 1) {
      if (!overlays.dismissTop()) return false;
    }
    return true;
  };

  const scheduleSubmenuClose = () => {
    if (submenu === null) return;
    cancelSubmenuClose();
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null;
      if (dismissOpenSubmenuSync()) {
        setSubmenu(null);
      }
    }, SUBMENU_HOVER_CLOSE_DELAY_MS);
  };

  const openSubmenu = (item: ContextMenuItem, anchorEl: HTMLElement, autoFocus: boolean) => {
    cancelSubmenuClose();
    if (submenu && submenu.item.id === item.id) {
      if (submenu.anchor !== anchorEl || (autoFocus && !submenu.autoFocus)) {
        setSubmenu({ item, anchor: anchorEl, autoFocus: submenu.autoFocus || autoFocus });
      }
      return;
    }
    if (submenu && !dismissOpenSubmenuSync()) {
      return;
    }
    setSubmenu({ item, anchor: anchorEl, autoFocus });
  };

  useEffect(() => {
    cancelSubmenuClose();
    setSubmenu(null);
    setExpandedItemId(null);
  }, [activeX, activeY, open]);

  useEffect(() => () => cancelSubmenuClose(), []);

  useEffect(() => {
    if (!submenu) {
      cancelSubmenuClose();
      return;
    }
    const handleMouseOver = (event: Event) => {
      if (!(event.target instanceof Element)) return;
      const layer = event.target.closest<HTMLElement>("[data-overlay-layer-kind]");
      if (layer && layer.id !== "context-menu-root") {
        cancelSubmenuClose();
      }
    };
    document.addEventListener("mouseover", handleMouseOver, true);
    return () => {
      document.removeEventListener("mouseover", handleMouseOver, true);
    };
  }, [submenu]);

  const expandedItem = activeItems.find(
    (item) => item.id === expandedItemId && item.renderExpandable && !item.disabled,
  ) ?? null;

  const renderedSubmenu = open ? (submenu ?? lastSubmenuRef.current) : lastSubmenuRef.current;
  const submenuOpen = open && submenu !== null;

  return (
    <><AnchoredOverlay
      anchor={open ? anchor : null}
      ariaLabel={ariaLabel}
      className="context-menu"
      dismissFamilyOnEscape
      fitToViewport
      id="context-menu-root"
      onDismiss={onDismiss}
      onPresenceChange={(present) => {
        if (!present) {
          lastSubmenuRef.current = null;
        }
      }}
      open={open}
      placement="bottom-start"
      preferredWidth={expandedItem ? (expandedItem.expandedWidth ?? 328) : 212}
      restoreFocusTarget={restoreFocusTarget}
      role="group"
      rootId="context-menu"
    >
      <OverlayMenuList ariaLabel={ariaLabel}>
        {activeItems.map((item) => {
          if (item.separator) {
            return <div className="overlay-menu-separator" key={item.id} role="separator" />;
          }
          const expandable = Boolean(item.renderExpandable);
          const hasSubmenu = Boolean(item.renderSubmenu);
          const isExpanded = expandable && !item.disabled && expandedItemId === item.id;
          const isSubmenuOpen = hasSubmenu && !item.disabled && submenu?.item.id === item.id;
          return (
            <Fragment key={item.id}>
              <OverlayMenuItem
                aria-controls={expandable ? item.expandableId : undefined}
                aria-expanded={hasSubmenu ? isSubmenuOpen : undefined}
                danger={item.danger}
                disabled={item.disabled}
                disclosure={expandable}
                expanded={isExpanded}
                icon={item.icon}
                submenu={hasSubmenu}
                onMouseEnter={(event) => {
                  if (item.disabled) return;
                  if (item.renderSubmenu) {
                    openSubmenu(item, event.currentTarget, false);
                  } else if (submenu !== null) {
                    scheduleSubmenuClose();
                  }
                }}
                onClick={(event) => {
                  if (item.renderSubmenu) {
                    event.currentTarget.focus();
                    openSubmenu(item, event.currentTarget, true);
                  } else if (expandable) {
                    cancelSubmenuClose();
                    if (submenu && !dismissOpenSubmenuSync()) return;
                    setSubmenu(null);
                    setExpandedItemId((current) => (current === item.id ? null : item.id));
                  } else {
                    cancelSubmenuClose();
                    item.onSelect?.();
                  }
                }}
                onKeyDown={(event) => {
                  if (item.renderSubmenu && event.key === "ArrowRight") {
                    event.preventDefault();
                    event.stopPropagation();
                    openSubmenu(item, event.currentTarget, true);
                  }
                }}
                role="menuitem"
              >
                {item.label}
              </OverlayMenuItem>
              {expandable && item.renderExpandable ? (
                <OverlayMenuExpandableSection
                  ariaLabel={item.expandableAriaLabel}
                  className={item.expandableClassName}
                  expanded={isExpanded}
                  id={item.expandableId}
                >
                  {item.renderExpandable(onDismiss)}
                </OverlayMenuExpandableSection>
              ) : null}
            </Fragment>
          );
        })}
      </OverlayMenuList>
    </AnchoredOverlay>
    {renderedSubmenu?.item.renderSubmenu?.(
      renderedSubmenu.anchor,
      () => {
        cancelSubmenuClose();
        setSubmenu(null);
      },
      () => {
        cancelSubmenuClose();
        setSubmenu(null);
        onDismiss();
      },
      { autoFocus: renderedSubmenu.autoFocus, open: submenuOpen },
    )}</>
  );
}
