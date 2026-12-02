import { describe, it, expect, vi } from "vitest";
import { watchDragEnd } from "./drag-end-watch";

describe("watchDragEnd", () => {
  it("ends on a document drop or dragend, once", () => {
    const onEnd = vi.fn();
    watchDragEnd(document, onEnd);
    document.dispatchEvent(new Event("drop"));
    document.dispatchEvent(new Event("dragend"));
    expect(onEnd).toHaveBeenCalledTimes(1);
  });

  it("ends when the source row unmounted mid-drag and the pointer moves again", () => {
    let t = 0;
    const onEnd = vi.fn();
    const row = document.createElement("div");
    document.body.appendChild(row);
    watchDragEnd(document, onEnd, 250, () => t);
    row.remove(); // windowed out while scrolling
    row.dispatchEvent(new Event("dragend", { bubbles: true })); // fires on a detached node
    expect(onEnd).not.toHaveBeenCalled();
    t = 100;
    document.dispatchEvent(new Event("mousemove")); // inside the grace period
    expect(onEnd).not.toHaveBeenCalled();
    t = 400;
    document.dispatchEvent(new Event("mousemove"));
    expect(onEnd).toHaveBeenCalledTimes(1);
  });

  it("stops listening once removed", () => {
    const onEnd = vi.fn();
    const stop = watchDragEnd(document, onEnd);
    stop();
    document.dispatchEvent(new Event("drop"));
    expect(onEnd).not.toHaveBeenCalled();
  });
});
