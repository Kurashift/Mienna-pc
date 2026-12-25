import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { backdropCloseProps } from "../utils/backdropClose";
import type { LucideIcon } from "lucide-react";
import {
  matchesContextMenuShortcut,
  matchesShortcut,
  resolveNavDirection,
  useShortcuts,
} from "../shortcuts";

/** 计算键盘焦点卡片在视口中的右键菜单弹出坐标（优先落在卡片中偏右下方）。 */
export function getCardContextMenuAnchor(
  container: HTMLElement | null,
  navIndex: number,
): { x: number; y: number } {
  const el = container?.querySelector<HTMLElement>(
    `[data-kb-nav-index="${navIndex}"]`,
  );
  if (el) {
    const r = el.getBoundingClientRect();
    return {
      x: Math.round(r.left + Math.min(r.width * 0.65, 220)),
      y: Math.round(r.top + Math.min(r.height * 0.55, 110)),
    };
  }
  return {
    x: Math.round(window.innerWidth * 0.42),
    y: Math.round(window.innerHeight * 0.35),
  };
}

export type ContextMenuEntry =
  | {
      type: "divider";
      id: string;
    }
  | {
      type: "item";
      id: string;
      label: string;
      icon?: LucideIcon;
      iconClassName?: string;
      danger?: boolean;
      disabled?: boolean;
      onSelect: () => void;
    };

interface ContextMenuProps {
  x: number;
  y: number;
  header?: string;
  entries: ContextMenuEntry[];
  onClose: () => void;
}

export function ContextMenu({
  x,
  y,
  header,
  entries,
  onClose,
}: ContextMenuProps) {
  const { shortcuts } = useShortcuts();
  const menuRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: x, top: y });
  const [activeIndex, setActiveIndex] = useState<number>(-1);

  const actionableIndices = useMemo(() => {
    const out: number[] = [];
    entries.forEach((entry, idx) => {
      if (entry.type === "item" && !entry.disabled) {
        out.push(idx);
      }
    });
    return out;
  }, [entries]);

  const activeIndexRef = useRef(activeIndex);
  activeIndexRef.current = activeIndex;
  const entriesRef = useRef(entries);
  entriesRef.current = entries;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useLayoutEffect(() => {
    const el = menuRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const pad = 10;
    const left = Math.max(
      pad,
      Math.min(x, window.innerWidth - rect.width - pad),
    );
    const top = Math.max(
      pad,
      Math.min(y, window.innerHeight - rect.height - pad),
    );
    setPos({ left, top });
  }, [x, y, entries.length]);

  useEffect(() => {
    const onPointerDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        onCloseRef.current();
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (
        e.key === "Escape" ||
        matchesShortcut(e, shortcuts.goBack) ||
        matchesContextMenuShortcut(e, shortcuts)
      ) {
        e.preventDefault();
        e.stopPropagation();
        onCloseRef.current();
        return;
      }

      const dir = resolveNavDirection(e);
      if (dir === "up" || dir === "down") {
        e.preventDefault();
        e.stopPropagation();
        if (actionableIndices.length === 0) return;
        const cur = activeIndexRef.current;
        const posInActionable = actionableIndices.indexOf(cur);
        if (posInActionable < 0) {
          setActiveIndex(
            dir === "down"
              ? actionableIndices[0]
              : actionableIndices[actionableIndices.length - 1],
          );
        } else {
          const delta = dir === "down" ? 1 : -1;
          const nextPos =
            (posInActionable + delta + actionableIndices.length) %
            actionableIndices.length;
          setActiveIndex(actionableIndices[nextPos]);
        }
        return;
      }

      if (matchesShortcut(e, shortcuts.confirm)) {
        e.preventDefault();
        e.stopPropagation();
        const cur = activeIndexRef.current;
        const target =
          cur >= 0
            ? entriesRef.current[cur]
            : actionableIndices.length > 0
              ? entriesRef.current[actionableIndices[0]]
              : undefined;
        if (target && target.type === "item" && !target.disabled) {
          onCloseRef.current();
          target.onSelect();
        }
      }
    };
    const onScroll = () => onCloseRef.current();

    window.addEventListener("mousedown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      window.removeEventListener("mousedown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [actionableIndices, shortcuts]);

  return (
    <div
      ref={menuRef}
      role="menu"
      onClick={(e) => e.stopPropagation()}
      onContextMenu={(e) => e.preventDefault()}
      style={{ left: pos.left, top: pos.top }}
      className="fixed z-50 flex min-w-48 max-w-68 flex-col overflow-hidden rounded-xl border border-outline-variant/55 bg-surface-container-high/98 p-1 text-xs shadow-2xl ring-1 ring-outline-variant/20 backdrop-blur-md"
    >
      {header && (
        <div className="mb-1 truncate border-b border-outline-variant/35 px-2.5 pt-1 pb-1.5 text-[11px] font-medium text-on-surface-variant">
          {header}
        </div>
      )}
      {entries.map((entry, idx) => {
        if (entry.type === "divider") {
          return (
            <div
              key={entry.id}
              className="my-1 h-px bg-outline-variant/35"
            />
          );
        }
        const Icon = entry.icon;
        const isActive = activeIndex === idx;
        return (
          <button
            key={entry.id}
            type="button"
            role="menuitem"
            disabled={entry.disabled}
            onMouseEnter={() => {
              if (!entry.disabled) setActiveIndex(idx);
            }}
            onClick={() => {
              onClose();
              entry.onSelect();
            }}
            className={`flex w-full cursor-pointer items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-[12px] leading-4 transition-colors disabled:cursor-not-allowed disabled:opacity-45 ${
              entry.danger
                ? isActive
                  ? "bg-error-container/75 text-error"
                  : "text-error hover:bg-error-container/60"
                : isActive
                  ? "bg-surface-container-highest text-on-surface"
                  : "text-on-surface hover:bg-surface-container-highest"
            }`}
          >
            {Icon && (
              <Icon
                className={`h-3.5 w-3.5 shrink-0 ${
                  entry.iconClassName ??
                  (entry.danger ? "text-error" : "text-on-surface-variant")
                }`}
              />
            )}
            <span className="truncate">{entry.label}</span>
          </button>
        );
      })}
    </div>
  );
}

interface ConfirmDialogProps {
  title: string;
  description: string;
  detail?: string;
  confirmLabel?: string;
  danger?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

export function ConfirmDialog({
  title,
  description,
  detail,
  confirmLabel = "确认",
  danger = false,
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onCancel();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onCancel]);

  return (
    <div
      {...backdropCloseProps(onCancel)}
      className="fixed inset-0 z-50 flex items-center justify-center bg-surface-container-lowest/75 p-4 backdrop-blur-xs"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="flex w-full max-w-md flex-col gap-3 rounded-2xl border border-outline-variant/70 bg-surface-container-high p-5 shadow-2xl"
      >
        <h3 className="text-sm font-semibold text-on-surface">{title}</h3>
        <p className="text-xs leading-relaxed text-on-surface-variant">
          {description}
        </p>
        {detail && (
          <div className="truncate rounded-lg bg-surface-container px-3 py-2 font-mono text-[11px] text-on-surface-variant select-text">
            {detail}
          </div>
        )}
        <div className="mt-1 flex justify-end gap-2">
          <button
            type="button"
            onClick={onCancel}
            className="cursor-pointer rounded-full bg-surface-container px-4 py-1.5 text-xs font-medium text-on-surface-variant hover:bg-surface-container-highest hover:text-on-surface"
          >
            取消
          </button>
          <button
            type="button"
            onClick={onConfirm}
            className={`cursor-pointer rounded-full px-4 py-1.5 text-xs font-medium transition-opacity hover:opacity-90 ${
              danger
                ? "bg-error-container text-on-error-container"
                : "bg-primary text-on-primary"
            }`}
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}

interface PromptDialogProps {
  title: string;
  placeholder?: string;
  initialValue: string;
  hint?: string;
  confirmLabel?: string;
  onSubmit: (value: string) => void;
  onCancel: () => void;
}

export function PromptDialog({
  title,
  placeholder,
  initialValue,
  hint,
  confirmLabel = "保存",
  onSubmit,
  onCancel,
}: PromptDialogProps) {
  const [value, setValue] = useState(initialValue);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onCancel();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onCancel]);

  return (
    <div
      {...backdropCloseProps(onCancel)}
      className="fixed inset-0 z-50 flex items-center justify-center bg-surface-container-lowest/75 p-4 backdrop-blur-xs"
    >
      <form
        onClick={(e) => e.stopPropagation()}
        onSubmit={(e) => {
          e.preventDefault();
          onSubmit(value);
        }}
        className="flex w-full max-w-md flex-col gap-3 rounded-2xl border border-outline-variant/70 bg-surface-container-high p-5 shadow-2xl"
      >
        <h3 className="text-sm font-semibold text-on-surface">{title}</h3>
        <input
          type="text"
          value={value}
          onChange={(e) => setValue(e.target.value)}
          placeholder={placeholder}
          autoFocus
          className="h-9 rounded-xl bg-surface-container px-3 text-xs text-on-surface placeholder:text-on-surface-variant/60 focus:bg-surface-container-highest focus:outline-none"
        />
        {hint && (
          <p className="text-[11px] text-on-surface-variant">{hint}</p>
        )}
        <div className="mt-1 flex justify-end gap-2">
          <button
            type="button"
            onClick={onCancel}
            className="cursor-pointer rounded-full bg-surface-container px-4 py-1.5 text-xs font-medium text-on-surface-variant hover:bg-surface-container-highest hover:text-on-surface"
          >
            取消
          </button>
          <button
            type="submit"
            className="cursor-pointer rounded-full bg-primary px-4 py-1.5 text-xs font-medium text-on-primary hover:opacity-90"
          >
            {confirmLabel}
          </button>
        </div>
      </form>
    </div>
  );
}
