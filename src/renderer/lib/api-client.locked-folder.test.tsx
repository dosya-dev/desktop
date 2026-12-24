import { afterEach, expect, it, vi } from "vitest";
import { ApiError, apiRequest } from "./api-client";

afterEach(() => vi.unstubAllGlobals());

it("a locked folder is answered with a sentence, and the code stays on the error", async () => {
  vi.stubGlobal("electronAPI", { getApiBase: async () => "https://api.example.com" });
  (window as unknown as { electronAPI: unknown }).electronAPI ??= { getApiBase: async () => "https://api.example.com" };
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ ok: false, error: "folder_locked", folder_id: "f1" }, { status: 403 })));
  const err = await apiRequest("/api/files?folder_id=f1").catch((e: unknown) => e);
  expect(err).toBeInstanceOf(ApiError);
  expect(err).toMatchObject({
    message: "This folder is locked. Unlock it in the web app to open it here.",
    data: { error: "folder_locked", folder_id: "f1" },
  });
});
