// @vitest-environment node
//
// The REAL downloadFile / downloadFromPresignedUrl against a local HTTP
// server: when beforeReplace refuses, the target stays untouched, no temp or
// meta sidecar remains, the original error surfaces, and nothing is retried.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RemoteClient } from "./remote-client";
import { NULL_ENV } from "./env-provider";
import { LocalChangedDuringDownloadError } from "./download-guard";
import { isSyncTempFile } from "./reconciler";
import { shouldIgnoreEntry } from "./ignore-rules";

const body = "server version v2";

describe("RemoteClient download refuses via beforeReplace", () => {
  let dir: string;
  let server: http.Server;
  let requests: number;
  let base: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "dosya-rc-guard-"));
    requests = 0;
    server = http.createServer((_req, res) => {
      requests++;
      res.writeHead(200, { "Content-Length": String(body.length), ETag: '"v2"' });
      res.end(body);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterEach(async () => {
    await new Promise((r) => server.close(r));
    await rm(dir, { recursive: true, force: true });
  });

  function client() {
    const c = new RemoteClient(base, NULL_ENV);
    vi.spyOn(c as any, "getSessionCookie").mockResolvedValue("session=x");
    return c;
  }

  async function expectClean(target: string) {
    expect(await readFile(target, "utf8")).toBe("my edit");
    expect(await readdir(dir)).toEqual(["report.txt"]);
    expect(requests).toBe(1);
  }

  it("downloadFile: rejects with the guard error, cleans up, makes one request", async () => {
    const target = join(dir, "report.txt");
    await writeFile(target, "my edit");
    const err = new LocalChangedDuringDownloadError("report.txt");
    await expect(
      client().downloadFile("f1", target, body.length, undefined, undefined, async () => { throw err; }),
    ).rejects.toBe(err);
    await expectClean(target);
  });

  it("downloadFromPresignedUrl: rejects with the guard error and cleans up", async () => {
    const target = join(dir, "report.txt");
    await writeFile(target, "my edit");
    const err = new LocalChangedDuringDownloadError("report.txt");
    await expect(
      client().downloadFromPresignedUrl(`${base}/blob`, target, body.length, undefined, undefined, async () => { throw err; }),
    ).rejects.toBe(err);
    await expectClean(target);
  });
});

// A download is written under a longer name until it is complete.
describe("RemoteClient lands a download-new without replacing a file that appeared", () => {
  let dir: string;
  let server: http.Server;
  let base: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "dosya-rc-land-"));
    server = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Length": String(body.length), ETag: '"v2"' });
      res.end(body);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterEach(async () => {
    await new Promise((r) => server.close(r));
    await rm(dir, { recursive: true, force: true });
  });

  function client() {
    const c = new RemoteClient(base, NULL_ENV);
    vi.spyOn(c as any, "getSessionCookie").mockResolvedValue("session=x");
    return c;
  }

  // The engine's guard stats the path and finds nothing; the user's save lands
  // in the gap before the client puts the temp file in place (fuzz seed 1).
  // The hook here IS that gap: the guard passed, then the file appears.
  it("create: a file written after the guard passed survives, the download is dropped", async () => {
    const target = join(dir, "report.txt");
    await expect(
      client().downloadFile("f1", target, body.length, undefined, undefined, async () => { await writeFile(target, "my new file"); }, "create"),
    ).rejects.toBeInstanceOf(LocalChangedDuringDownloadError);
    expect(await readFile(target, "utf8")).toBe("my new file");
    expect(await readdir(dir)).toEqual(["report.txt"]);
  });

  it("create via presigned URL: same refusal", async () => {
    const target = join(dir, "report.txt");
    await expect(
      client().downloadFromPresignedUrl(`${base}/blob`, target, body.length, undefined, undefined, async () => { await writeFile(target, "my new file"); }, "create"),
    ).rejects.toBeInstanceOf(LocalChangedDuringDownloadError);
    expect(await readFile(target, "utf8")).toBe("my new file");
    expect(await readdir(dir)).toEqual(["report.txt"]);
  });

  it("create with nothing at the path lands the bytes and leaves no temp file", async () => {
    const target = join(dir, "report.txt");
    expect(await client().downloadFile("f1", target, body.length, undefined, undefined, undefined, "create")).toBe(body.length);
    expect(await readFile(target, "utf8")).toBe(body);
    expect(await readdir(dir)).toEqual(["report.txt"]);
  });

  it("replace (the default) still renames over the planned file", async () => {
    const target = join(dir, "report.txt");
    await writeFile(target, "server version v1");
    expect(await client().downloadFile("f1", target, body.length)).toBe(body.length);
    expect(await readFile(target, "utf8")).toBe(body);
    expect(await readdir(dir)).toEqual(["report.txt"]);
  });
});

describe("RemoteClient downloads a file with a long name", () => {
  const bytes = Buffer.from("sent in one piece, or in two when the line drops. ".repeat(60));
  let dir: string;
  let server: http.Server;
  let base: string;
  /** The Range header of every request, null for a whole one. */
  let ranges: (string | null)[];
  /** How many bytes the next answer sends, and then nothing until `drop`. */
  let stopAfter: number | null;
  /** The connection of that answer breaks off. */
  let drop: () => void;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "dosya-rc-long-"));
    ranges = [];
    stopAfter = null;
    server = http.createServer((req, res) => {
      ranges.push(req.headers.range ?? null);
      const from = Number(/^bytes=(\d+)-$/.exec(req.headers.range ?? "")?.[1] ?? 0);
      res.writeHead(from > 0 ? 206 : 200, {
        ETag: '"v1"', "Content-Length": String(bytes.length - from),
        ...(from > 0 ? { "Content-Range": `bytes ${from}-${bytes.length - 1}/${bytes.length}` } : {}),
      });
      if (stopAfter === null) { res.end(bytes.subarray(from)); return; }
      drop = () => res.destroy();
      res.write(bytes.subarray(from, from + stopAfter));
      stopAfter = null;
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterEach(async () => {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    await rm(dir, { recursive: true, force: true });
  });

  const named = (length: number): string => "n".repeat(length - 4) + ".txt";
  const ways = {
    downloadFile: (target: string) => {
      const c = new RemoteClient(base, NULL_ENV);
      vi.spyOn(c as any, "getSessionCookie").mockResolvedValue("session=x");
      return c.downloadFile("f1", target, bytes.length);
    },
    downloadFromPresignedUrl: (target: string) =>
      new RemoteClient(base, NULL_ENV).downloadFromPresignedUrl(`${base}/blob`, target, bytes.length),
  };

  describe.each(Object.entries(ways))("%s", (_way, download) => {
    it.each([100, 235, 236, 240, 241, 255])("a name of %i characters", async (length) => {
      await download(join(dir, named(length)));
      expect(await readdir(dir)).toEqual([named(length)]);
      expect(await readFile(join(dir, named(length)))).toEqual(bytes);
    });

    // 84 characters are 252 bytes, which is all a Linux disk can hold.
    it("a name whose letters take three bytes each", async () => {
      await download(join(dir, "\u65e5".repeat(84)));
      expect(await readdir(dir)).toEqual(["\u65e5".repeat(84)]);
    });

    it("two long names that differ only at the end do not get in each other's way", async () => {
      const names = ["a", "b"].map((end) => "n".repeat(250) + end);
      await Promise.all(names.map((name) => download(join(dir, name))));
      expect((await readdir(dir)).sort()).toEqual(names);
    });
  });

  /** A download whose connection breaks off when 1,000 bytes of it are on the disk. */
  async function interrupted(target: string): Promise<string[]> {
    stopAfter = 1000;
    const failed = expect(ways.downloadFromPresignedUrl(target)).rejects.toThrow();
    const written = async (): Promise<boolean> => {
      for (const name of await readdir(dir)) if (name.endsWith("-tmp") && (await stat(join(dir, name))).size === 1000) return true;
      return false;
    };
    await vi.waitFor(async () => { expect(await written()).toBe(true); }, { timeout: 60_000 });
    drop();
    await failed;
    return (await readdir(dir)).sort();
  }

  it.each([100, 235, 236, 255])("goes on where it stopped when the line drops: %i characters", async (length) => {
    const target = join(dir, named(length));
    const left = await interrupted(target);
    // What is left of it is never synced, and the clean-up knows it.
    expect(left.length).toBe(2);
    for (const name of left) {
      expect(isSyncTempFile(name), name).toBe(true);
      expect(shouldIgnoreEntry(name, false), name).toBe(true);
    }
    await ways.downloadFromPresignedUrl(target);
    expect(ranges).toEqual([null, "bytes=1000-"]);
    expect(await readdir(dir)).toEqual([named(length)]);
    expect(await readFile(target)).toEqual(bytes);
  });

  // A download that an older version began is finished, not begun again.
  it.each([12, 100, 235])("keeps the usual temporary name where it fits: %i characters", async (length) => {
    const name = named(length);
    expect(await interrupted(join(dir, name))).toEqual([`${name}.dosya-sync-tmp`, `${name}.dosya-sync-tmp.meta`]);
  });

  // Nobody waits for a body that is not coming, or the pair would sync for ever.
  it("notices a line that drops before the first byte is written", async () => {
    const target = join(dir, named(12));
    const client = new RemoteClient(base, NULL_ENV);
    const openFile = (client as any).openDownloadSidecar.bind(client);
    vi.spyOn(client as any, "openDownloadSidecar").mockImplementation(async (...args: unknown[]) => {
      drop(); // while the disk is still busy with the file
      await new Promise((r) => setTimeout(r, 300));
      return openFile(...args);
    });
    stopAfter = 1000;
    const outcome = client.downloadFromPresignedUrl(`${base}/blob`, target, bytes.length).then(() => "done", () => "failed");
    expect(await Promise.race([outcome, new Promise((r) => setTimeout(() => r("still waiting"), 10_000))])).toBe("failed");
    // The next attempt is an ordinary one.
    await ways.downloadFromPresignedUrl(target);
    expect(await readFile(target)).toEqual(bytes);
  });
});
