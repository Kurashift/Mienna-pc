import { useCallback, useEffect, useState } from "react";

export type ShortcutAction =
  | "toggleFullscreen"
  | "focusSearch"
  | "randomFiltered"
  | "randomGoodDoujin"
  | "toggleHud"
  | "toggleOverview"
  | "toggleEpisodes"
  | "toggleGoodDoujin"
  | "toggleFlag"
  | "randomBack"
  | "prevEpisode"
  | "nextEpisode"
  | "cycleMode"
  | "toggleOffset";

export type ShortcutScope = "global" | "shelf" | "reader";

export interface ShortcutDef {
  action: ShortcutAction;
  label: string;
  scope: ShortcutScope;
  defaultKey: string;
}

export type ShortcutMap = Record<ShortcutAction, string>;

export const SHORTCUT_DEFS: ShortcutDef[] = [
  // 全局与书架
  {
    action: "toggleFullscreen",
    label: "切换全屏",
    scope: "global",
    defaultKey: "F11",
  },
  {
    action: "focusSearch",
    label: "聚焦搜索框",
    scope: "shelf",
    defaultKey: "/",
  },
  {
    action: "randomFiltered",
    label: "普通筛选池随机",
    scope: "global",
    defaultKey: "R",
  },
  {
    action: "randomGoodDoujin",
    label: "好本子随机池",
    scope: "global",
    defaultKey: "G",
  },
  // 阅读器
  {
    action: "toggleOverview",
    label: "打开/关闭缩略页",
    scope: "reader",
    defaultKey: "V",
  },
  {
    action: "toggleEpisodes",
    label: "打开/关闭选集",
    scope: "reader",
    defaultKey: "C",
  },
  {
    action: "toggleGoodDoujin",
    label: "标为/移出好本子",
    scope: "reader",
    defaultKey: "B",
  },
  {
    action: "toggleFlag",
    label: "添加/取消标记",
    scope: "reader",
    defaultKey: "K",
  },
  {
    action: "randomBack",
    label: "退回上一随机",
    scope: "reader",
    defaultKey: "Backspace",
  },
  {
    action: "prevEpisode",
    label: "上一集",
    scope: "reader",
    defaultKey: "[",
  },
  {
    action: "nextEpisode",
    label: "下一集",
    scope: "reader",
    defaultKey: "]",
  },
  {
    action: "toggleHud",
    label: "隐藏/显示工具栏",
    scope: "reader",
    defaultKey: "H",
  },
  {
    action: "cycleMode",
    label: "切换阅读模式",
    scope: "reader",
    defaultKey: "M",
  },
  {
    action: "toggleOffset",
    label: "切换双页封面偏移",
    scope: "reader",
    defaultKey: "O",
  },
];

export const DEFAULT_SHORTCUTS: ShortcutMap = SHORTCUT_DEFS.reduce(
  (acc, def) => {
    acc[def.action] = def.defaultKey;
    return acc;
  },
  {} as ShortcutMap,
);

const SHORTCUTS_STORAGE_KEY = "mienna.shortcuts.v1";
const SHORTCUTS_EVENT = "mienna:shortcuts-changed";

const MODIFIER_KEYS = new Set(["Control", "Shift", "Alt", "Meta"]);

function normalizeKeyToken(rawKey: string): string {
  if (rawKey === " ") return "Space";
  if (rawKey.length === 1) return rawKey.toUpperCase();
  if (/^F([1-9]|1[0-2])$/i.test(rawKey)) return rawKey.toUpperCase();
  return rawKey;
}

/** 将一次键盘事件录制为标准按键字符串，例如 `F11`、`R`、`Shift+R`、`Ctrl+F`；纯修饰键或 Esc 返回 null。 */
export function keyboardEventToBinding(e: KeyboardEvent): string | null {
  if (MODIFIER_KEYS.has(e.key) || e.key === "Escape") return null;

  const parts: string[] = [];
  if (e.ctrlKey || e.metaKey) parts.push("Ctrl");
  if (e.altKey) parts.push("Alt");
  // 对于单字符标点（如 / [ ]）不强行加 Shift，字母或功能键则保留 Shift
  const isPrintableSymbol =
    e.key.length === 1 && !/^[a-zA-Z0-9 ]$/.test(e.key);
  if (e.shiftKey && !isPrintableSymbol) parts.push("Shift");

  parts.push(normalizeKeyToken(e.key));
  return parts.join("+");
}

/** 判断当前按键事件是否命中指定绑定字符串。 */
export function matchesShortcut(e: KeyboardEvent, binding: string): boolean {
  if (!binding) return false;
  const tokens = binding.split("+").filter(Boolean);
  if (tokens.length === 0) return false;

  let expectCtrl = false;
  let expectAlt = false;
  let expectShift = false;
  let mainKey = "";

  for (const tok of tokens) {
    if (tok === "Ctrl") expectCtrl = true;
    else if (tok === "Alt") expectAlt = true;
    else if (tok === "Shift") expectShift = true;
    else mainKey = tok;
  }
  if (!mainKey) return false;

  if ((e.ctrlKey || e.metaKey) !== expectCtrl) return false;
  if (e.altKey !== expectAlt) return false;

  const isPrintableSymbol =
    mainKey.length === 1 && !/^[a-zA-Z0-9]$/.test(mainKey);
  if (!isPrintableSymbol && e.shiftKey !== expectShift) return false;

  return normalizeKeyToken(e.key) === normalizeKeyToken(mainKey);
}

/** 将按键绑定格式化为界面展示文案。 */
export function formatShortcutLabel(binding: string): string {
  if (!binding) return "未设置";
  return binding
    .replace(/\bBackspace\b/g, "退格")
    .replace(/\bSpace\b/g, "空格")
    .replace(/\bArrowLeft\b/g, "←")
    .replace(/\bArrowRight\b/g, "→")
    .replace(/\bArrowUp\b/g, "↑")
    .replace(/\bArrowDown\b/g, "↓");
}

export function loadShortcuts(): ShortcutMap {
  try {
    const raw = localStorage.getItem(SHORTCUTS_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_SHORTCUTS };
    const parsed = JSON.parse(raw) as Partial<ShortcutMap>;
    const merged: ShortcutMap = { ...DEFAULT_SHORTCUTS };
    for (const def of SHORTCUT_DEFS) {
      const custom = parsed[def.action];
      if (typeof custom === "string") {
        merged[def.action] = custom;
      }
    }
    return merged;
  } catch {
    return { ...DEFAULT_SHORTCUTS };
  }
}

export function saveShortcuts(next: ShortcutMap): void {
  try {
    localStorage.setItem(SHORTCUTS_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // 忽略
  }
  window.dispatchEvent(new Event(SHORTCUTS_EVENT));
}

export function useShortcuts(): {
  shortcuts: ShortcutMap;
  updateShortcut: (action: ShortcutAction, binding: string) => void;
  resetShortcuts: () => void;
} {
  const [shortcuts, setShortcuts] = useState<ShortcutMap>(loadShortcuts);

  useEffect(() => {
    const onChange = () => setShortcuts(loadShortcuts());
    window.addEventListener(SHORTCUTS_EVENT, onChange);
    return () => window.removeEventListener(SHORTCUTS_EVENT, onChange);
  }, []);

  const updateShortcut = useCallback(
    (action: ShortcutAction, binding: string) => {
      const next = { ...loadShortcuts(), [action]: binding };
      setShortcuts(next);
      saveShortcuts(next);
    },
    [],
  );

  const resetShortcuts = useCallback(() => {
    const next = { ...DEFAULT_SHORTCUTS };
    setShortcuts(next);
    saveShortcuts(next);
  }, []);

  return { shortcuts, updateShortcut, resetShortcuts };
}

// ============================================================
// 关闭窗口行为偏好（每次询问 / 最小化到托盘 / 直接退出）
// ============================================================

export type CloseBehavior = "ask" | "tray" | "exit";

const CLOSE_BEHAVIOR_KEY = "mienna.window.closeBehavior";
const CLOSE_BEHAVIOR_EVENT = "mienna:close-behavior-changed";

export function loadCloseBehavior(): CloseBehavior {
  try {
    const raw = localStorage.getItem(CLOSE_BEHAVIOR_KEY);
    if (raw === "ask" || raw === "tray" || raw === "exit") return raw;
  } catch {
    // 忽略
  }
  return "ask";
}

export function saveCloseBehavior(next: CloseBehavior): void {
  try {
    localStorage.setItem(CLOSE_BEHAVIOR_KEY, next);
  } catch {
    // 忽略
  }
  window.dispatchEvent(new Event(CLOSE_BEHAVIOR_EVENT));
}

export function useCloseBehavior(): [
  CloseBehavior,
  (next: CloseBehavior) => void,
] {
  const [behavior, setBehavior] = useState<CloseBehavior>(loadCloseBehavior);

  useEffect(() => {
    const onChange = () => setBehavior(loadCloseBehavior());
    window.addEventListener(CLOSE_BEHAVIOR_EVENT, onChange);
    return () => window.removeEventListener(CLOSE_BEHAVIOR_EVENT, onChange);
  }, []);

  const update = useCallback((next: CloseBehavior) => {
    setBehavior(next);
    saveCloseBehavior(next);
  }, []);

  return [behavior, update];
}
