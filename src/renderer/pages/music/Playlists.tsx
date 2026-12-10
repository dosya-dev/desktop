/**
 * Music > Playlists: the playlists the member can see under All / Shared with
 * me / Only me (the same rules as web), as a grid of cards, and a New
 * playlist button. Ported from apps/web/src/pages/music/playlists.tsx.
 */
import { useState } from "react";
import { ListMusic, Plus } from "lucide-react";
import { CARD_GRID, ListCard, isOnlyMine } from "@/components/music/ListCard";
import { BTN_PRIMARY, CardSkeletons, MusicEmpty, PAGE } from "@/components/music/ui";
import { MusicEmptyLibrary, useMusicLibraryEmpty } from "@/components/music/MusicIntro";
import { ErrorState } from "@/components/ErrorState";
import { useT } from "@/lib/i18n";
import type { MusicList } from "@/lib/music-api";
import { useMusicLists } from "@/lib/use-music";
import { useMusicUi } from "@/stores/music-ui";
import type { MessageKey } from "../../../i18n/keys";

export type PlaylistsTab = "all" | "shared" | "mine";

const TABS: { id: PlaylistsTab; labelKey: MessageKey }[] = [
  { id: "all", labelKey: "common.label.all" },
  { id: "shared", labelKey: "vault.label.sharedWithMe" },
  { id: "mine", labelKey: "album.label.onlyMe" },
];

function filterLists(lists: MusicList[], tab: PlaylistsTab): MusicList[] {
  if (tab === "shared") return lists.filter((l) => l.access !== "owner");
  if (tab === "mine") return lists.filter(isOnlyMine);
  return lists;
}

export function PlaylistsPage() {
  const t = useT();
  const lists = useMusicLists("playlist");
  const libraryEmpty = useMusicLibraryEmpty();
  const [tab, setTab] = useState<PlaylistsTab>("all");
  const all = lists.data ?? [];
  const shown = filterLists(all, tab);

  return (
    <div className={PAGE} data-music-page="playlists">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div className="flex flex-col gap-1">
          <h1 className="text-[34px] font-bold tracking-tight">{t("music.label.playlists")}</h1>
          <p className="min-h-5 text-sm text-[var(--color-text-secondary)] tabular-nums">
            {lists.data ? t("music.label.countPlaylists", { count: all.length }) : ""}
          </p>
        </div>
        <button type="button" className={BTN_PRIMARY} onClick={() => useMusicUi.getState().openNewPlaylist()} data-testid="new-playlist">
          <Plus className="size-4" aria-hidden="true" /> {t("music.action.newPlaylist")}
        </button>
      </header>

      {/* Filter buttons, not tabs: they narrow one grid rather than switch panels. */}
      <div role="group" aria-label={t("music.label.playlists")} className="flex gap-1 overflow-x-auto">
        {TABS.map((x) => (
          <button
            key={x.id}
            type="button"
            aria-pressed={tab === x.id}
            data-tab={x.id}
            onClick={() => setTab(x.id)}
            className={`h-8 shrink-0 rounded-full px-3.5 text-sm transition-colors focus-visible:outline-2 focus-visible:outline-[var(--color-primary)] ${
              tab === x.id ? "bg-[var(--color-text)] text-[var(--color-bg)]" : "text-[var(--color-text-secondary)] hover:bg-[var(--color-bg-secondary)]"
            }`}
          >
            {t(x.labelKey)}
          </button>
        ))}
      </div>

      {lists.isLoading ? (
        <CardSkeletons />
      ) : lists.isError && !lists.data ? (
        <ErrorState testId="playlists-error" icon={ListMusic} cards="rows" title={t("music.error.couldNotLoadYourPlaylists")} description={t("music.error.yourPlaylistsAreStillHere")} error={lists.error} onRetry={() => { void lists.refetch(); }} retrying={lists.isFetching} />
      ) : all.length === 0 && libraryEmpty ? (
        <MusicEmptyLibrary />
      ) : shown.length === 0 ? (
        <MusicEmpty
          icon={ListMusic}
          title={t("music.empty.noPlaylistsYet")}
          description={tab === "all" ? t("music.description.noPlaylistsYet") : undefined}
          primary={tab === "all" ? { label: t("music.action.newPlaylist"), icon: Plus, onClick: () => useMusicUi.getState().openNewPlaylist() } : undefined}
        />
      ) : (
        <div className={CARD_GRID} data-testid="playlist-grid">
          {shown.map((l) => <ListCard key={l.id} list={l} />)}
        </div>
      )}
    </div>
  );
}
