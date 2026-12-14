import { useCallback, useEffect, useState } from "react";
import { fetchHealth } from "./api/client";
import {
  BackendStatusPanel,
  type HealthState,
} from "./components/BackendStatusPanel";
import {
  NavigationRail,
  type NavTab,
  type ThemeId,
} from "./components/NavigationRail";

const TAB_TITLES: Record<NavTab, string> = {
  library: "书架",
  browse: "目录",
  history: "历史",
  settings: "设置",
};

export function App() {
  const [activeTab, setActiveTab] = useState<NavTab>("library");
  const [theme, setTheme] = useState<ThemeId>("mihon-dark");
  const [health, setHealth] = useState<HealthState>({ status: "loading" });

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
  }, [theme]);

  const checkHealth = useCallback(async (signal?: AbortSignal) => {
    setHealth({ status: "loading" });
    try {
      const result = await fetchHealth(signal);
      if (!signal?.aborted) {
        setHealth({ status: "ok", result });
      }
    } catch (err) {
      if (signal?.aborted) {
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      setHealth({ status: "error", message });
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void checkHealth(controller.signal);
    return () => controller.abort();
  }, [checkHealth]);

  const handleToggleTheme = () => {
    setTheme((prev) => (prev === "mihon-dark" ? "mihon-light" : "mihon-dark"));
  };

  return (
    <div className="flex h-full w-full overflow-hidden bg-background text-on-surface">
      <NavigationRail
        activeTab={activeTab}
        onSelectTab={setActiveTab}
        theme={theme}
        onToggleTheme={handleToggleTheme}
      />

      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-14 shrink-0 items-center justify-between border-b border-outline-variant/60 bg-surface-container-lowest/60 px-6">
          <div className="flex items-center gap-3">
            <h1 className="text-base font-semibold tracking-tight text-on-surface">
              {TAB_TITLES[activeTab]}
            </h1>
            <span className="rounded-md bg-surface-container-high px-2 py-0.5 text-[11px] font-medium text-on-surface-variant">
              P0 骨架
            </span>
          </div>

          <div className="flex items-center gap-2 text-xs text-on-surface-variant">
            <span
              className={`h-2 w-2 rounded-full ${
                health.status === "ok"
                  ? "bg-tertiary"
                  : health.status === "loading"
                    ? "bg-primary"
                    : "bg-error"
              }`}
            />
            <span>
              {health.status === "ok"
                ? `SQLite ${health.result.data.database.journal_mode.toUpperCase()} · v${health.result.data.database.schema_version}`
                : health.status === "loading"
                  ? "连接中"
                  : "未连接"}
            </span>
          </div>
        </header>

        <main className="flex flex-1 flex-col items-center justify-center overflow-auto p-6">
          <BackendStatusPanel
            health={health}
            onRefresh={() => void checkHealth()}
          />
        </main>
      </div>
    </div>
  );
}

export default App;
