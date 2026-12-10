/**
 * Music > Albums: "Your albums" (the music albums the member made or was
 * given) above "From your song tags" (the albums the song tags describe,
 * 100 at a time with "Load more"). Ported from apps/web/src/pages/music/albums.tsx.
 */
import { Disc3, Plus, Tags } from "lucide-react";
import { CARD_GRID, ListCard, TagAlbumCard } from "@/components/music/ListCard";
import { BTN_PRIMARY, CardSkeletons, LoadMore, MusicEmpty, PAGE } from "@/components/music/ui";
import { MusicEmptyLibrary, useMusicLibraryEmpty } from "@/components/music/MusicIntro";
import { ErrorState } from "@/components/ErrorState";
import { useT } from "@/lib/i18n";
import type { MusicList, TagAlbum } from "@/lib/music-api";
import { useMusicLibraryPaged, useMusicLists } from "@/lib/use-music";
import { useMusicUi } from "@/stores/music-ui";

export function AlbumsPage() {
  const t = useT();
  const mine = useMusicLists("album");
  const tags = useMusicLibraryPaged({ view: "albums" });
  const lists: MusicList[] = mine.data ?? [];
  const tagAlbums = tags.items as TagAlbum[];
  const libraryEmpty = useMusicLibraryEmpty();

  return (
    <div className={`${PAGE} !gap-8`} data-music-page="albums">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <h1 className="text-[34px] font-bold tracking-tight">{t("music.label.albums")}</h1>
        <button type="button" className={BTN_PRIMARY} onClick={() => useMusicUi.getState().openNewAlbum()} data-testid="new-album">
          <Plus className="size-4" aria-hidden="true" /> {t("music.action.newAlbum")}
        </button>
      </header>

      {/* No songs and no albums: one pointer back to the intro, not two empty sections. */}
      {libraryEmpty && !mine.isLoading && !mine.isError && lists.length === 0 ? <MusicEmptyLibrary /> : (
        <>
          <section className="flex flex-col gap-4" aria-labelledby="your-albums" data-section="your-albums">
            <h2 id="your-albums" className="text-lg font-semibold">{t("music.heading.yourAlbums")}</h2>
            {mine.isLoading ? (
              <CardSkeletons />
            ) : mine.isError && !mine.data ? (
              <ErrorState testId="albums-error" icon={Disc3} cards="rows" title={t("music.error.couldNotLoadAlbums")} error={mine.error} onRetry={() => { void mine.refetch(); }} retrying={mine.isFetching} />
            ) : lists.length === 0 ? (
              <MusicEmpty icon={Disc3} title={t("music.empty.noAlbumsYet")} description={t("music.description.noAlbumsYet")} primary={{ label: t("music.action.newAlbum"), icon: Plus, onClick: () => useMusicUi.getState().openNewAlbum() }} />
            ) : (
              <div className={CARD_GRID} data-testid="album-grid">{lists.map((l) => <ListCard key={l.id} list={l} />)}</div>
            )}
          </section>

          <section className="flex flex-col gap-4" aria-labelledby="tag-albums" data-section="tag-albums">
            <h2 id="tag-albums" className="text-lg font-semibold">{t("music.heading.fromYourSongTags")}</h2>
            {tags.isLoading ? (
              <CardSkeletons />
            ) : tags.isError ? (
              <ErrorState compact inline icon={Tags} cards="rows" title={t("music.error.couldNotLoadAlbumsFromYourSongTags")} testId="tag-albums-error" error={tags.error} onRetry={tags.retry} retrying={tags.retrying} />
            ) : tagAlbums.length === 0 ? (
              <MusicEmpty size="inline" icon={Tags} title={t("music.description.noAlbumsInYourSongTags")} />
            ) : (
              <div className={CARD_GRID} data-testid="tag-album-grid">{tagAlbums.map((a) => <TagAlbumCard key={a.key} album={a} />)}</div>
            )}
            <LoadMore hasMore={tags.hasMore} failed={tags.loadMoreFailed} loading={tags.loadingMore} onClick={tags.loadMore} testId="more-tag-albums" />
          </section>
        </>
      )}
    </div>
  );
}
