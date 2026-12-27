import { useCallback, useId, useState, type ReactNode } from "react";
import { DisclosureButton } from "../../design/SectionDisclosure";

const COLLAPSE_STORAGE_KEY = "mangoo.inspector.sections.v1";

function readCollapsedSections(): Record<string, boolean> {
  try {
    const raw = window.localStorage.getItem(COLLAPSE_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as Record<string, boolean>) : {};
  } catch {
    return {};
  }
}

function writeCollapsedSection(sectionId: string, collapsed: boolean) {
  try {
    const current = readCollapsedSections();
    current[sectionId] = collapsed;
    window.localStorage.setItem(COLLAPSE_STORAGE_KEY, JSON.stringify(current));
  } catch {
    // Ignore storage errors.
  }
}

export function InspectorSection({
  badge,
  children,
  defaultCollapsed = false,
  extra,
  id,
  tag,
  title
}: {
  badge?: ReactNode;
  children: ReactNode;
  defaultCollapsed?: boolean;
  extra?: ReactNode;
  id: string;
  tag?: string;
  title: string;
}) {
  const labelId = useId();
  const [collapsed, setCollapsed] = useState<boolean>(() => {
    const stored = readCollapsedSections()[id];
    return typeof stored === "boolean" ? stored : defaultCollapsed;
  });

  const toggle = useCallback(() => {
    setCollapsed((current) => {
      const next = !current;
      writeCollapsedSection(id, next);
      return next;
    });
  }, [id]);

  return (
    <section
      aria-labelledby={labelId}
      className="inspector-section"
      data-collapsed={collapsed ? "true" : "false"}
      data-section-id={id}
    >
      <div className="inspector-section-header">
        <DisclosureButton
          aria-expanded={!collapsed}
          label={title}
          labelId={labelId}
          onClick={toggle}
        >
          {tag ? <span className="inspector-section-tag">{tag}</span> : null}
          {badge !== undefined && badge !== null ? (
            <span className="inspector-section-badge">{badge}</span>
          ) : null}
        </DisclosureButton>
        {extra ? <div className="inspector-section-header-extra">{extra}</div> : null}
      </div>
      <div
        aria-hidden={collapsed || undefined}
        className="inspector-section-collapse"
        data-collapsed={collapsed ? "true" : "false"}
      >
        <div className="inspector-section-collapse-inner">
          <div className="inspector-section-body">{children}</div>
        </div>
      </div>
    </section>
  );
}
