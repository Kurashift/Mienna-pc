import { memo, useEffect, useState } from "react";
import { ImageOff } from "lucide-react";

interface CoverImageProps {
  src: string;
  alt: string;
  className?: string;
  eager?: boolean;
}

const RETRY_DELAYS_MS = [350, 900, 2000];

export const CoverImage = memo(function CoverImage({
  src,
  alt,
  className = "",
  eager = false,
}: CoverImageProps) {
  const [failed, setFailed] = useState(false);
  const [retryCount, setRetryCount] = useState(0);

  useEffect(() => {
    setFailed(false);
    setRetryCount(0);
  }, [src]);

  useEffect(() => {
    if (!failed || retryCount >= RETRY_DELAYS_MS.length) return;
    const delay = RETRY_DELAYS_MS[retryCount];
    const timer = window.setTimeout(() => {
      setRetryCount((c) => c + 1);
      setFailed(false);
    }, delay);
    return () => window.clearTimeout(timer);
  }, [failed, retryCount]);

  const effectiveSrc =
    retryCount > 0
      ? `${src}${src.includes("?") ? "&" : "?"}_r=${retryCount}`
      : src;

  return (
    <div
      data-cover-anchor="true"
      className={`relative overflow-hidden bg-surface-container-highest select-none ${className}`}
    >
      {!failed ? (
        <img
          src={effectiveSrc}
          alt={alt}
          draggable={false}
          loading={eager ? "eager" : "lazy"}
          decoding={eager ? "sync" : "async"}
          onDragStart={(e) => e.preventDefault()}
          onError={() => setFailed(true)}
          className="h-full w-full object-cover select-none"
        />
      ) : retryCount < RETRY_DELAYS_MS.length ? (
        <div className="h-full w-full bg-surface-container-highest" />
      ) : (
        <div className="flex h-full w-full items-center justify-center text-on-surface-variant/40">
          <ImageOff className="h-7 w-7" strokeWidth={1.5} />
        </div>
      )}
    </div>
  );
});
