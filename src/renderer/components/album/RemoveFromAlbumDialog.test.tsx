// "Move to trash" from an album says so when the server left files where they are.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const { post, toasts } = vi.hoisted(() => ({
  post: vi.fn(),
  toasts: [] as { kind: string; title: string; description?: unknown }[],
}));
vi.mock("@/lib/api-client", async (orig) => ({ ...(await orig<typeof import("@/lib/api-client")>()), api: { get: vi.fn(), put: vi.fn(), post } }));
vi.mock("sonner", () => {
  const push = (kind: string) => (title: string, options?: { description?: unknown }) => { toasts.push({ kind, title, description: options?.description }); };
  return { toast: { success: push("success"), error: push("error"), info: push("info") } };
});

const { ApiError } = await import("@/lib/api-client");
const { RemoveFromAlbumDialog } = await import("./RemoveFromAlbumDialog");

/** What the server will move; it skips the rest without calling it an error. */
let movable: Set<string>;
/** What it finds in the trash already, and says so. */
let trashed: Set<string>;
let sent: string[][];
let fails: unknown;
const onDone = vi.fn();
let root: Root;
let container: HTMLDivElement;

beforeAll(() => { (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true; });
beforeEach(() => {
  movable = new Set(["still", "video", "plain"]);
  trashed = new Set();
  sent = [];
  fails = undefined;
  toasts.length = 0;
  onDone.mockReset();
  post.mockImplementation(async (path: string, body: { file_ids: string[] }) => {
    expect(path).toBe("/api/files/batch-delete");
    sent.push(body.file_ids);
    if (fails) throw fails;
    const moved = body.file_ids.filter((id) => movable.has(id));
    const before = body.file_ids.filter((id) => trashed.has(id)).length;
    return { ok: true, deleted: moved.length, deleted_ids: moved, folders_deleted: 0, ...(before > 0 ? { already_trashed: before } : {}) };
  });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => { act(() => root.unmount()); container.remove(); });

/** Opens the dialog for a Live Photo and a plain photo, then Delete and its confirmation. */
async function deleteBoth() {
  act(() => {
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <RemoveFromAlbumDialog
          workspaceId="ws_1" albumId="alb_1" homeFolderId="fo_1" fileIds={["still", "plain"]}
          files={[{ id: "still", live_video_id: "video" }, { id: "plain" }]}
          onClose={() => {}} onDone={onDone}
        />
      </QueryClientProvider>,
    );
  });
  for (const action of ["delete", "confirm-delete"]) {
    const button = document.querySelector<HTMLElement>(`[data-action="${action}"]`);
    expect(button, action).toBeTruthy();
    await act(async () => { button!.click(); });
  }
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}

describe("RemoveFromAlbumDialog delete", () => {
  it("finishes without a message when everything went to the trash", async () => {
    await deleteBoth();
    expect(sent).toEqual([["still", "plain", "video"]]);
    expect(toasts).toEqual([]);
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it("says so when some of the photos stayed", async () => {
    movable = new Set(["still", "video"]);
    await deleteBoth();
    expect(toasts).toEqual([{ kind: "error", title: "Some items could not be deleted", description: "1 file moved to trash." }]);
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it("says nothing about a video that stayed or a photo that was in the trash before", async () => {
    movable = new Set(["still"]);
    trashed = new Set(["video", "plain"]);
    await deleteBoth();
    expect(toasts).toEqual([]);
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it("says so when none of them went", async () => {
    movable = new Set();
    await deleteBoth();
    expect(toasts).toEqual([{ kind: "error", title: "Delete failed", description: "The selected files could not be moved to trash." }]);
  });

  it("gives the reason of a refused request", async () => {
    fails = new ApiError("This file is locked and cannot be deleted", 403);
    await deleteBoth();
    expect(toasts).toEqual([{ kind: "error", title: "Delete failed", description: "This file is locked and cannot be deleted" }]);
    expect(onDone).toHaveBeenCalledTimes(1);
  });
});
