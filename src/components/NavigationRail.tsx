import {
  BookOpen,
  Clock,
  FolderTree,
  Moon,
  Settings,
  Sun,
  Wrench,
} from "lucide-react";

export type NavTab = "library" | "browse" | "history" | "manage" | "settings";
export type ThemeId = "mihon-dark" | "mihon-light";

interface NavigationRailProps {
  activeTab: NavTab;
  onSelectTab: (tab: NavTab) => void;
  theme: ThemeId;
  onToggleTheme: () => void;
}

const NAV_ITEMS: Array<{
  id: NavTab;
  label: string;
  icon: typeof BookOpen;
}> = [
  { id: "library", label: "书架", icon: BookOpen },
  { id: "browse", label: "目录", icon: FolderTree },
  { id: "history", label: "历史", icon: Clock },
  { id: "manage", label: "整理", icon: Wrench },
  { id: "settings", label: "设置", icon: Settings },
];

export function NavigationRail({
  activeTab,
  onSelectTab,
  theme,
  onToggleTheme,
}: NavigationRailProps) {
  return (
    <aside className="flex h-full w-20 shrink-0 flex-col items-center justify-between border-r border-outline-variant/60 bg-surface-container py-4">
      <div className="flex w-full flex-col items-center gap-5">
        <div
          className="flex h-10 w-10 items-center justify-center rounded-xl bg-primary-container text-sm font-semibold tracking-wider text-on-primary-container"
          title="Mienna PC"
        >
          M
        </div>

        <nav className="flex w-full flex-col items-center gap-2" aria-label="主导航">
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
                  className={`flex h-8 w-14 items-center justify-center rounded-full transition-colors ${
                    active
                      ? "bg-secondary-container text-on-secondary-container"
                      : "text-on-surface-variant group-hover:bg-surface-container-high group-hover:text-on-surface"
                  }`}
                >
                  <Icon className="h-[18px] w-[18px]" strokeWidth={active ? 2.2 : 1.8} />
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
    </aside>
  );
}
