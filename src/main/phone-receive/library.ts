import { randomBytes } from "node:crypto";
import * as fsp from "node:fs/promises";
import { dirname, join } from "node:path";
import { longPath } from "../sync/paths.ts";
import { fileNameFor, stemOf, type FileKind } from "./names.ts";

/**
 * One folder of photos from one phone, and the record of what is in it.
 *
 * The record is what makes the second transfer send only new photos. It is a
 * line per file, appended when the file is complete, so ten thousand photos
 * are ten thousand short writes and a crash costs at most the last line. A
 * line is only believed while the file it names is still there at its size:
 * a photo deleted on the computer is sent again.
 */

export interface ItemKey {
  /** The phone's own id of the photo. Both halves of a Live Photo share it. */
  id: string;
  kind: FileKind;
  /** Tells one edit from the next. Empty for originals, which never change. */
  rev: string;
}

interface Entry { name: string; size: number }

export interface Incoming {
  tempPath: string;
  /** Gives the complete file its name and records it. */
  commit(size: number, takenAt: number | null): Promise<string>;
  discard(): Promise<void>;
}

const keyOf = (k: ItemKey) => JSON.stringify([k.id, k.kind, k.rev]);
const TEMP_PREFIX = ".dosya-sync-";
const STAT_BATCH = 64;

export interface Library {
  readonly folder: string;
  has(items: ItemKey[]): Promise<boolean[]>;
  /** Null when the same item is already on its way in over another connection. */
  begin(item: ItemKey, originalName: string, ext: string): Incoming | null;
}

export async function openLibrary(folder: string, recordPath: string): Promise<Library> {
  await fsp.mkdir(longPath(folder), { recursive: true });
  await fsp.mkdir(dirname(recordPath), { recursive: true });

  const entries = new Map<string, Entry>();
  const stems = new Map<string, string>(); // photo id -> stem on this computer
  const taken = new Set<string>(); // stems in use, lower case: these disks mostly ignore case
  const busy = new Set<string>();

  for (const name of await fsp.readdir(longPath(folder))) {
    const dot = name.lastIndexOf(".");
    taken.add((dot > 0 ? name.slice(0, dot) : name).normalize("NFC").toLowerCase());
  }
  const record = await fsp.readFile(recordPath, "utf8").catch(() => "");
  for (const line of record.split("\n")) {
    if (!line) continue;
    try {
      const { k, n, s, b } = JSON.parse(line) as { k: string; n: string; s: number; b: string };
      if (typeof k !== "string" || typeof n !== "string" || typeof s !== "number" || typeof b !== "string") continue;
      if (/[/\\]/.test(n)) continue;
      entries.set(k, { name: n, size: s });
      stems.set((JSON.parse(k) as string[])[0], b);
    } catch {
      // A line cut short by a crash. That one photo is sent again.
    }
  }
  // Starting on a fresh line keeps a cut one from swallowing the next record.
  if (record && !record.endsWith("\n")) await fsp.appendFile(recordPath, "\n");

  const stemFor = (id: string, originalName: string): string => {
    const known = stems.get(id);
    if (known) return known;
    const wanted = stemOf(originalName);
    let stem = wanted;
    const inUse = (s: string) => taken.has(s.toLowerCase()) || taken.has(`${s}-edited`.toLowerCase());
    for (let n = 2; inUse(stem); n++) stem = `${wanted} (${n})`;
    taken.add(stem.toLowerCase());
    stems.set(id, stem);
    return stem;
  };

  /** Takes a free name by creating it, which no other program can race. */
  const claim = async (stem: string, kind: FileKind, ext: string): Promise<string> => {
    for (let n = 1; ; n++) {
      const name = fileNameFor(n === 1 ? stem : `${stem} (${n})`, kind, ext);
      try {
        await (await fsp.open(longPath(join(folder, name)), "wx")).close();
        return name;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST" || n > 9999) throw err;
      }
    }
  };

  const present = async (item: ItemKey): Promise<boolean> => {
    const entry = entries.get(keyOf(item));
    if (!entry) return false;
    const stat = await fsp.stat(longPath(join(folder, entry.name))).catch(() => null);
    return stat !== null && stat.isFile() && stat.size === entry.size;
  };

  return {
    folder,
    async has(items) {
      const out: boolean[] = [];
      for (let i = 0; i < items.length; i += STAT_BATCH) {
        out.push(...await Promise.all(items.slice(i, i + STAT_BATCH).map(present)));
      }
      return out;
    },
    begin(item, originalName, ext) {
      const key = keyOf(item);
      if (busy.has(key)) return null;
      busy.add(key);
      const stem = stemFor(item.id, originalName);
      const tempPath = longPath(join(folder, `${TEMP_PREFIX}${randomBytes(8).toString("hex")}.partial`));
      let settled = false;
      const discard = async () => {
        if (settled) return;
        settled = true;
        busy.delete(key);
        await fsp.rm(tempPath, { force: true }).catch(() => {});
      };
      return {
        tempPath,
        discard,
        async commit(size, takenAt) {
          let name: string | null = null;
          try {
            // The day the photo was taken, so the folder sorts like the phone does.
            if (takenAt !== null) await fsp.utimes(tempPath, new Date(), new Date(takenAt)).catch(() => {});
            name = await claim(stem, item.kind, ext);
            await fsp.rename(tempPath, longPath(join(folder, name)));
            entries.set(key, { name, size });
            await fsp.appendFile(recordPath, `${JSON.stringify({ k: key, n: name, s: size, b: stem })}\n`);
            settled = true;
            busy.delete(key);
            return name;
          } catch (err) {
            // Only an empty placeholder of ours is removed, never a finished file.
            if (name && !entries.has(key)) await fsp.rm(longPath(join(folder, name)), { force: true }).catch(() => {});
            await discard();
            throw err;
          }
        },
      };
    },
  };
}
