import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";

const { RatingCard } = await import("./RatingCard");

beforeAll(() => { (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true; });

let root: Root | null = null;
let container: HTMLDivElement | null = null;
afterEach(() => { if (root) act(() => root!.unmount()); container?.remove(); root = null; });

async function mount(props: Record<string, unknown>) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root!.render(createElement(RatingCard, { name: "Ada", rating: null, closed: false, onRate: async () => {}, ...props } as never)); });
}
const stars = () => Array.from(container!.querySelectorAll<HTMLElement>("[aria-label$='of 5 stars']"));
const btn = (txt: string) => Array.from(container!.querySelectorAll("button")).find((b) => b.textContent === txt);

describe("RatingCard", () => {
  it("moves the star selection with the arrow keys", async () => {
    await mount({});
    expect(stars()).toHaveLength(5);
    await act(async () => { stars()[0].click(); });
    await act(async () => { stars()[0].dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })); });
    expect(stars()[1].getAttribute("aria-checked")).toBe("true");
    await act(async () => { stars()[1].dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true })); });
    expect(stars()[0].getAttribute("aria-checked")).toBe("true");
  });

  it("asks with stars and Skip only; picking stars opens solved, note and Send", async () => {
    const onRate = vi.fn(async () => {});
    const onSkip = vi.fn();
    await mount({ onRate, onSkip });
    expect(container!.textContent).toContain("How was your chat with Ada?");
    expect(container!.querySelector("textarea")).toBeNull();
    expect(btn("Send")).toBeUndefined();
    btn("Skip")!.click();
    expect(onSkip).toHaveBeenCalledTimes(1);
    await act(async () => { stars()[3].click(); });
    expect(container!.querySelector("textarea")!.maxLength).toBe(500);
    expect(btn("Send")!.disabled).toBe(true);
    await act(async () => { btn("Yes")!.click(); });
    expect(btn("Send")!.disabled).toBe(false);
    await act(async () => { btn("Send")!.click(); });
    expect(onRate).toHaveBeenCalledWith(4, true, "");
  });

  it("has no Skip without onSkip", async () => {
    await mount({});
    expect(btn("Skip")).toBeUndefined();
  });

  it("shows a saved rating as a short read-only thanks line", async () => {
    await mount({ rating: { stars: 3, solved: false, comment: "ok", created_at: 1 } });
    expect(container!.textContent).toContain("Thanks for your feedback");
    expect(container!.textContent).toContain("Not solved");
    expect(container!.querySelector("textarea")).toBeNull();
    expect(container!.querySelector("[aria-label='3 of 5 stars']")!.tagName).not.toBe("BUTTON");
  });

  it("shows nothing for an unrated conversation once the window has closed", async () => {
    await mount({ closed: true });
    expect(container!.innerHTML).toBe("");
  });
});
