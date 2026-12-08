// The member's favourite files in one workspace: loaded once, then set or
// toggled through /api/favourites. Shared by the Files browser and the Album
// feeds so both read and write the same way. Writes reject when the request
// fails (the caller decides what to say); the local set only changes on success.
import { useCallback, useEffect, useState } from "react";
import { api } from "@/lib/api-client";

export interface Favourites {
  ids: Set<string>;
  set: (fileId: string, on: boolean) => Promise<void>;
  toggle: (fileId: string) => Promise<void>;
}

export function useFavourites(wsId: string | undefined): Favourites {
  const [ids, setIds] = useState<Set<string>>(() => new Set());

  useEffect(() => {
    if (!wsId) return;
    let live = true;
    api.get<{ ok: boolean; files?: { file_id: string }[] }>(`/api/favourites?workspace_id=${wsId}`)
      .then((res) => { if (live && res.ok && res.files) setIds(new Set(res.files.map((f) => f.file_id))); })
      .catch(() => { /* optional feature */ });
    return () => { live = false; };
  }, [wsId]);

  const set = useCallback(async (fileId: string, on: boolean) => {
    if (!wsId) return;
    if (on) await api.post("/api/favourites", { file_id: fileId, workspace_id: wsId });
    else await api.delete(`/api/favourites?workspace_id=${wsId}&file_id=${fileId}`);
    setIds((prev) => { const next = new Set(prev); if (on) next.add(fileId); else next.delete(fileId); return next; });
  }, [wsId]);

  const toggle = useCallback((fileId: string) => set(fileId, !ids.has(fileId)), [set, ids]);
  return { ids, set, toggle };
}
