import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  measureCoverRect,
  type CoverRect,
} from "../hooks/useReturnAnchor";

export interface CoverMorphBounds {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface CoverMorphRequest {
  direction: "enter" | "exit";
  workId: number;
  src: string;
  from: CoverRect;
  /** Exit 方向：已在返回瞬间同步测量好的落点矩形 */
  to?: CoverRect | null;
  /** Exit 方向：底层滚动容器，仅在用户主动滚轮时立即让位 */
  scrollContainer?: HTMLElement | null;
  /** 内容区边界（排除左侧 NavigationRail），避免飞越导航栏 */
  bounds?: CoverMorphBounds | null;
}

interface ActiveMorphSession extends CoverMorphRequest {
  id: number;
}

// Apple iOS/macOS 相册缩放同源节奏与曲线：起飞顺滑可见，落地有分量不瞬移
const ENTER_DURATION_MS = 280;
const EXIT_DURATION_MS = 280;
const ENTER_WAIT_ANCHOR_MS = 240;
const MORPH_EASING = "cubic-bezier(0.32, 0.72, 0, 1)";

function prefersReducedMotion(): boolean {
  try {
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  } catch {
    return false;
  }
}

type Listener = (session: ActiveMorphSession | null) => void;

class CoverMorphController {
  private seq = 0;
  private current: ActiveMorphSession | null = null;
  private listeners = new Set<Listener>();
  private boxEl: HTMLElement | null = null;

  subscribe(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  setBoxEl(el: HTMLElement | null) {
    this.boxEl = el;
  }

  /**
   * 频繁进出中途折返时读取半空实时矩形，平滑反向接力。
   */
  getLiveRect(workId: number): { rect: CoverRect; src: string } | null {
    if (!this.current || this.current.workId !== workId) return null;
    const rect = measureCoverRect(this.boxEl);
    if (!rect) return null;
    return { rect, src: this.current.src };
  }

  start(req: CoverMorphRequest) {
    if (prefersReducedMotion()) {
      this.cancel();
      return;
    }
    const next: ActiveMorphSession = { ...req, id: ++this.seq };
    this.current = next;
    this.emit();
  }

  finish(id: number) {
    if (this.current?.id !== id) return;
    this.current = null;
    this.emit();
  }

  cancel() {
    if (!this.current) return;
    this.current = null;
    this.emit();
  }

  private emit() {
    for (const fn of this.listeners) {
      fn(this.current);
    }
  }
}

export const coverMorphController = new CoverMorphController();

/**
 * 100% 纯 GPU 合成层（仅动画化 transform 与 opacity，绝不在关键帧动 borderRadius/boxShadow/clipPath）：
 * - 避免 WebView2 合成层升降级导致的中途丢帧隐身；
 * - 详情页主封面采用 0ms 瞬时 visibility 切换 + 1 帧重叠交接，彻底消灭归位闪一下；
 * - 280ms + cubic-bezier(0.32, 0.72, 0, 1) 清晰呈现封面飞入与收回轨迹。
 */
export function CoverMorphOverlay() {
  const [session, setSession] = useState<ActiveMorphSession | null>(null);
  const coverBoxRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    return coverMorphController.subscribe(setSession);
  }, []);

  useLayoutEffect(() => {
    coverMorphController.setBoxEl(coverBoxRef.current);
    if (!session) return;

    let cancelled = false;
    let finished = false;
    let rafId: number | null = null;
    let handoffRafId: number | null = null;
    let anim: Animation | null = null;
    let hiddenDetailEl: HTMLElement | null = null;
    let prevDetailVisibility = "";

    const hideDetailAnchor = (el: HTMLElement) => {
      if (hiddenDetailEl === el) return;
      if (hiddenDetailEl) {
        hiddenDetailEl.style.visibility = prevDetailVisibility;
      }
      hiddenDetailEl = el;
      prevDetailVisibility = el.style.visibility;
      // visibility 0ms 立即生效，绝不被任何 CSS transition 拖成半透明闪烁
      el.style.visibility = "hidden";
    };

    const restoreDetailAnchor = () => {
      if (hiddenDetailEl) {
        hiddenDetailEl.style.visibility = prevDetailVisibility;
        hiddenDetailEl = null;
      }
    };

    const complete = (overlapOneFrame = false) => {
      if (finished || cancelled) return;
      finished = true;
      restoreDetailAnchor();
      if (overlapOneFrame) {
        handoffRafId = window.requestAnimationFrame(() => {
          coverMorphController.finish(session.id);
        });
      } else {
        coverMorphController.finish(session.id);
      }
    };

    const box = coverBoxRef.current;
    if (!box) {
      complete(false);
      return;
    }

    const offsetLeft = session.bounds?.left ?? 0;
    const offsetTop = session.bounds?.top ?? 0;
    const from = session.from;

    if (session.direction === "exit") {
      if (!session.to) {
        complete(false);
        return;
      }

      const detailAnchor = document.querySelector<HTMLElement>(
        `[data-detail-cover-anchor="${session.workId}"]`,
      );
      if (detailAnchor) {
        hideDetailAnchor(detailAnchor);
      }

      const scrollContainer = session.scrollContainer ?? null;
      const onUserWheel = () => {
        if (cancelled || finished) return;
        anim?.cancel();
        complete(false);
      };
      if (scrollContainer) {
        scrollContainer.addEventListener("wheel", onUserWheel, {
          passive: true,
          once: true,
        });
      }

      const to = session.to;
      const dx = from.left - to.left;
      const dy = from.top - to.top;
      const sx = Math.max(0.05, from.width / to.width);
      const sy = Math.max(0.05, from.height / to.height);

      // 圆角与阴影保持静态常量，关键帧里只动 GPU 合成属性 transform / opacity
      box.style.left = `${to.left - offsetLeft}px`;
      box.style.top = `${to.top - offsetTop}px`;
      box.style.width = `${to.width}px`;
      box.style.height = `${to.height}px`;
      box.style.borderRadius = to.borderRadius || "4px";
      box.style.boxShadow = "0 10px 26px rgba(0, 0, 0, 0.32)";
      box.style.transformOrigin = "top left";

      anim = box.animate(
        [
          {
            transform: `translate3d(${dx}px, ${dy}px, 0) scale(${sx}, ${sy})`,
            opacity: 1,
            offset: 0,
          },
          {
            transform: "translate3d(0, 0, 0) scale(1, 1)",
            opacity: 1,
            offset: 0.92,
          },
          {
            transform: "translate3d(0, 0, 0) scale(1, 1)",
            opacity: 0,
            offset: 1,
          },
        ],
        {
          duration: EXIT_DURATION_MS,
          easing: MORPH_EASING,
          fill: "forwards",
        },
      );
      anim.onfinish = () => complete(false);

      return () => {
        cancelled = true;
        if (rafId !== null) window.cancelAnimationFrame(rafId);
        if (handoffRafId !== null) window.cancelAnimationFrame(handoffRafId);
        if (scrollContainer) {
          scrollContainer.removeEventListener("wheel", onUserWheel);
        }
        anim?.cancel();
        restoreDetailAnchor();
        coverMorphController.setBoxEl(null);
      };
    }

    // Enter 方向：先精确停在起点，捕获详情页主封面后纯 GPU transform 飞入并 1 帧重叠交接
    box.style.left = `${from.left - offsetLeft}px`;
    box.style.top = `${from.top - offsetTop}px`;
    box.style.width = `${from.width}px`;
    box.style.height = `${from.height}px`;
    box.style.borderRadius = from.borderRadius || "6px";
    box.style.boxShadow = "0 10px 26px rgba(0, 0, 0, 0.32)";
    box.style.transformOrigin = "top left";

    const startTime = performance.now();

    const launchEnterFlight = (detailAnchor: HTMLElement, to: CoverRect) => {
      if (cancelled || finished) return;
      hideDetailAnchor(detailAnchor);

      const dx = from.left - to.left;
      const dy = from.top - to.top;
      const sx = Math.max(0.05, from.width / to.width);
      const sy = Math.max(0.05, from.height / to.height);

      box.style.left = `${to.left - offsetLeft}px`;
      box.style.top = `${to.top - offsetTop}px`;
      box.style.width = `${to.width}px`;
      box.style.height = `${to.height}px`;
      box.style.borderRadius = to.borderRadius || "12px";

      anim = box.animate(
        [
          {
            transform: `translate3d(${dx}px, ${dy}px, 0) scale(${sx}, ${sy})`,
          },
          {
            transform: "translate3d(0, 0, 0) scale(1, 1)",
          },
        ],
        {
          duration: ENTER_DURATION_MS,
          easing: MORPH_EASING,
          fill: "forwards",
        },
      );
      anim.onfinish = () => complete(true);
    };

    const tryFindDetailAnchor = () => {
      if (cancelled || finished) return;
      const detailAnchor = document.querySelector<HTMLElement>(
        `[data-detail-cover-anchor="${session.workId}"]`,
      );
      const to = measureCoverRect(detailAnchor);
      if (detailAnchor && to) {
        launchEnterFlight(detailAnchor, to);
        return;
      }
      if (performance.now() - startTime >= ENTER_WAIT_ANCHOR_MS) {
        anim = box.animate([{ opacity: 1 }, { opacity: 0 }], {
          duration: 100,
          easing: "ease-out",
          fill: "forwards",
        });
        anim.onfinish = () => complete(false);
        return;
      }
      rafId = window.requestAnimationFrame(tryFindDetailAnchor);
    };

    tryFindDetailAnchor();

    return () => {
      cancelled = true;
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      if (handoffRafId !== null) window.cancelAnimationFrame(handoffRafId);
      anim?.cancel();
      restoreDetailAnchor();
      coverMorphController.setBoxEl(null);
    };
  }, [session]);

  if (!session) return null;

  const boundsStyle = session.bounds
    ? {
        left: `${session.bounds.left}px`,
        top: `${session.bounds.top}px`,
        width: `${session.bounds.width}px`,
        height: `${session.bounds.height}px`,
      }
    : undefined;

  return (
    <div
      aria-hidden="true"
      style={boundsStyle}
      className={`pointer-events-none fixed z-40 overflow-hidden ${
        boundsStyle ? "" : "inset-0"
      }`}
    >
      <div
        key={session.id}
        ref={coverBoxRef}
        className="absolute overflow-hidden will-change-transform"
      >
        <img
          src={session.src}
          alt=""
          draggable={false}
          decoding="sync"
          className="h-full w-full object-cover"
        />
      </div>
    </div>
  );
}
