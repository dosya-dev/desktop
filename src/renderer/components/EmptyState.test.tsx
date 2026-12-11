// The shared empty and error state: three sizes, the red badge only on errors,
// the picture hidden from screen readers, and real buttons.
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Folder, Bell } from "lucide-react";
import { EmptyState } from "./EmptyState";
import { EmptyStateArt } from "./EmptyStateArt";
import { ErrorState } from "./ErrorState";
import { ErrorPanel } from "./ErrorPanel";

beforeAll(() => { (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true; });
let root: Root | null = null;
let container: HTMLDivElement | null = null;
afterEach(() => { if (root) act(() => root!.unmount()); container?.remove(); root = null; container = null; });
function render(ui: React.ReactNode) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root!.render(ui));
  return container;
}

describe("EmptyStateArt", () => {
  it("is hidden from screen readers and has no badge unless it is an error", () => {
    const el = render(<EmptyStateArt icon={Folder} />);
    const art = el.querySelector("[data-empty-art]")!;
    expect(art.getAttribute("aria-hidden")).toBe("true");
    expect(art.getAttribute("data-empty-art")).toBe("full");
    expect(el.querySelector("[data-empty-badge]")).toBeNull();
  });

  it("shows the red badge on errors, in both sizes", () => {
    const el = render(<><EmptyStateArt icon={Bell} error /><EmptyStateArt icon={Bell} error size="compact" cards="rows" /></>);
    expect(el.querySelectorAll("[data-empty-badge]")).toHaveLength(2);
    expect(el.querySelector('[data-empty-art="compact"]')).not.toBeNull();
  });

  it("draws each card kind", () => {
    for (const cards of ["photos", "files", "rows"] as const) {
      const el = render(<EmptyStateArt icon={Folder} cards={cards} />);
      expect(el.querySelectorAll("[data-empty-art] > div").length).toBeGreaterThanOrEqual(3);
      act(() => root!.unmount()); container!.remove(); root = null;
    }
  });
});

describe("EmptyState", () => {
  it("full: heading, line, two pill buttons and a hidden picture", () => {
    const upload = vi.fn();
    const folder = vi.fn();
    const el = render(
      <EmptyState icon={Folder} title="This folder is empty" body="Drop files here." primary={{ label: "Upload files", onClick: upload, testId: "up" }} secondary={{ label: "New folder", onClick: folder }} testId="empty" />,
    );
    const root = el.querySelector('[data-testid="empty"]')!;
    expect(root.getAttribute("data-empty-state")).toBe("full");
    expect(root.getAttribute("role")).toBeNull();
    expect(root.querySelector("h2")!.textContent).toBe("This folder is empty");
    expect(root.textContent).toContain("Drop files here.");
    const buttons = root.querySelectorAll("button");
    expect(buttons).toHaveLength(2);
    expect([...buttons].every((b) => b.type === "button")).toBe(true);
    act(() => buttons[0].click());
    act(() => buttons[1].click());
    expect(upload).toHaveBeenCalledOnce();
    expect(folder).toHaveBeenCalledOnce();
    expect(root.querySelector("[data-empty-art]")!.getAttribute("aria-hidden")).toBe("true");
    expect(root.querySelector("[data-empty-badge]")).toBeNull();
  });

  it("compact: a short picture over the text", () => {
    const el = render(<EmptyState size="compact" icon={Bell} cards="rows" title="You're all caught up" body="Shares show up here." />);
    expect(el.querySelector('[data-empty-state="compact"]')).not.toBeNull();
    expect(el.querySelector('[data-empty-art="compact"]')).not.toBeNull();
    expect(el.querySelector("button")).toBeNull();
  });

  it("inline: a row card with a small tile and one outline button, no second button", () => {
    const el = render(<EmptyState size="inline" icon={Folder} title="No earlier versions yet" primary={{ label: "Add", onClick: () => {} }} secondary={{ label: "Other", onClick: () => {} }} />);
    expect(el.querySelector('[data-empty-state="inline"]')).not.toBeNull();
    expect(el.querySelector('[data-empty-art="inline"]')!.getAttribute("aria-hidden")).toBe("true");
    expect(el.querySelectorAll("button")).toHaveLength(1);
  });

  it("error: marked and role alert in every size (badge on the picture, red icon in a row)", () => {
    for (const size of ["full", "compact", "inline"] as const) {
      const el = render(<EmptyState size={size} error icon={Folder} title="We couldn't load this" />);
      const root = el.querySelector("[data-empty-state]")!;
      expect(root.getAttribute("role")).toBe("alert");
      expect(root.querySelector(size === "inline" ? "[data-empty-error-icon]" : "[data-empty-badge]")).not.toBeNull();
      rootUnmount();
    }
  });

  it("a busy action is disabled", () => {
    const el = render(<EmptyState icon={Folder} title="t" primary={{ label: "Go", onClick: () => {}, busy: true }} />);
    expect(el.querySelector("button")!.disabled).toBe(true);
  });
});

function rootUnmount() { if (root) act(() => root!.unmount()); container?.remove(); root = null; container = null; }

describe("ErrorState through EmptyState", () => {
  it("keeps its sizes: full, compact and compact inline", () => {
    const el = render(
      <>
        <ErrorState testId="a" onRetry={() => {}} />
        <ErrorState testId="b" compact onRetry={() => {}} />
        <ErrorState testId="c" compact inline onRetry={() => {}} />
      </>,
    );
    expect(el.querySelector('[data-testid="a"]')!.getAttribute("data-error-state")).toBe("full");
    expect(el.querySelector('[data-testid="b"]')!.getAttribute("data-error-state")).toBe("compact");
    expect(el.querySelector('[data-testid="c"]')!.getAttribute("data-error-state")).toBe("inline");
    expect(el.querySelector('[data-testid="b"] [data-empty-art="compact"]')).not.toBeNull();
    expect(el.querySelector('[data-testid="c"] [data-empty-art="inline"]')).not.toBeNull();
    for (const id of ["a", "b", "c"]) {
      const node = el.querySelector(`[data-testid="${id}"]`)!;
      expect(node.getAttribute("role")).toBe("alert");
      expect(node.querySelector(id === "c" ? "[data-empty-error-icon]" : "[data-empty-badge]")).not.toBeNull();
      expect(node.querySelector("[data-error-retry]")!.textContent).toBe("Try again");
    }
  });

  it("Try again calls onRetry, and is disabled while retrying", () => {
    const retry = vi.fn();
    const el = render(<ErrorState title="We couldn't load notifications" onRetry={retry} />);
    expect(el.textContent).toContain("We couldn't load notifications");
    act(() => (el.querySelector("[data-error-retry]") as HTMLButtonElement).click());
    expect(retry).toHaveBeenCalledOnce();
    rootUnmount();
    const el2 = render(<ErrorState onRetry={retry} retrying />);
    expect((el2.querySelector("[data-error-retry]") as HTMLButtonElement).disabled).toBe(true);
  });

  it("no retry, no button; a secondary action sits beside Try again", () => {
    const el = render(<ErrorState testId="x" />);
    expect(el.querySelector("button")).toBeNull();
    rootUnmount();
    const open = vi.fn();
    const el2 = render(<ErrorState onRetry={() => {}} secondary={{ label: "Open Status", onClick: open }} />);
    const buttons = el2.querySelectorAll("button");
    expect([...buttons].map((b) => b.textContent)).toEqual(["Try again", "Open Status"]);
  });

  it("ErrorPanel renders the full error state", () => {
    const el = render(<ErrorPanel message="Could not load" onRetry={() => {}} />);
    expect(el.querySelector('[data-error-state="full"] h2')!.textContent).toBe("Could not load");
  });
});
