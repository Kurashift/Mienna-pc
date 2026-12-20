import type { CSSProperties } from "react";
import { Check } from "lucide-react";
import {
  APP_THEMES,
  resolveThemeTokens,
  type AppThemeDefinition,
  type AppThemeId,
  type AppearanceSettings,
  type ThemeMode,
} from "../theme";

interface AppearancePanelProps {
  settings: AppearanceSettings;
  isDark: boolean;
  onChangeMode: (mode: ThemeMode) => void;
  onChangeAppTheme: (theme: AppThemeId) => void;
  onChangeAmoled: (amoled: boolean) => void;
}

const MODE_OPTIONS: Array<{ id: ThemeMode; label: string }> = [
  { id: "system", label: "跟随系统" },
  { id: "light", label: "浅色" },
  { id: "dark", label: "深色" },
];

function ThemePreviewCard({
  theme,
  selected,
  isDark,
  amoled,
  onSelect,
}: {
  theme: AppThemeDefinition;
  selected: boolean;
  isDark: boolean;
  amoled: boolean;
  onSelect: () => void;
}) {
  const tokens = resolveThemeTokens(theme.id, isDark, amoled);

  // 为每张预览卡注入独立作用域色板变量，严格对齐 Mihon AppThemePreviewItem 构图
  const previewVars = {
    "--pv-bg": tokens.background,
    "--pv-on-surface": tokens.onSurface,
    "--pv-primary": tokens.primary,
    "--pv-on-primary": tokens.onPrimary,
    "--pv-secondary": tokens.secondary,
    "--pv-tertiary": tokens.tertiary,
    "--pv-surface-container": tokens.surfaceContainer,
    "--pv-outline-variant": tokens.outlineVariant,
    "--pv-cover": isDark ? tokens.surfaceContainerHighest : tokens.outlineVariant,
  } as CSSProperties;

  return (
    <button
      type="button"
      onClick={onSelect}
      aria-pressed={selected}
      className="group flex cursor-pointer flex-col items-center gap-2 text-center focus:outline-none"
      style={previewVars}
    >
      {/* 外框：选中态采用该主题 primary，未选中态采用 outlineVariant */}
      <div
        className="w-full aspect-[9/14] rounded-[16px] p-[3px] transition-transform duration-150 group-hover:-translate-y-0.5"
        style={{
          border: `3px solid ${selected ? "var(--pv-primary)" : "var(--pv-outline-variant)"}`,
        }}
      >
        <div
          className="flex h-full w-full flex-col overflow-hidden rounded-[11px]"
          style={{ backgroundColor: "var(--pv-bg)" }}
        >
          {/* 顶部应用栏 */}
          <div className="flex h-8 shrink-0 items-center justify-between gap-1.5 px-2 pt-1.5">
            <div
              className="h-3.5 w-[64%] rounded-[5px]"
              style={{ backgroundColor: "var(--pv-on-surface)" }}
            />
            {selected ? (
              <span
                className="flex h-4 w-4 shrink-0 items-center justify-center rounded-full"
                style={{
                  backgroundColor: "var(--pv-primary)",
                  color: "var(--pv-on-primary)",
                }}
              >
                <Check className="h-2.5 w-2.5" strokeWidth={3} />
              </span>
            ) : (
              <span className="h-4 w-4 shrink-0" />
            )}
          </div>

          {/* 书架 2:3 封面占位 + Mihon 标志性双色角标（tertiary + secondary） */}
          <div className="flex-1 px-2 pt-1">
            <div
              className="relative aspect-[2/3] w-[52%] rounded-[5px] p-1"
              style={{ backgroundColor: "var(--pv-cover)" }}
            >
              <div className="flex h-2.5 w-5 overflow-hidden rounded-[3px]">
                <span
                  className="h-full w-1/2"
                  style={{ backgroundColor: "var(--pv-tertiary)" }}
                />
                <span
                  className="h-full w-1/2"
                  style={{ backgroundColor: "var(--pv-secondary)" }}
                />
              </div>
            </div>
          </div>

          {/* 底部导航条 */}
          <div
            className="flex h-6 shrink-0 items-center gap-1.5 px-2"
            style={{ backgroundColor: "var(--pv-surface-container)" }}
          >
            <span
              className="h-3 w-3 shrink-0 rounded-full"
              style={{ backgroundColor: "var(--pv-primary)" }}
            />
            <span
              className="h-2.5 flex-1 rounded-[4px] opacity-60"
              style={{ backgroundColor: "var(--pv-on-surface)" }}
            />
          </div>
        </div>
      </div>

      {/* 主题名 */}
      <span
        className={`w-full truncate text-xs transition-colors ${
          selected
            ? "font-medium text-on-surface"
            : "text-on-surface-variant group-hover:text-on-surface"
        }`}
      >
        {theme.label}
      </span>
    </button>
  );
}

export function AppearancePanel({
  settings,
  isDark,
  onChangeMode,
  onChangeAppTheme,
  onChangeAmoled,
}: AppearancePanelProps) {
  const amoledDisabled = settings.mode === "light";

  return (
    <div className="flex flex-col gap-5">
      <h2 className="text-base font-semibold text-on-surface">外观</h2>

      <section className="flex flex-col gap-6 rounded-2xl bg-surface-container-low p-5">
        {/* 主题模式：对齐 Mihon MultiChoiceSegmentedButtonRow */}
        <div className="flex flex-col gap-3">
          <div className="text-xs font-medium text-primary">主题</div>
          <div
            className="grid grid-cols-3 divide-x divide-outline-variant/80 overflow-hidden rounded-full border border-outline-variant/80"
            role="radiogroup"
            aria-label="明暗模式"
          >
            {MODE_OPTIONS.map((opt) => {
              const active = settings.mode === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  onClick={() => onChangeMode(opt.id)}
                  className={`flex h-9 cursor-pointer items-center justify-center gap-1.5 text-xs transition-colors ${
                    active
                      ? "bg-secondary-container font-medium text-on-secondary-container"
                      : "bg-transparent text-on-surface-variant hover:bg-surface-container-high/60 hover:text-on-surface"
                  }`}
                >
                  {active && <Check className="h-3.5 w-3.5 shrink-0" strokeWidth={2.4} />}
                  <span>{opt.label}</span>
                </button>
              );
            })}
          </div>
        </div>

        {/* 应用主题网格：复刻 Mihon AppThemePreferenceWidget 实时预览卡片 */}
        <div className="grid grid-cols-3 gap-x-3.5 gap-y-4 sm:grid-cols-4 md:grid-cols-5">
          {APP_THEMES.map((theme) => (
            <ThemePreviewCard
              key={theme.id}
              theme={theme}
              selected={settings.appTheme === theme.id}
              isDark={isDark}
              amoled={settings.amoled}
              onSelect={() => onChangeAppTheme(theme.id)}
            />
          ))}
        </div>

        <div className="h-px bg-outline-variant/40" />

        {/* 纯黑深色模式开关：对齐 Mihon pref_dark_theme_pure_black */}
        <div
          className={`flex items-center justify-between gap-4 transition-opacity ${
            amoledDisabled ? "opacity-45" : ""
          }`}
        >
          <span className="text-sm text-on-surface">纯黑深色模式</span>
          <button
            type="button"
            role="switch"
            aria-checked={settings.amoled}
            disabled={amoledDisabled}
            onClick={() => onChangeAmoled(!settings.amoled)}
            className={`relative h-5 w-9 rounded-full transition-colors ${
              amoledDisabled ? "cursor-not-allowed" : "cursor-pointer"
            } ${
              settings.amoled && !amoledDisabled
                ? "bg-primary"
                : "bg-surface-container-highest"
            }`}
          >
            <span
              className={`absolute top-0.5 left-0.5 h-4 w-4 rounded-full transition-transform ${
                settings.amoled && !amoledDisabled
                  ? "translate-x-4 bg-on-primary"
                  : "translate-x-0 bg-on-surface-variant"
              }`}
            />
          </button>
        </div>
      </section>
    </div>
  );
}
