import { useLayoutEffect, useRef } from "react";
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

export interface CoverMorphSession {
  id: number;
  direction: "enter" | "exit";
  workId: number;
  src: string;
  from: CoverRect;
  /** Exit 方向：已在返回瞬间同步测量好的落点矩形；若缺失则仅执行柔和幕布淡出 */
  to?: CoverRect | null;
  /** Exit 方向：飞行期间临时隐藏列表卡片封面，落地或打断时立刻恢复 */
  targetCoverEl?: HTMLElement | null;
  /** Exit 方向：底层滚动容器，用于在飞行中被用户手动滚动时立即让位 */
  scrollContainer?: HTMLElement | null;
  /** 内容区边界（排除左侧 NavigationRail），避免飞越导航栏 */
  bounds?: CoverMorphBounds | null;
}

interface CoverMorphOverlayProps {
  session: CoverMorphSession | null;
  onFinish: (id: number) => void;
}

const ENTER_DURATION_MS = 210;
const EXIT_DURATION_MS = 205;
const SCRIM_DURATION_MS = 125;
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

/**
 * 纯 GPU 合成层（FLIP translate3d + scale + opacity）双向共享封面过渡层：
 * - enter：封面从列表卡位平滑飞放大至详情页左侧主封面；
 * - exit：详情页幕布 125ms 轻溶解，同时主封面 205ms 原路缩回落进底层保活列表卡位，零闪烁零卡顿。
 */
export function CoverMorphOverlay({
  session,
  onFinish,
}: CoverMorphOverlayProps) {
  const coverBoxRef = useRef<HTMLDivElement>(null);
  const scrimRef = useRef<HTMLDivElement>(null);
  const onFinishRef = useRef(onFinish);
  onFinishRef.current = onFinish;

  useLayoutEffect(() => {
    if (!session) return;
    let cancelled = false;
    let finished = false;
    let rafId: number | null = null;
    let anim: Animation | null = null;
    let scrimAnim: Animation | null = null;

    const targetCoverEl = session.targetCoverEl ?? null;
    const prevTargetVisibility = targetCoverEl
      ? targetCoverEl.style.visibility
      : "";

    const restoreTargetCover = () => {
      if (targetCoverEl) {
        targetCoverEl.style.visibility = prevTargetVisibility;
      }
    };

    const complete = () => {
      if (finished || cancelled) return;
      finished = true;
      restoreTargetCover();
      onFinishRef.current(session.id);
    };

    if (prefersReducedMotion()) {
      complete();
      return;
    }

    // Exit 方向：先播幕布淡出，飞行期间隐藏底层目标卡片封面防双影
    const scrollContainer = session.scrollContainer ?? null;
    const onUserInterrupt = () => {
      if (cancelled || finished) return;
      anim?.cancel();
      scrimAnim?.cancel();
      complete();
    };

    if (session.direction === "exit") {
      if (targetCoverEl && session.to) {
        targetCoverEl.style.visibility = "hidden";
      }

      const scrimEl = scrimRef.current;
      if (scrimEl) {
        scrimAnim = scrimEl.animate(
          [{ opacity: 0.9 }, { opacity: 0 }],
          {
            duration: SCRIM_DURATION_MS,
            easing: "cubic-bezier(0.2, 0, 0, 1)",
            fill: "forwards",
          },
        );
      }

      if (!session.to) {
        // 目标不在当前筛选中：仅柔和溶解幕布，不强行飞封面
        if (scrimAnim) {
          scrimAnim.onfinish = complete;
          scrimAnim.oncancel = complete;
        } else {
          complete();
        }
        return () => {
          cancelled = true;
          scrimAnim?.cancel();
          restoreTargetCover();
        };
      }

      if (scrollContainer) {
        scrollContainer.addEventListener("wheel", onUserInterrupt, {
          passive: true,
          once: true,
        });
        scrollContainer.addEventListener("scroll", onUserInterrupt, {
          passive: true,
          once: true,
        });
      }

      const box = coverBoxRef.current;
      if (!box) {
        complete();
        return;
      }

      const offsetLeft = session.bounds?.left ?? 0;
      const offsetTop = session.bounds?.top ?? 0;

      const from = session.from;
      const to = session.to;
      const dx = from.left - to.left;
      const dy = from.top - to.top;
      const sx = Math.max(0.05, from.width / to.width);
      const sy = Math.max(0.05, from.height / to.height);

      // 若目标卡片局部贴在滚动容器顶/底边缘下，让封面在落地过程中顺滑收进边缘内，不越界盖住顶栏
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
            boxShadow: "0 14px 32px rgba(0, 0, 0, 0.42)",
            clipPath: "inset(0px 0px 0px 0px)",
          },
          {
            transform: "translate3d(0, 0, 0) scale(1, 1)",
            borderRadius: endRadius,
            boxShadow: "0 2px 6px rgba(0, 0, 0, 0.14)",
            clipPath: endClip,
          },
        ],
        {
          duration: EXIT_DURATION_MS,
          easing: MORPH_EASING,
          fill: "forwards",
        },
      );
      anim.onfinish = complete;

      return () => {
        cancelled = true;
        if (rafId !== null) window.cancelAnimationFrame(rafId);
        if (scrollContainer) {
          scrollContainer.removeEventListener("wheel", onUserInterrupt);
          scrollContainer.removeEventListener("scroll", onUserInterrupt);
        }
        anim?.cancel();
        scrimAnim?.cancel();
        restoreTargetCover();
      };
    }

    // Enter 方向：先停在起点，等详情页主封面挂载（命中缓存时 0 帧，首次加载 ~1 帧）后丝滑飞入
    const box = coverBoxRef.current;
    if (!box) {
      complete();
      return;
    }

    const offsetLeft = session.bounds?.left ?? 0;
    const offsetTop = session.bounds?.top ?? 0;

    const from = session.from;
    box.style.left = `${from.left - offsetLeft}px`;
    box.style.top = `${from.top - offsetTop}px`;
    box.style.width = `${from.width}px`;
    box.style.height = `${from.height}px`;
    box.style.borderRadius = from.borderRadius;
    box.style.transformOrigin = "top left";

    const startTime = performance.now();

    const launchEnterFlight = (to: CoverRect) => {
      if (cancelled || finished) return;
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
            boxShadow: "0 4px 14px rgba(0, 0, 0, 0.24)",
          },
          {
            transform: "translate3d(0, 0, 0) scale(1, 1)",
            borderRadius: endRadius,
            boxShadow: "0 14px 32px rgba(0, 0, 0, 0.42)",
          },
        ],
        {
          duration: ENTER_DURATION_MS,
          easing: MORPH_EASING,
          fill: "forwards",
        },
      );
      anim.onfinish = complete;
    };

    const tryFindDetailAnchor = () => {
      if (cancelled || finished) return;
      const detailAnchor = document.querySelector<HTMLElement>(
        `[data-detail-cover-anchor="${session.workId}"]`,
      );
      const to = measureCoverRect(detailAnchor);
      if (to) {
        launchEnterFlight(to);
        return;
      }
      if (performance.now() - startTime >= ENTER_WAIT_ANCHOR_MS) {
        // 极端慢网络兜底：柔和淡出浮层，交还详情页自行加载
        anim = box.animate([{ opacity: 1 }, { opacity: 0 }], {
          duration: 100,
          easing: "ease-out",
          fill: "forwards",
        });
        anim.onfinish = complete;
        return;
      }
      rafId = window.requestAnimationFrame(tryFindDetailAnchor);
    };

    tryFindDetailAnchor();

    return () => {
      cancelled = true;
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      anim?.cancel();
      restoreTargetCover();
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
      {session.direction === "exit" && (
        <div
          ref={scrimRef}
          className="absolute inset-0 bg-background"
          style={{ opacity: 0.9 }}
        />
      )}
      {(session.direction === "enter" || session.to) && (
        <div
          ref={coverBoxRef}
          className="absolute overflow-hidden bg-surface-container will-change-transform"
        >
          <img
            src={session.src}
            alt=""
            draggable={false}
            decoding="sync"
            className="h-full w-full object-cover"
          />
        </div>
      )}
    </div>
  );
}
