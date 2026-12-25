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

const ENTER_DURATION_MS = 195;
const EXIT_DURATION_MS = 190;
const ENTER_WAIT_ANCHOR_MS = 220;
const MORPH_EASING = "cubic-bezier(0.22, 1, 0.36, 1)";

function prefersReducedMotion(): boolean {
  try {
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  } catch {
    return false;
  }
}

function parsePx(value: string, fallback = 6): number {
  const n = Number.parseFloat(value);
  return Number.isFinite(n) ? n : fallback;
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
   * 若同一作品正在半空中飞行，直接读取它此刻屏幕上真实的实时矩形，
   * 支持频繁进出时从半空丝滑反向接力，杜绝瞬移与跳闪。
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
 * 独立于 App 状态树的纯 GPU 合成层（FLIP translate3d + scale）双向共享封面过渡层：
 * - 启动与结束完全由 coverMorphController 驱动，不触发 App / 500+ 卡片藏库重渲染；
 * - 不抠书架卡片灰洞、不盖黑幕，退回时真实详情页直接 150ms 原地淡出；
 * - 详情页主封面交接采用「先显实图、延 1 帧再撤浮层」的重叠策略，杜绝 1 帧空白闪屏；
 * - 频繁进出中途打断时读取半空实时坐标平滑反向接力。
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
    let prevDetailOpacity = "";

    const hideDetailAnchor = (el: HTMLElement) => {
      if (hiddenDetailEl === el) return;
      if (hiddenDetailEl) {
        hiddenDetailEl.style.opacity = prevDetailOpacity;
      }
      hiddenDetailEl = el;
      prevDetailOpacity = el.style.opacity;
      el.style.opacity = "0";
    };

    const restoreDetailAnchor = () => {
      if (hiddenDetailEl) {
        hiddenDetailEl.style.opacity = prevDetailOpacity;
        hiddenDetailEl = null;
      }
    };

    const complete = (overlapOneFrame = false) => {
      if (finished || cancelled) return;
      finished = true;
      restoreDetailAnchor();
      if (overlapOneFrame) {
        // 先让真实封面在本帧绘制出来，下一帧再撤浮层，彻底消灭 1 帧空白闪烁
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

      // 退回期间仅隐藏正在淡出的详情页左侧封面，底层书架卡片始终保持完整不抠灰洞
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

      let endClip = "inset(0px 0px 0px 0px)";
      if (scrollContainer && scrollContainer.isConnected) {
        const cRect = scrollContainer.getBoundingClientRect();
        const clipTop = Math.max(0, Math.round(cRect.top - to.top));
        const clipBottom = Math.max(
          0,
          Math.round(to.top + to.height - cRect.bottom),
        );
        if (clipTop > 0 || clipBottom > 0) {
          endClip = `inset(${clipTop}px 0px ${clipBottom}px 0px)`;
        }
      }

      const fromRadiusPx = parsePx(from.borderRadius, 12);
      const toRadiusPx = parsePx(to.borderRadius, 4);
      const scaledStartRadius = `${Math.round((fromRadiusPx / sx) * 10) / 10}px`;
      const endRadius = `${toRadiusPx}px`;

      box.style.left = `${to.left - offsetLeft}px`;
      box.style.top = `${to.top - offsetTop}px`;
      box.style.width = `${to.width}px`;
      box.style.height = `${to.height}px`;
      box.style.transformOrigin = "top left";

      anim = box.animate(
        [
          {
            transform: `translate3d(${dx}px, ${dy}px, 0) scale(${sx}, ${sy})`,
            borderRadius: scaledStartRadius,
            boxShadow: "0 12px 28px rgba(0, 0, 0, 0.36)",
            clipPath: "inset(0px 0px 0px 0px)",
            opacity: 1,
            offset: 0,
          },
          {
            transform: "translate3d(0, 0, 0) scale(1, 1)",
            borderRadius: endRadius,
            boxShadow: "0 2px 6px rgba(0, 0, 0, 0.12)",
            clipPath: endClip,
            opacity: 1,
            offset: 0.85,
          },
          {
            // 末段 15% 丝滑融回底层原卡片封面（无缝合体，无任何瞬切闪烁）
            transform: "translate3d(0, 0, 0) scale(1, 1)",
            borderRadius: endRadius,
            boxShadow: "0 0 0 rgba(0, 0, 0, 0)",
            clipPath: endClip,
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

    // Enter 方向：起点就位，等详情页主封面挂载后（命中缓存 0 帧）平滑飞入，落地后 1 帧重叠交接
    box.style.left = `${from.left - offsetLeft}px`;
    box.style.top = `${from.top - offsetTop}px`;
    box.style.width = `${from.width}px`;
    box.style.height = `${from.height}px`;
    box.style.borderRadius = from.borderRadius;
    box.style.transformOrigin = "top left";

    const startTime = performance.now();

    const launchEnterFlight = (detailAnchor: HTMLElement, to: CoverRect) => {
      if (cancelled || finished) return;
      hideDetailAnchor(detailAnchor);

      const dx = from.left - to.left;
      const dy = from.top - to.top;
      const sx = Math.max(0.05, from.width / to.width);
      const sy = Math.max(0.05, from.height / to.height);

      const fromRadiusPx = parsePx(from.borderRadius, 4);
      const toRadiusPx = parsePx(to.borderRadius, 12);
      const scaledStartRadius = `${Math.round((fromRadiusPx / sx) * 10) / 10}px`;
      const endRadius = `${toRadiusPx}px`;

      box.style.left = `${to.left - offsetLeft}px`;
      box.style.top = `${to.top - offsetTop}px`;
      box.style.width = `${to.width}px`;
      box.style.height = `${to.height}px`;

      anim = box.animate(
        [
          {
            transform: `translate3d(${dx}px, ${dy}px, 0) scale(${sx}, ${sy})`,
            borderRadius: scaledStartRadius,
            boxShadow: "0 4px 12px rgba(0, 0, 0, 0.22)",
          },
          {
            transform: "translate3d(0, 0, 0) scale(1, 1)",
            borderRadius: endRadius,
            boxShadow: "0 12px 28px rgba(0, 0, 0, 0.36)",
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
          duration: 90,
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
