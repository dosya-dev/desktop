// The mini player window's page (#/mini): it shows the state main relays
// from the player in the main window, and sends commands back. Nothing plays
// here. The cover is the noraw thumbnail, never /raw.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

vi.mock("@/lib/api-client", async (orig) => ({ ...(await orig<typeof import("@/lib/api-client")>()), apiBase: () => "https://api.test" }));

const { MiniPlayer } = await import("./MiniPlayer");

beforeAll(() => { (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true; });

type State = { title: string; artist: string | null; coverFileId: string | null; playing: boolean; position: number; duration: number; favourite?: boolean };
const STATE: State = { title: "Neon Tunnels", artist: "Kaya Rivers", coverFileId: "f1", playing: true, position: 146, duration: 252 };

let listener: ((s: State) => void) | null = null;
const commands: unknown[] = [];
let showMain = 0;
let root: Root | null = null;
let container: HTMLDivElement | null = null;

beforeEach(() => {
  listener = null;
  commands.length = 0;
  showMain = 0;
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    onPlayerState: (cb: (s: State) => void) => { listener = cb; return () => { listener = null; }; },
    sendPlayerCommand: (c: unknown) => commands.push(c),
    showMainWindow: () => { showMain++; },
  };
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root!.render(<MiniPlayer />));
});
afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

const q = (id: string) => container!.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;
const relay = (s: State) => act(() => listener!(s));

describe("MiniPlayer", () => {
  it("mini renders relayed state", () => {
    relay(STATE);
    expect(q("mini-title")!.textContent).toBe("Neon Tunnels");
    expect(q("mini-artist")!.textContent).toBe("Kaya Rivers");
    expect(q("mini-position")!.textContent).toBe("2:26");
    expect(q("mini-duration")!.textContent).toBe("4:12");
    expect(q("mini-toggle")!.getAttribute("aria-label")).toBe("Pause");
    const cover = q("mini-cover") as HTMLImageElement;
    expect(cover.src).toContain("https://api.test/api/files/f1/thumb?");
    expect(cover.src).toContain("noraw=1");
    expect(cover.src).not.toContain("/raw");
    const seek = q("mini-seek") as HTMLInputElement;
    expect(seek.getAttribute("aria-label")).toBe("Seek");
    expect(seek.value).toBe("146");

    relay({ ...STATE, title: "Next One", playing: false, position: 3 });
    expect(q("mini-title")!.textContent).toBe("Next One");
    expect(q("mini-toggle")!.getAttribute("aria-label")).toBe("Play");
  });

  it("controls send commands to the player and the back button shows the full window", () => {
    relay(STATE);
    const buttons = [...container!.querySelectorAll("button")];
    const byLabel = (l: string) => buttons.find((b) => b.getAttribute("aria-label") === l)!;
    act(() => byLabel("Previous track").click());
    act(() => q("mini-toggle")!.click());
    act(() => byLabel("Next track").click());
    expect(commands).toEqual(["prev", "toggle", "next"]);
    act(() => q("mini-back-to-full")!.click());
    expect(showMain).toBe(1);
    expect(q("mini-back-to-full")!.getAttribute("aria-label")).toBe("Back to full window");
  });

  it("dragging the seek bar sends one seek when released", () => {
    relay(STATE);
    const seek = q("mini-seek") as HTMLInputElement;
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    act(() => {
      setValue.call(seek, "60");
      seek.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(seek.value).toBe("60");
    relay({ ...STATE, position: 147 });
    expect(seek.value).toBe("60"); // the finger wins while dragging
    act(() => { seek.dispatchEvent(new Event("pointerup", { bubbles: true })); });
    expect(commands).toEqual([{ seek: 60 }]);
  });

  it("the favourite heart shows once the state says whether the song is one, and toggles it", () => {
    relay(STATE);
    expect(q("mini-favourite")).toBeNull();
    relay({ ...STATE, favourite: false });
    expect(q("mini-favourite")!.getAttribute("aria-pressed")).toBe("false");
    expect(q("mini-favourite")!.getAttribute("aria-label")).toBe("Add to favourites");
    act(() => q("mini-favourite")!.click());
    expect(commands).toEqual(["favourite"]);
    relay({ ...STATE, favourite: true });
    expect(q("mini-favourite")!.getAttribute("aria-pressed")).toBe("true");
    expect(q("mini-favourite")!.getAttribute("aria-label")).toBe("Remove from favourites");
  });

  it("controls are disabled and it says Nothing playing until the first state arrives", () => {
    expect((q("mini-toggle") as HTMLButtonElement).disabled).toBe(true);
    expect((q("mini-seek") as HTMLInputElement).disabled).toBe(true);
    expect(q("mini-empty")!.textContent).toContain("Nothing playing");
    expect(q("mini-empty")!.querySelector("[data-empty-art]")!.getAttribute("aria-hidden")).toBe("true");
    relay(STATE);
    expect(q("mini-empty")).toBeNull();
  });
});
