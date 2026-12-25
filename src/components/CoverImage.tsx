import { memo, useEffect, useState } from "react";
import { ImageOff } from "lucide-react";

interface CoverImageProps {
  src: string;
  alt: string;
  className?: string;
  eager?: boolean;
}

export const CoverImage = memo(function CoverImage({
  src,
  alt,
  className = "",
  eager = false,
}: CoverImageProps) {
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFailed(false);
  }, [src]);

  return (
    <div
      data-cover-anchor="true"
      className={`relative overflow-hidden bg-surface-container-highest select-none ${className}`}
    >
      {!failed ? (
        <img
          src={src}
          alt={alt}
          draggable={false}
          loading={eager ? "eager" : "lazy"}
          decoding={eager ? "sync" : "async"}
          onDragStart={(e) => e.preventDefault()}
          onError={() => setFailed(true)}
          className="h-full w-full object-cover select-none"
        />
      ) : (
        <div className="flex h-full w-full items-center justify-center text-on-surface-variant/40">
          <ImageOff className="h-7 w-7" strokeWidth={1.5} />
        </div>
      )}
    </div>
  );
});
