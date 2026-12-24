// @vitest-environment node
//
// A snapshot whose paging stopped early (no usable cursor, page cap) is a
// partial list. Treating it as complete makes every file that did not arrive
// look deleted on the server, and the engine moves the local copies to the
// trash. The client must flag it, and the poller must refuse to hand a
// truncated FULL snapshot to the reconciler.
import { describe, expect, it } from "vitest";
import { RemoteClient } from "./remote-client";
import { RemotePoller } from "./remote-poller";
import { NULL_ENV } from "./env-provider";
import type { SyncPair } from "./types";

const page = (files: unknown[], hasMore: boolean, nextCursor: string | null) => ({
  status: 200, headers: {},
  json: async () => ({ ok: true, files, folders: [], hasMore, nextCursor, deleted: { files: [], folders: [] } }),
  buffer: async () => Buffer.alloc(0),
});

describe("truncated snapshots", () => {
  it("the client reports truncated when the server claims more pages but gives no cursor", async () => {
    const client = new RemoteClient("https://api.dosya.dev", NULL_ENV);
    (client as any).fetchOnce = async () => page([{ id: "f1", name: "a.txt", size_bytes: 1, mime_type: "text/plain", extension: "txt", region: "auto", folder_id: null, updated_at: 1, current_version: 1 }], true, null);
    (client as any).getSessionCookie = async () => "s=1";
    const snap = await client.fetchSnapshotFast("ws", null);
    expect(snap?.truncated).toBe(true);
    expect(snap?.files).toHaveLength(1);
  });

  it("the poller refuses a truncated full snapshot instead of returning a partial tree", async () => {
    const pair: SyncPair = {
      id: "pair", workspaceId: "ws", workspaceName: "W", remoteFolderId: null, remoteFolderName: "Root",
      localPath: "/tmp/x", selectiveFolders: [], excludedPatterns: [], region: "auto", pollIntervalMs: 60_000,
      syncMode: "two-way", conflictStrategy: "keep-both", enabled: true, createdAt: 1,
    } as SyncPair;
    const client: any = {
      fetchSnapshotFast: async () => ({ files: [], folders: [], deleted: { files: [], folders: [] }, truncated: true }),
      rateBudget: { remaining: Infinity, resetAt: 0 },
    };
    const poller = new RemotePoller(client, pair);
    await expect(poller.fetchSnapshot()).rejects.toThrow(/incomplete/i);
  });
});

// ── P8: the poller's fingerprint and its full-refresh cadence ──
describe("snapshot fingerprint and full refresh", () => {
  const pair = {
    id: "pair", workspaceId: "ws", workspaceName: "W", remoteFolderId: null, remoteFolderName: "Root",
    localPath: "/tmp/x", selectiveFolders: [], excludedPatterns: [], region: "auto", pollIntervalMs: 60_000,
    syncMode: "two-way", conflictStrategy: "keep-both", enabled: true, createdAt: 1,
  } as SyncPair;
  const file = (id: string, updated_at: number, size_bytes = 10) => ({
    id, name: `${id}.txt`, size_bytes, mime_type: "text/plain", extension: "txt", region: "auto", folder_id: null, updated_at, current_version: 1,
  });

  it("keeps the fingerprint in step with deltas, equal to hashing the merged map from scratch", async () => {
    const responses: any[] = [
      { files: [file("a", 1), file("b", 1)], folders: [{ id: "d1", name: "Docs", parent_id: null }], deleted: { files: [], folders: [] } },
      { files: [file("b", 2, 11), file("c", 1)], folders: [], deleted: { files: ["a"], folders: [] } },
      { files: [], folders: [], deleted: { files: [], folders: [] } },
    ];
    const client: any = { fetchSnapshotFast: async () => responses.shift(), rateBudget: { remaining: Infinity, resetAt: 0 } };
    const poller: any = new RemotePoller(client, pair);
    const full1 = await poller.fetchSnapshot();
    const h1 = poller.hashSnapshot(full1);
    const merged = await poller.fetchSnapshot();
    expect(merged).toBe(full1); // the delta merged into the cache
    const incremental = poller.hashSnapshot(merged);
    const fromScratch = poller.hashSnapshot({ files: new Map(merged.files), folders: new Map(merged.folders) });
    expect(incremental).toBe(fromScratch);
    expect(incremental).not.toBe(h1);
    const unchanged = await poller.fetchSnapshot();
    expect(poller.hashSnapshot(unchanged)).toBe(incremental);
  });

  it("forces a full listing hourly while visible and active, every six hours while hidden or idle", () => {
    const poller: any = new RemotePoller({} as any, pair);
    const now = Date.now();
    poller.lastChangeAt = now;
    expect(poller.fullSnapshotIntervalMs(now)).toBe(60 * 60 * 1000);
    poller.appVisible = false;
    expect(poller.fullSnapshotIntervalMs(now)).toBe(6 * 60 * 60 * 1000);
    poller.appVisible = true;
    poller.lastChangeAt = now - 2 * 60 * 60 * 1000;
    expect(poller.fullSnapshotIntervalMs(now)).toBe(6 * 60 * 60 * 1000);
  });
});

// ── Server H1/H2 support: folder deltas and the full-listing gate ──
import { mkdtemp as h12Mkdtemp, rm as h12Rm } from "node:fs/promises";
import { tmpdir as h12Tmpdir } from "node:os";
import { join as h12Join } from "node:path";
import { SyncIndex } from "./index-db";
import { SqliteRemoteStore } from "./remote-store";

describe("folder deltas and the summary gate", () => {
  const pair = {
    id: "pair", workspaceId: "ws", workspaceName: "W", remoteFolderId: null, remoteFolderName: "Root",
    localPath: "/tmp/x", selectiveFolders: [], excludedPatterns: [], region: "auto", pollIntervalMs: 60_000,
    syncMode: "two-way", conflictStrategy: "keep-both", enabled: true, createdAt: 1,
  } as SyncPair;
  const file = (id: string, updated_at: number, current_version = 1) => ({
    id, name: `${id}.txt`, size_bytes: 10, mime_type: "text/plain", extension: "txt", region: "auto", folder_id: null, updated_at, current_version,
  });
  const clientWith = (body: (path: string) => unknown) => {
    const client = new RemoteClient("https://api.dosya.dev", NULL_ENV);
    const paths: string[] = [];
    (client as any).fetchOnce = async (path: string) => {
      paths.push(path);
      return { status: 200, headers: {}, json: async () => body(path), buffer: async () => Buffer.alloc(0) };
    };
    (client as any).getSessionCookie = async () => "s=1";
    return { client, paths };
  };

  it("asks for folder deltas on a delta poll and reads a new server's changed folders and removals", async () => {
    const { client, paths } = clientWith(() => ({
      ok: true, files: [], hasMore: false, nextCursor: null, deleted: { files: [], folders: [] },
      folders_delta: true, folders: [{ id: "d2", name: "New", parent_id: null, file_count: 0 }], deleted_folder_ids: ["d1"],
    }));
    const snap = await client.fetchSnapshotFast("ws", null, 100);
    expect(paths[0]).toContain("folders_delta=1");
    expect(snap?.foldersDelta).toBe(true);
    expect(snap?.folders.map((f) => f.id)).toEqual(["d2"]);
    expect(snap?.deleted.folders).toEqual(["d1"]);
    // A full listing never asks.
    await client.fetchSnapshotFast("ws", null);
    expect(paths[1]).not.toContain("folders_delta");
  });

  it("asks for the files' hashes only when told to", async () => {
    const { client, paths } = clientWith(() => ({ ok: true, files: [], folders: [], hasMore: false, nextCursor: null }));
    await client.fetchSnapshotFast("ws", null);
    await client.fetchSnapshotFast("ws", null, undefined, undefined, undefined, { hashes: true });
    expect(paths.map((p) => p.includes("hashes=1"))).toEqual([false, true]);
  });

  it("an older server's delta (no flag) keeps today's meaning: the visible folder list", async () => {
    const { client } = clientWith(() => ({
      ok: true, files: [], hasMore: false, nextCursor: null, deleted: { files: [], folders: [] },
      folders: [{ id: "d1", name: "Docs", parent_id: null, file_count: 0 }], deleted_folder_ids: ["ignored"],
    }));
    const snap = await client.fetchSnapshotFast("ws", null, 100);
    expect(snap?.foldersDelta).toBeUndefined();
    expect(snap?.folders.map((f) => f.id)).toEqual(["d1"]);
    expect(snap?.deleted.folders).toEqual([]);
  });

  it("reads summary=1 from a new server, and null from an older one", async () => {
    const fresh = clientWith(() => ({ ok: true, summary: { file_count: 2, sum_updated_at: 300, sum_version: 3 } }));
    expect(await fresh.client.fetchSnapshotSummary("ws", "root")).toEqual({ fileCount: 2, sumUpdatedAt: 300, sumVersion: 3 });
    expect(fresh.paths[0]).toContain("summary=1");
    const old = clientWith(() => ({ ok: true, files: [], folders: [], hasMore: false }));
    expect(await old.client.fetchSnapshotSummary("ws", "root")).toBeNull();
  });

  it("skips a due full listing when the summary matches the store, and still forces one daily", async () => {
    const dir = await h12Mkdtemp(h12Join(h12Tmpdir(), "dosya-gate-"));
    const db = SyncIndex.open(h12Join(dir, "index.db"));
    try {
      const store = new SqliteRemoteStore(db, "pair", null);
      const listing = [file("a", 100), file("b", 200, 2)];
      const calls: string[] = [];
      let summary: unknown = null;
      const client: any = {
        rateBudget: { remaining: Infinity, resetAt: 0 },
        fetchSnapshotFast: async (_ws: string, _root: string | null, since?: number, _p?: unknown, onPage?: (p: any) => void) => {
          calls.push(since === undefined ? "full" : "delta");
          if (since === undefined && onPage) { onPage({ files: listing, folders: [] }); return { files: [], folders: [], deleted: { files: [], folders: [] }, truncated: false }; }
          return { files: [], folders: [], deleted: { files: [], folders: [] }, truncated: false };
        },
        fetchSnapshotSummary: async () => { calls.push("summary"); return summary; },
      };
      const poller: any = new RemotePoller(client, pair, store);
      await poller.fetchSnapshot();
      expect(calls).toEqual(["full"]);

      // A full listing is due; the server's aggregate equals the store's.
      summary = { fileCount: 2, sumUpdatedAt: 300, sumVersion: 3 };
      poller.lastFullSnapshotAt = Date.now() - 7 * 60 * 60 * 1000;
      calls.length = 0;
      await poller.fetchSnapshot();
      expect(calls).toEqual(["delta", "summary"]);

      // Different aggregate: the full listing runs.
      summary = { fileCount: 3, sumUpdatedAt: 300, sumVersion: 3 };
      poller.lastFullSnapshotAt = Date.now() - 7 * 60 * 60 * 1000;
      calls.length = 0;
      await poller.fetchSnapshot();
      expect(calls).toEqual(["delta", "summary", "full"]);

      // An older server (no summary): the full listing, as today.
      summary = null;
      poller.lastFullSnapshotAt = Date.now() - 7 * 60 * 60 * 1000;
      calls.length = 0;
      await poller.fetchSnapshot();
      expect(calls).toEqual(["delta", "summary", "full"]);

      // A day since the last real full listing: no gate at all.
      summary = { fileCount: 2, sumUpdatedAt: 300, sumVersion: 3 };
      poller.lastFullSnapshotAt = Date.now() - 7 * 60 * 60 * 1000;
      poller.lastRealFullAt = Date.now() - 25 * 60 * 60 * 1000;
      calls.length = 0;
      await poller.fetchSnapshot();
      expect(calls).toEqual(["full"]);
    } finally {
      db.close();
      await h12Rm(dir, { recursive: true, force: true });
    }
  });
});

// ── The folders_delta contract: a delta is complete only once fingerprinted ──
import { folderFingerprint } from "./folder-fingerprint";

describe("folder delta fingerprint check", () => {
  const pair = {
    id: "pair", workspaceId: "ws", workspaceName: "W", remoteFolderId: null, remoteFolderName: "Root",
    localPath: "/tmp/x", selectiveFolders: [], excludedPatterns: [], region: "auto", pollIntervalMs: 60_000,
    syncMode: "two-way", conflictStrategy: "keep-both", enabled: true, createdAt: 1,
  } as SyncPair;
  const folder = (id: string, name: string, parent_id: string | null = null) => ({ id, name, parent_id, file_count: 0 });
  const A = folder("A", "Ağaç");
  const B = folder("B", "日本", "A");
  const C = folder("C", "Locked later");
  const D = folder("D", "New");

  /** A RemoteClient whose server answers by request shape. */
  function server(state: { visible: ReturnType<typeof folder>[]; delta: ReturnType<typeof folder>[]; fingerprint?: unknown; files?: unknown[]; locked?: string[] }) {
    const client = new RemoteClient("https://api.dosya.dev", NULL_ENV);
    const paths: string[] = [];
    (client as any).fetchOnce = async (path: string) => {
      paths.push(path);
      const q = new URL(path, "https://x").searchParams;
      let body: any;
      if (q.get("summary") === "1") body = { ok: true, summary: null, summary_unavailable: "too-many-hidden", root_folder_id: null };
      else if (q.get("since") && q.get("folders_delta") === "1") {
        body = {
          ok: true, files: [], hasMore: false, nextCursor: null, deleted: { files: [], folders: [] },
          folders_delta: true, folders: state.delta, deleted_folder_ids: [],
          folders_fingerprint: "fingerprint" in state ? state.fingerprint : folderFingerprint(state.visible),
        };
      } else {
        body = { ok: true, files: q.get("since") ? [] : state.files ?? [], hasMore: false, nextCursor: null, folders: state.visible, ...(q.get("since") ? { deleted: { files: [], folders: [] } } : {}) };
      }
      if (state.locked?.length && !q.get("summary")) body.withheld_folder_ids = state.locked;
      return { status: 200, headers: {}, json: async () => body, buffer: async () => Buffer.alloc(0) };
    };
    (client as any).getSessionCookie = async () => "s=1";
    return { client, paths };
  }
  const deltaPaths = (paths: string[]) => paths.filter((p) => p.includes("since="));

  it("the client reads the fingerprint, can ask for the full folder list, and dedupes folder removals", async () => {
    const { client, paths } = server({ visible: [A], delta: [] });
    const snap = await client.fetchSnapshotFast("ws", null, 100);
    expect(snap?.foldersFingerprint).toEqual(folderFingerprint([A]));
    expect(snap?.foldersComplete).toBeUndefined();
    const full = await client.fetchSnapshotFast("ws", null, 100, undefined, undefined, { folderDelta: false });
    expect(paths[1]).not.toContain("folders_delta");
    expect(full?.foldersDelta).toBeUndefined();
    expect(full?.foldersComplete).toBe(true);

    const dup = new RemoteClient("https://api.dosya.dev", NULL_ENV);
    (dup as any).getSessionCookie = async () => "s=1";
    (dup as any).fetchOnce = async () => ({
      status: 200, headers: {}, buffer: async () => Buffer.alloc(0),
      json: async () => ({ ok: true, files: [], folders: [], hasMore: false, nextCursor: null, folders_delta: true,
        deleted: { files: [], folders: ["x"] }, deleted_folder_ids: ["x"], folders_fingerprint: { count: 0, sum: 0, xor: 0 } }),
    });
    expect((await dup.fetchSnapshotFast("ws", null, 100))?.deleted.folders).toEqual(["x"]);
  });

  it("a summary the server cannot compute (too-many-hidden) reads as no summary", async () => {
    const { client } = server({ visible: [], delta: [] });
    expect(await client.fetchSnapshotSummary("ws", null)).toBeNull();
  });

  it("in memory: a matching fingerprint takes the delta as is", async () => {
    const state = { visible: [A, B, C], delta: [] as ReturnType<typeof folder>[] };
    const { client, paths } = server(state);
    const poller = new RemotePoller(client, pair);
    await poller.fetchSnapshot();
    state.visible = [A, B, C, D];
    state.delta = [D];
    const snap = await poller.fetchSnapshot() as any;
    expect([...snap.folders.keys()].sort()).toEqual(["A", "B", "C", "D"]);
    expect(deltaPaths(paths)).toHaveLength(1);
  });

  it("in memory: a lock the delta cannot list is caught by the fingerprint and the full folder list replaces the set", async () => {
    const state = { visible: [A, B, C], delta: [] as ReturnType<typeof folder>[] };
    const { client, paths } = server(state);
    const poller = new RemotePoller(client, pair);
    await poller.fetchSnapshot();
    state.visible = [A, B]; // C locked: no timestamp moves, the delta is empty
    const snap = await poller.fetchSnapshot() as any;
    expect([...snap.folders.keys()].sort()).toEqual(["A", "B"]);
    const d = deltaPaths(paths);
    expect(d).toHaveLength(2);
    expect(d[0]).toContain("folders_delta=1");
    expect(d[1]).not.toContain("folders_delta");
    // The O(1) snapshot fingerprint stayed in step with the replaced set.
    const p: any = poller;
    expect(p.hashSnapshot(snap)).toBe(p.hashSnapshot({ files: new Map(snap.files), folders: new Map(snap.folders) }));
  });

  it("in memory: a missing or malformed fingerprint never vouches for the delta", async () => {
    for (const fingerprint of [undefined, { count: 1, sum: -4, xor: 0 }]) {
      const state = { visible: [A, C], delta: [] as ReturnType<typeof folder>[], fingerprint };
      const { client, paths } = server(state);
      const poller = new RemotePoller(client, pair);
      await poller.fetchSnapshot();
      state.visible = [A];
      const snap = await poller.fetchSnapshot() as any;
      expect([...snap.folders.keys()]).toEqual(["A"]);
      expect(deltaPaths(paths)).toHaveLength(2);
    }
  });

  it("an unlock shows up the same way: the folder comes back with the full list", async () => {
    const state = { visible: [A], delta: [] as ReturnType<typeof folder>[] };
    const { client } = server(state);
    const poller = new RemotePoller(client, pair);
    await poller.fetchSnapshot();
    state.visible = [A, C];
    const snap = await poller.fetchSnapshot() as any;
    expect([...snap.folders.keys()].sort()).toEqual(["A", "C"]);
  });

  it("store-backed: the same check, with the full folder list replacing the stored set", async () => {
    const dir = await h12Mkdtemp(h12Join(h12Tmpdir(), "dosya-fdelta-"));
    const db = SyncIndex.open(h12Join(dir, "index.db"));
    try {
      const store = new SqliteRemoteStore(db, "pair", null);
      const state = { visible: [A, B, C], delta: [] as ReturnType<typeof folder>[] };
      const { client, paths } = server(state);
      const poller = new RemotePoller(client, pair, store);
      await poller.fetchSnapshot();
      expect([...store.folders.keys()].sort()).toEqual(["A", "B", "C"]);

      state.visible = [A, B, C, D];
      state.delta = [D];
      await poller.fetchSnapshot();
      expect([...store.folders.keys()].sort()).toEqual(["A", "B", "C", "D"]);
      expect(deltaPaths(paths)).toHaveLength(1);

      state.visible = [A, D]; // C locked, B hidden
      state.delta = [];
      await poller.fetchSnapshot();
      expect([...store.folders.keys()].sort()).toEqual(["A", "D"]);
      expect(deltaPaths(paths)).toHaveLength(3);
      // What is stored matches memory after a reload.
      const reopened = new SqliteRemoteStore(db, "pair", null);
      expect([...reopened.folders.keys()].sort()).toEqual(["A", "D"]);
    } finally {
      db.close();
      await h12Rm(dir, { recursive: true, force: true });
    }
  });

  it("store-backed: a locked folder is remembered with what is in it, and listed anew by the first poll that finds it open", async () => {
    const dir = await h12Mkdtemp(h12Join(h12Tmpdir(), "dosya-flock-"));
    const db = SyncIndex.open(h12Join(dir, "index.db"));
    try {
      const store = new SqliteRemoteStore(db, "pair", null);
      const inB = { id: "b.txt", name: "b.txt", folder_id: "B", size_bytes: 1, updated_at: 1, current_version: 1 };
      const state: Parameters<typeof server>[0] = { visible: [A, B, C], delta: [], files: [inB] };
      const { client, paths } = server(state);
      const poller: any = new RemotePoller(client, pair, store);
      await poller.fetchSnapshot();
      expect(store.isWithheld("B")).toBe(false);

      Object.assign(state, { visible: [C], locked: ["A"], files: [] });
      await poller.fetchSnapshot();
      expect(["A", "B", "C"].filter((id) => store.isWithheld(id))).toEqual(["A", "B"]);
      paths.length = 0;
      await poller.fetchSnapshot(); // nothing new
      expect(paths).toHaveLength(1);
      poller.lastFullSnapshotAt = 0;
      await poller.fetchSnapshot(); // the hourly full listing no longer has the file
      expect(store.hasFile("b.txt")).toBe(false);
      expect(new SqliteRemoteStore(db, "pair", null).isWithheld("B")).toBe(true);

      Object.assign(state, { visible: [A, B, C], locked: [], files: [inB] });
      paths.length = 0;
      await poller.fetchSnapshot();
      expect(paths.map((p) => p.includes("since="))).toEqual([true, false]);
      expect(store.hasFile("b.txt")).toBe(true);
      expect(["A", "B", "C"].filter((id) => store.isWithheld(id))).toEqual([]);
      paths.length = 0;
      await poller.fetchSnapshot();
      expect(paths).toHaveLength(1);
    } finally {
      db.close();
      await h12Rm(dir, { recursive: true, force: true });
    }
  });
});

// Sentry 165388967 + 168783970 (3.2.1): the engine stopped on an expired
// session (removeAllListeners, then stop) while a poll was in flight; the
// poll's SESSION_EXPIRED then hit emit("error") with no listener, which throws,
// and the unawaited poll() became an unhandled rejection that killed the
// sync-engine process.
describe("a poll that fails after the engine detached", () => {
  const pair = {
    id: "pair", workspaceId: "ws", workspaceName: "W", remoteFolderId: null, remoteFolderName: "Root",
    localPath: "/tmp/x", selectiveFolders: [], excludedPatterns: [], region: "auto", pollIntervalMs: 60_000,
    syncMode: "two-way", conflictStrategy: "keep-both", enabled: true, createdAt: 1,
  } as SyncPair;

  it("does not reject when nobody listens for errors any more", async () => {
    const client: any = {
      fetchSnapshotFast: async () => { throw new Error("SESSION_EXPIRED"); },
      rateBudget: { remaining: Infinity, resetAt: 0 },
    };
    const poller: any = new RemotePoller(client, pair);
    poller.removeAllListeners();
    await expect(poller.poll()).resolves.toBeUndefined();
  });

  it("still hands the failure to a listening engine", async () => {
    const client: any = {
      fetchSnapshotFast: async () => { throw new Error("SESSION_EXPIRED"); },
      rateBudget: { remaining: Infinity, resetAt: 0 },
    };
    const poller: any = new RemotePoller(client, pair);
    const seen: unknown[] = [];
    poller.on("error", (e: unknown) => seen.push(e));
    await poller.poll();
    expect((seen[0] as Error).message).toBe("SESSION_EXPIRED");
  });
});
