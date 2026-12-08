import { useState, useEffect, useMemo, useRef, useCallback, useLayoutEffect } from "react";
import { NavLink, useNavigate, useLocation, useSearchParams } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  LayoutDashboard,
  FolderOpen,
  Upload,
  Share2,
  Users,
  Settings,
  Search,
  LogOut,
  ChevronDown,
  ChevronRight,
  Check,
  Plus,
  HardDrive,
  PanelLeftClose,
  PanelLeftOpen,
  RefreshCw,
  Inbox,
  LayoutGrid,
  Layers,
  MapPin,
  Files,
  FileText,
  Video,
  Image as ImageIcon,
  Star,
  Trash2,
  EyeOff,
  Plug,
  Lock,
  ScanFace,
  Music,
  Radio,
  ListMusic,
  Disc3,
  MicVocal,
  Laptop,
  Images,
  type LucideIcon,
} from "lucide-react";
import type { Workspace } from "@dosya-dev/shared";
import { useAuth } from "@/lib/auth-context";
import { Menu } from "@/components/ui/Menu";
import { useDialog } from "@/lib/use-dialog";
import { useWorkspace } from "@/lib/workspace-context";
import { useSyncPaused, useSyncStore, useWorkspaceSyncSummaryKey } from "@/lib/sync-store";
import { syncNavBadge, workspaceSyncSummary } from "@/lib/sync-summary";
import { WorkspaceBadge } from "@/components/WorkspaceBadge";
import { useAvatarVersion, avatarUrl } from "@/lib/avatar-version";
import { api, ApiError } from "@/lib/api-client";
import { useNarrowWindow } from "@/lib/use-narrow-window";
import { useUiStore } from "@/lib/ui-store";
import { useSupportChat } from "@/lib/support-chat/store";
import { UnreadBadge } from "@/components/support-chat/UnreadBadge";
import { usePermissions } from "@/lib/use-permissions";
import { usePersonasVisible } from "@/lib/use-personas-access";
import { useMusicState } from "@/lib/use-music-enabled";
import { useMusicKeptBytes } from "@/lib/use-music-kept";
import { useAlbumEnabled } from "@/lib/use-album-enabled";
import { ipc } from "@/lib/ipc";
import { formatBytes } from "@/lib/format";
import { storagePercent as usagePercent } from "@/lib/storage-percent";
import { activeFilter, filesHref, type FilterId } from "@/lib/files-params";
import { toast } from "sonner";
import { autoDir, useAutoDir } from "@/lib/bidi-ui";
import { SwatchPicker } from "../SwatchPicker";
import { currentDir, useDir, useT } from "@/lib/i18n";
import { richText } from "@/lib/rich-text";
import type { MessageKey } from "../../../i18n/keys";

// `perm` is the page-access permission that reveals the entry. Those six
// access_* keys shipped in migration 0008 and were read by nothing anywhere -
// so a viewer with "Access Upload" off still saw Upload here and got a 403 on
// arrival. Entries with no `perm` (File requests, Groups, Sync) are not
// workspace pages governed by a page permission.

/**
 * The Files section's children.
 *
 * `filter` rows are views of the files browser and differ only by query string,
 * so they carry a FilterId rather than a path - filesHref() turns that into a
 * URL against wherever the user currently is. `route` rows are real pages that
 * happen to be about files, and belong here because that is where someone looks
 * for them, not because they share a URL.
 */
type FilesChild = {
  label: MessageKey;
  icon: LucideIcon;
  perm?: string;
  /**
   * A gate on top of the permission: "personas" rows show for a signed-in
   * user once the permissions have answered (lib/use-personas-access.ts);
   * "album" rows show when Album is on here and the role holds access_album
   * (lib/use-album-enabled.ts).
   */
  gate?: "personas" | "album";
  /** Render a separator above this row. */
  sep?: boolean;
} & ({ filter: FilterId; to?: never } | { to: string; filter?: never });

const FILES_CHILDREN: FilesChild[] = [
  { filter: "all", label: "common.label.all", icon: Files, perm: "access_files" },
  { filter: "documents", label: "common.label.documents", icon: FileText, perm: "access_files" },
  { filter: "videos", label: "files.heading.videos", icon: Video, perm: "access_files" },
  { filter: "images", label: "common.label.images", icon: ImageIcon, perm: "access_files" },
  // Personas: after Images, before Shared files (its own page, like Map and
  // File requests). Runs on each member's own devices, free on every plan.
  { to: "/personas", label: "common.label.personas", icon: ScanFace, perm: "access_files", gate: "personas" },
  // Album: right after Personas. Only where an admin switched it on, never in
  // an end-to-end encrypted workspace, and only with access_album.
  { to: "/album", label: "album.label.album", icon: Images, gate: "album" },
  // "Shared files" not "Shared": this is the files that HAVE a share link,
  // which is a different thing from the top-level Shared page listing the links
  // themselves. Two rows reading "Shared" on one sidebar would be a riddle.
  { filter: "shared", label: "navigation.label.sharedFiles", icon: Share2, perm: "access_files" },
  { filter: "favourites", label: "common.label.favourites", icon: Star, perm: "access_files" },
  // Ungated: groups are per-user shortcuts, not a workspace resource, so there
  // is no access_* permission that governs them.
  { to: "/groups", label: "groups.heading.groups", icon: Layers },
  { to: "/map", label: "navigation.label.map", icon: MapPin, perm: "access_files" },
  { to: "/file-requests", label: "navigation.label.fileRequests", icon: Inbox },
  // The two destructive-adjacent views sit below a rule so they read as a
  // different kind of place than the type filters above them.
  { filter: "deleted", label: "common.label.deleted", icon: Trash2, perm: "access_files", sep: true },
  { filter: "hidden", label: "common.status.hidden", icon: EyeOff, perm: "access_files" },
];

/** Routes the Files section owns - used for auto-expand and parent highlight. */
const FILES_ROUTES = ["/files", "/groups", "/map", "/file-requests", "/personas", "/album"];

/** Whether `pathname` is `route` or a page under it (/personas/:personaId). */
const underRoute = (pathname: string, route: string) => pathname === route || pathname.startsWith(`${route}/`);

/**
 * The Music section's children: each a real page under /music. `also` lists
 * the detail pages that keep a row lit (a playlist page lights Playlists).
 * "offline" (On this Mac) shows how much music is kept on this Mac.
 */
type MusicChild = { id: string; to: string; label: MessageKey; icon: LucideIcon; also?: string[] };

const MUSIC_CHILDREN: MusicChild[] = [
  { id: "listen", to: "/music/listen", label: "music.label.listenNow", icon: Radio },
  { id: "playlists", to: "/music/playlists", label: "music.label.playlists", icon: ListMusic, also: ["/music/lists"] },
  { id: "albums", to: "/music/albums", label: "music.label.albums", icon: Disc3 },
  { id: "artists", to: "/music/artists", label: "music.label.artists", icon: MicVocal },
  { id: "songs", to: "/music/songs", label: "music.label.songs", icon: Music },
  { id: "offline", to: "/music/offline", label: "music.label.onThisMac", icon: Laptop },
];

type NavEntry =
  // `label` is a catalog key, except "Vault": a product name that reads the
  // same in every language (glossary do-not-translate list).
  | { kind: "link"; to: string; icon: LucideIcon; label: MessageKey | "Vault"; perm?: string }
  | { kind: "files" }
  // Shown only while Music is on in the active workspace (useMusicState).
  | { kind: "music" };

const NAV_MAIN: NavEntry[] = [
  { kind: "link", to: "/dashboard", icon: LayoutDashboard, label: "common.label.dashboard", perm: "access_dashboard" },
  { kind: "files" },
  { kind: "link", to: "/upload", icon: Upload, label: "common.action.upload", perm: "access_upload" },
  { kind: "link", to: "/shared", icon: Share2, label: "common.label.shared", perm: "access_shared" },
  { kind: "music" },
  // Ungated like Groups: the Vault is a per-user surface (its own passphrase
  // and identity), not a workspace resource, so no access_* permission
  // governs it. Same reasoning as apps/web's sidebar.
  { kind: "link", to: "/vault", icon: Lock, label: "Vault" },
  { kind: "link", to: "/sync", icon: RefreshCw, label: "common.label.sync" },
];

const NAV_WORKSPACE: NavEntry[] = [
  { kind: "link", to: "/integrations", icon: Plug, label: "integrations.heading.integrations" },
  { kind: "link", to: "/team", icon: Users, label: "common.label.team", perm: "access_team" },
  { kind: "link", to: "/settings", icon: Settings, label: "common.label.settings", perm: "access_settings" },
];

const FILES_OPEN_KEY = "dosya_sidebar_files_open";
const MUSIC_OPEN_KEY = "dosya_sidebar_music_open";

// The rail animates its width over 200ms (the <aside> below). Rows centre their
// icon in the collapsed rail with explicit horizontal padding rather than
// `justify-center`: padding animates and justify-content does not, so each icon
// glides the few pixels from its expanded position to the rail's centre in step
// with the width. With `justify-center` the icon leapt to the middle of the
// still-260px rail the instant `collapsed` flipped and slid back as the rail
// shrank around it - "the icons centre first, then the menu closes". The
// collapsed padding is (36 - icon)/2: the rail is 60px and every row sits inside
// 12px of wrapper padding, so a row is 36px wide once the animation settles.
const RAIL_GLIDE = "transition-[padding] duration-200 motion-reduce:transition-none";
const RAIL_GLIDE_COLORS =
  "transition-[padding,color,background-color] duration-200 motion-reduce:transition-none";

/** Tallest the collapsed-mode Files flyout is allowed to get, in px. */
const FLYOUT_MAX_H = 380;

/**
 * Where a collapsed-rail flyout goes: beside the rail, toward the content. In
 * left-to-right that is 6px right of the row; in right-to-left the rail is on
 * the right, so the flyout's right edge sits 6px left of the row instead.
 */
type FlyoutPos = { top: number; left?: number; right?: number };
function flyoutBeside(r: DOMRect, top: number): FlyoutPos {
  return currentDir() === "rtl"
    ? { top, right: window.innerWidth - r.left + 6 } // rtl-ok: mirrored, the rail is on the right
    : { top, left: r.right + 6 };
}

export function Sidebar() {
  const ownDir = useAutoDir();
  const t = useT();
  const dir = useDir();
  const { user, logout } = useAuth();
  // Unseen live chat replies (0 when the feature is off: the store never boots).
  const chatUnread = useSupportChat((s) => s.unread);
  const navigate = useNavigate();
  const { workspaces, active, setActive } = useWorkspace();
  const { can, permissions } = usePermissions();
  const queryClient = useQueryClient();
  const [wsOpen, setWsOpen] = useState(false);
  // Collapsed (60px) has no room for the inline dropdown - inset 3 each side of
  // a 60px rail is ~36px - so the workspace button opens a fixed flyout
  // beside the rail instead, same pattern as the Files flyout below. null
  // means the inline dropdown (expanded sidebar).
  const wsBtnRef = useRef<HTMLButtonElement>(null);
  const [wsFlyout, setWsFlyout] = useState<FlyoutPos | null>(null);
  const [showCreate, setShowCreate] = useState(false);
  const [newWsName, setNewWsName] = useState("");
  const [newWsColor, setNewWsColor] = useState("#22c55e");
  /** The workspace menu was opened from the keyboard: its first item takes focus. */
  const wsByKeyboard = useRef(false);
  const closeCreate = () => { setShowCreate(false); setNewWsName(""); setNewWsColor("#22c55e"); };
  const createDialog = useDialog(closeCreate);
  // Two inputs decide this. The user's own choice, and the window being too
  // narrow to afford 260px of navigation - below that threshold a 700px window
  // would have had well under half its width left for actual content, so the
  // sidebar gives way first and the toggle is withdrawn rather than left as a
  // control that immediately undoes itself.
  // In the shared ui store, not local state: View › Show Sidebar flips it
  // from the application menu.
  const userCollapsed = useUiStore((s) => s.sidebarCollapsed);
  const toggleSidebar = useUiStore((s) => s.toggleSidebar);
  const narrow = useNarrowWindow();
  const collapsed = userCollapsed || narrow;
  const [platform, setPlatform] = useState<string>("darwin");
  const [switchingWs, setSwitchingWs] = useState<Workspace | null>(null);

  // ── Files section ──────────────────────────────────────────
  const location = useLocation();
  const [searchParams] = useSearchParams();
  const onFilesPage = location.pathname === "/files";
  const inFilesSection = FILES_ROUTES.some((r) => underRoute(location.pathname, r));
  const currentFilter = activeFilter(searchParams);

  // ── Personas row ───────────────────────────────────────────
  // For every signed-in member whose role may see files: Personas runs on
  // their own devices, so no server is asked. `can()` alone fails open while
  // the permissions load, which is right for buttons but would show the row
  // to a files-less role for a moment.
  const showPersonas = usePersonasVisible(permissions !== undefined && can("access_files"));

  const showAlbum = useAlbumEnabled();

  // Shut on first run, and remembered after that.
  //
  // Nineteen rows of navigation do not fit the ~475px this sidebar gets at the
  // default window size, so an always-open tree pushes Shared, Sync and the
  // whole Workspace group below the fold. Shut, every destination is on screen
  // at once - which is the point of the section existing. There is deliberately
  // no auto-open on arrival: re-opening the tree every time you entered /files
  // would put you back under the fold for most of the session, and would
  // override a choice the user had already made.
  const [filesOpen, setFilesOpen] = useState(
    () => localStorage.getItem(FILES_OPEN_KEY) === "1",
  );
  const toggleFiles = useCallback((next: boolean) => {
    setFilesOpen(next);
    localStorage.setItem(FILES_OPEN_KEY, next ? "1" : "0");
  }, []);

  const visibleFilesChildren = useMemo(
    () => FILES_CHILDREN.filter((c) => (!c.perm || can(c.perm)) && (c.gate !== "personas" || showPersonas) && (c.gate !== "album" || showAlbum)),
    [can, showPersonas, showAlbum],
  );

  // Collapsed (60px) has no room for a tree, so the Files icon opens a flyout
  // instead. Positioned fixed from the row's measured rect: the sidebar's inner
  // wrapper is overflow-hidden, which would clip an absolutely-positioned panel.
  const filesRowRef = useRef<HTMLButtonElement>(null);
  const [flyout, setFlyout] = useState<FlyoutPos | null>(null);
  const openFlyout = () => {
    const r = filesRowRef.current?.getBoundingClientRect();
    if (!r) return;
    // Eleven rows is taller than the gap between this row and the bottom of a
    // minimum-height window, so pull the panel up rather than let it run off
    // the screen. It scrolls if even that isn't enough.
    const top = Math.max(8, Math.min(r.top, window.innerHeight - FLYOUT_MAX_H - 8));
    setFlyout(flyoutBeside(r, top));
  };
  // Any navigation, or leaving collapsed mode, dismisses it.
  useEffect(() => { setFlyout(null); }, [location.pathname, location.search]);
  useEffect(() => { if (!collapsed) setFlyout(null); }, [collapsed]);
  // The workspace menu is anchored to geometry that a collapse/expand flip
  // invalidates, so the flip closes it; the next click re-measures.
  useEffect(() => { setWsOpen(false); }, [collapsed]);

  // ── Music section ──────────────────────────────────────────
  // The same mechanics as Files: shut on first run and remembered after that,
  // a chevron for the tree, and a flyout of its own in the collapsed rail.
  // Absent unless Music is on here (switch on, not encrypted, access_music);
  // while that is still loading it stays absent rather than flashing in.
  const musicOn = useMusicState() === "on";
  const keptBytes = useMusicKeptBytes(musicOn);
  const inMusicSection = underRoute(location.pathname, "/music");
  const [musicOpen, setMusicOpen] = useState(() => localStorage.getItem(MUSIC_OPEN_KEY) === "1");
  const toggleMusic = useCallback((next: boolean) => {
    setMusicOpen(next);
    localStorage.setItem(MUSIC_OPEN_KEY, next ? "1" : "0");
  }, []);
  const musicRowRef = useRef<HTMLButtonElement>(null);
  const [musicFlyout, setMusicFlyout] = useState<FlyoutPos | null>(null);
  const openMusicFlyout = () => {
    const r = musicRowRef.current?.getBoundingClientRect();
    if (!r) return;
    const top = Math.max(8, Math.min(r.top, window.innerHeight - FLYOUT_MAX_H - 8));
    setMusicFlyout(flyoutBeside(r, top));
  };
  useEffect(() => { setMusicFlyout(null); }, [location.pathname, location.search]);
  useEffect(() => { if (!collapsed) setMusicFlyout(null); }, [collapsed]);
  const musicChildActive = (c: MusicChild) =>
    underRoute(location.pathname, c.to) || (c.also ?? []).some((r) => underRoute(location.pathname, r));

  // ── Sliding active pill ────────────────────────────────────
  // One indicator glides to whichever row is active instead of each row
  // switching its own background on and off, which is what makes moving
  // through the menu read as movement. Ported from apps/web's sidebar.
  //
  // Measured from the DOM rather than computed from the nav data: rows are
  // different heights (top-level vs child), the Files tree opens and closes,
  // and permissions hide entries - all of which the layout already knows and a
  // parallel calculation would have to duplicate and keep correct.
  const navRef = useRef<HTMLElement>(null);
  const [pill, setPill] = useState<
    { top: number; height: number; left: number; width: number } | null
  >(null);

  useLayoutEffect(() => {
    const measure = () => {
      const nav = navRef.current;
      if (!nav) return;
      const el = nav.querySelector<HTMLElement>("[data-active]");
      if (!el) { setPill(null); return; }
      const navRect = nav.getBoundingClientRect();
      const r = el.getBoundingClientRect();
      // Horizontal bounds are measured too, not fixed insets: child rows are
      // indented under Files, so a full-width pill would sit outside the row it
      // is meant to be highlighting.
      setPill({
        top: r.top - navRect.top + nav.scrollTop,
        height: r.height,
        // Measured: physical on both sides. clientLeft is 0 in left-to-right
        // (the nav has no border); in right-to-left it is the vertical
        // scrollbar, which Chromium draws on the left.
        left: r.left - navRect.left - nav.clientLeft, // rtl-ok: pointer coordinates, measured
        width: r.width,
      });
    };
    measure();
    window.addEventListener("resize", measure);

    // The sidebar animates its own width over 200ms (collapse/expand, and the
    // automatic collapse at narrow widths). A CSS transition fires no resize
    // event, and this effect runs the instant `collapsed` flips - before the
    // animation has moved a pixel - so a single measurement captures the width
    // the sidebar is leaving, not the one it is going to.
    //
    // That left the pill at its expanded width (~200px) inside a nav that had
    // become ~36px wide. The nav is `overflow-y-auto`, and a box with one axis
    // scrollable and the other visible resolves BOTH to scrollable, so the
    // stranded pill made the navigation scroll sideways - until a route change
    // happened to re-run this effect and re-measure.
    //
    // Observing the nav fixes it at the source: the pill is re-measured
    // whenever the box it is positioned inside actually changes size, for the
    // whole length of the animation rather than once at the start.
    const observer = new ResizeObserver(measure);
    if (navRef.current) observer.observe(navRef.current);

    return () => {
      window.removeEventListener("resize", measure);
      observer.disconnect();
    };
    // filesOpen, musicOpen and collapsed change which row is active and how tall it is.
  }, [location.pathname, location.search, filesOpen, musicOpen, musicOn, collapsed, visibleFilesChildren.length]);

  /** Where a Files child row points, given where the user is standing now. */
  const childHref = (c: FilesChild) =>
    c.filter ? filesHref(searchParams, onFilesPage, c.filter) : c.to!;

  /** Whether a Files child row is the view currently on screen. */
  const childActive = (c: FilesChild) =>
    c.filter ? onFilesPage && currentFilter === c.filter : underRoute(location.pathname, c.to);

  // With the tree shut, the parent row is the only thing naming where you are,
  // and "Files" alone cannot tell Images from the trash. Name the view beside
  // it. "All" is the bare files page, so it needs no qualifier.
  const activeChild = visibleFilesChildren.find(childActive);
  const filesSuffix =
    !filesOpen && activeChild && activeChild.filter !== "all" ? t(activeChild.label) : null;

  // Sync state now comes from the single shared store (see AppShell.init).
  const syncPaused = useSyncPaused();
  // Subscribes to a primitive key, not the pairs array: `status.pairs`
  // arrives over IPC, so it is a new array identity on every tick, and a
  // selector returning it (or an object rebuilt from it) re-rendered this
  // component on every tick regardless of whether anything displayed
  // actually changed (DSK-002). This key only changes when some workspace's
  // syncing/error/paused flags actually flip.
  const syncSummaryKey = useWorkspaceSyncSummaryKey();

  /** Per-workspace sync summary: workspaceId → { syncing, error, paused, count }.
   *  Recomputed only when syncSummaryKey changes - reads the pairs directly
   *  off the store (not via a subscribing hook) because by the time this
   *  render runs, triggered by that key, the store's state is already the
   *  current one; subscribing to the array itself here would reintroduce
   *  the every-tick re-render this key exists to avoid. */
  const wsSyncMap = useMemo(
    () => workspaceSyncSummary(useSyncStore.getState().status?.pairs ?? []),
    [syncSummaryKey],
  );

  useEffect(() => {
    ipc.getPlatform().then(setPlatform);
  }, []);

  const [apiBase, setApiBase] = useState("");
  useEffect(() => {
    window.electronAPI.getApiBase().then(setApiBase);
  }, []);

  const avatarVersion = useAvatarVersion((s) => s.version);

  /**
   * The avatar's URL, or null while there is no URL worth requesting.
   *
   * `apiBase` is primed over IPC, so it is "" on the first render - and the
   * user is usually already known by then, because /api/me resolved during
   * the redirect to the dashboard. Building the URL from an empty base
   * yields the RELATIVE "/api/me/avatar?...", which resolves against
   * app://bundle, and the app: protocol handler answers any unknown path
   * with index.html so client-side routing works. An <img> handed an HTML
   * body fails to decode, SidebarAvatar latches `failed`, and the avatar is
   * initials for the rest of the session.
   *
   * ActivityPage already guards its own avatar exactly this way; this is
   * the same guard, and the reason it is not optional.
   */
  const avatarSrc =
    user?.avatar_url && apiBase ? avatarUrl(apiBase, user.id, avatarVersion) : null;

  const { data: dashData } = useQuery({
    queryKey: ["dashboard-storage", active?.id],
    queryFn: () =>
      api.get<{
        ok: boolean;
        stats: { total_bytes: number; storage_cap_bytes: number };
      }>(`/api/dashboard?workspace_id=${active?.id}`),
    enabled: !!active,
    staleTime: 60_000,
  });

  const storageUsed = dashData?.stats?.total_bytes ?? 0;
  const storageCap = dashData?.stats?.storage_cap_bytes ?? 0;
  const storage = usagePercent(storageUsed, storageCap);

  const createWsMut = useMutation({
    mutationFn: (name: string) => api.post<{ ok: boolean; workspace: { id: string; name: string; slug: string; icon_initials: string; icon_color: string; owner_id: string } }>("/api/workspaces", { name, icon_color: newWsColor }),
    onSuccess: (data) => {
      queryClient.invalidateQueries({ queryKey: ["workspaces"] });
      setActive(data.workspace as any);
      setShowCreate(false);
      setNewWsName("");
      setNewWsColor("#22c55e");
      setWsOpen(false);
      toast.success(t("navigation.label.workspaceCreated"));
    },
    onError: (err) => {
      toast.error(err instanceof ApiError ? autoDir(err.message) : t("common.error.failedToCreateWorkspace"));
    },
  });

  // Shared row treatments, so the three kinds of row (top-level link, Files
  // parent, Files child) can't drift apart on hover and active colours.
  //
  // The active row paints no background of its own: a single pill slides
  // between rows behind them (see the measuring effect above and the element
  // rendered inside <nav>). Two backgrounds would show as a flash of the old
  // one while the pill is still travelling.
  const ROW_ACTIVE = "font-medium text-[var(--color-primary-text)]";
  const ROW_IDLE = "text-[var(--color-text-secondary)] hover:bg-black/5";

  /** A Files child row, used by both the expanded tree and the collapsed flyout. */
  const renderFilesChild = (c: FilesChild) => (
    <div key={c.label}>
      {c.sep && <div className="my-1 h-px" style={{ background: "var(--color-border)" }} />}
      <button
        onClick={() => navigate(childHref(c))}
        data-testid={`nav-files-${c.filter ?? c.to!.slice(1)}`}
        data-active={childActive(c) ? "" : undefined}
        className={`relative z-10 flex w-full items-center gap-2.5 rounded-md px-2.5 py-1.5 text-xs transition-colors ${
          childActive(c) ? ROW_ACTIVE : ROW_IDLE
        }`}
      >
        <c.icon size={14} className="shrink-0" />
        <span className="flex-1 truncate text-start">{t(c.label)}</span>
      </button>
    </div>
  );

  /** A Music child row, used by both the expanded tree and the collapsed flyout. */
  const renderMusicChild = (c: MusicChild) => {
    const on = musicChildActive(c);
    return (
      <button
        key={c.id}
        type="button"
        onClick={() => navigate(c.to)}
        data-testid={`nav-music-${c.id}`}
        data-active={on ? "" : undefined}
        aria-current={on ? "page" : undefined}
        className={`relative z-10 flex w-full items-center gap-2.5 rounded-md px-2.5 py-1.5 text-xs transition-colors ${on ? ROW_ACTIVE : ROW_IDLE}`}
      >
        <c.icon size={14} className="shrink-0" />
        <span className="flex-1 truncate text-start">{t(c.label)}</span>
        {c.id === "offline" && keptBytes !== null && keptBytes > 0 && (
          <span className="shrink-0 text-[11px] font-semibold text-[var(--color-primary-text)] tabular-nums" data-testid="music-kept-size">
            {formatBytes(keptBytes)}
          </span>
        )}
      </button>
    );
  };

  const renderNavEntry = (entry: NavEntry) => {
    if (entry.kind === "music") {
      if (!musicOn) return null;
      const parentActive = inMusicSection && (collapsed || !musicOpen);
      return (
        <div key="music">
          <div
            data-active={parentActive ? "" : undefined}
            className={`relative z-10 flex items-center rounded-lg text-sm transition-colors ${parentActive ? ROW_ACTIVE : ROW_IDLE}`}
          >
            <button
              ref={musicRowRef}
              type="button"
              data-testid="nav-music"
              title={collapsed ? t("music.label.music") : undefined}
              aria-haspopup={collapsed ? "true" : undefined}
              aria-expanded={collapsed ? !!musicFlyout : undefined}
              onClick={() => {
                if (collapsed) { musicFlyout ? setMusicFlyout(null) : openMusicFlyout(); return; }
                if (!musicOpen) toggleMusic(true);
                navigate("/music/listen");
              }}
              className={`flex flex-1 items-center gap-3 rounded-lg py-2 ${collapsed ? "px-[9px]" : "px-3"} ${RAIL_GLIDE}`}
            >
              <Music size={18} className="shrink-0" />
              {!collapsed && <span className="flex-1 truncate text-start">{t("music.label.music")}</span>}
              {collapsed && <span className="sr-only">{t("music.label.music")}</span>}
            </button>
            {!collapsed && (
              <button
                type="button"
                data-testid="nav-music-toggle"
                onClick={() => toggleMusic(!musicOpen)}
                aria-expanded={musicOpen}
                aria-label={musicOpen ? t("navigation.accessibility.collapseMusic") : t("navigation.accessibility.expandMusic")}
                className="me-1 rounded p-1.5 hover:bg-black/10"
              >
                <ChevronRight size={13} className={`transition-transform ${musicOpen ? "rotate-90" : "rtl:rotate-180"}`} />
              </button>
            )}
          </div>
          {!collapsed && musicOpen && (
            <div className="ms-[18px] mt-0.5 space-y-0.5 border-s ps-2.5" style={{ borderColor: "var(--color-border)" }}>
              {MUSIC_CHILDREN.map(renderMusicChild)}
            </div>
          )}
        </div>
      );
    }
    if (entry.kind === "files") {
      if (visibleFilesChildren.length === 0) return null;
      // The child carries the highlight while the tree is open; the parent takes
      // it over when the tree is shut or the sidebar is collapsed, so "where am
      // I" is answered exactly once.
      const parentActive = inFilesSection && (collapsed || !filesOpen);
      return (
        <div key="files">
          <div
            data-active={parentActive ? "" : undefined}
            className={`relative z-10 flex items-center rounded-lg text-sm transition-colors ${parentActive ? ROW_ACTIVE : ROW_IDLE}`}
          >
            <button
              ref={filesRowRef}
              data-testid="nav-files"
              title={collapsed ? t("common.label.files") : undefined}
              onClick={() => {
                if (collapsed) { flyout ? setFlyout(null) : openFlyout(); return; }
                if (!filesOpen) toggleFiles(true);
                if (can("access_files")) navigate(filesHref(searchParams, onFilesPage, "all"));
              }}
              className={`flex flex-1 items-center gap-3 rounded-lg py-2 ${collapsed ? "px-[9px]" : "px-3"} ${RAIL_GLIDE}`}
            >
              <FolderOpen size={18} className="shrink-0" />
              {!collapsed && (
                <span className="flex-1 truncate text-start">
                  {filesSuffix
                    ? richText(t, "navigation.label.filesFilesSuffix", {}, {
                        filesSuffix: <span className="text-[var(--color-text-muted)]">{filesSuffix}</span>,
                      })
                    : t("common.label.files")}
                </span>
              )}
            </button>
            {!collapsed && (
              <button
                data-testid="nav-files-toggle"
                onClick={() => toggleFiles(!filesOpen)}
                aria-expanded={filesOpen}
                aria-label={filesOpen ? t("navigation.accessibility.collapseFiles") : t("navigation.accessibility.expandFiles")}
                className="me-1 rounded p-1.5 hover:bg-black/10"
              >
                <ChevronRight size={13} className={`transition-transform ${filesOpen ? "rotate-90" : "rtl:rotate-180"}`} />
              </button>
            )}
          </div>
          {!collapsed && filesOpen && (
            <div
              className="ms-[18px] mt-0.5 space-y-0.5 border-s ps-2.5"
              style={{ borderColor: "var(--color-border)" }}
            >
              {visibleFilesChildren.map((c) => renderFilesChild(c))}
            </div>
          )}
        </div>
      );
    }

    const { to, icon: Icon, perm } = entry;
    const label = entry.label === "Vault" ? entry.label : t(entry.label);
    if (perm && !can(perm)) return null;

    const isSyncNav = to === "/sync";
    // Use per-workspace sync status for the active workspace
    const activeWsSync = active ? wsSyncMap[active.id] : undefined;
    // A pause is a deliberate stop, not a failure (TC-055): only "error"
    // pings red; "paused" is a quiet grey dot and word.
    const navBadge = isSyncNav ? syncNavBadge(activeWsSync, syncPaused) : null;
    const showPing = navBadge === "error";
    const showPausedDot = navBadge === "paused";
    const showStartNow = navBadge === "start";
    const showRunning = navBadge === "running";
    const linkActive = location.pathname === to;
    return (
      <NavLink
        key={to}
        to={to}
        title={collapsed ? label : undefined}
        data-testid={`nav-${to.slice(1)}`}
        data-active={linkActive ? "" : undefined}
        className={`relative z-10 flex items-center gap-3 rounded-lg py-2 text-sm ${collapsed ? "px-[9px]" : "px-3"} ${RAIL_GLIDE_COLORS} ${
          linkActive ? ROW_ACTIVE : ROW_IDLE
        }`}
      >
        <span className="relative">
          <Icon size={18} />
          {showPing && (
            <span aria-hidden="true" className="absolute -inset-e-1 -top-1 flex h-2.5 w-2.5">
              {/* Three pulses to catch the eye, then the solid dot alone: a
                  ping looping forever kept the compositor awake for as long
                  as any pair stayed in error. */}
              <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-red-400 opacity-75" style={{ animationIterationCount: 3 }} />
              <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-red-500" />
            </span>
          )}
          {showPausedDot && (
            <span aria-hidden="true" className="absolute -inset-e-1 -top-1 h-2.5 w-2.5 rounded-full bg-gray-400" />
          )}
        </span>
        {!collapsed && <span className="flex-1">{label}</span>}
        {/* The collapsed rail shows only a dot: say what it means. */}
        {collapsed && <span className="sr-only">{label}</span>}
        {collapsed && showPing && <span className="sr-only">{t("common.status.error")}</span>}
        {collapsed && showPausedDot && <span className="sr-only">{t("common.status.paused")}</span>}
        {!collapsed && showPing && (
          <span className="text-[10px] font-medium text-red-500">{t("common.status.error")}</span>
        )}
        {!collapsed && showPausedDot && (
          <span className="text-[10px] font-medium text-[var(--color-text-muted)]">{t("common.status.paused")}</span>
        )}
        {!collapsed && showRunning && (
          <span className="text-[10px] font-medium text-[var(--color-primary-text)]">{t("navigation.status.running")}</span>
        )}
        {!collapsed && showStartNow && (
          <span className="text-[10px] font-medium text-[var(--color-primary-text)]">{t("navigation.label.startNow")}</span>
        )}
      </NavLink>
    );
  };

  const workspaceRows = NAV_WORKSPACE.map(renderNavEntry).filter(Boolean);

  return (
    <>
    {switchingWs && (
      <div className="fixed inset-0 z-[9999] flex flex-col items-center justify-center gap-4 bg-[var(--color-bg)]">
        <WorkspaceBadge ws={switchingWs} className="h-16 w-16 rounded-2xl text-xl !font-bold" />
        <div className="text-center">
          <p dir={ownDir} className="text-sm font-semibold">{switchingWs.name}</p>
          <p className="mt-1 flex items-center justify-center gap-1.5 text-xs text-[var(--color-text-muted)]">
            <span className="h-3 w-3 animate-spin motion-reduce:animate-none rounded-full border-2 border-[var(--color-primary)] border-t-transparent" />
            {t("navigation.status.switchingWorkspace")}
          </p>
        </div>
      </div>
    )}
    <aside
      className="relative flex h-full flex-col border-e transition-all duration-200"
      style={{
        width: collapsed ? 60 : 260,
        minWidth: collapsed ? 60 : 260,
        borderColor: "var(--color-border)",
        background: "var(--color-bg-secondary)",
        overflow: "visible",
      }}
    >
      {/* Collapse toggle - sits on the sidebar/content border, near the user
          profile. Withdrawn while the window is narrow: the width, not the
          user, is deciding there, and a button that expanded the sidebar only
          for it to snap shut again would be a control that lies. */}
      {!narrow && (
        <button
          data-testid="sidebar-collapse-toggle"
          onClick={toggleSidebar}
          className="absolute z-30 flex h-6 w-6 items-center justify-center rounded-full border bg-[var(--color-bg)] text-[var(--color-text-muted)] shadow-sm hover:bg-[var(--color-bg-secondary)] hover:text-[var(--color-text)] transition-colors"
          style={{
            borderColor: "var(--color-border)",
            insetInlineEnd: -12,
            bottom: 42,
          }}
          title={collapsed ? t("navigation.accessibility.expandSidebar") : t("navigation.accessibility.collapseSidebar")}
          aria-label={collapsed ? t("navigation.accessibility.expandSidebar") : t("navigation.accessibility.collapseSidebar")}
        >
          {collapsed ? <PanelLeftOpen size={12} className="rtl:-scale-x-100" /> : <PanelLeftClose size={12} className="rtl:-scale-x-100" />}
        </button>
      )}

      {/* Inner scrollable content */}
      <div className="flex h-full flex-col overflow-hidden">

      {/* Workspace Switcher */}
      <div className="relative p-3 pb-0">
        <button
          ref={wsBtnRef}
          data-testid="workspace-switcher"
          aria-haspopup="menu"
          aria-expanded={wsOpen}
          onClick={(e) => {
            wsByKeyboard.current = e.detail === 0;
            if (wsOpen) {
              setWsOpen(false);
              return;
            }
            if (collapsed) {
              const r = wsBtnRef.current?.getBoundingClientRect();
              if (!r) return;
              // Clamped like the Files flyout: taller than the gap below the
              // button and the panel would run off a minimum-height window.
              const top = Math.max(8, Math.min(r.top, window.innerHeight - FLYOUT_MAX_H - 8));
              setWsFlyout(flyoutBeside(r, top));
            } else {
              setWsFlyout(null);
            }
            setWsOpen(true);
          }}
          className={`flex w-full items-center gap-2.5 rounded-lg py-2 text-sm hover:bg-black/5 ${collapsed ? "px-1" : "px-3"} ${RAIL_GLIDE_COLORS}`}
          title={collapsed ? active?.name || t("navigation.label.selectWorkspace") : undefined}
        >
          <WorkspaceBadge ws={active} className="h-7 w-7 rounded-lg text-xs" />
          {!collapsed && (
            <>
              <span dir={active?.name ? ownDir : undefined} className="flex-1 truncate text-start font-medium">
                {active?.name || t("navigation.label.selectWorkspace")}
              </span>
              <ChevronDown
                size={14}
                className={`text-[var(--color-text-muted)] transition-transform ${wsOpen ? "rotate-180" : ""}`}
              />
            </>
          )}
        </button>

        {/* Workspace Dropdown - inline below the button when the sidebar is
            expanded, a fixed flyout beside the rail when collapsed (fixed so
            the inner wrapper's overflow-hidden cannot clip it). */}
        {wsOpen && (
          <>
            <div className="fixed inset-0 z-40" aria-hidden="true" onClick={() => setWsOpen(false)} />
            <Menu
              onClose={() => setWsOpen(false)}
              initialFocus={wsByKeyboard.current ? "first" : "menu"}
              aria-label={t("navigation.label.selectWorkspace")}
              data-testid="workspace-menu"
              className={`${
                wsFlyout
                  ? "anim-pop-in fixed w-64 overflow-y-auto"
                  : "absolute inset-s-3 inset-e-3 mt-1"
              } z-50 rounded-lg border bg-[var(--color-bg)] py-1 shadow-lg`}
              style={{
                borderColor: "var(--color-border)",
                ...(wsFlyout
                  ? {
                      top: wsFlyout.top,
                      left: wsFlyout.left, // rtl-ok: mirrored, flyoutBeside picks the side
                      right: wsFlyout.right, // rtl-ok: mirrored, flyoutBeside picks the side
                      maxHeight: FLYOUT_MAX_H,
                      transformOrigin: dir === "rtl" ? "top right" : "top left",
                    }
                  : {}),
              }}
            >
              {workspaces.map((ws) => {
                const wsSync = wsSyncMap[ws.id];
                return (
                  <button
                    key={ws.id}
                    type="button"
                    role="menuitemradio"
                    aria-checked={ws.id === active?.id}
                    tabIndex={-1}
                    onClick={() => {
                      setWsOpen(false);
                      if (ws.id === active?.id) return;
                      setSwitchingWs(ws);
                      setActive(ws);
                      window.setTimeout(() => setSwitchingWs(null), 2000);
                    }}
                    className="flex w-full items-center gap-2.5 px-3 py-2 text-sm hover:bg-[var(--color-bg-secondary)] focus:outline-none focus-visible:bg-[var(--color-bg-secondary)] transition-colors"
                  >
                    <WorkspaceBadge ws={ws} className="h-6 w-6 rounded text-xs" />
                    <div className="min-w-0 flex-1 text-start">
                      <span dir={ownDir} className="block truncate" title={ws.name}>{ws.name}</span>
                      {ws.storage && ws.storage.total > 0 && (
                        <span className="block truncate text-[10px] leading-tight text-[var(--color-text-muted)]">
                          {t("navigation.label.freeFreeOfTotal", {
                            free: formatBytes(Math.max(0, ws.storage.free ?? ws.storage.total - ws.storage.used)),
                            total: formatBytes(ws.storage.total),
                          })}
                        </span>
                      )}
                    </div>
                    {wsSync && wsSync.count > 0 && (
                      <span
                        className="flex items-center gap-1 text-[10px] font-medium"
                        title={
                          wsSync.error ? t("navigation.tooltip.syncError") :
                          wsSync.syncing ? t("sync.label.syncing") :
                          wsSync.paused ? t("navigation.tooltip.syncPaused") :
                          t("common.status.synced")
                        }
                      >
                        {wsSync.error ? (
                          <span className="h-1.5 w-1.5 rounded-full bg-red-500" />
                        ) : wsSync.syncing ? (
                          <RefreshCw size={10} className="animate-spin motion-reduce:animate-none text-blue-500" />
                        ) : wsSync.paused ? (
                          <span className="h-1.5 w-1.5 rounded-full bg-gray-400" />
                        ) : (
                          <span className="h-1.5 w-1.5 rounded-full bg-[var(--brand-text)]" />
                        )}
                      </span>
                    )}
                    {ws.id === active?.id && (
                      <Check size={14} className="text-[var(--color-primary-text)]" />
                    )}
                  </button>
                );
              })}
              <div role="separator" className="my-1 h-px bg-[var(--color-border)]" />
              <button
                type="button"
                role="menuitem"
                tabIndex={-1}
                onClick={() => {
                  setWsOpen(false);
                  navigate("/workspaces");
                }}
                className="flex w-full items-center gap-2.5 px-3 py-2 text-sm text-[var(--color-text-secondary)] hover:bg-[var(--color-bg-secondary)] focus:outline-none focus-visible:bg-[var(--color-bg-secondary)] transition-colors"
              >
                <LayoutGrid size={14} />
                {t("workspaces.heading.workspaceDashboard")}
              </button>
              <button
                type="button"
                role="menuitem"
                tabIndex={-1}
                onClick={() => {
                  setWsOpen(false);
                  setShowCreate(true);
                }}
                className="flex w-full items-center gap-2.5 px-3 py-2 text-sm text-[var(--color-text-secondary)] hover:bg-[var(--color-bg-secondary)] focus:outline-none focus-visible:bg-[var(--color-bg-secondary)] transition-colors"
              >
                <Plus size={14} />
                {t("common.action.createWorkspace")}
              </button>
            </Menu>
          </>
        )}
      </div>

      {/* Search */}
      <div className="p-3">
        <button
          data-testid="sidebar-search"
          className={`flex w-full items-center gap-2 rounded-lg py-2 text-sm text-[var(--color-text-muted)] hover:bg-black/5 ${collapsed ? "px-2.5" : "px-3"} ${RAIL_GLIDE}`}
          title={collapsed ? t("navigation.tooltip.search") : undefined}
          onClick={() => {
            navigate("/search");
          }}
        >
          <Search size={16} />
          {!collapsed && (
            <>
              <span>{t("navigation.status.search")}</span>
              <kbd translate="no" className="ms-auto rounded bg-black/5 px-1.5 py-0.5 text-xs">
                {platform === "darwin" ? "\u2318K" : "Ctrl+K"}
              </kbd>
            </>
          )}
        </button>
      </div>

      {/* Navigation. Scrolls on its own: the Files tree can outgrow a short
          window, and the storage widget and profile below must stay put.
          Sideways it is clipped, never scrolled: while the rail is closing the
          pill eases toward a row that is shrinking faster than it follows and
          overhangs the nav by up to ~110px for a moment. With overflow-x left
          to resolve from overflow-y-auto that made the nav scrollable and
          flashed a horizontal scrollbar under the icons on every collapse. */}
      <nav ref={navRef} className="relative flex-1 space-y-1 overflow-y-auto overflow-x-hidden px-3">
        {/* The pill itself. Rows sit above it (z-10) and paint no background of
            their own, so this is the only active surface on screen and it
            travels rather than blinking between rows. `motion-reduce` drops the
            travel for anyone who has asked the OS for less movement - the pill
            still lands in the right place, it just gets there instantly. */}
        {pill && (
          <div
            aria-hidden
            className="pointer-events-none absolute rounded-lg bg-[var(--color-primary)]/10 transition-[top,height,left,width] duration-200 ease-out motion-reduce:transition-none"
            // rtl-ok: pointer coordinates, measured
            style={{ top: pill.top, height: pill.height, left: pill.left, width: pill.width }}
          />
        )}
        {NAV_MAIN.map(renderNavEntry)}

        {workspaceRows.length > 0 && (
          <div className="pt-3">
            {collapsed ? (
              <div className="mx-2 mb-2 h-px" style={{ background: "var(--color-border)" }} />
            ) : (
              <p className="px-3 pb-1 text-[11px] font-medium uppercase tracking-wide text-[var(--color-text-muted)]">
                {t("common.label.workspace")}
              </p>
            )}
            <div className="space-y-1">{workspaceRows}</div>
          </div>
        )}
      </nav>

      {/* Collapsed-mode Files flyout. Fixed-positioned from the row's measured
          rect - the sidebar's inner wrapper is overflow-hidden, so an absolutely
          positioned panel would be clipped at 60px wide. */}
      {flyout && collapsed && (
        <>
          <div className="fixed inset-0 z-40" aria-hidden="true" onClick={() => setFlyout(null)} />
          <div
            data-testid="nav-files-flyout"
            className="anim-pop-in fixed z-50 w-52 overflow-y-auto rounded-lg border p-1.5 shadow-lg"
            style={{
              top: flyout.top,
              left: flyout.left, // rtl-ok: mirrored, flyoutBeside picks the side
              right: flyout.right, // rtl-ok: mirrored, flyoutBeside picks the side
              maxHeight: FLYOUT_MAX_H,
              transformOrigin: dir === "rtl" ? "top right" : "top left",
              borderColor: "var(--color-border)",
              background: "var(--color-bg)",
            }}
          >
            <p className="px-2.5 pb-1 pt-0.5 text-[10px] font-semibold uppercase tracking-wider text-[var(--color-text-muted)]">
              {t("common.label.files")}
            </p>
            {visibleFilesChildren.map((c) => renderFilesChild(c))}
          </div>
        </>
      )}

      {/* Collapsed-mode Music flyout, the same as the Files one above. */}
      {musicFlyout && collapsed && musicOn && (
        <>
          <div className="fixed inset-0 z-40" aria-hidden="true" onClick={() => setMusicFlyout(null)} />
          <div
            data-testid="nav-music-flyout"
            className="anim-pop-in fixed z-50 w-52 overflow-y-auto rounded-lg border p-1.5 shadow-lg"
            style={{
              top: musicFlyout.top,
              left: musicFlyout.left, // rtl-ok: mirrored, flyoutBeside picks the side
              right: musicFlyout.right, // rtl-ok: mirrored, flyoutBeside picks the side
              maxHeight: FLYOUT_MAX_H,
              transformOrigin: dir === "rtl" ? "top right" : "top left",
              borderColor: "var(--color-border)",
              background: "var(--color-bg)",
            }}
          >
            <p className="px-2.5 pb-1 pt-0.5 text-[10px] font-semibold uppercase tracking-wider text-[var(--color-text-muted)]">
              {t("music.label.music")}
            </p>
            {MUSIC_CHILDREN.map(renderMusicChild)}
          </div>
        </>
      )}

      {/* Storage info */}
      <div className="px-3 pb-2">
        {collapsed ? (
          <div className="flex px-2.5" title={`${formatBytes(storageUsed)} / ${formatBytes(storageCap)} (${storage.label}%)`}>
            <HardDrive size={16} className="text-[var(--color-text-muted)]" />
          </div>
        ) : (
          <div className="rounded-lg bg-[var(--color-bg-tertiary)] px-3 py-2.5">
            <div className="mb-1.5 flex items-center justify-between">
              <div className="flex items-center gap-1.5 text-xs text-[var(--color-text-secondary)]">
                <HardDrive size={12} />
                {t("navigation.label.storage")}
              </div>
              <span className="text-xs font-medium">{storage.label}%</span>
            </div>
            <div role="progressbar" aria-label={t("navigation.label.storage")} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.min(100, Math.round(storage.pct))} aria-valuetext={`${formatBytes(storageUsed)} / ${formatBytes(storageCap)}`} className="mb-1.5 h-1.5 rounded-full bg-[var(--color-border)]">
              <div
                className="h-1.5 rounded-full transition-all"
                style={{
                  width: storage.barWidth,
                  background: storage.pct > 90 ? "var(--color-danger)" : "var(--color-primary)",
                }}
              />
            </div>
            <p className="text-xs text-[var(--color-text-muted)]">
              {formatBytes(storageUsed)} / {formatBytes(storageCap)}
            </p>
          </div>
        )}
      </div>

      {/* User profile */}
      <div className="border-t p-3" style={{ borderColor: "var(--color-border)" }}>
        <div className={`flex items-center gap-3 rounded-lg py-2 ${collapsed ? "px-0.5" : "px-3"} ${RAIL_GLIDE}`}>
          <button
            data-testid="sidebar-profile"
            // An unseen live chat reply lands on Help & contact, where the red row leads into the chat.
            onClick={() => navigate(chatUnread > 0 ? "/profile?tab=help" : "/profile")}
            className="flex flex-1 items-center gap-3 truncate hover:opacity-80 transition-opacity"
            title={collapsed ? user?.name || t("navigation.accessibility.profile") : t("navigation.tooltip.viewProfile")}
          >
            <span className="relative shrink-0">
            {avatarSrc ? (
              /* Keyed on the URL itself, not on id+version: the component
                 latches a failed load, and that latch must not outlive the
                 src that caused it - otherwise one transient error leaves
                 initials in place until the app restarts. */
              <SidebarAvatar key={avatarSrc} src={avatarSrc} name={user?.name} />
            ) : (
              <div
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-sm font-medium text-[var(--color-primary-fg)]"
                style={{ background: "var(--color-primary)" }}
              >
                {user?.name?.charAt(0).toUpperCase() || "?"}
              </div>
            )}
            {/* Inside the button box: the button truncates (overflow hidden), so the badge cannot overhang. */}
            {chatUnread > 0 && <UnreadBadge count={chatUnread} className="absolute -end-1.5 top-0" />}
            </span>
            {!collapsed && (
              <div className="flex-1 truncate text-start">
                <p dir={ownDir} className="truncate text-sm font-medium">{user?.name}</p>
                <p dir="ltr" className="ltr-value truncate text-xs text-[var(--color-text-muted)]">
                  {user?.email}
                </p>
              </div>
            )}
          </button>
          {!collapsed && (
            <button
              onClick={logout}
              className="rounded p-1.5 text-[var(--color-text-muted)] hover:bg-black/5 hover:text-[var(--color-danger)]"
              title={t("create-workspace.action.logOut")}
            >
              <LogOut size={16} className="rtl:-scale-x-100" />
            </button>
          )}
        </div>
      </div>
      {/* Create Workspace Modal */}
      {showCreate && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30">
          {/* eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions -- stops clicks reaching the backdrop; not an interaction (Escape and Tab live in useDialog) */}
          <div
            {...createDialog}
            className="w-full max-w-sm rounded-xl bg-[var(--color-bg)] p-6 shadow-xl outline-none"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="mb-4 text-lg font-semibold">{t("navigation.heading.createWorkspace")}</h3>
            {/* Preview */}
            <div className="mb-4 flex items-center gap-3">
              <div
                className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg text-sm font-bold text-white"
                style={{ background: newWsColor }}
              >
                {newWsName.trim()
                  ? newWsName.trim().split(/\s+/).map((w) => w[0]).join("").slice(0, 2).toUpperCase()
                  : "?"}
              </div>
              <input
                type="text"
                aria-label={t("create-workspace.label.workspaceName")}
                value={newWsName}
                onChange={(e) => setNewWsName(e.target.value)}
                onKeyDown={(e) =>
                  e.key === "Enter" && newWsName.trim() && createWsMut.mutate(newWsName.trim())
                }
                placeholder={t("create-workspace.label.workspaceName")}
                autoFocus
                className="flex-1 rounded-lg border px-3 py-2 text-sm outline-none focus:border-[var(--color-primary)]"
                style={{ borderColor: "var(--color-border)" }}
              />
            </div>
            {/* Color picker */}
            <div className="mb-4">
              <p className="mb-2 text-xs font-medium text-[var(--color-text-secondary)]">{t("common.label.color")}</p>
              <SwatchPicker value={newWsColor} onChange={setNewWsColor} label={t("common.label.workspaceColour")} />
            </div>
            <div className="flex justify-end gap-2">
              <button
                onClick={closeCreate}
                className="rounded-lg border px-4 py-2 text-sm"
                style={{ borderColor: "var(--color-border)" }}
              >
                {t("common.cancel")}
              </button>
              <button
                onClick={() => newWsName.trim() && createWsMut.mutate(newWsName.trim())}
                disabled={!newWsName.trim() || createWsMut.isPending}
                className="rounded-lg px-4 py-2 text-sm font-medium text-[var(--color-primary-fg)] disabled:opacity-50"
                style={{ background: "var(--color-primary)" }}
              >
                {createWsMut.isPending ? t("common.status.creating") : t("common.action.create")}
              </button>
            </div>
          </div>
          <div className="fixed inset-0 -z-10" aria-hidden="true" onClick={closeCreate} />
        </div>
      )}
      </div>{/* end inner scrollable */}
    </aside>
    </>
  );
}

// A failed avatar fetch must degrade to initials, not to the browser's
// broken-image glyph. The caller keys this on the URL, so the `failed` latch
// below cannot outlive the src that set it: a new upload, a new account, or a
// retry after a transient 500 all mount a fresh component that tries again.
function SidebarAvatar({ src, name }: { src: string; name: string | undefined }) {
  const t = useT();
  const [failed, setFailed] = useState(false);
  if (failed) {
    return (
      <div
        className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-sm font-medium text-[var(--color-primary-fg)]"
        style={{ background: "var(--color-primary)" }}
      >
        {name?.charAt(0).toUpperCase() || "?"}
      </div>
    );
  }
  return (
    <img
      src={src}
      alt={name ?? t("navigation.accessibility.profile")}
      className="h-8 w-8 shrink-0 rounded-full object-cover"
      onError={() => setFailed(true)}
    />
  );
}
