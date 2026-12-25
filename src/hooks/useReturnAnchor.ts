import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from "react";

export interface ReturnAnchorSignal {
  workId: number | null;
  chapterId?: number | null;
  token: number;
}

export interface ReturnAnchorTarget {
  /** 用于组件渲染脉冲光环的唯一标识 */
  highlightKey: string;
  /** 容器内查找目标 DOM 元素的选择器 */
  selector: string;
  /** 可选：同步更新静默键盘导航锚点 */
  navIndex?: number;
}

export interface ReturnHighlightState {
  key: string;
  seq: number;
}

const savedScrollTops = new Map<string, number>();

export function clearSavedScrollTop(scopeKey: string) {
  savedScrollTops.delete(scopeKey);
}

/**
 * 记住并无闪烁恢复可滚动容器的 scrollTop。
 * 依赖调用方已具备内存缓存（首帧即渲染完整内容），在浏览器绘制前同步还原，
 * 避免从详情页/阅读器退回列表时闪现顶部。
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
    restoredKeyRef.current = scopeKey;
    const saved = savedScrollTops.get(scopeKey);
    if (typeof saved === "number" && saved > 0) {
      const maxTop = Math.max(0, container.scrollHeight - container.clientHeight);
      container.scrollTop = Math.min(saved, maxTop);
    }
  }, [containerRef, scopeKey, contentReady]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const onScroll = () => {
      savedScrollTops.set(scopeKey, container.scrollTop);
    };
    container.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      savedScrollTops.set(scopeKey, container.scrollTop);
      container.removeEventListener("scroll", onScroll);
    };
  }, [containerRef, scopeKey]);
}

/**
 * 退回列表时的「视口内稳住不动，视口外平滑带过去 + 柔和归位脉冲」Hook。
 * 若目标不在当前列表/筛选中，静默留在恢复后的原位，不滚不弹提示。
 */
export function useReturnAnchor({
  containerRef,
  signal,
  ready,
  resolveTarget,
  onSyncKbFocus,
}: {
  containerRef: RefObject<HTMLElement | null>;
  signal?: ReturnAnchorSignal | null;
  ready: boolean;
  resolveTarget: (signal: ReturnAnchorSignal) => ReturnAnchorTarget | null;
  onSyncKbFocus?: (navIndex: number) => void;
}) {
  const [returnHighlight, setReturnHighlight] =
    useState<ReturnHighlightState | null>(null);
  const lastHandledTokenRef = useRef<number>(0);
  const highlightSeqRef = useRef<number>(0);
  const highlightTimerRef = useRef<number | null>(null);
  const glideRafRef = useRef<number | null>(null);

  const resolveTargetRef = useRef(resolveTarget);
  resolveTargetRef.current = resolveTarget;
  const onSyncKbFocusRef = useRef(onSyncKbFocus);
  onSyncKbFocusRef.current = onSyncKbFocus;

  useEffect(() => {
    return () => {
      if (highlightTimerRef.current !== null) {
        window.clearTimeout(highlightTimerRef.current);
      }
      if (glideRafRef.current !== null) {
        window.cancelAnimationFrame(glideRafRef.current);
      }
    };
  }, []);

  useEffect(() => {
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
    if (!container) return;

    const rafId = window.requestAnimationFrame(() => {
      const targetEl = container.querySelector<HTMLElement>(target.selector);
      if (!targetEl) return;

      const cRect = container.getBoundingClientRect();
      const tRect = targetEl.getBoundingClientRect();
      // 允许 12px 贴边余量，避免原本完全可见的卡片无故微晃
      const inView =
        tRect.top >= cRect.top - 12 && tRect.bottom <= cRect.bottom + 12;

      let didGlide = false;
      if (!inView) {
        const targetCenterInContent =
          tRect.top - cRect.top + container.scrollTop + tRect.height / 2;
        const maxScrollTop = Math.max(
          0,
          container.scrollHeight - container.clientHeight,
        );
        const desiredTop = Math.max(
          0,
          Math.min(
            maxScrollTop,
            targetCenterInContent - container.clientHeight / 2,
          ),
        );
        const rawDelta = desiredTop - container.scrollTop;
        const absDelta = Math.abs(rawDelta);

        if (glideRafRef.current !== null) {
          window.cancelAnimationFrame(glideRafRef.current);
          glideRafRef.current = null;
        }

        if (absDelta > 2) {
          didGlide = true;
          const maxGlide = Math.max(
            320,
            Math.min(container.clientHeight * 0.85, 640),
          );
          const startTop =
            absDelta > maxGlide
              ? desiredTop - Math.sign(rawDelta) * maxGlide
              : container.scrollTop;
          if (absDelta > maxGlide) {
            container.scrollTop = startTop;
          }
          const glideDelta = desiredTop - startTop;
          const duration = Math.round(
            230 + Math.min(1, Math.abs(glideDelta) / maxGlide) * 130,
          );
          const startTime = performance.now();
          const step = (now: number) => {
            const t = Math.min(1, (now - startTime) / duration);
            const eased = 1 - Math.pow(1 - t, 3);
            container.scrollTop = startTop + glideDelta * eased;
            if (t < 1) {
              glideRafRef.current = window.requestAnimationFrame(step);
            } else {
              glideRafRef.current = null;
            }
          };
          glideRafRef.current = window.requestAnimationFrame(step);
        }
      }

      const nextSeq = ++highlightSeqRef.current;
      if (highlightTimerRef.current !== null) {
        window.clearTimeout(highlightTimerRef.current);
      }
      const triggerPulse = () => {
        setReturnHighlight({ key: target.highlightKey, seq: nextSeq });
        highlightTimerRef.current = window.setTimeout(() => {
          setReturnHighlight((curr) => (curr?.seq === nextSeq ? null : curr));
          highlightTimerRef.current = null;
        }, 1120);
      };

      if (didGlide) {
        highlightTimerRef.current = window.setTimeout(triggerPulse, 150);
      } else {
        triggerPulse();
      }
    });

    return () => {
      window.cancelAnimationFrame(rafId);
    };
  }, [containerRef, signal, ready]);

  return returnHighlight;
}
