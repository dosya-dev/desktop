// How many of the picked files are in the trash after a bulk "Move to trash".
import { afterEach, describe, expect, it, vi } from "vitest";

const post = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api-client", async (orig) => ({ ...(await orig<typeof import("@/lib/api-client")>()), api: { get: vi.fn(), put: vi.fn(), post } }));

const { moveFilesToTrash } = await import("./batch-trash");
const { ApiError } = await import("@/lib/api-client");

afterEach(() => { post.mockReset(); });

const ids = (n: number) => Array.from({ length: n }, (_, i) => `f${i}`);
const live = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `f${i}`, live_video_id: `v${i}` }));
const sentIds = () => post.mock.calls.map(([, body]) => (body as { file_ids: string[] }).file_ids);
const refusal = new ApiError("This file is locked and cannot be deleted", 403);

describe("moveFilesToTrash", () => {
  it("reports what the server moved, not what was asked", async () => {
    post.mockResolvedValue({ ok: true, deleted: 1, deleted_ids: ["f0"] });
    expect(await moveFilesToTrash("ws_1", ids(3))).toEqual({ moved: 1, error: null });
    expect(post).toHaveBeenCalledWith("/api/files/batch-delete", { workspace_id: "ws_1", file_ids: ["f0", "f1", "f2"] });
  });

  it("goes on after a request that failed, and keeps its reason", async () => {
    post.mockRejectedValueOnce(refusal).mockResolvedValueOnce({ ok: true, deleted: 101 });
    expect(await moveFilesToTrash("ws_1", ids(601))).toEqual({ moved: 101, error: refusal });
    expect(sentIds().map((request) => request.length)).toEqual([500, 101]);
  });

  it("counts a file that was in the trash before as moved: it is where it was meant to go", async () => {
    post.mockResolvedValue({ ok: true, deleted: 1, deleted_ids: ["f0"], already_trashed: 1 });
    expect(await moveFilesToTrash("ws_1", ids(3))).toEqual({ moved: 2, error: null });
  });

  it("never reports more than it was asked for", async () => {
    post.mockResolvedValue({ ok: true, deleted: 2, deleted_ids: ["f0", "f1"], already_trashed: 1 });
    expect(await moveFilesToTrash("ws_1", ids(2))).toEqual({ moved: 2, error: null });
  });
});

describe("moveFilesToTrash with Live Photos", () => {
  it("takes the video along and counts the photo only", async () => {
    post.mockResolvedValue({ ok: true, deleted: 3, deleted_ids: ["f0", "f1", "v0"] });
    expect(await moveFilesToTrash("ws_1", ids(2), live(1))).toEqual({ moved: 2, error: null });
    expect(sentIds()).toEqual([["f0", "f1", "v0"]]);
  });

  it("a video the server left where it is does not make its photo a failure", async () => {
    post.mockResolvedValue({ ok: true, deleted: 1, deleted_ids: ["f0"] });
    expect(await moveFilesToTrash("ws_1", ids(1), live(1))).toEqual({ moved: 1, error: null });
  });

  it("a video that went does not stand in for its photo, nor does one that was in the trash before", async () => {
    post.mockResolvedValueOnce({ ok: true, deleted: 1, deleted_ids: ["v0"] });
    expect(await moveFilesToTrash("ws_1", ids(1), live(1))).toEqual({ moved: 0, error: null });
    post.mockResolvedValueOnce({ ok: true, deleted: 0, deleted_ids: [], already_trashed: 1 });
    expect(await moveFilesToTrash("ws_1", ids(1), live(1))).toEqual({ moved: 0, error: null });
  });

  it("counts a photo that was in the trash before, video and all", async () => {
    post.mockResolvedValueOnce({ ok: true, deleted: 2, deleted_ids: ["f0", "v0"], already_trashed: 2 });
    expect(await moveFilesToTrash("ws_1", ids(2), live(2))).toEqual({ moved: 2, error: null });
  });

  it("counts and sends a video once when it was picked itself", async () => {
    post.mockResolvedValue({ ok: true, deleted: 2, deleted_ids: ["f0", "v0"] });
    expect(await moveFilesToTrash("ws_1", ["f0", "v0"], live(1))).toEqual({ moved: 2, error: null });
    expect(sentIds()).toEqual([["f0", "v0"]]);
  });

  it("never splits a photo and its video over two requests, and stays within 500 ids", async () => {
    post.mockImplementation(async (_path: string, { file_ids: asked }: { file_ids: string[] }) => {
      if (post.mock.calls.length > 1) throw refusal;
      return { ok: true, deleted: asked.length, deleted_ids: asked };
    });
    // Whatever the failed request held, its photos are what is said to be left.
    expect(await moveFilesToTrash("ws_1", ids(300), live(300))).toEqual({ moved: 250, error: refusal });
    expect(sentIds().map((request) => request.length)).toEqual([500, 100]);
    for (const request of sentIds()) {
      const photos = request.filter((id) => id.startsWith("f"));
      expect(request.filter((id) => id.startsWith("v"))).toEqual(photos.map((id) => id.replace("f", "v")));
    }
  });

  it("believes an answer without ids only as far as it goes", async () => {
    post.mockResolvedValueOnce({ ok: true });
    expect(await moveFilesToTrash("ws_1", ids(2), live(2))).toEqual({ moved: 2, error: null });
    post.mockResolvedValueOnce({ ok: true, deleted: 3 });
    expect(await moveFilesToTrash("ws_1", ids(2), live(2))).toEqual({ moved: 1, error: null });
  });
});
