import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";

vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

import { MemoryRouter, useLocation } from "react-router-dom";
import type { PhoneReceiveState, WallTile } from "../../../main/phone-receive/types";
import { PhoneReceive } from "./PhoneReceive";

const waiting: PhoneReceiveState = {
  phase: "waiting", qr: "data:image/png;base64,AAAA", folder: "/Users/k/Pictures", device: null,
  planning: false, files: 0, bytes: 0, filesDone: 0, bytesDone: 0, failed: 0,
  bytesPerSecond: 0, seconds: 0, takenAt: null, slow: null,
};
let tile: (t: WallTile) => void = () => {};
let push: (s: PhoneReceiveState) => void = () => {};
const api = {
  onPhoneReceiveTile: vi.fn((cb: typeof tile) => { tile = cb; return () => { tile = () => {}; }; }),
  onPhoneReceiveState: vi.fn((cb: typeof push) => { push = cb; return () => { push = () => {}; }; }),
  phoneReceiveStart: vi.fn(async () => waiting),
  phoneReceiveStop: vi.fn(async () => {}),
  phoneReceiveChooseFolder: vi.fn(async () => ({ ...waiting, folder: "/Volumes/Photos" })),
  phoneReceiveOpenFolder: vi.fn(async () => {}),
};
let root: Root | null = null;
let container: HTMLDivElement;

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  (window as unknown as { electronAPI: unknown }).electronAPI = api;
});
beforeEach(() => { vi.clearAllMocks(); });
afterEach(() => { act(() => root?.unmount()); root = null; container?.remove(); });

let at = "";
function Where() { const l = useLocation(); at = l.pathname + l.search; return null; }

async function open(onClose = () => {}) {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root!.render(<MemoryRouter><PhoneReceive onClose={onClose} /><Where /></MemoryRouter>));
}
const button = (text: string) => [...container.querySelectorAll("button")].find((b) => b.textContent === text)!;
const tell = (s: Partial<PhoneReceiveState>) => act(async () => push({ ...waiting, ...s }));

it("shows the code, and stops listening when it is left", async () => {
  await open();
  expect(container.querySelector("img")!.getAttribute("src")).toBe(waiting.qr);
  expect(container.textContent).toContain("/Users/k/Pictures");
  expect(api.phoneReceiveStop).not.toHaveBeenCalled();
  act(() => root!.unmount());
  root = null;
  expect(api.phoneReceiveStop).toHaveBeenCalledTimes(1);
});

const wall = () => container.querySelectorAll('[data-testid="photo-wall"] > div');
const running = { phase: "receiving" as const, qr: null, device: "iPhone", files: 2655, bytes: 10_000_000_000 };

it("follows a transfer from the phone's arrival to the end", async () => {
  await open();
  await tell({ phase: "connected", qr: null, device: "iPhone" });
  expect(container.textContent).toContain("iPhone is connected");
  expect(container.querySelector("img")).toBeNull();

  await tell({ ...running, planning: true, files: 200, bytes: 1000, bytesDone: 900, bytesPerSecond: 100 });
  expect(container.textContent).toContain("Counting your photos");
  expect(container.querySelector('[role="progressbar"]')!.getAttribute("aria-valuenow")).toBeNull();

  await tell({ ...running, filesDone: 1284, bytesDone: 5_000_000_000, bytesPerSecond: 18_000_000, takenAt: Date.UTC(2026, 7, 15) });
  expect(container.querySelector('[data-testid="time-left"]')!.textContent).toBe("5 min left");
  expect(container.querySelector('[role="progressbar"]')!.getAttribute("aria-valuenow")).toBe("50");
  expect(container.textContent).toContain("1,284 of 2,655");
  expect(container.textContent).toContain("August 2026");
  expect(container.querySelector('[data-testid="slow-wifi"]')).toBeNull();

  await tell({ phase: "done", qr: null, device: "iPhone", folder: "/Users/k/Pictures/iPhone", files: 2655, bytes: 10, filesDone: 2655, bytesDone: 10, seconds: 571 });
  expect(container.textContent).toContain("All 2,655 files are here");
  expect(container.textContent).toContain("9 min 31 sec");
  await act(async () => button("Open folder").click());
  expect(api.phoneReceiveOpenFolder).toHaveBeenCalled();
  await act(async () => button("Back up this folder").click());
  expect(at).toBe("/sync?add=1&localPath=%2FUsers%2Fk%2FPictures%2FiPhone");
});

const photos = () => [...container.querySelectorAll('[data-testid="photo-wall"] img')].map((i) => i.getAttribute("src"));
const next = () => [...wall()].findIndex((c) => c.querySelector('[data-testid="next-photo"]'));

it("puts each photo on its square as it comes, and empties the wall when the phone starts over", async () => {
  await open();
  await tell({ ...running, planning: true });
  expect(wall()).toHaveLength(144);
  expect(next()).toBe(0);
  await act(async () => { tile({ cell: 0, src: "data:a" }); tile({ cell: 1, src: "data:b" }); });
  expect(photos()).toEqual(["data:a", "data:b"]);
  expect(next()).toBe(2);
  await tell({ phase: "connected", qr: null, device: "iPhone" });
  expect(photos()).toEqual([]);
  expect(next()).toBe(-1);
});

it("lands a new photo on top of the old one, and keeps no more than those two", async () => {
  await open();
  await tell(running);
  await act(async () => { for (const src of ["data:a", "data:b", "data:c"]) tile({ cell: 5, src }); });
  expect(photos()).toEqual(["data:b", "data:c"]);
});

it("runs the wave only when everything is here", async () => {
  await open();
  const waves = () => container.querySelectorAll(".photo-wall-complete").length;
  await tell({ ...running, phase: "done", failed: 1 });
  expect(waves()).toBe(0);
  await tell({ ...running, phase: "done" });
  expect(waves()).toBe(1);
});

it("does not call it complete when files are missing, or when there was nothing new", async () => {
  await open();
  await tell({ phase: "done", qr: null, device: "iPhone", files: 4, bytes: 200, filesDone: 3, bytesDone: 200, failed: 1, seconds: 5 });
  expect(container.textContent).toContain("3 of 4 files are here");
  expect(container.textContent).toContain("could not send 1 file");
  await tell({ phase: "done", qr: null, device: "iPhone" });
  expect(container.textContent).toContain("Everything was already here");
  expect(button("Back up this folder")).toBeUndefined();
});

it.each([["this-computer", "2.4 GHz"], ["unknown", "close to your router"]] as const)("explains a slow transfer: %s", async (slow, words) => {
  await open();
  await tell({ ...running, slow });
  expect(container.querySelector('[data-testid="slow-wifi"]')!.textContent).toContain(words);
});

it("asks for a folder when the store build has none", async () => {
  api.phoneReceiveStart.mockResolvedValueOnce({ ...waiting, phase: "needs-folder", qr: null, folder: null });
  await open();
  await act(async () => button("Choose folder").click());
  expect(container.textContent).toContain("/Volumes/Photos");
});

it("says so when there is no network, and when it cannot start", async () => {
  api.phoneReceiveStart.mockResolvedValueOnce({ ...waiting, phase: "no-network", qr: null });
  await open();
  expect(container.textContent).toContain("not on a network");
  act(() => root!.unmount());
  container.remove();
  api.phoneReceiveStart.mockRejectedValueOnce(new Error(""));
  await open();
  expect(container.querySelector('[role="alert"]')!.textContent).toBe("Could not get ready to receive. Try again.");
});
