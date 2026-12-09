// /album and every page under it: the Album tab bar (Albums, Photos, People,
// Places, Archive) over the tab's page. Ported in spirit from
// apps/web/src/pages/album/layout.tsx.
//
// Album that is not open here (switch off, encrypted workspace, no
// access_album) says so rather than rendering pages whose every request would
// 404; while the workspace and permissions load it shows a quiet loading state.
// A workspace switch on /album/:id (or a trip) leaves for the list: that page
// belonged to the workspace just left, and nothing is rendered for it under
// the new one.
import { useEffect, useRef } from "react";
import { Link, Route, Routes, Outlet, useLocation, useNavigate } from "react-router-dom";
import { Images } from "lucide-react";
import { useT } from "@/lib/i18n";
import { useWorkspace } from "@/lib/workspace-context";
import { useAlbumStatus } from "@/lib/use-album-enabled";
import { ALBUM_TABS, activeAlbumTab } from "./tabs";
import { AlbumsTab } from "./AlbumsTab";
import { PhotosTab } from "./PhotosTab";
import { MemoriesSettingsPage } from "./MemoriesSettingsPage";
import { PeopleTab } from "./PeopleTab";
import { PlacesTab } from "./PlacesTab";
import { PlaceTripPage } from "./PlaceTripPage";
import { PlaceSearchPage } from "./PlaceSearchPage";
import { ArchiveTab } from "./ArchiveTab";
import { AlbumPage } from "./AlbumPage";

/** The element for `/album/*`: the layout around the tab routes. */
export function AlbumRoutes() {
  return (
    <Routes>
      <Route element={<AlbumLayout />}>
        <Route index element={<AlbumsTab />} />
        <Route path="photos" element={<PhotosTab />} />
        <Route path="photos/memories" element={<MemoriesSettingsPage />} />
        <Route path="people" element={<PeopleTab />} />
        <Route path="places" element={<PlacesTab />} />
        <Route path="places/:tripId" element={<PlaceTripPage />} />
        <Route path="search/place/:key" element={<PlaceSearchPage />} />
        <Route path="archive" element={<ArchiveTab />} />
        <Route path=":id" element={<AlbumPage />} />
      </Route>
    </Routes>
  );
}

export function AlbumLayout() {
  const t = useT();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const { active } = useWorkspace();
  const wsId = active?.id ?? "";
  const status = useAlbumStatus();
  const activeTab = activeAlbumTab(pathname);

  const seenWs = useRef(wsId);
  const inner = pathname.replace(/\/+$/, "").split("/").length > 2 && activeTab === "/album";
  const inTrip = /^\/album\/places\/[^/]+/.test(pathname);
  const inSearchPlace = /^\/album\/search\/place\/[^/]+/.test(pathname);
  const switched = seenWs.current !== "" && seenWs.current !== wsId && (inner || inTrip || inSearchPlace);
  useEffect(() => {
    seenWs.current = wsId;
    if (switched) navigate(inTrip ? "/album/places" : inSearchPlace ? "/album/photos" : "/album", { replace: true });
  }, [wsId, switched, inTrip, inSearchPlace, navigate]);

  if (status === "loading") return <div className="p-6" aria-busy="true" data-album-loading />;
  if (status === "off") {
    return (
      <div className="flex flex-col items-center gap-3 py-24 text-center">
        <Images size={32} className="text-[var(--color-text-muted)]" aria-hidden="true" />
        <p className="text-sm text-[var(--color-text-secondary)]">{t("album.empty.albumIsNotAvailableInThisWorkspace")}</p>
      </div>
    );
  }
  return (
    <div className="flex min-h-full flex-col">
      <nav
        data-album-tabs
        aria-label={t("album.label.album")}
        className="sticky top-0 z-20 flex h-12 shrink-0 items-stretch gap-1 overflow-x-auto border-b bg-[var(--color-bg)] px-4"
        style={{ borderColor: "var(--color-border)" }}
      >
        {ALBUM_TABS.map((tab) => {
          const on = activeTab === tab.to;
          return (
            <Link
              key={tab.to}
              to={tab.to}
              aria-current={on ? "page" : undefined}
              className={`relative flex items-center whitespace-nowrap rounded-md px-3 text-sm transition-colors after:absolute after:inset-x-2 after:bottom-0 after:h-0.5 after:rounded-t-full ${
                on
                  ? "font-semibold text-[var(--color-text)] after:bg-[var(--color-primary)]"
                  : "font-medium text-[var(--color-text-secondary)] after:bg-transparent hover:text-[var(--color-text)]"
              }`}
            >
              {t(tab.labelKey)}
            </Link>
          );
        })}
      </nav>
      <div className="min-h-0 flex-1">{switched ? null : <Outlet />}</div>
    </div>
  );
}
