import { lazy, Suspense, useEffect } from "react";
import { HashRouter, Routes, Route, Navigate, useLocation } from "react-router-dom";
import { QueryClientProvider } from "@tanstack/react-query";
import { queryClient } from "./lib/query-client";
import { AuthProvider, useAuth } from "./lib/auth-context";
import { WorkspaceProvider, useWorkspace } from "./lib/workspace-context";
import { saveLastRoute } from "./lib/route-restore";
import { MaintenanceGate } from "./components/MaintenanceGate";
import { ReportProblemDialog } from "./components/ReportProblemDialog";
import { openReport } from "./lib/report-problem-store";
import { FeedbackDialog } from "./components/FeedbackDialog";
import { SurveyHost } from "./components/SurveyCard";
import { openFeedback } from "./lib/feedback";

// Auth entry points stay eager so first paint after launch is instant.
import { LoginPage } from "./pages/LoginPage";
import { OnboardingPage } from "./pages/OnboardingPage";

// Layout (needed by every protected page - keep eager)
import { AppShell } from "./components/layout/AppShell";
import { AppToaster } from "./components/layout/AppToaster";
import { MenuBridge } from "./components/MenuBridge";
import { musicChildRoutes } from "./pages/music/music-routes";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { useT } from "./lib/i18n";
import { usePinchZoom } from "./lib/pinch-zoom";
import { trackScreen } from "./lib/analytics";

// Everything else is code-split into its own chunk and loaded on demand.
// This keeps the initial bundle small - the heavy pages (FileBrowser, Sync,
// Profile, Upload, Settings) only download when the user navigates to them.
// Pages use named exports, so map them to a default for React.lazy().
const lazyPage = <T extends Record<string, React.ComponentType<any>>>(
  loader: () => Promise<T>,
  name: keyof T,
) => lazy(() => loader().then((m) => ({ default: m[name] })));

const SignUpPage = lazyPage(() => import("./pages/SignUpPage"), "SignUpPage");
const DashboardPage = lazyPage(() => import("./pages/DashboardPage"), "DashboardPage");
const FileBrowserPage = lazyPage(() => import("./pages/FileBrowserPage"), "FileBrowserPage");
const UploadPage = lazyPage(() => import("./pages/UploadPage"), "UploadPage");
const SharedLinksPage = lazyPage(() => import("./pages/SharedLinksPage"), "SharedLinksPage");
const TeamPage = lazyPage(() => import("./pages/TeamPage"), "TeamPage");
const SettingsPage = lazyPage(() => import("./pages/SettingsPage"), "SettingsPage");
const ProfilePage = lazyPage(() => import("./pages/ProfilePage"), "ProfilePage");
const ActivityPage = lazyPage(() => import("./pages/ActivityPage"), "ActivityPage");
const SearchPage = lazyPage(() => import("./pages/SearchPage"), "SearchPage");
const SyncPage = lazyPage(() => import("./pages/SyncPage"), "SyncPage");
const FileRequestsPage = lazyPage(() => import("./pages/FileRequestsPage"), "FileRequestsPage");
const GroupsPage = lazyPage(() => import("./pages/GroupsPage"), "GroupsPage");
const DuplicatesPage = lazyPage(() => import("./pages/DuplicatesPage"), "DuplicatesPage");
const IntegrationsPage = lazyPage(() => import("./pages/IntegrationsPage"), "IntegrationsPage");
const MapPage = lazyPage(() => import("./pages/MapPage"), "MapPage");
const EditorPage = lazyPage(() => import("./pages/EditorPage"), "EditorPage");
const TextEditorPage = lazyPage(() => import("./pages/TextEditorPage"), "TextEditorPage");
const ForgotPasswordPage = lazyPage(() => import("./pages/ForgotPasswordPage"), "ForgotPasswordPage");
const LanTransferPage = lazyPage(() => import("./pages/LanTransferPage"), "LanTransferPage");
const VerifyPage = lazyPage(() => import("./pages/VerifyPage"), "VerifyPage");
const TwoFactorPage = lazyPage(() => import("./pages/TwoFactorPage"), "TwoFactorPage");
const CreateWorkspacePage = lazyPage(() => import("./pages/CreateWorkspacePage"), "CreateWorkspacePage");
const WorkspaceDashboardPage = lazyPage(() => import("./pages/WorkspaceDashboardPage"), "WorkspaceDashboardPage");
const NotificationsPage = lazyPage(() => import("./pages/NotificationsPage"), "NotificationsPage");
const VaultPage = lazyPage(() => import("./pages/VaultPage"), "VaultPage");
const AboutPage = lazyPage(() => import("./pages/AboutPage"), "AboutPage");
const PersonasPage = lazyPage(() => import("./pages/PersonasPage"), "PersonasPage");
const AlbumRoutes = lazyPage(() => import("./pages/album/AlbumLayout"), "AlbumRoutes");
const PersonasSettingsPage = lazyPage(() => import("./pages/PersonasSettingsPage"), "PersonasSettingsPage");
// Music: the layout route (the off state when Music is closed here) and its pages.
const MusicLayout = lazyPage(() => import("./pages/music/MusicLayout"), "MusicLayout");
const MusicListenNowPage = lazyPage(() => import("./pages/music/ListenNow"), "ListenNowPage");
const MusicPlaylistsPage = lazyPage(() => import("./pages/music/Playlists"), "PlaylistsPage");
const MusicAlbumsPage = lazyPage(() => import("./pages/music/Albums"), "AlbumsPage");
const MusicTagAlbumPage = lazyPage(() => import("./pages/music/TagAlbum"), "TagAlbumPage");
const MusicArtistsPage = lazyPage(() => import("./pages/music/Artists"), "ArtistsPage");
const MusicArtistPage = lazyPage(() => import("./pages/music/Artist"), "ArtistPage");
const MusicSongsPage = lazyPage(() => import("./pages/music/Songs"), "SongsPage");
const MusicListPage = lazyPage(() => import("./pages/music/ListPage"), "ListPage");
const MusicOnThisMacPage = lazyPage(() => import("./pages/music/OnThisMac"), "OnThisMacPage");
// The mini player window's page (#/mini).
const MiniPlayerPage = lazyPage(() => import("./pages/music/MiniPlayer"), "MiniPlayer");

/**
 * Records the current page so a reclaimed window can boot straight back into
 * it (OnboardingPage reads it on the auth redirect). Renders nothing.
 */
function RouteMemory() {
  const location = useLocation();
  useEffect(() => {
    saveLastRoute(location.pathname + location.search, window.localStorage);
  }, [location]);
  return null;
}

/**
 * Names the screen in front for usage analytics: the route with its ids
 * replaced, never the query. Main drops it unless the person agreed
 * (lib/analytics.ts). Renders nothing.
 */
function ScreenViewTracker() {
  const { pathname } = useLocation();
  useEffect(() => {
    trackScreen(pathname);
  }, [pathname]);
  return null;
}

/**
 * Warm the page chunks a session actually visits, 2s after an authenticated
 * first paint. Lazy routes keep startup light; this removes the one cost they
 * add - the first-click load - without bringing map/shiki back onto the
 * startup path (those stay behind their own routes). Renders nothing.
 */
function IdlePrefetch() {
  const { isAuthenticated } = useAuth();
  useEffect(() => {
    if (!isAuthenticated) return;
    // The About window loads this bundle too; it never visits these pages.
    // Nor does the mini player window (#/mini).
    if (window.location.hash.startsWith("#/about") || window.location.hash.startsWith("#/mini")) return;
    const timer = setTimeout(() => {
      void import("./pages/FileBrowserPage");
      void import("./pages/UploadPage");
      void import("./pages/SettingsPage");
      void import("./pages/SyncPage");
    }, 2_000);
    return () => clearTimeout(timer);
  }, [isAuthenticated]);
  return null;
}

/** Help > Report a problem… (and its shortcut) arrive from main as an event. */
function ReportProblemFromMenu() {
  useEffect(() => window.electronAPI.onOpenReportProblem(() => openReport()), []);
  return null;
}

/** Help > Send feedback… arrives from main as an event. */
function FeedbackFromMenu() {
  useEffect(() => window.electronAPI.onOpenFeedback(() => openFeedback()), []);
  return null;
}

/** Full-screen spinner shown while a lazily-loaded page chunk downloads. */
function PageFallback() {
  return (
    <div className="flex h-screen items-center justify-center">
      <div className="h-8 w-8 animate-spin rounded-full border-2 border-[var(--color-primary)] border-t-transparent" />
    </div>
  );
}

function ProtectedRoute({ children }: { children: React.ReactNode }) {
  const t = useT();
  const { isAuthenticated, isLoading: authLoading } = useAuth();
  const { workspaces, isLoading: wsLoading, isError, refetch } = useWorkspace();

  if (authLoading || wsLoading) {
    return (
      <div className="flex h-screen items-center justify-center">
        <div className="h-8 w-8 animate-spin rounded-full border-2 border-[var(--color-primary)] border-t-transparent" />
      </div>
    );
  }

  if (!isAuthenticated) {
    return <Navigate to="/onboarding" replace />;
  }

  // Workspace query failed (e.g. 401) - show retry instead of create-workspace
  if (isError && workspaces.length === 0) {
    return (
      <div className="flex h-screen flex-col items-center justify-center gap-4">
        <p className="text-sm text-[var(--color-text-secondary)]">
          {t("common.error.failedToLoadWorkspacesPleaseTryAgain")}
        </p>
        <button
          onClick={() => refetch()}
          className="rounded-lg px-4 py-2 text-sm font-medium text-[var(--color-primary-fg)]"
          style={{ background: "var(--color-primary)" }}
        >
          {t("common.retry")}
        </button>
      </div>
    );
  }

  // No workspaces - force the user to create one first
  if (workspaces.length === 0) {
    return <CreateWorkspacePage />;
  }

  return <>{children}</>;
}

function ProtectedPage({ children }: { children: React.ReactNode }) {
  const location = useLocation();
  return (
    <ProtectedRoute>
      <AppShell>
        {/* Inside the shell, so a page that throws leaves the sidebar standing
            and the user can simply go somewhere else. Keyed on the route: a
            boundary holds its error until it remounts, so without this a single
            bad page would keep showing its error after navigating away. */}
        <ErrorBoundary key={location.pathname} where="this page">
          {children}
        </ErrorBoundary>
      </AppShell>
    </ProtectedRoute>
  );
}

/**
 * Authenticated, but WITHOUT the app shell.
 *
 * The editor is full-viewport and carries its own header and its own way back,
 * so wrapping it in AppShell gives two navigations and two "Files" links on one
 * screen. apps/web keeps its editor outside DashboardLayout for the same reason.
 */
function ProtectedBarePage({ children }: { children: React.ReactNode }) {
  return <ProtectedRoute>{children}</ProtectedRoute>;
}

/**
 * The public screens (onboarding, sign-in, sign-up, password reset, 2FA) have
 * no TitleBar, and the window's macOS title bar is hidden, so without this
 * strip there was nothing to grab: the window could not be moved before
 * signing in. The strip sits behind the page (Electron drags on the region
 * even when it is covered), and controls inside the frame opt out so they
 * stay clickable.
 */
function PublicFrame({ children }: { children: React.ReactNode }) {
  return (
    <div className="public-frame contents">
      <div aria-hidden="true" data-testid="public-drag-strip" className="titlebar-drag fixed inset-x-0 top-0 -z-10 h-[var(--titlebar-height)]" />
      {children}
    </div>
  );
}

function AppRoutes() {
  return (
    <Routes>
      {/* Onboarding - always shown before login */}
      <Route path="/onboarding" element={<PublicFrame><OnboardingPage /></PublicFrame>} />

      {/* Public routes */}
      <Route path="/login" element={<PublicFrame><LoginPage /></PublicFrame>} />
      <Route path="/signup" element={<PublicFrame><SignUpPage /></PublicFrame>} />
      <Route path="/forgot-password" element={<PublicFrame><ForgotPasswordPage /></PublicFrame>} />
      <Route path="/2fa" element={<PublicFrame><TwoFactorPage /></PublicFrame>} />

      {/* Protected routes */}
      <Route path="/dashboard" element={<ProtectedPage><DashboardPage /></ProtectedPage>} />
      <Route path="/files" element={<ProtectedPage><FileBrowserPage /></ProtectedPage>} />
      <Route path="/upload" element={<ProtectedPage><UploadPage /></ProtectedPage>} />
      <Route path="/shared" element={<ProtectedPage><SharedLinksPage /></ProtectedPage>} />
      <Route path="/team" element={<ProtectedPage><TeamPage /></ProtectedPage>} />
      <Route path="/settings" element={<ProtectedPage><SettingsPage /></ProtectedPage>} />
      <Route path="/profile" element={<ProtectedPage><ProfilePage /></ProtectedPage>} />
      <Route path="/activity" element={<ProtectedPage><ActivityPage /></ProtectedPage>} />
      <Route path="/search" element={<ProtectedPage><SearchPage /></ProtectedPage>} />
      <Route path="/sync" element={<ProtectedPage><SyncPage /></ProtectedPage>} />
      <Route path="/file-requests" element={<ProtectedPage><FileRequestsPage /></ProtectedPage>} />
      <Route path="/groups" element={<ProtectedPage><GroupsPage /></ProtectedPage>} />
      <Route path="/duplicates" element={<ProtectedPage><DuplicatesPage /></ProtectedPage>} />
      <Route path="/integrations" element={<ProtectedPage><IntegrationsPage /></ProtectedPage>} />
      <Route path="/map" element={<ProtectedPage><MapPage /></ProtectedPage>} />
      {/* Personas (face grouping, on this device): the first run until it is ready, then the people. */}
      <Route path="/personas" element={<ProtectedPage><PersonasPage /></ProtectedPage>} />
      {/* This member's own Personas settings (not workspace Settings). */}
      <Route path="/personas/settings" element={<ProtectedPage><PersonasSettingsPage /></ProtectedPage>} />
      <Route path="/personas/:personaId" element={<ProtectedPage><PersonasPage /></ProtectedPage>} />
      {/* Album: Albums, Photos, People, Places, Archive and one album. */}
      <Route path="/album/*" element={<ProtectedPage><AlbumRoutes /></ProtectedPage>} />
      <Route path="/editor/:fileId" element={<ProtectedBarePage><EditorPage /></ProtectedBarePage>} />
      {/* Markdown and plain text. Office documents keep /editor (ONLYOFFICE). */}
      <Route path="/text-editor/:fileId" element={<ProtectedBarePage><TextEditorPage /></ProtectedBarePage>} />
      {/* Music: one layout route inside the shell, its pages through <Outlet />.
          Any mistyped /music path lands on its own catch-all: Listen now, never the app catch-all below (a redirect loop with
          RouteMemory, see pages/music/music-routes.tsx). */}
      <Route path="/music" element={<ProtectedPage><MusicLayout /></ProtectedPage>}>
        {musicChildRoutes({
          ListenNow: MusicListenNowPage,
          Playlists: MusicPlaylistsPage,
          Albums: MusicAlbumsPage,
          TagAlbum: MusicTagAlbumPage,
          Artists: MusicArtistsPage,
          Artist: MusicArtistPage,
          Songs: MusicSongsPage,
          List: MusicListPage,
          Offline: MusicOnThisMacPage,
        })}
      </Route>
      <Route path="/lan-transfer" element={<ProtectedPage><LanTransferPage /></ProtectedPage>} />
      <Route path="/vault" element={<ProtectedPage><VaultPage /></ProtectedPage>} />
      <Route path="/workspaces" element={<ProtectedPage><WorkspaceDashboardPage /></ProtectedPage>} />
      <Route path="/notifications" element={<ProtectedPage><NotificationsPage /></ProtectedPage>} />
      <Route path="/verify" element={<VerifyPage />} />
      {/* The About window (src/main/about-window.ts) loads the bundle at this
          route. No auth gate: it shows "not signed in" rather than redirecting. */}
      <Route path="/about" element={<AboutPage />} />
      {/* The mini player window (src/main/mini-player-window.ts): signed in,
          no shell, no sidebar. */}
      <Route path="/mini" element={<ProtectedBarePage><MiniPlayerPage /></ProtectedBarePage>} />

      {/* Default: always start at onboarding */}
      <Route path="*" element={<Navigate to="/onboarding" replace />} />
    </Routes>
  );
}

export function App() {
  // Trackpad pinch zooms the interface, in every window and on every screen,
  // signed in or not (lib/pinch-zoom.ts).
  usePinchZoom();
  return (
    <QueryClientProvider client={queryClient}>
      <HashRouter>
        <AuthProvider>
          <MaintenanceGate>
          <WorkspaceProvider>
          <RouteMemory />
          <ScreenViewTracker />
          <IdlePrefetch />
          <ReportProblemFromMenu />
          <FeedbackFromMenu />
          <MenuBridge />
          {/* Outside the root boundary on purpose: a report must still be
              possible when the shell itself has thrown. */}
          <ReportProblemDialog />
          <FeedbackDialog />
          {/* Shows itself on the Dashboard and Files only (lib/use-survey.ts). */}
          <SurveyHost />
          {/* Backstop for everything the per-page boundary cannot reach: the
              bare pages (editor, login, onboarding) and any throw from the
              shell itself. Without one, those still take the window white. */}
          <ErrorBoundary where="the app" surface="app">
            <Suspense fallback={<PageFallback />}>
              <AppRoutes />
            </Suspense>
          </ErrorBoundary>
          </WorkspaceProvider>
          </MaintenanceGate>
          <AppToaster />
        </AuthProvider>
      </HashRouter>
    </QueryClientProvider>
  );
}
