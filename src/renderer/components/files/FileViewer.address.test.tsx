// The answer for a file's contents is kept for an hour and a made picture for
// good, so the viewer's addresses have to change when the file does.
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nProvider } from "@/lib/i18n";
import en from "../../../i18n/messages/en.json";

const { FileViewer } = await import("./FileViewer");
const { primeApiBase } = await import("@/lib/api-client");

vi.setConfig({ testTimeout: 30_000 });

beforeAll(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  (window as { electronAPI?: unknown }).electronAPI = { getApiBase: async () => "https://api.test" };
  await primeApiBase();
});

let root: Root | null = null;
let container: HTMLDivElement | null = null;
afterEach(() => {
  if (root) act(() => root!.unmount());
  container?.remove();
  root = container = null;
  vi.unstubAllGlobals();
});

async function open(name: string, listed: number) {
  if (root) act(() => root!.unmount());
  container?.remove();
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    if (!String(url).includes("/versions")) return new Response("{}", { status: 404 });
    return new Response(JSON.stringify({
      ok: true, current_version: listed,
      versions: [listed, listed - 1].map((n) => ({ version_number: n, size_bytes: 10, created_at: n, uploader_name: null })),
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  }));
  const file = {
    id: "f1", name, size_bytes: 10, mime_type: "x/y", extension: name.split(".")[1], region: "weur", created_at: 1, updated_at: 1,
    current_version: 2, lock_mode: "none", is_hidden: 0, uploader_name: "User", share_count: 0, comment_count: 0,
  };
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  await act(async () => {
    root!.render(createElement(I18nProvider, {
      initial: "en", initialMessages: en,
      children: createElement(FileViewer, { file, files: [file], onClose: () => {}, onNavigate: () => {} } as never),
    } as never));
  });
  for (let i = 0; i < 5; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}

describe("the address names the version on show", () => {
  it("of a picture, also in the strip below", async () => {
    await open("Photo.png", 3);
    const srcs = [...container!.querySelectorAll("img")].map((i) => i.src).filter((s) => s.includes("/thumb"));
    expect(srcs.length).toBeGreaterThan(0);
    expect(srcs.map((s) => new URL(s).searchParams.get("version"))).toEqual(srcs.map(() => "3"));
  });

  it("of a document, and stays the same while the version does", async () => {
    const src = () => container!.querySelector("iframe")!.src;
    await open("Plan.pdf", 2);
    const second = src();
    await open("Plan.pdf", 2);
    expect(src()).toBe(second);
    await open("Plan.pdf", 3);
    expect(src()).not.toBe(second);
  });
});
