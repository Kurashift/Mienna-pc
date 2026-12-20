import {
  BookOpen,
  Bookmark,
  Clock,
  Laptop,
  Moon,
  Settings,
  Smartphone,
  Sun,
} from "lucide-react";
import type { LibrarySourceMode } from "../api/client";

export type NavTab = "library" | "lists" | "history" | "settings";
export type ThemeId = "mihon-dark" | "mihon-light";

interface NavigationRailProps {
  activeTab: NavTab;
  onSelectTab: (tab: NavTab) => void;
  theme: ThemeId;
  onToggleTheme: () => void;
  sourceMode: LibrarySourceMode;
  phoneConfigured: boolean;
  phoneDeviceName: string;
  onToggleSourceMode: () => void;
  hasUpdate?: boolean;
}

const NAV_ITEMS: Array<{
  id: NavTab;
  label: string;
  icon: typeof BookOpen;
}> = [
  { id: "library", label: "书架", icon: BookOpen },
  { id: "lists", label: "清单", icon: Bookmark },
  { id: "history", label: "历史", icon: Clock },
  { id: "settings", label: "设置", icon: Settings },
];

export function NavigationRail({
  activeTab,
  onSelectTab,
  theme,
  onToggleTheme,
  sourceMode,
  phoneConfigured,
  phoneDeviceName,
  onToggleSourceMode,
  hasUpdate = false,
}: NavigationRailProps) {
  return (
    <aside className="flex h-full w-20 shrink-0 flex-col items-center justify-between border-r border-outline-variant/60 bg-surface-container py-4">
      <div className="flex w-full flex-col items-center gap-5">
        <div
          className="flex h-10 w-10 items-center justify-center rounded-xl bg-primary-container text-sm font-semibold tracking-wider text-on-primary-container"
          title="Mienna"
        >
          M
        </div>

        <nav
          className="flex w-full flex-col items-center gap-2"
          aria-label="主导航"
        >
          {NAV_ITEMS.map(({ id, label, icon: Icon }) => {
            const active = activeTab === id;
            return (
              <button
                key={id}
                type="button"
                onClick={() => onSelectTab(id)}
                className="group flex w-full cursor-pointer flex-col items-center gap-1 py-1 focus:outline-none"
                aria-current={active ? "page" : undefined}
              >
                <span
                  className={`relative flex h-8 w-14 items-center justify-center rounded-full transition-colors ${
                    active
                      ? "bg-secondary-container text-on-secondary-container"
                      : "text-on-surface-variant group-hover:bg-surface-container-high group-hover:text-on-surface"
                  }`}
                >
                  <Icon
                    className="h-[18px] w-[18px]"
                    strokeWidth={active ? 2.2 : 1.8}
                  />
                  {id === "settings" && hasUpdate && (
                    <span className="absolute top-1.5 right-3.5 h-1.5 w-1.5 rounded-full bg-primary" />
                  )}
                </span>
                <span
                  className={`text-[11px] font-medium ${
                    active ? "text-on-surface" : "text-on-surface-variant"
                  }`}
                >
                  {label}
                </span>
              </button>
            );
          })}
        </nav>
      </div>

      <div className="flex flex-col items-center gap-3">
        {phoneConfigured && (
          <button
            type="button"
            onClick={onToggleSourceMode}
            title={
              sourceMode === "remote"
                ? `正在直连手机主库（${phoneDeviceName || "Mihon"}），点击切回电脑本机库`
                : `点击切换到手机主库（${phoneDeviceName || "Mihon"}）`
            }
            className={`flex cursor-pointer flex-col items-center gap-1 rounded-xl px-2 py-1.5 text-[10px] font-medium transition-colors ${
              sourceMode === "remote"
                ? "bg-primary text-on-primary"
                : "bg-surface-container-high text-on-surface-variant hover:text-on-surface"
            }`}
          >
            {sourceMode === "remote" ? (
              <Smartphone className="h-4 w-4" />
            ) : (
              <Laptop className="h-4 w-4" />
            )}
            <span>{sourceMode === "remote" ? "手机库" : "本机库"}</span>
          </button>
        )}

        <button
          type="button"
          onClick={onToggleTheme}
          title={theme === "mihon-dark" ? "切换浅色主题" : "切换深色主题"}
          className="flex h-10 w-10 cursor-pointer items-center justify-center rounded-full text-on-surface-variant transition-colors hover:bg-surface-container-high hover:text-on-surface"
        >
          {theme === "mihon-dark" ? (
            <Sun className="h-[18px] w-[18px]" />
          ) : (
            <Moon className="h-[18px] w-[18px]" />
          )}
        </button>
      </div>
    </aside>
  );
}
