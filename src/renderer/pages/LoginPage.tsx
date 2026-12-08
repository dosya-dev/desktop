import { useState, useRef, useEffect, type FormEvent, useId } from "react";
import { Link, Navigate, useLocation, useNavigate } from "react-router-dom";
import { useAuth } from "@/lib/auth-context";
import { runNativeAppleSignIn } from "@/lib/apple-sign-in";
import { ipc } from "@/lib/ipc";
import { Logo } from "@/components/Logo";
import { LegalNotice } from "@/components/LegalNotice";
import { useAuthDirection } from "@/lib/auth-direction";
import { useT } from "@/lib/i18n";
import { useOnClosedToTray } from "@/lib/use-closed-to-tray";
import { trackEvent } from "@/lib/analytics";

export function LoginPage() {
  const fid = useId();
  const t = useT();
  const { login, refreshUser, isAuthenticated, isLoading: authLoading } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  // Sign-up's "Sign in instead" hands the address over so it is not retyped.
  const handedEmail = (location.state as { email?: unknown } | null)?.email;
  // Set by the verify screen after a successful code, so the user knows the
  // verification worked and what to do next.
  const justVerified = (location.state as { verified?: unknown } | null)?.verified === true;
  const [email, setEmail] = useState(typeof handedEmail === "string" ? handedEmail : "");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  // Set only for a request that never got an answer: the form then offers
  // a retry next to the message instead of leaving a dead end.
  const [canRetry, setCanRetry] = useState(false);
  const [loading, setLoading] = useState(false);
  const [showPassword, setShowPassword] = useState(false);

  // Closing the window only hides it to the tray, so this form outlives it.
  // Never keep a typed password (or a stale error) for whoever reopens the
  // app (QA TC-004/TC-010). The email stays: it is not a secret and saves
  // retyping. Nothing on this page is written to disk.
  useOnClosedToTray(() => {
    setPassword("");
    setShowPassword(false);
    setError("");
    setCanRetry(false);
  });

  // Pending OAuth teardown (IPC listener + 2-min timeout). Held in a ref so we
  // can tear it down when the flow completes AND if the page unmounts first -
  // otherwise the timer would fire on an unmounted component.
  const oauthCleanup = useRef<(() => void) | null>(null);
  useEffect(() => () => oauthCleanup.current?.(), []);
  // Every hook must run before the redirect below: an early return above a
  // hook makes the authenticated re-render call fewer hooks than the first
  // one did, and React throws #300 (Sentry dosya-desktop 149708526).
  const authDir = useAuthDirection();

  // Already logged in - skip login page and go straight to dashboard
  if (!authLoading && isAuthenticated) {
    return <Navigate to="/dashboard" replace />;
  }

  async function submit() {
    setError("");
    setCanRetry(false);
    setLoading(true);

    const result = await login(email, password);
    setLoading(false);

    if (result.ok) {
      navigate("/dashboard");
    } else if (result.requires_2fa) {
      navigate("/2fa", { state: { email, method: result.twofa_method } });
    } else if (result.reason === "unverified") {
      navigate("/verify", { state: { email, fromSignIn: true } });
    } else {
      setError(result.error || t("sign-in.error.couldNotSignYouIn"));
      setCanRetry(result.reason === "network");
    }
  }

  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    void submit();
  }

  /**
   * "Continue with Apple". Apple's own provider must finish inside the app
   * (App Review, guideline 4, 2026-11-11), so on an entitled macOS build this
   * runs the native sheet and posts its proof; the server answers with the
   * same cookie-or-2FA shapes the password form gets. Anywhere the sheet does
   * not exist, the browser flow below is what Google and GitHub use too.
   */
  async function handleApple() {
    setError("");
    setCanRetry(false);
    setLoading(true);
    const result = await runNativeAppleSignIn();
    switch (result.kind) {
      case "unavailable":
        setLoading(false);
        return handleOAuth("apple");
      case "dismissed":
        setLoading(false);
        return;
      case "2fa":
        setLoading(false);
        navigate("/2fa", { state: { email: "", method: result.method } });
        return;
      case "failed":
        console.error("Apple sign-in failed:", result.error);
        setLoading(false);
        setError(t("sign-in.error.couldNotSignYouIn"));
        return;
      case "signed-in":
        try {
          await window.electronAPI.waitForSession();
          await refreshUser(true);
          trackEvent("login", { method: "apple" });
          navigate("/dashboard");
        } catch (err) {
          console.error("Apple sign-in completion failed:", err);
          setError(t("sign-in.error.couldNotSignYouIn"));
        } finally {
          setLoading(false);
        }
    }
  }

  async function handleOAuth(provider: string) {
    setError("");
    setLoading(true);

    // Open the system browser for OAuth - user is already logged into Google/GitHub there.
    // beginOAuth mints a single-use nonce in the main process and returns the
    // provider URL carrying it; the dosya://auth/callback is only accepted if it
    // echoes that nonce back. The server redirects to dosya://auth/callback?token=…&state=…
    //
    // Both calls can fail (an unknown provider throws in the main process; the
    // window-open handler can refuse). Unguarded, the failure escaped as an
    // unhandled rejection and left `loading` stuck true, so the button just span
    // forever with nothing on screen to explain it.
    try {
      const oauthUrl = await window.electronAPI.beginOAuth(provider);
      // Open in system browser (Chrome, Firefox, etc.)
      window.open(oauthUrl, "_blank");
    } catch (err) {
      // The main-process error is technical ("Error invoking remote
      // method..."); the log keeps it, the user gets a sentence.
      console.error("OAuth start failed:", err);
      setLoading(false);
      // The sentence takes a brand name; "passkey" is a common noun that would
      // appear untranslated and uninflected inside it.
      setError(
        provider === "passkey"
          ? t("sign-in.error.couldNotSignYouIn")
          : t("sign-in.error.couldNotStartProviderSignInPleaseTryAgain", { provider }),
      );
      return;
    }

    // Tear down any previous in-flight attempt before starting a new one.
    oauthCleanup.current?.();

    // Listen for the callback from the main process
    const unsub = window.electronAPI.onOAuthComplete(async () => {
      oauthCleanup.current?.();
      oauthCleanup.current = null;
      try {
        await window.electronAPI.waitForSession();
        await refreshUser(true);
        // The browser finished a provider or passkey sign-in and handed it back.
        trackEvent("login", { method: "browser" });
        navigate("/dashboard");
      } catch (err) {
        console.error("OAuth completion failed:", err);
        setError(t("sign-in.error.couldNotSignYouIn"));
      } finally {
        setLoading(false);
      }
    });

    // Timeout after 2 minutes if the user doesn't complete OAuth
    const timer = setTimeout(() => {
      oauthCleanup.current?.();
      oauthCleanup.current = null;
      setLoading(false);
      setError(t("sign-in.error.browserSignInDidNotFinish"));
    }, 120_000);

    // One combined teardown for both the listener and the timer.
    oauthCleanup.current = () => {
      unsub();
      clearTimeout(timer);
    };
  }

  return (
    <div
      data-auth-dir={authDir}
      className="bg-grid flex h-screen flex-col items-center overflow-y-auto py-8 [justify-content:safe_center] bg-[var(--color-bg-secondary)]"
    >
      <div className="auth-step mb-6 flex items-center gap-2.5">
        <Logo className="h-9 w-9" />
        <span className="text-xl font-semibold">dosya.dev</span>
      </div>
      <div className="auth-step w-full max-w-sm rounded-xl bg-[var(--color-bg)] p-8 shadow-sm border" style={{ borderColor: "var(--color-border)" }}>
        <div className="mb-6 text-center">
          <h1 className="text-2xl font-semibold">{t("common.heading.welcomeBack")}</h1>
          <p className="mt-1 text-sm text-[var(--color-text-secondary)]">
            {t("sign-in.label.signInToYourDosyaAccount")}
          </p>
        </div>

        {justVerified && !error && (
          <div role="status" className="mb-4 rounded-lg bg-green-50 px-4 py-3 text-sm text-green-700">
            {t("sign-in.notice.emailVerifiedSignIn")}
          </div>
        )}
        {error && (
          <div id={`${fid}-error`} role="alert" className="mb-4 rounded-lg bg-red-50 px-4 py-3 text-sm text-[var(--color-danger-banner-ink)]">
            {error}
            {canRetry && (
              <button
                type="button"
                onClick={() => void submit()}
                disabled={loading}
                className="ms-1 font-medium underline disabled:opacity-50"
              >
                {t("common.action.tryAgain")}
              </button>
            )}
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
            <label htmlFor={`${fid}-email`} className="mb-1 block text-sm font-medium">{t("common.label.email")}</label>
            <input
              id={`${fid}-email`}
              autoComplete="email"
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? `${fid}-error` : undefined}
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              required
              className="w-full rounded-lg border px-3 py-2 text-sm outline-none focus:border-[var(--color-primary)] focus:ring-1 focus:ring-[var(--color-primary)]"
              style={{ borderColor: "var(--color-border)" }}
              placeholder={t("common.placeholder.youExampleCom")}
            />
          </div>

          <div>
            <div className="mb-1 flex items-center justify-between">
              <label htmlFor={`${fid}-password`} className="text-sm font-medium">{t("common.label.password")}</label>
              <Link
                to="/forgot-password"
                className="text-xs text-[var(--color-primary-text)] hover:underline"
              >
                {t("sign-in.action.forgotPassword")}
              </Link>
            </div>
            <div className="relative">
              <input
                id={`${fid}-password`}
                autoComplete="current-password"
                aria-invalid={error ? true : undefined}
                aria-describedby={error ? `${fid}-error` : undefined}
                type={showPassword ? "text" : "password"}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                required
                className="w-full rounded-lg border px-3 py-2 pe-10 text-sm outline-none focus:border-[var(--color-primary)] focus:ring-1 focus:ring-[var(--color-primary)]"
                style={{ borderColor: "var(--color-border)" }}
                placeholder={t("sign-in.placeholder.enterYourPassword")}
              />
              <button
                type="button"
                onClick={() => setShowPassword(!showPassword)}
                aria-label={showPassword ? t("common.accessibility.hidePassword") : t("common.accessibility.showPassword")}
                className="absolute inset-e-2.5 top-1/2 -translate-y-1/2 text-[var(--color-text-muted)] hover:text-[var(--color-text-secondary)]"
                tabIndex={-1}
              >
                {showPassword ? (
                  <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M17.94 17.94A10.07 10.07 0 0112 20c-7 0-11-8-11-8a18.45 18.45 0 015.06-5.94" />
                    <path d="M9.9 4.24A9.12 9.12 0 0112 4c7 0 11 8 11 8a18.5 18.5 0 01-2.16 3.19" />
                    <line x1="1" y1="1" x2="23" y2="23" />
                  </svg>
                ) : (
                  <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" />
                    <circle cx="12" cy="12" r="3" />
                  </svg>
                )}
              </button>
            </div>
          </div>

          <button
            type="submit"
            disabled={loading}
            className="w-full rounded-lg px-4 py-2.5 text-sm font-medium text-[var(--color-primary-fg)] transition-colors disabled:opacity-50"
            style={{
              background: loading
                ? "var(--color-primary-hover)"
                : "var(--color-primary)",
            }}
          >
            {loading ? t("sign-in.action.signingIn") : t("common.action.signIn")}
          </button>
        </form>

        <div className="my-5 flex items-center gap-3">
          <div className="h-px flex-1 bg-[var(--color-border)]" />
          <span className="text-xs text-[var(--color-text-muted)]">{t("common.label.or")}</span>
          <div className="h-px flex-1 bg-[var(--color-border)]" />
        </div>

        <div className="space-y-2">
          <button
            onClick={() => handleOAuth("google")}
            className="flex w-full items-center justify-center gap-2 rounded-lg border px-4 py-2.5 text-sm font-medium hover:bg-[var(--color-bg-secondary)] transition-colors"
            style={{ borderColor: "var(--color-border)" }}
          >
            <svg aria-hidden="true" width="18" height="18" viewBox="0 0 18 18">
              <path
                d="M17.64 9.2c0-.637-.057-1.251-.164-1.84H9v3.481h4.844a4.14 4.14 0 01-1.796 2.716v2.259h2.908c1.702-1.567 2.684-3.875 2.684-6.615z"
                fill="#4285F4"
              />
              <path
                d="M9 18c2.43 0 4.467-.806 5.956-2.18l-2.908-2.259c-.806.54-1.837.86-3.048.86-2.344 0-4.328-1.584-5.036-3.711H.957v2.332A8.997 8.997 0 009 18z"
                fill="#34A853"
              />
              <path
                d="M3.964 10.71A5.41 5.41 0 013.682 9c0-.593.102-1.17.282-1.71V4.958H.957A8.997 8.997 0 000 9c0 1.452.348 2.827.957 4.042l3.007-2.332z"
                fill="#FBBC05"
              />
              <path
                d="M9 3.58c1.321 0 2.508.454 3.44 1.345l2.582-2.58C13.463.891 11.426 0 9 0A8.997 8.997 0 00.957 4.958L3.964 7.29C4.672 5.163 6.656 3.58 9 3.58z"
                fill="#EA4335"
              />
            </svg>
            {t("common.action.continueWithGoogle")}
          </button>
          <button
            onClick={() => handleOAuth("github")}
            className="flex w-full items-center justify-center gap-2 rounded-lg border px-4 py-2.5 text-sm font-medium hover:bg-[var(--color-bg-secondary)] transition-colors"
            style={{ borderColor: "var(--color-border)" }}
          >
            <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="currentColor">
              <path d="M12 0c-6.626 0-12 5.373-12 12 0 5.302 3.438 9.8 8.207 11.387.599.111.793-.261.793-.577v-2.234c-3.338.726-4.033-1.416-4.033-1.416-.546-1.387-1.333-1.756-1.333-1.756-1.089-.745.083-.729.083-.729 1.205.084 1.839 1.237 1.839 1.237 1.07 1.834 2.807 1.304 3.492.997.107-.775.418-1.305.762-1.604-2.665-.305-5.467-1.334-5.467-5.931 0-1.311.469-2.381 1.236-3.221-.124-.303-.535-1.524.117-3.176 0 0 1.008-.322 3.301 1.23.957-.266 1.983-.399 3.003-.404 1.02.005 2.047.138 3.006.404 2.291-1.552 3.297-1.23 3.297-1.23.653 1.653.242 2.874.118 3.176.77.84 1.235 1.911 1.235 3.221 0 4.609-2.807 5.624-5.479 5.921.43.372.823 1.102.823 2.222v3.293c0 .319.192.694.801.576 4.765-1.589 8.199-6.086 8.199-11.386 0-6.627-5.373-12-12-12z" />
            </svg>
            {t("common.action.continueWithGitHub")}
          </button>
          <button
            onClick={() => void handleApple()}
            className="flex w-full items-center justify-center gap-2 rounded-lg border px-4 py-2.5 text-sm font-medium hover:bg-[var(--color-bg-secondary)] transition-colors"
            style={{ borderColor: "var(--color-border)" }}
          >
            {/* currentColor so the mark inverts with the active theme, the way
                the GitHub mark above does. Apple's button guidelines allow this
                white-outline variant with "Continue with Apple". */}
            <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="currentColor">
              <path d="M17.05 12.536c-.02-2.29 1.87-3.39 1.955-3.443-1.065-1.558-2.72-1.771-3.31-1.795-1.41-.142-2.75.83-3.465.83-.714 0-1.816-.81-2.986-.788-1.536.023-2.953.893-3.743 2.267-1.596 2.766-.408 6.86 1.146 9.105.76 1.099 1.667 2.334 2.856 2.29 1.145-.046 1.577-.741 2.962-.741 1.385 0 1.774.741 2.986.718 1.233-.02 2.014-1.12 2.768-2.223.873-1.275 1.232-2.51 1.253-2.573-.027-.012-2.404-.922-2.428-3.657zM14.79 5.518c.632-.766 1.058-1.832.942-2.894-.91.037-2.013.606-2.665 1.371-.586.679-1.099 1.764-.96 2.805 1.015.079 2.05-.516 2.683-1.282z" />
            </svg>
            {t("common.action.continueWithApple")}
          </button>
          <button
            onClick={() => handleOAuth("passkey")}
            className="flex w-full items-center justify-center gap-2 rounded-lg border px-4 py-2.5 text-sm font-medium hover:bg-[var(--color-bg-secondary)] transition-colors"
            style={{ borderColor: "var(--color-border)" }}
          >
            <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <circle cx="7.5" cy="15.5" r="5.5" />
              <path d="M11.5 11.5 21 2M16 7l3 3M19 4l2 2" />
            </svg>
            {t("sign-in.action.signInWithAPasskey")}
          </button>
        </div>

        <LegalNotice className="mt-6" />

        <p className="mt-4 text-center text-sm text-[var(--color-text-secondary)]">
          {t("sign-in.description.donTHaveAnAccount")}{" "}
          <Link
            to="/signup"
            className="font-medium text-[var(--color-primary-text)] hover:underline"
          >
            {t("sign-in.action.signUp")}
          </Link>
        </p>
      </div>
    </div>
  );
}
