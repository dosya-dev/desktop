// What the window hands to crash reporting. The rules themselves are pinned in
// main/telemetry-config.test.ts; this is that the SDK is given them.
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const sdk = vi.hoisted(() => ({
  init: vi.fn(),
  addIntegration: vi.fn(),
  browserTracingIntegration: vi.fn((options?: unknown) => ({ name: "BrowserTracing", options })),
  captureException: vi.fn(),
  setUser: vi.fn(),
}));
vi.mock("@sentry/electron/renderer", () => sdk);

import { initSentryRenderer } from "./sentry";

const UPLOAD = "https://api.test/api/upload/file?workspace_id=ws&file_name=passport.pdf";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

it("keeps the name of an uploaded file out of the trail of requests and out of the traces", () => {
  initSentryRenderer();
  const { beforeBreadcrumb } = sdk.init.mock.calls[0][0];
  expect(beforeBreadcrumb({ category: "xhr", data: { url: UPLOAD } }).data.url).toBe("https://api.test/api/upload/file");

  vi.runAllTimers(); // tracing starts once the window is idle
  expect(sdk.addIntegration).toHaveBeenCalledTimes(1);
  const { shouldCreateSpanForRequest } = sdk.browserTracingIntegration.mock.calls[0][0] as { shouldCreateSpanForRequest(url: string): boolean };
  expect(shouldCreateSpanForRequest(UPLOAD)).toBe(false);
  expect(shouldCreateSpanForRequest("https://api.test/api/files?folder_id=f1")).toBe(true);
});
