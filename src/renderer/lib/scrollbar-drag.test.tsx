import { describe, it, expect, afterEach } from "vitest";
import { trackScrollbarDrag, type ScrollbarDrag } from "./scrollbar-drag";

let drag: ScrollbarDrag | null = null;
let box: HTMLDivElement;

function start(): ScrollbarDrag {
  box = document.createElement("div");
  document.body.appendChild(box);
  drag = trackScrollbarDrag(box);
  box.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
  return drag;
}

afterEach(() => {
  drag?.dispose();
  drag = null;
  box?.remove();
});

describe("the scrollbar drag flag", () => {
  it("is set by a press on the scroller itself, not on its content", () => {
    const d = start();
    expect(d.isDragging()).toBe(true);
    window.dispatchEvent(new MouseEvent("pointerup"));
    const child = document.createElement("span");
    box.appendChild(child);
    child.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
    expect(d.isDragging()).toBe(false);
  });

  it("clears on pointercancel", () => {
    const d = start();
    window.dispatchEvent(new MouseEvent("pointercancel"));
    expect(d.isDragging()).toBe(false);
  });

  it("clears on window blur", () => {
    const d = start();
    window.dispatchEvent(new Event("blur"));
    expect(d.isDragging()).toBe(false);
  });

  it("clears on a pointermove with no button held, and survives one with the button held", () => {
    const d = start();
    window.dispatchEvent(new MouseEvent("pointermove", { buttons: 1 }));
    expect(d.isDragging()).toBe(true);
    window.dispatchEvent(new MouseEvent("pointermove", { buttons: 0 }));
    expect(d.isDragging()).toBe(false);
  });
});
