/**
 * Whether the main window should appear as soon as it is ready.
 *
 * The app lives in the tray and registers itself as a login item with
 * `openAsHidden`, yet ready-to-show unconditionally called win.show() +
 * win.focus() - so every boot put the window on top of whatever the user was
 * doing (field report 2026-09-02, desktop #13). Pure so `node --test` can
 * pin it; main/index.ts feeds it the real signals.
 */

export function shouldShowOnReady(input: { openedAsHidden: boolean }): boolean {
  return !input.openedAsHidden;
}

/**
 * Whether this launch came from the login item, which the app always
 * registers to open hidden (ipc.ts passes openAsHidden: true, and --hidden
 * on Windows): a login launch belongs in the tray.
 *
 * - Windows: the login item carries --hidden; the argument is the signal.
 * - macOS 12 and older: `wasOpenedAsHidden`.
 * - macOS 13 and up: `wasOpenedAsHidden` is never reported (the login item is
 *   an SMAppService, which has no "hidden" flag), so `wasOpenedAtLogin`, the
 *   one login signal Electron still documents there, stands in for it. A
 *   launch it misses just shows the window, as before.
 */
export function launchedHidden(input: {
  argv: readonly string[];
  wasOpenedAsHidden: boolean | undefined;
  wasOpenedAtLogin?: boolean | undefined;
  platform?: string;
}): boolean {
  if (input.wasOpenedAsHidden === true) return true;
  if (input.platform === "darwin" && input.wasOpenedAtLogin === true) return true;
  return input.argv.includes("--hidden");
}

/** The argument the Windows login item carries so launchedHidden() can see it. */
export const HIDDEN_LAUNCH_ARG = "--hidden";
