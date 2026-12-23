import type React from "react";

/**
 * 弹窗/抽屉遮罩防误关处理器：
 * 仅当鼠标按下（mousedown）与松开完成点击（click）均直接落在遮罩层本身时才关闭，
 * 避免在弹窗内输入框拖选文字并将鼠标移出弹窗或窗口外松手时误触关闭。
 */
export function backdropCloseProps(onClose: () => void): {
  onMouseDown: (e: React.MouseEvent<HTMLElement>) => void;
  onClick: (e: React.MouseEvent<HTMLElement>) => void;
} {
  return {
    onMouseDown: (e) => {
      e.currentTarget.dataset.backdropDown =
        e.target === e.currentTarget ? "1" : "0";
    },
    onClick: (e) => {
      const armed = e.currentTarget.dataset.backdropDown === "1";
      e.currentTarget.dataset.backdropDown = "0";
      if (armed && e.target === e.currentTarget) {
        onClose();
      }
    },
  };
}
