import {
  useEffect,
  useLayoutEffect,
  useRef,
  type RefObject,
} from "react";

export type ReturnAnchorTab = "library" | "lists" | "history";

export interface ReturnAnchorSignal {
  workId: number | null;
  chapterId?: number | null;
  token: number;
}

export interface ReturnAnchorTarget {
  /** 容器内查找目标卡片 DOM 元素的选择器 */
  selector: string;
  /** 可选：同步更新静默键盘导航锚点 */
  navIndex?: number;
}

export interface CoverRect {
  left: number;
  top: number;
  width: number;
  height: number;
  borderRadius: string;
}

export interface CoverAnchorSnapshot {
  rect: CoverRect;
  src: string;
  coverEl: HTMLElement;
  scrollContainer: HTMLElement | null;
}

interface ReturnAnchorHost {
  captureCover: (signal: ReturnAnchorSignal) => CoverAnchorSnapshot | null;
  prepareReturn: (signal: ReturnAnchorSignal) => CoverAnchorSnapshot | null;
}

const savedScrollTops = new Map<string, number>();
const returnAnchorHosts = new Map<ReturnAnchorTab, ReturnAnchorHost>();

export function clearSavedScrollTop(scopeKey: string) {
  savedScrollTops.delete(scopeKey);
}

export function measureCoverRect(el: HTMLElement | null): CoverRect | null {
  if (!el || !el.isConnected) return null;
  const r = el.getBoundingClientRect();
  if (r.width < 8 || r.height < 8) return null;
  const cs = window.getComputedStyle(el);
  let borderRadius = cs.borderRadius;
  if ((!borderRadius || borderRadius === "0px") && el.parentElement) {
    const pcs = window.getComputedStyle(el.parentElement);
    if (pcs.borderRadius && pcs.borderRadius !== "0px") {
      borderRadius = pcs.borderRadius;
    }
  }
  return {
    left: r.left,
    top: r.top,
    width: r.width,
    height: r.height,
    borderRadius: borderRadius || "6px",
  };
}

export function extractCoverSnapshot(
  rootEl: HTMLElement | null,
  scrollContainer: HTMLElement | null = null,
): CoverAnchorSnapshot | null {
  if (!rootEl || !rootEl.isConnected) return null;
  const coverEl =
    rootEl.matches("[data-cover-anchor]") || rootEl.matches("[data-detail-cover-anchor]")
      ? rootEl
      : rootEl.querySelector<HTMLElement>("[data-cover-anchor]") ??
        rootEl.querySelector<HTMLElement>("img");
  if (!coverEl) return null;
  const img =
    coverEl instanceof HTMLImageElement
      ? coverEl
      : coverEl.querySelector<HTMLImageElement>("img");
  const src = img?.currentSrc || img?.getAttribute("src") || "";
  if (!src) return null;
  const rect = measureCoverRect(coverEl);
  if (!rect) return null;
  return {
    rect,
    src,
    coverEl,
    scrollContainer,
  };
}

/**
 * 同步读取当前可见列表页中目标作品的封面锚点位置（供「点进详情页」共享封面起飞）。
 */
export function captureListCoverSnapshot(
  tab: ReturnAnchorTab,
  workId: number,
  chapterId?: number | null,
): CoverAnchorSnapshot | null {
  const host = returnAnchorHosts.get(tab);
  if (!host) return null;
  return host.captureCover({
    workId,
    chapterId: chapterId ?? null,
    token: 0,
  });
}

/**
 * 同步在退回前对齐底层保活列表页：
 * - 若目标卡片已有 ≥ 50% 在视口内：滚动条纹丝不动；
 * - 若目标已跨屏（如随机跳作者或排序冲顶）：幕后同步瞬移到居中位置，无卡顿滑行；
 * - 同时静默同步键盘焦点锚点，并返回目标封面槽位坐标供封面飞回。
 */
export function prepareReturnAnchor(
  tab: ReturnAnchorTab,
  signal: ReturnAnchorSignal,
): CoverAnchorSnapshot | null {
  const host = returnAnchorHosts.get(tab);
  if (!host) return null;
  return host.prepareReturn(signal);
}

/**
 * 记住并无闪烁恢复可滚动容器的 scrollTop。
 * 监听与清理均放在 useLayoutEffect（节点尚在文档树内时执行）并检查 isConnected，
 * 彻底杜绝 React 19 在卸载后的 useEffect cleanup 里读到 detached scrollTop = 0 覆写记录。
 */
export function useScrollPersistence(
  containerRef: RefObject<HTMLElement | null>,
  scopeKey: string,
  contentReady: boolean,
) {
  const restoredKeyRef = useRef<string | null>(null);

  useLayoutEffect(() => {
    const container = containerRef.current;
    if (!container || !contentReady) return;
    if (restoredKeyRef.current === scopeKey) return;
    const isScopeSwitch = restoredKeyRef.current !== null;
    restoredKeyRef.current = scopeKey;
    const saved = savedScrollTops.get(scopeKey);
    const maxTop = Math.max(0, container.scrollHeight - container.clientHeight);
    if (typeof saved === "number" && saved > 0) {
      container.scrollTop = Math.min(saved, maxTop);
    } else if (isScopeSwitch) {
      container.scrollTop = 0;
    }
  }, [containerRef, scopeKey, contentReady]);

  useLayoutEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const onScroll = () => {
      if (container.isConnected) {
        savedScrollTops.set(scopeKey, container.scrollTop);
      }
    };
    container.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      if (container.isConnected) {
        savedScrollTops.set(scopeKey, container.scrollTop);
      }
      container.removeEventListener("scroll", onScroll);
    };
  }, [containerRef, scopeKey]);
}

function alignTargetIfOffscreen(
  container: HTMLElement,
  targetEl: HTMLElement,
): boolean {
  const cRect = container.getBoundingClientRect();
  const tRect = targetEl.getBoundingClientRect();
  if (cRect.height <= 0 || tRect.height <= 0) return false;

  const visibleTop = Math.max(cRect.top, tRect.top);
  const visibleBottom = Math.min(cRect.bottom, tRect.bottom);
  const visibleHeight = Math.max(0, visibleBottom - visibleTop);
  // 只要卡片至少有一半在视口内，就严格保持原位不动，绝不莫名自动滚屏
  if (visibleHeight >= tRect.height * 0.5) {
    return false;
  }

  const targetCenterInContent =
    tRect.top - cRect.top + container.scrollTop + tRect.height / 2;
  const maxScrollTop = Math.max(
    0,
    container.scrollHeight - container.clientHeight,
  );
  const desiredTop = Math.max(
    0,
    Math.min(maxScrollTop, targetCenterInContent - container.clientHeight / 2),
  );
  if (Math.abs(desiredTop - container.scrollTop) > 1) {
    container.scrollTop = desiredTop;
    return true;
  }
  return false;
}

/**
 * 列表页（藏库 / 个人清单 / 历史）的返回锚点与共享封面宿主 Hook：
 * 1. 注册同步锚点宿主，供进/退详情页瞬间测量封面坐标与幕后对齐滚动位置；
 * 2. 处理阅读器直退列表的 returnAnchor（视口内 ≥ 50% 不动，视口外首帧同步落位，无闪烁无滑行）。
 */
export function useReturnAnchor({
  tab,
  containerRef,
  signal,
  ready,
  resolveTarget,
  onSyncKbFocus,
}: {
  tab: ReturnAnchorTab;
  containerRef: RefObject<HTMLElement | null>;
  signal?: ReturnAnchorSignal | null;
  ready: boolean;
  resolveTarget: (signal: ReturnAnchorSignal) => ReturnAnchorTarget | null;
  onSyncKbFocus?: (navIndex: number) => void;
}) {
  const lastHandledTokenRef = useRef<number>(0);
  const resolveTargetRef = useRef(resolveTarget);
  resolveTargetRef.current = resolveTarget;
  const onSyncKbFocusRef = useRef(onSyncKbFocus);
  onSyncKbFocusRef.current = onSyncKbFocus;

  useEffect(() => {
    const host: ReturnAnchorHost = {
      captureCover: (sig) => {
        const container = containerRef.current;
        if (!container || !container.isConnected) return null;
        const target = resolveTargetRef.current(sig);
        if (!target) return null;
        const targetEl = container.querySelector<HTMLElement>(target.selector);
        if (!targetEl) return null;
        return extractCoverSnapshot(targetEl, container);
      },
      prepareReturn: (sig) => {
        if (sig.token > 0) {
          lastHandledTokenRef.current = sig.token;
        }
        const container = containerRef.current;
        if (!container || !container.isConnected) return null;
        const target = resolveTargetRef.current(sig);
        if (!target) return null;

        if (
          typeof target.navIndex === "number" &&
          target.navIndex >= 0 &&
          onSyncKbFocusRef.current
        ) {
          onSyncKbFocusRef.current(target.navIndex);
        }

        const targetEl = container.querySelector<HTMLElement>(target.selector);
        if (!targetEl) return null;

        alignTargetIfOffscreen(container, targetEl);
        return extractCoverSnapshot(targetEl, container);
      },
    };
    returnAnchorHosts.set(tab, host);
    return () => {
      if (returnAnchorHosts.get(tab) === host) {
        returnAnchorHosts.delete(tab);
      }
    };
  }, [tab, containerRef]);

  useLayoutEffect(() => {
    if (!signal || !ready) return;
    if (signal.token === lastHandledTokenRef.current) return;

    const target = resolveTargetRef.current(signal);
    lastHandledTokenRef.current = signal.token;
    if (!target) return;

    if (
      typeof target.navIndex === "number" &&
      target.navIndex >= 0 &&
      onSyncKbFocusRef.current
    ) {
      onSyncKbFocusRef.current(target.navIndex);
    }

    const container = containerRef.current;
    if (!container || !container.isConnected) return;

    const targetEl = container.querySelector<HTMLElement>(target.selector);
    if (!targetEl) return;

    alignTargetIfOffscreen(container, targetEl);
  }, [containerRef, signal, ready]);
}
