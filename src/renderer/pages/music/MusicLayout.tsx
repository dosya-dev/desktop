/**
 * /music and every page under it, through <Outlet />, under a tab bar (Listen
 * now, Playlists, Albums, Artists, Songs, On this Mac with the size kept on
 * this Mac): the sidebar has one Music row under Files, so the tabs are the
 * navigation inside Music, like Album's. The player bar lives in AppShell, so
 * music keeps playing from page to page and outside Music too.
 *
 * Music that is not open here (switch off, an encrypted workspace, a role
 * without access_music) says so rather than rendering pages whose every
 * request would 404. The same goes for a 404 music_not_enabled from any Music
 * read while a page is open (an admin switched Music off, a role lost
 * access_music): the route turns into the off state, the pages unmount, their
 * failed reads are dropped (so nothing retries in a loop) and the player
 * stops. Coming back to Music later asks the server afresh.
 *
 * The intro (components/music/MusicIntro, the Vault intro's sibling) shows in
 * place of the tabs on the way in (/music, /music/listen) until its Listen now
 * is pressed once in this workspace on this device (lib/music-intro-seen.ts),
 * whatever the library holds. A deep link to another Music page opens it;
 * `?intro=1` (the empty tabs' Get started) opens the intro on purpose.
 *
 * The New playlist and New album dialogs live here too, opened from any page
 * through stores/music-ui.ts; a new list opens straight away.
 */
import { Suspense, useEffect, useState } from "react";
import { Link, Outlet, useLocation, useNavigate } from "react-router-dom";
import { useQueryClient, type Query } from "@tanstack/react-query";
import { Music } from "lucide-react";
import { ListFormDialog } from "@/components/music/ListFormDialog";
import { MusicIntro } from "@/components/music/MusicIntro";
import { MusicEmpty } from "@/components/music/ui";
import { useT } from "@/lib/i18n";
import { formatBytes } from "@/lib/format";
import { isMusicNotEnabled } from "@/lib/music-api";
import { useMusicIntroSeen } from "@/lib/music-intro-seen";
import { MUSIC_QUERY_ROOT } from "@/lib/use-music";
import { useMusicState } from "@/lib/use-music-enabled";
import { useMusicKeptBytes } from "@/lib/use-music-kept";
import { useWorkspace } from "@/lib/workspace-context";
import { useMusicPlayer } from "@/stores/music-player";
import { useMusicUi } from "@/stores/music-ui";
import { MUSIC_TABS, activeMusicTab } from "./tabs";

/** Whether this location is the way into Music (where the intro may show). */
export function isMusicEntry(pathname: string): boolean {
  const p = pathname.replace(/\/+$/, "");
  return p === "/music" || p === "/music/listen";
}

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
  const { pathname, search } = useLocation();
  const [introSeen, markIntroSeen] = useMusicIntroSeen(ws);
  const keptBytes = useMusicKeptBytes(state === "on" && !refused);
  const activeTab = activeMusicTab(pathname);
  const newPlaylist = useMusicUi((s) => s.newPlaylistOpen);
  const newAlbum = useMusicUi((s) => s.newAlbumOpen);
  // Leaving Music closes a create dialog, so it never pops up again on the next visit.
  useEffect(() => () => { useMusicUi.getState().closeNewPlaylist(); useMusicUi.getState().closeNewAlbum(); }, []);

  const entry = isMusicEntry(pathname);
  const askedIntro = entry && new URLSearchParams(search).get("intro") === "1";

  if (state === "loading") return <div className="p-6" aria-busy="true" data-music-loading />;
  if (state === "off" || refused) {
    return (
      <div data-music-off>
        <MusicEmpty icon={Music} title={t("music.empty.musicIsNotAvailableInThisWorkspace")} />
      </div>
    );
  }
  if (ws && entry && (askedIntro || !introSeen)) {
    // Listen now is the one way on: it counts as seen and lands on Listen now.
    const listenNow = () => {
      markIntroSeen();
      navigate("/music/listen", { replace: true });
    };
    return <MusicIntro key={ws} workspaceId={ws} onListenNow={listenNow} />;
  }
  return (
    <div data-music-layout className="flex min-h-full flex-col">
      <nav
        data-music-tabs
        aria-label={t("music.label.music")}
        className="sticky top-0 z-20 flex h-12 shrink-0 items-stretch gap-1 overflow-x-auto border-b bg-[var(--color-bg)] px-4"
        style={{ borderColor: "var(--color-border)" }}
      >
        {MUSIC_TABS.map((tab) => {
          const on = activeTab === tab.id;
          return (
            <Link
              key={tab.id}
              to={tab.to}
              data-testid={`music-tab-${tab.id}`}
              aria-current={on ? "page" : undefined}
              className={`relative flex items-center gap-1.5 whitespace-nowrap rounded-md px-3 text-sm transition-colors after:absolute after:inset-x-2 after:bottom-0 after:h-0.5 after:rounded-t-full ${
                on
                  ? "font-semibold text-[var(--color-text)] after:bg-[var(--color-primary)]"
                  : "font-medium text-[var(--color-text-secondary)] after:bg-transparent hover:text-[var(--color-text)]"
              }`}
            >
              {t(tab.labelKey)}
              {tab.id === "offline" && keptBytes !== null && keptBytes > 0 && (
                <span className="text-[11px] font-semibold text-[var(--color-primary-text)] tabular-nums" data-testid="music-kept-size">
                  {formatBytes(keptBytes)}
                </span>
              )}
            </Link>
          );
        })}
      </nav>
      {/* The pages are lazy chunks: only this pane waits for one, never the sidebar or the player. */}
      <div className="min-h-0 flex-1">
        <Suspense fallback={null}>
          <Outlet />
        </Suspense>
      </div>
      {newPlaylist && (
        <ListFormDialog kind="playlist" onClose={() => useMusicUi.getState().closeNewPlaylist()} onCreated={(l) => navigate(`/music/lists/${l.id}`)} />
      )}
      {newAlbum && (
        <ListFormDialog kind="album" onClose={() => useMusicUi.getState().closeNewAlbum()} onCreated={(l) => navigate(`/music/lists/${l.id}`)} />
      )}
    </div>
  );
}
