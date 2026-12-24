import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const put = vi.fn();
vi.mock("@/lib/api-client", async (orig) => ({
  ...(await orig<typeof import("@/lib/api-client")>()),
  api: { put: (p: string, b?: unknown) => put(p, b) },
}));
const ws = vi.hoisted(() => ({ id: "ws_1" }));
vi.mock("@/lib/workspace-context", () => ({ useWorkspace: () => ({ active: { id: ws.id } }) }));

const { useReorderMusicItems } = await import("./use-music");

beforeAll(() => { (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true; });

let root: Root;
let qc: QueryClient;
let page: ReturnType<typeof useReorderMusicItems>;
function Page() { page = useReorderMusicItems(); return null; }
const show = (open: boolean) => act(async () => { root.render(<QueryClientProvider client={qc}>{open && <Page />}</QueryClientProvider>); });
const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });

describe("moving songs in a list", () => {
  const FIRST = { id: "l1", fileIds: ["b", "a", "c"] };
  const SECOND = { id: "l1", fileIds: ["b", "c", "a"] };
  /** What each request asked for, in the order the requests arrived. */
  let puts: Array<{ workspace_id: string; file_ids: string[] }>;
  /** Answers one open request each. The server stores an order at the moment it answers. */
  let open: Array<(error?: Error) => void>;
  let stored: string[];

  beforeEach(async () => {
    puts = []; open = []; stored = ["a", "b", "c"];
    put.mockImplementation((_path: string, body: (typeof puts)[number]) => new Promise((resolve, reject) => {
      puts.push(body);
      open.push((error) => { if (error) reject(error); else { stored = body.file_ids; resolve({ ok: true }); } });
    }));
    ws.id = "ws_1";
    qc = new QueryClient();
    root = createRoot(document.createElement("div"));
    await show(true);
  });
  afterEach(() => { act(() => root.unmount()); });

  const moveTwice = () => act(async () => { page.mutate(FIRST); page.mutate(SECOND); });
  /** Answers what is open, the newest request first, until nothing is. */
  const answerAll = async () => { while (open.length > 0) { open.pop()!(); await flush(); } };

  it("keeps the last of two quick moves, also when the first request is the slower one", async () => {
    await moveTwice();
    await answerAll();
    expect(puts.map((p) => p.file_ids)).toEqual([FIRST.fileIds, SECOND.fileIds]);
    expect(stored).toEqual(SECOND.fileIds);
  });

  it("keeps the last move when the page was left and opened again in between", async () => {
    await act(async () => { page.mutate(FIRST); });
    await show(false);
    await show(true);
    await act(async () => { page.mutate(SECOND); });
    await answerAll();
    expect(stored).toEqual(SECOND.fileIds);
  });

  it("stores a move that had to wait in the workspace it was made in", async () => {
    await moveTwice();
    ws.id = "ws_2";
    await show(true);
    await answerAll();
    expect(puts.map((p) => p.workspace_id)).toEqual(["ws_1", "ws_1"]);
    expect(stored).toEqual(SECOND.fileIds);
  });

  it("stores a move that had to wait when the one before it failed", async () => {
    await moveTwice();
    open.shift()!(new Error("offline"));
    await flush();
    await answerAll();
    expect(stored).toEqual(SECOND.fileIds);
  });

  it("stores a move that had to wait although the window is hidden by then", async () => {
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    try {
      await moveTwice();
      await answerAll();
      expect(stored).toEqual(SECOND.fileIds);
    } finally { visibility.mockRestore(); }
  });
});
