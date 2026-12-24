import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";

vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

import type { PhoneReceiveState } from "../../../main/phone-receive/types";
import { PhoneReceive } from "./PhoneReceive";

const waiting: PhoneReceiveState = {
  phase: "waiting", qr: "data:image/png;base64,AAAA", folder: "/Users/k/Pictures", device: null,
  files: 0, bytes: 0, filesDone: 0, bytesDone: 0, failed: 0, lastName: null,
};
let push: (s: PhoneReceiveState) => void = () => {};
const api = {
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

async function open(onClose = () => {}) {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root!.render(<PhoneReceive onClose={onClose} />));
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

it("follows a transfer from the phone's arrival to the end", async () => {
  await open();
  await tell({ phase: "connected", qr: null, device: "iPhone" });
  expect(container.textContent).toContain("iPhone is connected");
  expect(container.querySelector("img")).toBeNull();
  await tell({ phase: "receiving", qr: null, device: "iPhone", files: 4, bytes: 200, filesDone: 1, bytesDone: 50, lastName: "IMG_1.HEIC" });
  expect(container.querySelector('[role="progressbar"]')!.getAttribute("aria-valuenow")).toBe("25");
  expect(container.textContent).toContain("1 file received");
  await tell({ phase: "done", qr: null, device: "iPhone", files: 4, bytes: 200, filesDone: 3, bytesDone: 200, failed: 1 });
  expect(container.textContent).toContain("All photos received");
  expect(container.textContent).toContain("The phone could not send 1 file.");
  await act(async () => button("Open folder").click());
  expect(api.phoneReceiveOpenFolder).toHaveBeenCalled();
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
