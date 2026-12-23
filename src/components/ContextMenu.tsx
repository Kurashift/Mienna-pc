import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { backdropCloseProps } from "../utils/backdropClose";
import type { LucideIcon } from "lucide-react";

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
  const menuRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: x, top: y });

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
        onClose();
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    const onScroll = () => onClose();

    window.addEventListener("mousedown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      window.removeEventListener("mousedown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [onClose]);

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
      {entries.map((entry) => {
        if (entry.type === "divider") {
          return (
            <div
              key={entry.id}
              className="my-1 h-px bg-outline-variant/35"
            />
          );
        }
        const Icon = entry.icon;
        return (
          <button
            key={entry.id}
            type="button"
            role="menuitem"
            disabled={entry.disabled}
            onClick={() => {
              onClose();
              entry.onSelect();
            }}
            className={`flex w-full cursor-pointer items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-[12px] leading-4 transition-colors disabled:cursor-not-allowed disabled:opacity-45 ${
              entry.danger
                ? "text-error hover:bg-error-container/60"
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
