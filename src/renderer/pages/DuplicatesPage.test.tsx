// The Duplicates page counts, confirms and sends only copies that are still in
// the list, and says what the server really moved. Same cases as the web page's
// test (apps/web/src/pages/duplicates.test.tsx).
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const { get, post, toasts, workspace } = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  toasts: [] as { kind: string; title: string; description?: unknown }[],
  workspace: { id: "ws_1" },
}));
vi.mock("@/lib/api-client", async (orig) => ({ ...(await orig<typeof import("@/lib/api-client")>()), api: { get, post } }));
vi.mock("@/lib/workspace-context", () => ({ useWorkspace: () => ({ active: { id: workspace.id, name: "Team" } }) }));
vi.mock("@/lib/use-permissions", () => ({ usePermissions: () => ({ can: () => true }) }));
vi.mock("sonner", () => {
  const push = (kind: string) => (title: string, options?: { description?: unknown }) => { toasts.push({ kind, title, description: options?.description }); };
  return { toast: { success: push("success"), error: push("error"), info: push("info") } };
});

const { ApiError } = await import("@/lib/api-client");
const { DuplicatesPage } = await import("./DuplicatesPage");

/** The server: which files are live, by the content they hold, and which ones this person may not delete. */
let live: Record<string, string>;
let notMine: Set<string>;
let sent: string[][];
let deleteFails: unknown;
let listFails: unknown;

const listing = () => {
  const byContent = new Map<string, string[]>();
  for (const [id, content] of Object.entries(live)) byContent.set(content, [...(byContent.get(content) ?? []), id]);
  const groups = [...byContent].filter(([, ids]) => ids.length > 1).map(([content, ids]) => ({
    content_hash: content, size_bytes: 1000, count: ids.length, wasted_bytes: (ids.length - 1) * 1000,
    files: ids.map((id, i) => ({
      id, name: `${id}.pdf`, folder_id: null, folder_path: null, created_at: 1_700_000_000 - i,
      uploaded_by: "u1", uploader_name: "Ada", mime_type: "application/pdf", extension: ".pdf",
    })),
  }));
  return { ok: true, groups, total_groups: groups.length, total_wasted_bytes: 1000, scanning: { pending: 0 } };
};

let root: Root | null = null;
let container: HTMLDivElement | null = null;
let queryClient: QueryClient;

beforeAll(() => { (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true; });
beforeEach(() => {
  live = { a_new: "A", a_old: "A", b_new: "B", b_old: "B" };
  notMine = new Set();
  sent = [];
  deleteFails = undefined;
  listFails = undefined;
  workspace.id = "ws_1";
  toasts.length = 0;
  get.mockImplementation(async (path: string) => {
    if (listFails) throw listFails;
    return path.endsWith("ws_1") ? listing() : { ok: true, groups: [], total_groups: 0, total_wasted_bytes: 0, scanning: { pending: 0 } };
  });
  post.mockImplementation(async (path: string, body: { file_ids: string[] }) => {
    expect(path).toBe("/api/files/batch-delete");
    sent.push(body.file_ids);
    if (deleteFails) throw deleteFails;
    const moved = body.file_ids.filter((id) => id in live && !notMine.has(id));
    for (const id of moved) delete live[id];
    return { ok: true, deleted: moved.length, deleted_ids: moved, folders_deleted: 0 };
  });
});
afterEach(() => {
  if (root) act(() => root!.unmount());
  container?.remove();
  root = null;
  container = null;
});

const flush = async () => { for (let i = 0; i < 12; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };
const tid = (id: string) => container!.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const click = async (id: string) => {
  expect(tid(id), id).toBeTruthy();
  await act(async () => { tid(id)!.click(); });
  await flush();
};
const page = () => (
  <QueryClientProvider client={queryClient}><MemoryRouter><DuplicatesPage /></MemoryRouter></QueryClientProvider>
);
async function render() {
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root!.render(page()); });
  await flush();
}
const dialog = () => container!.querySelector('[role="alertdialog"]');

describe("DuplicatesPage", () => {
  it("moves the selected copies after one question, and says so", async () => {
    await render();
    await click("dup-select-all-but-newest");
    await click("dup-delete");
    expect(dialog()?.textContent).toContain("Move 2 files to trash?");
    expect(tid("dup-full-group-warning")).toBeNull();
    await click("dup-confirm");
    expect(sent).toEqual([["a_old", "b_old"]]);
    expect(toasts).toEqual([{ kind: "success", title: "Moved to trash", description: "2 files moved to trash." }]);
    expect(dialog()).toBeNull();
  });

  it('does not say "moved" when the server moved nothing', async () => {
    notMine = new Set(["a_old", "b_old"]);
    await render();
    await click("dup-select-all-but-newest");
    await click("dup-delete");
    await click("dup-confirm");
    expect(toasts).toEqual([{ kind: "error", title: "Delete failed", description: "The selected files could not be moved to trash." }]);
  });

  it("says how many went when some did not", async () => {
    notMine = new Set(["b_old"]);
    await render();
    await click("dup-select-all-but-newest");
    await click("dup-delete");
    await click("dup-confirm");
    expect(toasts).toEqual([{ kind: "error", title: "Some items could not be deleted", description: "1 file moved to trash." }]);
  });

  it("forgets a selected copy that is no longer in the list", async () => {
    await render();
    await click("dup-select-all-but-newest");
    delete live.b_new; // trashed on another device: b_old is not a duplicate any more
    await act(async () => { await queryClient.invalidateQueries(); });
    await flush();
    expect(tid("dup-delete")?.textContent).toBe("Delete 1");
    await click("dup-delete");
    expect(dialog()?.textContent).toContain("Move 1 file to trash?");
    await click("dup-confirm");
    expect(sent).toEqual([["a_old"]]);
    expect(live).toHaveProperty("b_old");
    expect(toasts).toEqual([{ kind: "success", title: "Moved to trash", description: "1 file moved to trash." }]);
  });

  it("offers nothing of the last workspace's selection after a switch", async () => {
    await render();
    await click("dup-select-all-but-newest");
    workspace.id = "ws_2";
    // The page as it is, with a group of its own to act on.
    get.mockImplementation(async () => ({ ...listing(), groups: [{ ...listing().groups[0], files: listing().groups[0].files.map((f) => ({ ...f, id: `other_${f.id}` })) }] }));
    await act(async () => { root!.render(page()); });
    await flush();
    expect(tid("dup-check-other_a_old")).toBeTruthy();
    expect((tid("dup-delete") as HTMLButtonElement).disabled).toBe(true);
    expect((tid("dup-clear") as HTMLButtonElement).disabled).toBe(true);
    expect(tid("dup-delete")?.textContent).toBe("Delete");
  });

  it("warns when the copy that was to stay has gone since the page was opened", async () => {
    live = { a_new: "A", a_mid: "A", a_old: "A" };
    await render();
    await click("dup-select-all-but-newest");
    delete live.a_new;
    await click("dup-delete");
    expect(tid("dup-full-group-warning")?.textContent).toContain("1 group has every copy selected");
  });

  it("asks again instead of sending when the copy that was to stay goes while the question is open", async () => {
    live = { a_new: "A", a_mid: "A", a_old: "A" };
    await render();
    await click("dup-select-all-but-newest");
    await click("dup-delete");
    expect(tid("dup-full-group-warning")).toBeNull();
    delete live.a_new;
    await click("dup-confirm");
    expect(sent).toEqual([]);
    expect(toasts).toEqual([]);
    expect(tid("dup-full-group-warning")).toBeTruthy();
    // The person reads it, and may still want it.
    await act(async () => { await new Promise((r) => setTimeout(r, 600)); });
    await click("dup-confirm");
    expect(sent).toEqual([["a_mid", "a_old"]]);
  });

  it("sends nothing, and says so, when nothing of the selection is left", async () => {
    await render();
    await click("dup-check-b_old");
    delete live.b_old;
    await click("dup-delete");
    expect(dialog()).toBeNull();
    expect(sent).toEqual([]);
    expect(toasts).toEqual([{ kind: "error", title: "Delete failed", description: "The selected files could not be moved to trash." }]);
    // A new selection starts from nothing, without the old question.
    await click("dup-check-a_old");
    expect(dialog()).toBeNull();
    expect(tid("dup-delete")?.textContent).toBe("Delete 1");
  });

  it("keeps the selection and gives the reason when the request fails", async () => {
    deleteFails = new ApiError("This file is locked and cannot be deleted", 403);
    await render();
    await click("dup-select-all-but-newest");
    await click("dup-delete");
    await click("dup-confirm");
    expect(toasts).toEqual([{ kind: "error", title: "Delete failed", description: "This file is locked and cannot be deleted" }]);
    expect(tid("dup-delete")?.textContent).toBe("Delete 2");
  });

  it("sends nothing while the list cannot be read", async () => {
    await render();
    await click("dup-select-all-but-newest");
    await click("dup-delete");
    listFails = new TypeError("Failed to fetch");
    await click("dup-confirm");
    expect(sent).toEqual([]);
    expect(toasts).toEqual([{ kind: "error", title: "Delete failed", description: "The selected files could not be moved to trash." }]);
    expect(tid("dup-delete")?.textContent).toBe("Delete 2");
  });
});

/** The page with its question open, and from then on a clock that only moves when told to. */
async function openQuestion() {
  await render();
  await click("dup-select-all-but-newest");
  await click("dup-delete");
  vi.useFakeTimers();
}
const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
/** From now on every list takes this long. */
const listTakes = (ms: number) => get.mockImplementation(async () => { await new Promise((r) => setTimeout(r, ms)); return listing(); });
/** A click where that button is at this moment, if it is there. */
const press = (id: string) => act(async () => { tid(id)?.click(); });

describe("DuplicatesPage, a question that takes the place of another one", () => {
  beforeEach(() => { live = { a_new: "A", a_mid: "A", a_old: "A" }; });
  afterEach(() => { vi.useRealTimers(); });

  it.each([[60, 150], [100, 200], [200, 250], [250, 200], [20, 500]])(
    "a double click does not answer it (list after %i ms, second click after %i ms)",
    async (listMs, gapMs) => {
      await openQuestion();
      delete live.a_new;
      listTakes(listMs);
      await press("dup-confirm");
      await wait(gapMs);
      await press("dup-confirm");
      await wait(1000);
      expect(sent).toEqual([]);
      expect(tid("dup-full-group-warning")?.textContent).toContain("1 group has every copy selected");
      // Read by now, and answered.
      await press("dup-confirm");
      await wait(1000);
      expect(sent).toEqual([["a_mid", "a_old"]]);
    },
  );

  it("nor does a second Enter, which lands on Cancel, or a second Escape", async () => {
    await openQuestion();
    delete live.a_new;
    listTakes(60);
    await press("dup-confirm");
    await wait(150);
    expect(document.activeElement).toBe(tid("dup-confirm-cancel"));
    await press("dup-confirm-cancel");
    await act(async () => { dialog()?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    await wait(1000);
    expect(tid("dup-full-group-warning")).toBeTruthy();
    await press("dup-confirm-cancel");
    expect(dialog()).toBeNull();
    await wait(1000);
    expect(sent).toEqual([]);
  });

  it("a click right after the list changed under the open question does not answer it", async () => {
    await render();
    await click("dup-select-all-but-newest");
    delete live.a_new;
    vi.useFakeTimers();
    listTakes(300);
    await press("dup-delete");
    await wait(250);
    expect(tid("dup-full-group-warning")).toBeNull();
    await wait(100);
    expect(tid("dup-full-group-warning")).toBeTruthy();
    await press("dup-confirm");
    await wait(1000);
    expect(sent).toEqual([]);
    await press("dup-confirm");
    await wait(1000);
    expect(sent).toEqual([["a_mid", "a_old"]]);
  });

  it("the first question is answered at once, also when the same list came again just before", async () => {
    await render();
    await click("dup-select-all-but-newest");
    vi.useFakeTimers();
    listTakes(300);
    await press("dup-delete");
    await press("dup-confirm");
    await wait(300);
    expect(sent).toEqual([["a_mid", "a_old"]]);

    live = { b_new: "B", b_old: "B" };
    await wait(1000);
    await press("dup-select-all-but-newest");
    await press("dup-delete");
    await wait(301);
    await press("dup-confirm");
    await wait(300);
    expect(sent).toEqual([["a_mid", "a_old"], ["b_old"]]);
  });
});

describe("DuplicatesPage, the check before the files go", () => {
  afterEach(() => { vi.useRealTimers(); });
  const button = () => tid("dup-delete") as HTMLButtonElement;
  const unreachable = { kind: "error", title: "Delete failed", description: "Can't reach the server. Check your connection and try again." };

  it("gives up when no list comes, says so, and sends nothing when it comes after all", async () => {
    await openQuestion();
    let answer = () => {};
    let signal: AbortSignal | undefined;
    get.mockImplementation((_path: string, s?: AbortSignal) => {
      signal = s;
      return new Promise((resolve) => { answer = () => resolve(listing()); });
    });
    await press("dup-confirm");
    await wait(14_000);
    expect(toasts).toEqual([]);
    expect(button().disabled).toBe(true);
    await wait(2_000);
    expect(toasts).toEqual([unreachable]);
    expect(signal?.aborted).toBe(true);
    // The selection is still there, to try again.
    expect(button().textContent).toBe("Delete 2");
    expect(button().disabled).toBe(false);
    answer();
    await wait(1000);
    expect(sent).toEqual([]);
    expect(toasts).toHaveLength(1);
    expect(dialog()).toBeNull();
  });

  it("a slow list is waited for", async () => {
    await openQuestion();
    listTakes(12_000);
    await press("dup-confirm");
    await wait(12_000);
    expect(sent).toEqual([["a_old", "b_old"]]);
    await wait(10_000);
    expect(toasts).toEqual([{ kind: "success", title: "Moved to trash", description: "2 files moved to trash." }]);
  });

  const leave = () => { act(() => root!.unmount()); root = null; };

  it("says that nothing was moved when the page was left meanwhile and there is another question to ask", async () => {
    live = { a_new: "A", a_mid: "A", a_old: "A" };
    await openQuestion();
    delete live.a_new;
    listTakes(100);
    await press("dup-confirm");
    leave();
    await wait(1000);
    expect(sent).toEqual([]);
    expect(toasts).toEqual([{ kind: "error", title: "Delete failed", description: "The selected files could not be moved to trash." }]);
  });

  it("moves what was confirmed when the page was left meanwhile, and says so", async () => {
    await openQuestion();
    listTakes(100);
    await press("dup-confirm");
    leave();
    await wait(1000);
    expect(sent).toEqual([["a_old", "b_old"]]);
    expect(toasts).toEqual([{ kind: "success", title: "Moved to trash", description: "2 files moved to trash." }]);
  });

  it("says that the server cannot be reached when the page was left and no list comes", async () => {
    await openQuestion();
    listTakes(60_000);
    await press("dup-confirm");
    leave();
    await wait(16_000);
    expect(toasts).toEqual([unreachable]);
    expect(sent).toEqual([]);
  });
});
