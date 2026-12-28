/** The control that Space presses when `target` has focus. A clicked label focuses its checkbox. */
export function pressableControl(target: EventTarget | null): Element | null {
  if (!(target instanceof Element)) return null;
  return (
    target.closest("button, summary, input[type=checkbox], input[type=radio]") ??
    target.closest("label")?.querySelector("input[type=checkbox], input[type=radio]") ??
    null
  );
}

/**
 * Whether Space belongs to the focused control instead of playback. On Windows a
 * click also gives focus, and playback must still work after that. `clicked` is
 * the control that was clicked since the last Tab.
 */
export function spacePressesControl(target: EventTarget | null, clicked: Element | null): boolean {
  const control = pressableControl(target);
  return control !== null && control !== clicked;
}

const MENU_KEYS = new Set([
  "Tab", "ArrowUp", "ArrowDown", "Home", "End", "PageUp", "PageDown",
]);

/** Keys that change or leave a focused menu. */
export function isMenuKey(key: string): boolean {
  return MENU_KEYS.has(key);
}

/** Modifier keys and combinations such as Cmd+E, which never change a focused menu. */
export function hasModifier(event: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "altKey">) {
  return event.metaKey || event.ctrlKey || event.altKey ||
    ["Shift", "Control", "Alt", "Meta"].includes(event.key);
}
