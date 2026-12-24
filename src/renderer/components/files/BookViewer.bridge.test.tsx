// apps/desktop/src/renderer/components/files/BookViewer.bridge.test.tsx
//
// The reader frame talks to the viewer over postMessage, and the book inside
// it is someone else's file. Strix found on web (and the same code is here):
// an externalLink message could make the viewer open any URL, the bridge did
// not check the sender's origin, and the reader page posted to "*". These pin
// who may talk to the viewer and what it will open. Ported from apps/web's
// book-viewer.test.tsx.
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

vi.mock("@/lib/api-client", () => ({
  apiBase: () => "https://api.test",
  api: { get: vi.fn(), post: vi.fn() },
  ApiError: class ApiError extends Error {},
}));

const { BookViewer } = await import("./BookViewer");

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

let root: Root | null = null;
let host: HTMLDivElement | null = null;
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  vi.restoreAllMocks();
});

function mount(): Window {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(createElement(BookViewer, { file: { id: "b1", name: "Book.epub" }, rawUrl: "https://api.test/api/files/b1/raw?_t=2" })));
  const frame = host.querySelector('[data-testid="book-frame"]') as HTMLIFrameElement;
  return frame.contentWindow!;
}

function send(data: unknown, source: Window | null, origin = window.location.origin) {
  act(() => {
    window.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(data), source, origin }));
  });
}

describe("BookViewer message bridge", () => {
  it("reads the version it is told to", () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("book"));
    const frame = mount();
    Object.assign(frame, { __dosyaInit: () => {}, __dosyaChunk: () => {}, __dosyaOpen: async () => {} });
    send({ type: "loaded" }, frame);
    expect(fetchMock).toHaveBeenCalledWith("https://api.test/api/files/b1/raw?_t=2", { credentials: "include" });
  });

  it("opens an http(s) link the reader frame hands over", () => {
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
    const frame = mount();
    send({ type: "externalLink", href: "https://example.test/page" }, frame);
    expect(open).toHaveBeenCalledWith("https://example.test/page", "_blank", "noopener,noreferrer");
  });

  it.each([
    "javascript:alert(document.domain)",
    "JaVaScRiPt:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    "vbscript:msgbox(1)",
    "file:///etc/passwd",
    "blob:app://bundle/x",
    "/settings",
  ])("never opens %s from an externalLink message", (href) => {
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
    const frame = mount();
    send({ type: "externalLink", href }, frame);
    expect(open).not.toHaveBeenCalled();
  });

  it("ignores a message from the frame window when its origin is not ours", () => {
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
    const frame = mount();
    send({ type: "externalLink", href: "https://example.test/" }, frame, "https://evil.example");
    expect(open).not.toHaveBeenCalled();
  });

  it("ignores a message from any window other than the reader frame", () => {
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
    mount();
    send({ type: "externalLink", href: "https://example.test/" }, window);
    expect(open).not.toHaveBeenCalled();
  });

  it.each([
    "src/renderer/public/reader/reader.js",
    "scripts/build-reader.mjs",
  ])("%s never posts to a wildcard origin", (rel) => {
    const src = readFileSync(resolve(__dirname, "../../../../", rel), "utf8");
    expect(src).not.toMatch(/postMessage\([^)]*,\s*["']\*["']\s*\)/);
    expect(src).toContain("parent.postMessage(m, location.origin)");
  });
});
