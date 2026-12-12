/**
 * The local folders the USER just chose, through the native folder picker
 * that runs in the main process (sync:pick-local-folder).
 *
 * Bounty (desktop 3.1.10): sync:add-pair took any absolute path the renderer
 * named. The renderer also runs remote script (the ONLYOFFICE api.js), so a
 * script there could register a push pair on ~/.ssh or a pull pair on
 * ~/.config without the user ever seeing a dialog. The product's own design is
 * that a human picks the folder in an OS dialog; this set is how the main
 * process holds the renderer to that. A path the renderer supplies for a new
 * or moved sync root is accepted only if a grant for it is in here.
 *
 * Bounty 2026-12-12: the set only ever grew. One pick left a grant the
 * renderer could reuse for the rest of the session - a second pair on the
 * same folder with a destination and mode of the script's choosing, or an
 * existing pair retargeted onto it - with no further dialog. A pick is now
 * what it looks like to the person who made it, permission for ONE thing:
 *  - single-use: take() removes the grant, and the handler calls it before
 *    the pair is created or moved (restore() puts it back, with its original
 *    deadline, only if the engine then refuses - so a fixable error does not
 *    send the user back to the picker);
 *  - short-lived: a grant nobody used expires after PICK_GRANT_TTL_MS.
 * has() does not consume: the Add-folder modal counts the folder's files
 * (sync:estimate-local-folder) between the pick and the create, and the gate
 * checks before the handler takes.
 *
 * Pairs already saved on disk are not re-checked: they were chosen before and
 * never pass through this door again.
 *
 * Pure (platform, resolver and clock injected) so node --test can load it.
 */
import { resolve as resolvePath } from "path";

/**
 * How long an unused pick stays valid. Long enough to walk the Add-folder
 * modal's three steps without hurrying; short enough that a folder picked and
 * then abandoned is not a standing permission.
 */
export const PICK_GRANT_TTL_MS = 10 * 60 * 1000;

/** A grant taken out of the store; opaque to callers, handed back to restore(). */
export interface TakenPick {
  readonly key: string;
  readonly expiresAt: number;
}

export class PickedFolders {
  /** key -> epoch ms after which the grant is void. */
  private readonly grants = new Map<string, number>();
  private readonly platform: NodeJS.Platform;
  private readonly resolve: (p: string) => string;
  private readonly now: () => number;
  private readonly ttlMs: number;

  // Plain fields, not parameter properties: node --test strips types only.
  constructor(
    platform: NodeJS.Platform,
    resolve: (p: string) => string = resolvePath,
    now: () => number = Date.now,
    ttlMs: number = PICK_GRANT_TTL_MS,
  ) {
    this.platform = platform;
    this.resolve = resolve;
    this.now = now;
    this.ttlMs = ttlMs;
  }

  private key(path: string): string {
    let k = this.resolve(path).replace(/\\/g, "/");
    if (k.length > 1) k = k.replace(/\/+$/, "");
    // macOS and Windows file systems are case-insensitive by default; the
    // picker and the renderer may disagree on case for the same folder.
    return this.platform === "darwin" || this.platform === "win32" ? k.toLowerCase() : k;
  }

  /** Drops every expired grant, so the map never outgrows what is usable. */
  private prune(): void {
    const now = this.now();
    for (const [k, expiresAt] of this.grants) if (expiresAt <= now) this.grants.delete(k);
  }

  /** The user chose `path` in the native picker just now. Picking again renews the deadline. */
  remember(path: string): void {
    this.prune();
    if (typeof path === "string" && path.length > 0) this.grants.set(this.key(path), this.now() + this.ttlMs);
  }

  /** True while an unused, unexpired grant exists. Does not consume it. */
  has(path: unknown): boolean {
    this.prune();
    return typeof path === "string" && path.length > 0 && this.grants.has(this.key(path));
  }

  /**
   * Uses the grant up: returns it and removes it, or null when there is none
   * (never picked, already used, or expired). Synchronous, so two requests
   * racing for one pick cannot both win.
   */
  take(path: unknown): TakenPick | null {
    if (!this.has(path)) return null;
    const key = this.key(path as string);
    const expiresAt = this.grants.get(key)!;
    this.grants.delete(key);
    return { key, expiresAt };
  }

  /**
   * Puts back a grant whose use failed, with the deadline it already had -
   * a failed attempt never extends a pick. A newer pick of the same folder
   * (a later deadline) is left alone.
   */
  restore(taken: TakenPick): void {
    if (taken.expiresAt <= this.now()) return;
    const current = this.grants.get(taken.key);
    if (current === undefined || current < taken.expiresAt) this.grants.set(taken.key, taken.expiresAt);
  }
}
