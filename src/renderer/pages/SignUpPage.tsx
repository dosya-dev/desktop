import { useState, useRef, useEffect, type FormEvent, useId } from "react";
import { Link, useNavigate } from "react-router-dom";
import { Eye, EyeOff } from "lucide-react";
import { api, ApiError, isEdgeChallengeError } from "@/lib/api-client";
import { authErrorMessage } from "@/lib/auth-error";
import { useAuth } from "@/lib/auth-context";
import { runNativeAppleSignIn } from "@/lib/apple-sign-in";
import { isValidEmail } from "@dosya-dev/shared";
import { Logo } from "@/components/Logo";
import { LegalConsent, LegalNotice } from "@/components/LegalNotice";
import { useAuthDirection } from "@/lib/auth-direction";
import { useT } from "@/lib/i18n";
import { computeDeviceSignal } from "@/lib/device-signal";
import { passwordError as checkPassword } from "@/lib/password-error";
import { useOnClosedToTray } from "@/lib/use-closed-to-tray";

export function SignUpPage() {
  const fid = useId();
  const t = useT();
  const { refreshUser } = useAuth();
  const navigate = useNavigate();
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [terms, setTerms] = useState(false);
  const [error, setError] = useState("");
  // The address already has an account: offer the sign-in screen with it.
  const [accountExists, setAccountExists] = useState(false);
  const [loading, setLoading] = useState(false);
  // Email sign-up is switched on and off from the admin dashboard, and the API
  // refuses it when off. Null while asking, so the form never flashes up and
  // vanishes; if the question itself fails, show the form and let the server
  // have the final say.
  const [emailSignupOpen, setEmailSignupOpen] = useState<boolean | null>(null);
  useEffect(() => {
    let live = true;
    api.get<{ email_signup?: unknown }>("/api/auth/signup")
      .then((d) => { if (live) setEmailSignupOpen(d.email_signup !== false); })
      .catch(() => { if (live) setEmailSignupOpen(true); });
    return () => { live = false; };
  }, []);

  // Closing the window hides it to the tray and keeps this form alive. Drop
  // the password and any stale error so reopening the app starts clean (QA
  // TC-010); nothing here is ever written to disk.
  useOnClosedToTray(() => {
    setPassword("");
    setShowPassword(false);
    setError("");
    setAccountExists(false);
  });

  // Pending OAuth teardown (IPC listener + 2-min timeout). Held in a ref so we
  // can tear it down when the flow completes AND if the page unmounts first -
  // otherwise the timer would fire on an unmounted component.
  const oauthCleanup = useRef<(() => void) | null>(null);
  useEffect(() => () => oauthCleanup.current?.(), []);

  /**
   * One handler for all three providers.
   *
   * Google and GitHub each carried their own copy of this; adding Apple as a
   * third would have meant three places to keep in step. The main process
   * already accepts every provider name it is given (see the allowlist in
   * main/index.ts), so the only per-provider thing left is the button.
   *
   * Uses the same system-browser flow as the login page. This page used to call
   * the in-app popup (`ipc.oauth`), whose navigation allow-list compared URLs
   * with `startsWith` and so accepted attacker-registered lookalikes such as
   * `accounts.google.com.evil.example`. That handler is gone; the browser owns
   * the provider UI, and the callback is only accepted if it echoes back the
   * single-use nonce minted here.
   */
  /**
   * "Continue with Apple" runs Apple's own sheet inside the app where the
   * build is entitled to show it (App Review, guideline 4, 2026-11-11), and
   * the browser flow below everywhere else. Same handler shape as the login
   * page, with this page's words.
   */
  async function runApple() {
    setError("");
    setLoading(true);
    const result = await runNativeAppleSignIn();
    switch (result.kind) {
      case "unavailable":
        setLoading(false);
        return runOAuth("apple");
      case "dismissed":
        setLoading(false);
        return;
      case "2fa":
        // An existing account with 2FA signed in through the sign-up page.
        setLoading(false);
        navigate("/2fa", { state: { email: "", method: result.method } });
        return;
      case "failed":
        console.error("Apple sign-up failed:", result.error);
        setLoading(false);
        setError(t("sign-up.error.couldNotCreateYourAccount"));
        return;
      case "signed-in":
        try {
          await window.electronAPI.waitForSession();
          await refreshUser(true);
          navigate("/dashboard");
        } catch (err) {
          console.error("Apple sign-up completion failed:", err);
          setError(t("sign-up.error.couldNotCreateYourAccount"));
        } finally {
          setLoading(false);
        }
    }
  }

  async function runOAuth(provider: "google" | "github" | "apple") {
    setError("");
    setLoading(true);

    try {
      const oauthUrl = await window.electronAPI.beginOAuth(provider);
      // Open in system browser (Chrome, Firefox, etc.)
      window.open(oauthUrl, "_blank");
    } catch (err) {
      // Technical main-process text stays in the log, not on the form.
      console.error("OAuth start failed:", err);
      setLoading(false);
      setError(t("sign-up.error.couldNotStartProviderSignUpPleaseTryAgain", { provider }));
      return;
    }

    // Tear down any previous in-flight attempt before starting a new one.
    oauthCleanup.current?.();

    const unsub = window.electronAPI.onOAuthComplete(async () => {
      oauthCleanup.current?.();
      oauthCleanup.current = null;
      try {
        await window.electronAPI.waitForSession();
        await refreshUser(true);
        navigate("/dashboard");
      } catch (err) {
        console.error("OAuth completion failed:", err);
        setError(t("sign-up.error.couldNotCreateYourAccount"));
      } finally {
        setLoading(false);
      }
    });

    // Timeout after 2 minutes if the user doesn't complete OAuth
    const timer = setTimeout(() => {
      oauthCleanup.current?.();
      oauthCleanup.current = null;
      setLoading(false);
      setError(t("sign-up.error.browserSignUpDidNotFinish"));
    }, 120_000);

    // One combined teardown for both the listener and the timer.
    oauthCleanup.current = () => {
      unsub();
      clearTimeout(timer);
    };
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setError("");
    setAccountExists(false);

    if (!terms) {
      setError(t("sign-up.error.acceptTheTermsToCreateAnAccount"));
      return;
    }

    if (!isValidEmail(email)) {
      setError(t("common.error.pleaseEnterAValidEmailAddress"));
      return;
    }

    const passwordError = checkPassword(password, email.trim());
    if (passwordError) {
      setError(passwordError);
      return;
    }

    setLoading(true);
    try {
      // `terms` is required by the endpoint, which records the acceptance
      // against the new user row. Submission is gated on the checkbox above.
      // `device_id` feeds the sign-up cooldown (lib/device-signal.ts).
      const deviceId = await computeDeviceSignal();
      await api.post("/api/auth/signup", {
        name, email, password, terms: true,
        ...(deviceId ? { device_id: deviceId } : {}),
      });
      navigate("/verify", { state: { email } });
    } catch (err) {
      // QA TC-009: a request that never got a readable answer used to land in
      // the generic branch as "An unexpected error occurred".
      if (isEdgeChallengeError(err)) {
        // Cloudflare's leaked-credential rule, on the password field alone.
        setError(t("sign-up.error.passwordOnLeakedList"));
      } else {
        // 409 is the API's "An account with this email already exists" - the
        // same answer the web sign-up shows, so no new enumeration surface.
        setError(authErrorMessage(err, t("sign-up.error.couldNotCreateYourAccount")));
        setAccountExists(err instanceof ApiError && err.status === 409);
      }
    } finally {
      setLoading(false);
    }
  }

  const authDir = useAuthDirection();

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
          <h1 className="text-2xl font-semibold">{t("sign-up.heading.createAnAccount")}</h1>
          <p className="mt-1 text-sm text-[var(--color-text-secondary)]">
            {t("sign-up.label.getStartedWithDosya")}
          </p>
        </div>

        {error && (
          <div id={`${fid}-error`} role="alert" className="mb-4 rounded-lg bg-red-50 px-4 py-3 text-sm text-[var(--color-danger-banner-ink)]">
            {error}
            {accountExists && (
              <>
                {" "}
                <Link
                  to="/login"
                  state={{ email }}
                  className="font-medium underline"
                >
                  {t("sign-up.action.signInInstead")}
                </Link>
              </>
            )}
          </div>
        )}

        {emailSignupOpen === true && (<>
        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
            <label htmlFor={`${fid}-name`} className="mb-1 block text-sm font-medium">{t("sign-up.label.name.person")}</label>
            <input
              id={`${fid}-name`}
              autoComplete="name"
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              required
              className="w-full rounded-lg border px-3 py-2 text-sm outline-none focus:border-[var(--color-primary)] focus:ring-1 focus:ring-[var(--color-primary)]"
              style={{ borderColor: "var(--color-border)" }}
              placeholder={t("sign-up.placeholder.yourName")}
            />
          </div>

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
            <label htmlFor={`${fid}-password`} className="mb-1 block text-sm font-medium">{t("common.label.password")}</label>
            {/* Reveal toggle, same as the login form. A signup field enforcing
                four character classes is the one most worth being able to read
                back before submitting. */}
            <div className="relative">
              <input
                id={`${fid}-password`}
                autoComplete="new-password"
                aria-invalid={error ? true : undefined}
                aria-describedby={error ? `${fid}-error` : undefined}
                type={showPassword ? "text" : "password"}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                required
                className="w-full rounded-lg border px-3 py-2 pe-10 text-sm outline-none focus:border-[var(--color-primary)] focus:ring-1 focus:ring-[var(--color-primary)]"
                style={{ borderColor: "var(--color-border)" }}
                placeholder={t("common.placeholder.min8Characters")}
              />
              <button
                type="button"
                onClick={() => setShowPassword((v) => !v)}
                aria-label={showPassword ? t("common.accessibility.hidePassword") : t("common.accessibility.showPassword")}
                className="absolute inset-e-2.5 top-1/2 -translate-y-1/2 text-[var(--color-text-muted)] transition-colors hover:text-[var(--color-text-secondary)]"
                tabIndex={-1}
              >
                {showPassword ? <EyeOff size={16} /> : <Eye size={16} />}
              </button>
            </div>
            <p className="mt-1 text-xs text-[var(--color-text-muted)]">
              {t("common.description.atLeast8CharactersAMemorablePassphraseWorksWell")}
            </p>
          </div>

          {/* The consent point for this client. Both documents are named here:
              the Terms are the contract, the Privacy Policy is the notice owed
              at the moment personal data is collected. */}
          <label className="flex items-start gap-2 text-sm text-[var(--color-text-secondary)]">
            <input
              type="checkbox"
              checked={terms}
              onChange={(e) => setTerms(e.target.checked)}
              className="mt-0.5 size-4 shrink-0 accent-[var(--color-primary)]"
            />
            <span>
              <LegalConsent />
            </span>
          </label>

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
            {loading ? t("sign-up.status.creatingAccount") : t("sign-up.action.createAccount")}
          </button>
        </form>

        <div className="my-5 flex items-center gap-3">
          <div className="h-px flex-1 bg-[var(--color-border)]" />
          <span className="text-xs text-[var(--color-text-muted)]">{t("common.label.or")}</span>
          <div className="h-px flex-1 bg-[var(--color-border)]" />
        </div>
        </>)}

        <div className="space-y-2">
          <button
            onClick={() => runOAuth("google")}
            disabled={loading}
            className="flex w-full items-center justify-center gap-2 rounded-lg border px-4 py-2.5 text-sm font-medium hover:bg-[var(--color-bg-secondary)] transition-colors disabled:opacity-50"
            style={{ borderColor: "var(--color-border)" }}
          >
            <svg aria-hidden="true" width="18" height="18" viewBox="0 0 18 18">
              <path d="M17.64 9.2c0-.637-.057-1.251-.164-1.84H9v3.481h4.844a4.14 4.14 0 01-1.796 2.716v2.259h2.908c1.702-1.567 2.684-3.875 2.684-6.615z" fill="#4285F4" />
              <path d="M9 18c2.43 0 4.467-.806 5.956-2.18l-2.908-2.259c-.806.54-1.837.86-3.048.86-2.344 0-4.328-1.584-5.036-3.711H.957v2.332A8.997 8.997 0 009 18z" fill="#34A853" />
              <path d="M3.964 10.71A5.41 5.41 0 013.682 9c0-.593.102-1.17.282-1.71V4.958H.957A8.997 8.997 0 000 9c0 1.452.348 2.827.957 4.042l3.007-2.332z" fill="#FBBC05" />
              <path d="M9 3.58c1.321 0 2.508.454 3.44 1.345l2.582-2.58C13.463.891 11.426 0 9 0A8.997 8.997 0 00.957 4.958L3.964 7.29C4.672 5.163 6.656 3.58 9 3.58z" fill="#EA4335" />
            </svg>
            {t("common.action.continueWithGoogle")}
          </button>
          <button
            onClick={() => runOAuth("github")}
            disabled={loading}
            className="flex w-full items-center justify-center gap-2 rounded-lg border px-4 py-2.5 text-sm font-medium hover:bg-[var(--color-bg-secondary)] transition-colors disabled:opacity-50"
            style={{ borderColor: "var(--color-border)" }}
          >
            <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="currentColor">
              <path d="M12 0c-6.626 0-12 5.373-12 12 0 5.302 3.438 9.8 8.207 11.387.599.111.793-.261.793-.577v-2.234c-3.338.726-4.033-1.416-4.033-1.416-.546-1.387-1.333-1.756-1.333-1.756-1.089-.745.083-.729.083-.729 1.205.084 1.839 1.237 1.839 1.237 1.07 1.834 2.807 1.304 3.492.997.107-.775.418-1.305.762-1.604-2.665-.305-5.467-1.334-5.467-5.931 0-1.311.469-2.381 1.236-3.221-.124-.303-.535-1.524.117-3.176 0 0 1.008-.322 3.301 1.23.957-.266 1.983-.399 3.003-.404 1.02.005 2.047.138 3.006.404 2.291-1.552 3.297-1.23 3.297-1.23.653 1.653.242 2.874.118 3.176.77.84 1.235 1.911 1.235 3.221 0 4.609-2.807 5.624-5.479 5.921.43.372.823 1.102.823 2.222v3.293c0 .319.192.694.801.576 4.765-1.589 8.199-6.086 8.199-11.386 0-6.627-5.373-12-12-12z" />
            </svg>
            {t("common.action.continueWithGitHub")}
          </button>
          {/* Bordered like its neighbours rather than web's filled black
              button: this app ships eight themes, and a hardcoded black
              surface is unreadable in several of them. */}
          <button
            onClick={() => void runApple()}
            disabled={loading}
            className="flex w-full items-center justify-center gap-2 rounded-lg border px-4 py-2.5 text-sm font-medium hover:bg-[var(--color-bg-secondary)] transition-colors disabled:opacity-50"
            style={{ borderColor: "var(--color-border)" }}
          >
            <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
              <path d="M17.05 20.28c-.98.95-2.05.8-3.08.35-1.09-.46-2.09-.48-3.24 0-1.44.62-2.2.44-3.06-.35C2.79 14.25 3.51 5.88 9.05 5.6c1.35.07 2.29.74 3.08.8 1.18-.24 2.31-.93 3.57-.84 1.51.12 2.65.72 3.4 1.8-3.12 1.87-2.38 5.98.48 7.13-.57 1.5-1.31 2.99-2.54 4.1l.01-.31zM12.03 5.5C11.88 3.24 13.71 1.38 15.82 1.2c.29 2.58-2.34 4.5-3.79 4.3z" />
            </svg>
            {t("common.action.continueWithApple")}
          </button>
        </div>

        {/* Covers the OAuth buttons, which create a real account without ever
            touching the consent checkbox inside the form. */}
        <LegalNotice className="mt-6" />

        <p className="mt-4 text-center text-sm text-[var(--color-text-secondary)]">
          {t("sign-up.description.alreadyHaveAnAccount")}{" "}
          <Link
            to="/login"
            className="font-medium text-[var(--color-primary-text)] hover:underline"
          >
            {t("common.action.signIn")}
          </Link>
        </p>
      </div>
    </div>
  );
}
