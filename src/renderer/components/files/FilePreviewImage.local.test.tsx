// A tile whose /thumb answers 415 is made on this device (worker decode of
// /raw), then uploaded for other devices when the caller allows it.
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

vi.mock("@/lib/api-client", async (orig) => ({
  ...(await orig<typeof import("@/lib/api-client")>()),
  apiBase: () => "https://api.test",
}));

// Fake decode worker: answers every decode with a small WebP.
const posted: Array<{ type: string; url?: string; size?: number }> = [];
let holdReplies = false;
class FakeWorker {
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onerror: ((e: unknown) => void) | null = null;
  onmessageerror: ((e: unknown) => void) | null = null;
  postMessage(msg: { type: string; id: number; url?: string; size?: number }) {
    posted.push(msg);
    // A raw URL with "small" in it stands for a source smaller than the tile.
    const small = !!msg.url?.includes("small");
    if (msg.type === "decode" && !holdReplies) queueMicrotask(() => this.onmessage?.({ data: { id: msg.id, blob: new Blob(["webp"], { type: "image/webp" }), small } }));
  }
  terminate() {}
}
class FakeObserver {
  constructor(private cb: (e: Array<{ isIntersecting: boolean }>) => void) {}
  observe() { this.cb([{ isIntersecting: true }]); }
  disconnect() {}
}

const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
  if (init?.method === "PUT") return new Response(null, { status: 201 });
  if (String(url).includes("/thumb")) return new Response(JSON.stringify({ ok: false, reason: "too-large" }), { status: 415 });
  return new Response(null, { status: 500 });
});

vi.stubGlobal("Worker", FakeWorker);
vi.stubGlobal("IntersectionObserver", FakeObserver);
vi.stubGlobal("fetch", fetchMock);
let blobN = 0;
URL.createObjectURL = () => `blob:local-${++blobN}`;
URL.revokeObjectURL = () => {};

const { FilePreviewImage } = await import("./FilePreviewImage");

let root: Root | null = null;
let container: HTMLDivElement;
beforeAll(() => { (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true; });
beforeEach(() => { holdReplies = false; posted.length = 0; fetchMock.mockClear(); container = document.createElement("div"); document.body.appendChild(container); });
afterEach(() => { if (root) act(() => root!.unmount()); root = null; container.remove(); });

const settle = async () => { for (let i = 0; i < 6; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };
const img = () => container.querySelector("img");
const puts = () => fetchMock.mock.calls.filter(([, init]) => init?.method === "PUT");

async function mount(props: { fileId: string; fileName: string; version?: number; uploadThumb?: boolean; fileSize?: number; query?: string }) {
  await act(async () => {
    root = createRoot(container);
    root.render(<FilePreviewImage size={256} fallback={<i data-testid="fallback" />} {...props} />);
  });
}
async function failThumb() { await act(async () => { img()!.dispatchEvent(new Event("error")); }); await settle(); }

describe("FilePreviewImage local thumbnail on 415", () => {
  it("probes the thumb, decodes /raw in the worker at tile size, shows it and uploads it", async () => {
    await mount({ fileId: "p1", fileName: "IMG_0001.JPG", version: 3, uploadThumb: true });
    await failThumb();
    expect(fetchMock.mock.calls[0][0]).toContain("/api/files/p1/thumb?");
    expect(posted[0]).toMatchObject({ type: "decode", url: "https://api.test/api/files/p1/raw?version=3", size: 256 });
    expect(img()!.src).toMatch(/^blob:local-/);
    expect(puts()).toHaveLength(1);
    const [url, init] = puts()[0];
    expect(url).toBe("https://api.test/api/files/p1/thumb?w=256&v=3");
    expect(init).toMatchObject({ credentials: "include", headers: { "Content-Type": "image/webp" } });
  });

  it("decodes but never uploads without permission, for a locked file, or for a GIF", async () => {
    await mount({ fileId: "p2", fileName: "a.png", version: 1 });
    await failThumb();
    expect(img()!.src).toMatch(/^blob:local-/);
    act(() => root!.unmount()); root = null;

    await mount({ fileId: "p3", fileName: "a.png", version: 1, uploadThumb: true, query: "ut=tok" });
    await failThumb();
    expect(posted.at(-1)?.url).toContain("ut=tok");
    act(() => root!.unmount()); root = null;

    await mount({ fileId: "p4", fileName: "anim.gif", version: 1, uploadThumb: true });
    await failThumb();
    expect(img()!.src).toMatch(/^blob:local-/);
    expect(puts()).toHaveLength(0);
  });

  it("keeps the fallback for SVG and for originals over 200 MB, with no probe and no decode", async () => {
    await mount({ fileId: "s1", fileName: "logo.svg", version: 1, uploadThumb: true });
    await act(async () => { img()!.dispatchEvent(new Event("error")); });
    await settle();
    act(() => root!.unmount()); root = null;

    await mount({ fileId: "s2", fileName: "huge.jpg", version: 1, uploadThumb: true, fileSize: 201 * 1024 * 1024 });
    await act(async () => { img()!.dispatchEvent(new Event("error")); });
    await settle();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(posted).toHaveLength(0);
  });

  it("a remounted tile already known to answer 415 makes no request before the local copy", async () => {
    await mount({ fileId: "r1", fileName: "IMG_0002.JPG", version: 2 });
    await failThumb();
    expect(img()!.src).toMatch(/^blob:local-/);
    act(() => root!.unmount()); root = null;
    fetchMock.mockClear();
    posted.length = 0;

    await mount({ fileId: "r1", fileName: "IMG_0002.JPG", version: 2 });
    await settle();
    expect(img()!.src).toMatch(/^blob:local-/);
    expect(fetchMock.mock.calls.filter(([u]) => String(u).includes("/thumb"))).toHaveLength(0);
  });

  it("never uploads a thumbnail whose source was smaller than the tile", async () => {
    await mount({ fileId: "small1", fileName: "icon.webp", version: 1, uploadThumb: true });
    await failThumb();
    expect(img()!.src).toMatch(/^blob:local-/);
    expect(puts()).toHaveLength(0);
  });

  it("an unmounted tile cancels its running decode's fetch", async () => {
    holdReplies = true;
    await mount({ fileId: "c1", fileName: "a.webp", version: 1 });
    await failThumb();
    expect(posted.map((m) => m.type)).toEqual(["decode"]);
    act(() => root!.unmount()); root = null;
    await settle();
    expect(posted.map((m) => m.type)).toEqual(["decode", "cancel"]);
  });
});
