import {
  createContext,
  useContext,
  useState,
  useEffect,
  useCallback,
  useRef,
  type ReactNode,
} from "react";
import { api, ApiError, NetworkError, isEdgeChallengeError } from "./api-client";
import { authErrorMessage, isEmailUnverifiedError } from "./auth-error";
import { resetSessionState } from "./session-reset";
import { setPersonasUser } from "./personas-device/teardown";
import { SESSION_CHECK_INTERVAL_MS, SIGNED_OUT_NOTICE_KEY, sessionLoss } from "./session-loss";
import { startSessionCheckTimer } from "./session-check-timer";
import { wipeStorage } from "./session-wipe";
import { draftStorage, dropDraftsOfOthers } from "./text-drafts";
import { toast } from "sonner";
import { setSentryUser } from "./sentry";
import { t } from "./i18n";
import { applyTheme, writeCache, readCache, initSystemListener } from "./theme";
import { startAccountLocaleSync, type LocaleSyncUser } from "./account-locale-sync";
import { isThemeId, isMode, DEFAULT_THEME, DEFAULT_MODE } from "./themes";
import type { User } from "@dosya-dev/shared";

// The API returns the account's saved appearance on /api/me, but it isn't part
// of the shared User type. Read it loosely and reconcile it onto <html> so the
// desktop app follows the same theme the user picked on any device.
function reconcileAppearance(user: unknown): void {
  const u = user as { ui_theme?: unknown; ui_mode?: unknown } | null;
  if (!u) return;
  const pref = {
    theme: isThemeId(u.ui_theme) ? u.ui_theme : DEFAULT_THEME,
    mode: isMode(u.ui_mode) ? u.ui_mode : DEFAULT_MODE,
  };
  applyTheme(pref);
  writeCache(pref);
}

/** A platform switch has paused this surface (503 + `surface_disabled`). */
interface MaintenanceInfo {
  surface: string;
  message: string | null;
}

interface AuthState {
  user: User | null;
  isLoading: boolean;
  isAuthenticated: boolean;
  login: (email: string, password: string) => Promise<LoginResult>;
  logout: () => Promise<void>;
  /** Resolves true only when /api/me actually succeeded and `user` was set -
   *  false on 401, on 503/surface_disabled, and on any other error. Callers
   *  that need to know whether the surface is back (MaintenanceGate's
   *  onRetry) MUST branch on this instead of assuming success from the
   *  absence of a throw: this never throws, it swallows every error case. */
  refreshUser: (fresh?: boolean) => Promise<boolean>;
  maintenance: MaintenanceInfo | null;
  clearMaintenance: () => void;
}

interface LoginResult {
  ok: boolean;
  requires_2fa?: boolean;
  twofa_method?: string;
  error?: string;
  /** Why it failed, when the form should react beyond showing `error`:
   *  "network" offers a retry, "challenge" points at Forgot password,
   *  "unverified" sends the user to the verify screen. */
  reason?: "network" | "challenge" | "invalid" | "unverified";
}

const AuthContext = createContext<AuthState | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [maintenance, setMaintenance] = useState<MaintenanceInfo | null>(null);
  const clearMaintenance = useCallback(() => setMaintenance(null), []);

  // Tell the server which language the app shows, so notifications are
  // written in it. The shared User type predates the field, so it is read loosely.
  useEffect(() => {
    if (!user) return;
    return startAccountLocaleSync(user as unknown as LocaleSyncUser);
  }, [user]);

  /**
   * `fresh` marks a call that completes an actual sign-in rather than a boot or
   * a periodic check. Google and 2FA finish by calling this instead of login(),
   * and the Finder extension has to re-mint on those: its session is a child of
   * this one and the server killed it with the previous parent, so keeping what
   * is stored would leave Finder asking to sign in until the next app launch.
   */
  /** Set by an actual sign-in, so the effect below can tell one from a boot that
   *  simply found an existing session. */
  const freshSignInRef = useRef(false);

  const refreshUser = useCallback(async (fresh = false): Promise<boolean> => {
    try {
      const data = await api.get<{ user: User }>("/api/me");
      if (fresh) freshSignInRef.current = true;
      setUser(data.user);
      // A successful round trip proves the surface is back - the same signal
      // the sync engine's clearOffline uses to clear its own maintenance flag.
      setMaintenance(null);
      reconcileAppearance(data.user);
      return true;
    } catch (err) {
      // Only a confirmed 401 means "logged out". A transient error (network
      // blip, 5xx) must NOT force a logout - keep the current user as-is.
      if (err instanceof ApiError && err.status === 401) {
        setUser(null);
      } else if (err instanceof ApiError && err.status === 503 && err.data.code === "surface_disabled") {
        setMaintenance({
          surface: String(err.data.surface ?? "desktop"),
          message: typeof err.data.message === "string" ? err.data.message : null,
        });
      }
      // Every branch above (401, still-in-maintenance, or a plain transient
      // error) means "did not succeed" - the caller must not treat this as
      // "the surface is back". This never throws: MaintenanceGate's onRetry
      // relies on the boolean, not on catching a rejection.
      return false;
    }
  }, []);

  // Tag crash reports with the opaque account id (never the email or name)
  // so an issue can be tied back to a support thread; cleared on logout.
  const userId = user?.id ?? null;
  useEffect(() => {
    setSentryUser(userId);
    // On-device Personas keeps one engine per user and needs to know when
    // the user changes (lib/personas-device/teardown.ts).
    setPersonasUser(userId);
    // Unsaved editor text outlives a session that ended by itself, for the
    // person who wrote it and nobody else.
    if (userId) dropDraftsOfOthers(draftStorage(), userId);
  }, [userId]);

  // Check session on mount. Retry transient failures a few times before
  // concluding - otherwise a single network blip / 5xx at startup strands a
  // logged-in user on the onboarding screen with no way to recover but reload.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const data = await api.get<{ user: User }>("/api/me");
          if (cancelled) return;
          setUser(data.user);
          reconcileAppearance(data.user);
          break;
        } catch (err) {
          if (err instanceof ApiError && err.status === 401) {
            if (!cancelled) setUser(null);
            break; // definitively unauthenticated - no point retrying
          }
          if (err instanceof ApiError && err.status === 503 && err.data.code === "surface_disabled") {
            setMaintenance({
              surface: String(err.data.surface ?? "desktop"),
              message: typeof err.data.message === "string" ? err.data.message : null,
            });
            if (!cancelled) setIsLoading(false);
            break; // the maintenance screen takes over - no point retrying
          }
          // Transient: back off and retry (1s, 2s) before giving up.
          if (attempt < 2) await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
        }
      }
      if (!cancelled) setIsLoading(false);
    })();
    return () => { cancelled = true; };
  }, []);

  // Re-apply the theme when the OS light/dark preference changes while the
  // user is on "system" mode.
  useEffect(() => initSystemListener(readCache), []);

  const login = useCallback(
    async (email: string, password: string): Promise<LoginResult> => {
      try {
        const data = await api.post<{
          ok: boolean;
          requires_2fa?: boolean;
          method?: string;
          user?: User;
        }>("/api/auth/login", { email, password });

        if (data.requires_2fa) {
          return {
            ok: false,
            requires_2fa: true,
            twofa_method: data.method,
          };
        }

        // Wait for Electron to fix the session cookie (SameSite=Lax → None)
        // BEFORE setting user state. Setting user triggers workspace queries
        // via `enabled: isAuthenticated`, and those need the fixed cookie.
        await window.electronAPI.waitForSession();

        freshSignInRef.current = true;
        if (data.user) {
          setUser(data.user);
        } else {
          await refreshUser();
        }

        return { ok: true };
      } catch (err) {
        // QA TC-014/015: every one of these used to reach the form as raw
        // text, including Chromium's "Failed to fetch (api.dosya.dev)".
        if (err instanceof NetworkError) {
          console.error("Login error:", err.cause ?? err);
          return { ok: false, error: err.message, reason: "network" };
        }
        if (isEdgeChallengeError(err)) {
          // Cloudflare's leaked-credential rule refused the request before the
          // API saw it (main/edge-challenge.ts). It fires on the password
          // alone, so this is true whether or not the password was correct.
          return { ok: false, error: t("sign-in.error.passwordOnLeakedList"), reason: "challenge" };
        }
        if (err instanceof ApiError && err.status === 401) {
          return { ok: false, error: t("sign-in.error.incorrectEmailOrPassword"), reason: "invalid" };
        }
        // The account exists but its email was never verified (sign-up was
        // abandoned before the code). The form moves to the verify screen
        // rather than showing a message with nothing to act on.
        if (isEmailUnverifiedError(err)) {
          return { ok: false, error: "", reason: "unverified" };
        }
        if (!(err instanceof ApiError)) console.error("Login error:", err);
        return { ok: false, error: authErrorMessage(err, t("sign-in.error.couldNotSignYouIn")) };
      }
    },
    [refreshUser],
  );

  // If the session ends WITHOUT an explicit logout (401 during refreshUser or
  // the boot check), run the same teardown so the next account never sees this
  // account's caches. prevUserRef distinguishes "was signed in, now isn't"
  // from the initial user=null state.
  const prevUserRef = useRef<User | null>(null);
  useEffect(() => {
    if (prevUserRef.current && !user) {
      resetSessionState();
    }
    // The Finder location follows whoever is signed in. A fresh sign-in re-mints
    // the extension's session, because anything stored across a sign-out is
    // already dead server-side; a boot or a profile refresh keeps what is
    // stored, so relaunching the app does not spend the mint rate limit. Sign-out
    // teardown is the main process's job, in auth:clear-session.
    if (user) {
      const fresh = freshSignInRef.current;
      freshSignInRef.current = false;
      // Promise.resolve, because a preload older than this API returns undefined
      // and an effect that throws takes the whole tree down.
      void Promise.resolve(window.electronAPI?.fileProvider?.link(user.id, fresh)).catch(() => {});
    }
    prevUserRef.current = user;
  }, [user]);

  // Sign out was pressed: the 401s that follow must not keep what it removes.
  const signingOutRef = useRef(false);

  const logout = useCallback(async () => {
    signingOutRef.current = true;
    // Server-side: invalidate session in DB + KV cache
    try {
      await api.post("/api/auth/logout");
    } catch {
      // ignore - best-effort
    }
    // Clear the Electron cookie. This triggers the cookies.on("changed")
    // listener in the main process which calls syncEngine.stop() -
    // stopping all watchers, pollers, and timers automatically.
    // Don't call pauseAllSync() here - that persists pausedGlobally=true
    // to disk, which would prevent sync from starting on the next login.
    await wipeStorage(() => window.electronAPI.clearSession(), null);
    setUser(null);
    resetSessionState();
    // Hard guarantee: reload the renderer so NOTHING from this session survives
    // in memory - Chromium's in-process image cache (the stale-avatar culprit),
    // module-level state, and any stray promise chains all die here. The app
    // boots onto onboarding because the session cookie is already cleared.
    window.location.hash = "#/onboarding";
    window.location.reload();
  }, []);

  // A session can end without this app doing anything: an admin revokes it
  // from the portal, the user ends it from another device, or it expires.
  // Before this, the renderer checked /api/me once at boot and never again,
  // so a revoked session kept a fully usable, signed-in UI on screen. Three
  // signals now converge here (see session-loss.ts): any API 401, the sync
  // engine's own 401 over IPC, and a periodic + on-focus re-check for an idle
  // window. Each is confirmed against /api/me before tearing down, so one
  // flaky response cannot sign anyone out.
  const userRef = useRef<User | null>(null);
  userRef.current = user;
  const checkingRef = useRef(false);
  const lastCheckRef = useRef(0);

  const endSession = useCallback(async (notice: string, userId: string) => {
    try { sessionStorage.setItem(SIGNED_OUT_NOTICE_KEY, notice); } catch { /* storage unavailable */ }
    // Same teardown as logout(): drop the stale cookie (which also stops the
    // sync engine), wipe caches, and reload so nothing of this account
    // survives in memory. The server side is already gone. Only unsaved
    // editor text is kept for this person: nobody has asked them about it.
    const keepFor = signingOutRef.current ? null : userId;
    try { await wipeStorage(() => window.electronAPI.clearSession(), keepFor); } catch { /* best effort */ }
    setUser(null);
    resetSessionState();
    window.location.hash = "#/onboarding";
    window.location.reload();
  }, []);

  const confirmSession = useCallback(async (opts: { throttle: boolean }) => {
    // Noted now: another request that got the 401 may forget them meanwhile.
    const person = userRef.current;
    if (!person || checkingRef.current) return;
    // Focus and the timer are throttled; a reported 401 always re-checks.
    if (opts.throttle && Date.now() - lastCheckRef.current < 30_000) return;
    checkingRef.current = true;
    lastCheckRef.current = Date.now();
    try {
      await api.get("/api/me");
    } catch (err) {
      // Only a confirmed 401 ends the session. Network blips and 5xx keep
      // the user signed in, exactly like refreshUser above.
      if (err instanceof ApiError && err.status === 401) {
        await endSession(t("common.label.yourSessionWasEndedPleaseSignInAgain"), person.id);
      }
    } finally {
      checkingRef.current = false;
    }
  }, [endSession]);

  useEffect(() => {
    const offSignal = sessionLoss.subscribe(() => { void confirmSession({ throttle: false }); });
    // Optional: component tests render this provider without a preload bridge.
    const offIpc = window.electronAPI?.onSessionExpired?.(() => { void confirmSession({ throttle: false }); });
    const onFocus = () => { void confirmSession({ throttle: true }); };
    window.addEventListener("focus", onFocus);
    // The periodic check exists so a session revoked elsewhere does not keep
    // showing this account's files on screen. A hidden window shows nothing,
    // so its timer is cleared (a hidden tray window used to wake every 5
    // minutes for days) and a tick that came due while hidden is owed: the
    // moment the window is visible again it checks at once, unthrottled,
    // before anyone can act on stale data. Reported 401s (API calls, the sync
    // engine) still end the session immediately, hidden or not.
    const stopTimer = startSessionCheckTimer(SESSION_CHECK_INTERVAL_MS, (owed) => {
      void confirmSession({ throttle: !owed });
    });
    return () => {
      offSignal();
      offIpc?.();
      window.removeEventListener("focus", onFocus);
      stopTimer();
    };
  }, [confirmSession]);

  // After the teardown reload, say why the user is looking at the sign-in
  // screen. The Toaster is a child of this provider, so it is mounted by the
  // time this effect runs.
  useEffect(() => {
    let notice: string | null = null;
    try {
      notice = sessionStorage.getItem(SIGNED_OUT_NOTICE_KEY);
      if (notice) sessionStorage.removeItem(SIGNED_OUT_NOTICE_KEY);
    } catch { /* storage unavailable */ }
    if (notice) toast.info(t("common.label.signedOut"), { description: notice });
  }, []);

  return (
    <AuthContext.Provider
      value={{
        user,
        isLoading,
        isAuthenticated: !!user,
        login,
        logout,
        refreshUser,
        maintenance,
        clearMaintenance,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth(): AuthState {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used within AuthProvider");
  return ctx;
}
