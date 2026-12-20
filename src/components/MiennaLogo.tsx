import { useId } from "react";

interface MiennaLogoProps {
  className?: string;
  title?: string;
}

/**
 * Mienna 品牌徽章（M/V 藏书印），与桌面 .ico 及 Mihon Vienna 维也纳色板同源。
 */
export function MiennaLogo({
  className = "h-10 w-10",
  title = "Mienna",
}: MiennaLogoProps) {
  const uid = useId().replace(/:/g, "");
  const bgId = `mienna-bg-${uid}`;
  const paperId = `mienna-paper-${uid}`;

  return (
    <svg
      viewBox="0 0 256 256"
      fill="none"
      className={className}
      role="img"
      aria-label={title}
    >
      <title>{title}</title>
      <defs>
        <linearGradient id={bgId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#4B6352" />
          <stop offset="100%" stopColor="#35483B" />
        </linearGradient>
        <radialGradient id={paperId} cx="50%" cy="42%" r="60%">
          <stop offset="0%" stopColor="#EEE6D6" />
          <stop offset="100%" stopColor="#E4DAC6" />
        </radialGradient>
      </defs>
      <rect x="10" y="10" width="236" height="236" rx="56" fill={`url(#${bgId})`} />
      <rect
        x="11.5"
        y="11.5"
        width="233"
        height="233"
        rx="54.5"
        stroke="#7D9681"
        strokeOpacity="0.38"
        strokeWidth="3"
      />
      <circle cx="128" cy="128" r="94" fill="#8EA58B" />
      <circle cx="128" cy="128" r="77" fill={`url(#${paperId})`} />
      <path
        fill="#211B17"
        d="M77 171V83h19l32 42 32-42h19v88h-19v-57l-32 41-32-41v57H77Z"
      />
      <path fill="#405546" d="M128 160l7.5 8-7.5 8-7.5-8 7.5-8Z" />
    </svg>
  );
}
