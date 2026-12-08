// Album > Albums: the albums the member can see as 4-column covers with a kind
// badge, kind chips (All, Galleries, Trips, Stories, Boards; `?kind=` in the
// URL) and New album for roles that may create folders. Ported in spirit from
// apps/web/src/pages/album/albums.tsx.
import { useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { Clapperboard, Heart, Images, Lock, Plus, ScanLine, Sparkles } from "lucide-react";
import { FilePreviewImage } from "@/components/files/FilePreviewImage";
import { KindBadge } from "@/components/album/KindBadge";
import { FormerMembersSection } from "@/components/album/FormerMembersSection";
import { NewAlbumDialog } from "@/components/album/NewAlbumDialog";
import { useAlbums } from "@/lib/use-albums";
import { usePermissions } from "@/lib/use-permissions";
import { ALBUM_LAYOUTS, layoutOf, type AlbumLayout } from "@/lib/album-layout";
import type { AlbumSummary } from "@/lib/album-api";
import { useT } from "@/lib/i18n";
import type { MessageKey } from "../../../i18n/keys";

type Tab = "all" | "shared" | "mine";
const TABS: { id: Tab; labelKey: MessageKey }[] = [
  { id: "all", labelKey: "common.label.all" },
  { id: "shared", labelKey: "vault.label.sharedWithMe" },
  { id: "mine", labelKey: "album.label.onlyMe" },
];
/** Workspace roles that may take over albums from people who left. */
const ADMIN_ROLES = new Set(["role_owner", "role_admin"]);
const SMART = [
  { filter: "favourites", labelKey: "common.label.favourites", icon: Heart },
  { filter: "videos", labelKey: "common.label.videos", icon: Clapperboard },
  { filter: "live", labelKey: "album.label.live", icon: Sparkles },
  { filter: "screenshots", labelKey: "album.label.screenshots", icon: ScanLine },
] as const satisfies readonly { filter: string; labelKey: MessageKey; icon: unknown }[];

const isOnlyMine = (a: AlbumSummary) => a.access === "owner" && !a.is_shared;
function filterAlbums(albums: AlbumSummary[], tab: Tab): AlbumSummary[] {
  if (tab === "shared") return albums.filter((a) => a.access !== "owner");
  if (tab === "mine") return albums.filter(isOnlyMine);
  return albums;
}

const CHIP_KEY: Record<AlbumLayout, MessageKey> = {
  gallery: "album.label.kindsGalleries",
  trip: "album.label.kindsTrips",
  story: "album.label.kindsStories",
  board: "album.label.kindsBoards",
};

/** `?kind=` to a kind, or null (All) for a missing or unknown value. */
function kindFromParam(v: string | null): AlbumLayout | null {
  return (ALBUM_LAYOUTS as readonly string[]).includes(v ?? "") ? (v as AlbumLayout) : null;
}

function AlbumCard({ album }: { album: AlbumSummary }) {
  const t = useT();
  const priv = album.access === "owner" && !album.is_shared;
  const shared = album.access !== "owner" || album.is_shared;
  const empty = <div className="flex size-full items-center justify-center"><Images size={32} className="text-[var(--color-text-muted)]" aria-hidden="true" /></div>;
  return (
    <Link
      to={`/album/${encodeURIComponent(album.id)}`}
      data-album={album.id}
      className="group flex flex-col gap-[7px] rounded-xl focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-[var(--color-primary)]"
    >
      <div className="relative aspect-[4/3] overflow-hidden rounded-xl bg-[var(--color-bg-secondary)]">
        <KindBadge layout={album.layout} className="absolute start-2 top-2 z-10" />
        {album.cover ? (
          <FilePreviewImage fileId={album.cover.file_id} fileName="cover.jpg" size={512} className="size-full object-cover" fallback={empty} />
        ) : empty}
      </div>
      <span className="truncate text-sm font-semibold" dir="auto">{album.title}</span>
      <span className="-mt-1 flex flex-wrap items-center gap-x-2 text-xs text-[var(--color-text-secondary)] tabular-nums">
        <span>{t("personas.label.photoCount", { count: album.count })}</span>
        {priv && <span className="inline-flex items-center gap-1" data-tag="private"><Lock size={11} aria-hidden="true" />{t("album.label.onlyYouSeeThisAlbum")}</span>}
        {shared && <span data-tag="shared">· {t("common.label.shared")}</span>}
      </span>
    </Link>
  );
}

export function AlbumsTab() {
  const t = useT();
  const navigate = useNavigate();
  const albums = useAlbums();
  const { can, roleId } = usePermissions();
  const [tab, setTab] = useState<Tab>("all");
  const [creating, setCreating] = useState(false);
  const [params, setParams] = useSearchParams();
  const kind = kindFromParam(params.get("kind"));
  const setKind = (k: AlbumLayout | null) => {
    const next = new URLSearchParams(params);
    if (k) next.set("kind", k); else next.delete("kind");
    setParams(next, { replace: true });
  };

  const all = albums.data ?? [];
  const inTab = filterAlbums(all, tab);
  const shown = kind ? inTab.filter((a) => layoutOf(a) === kind) : inTab;
  const count = (k: AlbumLayout | null) => (k ? inTab.filter((a) => layoutOf(a) === k).length : inTab.length);
  // An empty kind chip carries its own New album in the empty state: the header's steps aside so there is one.
  const emptyKind = !!kind && !!albums.data && !albums.isError && shown.length === 0;

  return (
    <div className="flex flex-col gap-4 px-7 py-5">
      <div className="flex items-end justify-between gap-4">
        <div className="flex flex-col gap-0.5">
          <h1 className="m-0 text-2xl font-semibold">{t("album.label.albums")}</h1>
          <span className="min-h-[18px] text-[13px] text-[var(--color-text-secondary)] tabular-nums">
            {albums.data ? t("album.label.countAlbums", { count: all.length }) : ""}
          </span>
        </div>
        {can("create_folders") && !emptyKind && (
          <button
            type="button"
            data-new-album
            onClick={() => setCreating(true)}
            className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-[var(--color-primary)] px-3.5 text-[13.5px] font-semibold text-white hover:bg-[var(--color-primary-hover)]"
          >
            <Plus size={14} strokeWidth={2.6} aria-hidden="true" />
            {t("album.action.newAlbum")}
          </button>
        )}
      </div>

      <section aria-labelledby="album-made-for-you" className="flex flex-col gap-2">
        <h2 id="album-made-for-you" className="m-0 text-sm font-semibold">{t("album.heading.madeForYou")}</h2>
        <div className="grid grid-cols-4 gap-3">
          {SMART.map((x) => (
            <Link
              key={x.filter}
              to={`/album/photos?filter=${x.filter}`}
              data-smart={x.filter}
              className="flex items-center gap-3 rounded-xl border p-2.5 text-sm font-semibold transition-colors hover:bg-[var(--color-bg-secondary)] focus-visible:outline-2 focus-visible:outline-[var(--color-primary)]"
              style={{ borderColor: "var(--color-border)" }}
            >
              <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-[var(--color-bg-secondary)]"><x.icon size={18} aria-hidden="true" /></span>
              <span className="truncate">{t(x.labelKey)}</span>
            </Link>
          ))}
        </div>
      </section>

      {roleId && ADMIN_ROLES.has(roleId) && <FormerMembersSection />}

      <div role="tablist" aria-label={t("album.label.albums")} className="flex gap-1 overflow-x-auto">
        {TABS.map((x) => (
          <button
            key={x.id}
            type="button"
            role="tab"
            aria-selected={tab === x.id}
            data-album-tab={x.id}
            onClick={() => setTab(x.id)}
            className={`h-8 shrink-0 rounded-lg px-3 text-[13px] font-medium transition-colors focus-visible:outline-2 focus-visible:outline-[var(--color-primary)] ${
              tab === x.id ? "bg-[var(--color-primary)]/10 text-[var(--color-primary-text)]" : "text-[var(--color-text-secondary)] hover:bg-[var(--color-bg-secondary)]"
            }`}
          >
            {t(x.labelKey)}
          </button>
        ))}
      </div>

      <div role="group" aria-label={t("album.label.albumKind")} className="flex gap-1.5 overflow-x-auto">
        {([null, ...ALBUM_LAYOUTS] as (AlbumLayout | null)[]).map((k) => {
          const on = kind === k;
          return (
            <button
              key={k ?? "all"}
              type="button"
              aria-pressed={on}
              data-kind-chip={k ?? "all"}
              onClick={() => setKind(k)}
              className={`inline-flex h-[30px] shrink-0 items-center gap-1.5 rounded-full px-3 text-[13px] font-medium transition-colors focus-visible:outline-2 focus-visible:outline-[var(--color-primary)] ${
                on
                  ? "bg-[var(--color-text)] text-[var(--color-bg)]"
                  : "text-[var(--color-text-secondary)] ring-1 ring-inset ring-[var(--color-border)] hover:bg-[var(--color-bg-secondary)]"
              }`}
            >
              {t(k ? CHIP_KEY[k] : "common.label.all")}
              <span className="text-xs opacity-60 tabular-nums">{count(k)}</span>
            </button>
          );
        })}
      </div>

      {albums.isLoading ? (
        <div className="grid grid-cols-4 gap-x-4 gap-y-5" aria-busy="true">
          {Array.from({ length: 4 }, (_, i) => <div key={i} className="aspect-[4/3] rounded-xl bg-[var(--color-bg-secondary)]" />)}
        </div>
      ) : albums.isError ? (
        <p data-albums-error role="alert" className="m-0 py-20 text-center text-sm text-[var(--color-text-secondary)]">{t("common.error.somethingWentWrongOnOurSide")}</p>
      ) : shown.length === 0 ? (
        <div className="flex flex-col items-center gap-3 py-20 text-center">
          <Images size={32} className="text-[var(--color-text-muted)]" aria-hidden="true" />
          <p className="m-0 text-sm text-[var(--color-text-secondary)]">{kind ? t("album.empty.noAlbumsOfKind", { kind }) : t("album.empty.noAlbumsYet")}</p>
          {kind && can("create_folders") && (
            <button
              type="button"
              data-empty-new-album
              onClick={() => setCreating(true)}
              className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-[var(--color-primary)] px-3.5 text-[13.5px] font-semibold text-white hover:bg-[var(--color-primary-hover)]"
            >
              <Plus size={14} strokeWidth={2.6} aria-hidden="true" />
              {t("album.action.newAlbum")}
            </button>
          )}
        </div>
      ) : (
        <div className="grid grid-cols-4 gap-x-4 gap-y-5" data-album-grid>
          {shown.map((a) => <AlbumCard key={a.id} album={a} />)}
        </div>
      )}

      {creating && (
        <NewAlbumDialog
          onClose={() => setCreating(false)}
          onCreated={(album) => navigate(`/album/${encodeURIComponent(album.id)}`)}
        />
      )}
    </div>
  );
}
