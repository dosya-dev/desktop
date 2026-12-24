import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

const answers: ((value: unknown) => void)[] = [];
vi.mock("@/lib/api-client", () => ({
  ApiError: class extends Error {},
  api: { get: async () => ({ ok: true, lock_mode: "none" }), post: () => new Promise((r) => { answers.push(r); }) },
}));
const success = vi.fn();
vi.mock("sonner", () => ({ toast: { success: (...a: unknown[]) => success(...a), error: vi.fn() } }));
const { LockModal } = await import("./LockModal");

beforeAll(() => { (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true; });
let root: Root;
afterEach(() => { act(() => root.unmount()); document.body.innerHTML = ""; });
const settle = () => new Promise((r) => setTimeout(r, 0));

it("an answer that comes after the dialog was closed leaves the one alone that is open by then", async () => {
  root = createRoot(document.body.appendChild(document.createElement("div")));
  const onClose = vi.fn();
  const onDone = vi.fn();
  const show = (id: string | null) => act(async () => {
    root.render(<LockModal open={!!id} target={id ? { id, name: `${id}.pdf`, type: "file" } : null} onClose={onClose} onDone={onDone} />);
    await settle();
  });
  const apply = () => act(async () => {
    (document.querySelector('input[value="view_only"], [data-testid="lock-mode-view_only"] input, [data-testid="lock-mode-view_only"]') as HTMLElement).click();
    await settle();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true }));
    await settle();
  });
  const answer = () => act(async () => { answers.shift()!({ ok: true }); await settle(); });

  await show("a");
  await apply();
  expect(answers).toHaveLength(1);
  await show(null);
  await show("b");
  await answer();
  expect(success).toHaveBeenCalledTimes(1);
  expect(onDone).toHaveBeenCalledTimes(1);
  expect(onClose).not.toHaveBeenCalled();

  await apply();
  await answer();
  expect(onClose).toHaveBeenCalledTimes(1);
});
