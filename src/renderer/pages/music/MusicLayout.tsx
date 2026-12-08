/**
 * /music and every page under it, through <Outlet />. The sidebar's Music
 * section is the navigation; the player bar lives in AppShell, so music keeps
 * playing from page to page and outside Music too.
 *
 * Music that is not open here (switch off, an encrypted workspace, a role
 * without access_music) says so rather than rendering pages whose every
 * request would 404. The same goes for a 404 music_not_enabled from any Music
 * read while a page is open (an admin switched Music off, a role lost
 * access_music): the route turns into the off state, the pages unmount, their
 * failed reads are dropped (so nothing retries in a loop) and the player
 * stops. Coming back to Music later asks the server afresh.
 *
 * The New playlist and New album dialogs live here too, opened from any page
 * through stores/music-ui.ts; a new list opens straight away.
 */
import { Suspense, useEffect, useState } from "react";
import { Outlet, useNavigate } from "react-router-dom";
import { useQueryClient, type Query } from "@tanstack/react-query";
import { Music } from "lucide-react";
import { ListFormDialog } from "@/components/music/ListFormDialog";
import { MusicEmpty } from "@/components/music/ui";
import { useT } from "@/lib/i18n";
import { isMusicNotEnabled } from "@/lib/music-api";
import { MUSIC_QUERY_ROOT } from "@/lib/use-music";
import { useMusicState } from "@/lib/use-music-enabled";
import { useWorkspace } from "@/lib/workspace-context";
import { useMusicPlayer } from "@/stores/music-player";
import { useMusicUi } from "@/stores/music-ui";

/** A Music read for workspace `ws` that the server refused with 404 music_not_enabled (on any attempt, retries included). */
function refusedAsOff(query: Query, ws: string): boolean {
  const [root, key] = query.queryKey as unknown[];
  if (root !== MUSIC_QUERY_ROOT || key !== ws) return false;
  return isMusicNotEnabled(query.state.error) || isMusicNotEnabled(query.state.fetchFailureReason);
}

/** True once any Music read for the active workspace came back 404 music_not_enabled. */
function useMusicRefused(ws: string): boolean {
  const qc = useQueryClient();
  const [refusedFor, setRefusedFor] = useState<string | null>(null);
  useEffect(() => {
    if (!ws) return;
    const cache = qc.getQueryCache();
    if (cache.getAll().some((q) => refusedAsOff(q, ws))) setRefusedFor(ws);
    return cache.subscribe((event) => {
      if (event.type === "updated" && refusedAsOff(event.query, ws)) setRefusedFor(ws);
    });
  }, [qc, ws]);
  const refused = !!ws && refusedFor === ws;

  useEffect(() => {
    if (!refused) return;
    // Drop the refused reads (and stop their retries), so the next visit asks again.
    void qc.cancelQueries({ queryKey: [MUSIC_QUERY_ROOT, ws] });
    qc.removeQueries({ queryKey: [MUSIC_QUERY_ROOT, ws] });
    // Everything the player holds is Music, which is now closed to this member.
    if (useMusicPlayer.getState().queue.length > 0) useMusicPlayer.getState().clear();
  }, [refused, qc, ws]);

  return refused;
}

export function MusicLayout() {
  const t = useT();
  const state = useMusicState();
  const ws = useWorkspace().active?.id ?? "";
  const refused = useMusicRefused(ws);
  const navigate = useNavigate();
  const newPlaylist = useMusicUi((s) => s.newPlaylistOpen);
  const newAlbum = useMusicUi((s) => s.newAlbumOpen);
  // Leaving Music closes a create dialog, so it never pops up again on the next visit.
  useEffect(() => () => { useMusicUi.getState().closeNewPlaylist(); useMusicUi.getState().closeNewAlbum(); }, []);

  if (state === "loading") return <div className="p-6" aria-busy="true" data-music-loading />;
  if (state === "off" || refused) {
    return (
      <div data-music-off>
        <MusicEmpty icon={Music} title={t("music.empty.musicIsNotAvailableInThisWorkspace")} />
      </div>
    );
  }
  return (
    <div data-music-layout className="min-h-full">
      {/* The pages are lazy chunks: only this pane waits for one, never the sidebar or the player. */}
      <Suspense fallback={null}>
        <Outlet />
      </Suspense>
      {newPlaylist && (
        <ListFormDialog kind="playlist" onClose={() => useMusicUi.getState().closeNewPlaylist()} onCreated={(l) => navigate(`/music/lists/${l.id}`)} />
      )}
      {newAlbum && (
        <ListFormDialog kind="album" onClose={() => useMusicUi.getState().closeNewAlbum()} onCreated={(l) => navigate(`/music/lists/${l.id}`)} />
      )}
    </div>
  );
}
