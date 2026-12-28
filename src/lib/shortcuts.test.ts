// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";
import { hasModifier, isMenuKey, pressableControl, spacePressesControl } from "./shortcuts";

const get = (selector: string) => document.querySelector(selector)!;

afterEach(() => document.body.replaceChildren());

describe("spacePressesControl", () => {
  it.each([
    "<button id='t'>Set in</button>",
    "<button><span id='t'>Set in</span></button>",
    "<input id='t' type='checkbox'>",
    "<details><summary id='t'>More</summary></details>",
  ])("leaves Space to the focused control in %s", (html) => {
    document.body.innerHTML = html;
    expect(spacePressesControl(get("#t"), null)).toBe(true);
  });

  it("keeps Space for playback elsewhere", () => {
    document.body.innerHTML = "<div id='t' tabindex='0'></div><input type='range'>";
    expect(spacePressesControl(document.body, null)).toBe(false);
    expect(spacePressesControl(get("#t"), null)).toBe(false);
    expect(spacePressesControl(get("input"), null)).toBe(false);
    expect(spacePressesControl(null, null)).toBe(false);
  });

  it("keeps Space for playback after a click on the control or its label", () => {
    document.body.innerHTML =
      "<button id='a'></button><button id='b'></button><label><input type='checkbox'><i>Loop</i></label>";
    expect(spacePressesControl(get("#a"), pressableControl(get("#a")))).toBe(false);
    expect(spacePressesControl(get("#b"), pressableControl(get("#a")))).toBe(true);
    expect(spacePressesControl(get("input"), pressableControl(get("i")))).toBe(false);
  });
});

describe("menu keys", () => {
  const event = { key: "e", metaKey: false, ctrlKey: false, altKey: false };
  it("separates menu navigation and modifiers from shortcuts", () => {
    for (const key of ["ArrowDown", "Tab"]) expect(isMenuKey(key)).toBe(true);
    for (const key of ["c", "i", "o", "s", " ", "ArrowLeft"]) {
      expect(isMenuKey(key)).toBe(false);
      expect(hasModifier({ ...event, key })).toBe(false);
    }
    expect(hasModifier({ ...event, key: "Shift" })).toBe(true);
    expect(hasModifier({ ...event, metaKey: true })).toBe(true);
  });
});
