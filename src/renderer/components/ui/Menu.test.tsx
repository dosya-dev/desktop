import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Menu, type MenuInitialFocus } from "./Menu";

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

let root: Root | null = null;
let container: HTMLDivElement | null = null;
afterEach(() => {
  if (root) act(() => root!.unmount());
  container?.remove();
  root = null;
  container = null;
});

function Harness({ initialFocus, onPick }: { initialFocus: MenuInitialFocus; onPick: (label: string) => void }) {
  const [open, setOpen] = useState(false);
  return (
    <div>
      <button type="button" data-testid="trigger" onClick={() => setOpen((v) => !v)}>Actions</button>
      <button type="button" data-testid="after">After</button>
      {open && (
        <Menu onClose={() => setOpen(false)} initialFocus={initialFocus} aria-label="Actions">
          {["Open", "Rename", "Move", "Delete"].map((label) => (
            <button key={label} type="button" role="menuitem" tabIndex={-1} onClick={() => { onPick(label); setOpen(false); }}>
              {label}
            </button>
          ))}
        </Menu>
      )}
    </div>
  );
}

function mount(initialFocus: MenuInitialFocus = "first", onPick = vi.fn()) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root!.render(<Harness initialFocus={initialFocus} onPick={onPick} />));
  const trigger = container.querySelector<HTMLButtonElement>('[data-testid="trigger"]')!;
  return { trigger, onPick };
}

const key = (el: Element, k: string, init: KeyboardEventInit = {}) =>
  act(() => { el.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true, ...init })); });

const open = (trigger: HTMLButtonElement) => {
  trigger.focus();
  act(() => trigger.click());
};

const active = () => document.activeElement as HTMLElement;

describe("Menu", () => {
  it("is a named menu whose first item takes focus when opened from the keyboard", () => {
    const { trigger } = mount("first");
    open(trigger);
    const menu = container!.querySelector('[role="menu"]')!;
    expect(menu.getAttribute("aria-label")).toBe("Actions");
    expect(active().textContent).toBe("Open");
  });

  it("moves with the arrows, wraps, and jumps with Home, End and a letter", () => {
    const { trigger } = mount("first");
    open(trigger);
    key(active(), "ArrowDown");
    expect(active().textContent).toBe("Rename");
    key(active(), "ArrowUp");
    key(active(), "ArrowUp");
    expect(active().textContent).toBe("Delete");
    key(active(), "ArrowDown");
    expect(active().textContent).toBe("Open");
    key(active(), "End");
    expect(active().textContent).toBe("Delete");
    key(active(), "Home");
    expect(active().textContent).toBe("Open");
    key(active(), "m");
    expect(active().textContent).toBe("Move");
  });

  it("closes on Escape and gives focus back to the trigger", () => {
    const { trigger } = mount("first");
    open(trigger);
    key(active(), "ArrowDown");
    key(active(), "Escape");
    expect(container!.querySelector('[role="menu"]')).toBeNull();
    expect(active()).toBe(trigger);
  });

  it("does not let Escape reach a window listener underneath", () => {
    const { trigger } = mount("first");
    const below = vi.fn();
    window.addEventListener("keydown", below);
    open(trigger);
    key(active(), "Escape");
    window.removeEventListener("keydown", below);
    expect(below).not.toHaveBeenCalled();
  });

  it("closes on Tab with focus back on the trigger, so Tab moves on from there", () => {
    const { trigger } = mount("first");
    open(trigger);
    key(active(), "Tab");
    expect(container!.querySelector('[role="menu"]')).toBeNull();
    expect(active()).toBe(trigger);
  });

  it("returns focus to the trigger when an item is chosen", () => {
    const { trigger, onPick } = mount("first");
    open(trigger);
    key(active(), "ArrowDown");
    act(() => active().click());
    expect(onPick).toHaveBeenCalledWith("Rename");
    expect(active()).toBe(trigger);
  });

  it("holds focus on the menu itself after a pointer open, and the arrows still work", () => {
    const { trigger } = mount("menu");
    open(trigger);
    const menu = container!.querySelector<HTMLElement>('[role="menu"]')!;
    expect(active()).toBe(menu);
    key(menu, "ArrowDown");
    expect(active().textContent).toBe("Open");
  });

  it("leaves focus alone when told to", () => {
    const { trigger } = mount("none");
    open(trigger);
    expect(active()).toBe(trigger);
  });
});
