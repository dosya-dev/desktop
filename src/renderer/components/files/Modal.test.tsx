import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Modal } from "./Modal";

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

function Harness({ body }: { body: (close: () => void) => React.ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <div>
      <button type="button" data-testid="opener" onClick={() => setOpen(true)}>Rename</button>
      {open && <Modal onClose={() => setOpen(false)}>{body(() => setOpen(false))}</Modal>}
    </div>
  );
}

function mount(body: (close: () => void) => React.ReactNode) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root!.render(<Harness body={body} />));
  const opener = container.querySelector<HTMLButtonElement>('[data-testid="opener"]')!;
  opener.focus();
  act(() => opener.click());
  return opener;
}

const key = (el: Element, k: string, init: KeyboardEventInit = {}) =>
  act(() => { el.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true, ...init })); });
const active = () => document.activeElement as HTMLElement;

const form = (close: () => void) => (
  <>
    <h3>Rename</h3>
    <input aria-label="Name" />
    <button type="button" onClick={close}>Cancel</button>
    <button type="button">Save</button>
  </>
);

describe("Modal", () => {
  it("is a modal dialog named by its heading, with focus on its first control", () => {
    mount(form);
    const dialog = container!.querySelector('[role="dialog"]')!;
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    const title = document.getElementById(dialog.getAttribute("aria-labelledby")!);
    expect(title?.textContent).toBe("Rename");
    expect(active().getAttribute("aria-label")).toBe("Name");
  });

  it("starts on the control marked data-autofocus", () => {
    mount((close) => (
      <>
        <h3>Delete?</h3>
        <button type="button" data-autofocus onClick={close}>Cancel</button>
        <button type="button">Delete</button>
      </>
    ));
    expect(active().textContent).toBe("Cancel");
  });

  it("keeps Tab and Shift+Tab inside", () => {
    mount(form);
    const save = [...container!.querySelectorAll("button")].find((b) => b.textContent === "Save")!;
    save.focus();
    key(save, "Tab");
    expect(active().getAttribute("aria-label")).toBe("Name");
    key(active(), "Tab", { shiftKey: true });
    expect(active()).toBe(save);
  });

  it("closes on Escape, without the key reaching a listener underneath, and gives focus back", () => {
    const opener = mount(form);
    const below = vi.fn();
    window.addEventListener("keydown", below);
    key(active(), "Escape");
    window.removeEventListener("keydown", below);
    expect(container!.querySelector('[role="dialog"]')).toBeNull();
    expect(below).not.toHaveBeenCalled();
    expect(active()).toBe(opener);
  });

  it("gives focus back when closed by one of its own buttons", () => {
    const opener = mount(form);
    const cancel = [...container!.querySelectorAll("button")].find((b) => b.textContent === "Cancel")!;
    act(() => cancel.click());
    expect(container!.querySelector('[role="dialog"]')).toBeNull();
    expect(active()).toBe(opener);
  });

  it("steps back for content that declares its own dialog role", () => {
    mount(() => (
      <div role="alertdialog" aria-modal="true" aria-labelledby="t">
        <h3 id="t">Sure?</h3>
        <button type="button">OK</button>
      </div>
    ));
    expect(container!.querySelectorAll('[role="dialog"],[role="alertdialog"]').length).toBe(1);
    expect(container!.querySelector('[role="alertdialog"]')).not.toBeNull();
  });
});
