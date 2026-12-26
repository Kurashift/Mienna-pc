import { useEffect, useRef, useState, type ReactNode } from "react";
import { ArrowLeftRight, CheckCheck, ChevronUp, X } from "lucide-react";

export interface SelectionActionItem {
  id: string;
  label: string;
  icon?: ReactNode;
  onClick: () => void;
  disabled?: boolean;
  tone?: "default" | "accent" | "good_doujin";
  title?: string;
}

export interface SelectionMenuOption {
  id: string;
  label: string;
  icon?: ReactNode;
  onClick: () => void;
  disabled?: boolean;
}

export interface SelectionMenuAction {
  id: string;
  label: string;
  icon?: ReactNode;
  options: SelectionMenuOption[];
  disabled?: boolean;
}

export interface SelectionDangerAction {
  label: string;
  icon?: ReactNode;
  onClick: () => void;
  disabled?: boolean;
  title?: string;
}

export interface SelectionActionBarProps {
  selectedCount: number;
  unitLabel?: string;
  busy?: boolean;
  onSelectAll: () => void;
  onInvertSelection: () => void;
  onClear: () => void;
  actions: SelectionActionItem[];
  menus?: SelectionMenuAction[];
  dangerAction?: SelectionDangerAction;
}

/**
 * 全站统一的多选底部悬浮操作条：
 * - 单行不换行（w-max 规避 left-1/2 在 Chromium 中 50vw 强制换行变形）；
 * - 左侧固定「退出 / 已选数 / 全选 / 反选」，中间收束核心操作与阅读状态折叠菜单，右侧隔离危险操作。
 */
export function SelectionActionBar({
  selectedCount,
  unitLabel = "项",
  busy = false,
  onSelectAll,
  onInvertSelection,
  onClear,
  actions,
  menus = [],
  dangerAction,
}: SelectionActionBarProps) {
  const [openMenuId, setOpenMenuId] = useState<string | null>(null);
  const barRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!openMenuId) return;
    const onPointerDown = (e: PointerEvent) => {
      if (barRef.current && !barRef.current.contains(e.target as Node)) {
        setOpenMenuId(null);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpenMenuId(null);
      }
    };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [openMenuId]);

  if (selectedCount <= 0) return null;

  return (
    <div
      ref={barRef}
      data-no-marquee="true"
      className="fixed bottom-5 left-1/2 z-40 flex w-max max-w-[calc(100vw-96px)] -translate-x-1/2 flex-nowrap items-center gap-1 rounded-2xl border border-outline-variant/55 bg-surface-container-high/96 px-2 py-1.5 text-xs text-on-surface shadow-2xl backdrop-blur-md"
    >
      {/* 左侧：退出 + 选中数量 + 紧凑全选/反选 */}
      <button
        type="button"
        onClick={onClear}
        title="退出多选 (Esc)"
        className="flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-xl text-on-surface-variant transition-colors hover:bg-surface-container-highest hover:text-on-surface"
      >
        <X className="h-4 w-4" />
      </button>

      <span className="shrink-0 whitespace-nowrap rounded-xl bg-primary/14 px-2.5 py-1 font-mono text-[12px] font-semibold text-primary">
        已选 {selectedCount} {unitLabel}
      </span>

      <button
        type="button"
        onClick={onSelectAll}
        disabled={busy}
        title="全选 (Ctrl+A)"
        className="flex h-8 shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap rounded-xl px-2 text-on-surface-variant transition-colors hover:bg-surface-container-highest hover:text-on-surface disabled:opacity-50"
      >
        <CheckCheck className="h-3.5 w-3.5" />
        <span className="hidden xl:inline">全选</span>
      </button>

      <button
        type="button"
        onClick={onInvertSelection}
        disabled={busy}
        title="反选"
        className="flex h-8 shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap rounded-xl px-2 text-on-surface-variant transition-colors hover:bg-surface-container-highest hover:text-on-surface disabled:opacity-50"
      >
        <ArrowLeftRight className="h-3.5 w-3.5" />
        <span className="hidden xl:inline">反选</span>
      </button>

      {(actions.length > 0 || menus.length > 0 || dangerAction) && (
        <div className="mx-1 h-4 w-px shrink-0 bg-outline-variant/45" />
      )}

      {/* 中间核心动作 */}
      {actions.map((item) => {
        const toneClass =
          item.tone === "good_doujin"
            ? "text-good-doujin hover:bg-good-doujin/14"
            : item.tone === "accent"
              ? "text-primary hover:bg-primary/14"
              : "text-on-surface hover:bg-surface-container-highest";
        return (
          <button
            key={item.id}
            type="button"
            disabled={busy || item.disabled}
            onClick={() => {
              setOpenMenuId(null);
              item.onClick();
            }}
            title={item.title ?? item.label}
            className={`flex h-8 shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-xl px-2.5 font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-45 ${toneClass}`}
          >
            {item.icon}
            <span>{item.label}</span>
          </button>
        );
      })}

      {/* 折叠操作菜单（仅 1 项时直接退化为一键直点按钮，不弹只有一行的废菜单） */}
      {menus.map((menu) => {
        if (menu.options.length === 0) return null;
        if (menu.options.length === 1) {
          const single = menu.options[0];
          return (
            <button
              key={menu.id}
              type="button"
              disabled={busy || menu.disabled || single.disabled}
              onClick={() => {
                setOpenMenuId(null);
                single.onClick();
              }}
              title={single.label}
              className="flex h-8 shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-xl px-2.5 font-medium text-on-surface transition-colors hover:bg-surface-container-highest disabled:cursor-not-allowed disabled:opacity-45"
            >
              {single.icon ?? menu.icon}
              <span>{single.label}</span>
            </button>
          );
        }
        const isOpen = openMenuId === menu.id;
        return (
          <div key={menu.id} className="relative shrink-0">
            <button
              type="button"
              disabled={busy || menu.disabled}
              onClick={() => setOpenMenuId((prev) => (prev === menu.id ? null : menu.id))}
              className={`flex h-8 shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-xl px-2.5 font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-45 ${
                isOpen
                  ? "bg-secondary-container text-on-secondary-container"
                  : "text-on-surface hover:bg-surface-container-highest"
              }`}
            >
              {menu.icon}
              <span>{menu.label}</span>
              <ChevronUp
                className={`h-3.5 w-3.5 text-on-surface-variant transition-transform ${
                  isOpen ? "rotate-180" : ""
                }`}
              />
            </button>

            {isOpen && (
              <div className="absolute bottom-full left-1/2 z-50 mb-2 min-w-[164px] -translate-x-1/2 rounded-xl border border-outline-variant/60 bg-surface-container-high p-1 shadow-2xl">
                {menu.options.map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    disabled={busy || opt.disabled}
                    onClick={() => {
                      setOpenMenuId(null);
                      opt.onClick();
                    }}
                    className="flex w-full cursor-pointer items-center gap-2 whitespace-nowrap rounded-lg px-2.5 py-2 text-left text-xs font-medium text-on-surface transition-colors hover:bg-surface-container-highest disabled:cursor-not-allowed disabled:opacity-45"
                  >
                    {opt.icon}
                    <span>{opt.label}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        );
      })}

      {/* 右侧隔离危险操作 */}
      {dangerAction && (
        <>
          <div className="mx-1 h-4 w-px shrink-0 bg-outline-variant/45" />
          <button
            type="button"
            disabled={busy || dangerAction.disabled}
            onClick={() => {
              setOpenMenuId(null);
              dangerAction.onClick();
            }}
            title={dangerAction.title ?? dangerAction.label}
            className="flex h-8 shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-xl px-2.5 font-medium text-error transition-colors hover:bg-error-container hover:text-on-error-container disabled:cursor-not-allowed disabled:opacity-45"
          >
            {dangerAction.icon}
            <span>{dangerAction.label}</span>
          </button>
        </>
      )}
    </div>
  );
}
