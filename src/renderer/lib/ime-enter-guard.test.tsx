import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { installImeEnterGuard } from "./ime-enter-guard";

let root: Root;
let host: HTMLDivElement;
let remove: () => void;
const heard = vi.fn();

beforeAll(() => { (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true; });
beforeEach(() => {
  remove = installImeEnterGuard();
  heard.mockReset();
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  act(() => root.render(
    <div onKeyDown={(e) => heard(e.key)}>
      <input /><textarea /><div className="editor" contentEditable suppressContentEditableWarning />
    </div>,
  ));
});
afterEach(() => { remove(); act(() => root.unmount()); host.remove(); });

function press(selector: string, init: KeyboardEventInit) {
  const e = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
  act(() => { host.querySelector(selector)!.dispatchEvent(e); });
  return e;
}

describe("Enter while a word is being composed", () => {
  it.each(["input", "textarea"])("accepts the word in %s and does nothing else", (field) => {
    expect(press(field, { key: "Enter", isComposing: true }).defaultPrevented).toBe(false);
    // Safari ends the word first and then sends the Enter that did it, under this code.
    press(field, { key: "Enter", keyCode: 229 });
    expect(heard).not.toHaveBeenCalled();
    press(field, { key: "Enter", keyCode: 13 });
    expect(heard).toHaveBeenCalledTimes(1);
  });

  it("leaves the other keys and the rich editors alone", () => {
    press("input", { key: "Escape", isComposing: true });
    press("input", { key: "ArrowDown", isComposing: true });
    press(".editor", { key: "Enter", isComposing: true });
    expect(heard.mock.calls.flat()).toEqual(["Escape", "ArrowDown", "Enter"]);
  });
});
