/**
 * Which renderer console lines reach main.log, and how they read.
 *
 * Electron 43 passes `console-message` a details object whose `level` is a
 * STRING ("info" | "warning" | "error" | "debug") and marks the old positional
 * `(level: number, message, line, sourceId)` parameters deprecated
 * (electron.d.ts, WebContents 'console-message'). The old code read the
 * positional ones only; when they go away `level < 2` becomes `NaN < 2` ->
 * false, so every line would be logged as "undefined (undefined:undefined)" -
 * destroying the diagnostic this exists for.
 *
 * Pure so `node --test` can load it: no electron import.
 */
import { withoutFileName } from "./telemetry-config.ts";

export interface RendererConsoleDetails {
  level?: "info" | "warning" | "error" | "debug";
  message?: string;
  lineNumber?: number;
  sourceId?: string;
}

export interface RendererLogLine {
  tag: "warn" | "error";
  text: string;
}

/** Numeric levels of the deprecated signature: 0 verbose, 1 info, 2 warning, 3 error. */
const NUMERIC: Record<number, "warning" | "error"> = { 2: "warning", 3: "error" };

/**
 * Every address in `text` without its query, which can hold a signed link to
 * a stored file, the key of an unlocked one or what somebody searched for.
 */
export function dropQueries(text: string): string {
  return withoutFileName(text).replace(/\b([a-z][a-z0-9+.-]*:\/\/[^\s"'`)<>?]*)\?[^\s"'`)<>]*/gi, "$1?<query>");
}

export function rendererLogLine(
  details?: RendererConsoleDetails,
  legacyLevel?: number,
  legacyMessage?: string,
  legacySourceId?: string,
  legacyLine?: number,
): RendererLogLine | null {
  const level =
    details?.level ?? (typeof legacyLevel === "number" ? NUMERIC[legacyLevel] : undefined);
  if (level !== "warning" && level !== "error") return null;

  const message = details?.message ?? legacyMessage;
  if (typeof message !== "string" || message.length === 0) return null;

  const source = details?.sourceId ?? legacySourceId ?? "?";
  const line = details?.lineNumber ?? legacyLine ?? 0;
  // Chromium quotes the address of a request it had to stop, and what main
  // logs also travels in its crash reports.
  return { tag: level === "error" ? "error" : "warn", text: `${dropQueries(message)}  (${dropQueries(source)}:${line})` };
}
