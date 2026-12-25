import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const { toast, host, join } = vi.hoisted(() => ({
  toast: { success: vi.fn(), error: vi.fn() },
  host: vi.fn(),
  join: vi.fn(),
}));
vi.mock("sonner", () => ({ toast }));
vi.mock("@/lib/lan-transport", () => ({ ipcSink: {}, signalTransport: {} }));
vi.mock("@/lib/lan-peer", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/lan-peer")>()),
  LanSession: { host, join },
}));

import { LanSendError, type LanState, type SendOutcome } from "@/lib/lan-peer";
import { LanTransferPage } from "./LanTransferPage";

type Progress = (sent: number, total: number) => void;

/** A session whose other side answers when the test says so. */
function fakeSession() {
  const sends: { file: File; progress: Progress; done: (o: SendOutcome) => void; fail: (e: Error) => void }[] = [];
  return {
    roomCode: "K7MPX4QR2B",
    ended: false,
    onState: undefined as ((s: LanState) => void) | undefined,
    onFileReceived: undefined as ((f: { name: string; path: string }) => void) | undefined,
    onReceiveProgress: undefined as ((name: string, received: number, size: number) => void) | undefined,
    onError: undefined as ((m: string, raw: boolean) => void) | undefined,
    close: vi.fn(async () => {}),
    sendFile: vi.fn((file: File, progress: Progress) => new Promise<SendOutcome>((done, fail) => { sends.push({ file, progress, done, fail }); })),
    sends,
  };
}

let root: Root | null = null;
let container: HTMLDivElement;
beforeAll(() => { (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true; });
beforeEach(() => { vi.clearAllMocks(); });
afterEach(() => { act(() => root?.unmount()); root = null; container.remove(); });

const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 5)); });

async function page() {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root!.render(<QueryClientProvider client={new QueryClient()}><LanTransferPage /></QueryClientProvider>));
}

const openComputers = () => click(container.querySelector<HTMLElement>('[data-testid="share-with-computer"]')!);

/** The innermost elements whose whole text is this. */
const all = (text: string) => [...container.querySelectorAll<HTMLElement>("*")].filter((el) =>
  el.textContent === text && ![...el.children].some((c) => c.textContent === text));
const shows = (text: string) => all(text).length > 0;
const click = async (el: HTMLElement) => { await act(async () => el.click()); await settle(); };

const codeField = () => container.querySelector<HTMLInputElement>('input:not([type="file"])')!;
const joinButton = () => [...container.querySelectorAll("button")].find((b) => b.textContent === "Connect")!;
const type = (value: string) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(codeField(), value);
  codeField().dispatchEvent(new InputEvent("input", { bubbles: true }));
});
const enter = async () => {
  await act(async () => { codeField().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
  await settle();
};
const file = (name: string, size = 10) => new File([new Uint8Array(size)], name);

async function connected(session = fakeSession()) {
  host.mockResolvedValue(session);
  await page();
  await openComputers();
  expect(shows("K7MPX-4QR2B")).toBe(true);
  act(() => session.onState?.("connected"));
  const picker = container.querySelector<HTMLInputElement>('input[type="file"]')!;
  const pick = (...files: File[]) => act(async () => {
    Object.defineProperty(picker, "files", { value: files, configurable: true });
    picker.dispatchEvent(new Event("change", { bubbles: true }));
  });
  return { session, picker, pick };
}

describe("connecting two computers", () => {
  it("asks one question first, and shows a code as soon as the computer is chosen", async () => {
    host.mockResolvedValue(fakeSession());
    await page();
    expect(container.querySelectorAll("button")).toHaveLength(2);
    expect(host).not.toHaveBeenCalled();
    await openComputers();
    expect(shows("K7MPX-4QR2B")).toBe(true);
    expect(shows("Waiting for the other computer")).toBe(true);
  });

  it("takes the code the other computer shows, in any spelling, and gives up its own", async () => {
    const mine = fakeSession();
    host.mockResolvedValue(mine);
    join.mockResolvedValue(fakeSession());
    await page();
    await openComputers();
    await type("k7mpx");
    expect(codeField().value).toBe("K7MPX");
    expect(joinButton().disabled).toBe(true);

    await type(" k7mpx 4qr2b");
    expect(codeField().value).toBe("K7MPX-4QR2B");
    expect(joinButton().disabled).toBe(false);

    await click(joinButton());
    expect(join).toHaveBeenCalledTimes(1);
    expect(join.mock.calls[0][1]).toBe("K7MPX4QR2B");
    expect(mine.close).toHaveBeenCalled();
    expect(shows("Connecting")).toBe(true);
  });

  it("connects on Enter, and not with half a code", async () => {
    host.mockResolvedValue(fakeSession());
    join.mockResolvedValue(fakeSession());
    await page();
    await openComputers();
    await type("K7MP");
    await enter();
    expect(join).not.toHaveBeenCalled();
    await type("K7MPX-4QR2B");
    await enter();
    expect(join).toHaveBeenCalledTimes(1);
  });

  it("a wrong code leaves its own one standing", async () => {
    const mine = fakeSession();
    host.mockResolvedValue(mine);
    join.mockRejectedValue(new Error("no such room"));
    await page();
    await openComputers();
    await type("AAAAA-AAAAA");
    await click(joinButton());
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(shows("K7MPX-4QR2B")).toBe(true);
    expect(mine.close).not.toHaveBeenCalled();
  });

  it("offers a new code when the old one ran out, or none came", async () => {
    const old = fakeSession();
    host.mockResolvedValueOnce(old);
    await page();
    await openComputers();
    act(() => old.onState?.("failed"));
    expect(shows("This code no longer works.")).toBe(true);
    expect(shows("K7MPX-4QR2B")).toBe(false);

    host.mockRejectedValueOnce(new Error("offline"));
    await click(all("Get a new code")[0]);
    expect(shows("Could not get a code. Check your internet connection.")).toBe(true);

    host.mockResolvedValueOnce(fakeSession());
    await click(all("Get a new code")[0]);
    expect(shows("K7MPX-4QR2B")).toBe(true);
    expect(shows("Waiting for the other computer")).toBe(true);
  });

  it.each(["the page was left", "it was cancelled", "the other code was typed first"])("closes a room that is ready only after %s", async (why) => {
    let ready = (_: unknown) => {};
    host.mockReturnValue(new Promise((r) => { ready = r; }));
    const other = fakeSession();
    join.mockResolvedValue(other);
    await page();
    await openComputers();
    expect(host).toHaveBeenCalled();
    if (why === "the page was left") { act(() => root!.unmount()); root = null; }
    else if (why === "it was cancelled") await click(all("Cancel")[0]);
    else { await type("K7MPX-4QR2B"); await enter(); }
    const session = fakeSession();
    ready(session);
    await settle();
    expect(session.close).toHaveBeenCalled();
    expect(other.close).not.toHaveBeenCalled();
  });
});

describe("sending", () => {
  it("says Sent only once the other side has the file", async () => {
    const { session, pick } = await connected();
    await pick(file("a.bin", 2048));
    expect(shows("Waiting")).toBe(true);
    act(() => session.sends[0].progress(1024, 2048));
    expect(shows("1.0 KB of 2.0 KB")).toBe(true);
    expect(toast.success).not.toHaveBeenCalled();
    expect(shows("Sent")).toBe(false);

    await act(async () => session.sends[0].done("saved"));
    expect(shows("Sent")).toBe(true);
    expect(toast.success).toHaveBeenCalledWith('Sent "a.bin"');
  });

  it("does not say Sent about a file nobody confirmed", async () => {
    const { session, pick } = await connected();
    await pick(file("a.bin", 2048));
    await act(async () => session.sends[0].done("unconfirmed"));
    expect(shows("2.0 KB of 2.0 KB")).toBe(true);
    expect(shows("Sent")).toBe(false);
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("a no is shown as a no, and the other files go on", async () => {
    const { session, pick } = await connected();
    await pick(file("a.bin"), file("b.bin"));
    expect(session.sendFile).toHaveBeenCalledTimes(2);
    await act(async () => session.sends[0].fail(new LanSendError("declined", "x")));
    await act(async () => session.sends[1].done("saved"));
    expect(shows('The other device did not accept "a.bin"')).toBe(true);
    expect(all("Sent").length).toBe(1);
  });

  it("a broken connection is said once for all files, and the list stays", async () => {
    const { session, pick } = await connected();
    await pick(file("a.bin"), file("b.bin"));
    await act(async () => {
      session.onState?.("closed");
      for (const s of session.sends) s.fail(new LanSendError("closed", "The connection closed mid-transfer"));
    });
    const ids = toast.error.mock.calls.map((c) => (c[1] as { id?: string } | undefined)?.id);
    expect(ids).toEqual(["lan-transfer-closed", "lan-transfer-closed"]);
    expect(shows("a.bin")).toBe(true);
    expect(shows("The other device is not connected")).toBe(true);
    // The code of a finished room opens nothing any more.
    expect(shows("K7MPX-4QR2B")).toBe(false);
    expect(shows("Drop files to send")).toBe(false);
  });

  it("keeps the file picker while the page updates under it", async () => {
    const { session, picker } = await connected();
    act(() => session.onReceiveProgress?.("in.bin", 1, 100));
    expect(shows("in.bin")).toBe(true);
    expect(container.querySelector('input[type="file"]')).toBe(picker);
  });

  it("refuses a dropped folder by name and sends the files next to it", async () => {
    const { session } = await connected();
    const a = file("a.txt");
    const item = (dir: boolean, name: string) => ({ kind: "file", webkitGetAsEntry: () => ({ isDirectory: dir, name }), getAsFile: () => (dir ? file(name, 96) : a) });
    await act(async () => {
      const drop = new Event("drop", { bubbles: true, cancelable: true });
      Object.assign(drop, { dataTransfer: { items: [item(true, "Photos"), item(false, "a.txt")], files: [file("Photos"), a] } });
      all("Drop files to send")[0].dispatchEvent(drop);
    });
    expect(toast.error).toHaveBeenCalledWith('"Photos" is a folder. Zip it first, then send the zip file.');
    expect(session.sends.map((s) => s.file.name)).toEqual(["a.txt"]);
  });
});
