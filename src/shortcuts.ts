import { useCallback, useEffect, useState } from "react";

export type ShortcutAction =
  | "goBack"
  | "confirm"
  | "prevEpisode"
  | "nextEpisode"
  | "toggleFullscreen"
  | "focusSearch"
  | "randomFiltered"
  | "randomGoodDoujin"
  | "randomBack"
  | "randomInWork"
  | "toggleGoodDoujin"
  | "toggleFlag"
  | "toggleOverview"
  | "toggleHud"
  | "cycleMode"
  | "toggleOffset";

export type ShortcutScope = "global" | "shelf" | "reader";
export type ShortcutGroup = "navigation" | "random" | "reader";

export interface ShortcutDef {
  action: ShortcutAction;
  label: string;
  hint?: string;
  scope: ShortcutScope;
  group: ShortcutGroup;
  defaultKeys: string[];
}

export type ShortcutMap = Record<ShortcutAction, string[]>;

export const MAX_SHORTCUT_SLOTS = 3;

export const SHORTCUT_GROUPS: Array<{ id: ShortcutGroup; label: string }> = [
  { id: "navigation", label: "导航与切集" },
  { id: "random", label: "随机与收藏" },
  { id: "reader", label: "阅读工具" },
];

export const SHORTCUT_DEFS: ShortcutDef[] = [
  // 1. 导航与切集（左手 / 右手主区 / 右手小键盘三态同构）
  {
    action: "goBack",
    label: "高频返回 / 关闭浮层",
    hint: "Esc 始终保留为全局兜底",
    scope: "global",
    group: "navigation",
    defaultKeys: ["Tab", "Backspace", "Numpad0"],
  },
  {
    action: "confirm",
    label: "确认打开 / 阅读器选集",
    hint: "列表确认进入；阅读正文开关选集抽屉",
    scope: "global",
    group: "navigation",
    defaultKeys: ["Space", "Enter", "Numpad5"],
  },
  {
    action: "prevEpisode",
    label: "上一集（全模式）",
    hint: "双页、单页、条漫与放大态统一生效",
    scope: "reader",
    group: "navigation",
    defaultKeys: ["Q", "[", "Numpad7"],
  },
  {
    action: "nextEpisode",
    label: "下一集（全模式）",
    hint: "双页、单页、条漫与放大态统一生效",
    scope: "reader",
    group: "navigation",
    defaultKeys: ["E", "]", "Numpad9"],
  },
  {
    action: "toggleFullscreen",
    label: "切换全屏",
    scope: "global",
    group: "navigation",
    defaultKeys: ["F", "\\", "F11"],
  },
  {
    action: "focusSearch",
    label: "聚焦搜索框",
    scope: "shelf",
    group: "navigation",
    defaultKeys: ["Ctrl+F"],
  },

  // 2. 随机与收藏（底排同向三连 Z X C ↔ , . /）
  {
    action: "randomFiltered",
    label: "普通筛选池随机",
    scope: "global",
    group: "random",
    defaultKeys: ["Z", ",", "Numpad1"],
  },
  {
    action: "randomGoodDoujin",
    label: "珍藏随机池",
    scope: "global",
    group: "random",
    defaultKeys: ["X", ".", "Numpad3"],
  },
  {
    action: "randomBack",
    label: "退回上一随机",
    scope: "reader",
    group: "random",
    defaultKeys: ["C", "/", "NumpadDecimal"],
  },
  {
    action: "randomInWork",
    label: "同作者 / 合集内随机",
    scope: "reader",
    group: "random",
    defaultKeys: ["Shift+Z", "Shift+,"],
  },
  {
    action: "toggleGoodDoujin",
    label: "标为 / 移出珍藏",
    scope: "reader",
    group: "random",
    defaultKeys: ["R", "'"],
  },
  {
    action: "toggleFlag",
    label: "打开标记清单",
    scope: "reader",
    group: "random",
    defaultKeys: ["G", ";"],
  },

  // 3. 阅读工具
  {
    action: "toggleOverview",
    label: "打开 / 关闭缩略页",
    scope: "reader",
    group: "reader",
    defaultKeys: ["V", "P"],
  },
  {
    action: "toggleHud",
    label: "隐藏 / 显示工具栏",
    scope: "reader",
    group: "reader",
    defaultKeys: ["H"],
  },
  {
    action: "cycleMode",
    label: "切换阅读模式",
    scope: "reader",
    group: "reader",
    defaultKeys: ["M"],
  },
  {
    action: "toggleOffset",
    label: "切换双页封面偏移",
    scope: "reader",
    group: "reader",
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

const SHORTCUTS_STORAGE_KEY_V2 = "mienna.shortcuts.v2";
const SHORTCUTS_STORAGE_KEY = "mienna.shortcuts.v3";
const SHORTCUTS_EVENT = "mienna:shortcuts-changed";

const MODIFIER_KEYS = new Set(["Control", "Shift", "Alt", "Meta"]);

/** 判断事件目标是否处于可输入控件中（输入态放行全部字母、空格、Tab 与退格）。 */
export function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (target.isContentEditable) return true;
  return false;
}

export type NavDirection = "up" | "down" | "left" | "right";

/** 统一解析左手 WASD、右手方向键与小键盘 8/4/2/6；带 Ctrl/Alt/Meta 时不视作普通方向导航。 */
export function resolveNavDirection(e: KeyboardEvent): NavDirection | null {
  if (e.ctrlKey || e.altKey || e.metaKey) return null;
  switch (e.code) {
    case "KeyW":
    case "ArrowUp":
    case "Numpad8":
      return "up";
    case "KeyS":
    case "ArrowDown":
    case "Numpad2":
      return "down";
    case "KeyA":
    case "ArrowLeft":
    case "Numpad4":
      return "left";
    case "KeyD":
    case "ArrowRight":
    case "Numpad6":
      return "right";
    default:
      break;
  }
  switch (e.key) {
    case "ArrowUp":
      return "up";
    case "ArrowDown":
      return "down";
    case "ArrowLeft":
      return "left";
    case "ArrowRight":
      return "right";
    default:
      return null;
  }
}

/** 仅用于缩放等 Ctrl+方向 组合键判断（支持左手 Ctrl+W/S、右手 Ctrl+↑/↓）。 */
export function resolveVerticalAxisKey(
  e: KeyboardEvent,
): "up" | "down" | null {
  if (e.code === "KeyW" || e.code === "ArrowUp" || e.key === "ArrowUp") {
    return "up";
  }
  if (e.code === "KeyS" || e.code === "ArrowDown" || e.key === "ArrowDown") {
    return "down";
  }
  return null;
}

function normalizeKeyToken(rawKey: string): string {
  if (rawKey === " ") return "Space";
  if (rawKey === "，" || rawKey === "<") return ",";
  if (rawKey === "。" || rawKey === ">") return ".";
  if (rawKey === "?" || rawKey === "？" || rawKey === "、") return "/";
  if (rawKey === "【" || rawKey === "{") return "[";
  if (rawKey === "】" || rawKey === "}") return "]";
  if (rawKey === "；" || rawKey === ":") return ";";
  if (rawKey === "‘" || rawKey === "’" || rawKey === "\"" || rawKey === "“" || rawKey === "”") {
    return "'";
  }
  if (rawKey === "·" || rawKey === "~") return "`";
  if (rawKey === "|") return "\\";
  if (rawKey.length === 1) return rawKey.toUpperCase();
  if (/^F([1-9]|1[0-2])$/i.test(rawKey)) return rawKey.toUpperCase();
  return rawKey;
}

/**
 * 物理键位解析：在中文输入法、Shift 组合符号（如 Shift+,）与小键盘场景下，
 * 优先以 `e.code` 为权威键码，彻底杜绝 IME 吞键或全角标点失灵。
 */
export function resolvePhysicalKeyToken(e: KeyboardEvent): string {
  switch (e.code) {
    case "Comma":
      return ",";
    case "Period":
      return ".";
    case "Slash":
      return "/";
    case "BracketLeft":
      return "[";
    case "BracketRight":
      return "]";
    case "Backslash":
      return "\\";
    case "Semicolon":
      return ";";
    case "Quote":
      return "'";
    case "Backquote":
      return "`";
    case "Minus":
      return "-";
    case "Equal":
      return "=";
    case "Tab":
      return "Tab";
    case "Space":
      return "Space";
    case "Enter":
      return "Enter";
    case "Backspace":
      return "Backspace";
    case "NumpadEnter":
      return "NumpadEnter";
    case "NumpadDecimal":
      return "NumpadDecimal";
    case "NumpadAdd":
      return "NumpadAdd";
    case "NumpadSubtract":
      return "NumpadSubtract";
    case "NumpadMultiply":
      return "NumpadMultiply";
    case "NumpadDivide":
      return "NumpadDivide";
    default:
      break;
  }
  if (/^Numpad([0-9])$/.test(e.code)) {
    return e.code;
  }
  if (/^Key([A-Z])$/.test(e.code)) {
    return e.code.slice(3);
  }
  if (/^Digit([0-9])$/.test(e.code)) {
    return e.code.slice(5);
  }
  if (/^F([1-9]|1[0-2])$/.test(e.code)) {
    return e.code;
  }
  return normalizeKeyToken(e.key);
}

/** 将一次键盘事件录制为标准按键字符串，例如 `Tab`、`Shift+,`、`Numpad1`、`Ctrl+F`；纯修饰键或 Esc 返回 null。 */
export function keyboardEventToBinding(e: KeyboardEvent): string | null {
  if (MODIFIER_KEYS.has(e.key) || e.key === "Escape") return null;

  const mainToken = resolvePhysicalKeyToken(e);
  if (!mainToken || mainToken === "Process" || mainToken === "Unidentified") {
    return null;
  }

  const parts: string[] = [];
  if (e.ctrlKey || e.metaKey) parts.push("Ctrl");
  if (e.altKey) parts.push("Alt");
  if (e.shiftKey) parts.push("Shift");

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
  if (e.shiftKey !== expectShift) return false;

  const normalizedExpected = normalizeKeyToken(mainKey);
  const physicalToken = resolvePhysicalKeyToken(e);

  if (physicalToken === normalizedExpected) {
    return true;
  }
  // 小键盘回车无缝兼容 Enter 绑定
  if (normalizedExpected === "Enter" && physicalToken === "NumpadEnter") {
    return true;
  }
  return normalizeKeyToken(e.key) === normalizedExpected;
}

/** 判断当前按键事件是否命中指定绑定（支持单键或三槽多键数组）。 */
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
  return binding
    .replace(/\bNumpadDecimal\b/g, "Num.")
    .replace(/\bNumpadEnter\b/g, "Num↵")
    .replace(/\bNumpadAdd\b/g, "Num+")
    .replace(/\bNumpadSubtract\b/g, "Num-")
    .replace(/\bNumpadMultiply\b/g, "Num*")
    .replace(/\bNumpadDivide\b/g, "Num/")
    .replace(/\bNumpad([0-9])\b/g, "Num$1")
    .replace(/\bBackspace\b/g, "退格")
    .replace(/\bSpace\b/g, "空格")
    .replace(/\bEnter\b/g, "回车")
    .replace(/\bArrowLeft\b/g, "←")
    .replace(/\bArrowRight\b/g, "→")
    .replace(/\bArrowUp\b/g, "↑")
    .replace(/\bArrowDown\b/g, "↓");
}

/** 将按键绑定（单键或数组）格式化为界面展示文案，例如 `Z / , / Num1`。 */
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
    return out.slice(0, MAX_SHORTCUT_SLOTS);
  }
  return null;
}

/**
 * 从旧版 v2 温和升级到 v3（三态同构单手全能布局）：
 * 导航与随机体系全面升级为新默认方案，仅保留用户在 v2 中对低频工具键主动改过的非默认绑定。
 */
function migrateFromV2(): ShortcutMap | null {
  try {
    const rawV2 = localStorage.getItem(SHORTCUTS_STORAGE_KEY_V2);
    if (!rawV2) return null;
    const parsed = JSON.parse(rawV2) as Record<string, unknown>;
    const migrated = cloneDefaults();

    const preservedOldDefaults: Partial<Record<ShortcutAction, string[]>> = {
      focusSearch: ["Ctrl+F"],
      toggleHud: ["H"],
      cycleMode: ["M"],
      toggleOffset: ["O"],
    };

    for (const [action, oldDef] of Object.entries(preservedOldDefaults) as Array<
      [ShortcutAction, string[]]
    >) {
      const prev = normalizeBindingList(parsed[action]);
      if (
        prev &&
        prev.length > 0 &&
        JSON.stringify(prev) !== JSON.stringify(oldDef)
      ) {
        migrated[action] = prev;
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
      return migrateFromV2() ?? cloneDefaults();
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
      const deduped: string[] = [];
      for (const b of prevList) {
        if (b && !deduped.includes(b)) deduped.push(b);
      }
      const next = {
        ...current,
        [action]: deduped.slice(0, MAX_SHORTCUT_SLOTS),
      };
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
// 鼠标单手进阶手势配置
// ============================================================

export interface MouseGesturePrefs {
  /** 按住右键 + 滚轮向上 = 普通随机；向下 = 珍藏随机 */
  rightWheelRandom: boolean;
  /** 按住左键 + 滚轮 = 纯单手缩放 */
  leftWheelZoom: boolean;
  /** 阅读器内后退/前进侧键 = 上一集/下一集；书架详情后退侧键 = 返回上一层 */
  sideButtonsNav: boolean;
  /** 阅读器内鼠标中键 = 打开/关闭选集抽屉 */
  middleClickEpisodes: boolean;
}

export const DEFAULT_MOUSE_GESTURE_PREFS: MouseGesturePrefs = {
  rightWheelRandom: true,
  leftWheelZoom: true,
  sideButtonsNav: true,
  middleClickEpisodes: true,
};

const MOUSE_GESTURES_KEY = "mienna.mouseGestures.v1";
const MOUSE_GESTURES_EVENT = "mienna:mouse-gestures-changed";

export function loadMouseGesturePrefs(): MouseGesturePrefs {
  try {
    const raw = localStorage.getItem(MOUSE_GESTURES_KEY);
    if (!raw) return { ...DEFAULT_MOUSE_GESTURE_PREFS };
    const parsed = JSON.parse(raw) as Partial<MouseGesturePrefs>;
    return {
      rightWheelRandom:
        typeof parsed.rightWheelRandom === "boolean"
          ? parsed.rightWheelRandom
          : DEFAULT_MOUSE_GESTURE_PREFS.rightWheelRandom,
      leftWheelZoom:
        typeof parsed.leftWheelZoom === "boolean"
          ? parsed.leftWheelZoom
          : DEFAULT_MOUSE_GESTURE_PREFS.leftWheelZoom,
      sideButtonsNav:
        typeof parsed.sideButtonsNav === "boolean"
          ? parsed.sideButtonsNav
          : DEFAULT_MOUSE_GESTURE_PREFS.sideButtonsNav,
      middleClickEpisodes:
        typeof parsed.middleClickEpisodes === "boolean"
          ? parsed.middleClickEpisodes
          : DEFAULT_MOUSE_GESTURE_PREFS.middleClickEpisodes,
    };
  } catch {
    return { ...DEFAULT_MOUSE_GESTURE_PREFS };
  }
}

export function saveMouseGesturePrefs(next: MouseGesturePrefs): void {
  try {
    localStorage.setItem(MOUSE_GESTURES_KEY, JSON.stringify(next));
  } catch {
    // 忽略
  }
  window.dispatchEvent(new Event(MOUSE_GESTURES_EVENT));
}

export function useMouseGesturePrefs(): [
  MouseGesturePrefs,
  (patch: Partial<MouseGesturePrefs>) => void,
] {
  const [prefs, setPrefs] = useState<MouseGesturePrefs>(loadMouseGesturePrefs);

  useEffect(() => {
    const onChange = () => setPrefs(loadMouseGesturePrefs());
    window.addEventListener(MOUSE_GESTURES_EVENT, onChange);
    return () => window.removeEventListener(MOUSE_GESTURES_EVENT, onChange);
  }, []);

  const update = useCallback((patch: Partial<MouseGesturePrefs>) => {
    const next = { ...loadMouseGesturePrefs(), ...patch };
    setPrefs(next);
    saveMouseGesturePrefs(next);
  }, []);

  return [prefs, update];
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

export function useCloseBehavior(): [CloseBehavior, (next: CloseBehavior) => void] {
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
