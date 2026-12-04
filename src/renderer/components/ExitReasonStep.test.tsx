import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

const { ExitReasonStep } = await import("./ExitReasonStep");

beforeAll(() => { (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true; });
let root: Root | null = null;
let container: HTMLDivElement | null = null;
afterEach(() => { if (root) act(() => root!.unmount()); container?.remove(); root = null; container = null; });

async function mount(onContinue = vi.fn()) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root!.render(<ExitReasonStep onContinue={onContinue} continueLabel="Continue" />); });
  return onContinue;
}
const button = (label: string) => [...document.body.querySelectorAll("button")].find((b) => b.textContent?.trim() === label) as HTMLButtonElement;
const click = (el: Element) => act(async () => { (el as HTMLElement).click(); });

describe("ExitReasonStep", () => {
  it("Skip is always enabled and answers null", async () => {
    const onContinue = await mount();
    await click(button("Skip"));
    expect(onContinue).toHaveBeenCalledWith(null);
  });
  it("Continue needs a reason, then sends it with the trimmed detail", async () => {
    const onContinue = await mount();
    expect(button("Continue").disabled).toBe(true);
    await click(button("Too expensive"));
    const ta = document.body.querySelector("textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(ta, "  pricey ");
      ta.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click(button("Continue"));
    expect(onContinue).toHaveBeenCalledWith({ reason: "too_expensive", detail: "pricey" });
  });
  it("shows the privacy hint", async () => {
    await mount();
    expect(document.body.textContent).toContain("Please don't include personal details like passwords or card numbers.");
  });
  it("Too slow sends too_slow; Other asks what it was", async () => {
    const onContinue = await mount();
    await click(button("Too slow"));
    expect(document.body.textContent).toContain("Anything else? (optional)");
    await click(button("Other"));
    expect(document.body.textContent).toContain("What was it? (optional)");
    expect(document.body.textContent).not.toContain("Anything else? (optional)");
    await click(button("Continue"));
    expect(onContinue).toHaveBeenCalledWith({ reason: "other" });
  });
});
