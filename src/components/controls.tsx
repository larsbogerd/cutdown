import {
  useLayoutEffect,
  useRef,
  type ButtonHTMLAttributes,
  type InputHTMLAttributes,
  type KeyboardEvent,
  type ReactNode,
  type SelectHTMLAttributes,
} from "react";
import { AlertTriangle, ChevronDown, CircleAlert, X } from "lucide-react";
import { hasModifier, isMenuKey } from "../lib/shortcuts";

type ButtonVariant = "default" | "quiet" | "primary" | "confirm" | "danger";

const BUTTON_VARIANTS: Record<ButtonVariant, string> = {
  default: "control",
  quiet:
    "h-7 rounded text-ui text-ink-2 hover:enabled:bg-control hover:enabled:text-ink disabled:opacity-40",
  primary:
    "h-7 rounded text-ui bg-marker hover:enabled:bg-marker-hover text-marker-ink font-semibold disabled:bg-control disabled:text-ink-3",
  /* Main button of a dialog. Yellow stays reserved for exporting. */
  confirm:
    "h-7 rounded text-ui bg-ink hover:enabled:bg-white text-stage font-semibold disabled:bg-control disabled:text-ink-3",
  danger:
    "h-7 rounded text-ui text-ink-2 hover:enabled:bg-control hover:enabled:text-error disabled:opacity-40",
};

export function Button({
  variant = "default",
  className = "",
  type = "button",
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: ButtonVariant }) {
  return (
    <button
      type={type}
      className={`px-2.5 inline-flex items-center justify-center gap-1.5 whitespace-nowrap shrink-0 transition-colors cursor-pointer disabled:cursor-not-allowed ${BUTTON_VARIANTS[variant]} ${className}`}
      {...props}
    />
  );
}

/** Square icon button. `label` is both the accessible name and the tooltip. */
export function IconButton({
  label,
  title,
  pressed,
  variant = "quiet",
  className = "",
  ...props
}: Omit<ButtonHTMLAttributes<HTMLButtonElement>, "aria-label"> & {
  label: string;
  pressed?: boolean;
  variant?: ButtonVariant;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      aria-pressed={pressed}
      title={title ?? label}
      className={`w-7 inline-flex items-center justify-center shrink-0 transition-colors cursor-pointer disabled:cursor-not-allowed ${
        pressed ? "h-7 rounded bg-selected text-ink" : BUTTON_VARIANTS[variant]
      } ${className}`}
      {...props}
    />
  );
}

function isMenuOpen(select: HTMLSelectElement): boolean {
  try {
    return select.matches(":open");
  } catch {
    // Older webviews don't know the selector. Their open menus take all keys.
    return false;
  }
}

/**
 * Dropdown that opens the operating system's own menu. With `fit`, the label of
 * the chosen option, it is exactly as wide as that label needs.
 *
 * After use with the mouse or Esc it gives up focus, so that shortcuts don't
 * change the setting. It keeps focus for people who reach it with Tab.
 */
export function Select({
  className = "",
  fit,
  children,
  onPointerDown,
  onKeyDown,
  onChange,
  onBlur,
  ...props
}: SelectHTMLAttributes<HTMLSelectElement> & { fit?: string }) {
  const clickedRef = useRef(false);

  const handleKeyDown = (e: KeyboardEvent<HTMLSelectElement>) => {
    const select = e.currentTarget;
    onKeyDown?.(e);
    if (e.defaultPrevented) return;
    if (e.key === "Escape") {
      // This Esc is for the menu, not for Crop mode.
      e.preventDefault();
      e.stopPropagation();
      select.blur();
      return;
    }
    if (isMenuKey(e.key)) {
      clickedRef.current = false;
    } else if (clickedRef.current && !hasModifier(e) && !isMenuOpen(select)) {
      // The system menu can close without any event, which leaves focus here.
      // Pass the key on as if the menu had already lost it.
      e.preventDefault();
      e.stopPropagation();
      select.blur();
      document.body.dispatchEvent(new window.KeyboardEvent("keydown", e.nativeEvent));
    }
  };

  return (
    <span className={`relative block min-w-0 ${className}`}>
      {fit !== undefined && (
        <span
          aria-hidden="true"
          className="block h-7 pl-2.5 pr-8 text-ui whitespace-nowrap invisible"
        >
          {fit}
        </span>
      )}
      <select
        className={`control w-full pl-2.5 pr-7 appearance-none cursor-pointer ${
          fit === undefined ? "truncate" : "absolute inset-0"
        }`}
        {...props}
        onPointerDown={(e) => {
          clickedRef.current = true;
          onPointerDown?.(e);
        }}
        onKeyDown={handleKeyDown}
        onKeyUp={(e) => {
          // The macOS menu keeps the key press to itself.
          if (e.key === "Escape") e.currentTarget.blur();
        }}
        onChange={(e) => {
          const select = e.currentTarget;
          onChange?.(e);
          if (clickedRef.current) select.blur();
        }}
        onBlur={(e) => {
          clickedRef.current = false;
          onBlur?.(e);
        }}
      >
        {children}
      </select>
      <ChevronDown
        aria-hidden="true"
        className="absolute right-2 top-1.5 w-4 h-4 text-ink-2 pointer-events-none"
      />
    </span>
  );
}

/** Mutually exclusive modes that change which controls are shown below them. */
export function Segments<T extends string>({
  label,
  value,
  overridden = false,
  options,
  onChange,
}: {
  label: string;
  value: T;
  /** Something else is in charge for now. Outlines `value` as the way back. */
  overridden?: boolean;
  options: ReadonlyArray<{ id: T; label: string }>;
  onChange: (next: T) => void;
}) {
  return (
    <div
      role="group"
      aria-label={label}
      className="flex rounded bg-control overflow-hidden"
    >
      {options.map((opt) => (
        <button
          key={opt.id}
          type="button"
          aria-pressed={opt.id === value && !overridden}
          onClick={() => onChange(opt.id)}
          className={`flex-1 h-7 px-2 rounded text-ui whitespace-nowrap transition-colors cursor-pointer -outline-offset-2! ${
            opt.id !== value
              ? "text-ink-2 hover:text-ink"
              : overridden
                ? "text-ink-2 hover:text-ink shadow-[inset_0_0_0_1px_#6e6e6e]"
                : "bg-selected text-ink font-medium"
          }`}
        >
          {opt.label}
        </button>
      ))}
    </div>
  );
}

export function Checkbox({
  className = "",
  ...props
}: Omit<InputHTMLAttributes<HTMLInputElement>, "type">) {
  return <input type="checkbox" className={`check ${className}`} {...props} />;
}

/** Checkbox with its label and, when needed, one line of explanation. */
export function CheckField({
  label,
  hint,
  checked,
  onChange,
}: {
  label: string;
  hint?: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <label className="flex items-start gap-2 cursor-pointer">
      <Checkbox
        className="mt-px"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
      />
      <span>
        {label}
        {hint && <span className="block text-note text-ink-2">{hint}</span>}
      </span>
    </label>
  );
}

/** One labelled setting. Labels share a column so values line up. */
export function Row({
  label,
  action,
  children,
}: {
  label: string;
  /** Small button at the end of the label column. */
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="grid grid-cols-[92px_minmax(0,1fr)] items-center gap-2">
      <div className="flex items-center justify-between">
        <span className="text-ui text-ink-2">{label}</span>
        {action}
      </div>
      <div className="min-w-0 flex items-center gap-1.5">{children}</div>
    </div>
  );
}

export function SectionTitle({
  children,
  action,
}: {
  children: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="h-7 flex items-center justify-between gap-2">
      <h2 className="text-ui font-semibold text-ink">{children}</h2>
      {action}
    </div>
  );
}

/** A warning or error always carries an icon and words, never colour alone. */
export function Notice({
  tone,
  children,
  className = "",
}: {
  tone: "warn" | "error";
  children: ReactNode;
  className?: string;
}) {
  const Icon = tone === "error" ? CircleAlert : AlertTriangle;
  return (
    <div
      role={tone === "error" ? "alert" : undefined}
      className={`flex items-start gap-2 text-ui text-ink ${className}`}
    >
      <Icon
        aria-hidden="true"
        className={`w-4 h-4 mt-px shrink-0 ${
          tone === "error" ? "text-error" : "text-warn"
        }`}
      />
      <div className="min-w-0 flex-1">{children}</div>
    </div>
  );
}

/** Full-width message under the top bar. Without a tone, it is neither a warning nor an error. */
export function Banner({
  tone,
  children,
  action,
  onDismiss,
}: {
  tone: "warn" | "error" | null;
  children: ReactNode;
  action?: ReactNode;
  onDismiss?: () => void;
}) {
  return (
    <div className="shrink-0 mb-0.5 px-3 py-1.5 bg-panel flex items-center gap-2">
      {tone ? (
        <Notice tone={tone} className="flex-1 min-w-0">
          {children}
        </Notice>
      ) : (
        <div className="flex-1 min-w-0">{children}</div>
      )}
      {action}
      {onDismiss && (
        <IconButton label="Dismiss" onClick={onDismiss}>
          <X className="w-4 h-4" />
        </IconButton>
      )}
    </div>
  );
}

export function ProgressBar({
  percent,
  label,
}: {
  percent: number | null;
  label: string;
}) {
  const value = Math.max(0, Math.min(100, percent ?? 0));
  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={percent === null ? undefined : Math.round(value)}
      className="h-1.5 rounded-full bg-stage overflow-hidden"
    >
      <div
        className="h-full rounded-full bg-marker transition-[width] duration-150"
        style={{ width: `${value}%` }}
      />
    </div>
  );
}

/** Shortens a file name in the middle, so an ending such as "_part1.mp4" stays. */
export function FileName({
  name,
  className = "",
}: {
  name: string;
  className?: string;
}) {
  const split = Math.max(0, name.length - 14);
  return (
    <span className={`flex min-w-0 ${className}`} title={name}>
      <span className="truncate whitespace-pre">{name.slice(0, split)}</span>
      <span className="shrink-0 whitespace-pre">{name.slice(split)}</span>
    </span>
  );
}

/**
 * Modal dialog, or a full-height sheet on the right. The native element keeps
 * the keyboard inside it and gives focus back when it closes.
 */
export function Dialog({
  title,
  side = false,
  className = "",
  onClose,
  children,
}: {
  title: ReactNode;
  side?: boolean;
  className?: string;
  onClose: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);

  useLayoutEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    dialog.showModal();
    (
      dialog.querySelector<HTMLElement>("[data-initial-focus]") ?? dialog
    ).focus();
    return () => dialog.close();
  }, []);

  return (
    <dialog
      ref={ref}
      tabIndex={-1}
      aria-labelledby="dialog-title"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onMouseDown={(e) => {
        if (e.target !== e.currentTarget) return;
        // Otherwise the press itself moves focus away after it was given back.
        e.preventDefault();
        onClose();
      }}
      className={`p-0 bg-stage text-ink shadow-2xl overflow-hidden outline-none! backdrop:bg-black/60 ${
        side
          ? "ml-auto my-0 mr-0 h-full max-h-none"
          : "m-auto rounded-lg max-h-[85vh]"
      } ${className}`}
    >
      <div
        className={`flex flex-col gap-0.5 ${side ? "h-full" : "max-h-[85vh]"}`}
      >
        <div className="shrink-0 h-11 pl-4 pr-2 bg-panel flex items-center justify-between gap-2">
          <h2 id="dialog-title" className="min-w-0 font-semibold">
            {title}
          </h2>
          <IconButton label="Close" onClick={onClose}>
            <X className="w-4 h-4" />
          </IconButton>
        </div>
        {children}
      </div>
    </dialog>
  );
}
