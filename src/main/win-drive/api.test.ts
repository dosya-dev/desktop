import { test } from "node:test";
import assert from "node:assert/strict";
import { driveApi } from "./api.ts";

/** A row as GET /api/files sends it: it never says which folder it is in. */
const row = (id: string, name: string) => ({
  id, name, size_bytes: 3, current_version: 1, updated_at: 1, source_modified_at: null,
  mime_type: "text/plain", extension: ".txt", region: "auto", uploaded_by: "u1", uploader_name: "A",
});

/** Answers like the server: only what lies directly in the folder that was asked for. */
function client(pages: Record<string, Array<{ files: unknown[]; folders?: unknown[] }>>) {
  const asked: Array<[string, string | null, number]> = [];
  return {
    asked,
    api: driveApi({
      requestJson: async () => ({ status: 200, data: { ok: true } }),
      listFiles: async (workspaceId, folderId, page = 1) => {
        asked.push([workspaceId, folderId, page]);
        const own = pages[folderId ?? "root"] ?? [];
        const p = own[page - 1] ?? { files: [], folders: [] };
        return { files: p.files, folders: p.folders ?? [], totalPages: own.length };
      },
      uploadFile: async () => ({ fileId: "f", name: "n" }),
      getCurrentUserId: async () => null,
    }),
  };
}

test("a folder inside a workspace shows its files, like the top level does", async () => {
  const { api } = client({
    root: [{ files: [row("f1", "top.txt")], folders: [{ id: "d1", name: "Docs" }] }],
    d1: [{ files: [row("f2", "inside.txt")], folders: [{ id: "d2", name: "Deeper" }] }],
    d2: [{ files: [row("f3", "deep.txt")] }],
  });
  const names = async (folder: string | null) => {
    const { files, folders } = await api.listChildren("ws", folder);
    return [folders.map((d) => d.name), files.map((f) => f.name)];
  };
  assert.deepEqual(await names(null), [["Docs"], ["top.txt"]]);
  assert.deepEqual(await names("d1"), [["Deeper"], ["inside.txt"]]);
  assert.deepEqual(await names("d2"), [[], ["deep.txt"]]);
});

test("every page of a folder is listed, and a folder that comes twice once", async () => {
  const { api, asked } = client({
    d1: [
      { files: [row("f1", "a.txt")], folders: [{ id: "d2", name: "Deeper" }] },
      { files: [row("f2", "b.txt")], folders: [{ id: "d2", name: "Deeper" }] },
      { files: [row("f3", "c.txt")] },
    ],
  });
  const { files, folders } = await api.listChildren("ws", "d1");
  assert.deepEqual(files.map((f) => f.id), ["f1", "f2", "f3"]);
  assert.deepEqual(folders, [{ id: "d2", name: "Deeper" }]);
  assert.deepEqual(asked, [["ws", "d1", 1], ["ws", "d1", 2], ["ws", "d1", 3]]);
});
