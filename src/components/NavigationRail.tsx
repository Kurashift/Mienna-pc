import type { ComponentType } from "react";
import {
  Cloud,
  History,
  Laptop,
  List,
  LocateFixed,
  Moon,
  Play,
  Settings,
  Smartphone,
  Sun,
} from "lucide-react";
import type { LibrarySourceMode } from "../api/client";
import { MiennaLogo } from "./MiennaLogo";
import { LocalFolderIcon } from "./MihonIcons";

export type NavTab = "library" | "lists" | "history" | "settings";
export type LibraryRailActionMode = "default" | "locate" | "resume";

export interface SyncIndicatorState {
  status: "off" | "active" | "syncing" | "pending" | "error";
  label: string;
}

interface NavigationRailProps {
  activeTab: NavTab;
  onSelectTab: (tab: NavTab) => void;
  onGoHome: () => void;
  libraryActionMode?: LibraryRailActionMode;
  isDark: boolean;
  onToggleTheme: () => void;
  sourceMode: LibrarySourceMode;
  phoneConfigured: boolean;
  phoneDeviceName: string;
  onToggleSourceMode: () => void;
  syncIndicator: SyncIndicatorState;
  onOpenSyncSettings: () => void;
  hasUpdate?: boolean;
}

const NAV_ITEMS: Array<{
  id: NavTab;
  label: string;
  icon: ComponentType<{ className?: string; strokeWidth?: number }>;
}> = [
  { id: "library", label: "藏库", icon: LocalFolderIcon },
  { id: "lists", label: "清单", icon: List },
  { id: "history", label: "历史", icon: History },
  { id: "settings", label: "设置", icon: Settings },
];

export function NavigationRail({
  activeTab,
  onSelectTab,
  onGoHome,
  libraryActionMode = "default",
  isDark,
  onToggleTheme,
  sourceMode,
  phoneConfigured,
  phoneDeviceName,
  onToggleSourceMode,
  syncIndicator,
  onOpenSyncSettings,
  hasUpdate = false,
}: NavigationRailProps) {
  return (
    <aside className="flex h-full w-20 shrink-0 flex-col items-center justify-between border-r border-outline-variant/60 bg-surface-container py-4">
      <div className="flex w-full flex-col items-center gap-5">
        <button
          type="button"
          onClick={onGoHome}
          title="回到藏库主页"
          aria-label="回到藏库主页"
          className="flex h-10 w-10 cursor-pointer items-center justify-center rounded-2xl transition-transform duration-150 hover:scale-105 active:scale-95 focus:outline-none"
        >
          <MiennaLogo className="h-10 w-10" />
        </button>

        <nav
          className="flex w-full flex-col items-center gap-2"
          aria-label="主导航"
        >
          {NAV_ITEMS.map(({ id, label, icon: Icon }) => {
            const isLibrary = id === "library";
            const isResume = isLibrary && libraryActionMode === "resume";
            const isLocate = isLibrary && libraryActionMode === "locate";
            const active = activeTab === id || isResume;
            const itemTitle = isResume
              ? "快速回到该作者上次读到的篇目与页码（返回藏库：点左上角 ← / 鼠标侧键 / Esc）"
              : isLocate
                ? "点击定位并高亮上次访问的作品；再点一次直接进入"
                : label;

            return (
              <button
                key={id}
                type="button"
                onClick={() => onSelectTab(id)}
                title={itemTitle}
                className="group flex w-full cursor-pointer flex-col items-center gap-1 py-1 focus:outline-none active:scale-95 transition-transform duration-150"
                aria-current={active ? "page" : undefined}
              >
                <span
                  className={`relative flex h-8 w-14 items-center justify-center rounded-full transition-all duration-200 ${
                    isResume
                      ? "animate-rail-breathe bg-primary text-on-primary shadow-md group-hover:brightness-105"
                      : isLocate
                        ? "bg-secondary-container text-on-secondary-container ring-1 ring-secondary/45 group-hover:bg-secondary/22 group-hover:text-secondary group-hover:ring-secondary/80"
                        : active
                          ? "bg-secondary-container text-on-secondary-container"
                          : "text-on-surface-variant group-hover:bg-surface-container-high group-hover:text-on-surface"
                  }`}
                >
                  {isResume ? (
                    <Play
                      className="h-[17px] w-[17px] translate-x-[1px] transition-transform duration-200 group-hover:scale-110"
                      fill="currentColor"
                      strokeWidth={2}
                    />
                  ) : isLocate ? (
                    <>
                      <Icon
                        className="h-[18px] w-[18px] transition-all duration-200 group-hover:scale-75 group-hover:opacity-0"
                        strokeWidth={2.2}
                      />
                      <LocateFixed
                        className="absolute h-[17px] w-[17px] scale-75 opacity-0 transition-all duration-200 group-hover:scale-105 group-hover:opacity-100"
                        strokeWidth={2.2}
                      />
                    </>
                  ) : (
                    <Icon
                      className="h-[18px] w-[18px]"
                      strokeWidth={active ? 2.2 : 1.8}
                    />
                  )}
                  {id === "settings" && hasUpdate && (
                    <span className="absolute top-1.5 right-3.5 h-1.5 w-1.5 rounded-full bg-primary" />
                  )}
                </span>
                <span
                  className={`relative text-[11px] font-medium transition-colors ${
                    isResume
                      ? "text-primary font-semibold"
                      : active
                        ? "text-on-surface"
                        : "text-on-surface-variant"
                  }`}
                >
                  {isResume ? (
                    "续读"
                  ) : isLocate ? (
                    <>
                      <span className="transition-opacity duration-150 group-hover:opacity-0">
                        {label}
                      </span>
                      <span className="pointer-events-none absolute inset-0 text-center text-secondary opacity-0 transition-opacity duration-150 group-hover:opacity-100">
                        定位
                      </span>
                    </>
                  ) : (
                    label
                  )}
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

        {syncIndicator.status !== "off" && (
          <button
            type="button"
            onClick={onOpenSyncSettings}
            title={syncIndicator.label}
            aria-label={syncIndicator.label}
            className={`relative flex h-10 w-10 cursor-pointer items-center justify-center rounded-full transition-colors ${
              syncIndicator.status === "syncing"
                ? "bg-primary-container/50 text-primary hover:bg-primary-container/75"
                : syncIndicator.status === "error"
                  ? "text-error hover:bg-surface-container-high"
                  : "text-on-surface-variant hover:bg-surface-container-high hover:text-on-surface"
            }`}
          >
            <Cloud
              className={`h-[18px] w-[18px] ${
                syncIndicator.status === "syncing" ? "animate-pulse" : ""
              }`}
            />
            {syncIndicator.status === "syncing" ? (
              <span className="absolute top-2 right-2 flex h-2 w-2 items-center justify-center">
                <span className="absolute h-2.5 w-2.5 animate-ping rounded-full bg-primary/70" />
                <span className="relative h-1.5 w-1.5 rounded-full bg-primary" />
              </span>
            ) : syncIndicator.status === "error" ? (
              <span className="absolute top-2 right-2 h-2 w-2 rounded-full bg-error" />
            ) : syncIndicator.status === "pending" ? (
              <span className="absolute top-2 right-2 h-1.5 w-1.5 rounded-full bg-secondary" />
            ) : (
              <span className="absolute top-2 right-2 h-1.5 w-1.5 rounded-full bg-tertiary" />
            )}
          </button>
        )}

        <button
          type="button"
          onClick={onToggleTheme}
          title={isDark ? "切换浅色主题" : "切换深色主题"}
          className="flex h-10 w-10 cursor-pointer items-center justify-center rounded-full text-on-surface-variant transition-colors hover:bg-surface-container-high hover:text-on-surface"
        >
          {isDark ? (
            <Sun className="h-[18px] w-[18px]" />
          ) : (
            <Moon className="h-[18px] w-[18px]" />
          )}
        </button>
      </div>
    </aside>
  );
}
