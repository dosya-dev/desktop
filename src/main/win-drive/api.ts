/**
 * What the dosya drive asks of the server. An interface so the provider is
 * tested with a fake; driveApi() is the real one, built on the sync engine's
 * RemoteClient (session cookie, proxy, retries, rate budget).
 */
import type { RemoteFile, RemoteFolder, RemoteWorkspace } from "./model.ts";

export interface DriveApi {
  listWorkspaces(): Promise<RemoteWorkspace[]>;
  listChildren(workspaceId: string, folderId: string | null): Promise<{ folders: RemoteFolder[]; files: RemoteFile[] }>;
  /** A presigned URL serving any byte range of this exact version, and how long it lives. */
  downloadUrl(fileId: string, version: number): Promise<{ url: string; size: number }>;
  /** Moves to the dosya trash. Never a permanent purge. */
  trashFile(fileId: string): Promise<void>;
  trashFolder(folderId: string): Promise<void>;
  renameFile(fileId: string, name: string): Promise<void>;
  renameFolder(folderId: string, name: string): Promise<void>;
  /** Move (and optionally rename in the same step) within one workspace. */
  moveFile(fileId: string, folderId: string | null, name?: string): Promise<void>;
  moveFolder(folderId: string, parentId: string | null, name?: string): Promise<void>;
  createFolder(workspaceId: string, parentId: string | null, name: string): Promise<string>;
  /** New file or new version (fileId set). */
  upload(localPath: string, workspaceId: string, folderId: string | null, fileId: string | null, expectedVersion: number | null): Promise<RemoteFile>;
  currentUserId(): Promise<string | null>;
}

/** A refusal the user should see in words (the server's sentence). */
export class DriveApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

interface ClientLike {
  requestJson(path: string, opts?: { method?: string; body?: unknown }): Promise<{ status: number; data: any }>;
  listFiles(workspaceId: string, folderId: string | null, page?: number, perPage?: number): Promise<{ files: any[]; folders: any[]; totalPages: number }>;
  uploadFile(
    localPath: string, workspaceId: string, folderId: string | null, region: string, fileId?: string | null,
    onProgress?: (n: number) => void, opts?: { expectedVersion?: number | null },
  ): Promise<{ fileId: string; name: string; version?: number; updatedAt?: number; sourceStat?: { size: number; mtimeMs: number } }>;
  getCurrentUserId(): Promise<string | null>;
}

/** Pages of one folder are capped so a runaway folder cannot hang Explorer forever. */
const MAX_PAGES = 100;

export function driveApi(client: ClientLike): DriveApi {
  const ok = async (p: Promise<{ status: number; data: any }>): Promise<any> => {
    const { status, data } = await p;
    if (status >= 400 || data?.ok === false) throw new DriveApiError(String(data?.error ?? `HTTP ${status}`), status);
    return data;
  };
  const enc = encodeURIComponent;
  return {
    async listWorkspaces() {
      const data = await ok(client.requestJson("/api/workspaces"));
      return (data.workspaces ?? []) as RemoteWorkspace[];
    },
    async listChildren(workspaceId, folderId) {
      const folders: RemoteFolder[] = [];
      const files: RemoteFile[] = [];
      for (let page = 1; page <= MAX_PAGES; page++) {
        const r = await client.listFiles(workspaceId, folderId, page, 500);
        // Folders come with the first page only on some servers; dedupe by id.
        for (const d of r.folders ?? []) if (!folders.some((x) => x.id === d.id)) folders.push({ id: d.id, name: d.name });
        for (const f of r.files ?? []) {
          // The listing can include files of child folders on a search; keep this folder's own.
          if ((f.folder_id ?? null) !== folderId) continue;
          files.push(f as RemoteFile);
        }
        if (page >= (r.totalPages || 1)) break;
      }
      return { folders, files };
    },
    async downloadUrl(fileId, version) {
      const q = version > 0 ? `?version=${version}` : "";
      const data = await ok(client.requestJson(`/api/files/${enc(fileId)}/download-url${q}`));
      if (typeof data.url !== "string") throw new DriveApiError("no download URL", 500);
      return { url: data.url, size: Number(data.size) };
    },
    async trashFile(fileId) {
      const { status, data } = await client.requestJson(`/api/files/${enc(fileId)}?trash_only=1`, { method: "DELETE" });
      if (status >= 400 && status !== 404) throw new DriveApiError(String(data?.error ?? `HTTP ${status}`), status);
    },
    async trashFolder(folderId) {
      const { status, data } = await client.requestJson(`/api/folders/${enc(folderId)}?trash_only=1`, { method: "DELETE" });
      if (status >= 400 && status !== 404) throw new DriveApiError(String(data?.error ?? `HTTP ${status}`), status);
    },
    async renameFile(fileId, name) {
      await ok(client.requestJson(`/api/files/${enc(fileId)}/rename`, { method: "PUT", body: { name } }));
    },
    async renameFolder(folderId, name) {
      await ok(client.requestJson(`/api/folders/${enc(folderId)}/rename`, { method: "PUT", body: { name } }));
    },
    async moveFile(fileId, folderId, name) {
      await ok(client.requestJson(`/api/files/${enc(fileId)}/move`, { method: "PUT", body: { folder_id: folderId, ...(name ? { name } : {}) } }));
    },
    async moveFolder(folderId, parentId, name) {
      await ok(client.requestJson(`/api/folders/${enc(folderId)}/move`, { method: "PUT", body: { parent_id: parentId, ...(name ? { name } : {}) } }));
    },
    async createFolder(workspaceId, parentId, name) {
      const data = await ok(client.requestJson("/api/folders", { method: "POST", body: { workspace_id: workspaceId, parent_id: parentId, name } }));
      const id = data.folder?.id ?? data.id;
      if (typeof id !== "string") throw new DriveApiError("folder not created", 500);
      return id;
    },
    async upload(localPath, workspaceId, folderId, fileId, expectedVersion) {
      const r = await client.uploadFile(localPath, workspaceId, folderId, "auto", fileId, undefined, { expectedVersion });
      return {
        id: r.fileId,
        name: r.name,
        size_bytes: r.sourceStat?.size ?? 0,
        current_version: r.version ?? 1,
        updated_at: r.updatedAt ?? Math.floor(Date.now() / 1000),
      };
    },
    currentUserId: () => client.getCurrentUserId(),
  };
}
