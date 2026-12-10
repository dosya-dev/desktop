// The move / copy / save-to picker said "No folders yet" while its list was
// still loading, and again when it failed. Loading is a spinner; a failure is
// the error state with Try again.
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

vi.mock("@/lib/api-client", () => ({
  ApiError: class ApiError extends Error {},
  NetworkError: class NetworkError extends Error {},
}));

import { FolderPickerModal } from "./FolderPickerModal";

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

let root: Root | null = null;
let container: HTMLDivElement | null = null;
afterEach(() => { if (root) act(() => root!.unmount()); container?.remove(); root = null; container = null; });

function render(props: Partial<Parameters<typeof FolderPickerModal>[0]>) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      <FolderPickerModal title="Move" actionLabel="Move here" folders={[]} selectedId={null} isPending={false}
        onSelect={() => {}} onConfirm={() => {}} onClose={() => {}} {...props} />,
    );
  });
}

describe("FolderPickerModal", () => {
  it("shows a spinner, not 'No folders yet', while loading", () => {
    render({ loading: true });
    expect(document.querySelector('[data-testid="folder-picker-loading"]')).not.toBeNull();
    expect(document.body.textContent).not.toContain("No folders yet");
  });

  it("shows the error with Try again, not 'No folders yet', when the list failed", () => {
    const onRetry = vi.fn();
    render({ failed: true, error: new Error("x"), onRetry });
    expect(document.querySelector('[data-testid="folder-picker-error"]')).not.toBeNull();
    expect(document.body.textContent).not.toContain("No folders yet");
    act(() => (document.querySelector("[data-error-retry]") as HTMLElement).click());
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("keeps 'No folders yet' for a workspace that really has none", () => {
    render({});
    expect(document.body.textContent).toContain("No folders yet");
  });
});
