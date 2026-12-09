// The viewer's optional `overlay`: a layer drawn above the media (the Album
// memory story puts its progress bars and menu there). Without the prop the
// viewer renders exactly as before.
import { describe, it, expect, afterEach, beforeAll, vi } from "vitest";
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nProvider } from "@/lib/i18n";
import en from "../../../i18n/messages/en.json";

vi.mock("@/lib/api-client", async (orig) => ({
  ...(await orig<typeof import("@/lib/api-client")>()),
  apiBase: () => "https://api.test",
  api: { get: vi.fn(async () => ({ ok: true, current_version: 1, versions: [] })) },
}));
vi.mock("@/components/files/FilePreviewImage", () => ({ FilePreviewImage: (p: { fileId: string }) => <img data-preview={p.fileId} alt="" /> }));

const { FileViewer } = await import("./FileViewer");
type ViewerFile = import("./FileViewer").ViewerFile;

beforeAll(() => { (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true; });

let root: Root | null = null;
let container: HTMLDivElement | null = null;
afterEach(() => {
  if (root) act(() => root!.unmount());
  container?.remove();
  root = null; container = null;
});

const photo: ViewerFile = {
  id: "f1", name: "a.jpg", size_bytes: 1, mime_type: "image/jpeg", extension: "jpg", region: "eu", created_at: 1, updated_at: 1,
  current_version: 1, lock_mode: "none", is_hidden: 0, uploader_name: null, share_count: 0, comment_count: 0,
};

async function mount(overlay?: ReactNode) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  const props = { file: photo, files: [photo], onClose: () => {}, onNavigate: () => {}, ...(overlay !== undefined ? { overlay } : {}) };
  await act(async () => { root!.render(createElement(I18nProvider, { initial: "en", initialMessages: en, children: createElement(FileViewer, props) })); });
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  return container;
}

const stage = (c: HTMLElement) => c.querySelector("[data-preview]")!.parentElement!;

describe("FileViewer overlay", () => {
  it("without overlay renders as before: no overlay layer, the media area keeps its classes", async () => {
    const c = await mount();
    expect(c.querySelector('[data-testid="viewer-overlay"]')).toBeNull();
    expect(stage(c).className).toBe("flex min-h-0 min-w-0 flex-1 bg-[var(--color-bg-secondary)] items-center justify-center overflow-auto p-6");
    expect(stage(c).children).toHaveLength(1);
  });

  it("draws the overlay above the media, inside the media area", async () => {
    const c = await mount(<span data-testid="mine">hi</span>);
    const layer = c.querySelector<HTMLElement>('[data-testid="viewer-overlay"]')!;
    expect(layer).not.toBeNull();
    expect(layer.querySelector('[data-testid="mine"]')).not.toBeNull();
    expect(layer.parentElement).toBe(stage(c));
    expect(stage(c).className).toContain("relative");
    expect(layer.className).toContain("absolute");
    expect(layer.className).toContain("inset-0");
    // After the media in the tree, so it paints above it.
    expect(layer.previousElementSibling?.matches("[data-preview]")).toBe(true);
  });
});
