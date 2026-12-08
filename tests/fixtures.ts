import {
  test as base,
  _electron as electron,
  type Page,
  type ElectronApplication,
} from "@playwright/test";
import path from "path";
import fs from "fs";
import os from "os";
import { startMockServer, type MockServer } from "./helpers/mock-api";
import * as data from "./helpers/mock-data";

export { expect } from "@playwright/test";

/**
 * Launch a fresh app instance with its own Electron `userData` dir.
 *
 * Without an isolated profile, Electron reuses its default userData directory
 * across separate `electron.launch()` calls, so `localStorage` (e.g. the
 * `dosya_active_workspace` key) from one Playwright run silently leaks into
 * the next. That only ever mattered once a fixture introduced more than one
 * workspace - a stale id could then resolve to a *different* real workspace
 * instead of falling back to `workspaces[0]`.
 */
/**
 * The parent environment with `ELECTRON_RUN_AS_NODE` **removed**, not blanked.
 *
 * It has to be removed because Claude Code's integrated terminal exports
 * `ELECTRON_RUN_AS_NODE=1` (it is an Electron app itself), and a child Electron
 * that inherits it runs as plain Node: no main process, no `require("electron")`,
 * `process.type === undefined`.
 *
 * This used to be `ELECTRON_RUN_AS_NODE: ""`, which is NOT the same thing. An
 * empty string is a variable that exists with no value, and whether that counts
 * as "set" is platform-dependent - so on Windows CI every single spec failed
 * before even reaching the app:
 *
 *   electron.exe: bad option: --remote-debugging-port=0
 *
 * "bad option:" is Node's CLI parser, and the giveaway is that it had already
 * ACCEPTED `-r <loader>` and `--inspect=0` - both valid Node flags - before
 * choking on the Chromium one. Playwright passes all three to get a CDP
 * endpoint, which is fine for a real Electron and fatal for Node. Deleting the
 * key means the child simply does not have the variable, on every platform,
 * whether or not the parent had it.
 */
function electronEnv(): Record<string, string | undefined> {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  return env;
}

export async function launchApp(
  apiBase: string,
  extraEnv: Record<string, string> = {},
  /** A profile directory to start from (a stored locale, say); default a fresh one. */
  seedUserData?: (dir: string) => void,
) {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "dosya-e2e-"));
  seedUserData?.(userDataDir);
  const app = await electron.launch({
    args: [
      path.join(__dirname, "../out/main/index.js"),
      `--user-data-dir=${userDataDir}`,
      // GitHub's Linux runners have no GPU, and Electron 43's Chromium both
      // fails to bring up a context on Mesa's llvmpipe ("Failed to initialize
      // WebGL ... BindToCurrentSequence failed", which kills every map spec)
      // and gates the SwiftShader software fallback behind an opt-in flag.
      // Route WebGL through the bundled SwiftShader on CI; local runs keep
      // the real GPU so the specs still measure what users get.
      ...(process.env.CI
        ? ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"]
        : []),
    ],
    env: {
      ...electronEnv(),
      API_BASE: apiBase,
      // The mock also stands in for the ONLYOFFICE document server, so the
      // renderer's CSP names the same origin the editor actually loads from.
      // Without this the CSP would allow docs.dosya.dev while the test served
      // api.js from 127.0.0.1, and the spec would pass for the wrong reason.
      ONLYOFFICE_SERVER_URL: apiBase,
      NODE_ENV: "test",
      ...extraEnv,
    },
  });
  return {
    app,
    cleanup: () => fs.rmSync(userDataDir, { recursive: true, force: true }),
  };
}

/** Authenticated test - waits until the app auto-redirects to /dashboard */
export const test = base.extend<{ appPage: Page }>({
  appPage: async ({}, use) => {
    const mock = await startMockServer({ authenticated: true });
    const { app, cleanup } = await launchApp(mock.url);
    const page = await app.firstWindow();
    appsByPage.set(page, app);
    await page.waitForLoadState("domcontentloaded");

    // Wait for auth to resolve and app to land on the dashboard
    await page.waitForFunction(
      () => window.location.hash.includes("/dashboard"),
      { timeout: 15_000 },
    );
    // Give React a moment to finish rendering
    await page.waitForTimeout(500);

    await use(page);
    // try/finally: a failed app.close() must not skip mock.close() or the
    // temp userData dir cleanup - otherwise the mock server and/or the temp
    // profile directory leak on every test that hits this path.
    try {
      await app.close();
    } finally {
      try {
        await mock.close();
      } finally {
        cleanup();
      }
    }
  },
});

/** Authenticated test with two workspaces and slow uploads - for switch-cancel specs. */
export const multiWsTest = base.extend<{ appPage: Page }>({
  appPage: async ({}, use) => {
    const mock = await startMockServer({
      authenticated: true,
      workspaces: [data.mockWorkspace, data.mockWorkspaceB],
      uploadDelayMs: 8_000,
    });
    const { app, cleanup } = await launchApp(mock.url);
    const page = await app.firstWindow();
    appsByPage.set(page, app);
    await page.waitForLoadState("domcontentloaded");
    await page.waitForFunction(
      () => window.location.hash.includes("/dashboard"),
      { timeout: 15_000 },
    );
    await page.waitForTimeout(500);
    await use(page);
    try {
      await app.close();
    } finally {
      try {
        await mock.close();
      } finally {
        cleanup();
      }
    }
  },
});

/** Authenticated test with Music on for the test user (music.spec.ts). */
export const musicTest = base.extend<{ appPage: Page }>({
  appPage: async ({}, use) => {
    const mock = await startMockServer({ authenticated: true, music: true });
    const { app, cleanup } = await launchApp(mock.url);
    const page = await app.firstWindow();
    appsByPage.set(page, app);
    await page.waitForLoadState("domcontentloaded");
    await page.waitForFunction(
      () => window.location.hash.includes("/dashboard"),
      { timeout: 15_000 },
    );
    await page.waitForTimeout(500);
    await use(page);
    try {
      await app.close();
    } finally {
      try {
        await mock.close();
      } finally {
        cleanup();
      }
    }
  },
});

/** Guest test - /api/me returns 401, app stays on onboarding/login */
export const guestTest = base.extend<{ appPage: Page }>({
  appPage: async ({}, use) => {
    const mock = await startMockServer({ authenticated: false });
    const { app, cleanup } = await launchApp(mock.url);
    const page = await app.firstWindow();
    appsByPage.set(page, app);
    await page.waitForLoadState("domcontentloaded");

    // Wait for auth check to complete (app lands on onboarding)
    await page.waitForFunction(
      () => window.location.hash.includes("/onboarding"),
      { timeout: 15_000 },
    );
    await page.waitForTimeout(300);

    await use(page);
    try {
      await app.close();
    } finally {
      try {
        await mock.close();
      } finally {
        cleanup();
      }
    }
  },
});

/**
 * The Electron app behind each page, so a spec can drive the window itself.
 *
 * Kept in a side table rather than promoted to its own fixture: the app is
 * created inside the page fixtures, and restructuring those would touch every
 * spec in the suite for the sake of one capability.
 */
const appsByPage = new WeakMap<Page, ElectronApplication>();

/**
 * The Electron application behind a page, for specs that need to reach the
 * main process rather than the renderer (process metrics, window state).
 */
export function electronAppFor(page: Page): ElectronApplication {
  const app = appsByPage.get(page);
  if (!app) throw new Error("electronAppFor: no Electron app recorded for this page");
  return app;
}

/**
 * Stand in for the user choosing `localPath` in the native folder picker.
 *
 * The main process accepts a sync root only if it was picked this session
 * (src/main/sync/picked-folders.ts), and a native dialog cannot be driven
 * from Playwright. The hook it calls exists only under NODE_ENV=test and only
 * in the main process, out of the renderer's reach.
 */
export async function rememberPickedFolder(app: ElectronApplication, localPath: string): Promise<void> {
  await app.evaluate((_electron, p) => {
    const hook = (globalThis as { __dosyaTestRememberPickedFolder?: (p: string) => void }).__dosyaTestRememberPickedFolder;
    if (!hook) throw new Error("rememberPickedFolder: test hook missing (NODE_ENV must be test)");
    hook(p);
  }, localPath);
}

/**
 * Resize the real window.
 *
 * `page.setViewportSize` does nothing useful in Electron - the OS window drives
 * the viewport - so responsive behaviour has to be exercised through the
 * BrowserWindow. Values below the app's own minimum are clamped by Electron,
 * which is itself worth knowing when a spec appears not to take effect.
 */
export async function resizeWindow(page: Page, width: number, height: number): Promise<void> {
  const app = appsByPage.get(page);
  if (!app) throw new Error("resizeWindow: no Electron app recorded for this page");
  await app.evaluate(async ({ BrowserWindow }, size) => {
    BrowserWindow.getAllWindows()[0]?.setSize(size.width, size.height);
  }, { width, height });
  // Let the media queries and the layout settle before anything is measured.
  await page.waitForTimeout(500);
}

/**
 * A CDP session on the app window.
 *
 * The only way to synthesise a REAL file drop (one carrying an OS path, so
 * Chromium builds the DataTransfer itself) is Input.dispatchDragEvent - a
 * hand-built DataTransfer in page.evaluate cannot produce directory entries at
 * all, which is exactly what a folder-drop spec has to exercise.
 */
export async function cdpFor(page: Page) {
  const app = appsByPage.get(page);
  if (!app) throw new Error("cdpFor: no Electron app recorded for this page");
  return app.context().newCDPSession(page);
}

/** Navigate within the hash router and wait for React to render */
export async function navigateTo(page: Page, route: string): Promise<void> {
  const setHash = () =>
    page.evaluate((r) => {
      window.location.hash = "#" + r;
    }, route);
  // The app reloads itself on some paths (signing out after a lost session,
  // for one), and an evaluate that is in flight when that lands dies with
  // "Execution context was destroyed". The navigation is still wanted, just
  // against the page that replaced this one - so settle and ask again.
  await setHash().catch(async (err: Error) => {
    if (!/Execution context was destroyed|Target closed/.test(err.message)) throw err;
    await page.waitForLoadState("domcontentloaded");
    await setHash();
  });
  // Wait for React to render the new route
  await page.waitForTimeout(500);
}
