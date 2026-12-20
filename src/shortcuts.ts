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
  defaultKeys: string[];
}

export type ShortcutMap = Record<ShortcutAction, string[]>;

export const SHORTCUT_DEFS: ShortcutDef[] = [
  // 全局与书架
  {
    action: "toggleFullscreen",
    label: "切换全屏",
    scope: "global",
    defaultKeys: ["F11"],
  },
  {
    action: "focusSearch",
    label: "聚焦搜索框",
    scope: "shelf",
    defaultKeys: ["Ctrl+F"],
  },
  {
    action: "randomFiltered",
    label: "普通筛选池随机",
    scope: "global",
    defaultKeys: ["Z", "."],
  },
  {
    action: "randomGoodDoujin",
    label: "好本子随机池",
    scope: "global",
    defaultKeys: ["X", "/"],
  },
  // 阅读器
  {
    action: "toggleOverview",
    label: "打开/关闭缩略页",
    scope: "reader",
    defaultKeys: ["V"],
  },
  {
    action: "toggleEpisodes",
    label: "打开/关闭选集",
    scope: "reader",
    defaultKeys: ["C"],
  },
  {
    action: "toggleGoodDoujin",
    label: "标为/移出好本子",
    scope: "reader",
    defaultKeys: ["B"],
  },
  {
    action: "toggleFlag",
    label: "添加/取消标记",
    scope: "reader",
    defaultKeys: ["K"],
  },
  {
    action: "randomBack",
    label: "退回上一随机",
    scope: "reader",
    defaultKeys: ["Backspace"],
  },
  {
    action: "prevEpisode",
    label: "上一集",
    scope: "reader",
    defaultKeys: ["["],
  },
  {
    action: "nextEpisode",
    label: "下一集",
    scope: "reader",
    defaultKeys: ["]"],
  },
  {
    action: "toggleHud",
    label: "隐藏/显示工具栏",
    scope: "reader",
    defaultKeys: ["H"],
  },
  {
    action: "cycleMode",
    label: "切换阅读模式",
    scope: "reader",
    defaultKeys: ["M"],
  },
  {
    action: "toggleOffset",
    label: "切换双页封面偏移",
    scope: "reader",
    defaultKeys: ["O"],
  },
];

export const DEFAULT_SHORTCUTS: ShortcutMap = SHORTCUT_DEFS.reduce(
  (acc, def) => {
    acc[def.action] = [...def.defaultKeys];
    return acc;
  },
  {} as ShortcutMap,
);

const SHORTCUTS_STORAGE_KEY_V1 = "mienna.shortcuts.v1";
const SHORTCUTS_STORAGE_KEY = "mienna.shortcuts.v2";
const SHORTCUTS_EVENT = "mienna:shortcuts-changed";

const MODIFIER_KEYS = new Set(["Control", "Shift", "Alt", "Meta"]);

function normalizeKeyToken(rawKey: string): string {
  if (rawKey === " ") return "Space";
  if (rawKey === "。" || rawKey === ">") return ".";
  if (rawKey === "?" || rawKey === "？" || rawKey === "、") return "/";
  if (rawKey.length === 1) return rawKey.toUpperCase();
  if (/^F([1-9]|1[0-2])$/i.test(rawKey)) return rawKey.toUpperCase();
  return rawKey;
}

/** 物理键位回退：在中文输入法下 `e.key` 可能是 `"Process"` 或全角符号，优先用 `e.code` 识别。 */
function resolvePhysicalKeyToken(e: KeyboardEvent): string {
  if (e.code === "Period") return ".";
  if (e.code === "Slash") return "/";
  if (e.code === "BracketLeft") return "[";
  if (e.code === "BracketRight") return "]";
  if (/^Key([A-Z])$/.test(e.code)) {
    return e.code.slice(3);
  }
  if (/^Digit([0-9])$/.test(e.code)) {
    return e.code.slice(5);
  }
  return normalizeKeyToken(e.key);
}

/** 将一次键盘事件录制为标准按键字符串，例如 `F11`、`Z`、`.`、`/`、`Ctrl+F`；纯修饰键或 Esc 返回 null。 */
export function keyboardEventToBinding(e: KeyboardEvent): string | null {
  if (MODIFIER_KEYS.has(e.key) || e.key === "Escape") return null;

  const mainToken =
    e.key === "Process" || e.key === "Unidentified" || e.key === "。" || e.key === "？" || e.key === "、"
      ? resolvePhysicalKeyToken(e)
      : normalizeKeyToken(e.key);

  if (!mainToken || mainToken === "Process" || mainToken === "Unidentified") {
    return null;
  }

  const parts: string[] = [];
  if (e.ctrlKey || e.metaKey) parts.push("Ctrl");
  if (e.altKey) parts.push("Alt");
  const isPrintableSymbol =
    mainToken.length === 1 && !/^[a-zA-Z0-9 ]$/.test(mainToken);
  if (e.shiftKey && !isPrintableSymbol) parts.push("Shift");

  parts.push(mainToken);
  return parts.join("+");
}

function matchesSingleBinding(e: KeyboardEvent, binding: string): boolean {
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

  const normalizedExpected = normalizeKeyToken(mainKey);
  const isPrintableSymbol =
    normalizedExpected.length === 1 && !/^[a-zA-Z0-9]$/.test(normalizedExpected);
  if (!isPrintableSymbol && e.shiftKey !== expectShift) return false;

  if (normalizeKeyToken(e.key) === normalizedExpected) {
    return true;
  }

  // 兼容中文输入法与物理键位（如 `.` 句号、`/` 问号键、以及 `KeyZ`/`KeyX` 等）
  return resolvePhysicalKeyToken(e) === normalizedExpected;
}

/** 判断当前按键事件是否命中指定绑定（支持单键或主/副多键数组）。 */
export function matchesShortcut(
  e: KeyboardEvent,
  bindings: string | string[],
): boolean {
  if (Array.isArray(bindings)) {
    return bindings.some((b) => matchesSingleBinding(e, b));
  }
  return matchesSingleBinding(e, bindings);
}

function formatSingleBinding(binding: string): string {
  if (!binding) return "";
  if (binding === "/") return "?";
  return binding
    .replace(/\bBackspace\b/g, "退格")
    .replace(/\bSpace\b/g, "空格")
    .replace(/\bArrowLeft\b/g, "←")
    .replace(/\bArrowRight\b/g, "→")
    .replace(/\bArrowUp\b/g, "↑")
    .replace(/\bArrowDown\b/g, "↓");
}

/** 将按键绑定（单键或双键数组）格式化为界面展示文案，例如 `Z / .`、`X / ?`。 */
export function formatShortcutLabel(bindings: string | string[]): string {
  const list = (Array.isArray(bindings) ? bindings : [bindings]).filter(Boolean);
  if (list.length === 0) return "未设置";
  return list.map(formatSingleBinding).join(" / ");
}

function cloneDefaults(): ShortcutMap {
  const out = {} as ShortcutMap;
  for (const def of SHORTCUT_DEFS) {
    out[def.action] = [...def.defaultKeys];
  }
  return out;
}

function normalizeBindingList(val: unknown): string[] | null {
  if (typeof val === "string") {
    const clean = val.trim();
    return clean ? [clean] : [];
  }
  if (Array.isArray(val)) {
    const out: string[] = [];
    for (const item of val) {
      if (typeof item === "string" && item.trim()) {
        const clean = item.trim();
        if (!out.includes(clean)) out.push(clean);
      }
    }
    return out;
  }
  return null;
}

/** 从旧版 v1 单键配置温和迁移至 v2 双手双键：仅替换仍为旧默认值的键，保留用户主动改过的键。 */
function migrateFromV1(): ShortcutMap | null {
  try {
    const rawV1 = localStorage.getItem(SHORTCUTS_STORAGE_KEY_V1);
    if (!rawV1) return null;
    const parsed = JSON.parse(rawV1) as Partial<Record<ShortcutAction, string>>;
    const migrated = cloneDefaults();

    for (const def of SHORTCUT_DEFS) {
      const prev = parsed[def.action];
      if (typeof prev !== "string") continue;

      if (def.action === "focusSearch" && prev === "/") {
        migrated.focusSearch = [...def.defaultKeys];
      } else if (def.action === "randomFiltered" && prev === "R") {
        migrated.randomFiltered = [...def.defaultKeys];
      } else if (def.action === "randomGoodDoujin" && prev === "G") {
        migrated.randomGoodDoujin = [...def.defaultKeys];
      } else {
        migrated[def.action] = prev.trim() ? [prev.trim()] : [];
      }
    }

    localStorage.setItem(SHORTCUTS_STORAGE_KEY, JSON.stringify(migrated));
    return migrated;
  } catch {
    return null;
  }
}

export function loadShortcuts(): ShortcutMap {
  try {
    const raw = localStorage.getItem(SHORTCUTS_STORAGE_KEY);
    if (!raw) {
      return migrateFromV1() ?? cloneDefaults();
    }
    const parsed = JSON.parse(raw) as Partial<Record<ShortcutAction, unknown>>;
    const merged = cloneDefaults();
    for (const def of SHORTCUT_DEFS) {
      const list = normalizeBindingList(parsed[def.action]);
      if (list !== null) {
        merged[def.action] = list;
      }
    }
    return merged;
  } catch {
    return cloneDefaults();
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
  updateShortcut: (action: ShortcutAction, binding: string, slotIndex?: number) => void;
  removeShortcutSlot: (action: ShortcutAction, slotIndex: number) => void;
  resetShortcuts: () => void;
} {
  const [shortcuts, setShortcuts] = useState<ShortcutMap>(loadShortcuts);

  useEffect(() => {
    const onChange = () => setShortcuts(loadShortcuts());
    window.addEventListener(SHORTCUTS_EVENT, onChange);
    return () => window.removeEventListener(SHORTCUTS_EVENT, onChange);
  }, []);

  const updateShortcut = useCallback(
    (action: ShortcutAction, binding: string, slotIndex = 0) => {
      const current = loadShortcuts();
      const prevList = [...(current[action] ?? [])];
      const clean = binding.trim();
      if (!clean) return;
      while (prevList.length <= slotIndex) {
        prevList.push("");
      }
      prevList[slotIndex] = clean;
      // 去重并过滤空位
      const deduped: string[] = [];
      for (const b of prevList) {
        if (b && !deduped.includes(b)) deduped.push(b);
      }
      const next = { ...current, [action]: deduped.slice(0, 2) };
      setShortcuts(next);
      saveShortcuts(next);
    },
    [],
  );

  const removeShortcutSlot = useCallback(
    (action: ShortcutAction, slotIndex: number) => {
      const current = loadShortcuts();
      const prevList = [...(current[action] ?? [])];
      if (slotIndex < 0 || slotIndex >= prevList.length) return;
      prevList.splice(slotIndex, 1);
      const next = { ...current, [action]: prevList };
      setShortcuts(next);
      saveShortcuts(next);
    },
    [],
  );

  const resetShortcuts = useCallback(() => {
    const next = cloneDefaults();
    setShortcuts(next);
    saveShortcuts(next);
  }, []);

  return { shortcuts, updateShortcut, removeShortcutSlot, resetShortcuts };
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
