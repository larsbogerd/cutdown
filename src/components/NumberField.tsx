import { useEffect, useRef, useState } from "react";

export interface NumberFieldProps {
  value: number;
  onCommit: (next: number) => void;
  min?: number;
  max?: number;
  allowDecimal?: boolean;
  disabled?: boolean;
  className?: string;
  "aria-label"?: string;
  formatValue?: (val: number) => string;
}

export function NumberField({
  value,
  onCommit,
  min,
  max,
  allowDecimal = false,
  disabled = false,
  className = "",
  "aria-label": ariaLabel,
  formatValue,
}: NumberFieldProps) {
  const format = (v: number) =>
    formatValue ? formatValue(v) : Number.isFinite(v) ? String(v) : "";

  const [focused, setFocused] = useState(false);
  const [draft, setDraft] = useState(() => format(value));
  const skipNextBlurRef = useRef(false);

  useEffect(() => {
    if (!focused) {
      setDraft(format(value));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value, focused]);

  const commitDraft = () => {
    const normalized = allowDecimal
      ? draft.trim().replace(",", ".")
      : draft.trim();
    if (!normalized) {
      setDraft(format(value));
      return;
    }
    const parsed = Number(normalized);
    if (!Number.isFinite(parsed)) {
      setDraft(format(value));
      return;
    }
    let next = allowDecimal ? parsed : Math.round(parsed);
    if (min !== undefined) next = Math.max(min, next);
    if (max !== undefined) next = Math.min(max, next);
    onCommit(next);
    setDraft(format(next));
  };

  return (
    <input
      type="text"
      inputMode={allowDecimal ? "decimal" : "numeric"}
      disabled={disabled}
      value={draft}
      aria-label={ariaLabel}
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
        }
      }}
      className={className}
    />
  );
}
