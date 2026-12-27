import { useEffect, useRef, useState } from "react";

const DRAG_THRESHOLD_PX = 3;
const PX_PER_STEP = 4;

export interface NumberFieldProps {
  value: number;
  onCommit: (next: number) => void;
  min?: number;
  max?: number;
  /** Change per arrow key press or per few pixels dragged. Shift makes it 10×. */
  step?: number;
  allowDecimal?: boolean;
  disabled?: boolean;
  /** Shown inside the field, after the number. */
  unit?: string;
  className?: string;
  "aria-label"?: string;
  formatValue?: (val: number) => string;
}

/** Number input that can be typed in, stepped with arrow keys or dragged sideways. */
export function NumberField({
  value,
  onCommit,
  min,
  max,
  step = 1,
  allowDecimal = false,
  disabled = false,
  unit,
  className = "",
  "aria-label": ariaLabel,
  formatValue,
}: NumberFieldProps) {
  const format = (v: number) =>
    formatValue ? formatValue(v) : Number.isFinite(v) ? String(v) : "";

  const [focused, setFocused] = useState(false);
  const [draft, setDraft] = useState(() => format(value));
  const skipNextBlurRef = useRef(false);
  const dragRef = useRef<{
    startX: number;
    startValue: number;
    lastValue: number;
    moved: boolean;
  } | null>(null);

  useEffect(() => {
    if (!focused) {
      setDraft(format(value));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value, focused]);

  const clamp = (raw: number) => {
    // Rounding hides binary fractions such as 0.30000000000000004.
    let next = allowDecimal ? Number(raw.toFixed(3)) : Math.round(raw);
    if (min !== undefined) next = Math.max(min, next);
    if (max !== undefined) next = Math.min(max, next);
    return next;
  };

  const parseDraft = (): number | null => {
    const normalized = allowDecimal
      ? draft.trim().replace(",", ".")
      : draft.trim();
    const parsed = Number(normalized);
    return normalized && Number.isFinite(parsed) ? parsed : null;
  };

  const commitDraft = () => {
    // Leaving a field untouched must not rewrite a value it shows rounded.
    if (draft === format(value)) return;
    const parsed = parseDraft();
    if (parsed === null) {
      setDraft(format(value));
      return;
    }
    const next = clamp(parsed);
    onCommit(next);
    setDraft(format(next));
  };

  const endDrag = (e: React.PointerEvent<HTMLInputElement>) => {
    const drag = dragRef.current;
    dragRef.current = null;
    if (!drag) return;
    e.currentTarget.releasePointerCapture(e.pointerId);
    if (!drag.moved && e.type === "pointerup") e.currentTarget.focus();
  };

  return (
    <span className={`relative inline-block ${className}`}>
      <input
        type="text"
        inputMode={allowDecimal ? "decimal" : "numeric"}
        disabled={disabled}
        value={draft}
        aria-label={ariaLabel}
        onPointerDown={(e) => {
          if (focused || disabled || e.button !== 0) return;
          // Wait for the release to tell a click (type) from a drag (change).
          e.preventDefault();
          e.currentTarget.setPointerCapture(e.pointerId);
          dragRef.current = {
            startX: e.clientX,
            startValue: value,
            lastValue: value,
            moved: false,
          };
        }}
        onPointerMove={(e) => {
          const drag = dragRef.current;
          if (!drag) return;
          const dx = e.clientX - drag.startX;
          if (!drag.moved && Math.abs(dx) < DRAG_THRESHOLD_PX) return;
          drag.moved = true;
          const next = clamp(
            drag.startValue +
              Math.trunc(dx / PX_PER_STEP) * step * (e.shiftKey ? 10 : 1)
          );
          if (next !== drag.lastValue) {
            drag.lastValue = next;
            onCommit(next);
          }
        }}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onFocus={(e) => {
          setFocused(true);
          setDraft(format(value));
          e.currentTarget.select();
        }}
        onChange={(e) => {
          setDraft(e.target.value);
        }}
        onBlur={() => {
          setFocused(false);
          if (skipNextBlurRef.current) {
            skipNextBlurRef.current = false;
            return;
          }
          commitDraft();
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            e.currentTarget.blur();
          } else if (e.key === "Escape") {
            e.preventDefault();
            skipNextBlurRef.current = true;
            setFocused(false);
            setDraft(format(value));
            e.currentTarget.blur();
          } else if (e.key === "ArrowUp" || e.key === "ArrowDown") {
            e.preventDefault();
            const direction = e.key === "ArrowUp" ? 1 : -1;
            const next = clamp(
              (parseDraft() ?? value) + direction * step * (e.shiftKey ? 10 : 1)
            );
            onCommit(next);
            setDraft(format(next));
          }
        }}
        className={`well w-full pl-2 ${unit ? "pr-10" : "pr-2"} ${
          focused ? "cursor-text" : "cursor-ew-resize"
        }`}
      />
      {unit && (
        <span className="absolute right-2 top-1.5 leading-4 text-ui text-ink-3 pointer-events-none">
          {unit}
        </span>
      )}
    </span>
  );
}
