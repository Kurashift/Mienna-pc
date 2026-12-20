import type { SVGProps } from "react";

type IconProps = SVGProps<SVGSVGElement> & {
  strokeWidth?: number;
};

/**
 * 1:1 复刻 Mihon Vienna 本库导航文件夹图标（anim_local_enter.xml）。
 */
export function LocalFolderIcon({ className, ...props }: IconProps) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="currentColor"
      className={className}
      aria-hidden="true"
      {...props}
    >
      <path d="M20 6h-8l-2-2L4 4c-1.1 0-1.99.9-1.99 2L2 18c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2L22 8c0-1.1-.9-2-2-2zm0 12H4V8h16v10z" />
    </svg>
  );
}

/**
 * 1:1 复刻 Mihon Vienna 普通随机单颗 5 点骰子图标（Material Icons.Outlined.Casino）。
 */
export function DiceIcon({ className, ...props }: IconProps) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="currentColor"
      className={className}
      aria-hidden="true"
      {...props}
    >
      <path d="M19 3H5c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h14c1.1 0 2-.9 2-2V5c0-1.1-.9-2-2-2zm0 16H5V5h14v14z" />
      <circle cx="7.5" cy="16.5" r="1.5" />
      <circle cx="7.5" cy="7.5" r="1.5" />
      <circle cx="12" cy="12" r="1.5" />
      <circle cx="16.5" cy="16.5" r="1.5" />
      <circle cx="16.5" cy="7.5" r="1.5" />
    </svg>
  );
}

/**
 * 1:1 复刻 Mihon Vienna 好本子随机「内嵌实心爱心的骰子」图标（ic_dice_heart_24dp.xml）。
 */
export function DiceHeartIcon({ className, ...props }: IconProps) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      className={className}
      aria-hidden="true"
      {...props}
    >
      <path
        d="M6.5,3.5h11a3,3 0 0 1 3,3v11a3,3 0 0 1 -3,3h-11a3,3 0 0 1 -3,-3v-11a3,3 0 0 1 3,-3z"
        stroke="currentColor"
        strokeWidth="1.8"
        fill="none"
      />
      <g transform="translate(5.04 5.29) scale(0.58 0.55)">
        <path
          fill="currentColor"
          d="M12,21.35l-1.45,-1.32C5.4,15.36 2,12.28 2,8.5 2,5.42 4.42,3 7.5,3c1.74,0 3.41,0.81 4.5,2.09C13.09,3.81 14.76,3 16.5,3 19.58,3 22,5.42 22,8.5c0,3.78 -3.4,6.86 -8.55,11.54L12,21.35z"
        />
      </g>
    </svg>
  );
}
