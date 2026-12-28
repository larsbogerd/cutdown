// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Select } from "./controls";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let host: HTMLElement;
let select: HTMLSelectElement;
const onChange = vi.fn();
const shortcut = vi.fn();
const onWindowKey = (e: KeyboardEvent) => shortcut(e.key, e.target);

const press = (key: string, type = "keydown") => {
  const event = new KeyboardEvent(type, { key, bubbles: true, cancelable: true });
  act(() => void select.dispatchEvent(event));
  return event;
};
const click = () =>
  act(() => {
    select.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    select.focus();
  });
const pick = (value: string) =>
  act(() => {
    select.value = value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });

beforeEach(() => {
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  act(() =>
    root.render(
      <Select aria-label="Resolution" defaultValue="source" onChange={onChange}>
        <option value="source">Match source</option>
        <option value="custom">Custom</option>
      </Select>
    )
  );
  select = host.querySelector("select")!;
  window.addEventListener("keydown", onWindowKey);
});
afterEach(() => {
  window.removeEventListener("keydown", onWindowKey);
  act(() => root.unmount());
  host.remove();
  vi.clearAllMocks();
});

describe("Select focus", () => {
  it("gives up focus after a mouse pick", () => {
    click();
    pick("custom");
    expect(onChange).toHaveBeenCalledOnce();
    expect(document.activeElement).not.toBe(select);
  });

  it.each(["keydown", "keyup"])("gives up focus on Esc (%s)", (type) => {
    act(() => select.focus());
    press("Escape", type);
    expect(document.activeElement).not.toBe(select);
    expect(shortcut).not.toHaveBeenCalled();
  });

  it.each(["c", "i", "o", "s", " "])(
    "passes %j on as a shortcut when the menu closed without a pick",
    (key) => {
      click();
      expect(press(key).defaultPrevented).toBe(true);
      expect(document.activeElement).not.toBe(select);
      expect(shortcut.mock.calls).toEqual([[key, document.body]]);
    }
  );

  it("still counts as clicked after a modifier key", () => {
    click();
    expect(press("Shift").defaultPrevented).toBe(false);
    press("c");
    expect(document.activeElement).not.toBe(select);
  });

  it("keeps focus while someone uses it with the keyboard", () => {
    act(() => select.focus());
    expect(press("ArrowDown").defaultPrevented).toBe(false);
    pick("custom");
    expect(press("c").defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(select);
  });

  it("lets arrow keys take over after a click", () => {
    click();
    press("ArrowDown");
    pick("custom");
    expect(document.activeElement).toBe(select);
  });
});
