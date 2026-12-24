// @vitest-environment node
//
// The Add-folder window hands a new pair to the real sync:add-pair handler. An
// exclude it cannot keep is said, never left out quietly: what the user wanted
// to keep on this computer would be uploaded.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const electron = vi.hoisted(() => {
  const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
  return {
    handlers,
    app: { isPackaged: true, getPath: () => "", getLocale: () => "en" },
    ipcMain: { handle: (channel: string, fn: (event: unknown, ...args: unknown[]) => unknown) => { handlers.set(channel, fn); }, on: () => {} },
    dialog: {},
    shell: {},
    BrowserWindow: { getAllWindows: () => [], getFocusedWindow: () => null },
  };
});
vi.mock("electron", () => electron);

const { registerSyncIpcHandlers } = await import("./ipc-handlers");

let folder: string;
let added: { excludedPatterns: string[] }[];
let saved: unknown[];
beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), "dosya-add-pair-"));
  added = [];
  saved = [];
  registerSyncIpcHandlers({
    on: () => {},
    addPair: async (pair: { excludedPatterns: string[] }) => { added.push(pair); },
    saveGlobalConfig: async (updates: object) => { await Promise.resolve(); saved.push(updates); },
  } as any, () => { saved.push("applied"); });
  (globalThis as any).__dosyaTestRememberPickedFolder(folder);
});
afterEach(async () => { await rm(folder, { recursive: true, force: true }); });

const add = async (excludedPatterns: unknown): Promise<unknown> =>
  electron.handlers.get("sync:add-pair")!({ senderFrame: { url: "app://bundle/index.html", parent: null } }, {
    workspaceId: "ws", workspaceName: "Workspace", remoteFolderId: null, remoteFolderName: "Root", localPath: folder,
    region: "auto", selectiveFolders: [], syncMode: "push-safe", conflictStrategy: "keep-both", enabled: true, pollIntervalMs: 30_000,
    excludedPatterns,
  });

describe("the excludes of a new pair", () => {
  it("are kept as they were written", async () => {
    const list = ["node_modules", "*.log", "/bin", "private/cache/", "  spaced  "];
    await add(list);
    expect(added).toMatchObject([{ excludedPatterns: list }]);
  });

  it.each([200, 201, 1_000, 4_096])("are kept with a pattern of %i characters", async (length) => {
    const long = `${folder}/${"private/".repeat(600)}`.slice(0, length);
    await add(["*.log", long]);
    expect(added).toMatchObject([{ excludedPatterns: ["*.log", long] }]);
  });

  it("are refused with the reason when one is longer than any path, and no pair is made", async () => {
    await expect(add(["*.log", "secret".repeat(1_000)])).rejects.toThrow(/exclude pattern "secret.*" is too long \(max 4,096 characters\)/);
    expect(added).toEqual([]);
  });

  it.each([["a text", "node_modules"], ["a number in the list", ["*.log", 7]], ["a list in the list", [["private"]]]])(
    "are refused when they are not a list of texts: %s", async (_what, value) => {
      await expect(add(value)).rejects.toThrow("excludedPatterns must be an array of strings");
      expect(added).toEqual([]);
    });

  it.each([["none", undefined], ["null", null], ["an empty list", []], ["empty texts", ["", ""]]])("may be missing: %s", async (_what, value) => {
    await add(value);
    expect(added).toMatchObject([{ excludedPatterns: [] }]);
  });
});

it("a saved setting is applied right after it is stored", async () => {
  await electron.handlers.get("sync:save-config")!({ senderFrame: { url: "app://bundle/index.html", parent: null } }, { pauseOnBattery: true });
  expect(saved).toEqual([{ pauseOnBattery: true }, "applied"]);
});
