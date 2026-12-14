import { Star, X } from "lucide-react";

interface StarRatingProps {
  value: number | null;
  onChange: (next: number | null) => void;
}

/** 5 星 / 半星评分控件（左半星为 x.5，右半星为整数星，支持清除）。 */
export function StarRating({ value, onChange }: StarRatingProps) {
  const current = value ?? 0;

  return (
    <div className="inline-flex items-center gap-1">
      <div className="inline-flex items-center gap-0.5" role="group" aria-label="评分">
        {[1, 2, 3, 4, 5].map((star) => {
          const halfVal = star - 0.5;
          const fillPct =
            current >= star ? 100 : current >= halfVal ? 50 : 0;

          return (
            <div key={star} className="relative h-4 w-4">
              <Star
                className="h-4 w-4 text-outline-variant"
                strokeWidth={1.8}
              />
              {fillPct > 0 && (
                <div
                  className="pointer-events-none absolute inset-0 overflow-hidden"
                  style={{ width: `${fillPct}%` }}
                >
                  <Star
                    className="h-4 w-4 text-primary"
                    fill="currentColor"
                    strokeWidth={1.8}
                  />
                </div>
              )}
              <button
                type="button"
                aria-label={`${halfVal} 星`}
                onClick={() => onChange(current === halfVal ? null : halfVal)}
                className="absolute inset-y-0 left-0 w-1/2 cursor-pointer"
                title={`${halfVal} 星`}
              />
              <button
                type="button"
                aria-label={`${star} 星`}
                onClick={() => onChange(current === star ? null : star)}
                className="absolute inset-y-0 right-0 w-1/2 cursor-pointer"
                title={`${star} 星`}
              />
            </div>
          );
        })}
      </div>

      {value !== null && (
        <>
          <span className="ml-1 font-mono text-xs text-primary">
            {value.toFixed(1)}
          </span>
          <button
            type="button"
            onClick={() => onChange(null)}
            title="清除评分"
            className="cursor-pointer rounded-full p-0.5 text-on-surface-variant hover:bg-surface-container-high hover:text-on-surface"
          >
            <X className="h-3 w-3" />
          </button>
        </>
      )}
    </div>
  );
}
