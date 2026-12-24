// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { E2EE_CHUNK_ORIGINS } from "./csp";

/**
 * session.ts and confirm-action.ts as an installed copy runs them and as a
 * development or test run does. Both take `app` and the dialog from Electron,
 * so a stand-in decides which of the two this is.
 */
const electron = vi.hoisted(() => ({
  app: { isPackaged: true },
  session: {},
  BrowserWindow: { fromWebContents: () => null },
  dialog: { showMessageBox: vi.fn() },
}));
vi.mock("electron", () => electron);

const { appDocumentCsp } = await import("./session");
const { confirmDangerousAction } = await import("./confirm-action");

const API = "https://api.dosya.dev";
const CANCEL = { response: 0 };

beforeEach(() => {
  electron.dialog.showMessageBox.mockReset().mockResolvedValue(CANCEL);
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe("an installed copy", () => {
  beforeEach(() => {
    electron.app.isPackaged = true;
  });

  it("lets its window reach our own servers only, whatever the environment says", () => {
    vi.stubEnv("ONLYOFFICE_SERVER_URL", "https://docs.other.example");
    vi.stubEnv("E2EE_CHUNK_ORIGINS", "https://files.other.example");
    const policy = appDocumentCsp(API);
    expect(policy).not.toContain("other.example");
    for (const origin of ["https://docs.dosya.dev", ...E2EE_CHUNK_ORIGINS]) expect(policy).toContain(origin);
  });

  it("asks the user before a reset on a machine that sets NODE_ENV to test", async () => {
    vi.stubEnv("NODE_ENV", "test");
    expect(await confirmDangerousAction({ kind: "factory-reset" })).toBe(false);
    expect(electron.dialog.showMessageBox).toHaveBeenCalledOnce();
  });
});

describe("a development or test run", () => {
  beforeEach(() => {
    electron.app.isPackaged = false;
  });

  it("uses the servers the environment names", () => {
    vi.stubEnv("ONLYOFFICE_SERVER_URL", "http://127.0.0.1:4599");
    vi.stubEnv("E2EE_CHUNK_ORIGINS", "http://127.0.0.1:4600");
    const policy = appDocumentCsp("http://127.0.0.1:4598");
    for (const origin of ["http://127.0.0.1:4598", "http://127.0.0.1:4599", "http://127.0.0.1:4600"]) {
      expect(policy).toContain(origin);
    }
  });

  it("answers the test harness without a dialog it could not close", async () => {
    vi.stubEnv("NODE_ENV", "test");
    expect(await confirmDangerousAction({ kind: "factory-reset" })).toBe(true);
    expect(electron.dialog.showMessageBox).not.toHaveBeenCalled();
  });

  it("asks when nobody is testing", async () => {
    vi.stubEnv("NODE_ENV", "development");
    expect(await confirmDangerousAction({ kind: "factory-reset" })).toBe(false);
    expect(electron.dialog.showMessageBox).toHaveBeenCalledOnce();
  });
});
