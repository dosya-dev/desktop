import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { primeApiBase } from "./lib/api-client";
import { I18nProvider, loadStartupMessages } from "./lib/i18n";
import type { Messages } from "../i18n/translator";
import type { Locale } from "../i18n/locales";
import { applyTheme, readCache } from "./lib/theme";
import { initSentryRenderer } from "./lib/sentry";
import { startResourceBudget } from "./lib/resource-budget";
import { installImeEnterGuard } from "./lib/ime-enter-guard";
import "./styles/index.css";

// Before anything can throw: unhandled errors and rejections from here on are
// captured and forwarded to the main process (see lib/sentry.ts).
initSentryRenderer();

// The resource budget from main (memory, CPU and GPU ceilings for this
// machine and its current pressure), asked for now so caches and lists are
// sized before they first fill. Until main answers, the low tier applies.
startResourceBudget();

// Apply the cached theme + mode to <html> synchronously, before any async
// bootstrap or the first paint, so the app never flashes the default palette.
// The account's saved appearance is reconciled later on login (auth-context).
applyTheme(readCache());

// Before any field exists: the Enter that accepts a composed word stays there.
installImeEnterGuard();

// The API base comes from the main process over IPC. Prime it before the
// first render so URL builders (img/video/iframe src) can read it synchronously.
(async () => {
  const root = document.getElementById("root")!;
  let locale: Locale;
  let messages: Messages;
  try {
    // Four independent round trips to main, made at once rather than one
    // after another: each waited a full IPC hop on the critical path before.
    const api = window.electronAPI;
    // No preload bridge (a page loaded outside the window main created, or a
    // repacked build): refuse before starting any call. Checked first because
    // primeApiBase() would otherwise reject on its own while api.getLocale()
    // threw synchronously in the array below, leaving that rejection
    // unhandled (Sentry 167337536) - the screen below already says the same.
    if (!api) throw new Error("preload bridge missing");
    const [, startup, platform, osDir] = await Promise.all([
      primeApiBase(),
      // The saved language, with its messages loaded before the first render
      // so a non-English start never paints an English frame first. A chunk
      // that fails to load starts the app in English rather than not at all.
      api.getLocale().then(loadStartupMessages),
      // The platform goes on <html> before first paint. Surfaces that cover
      // the title bar key off it to leave room for the macOS traffic lights
      // (see --titlebar-inset-left in styles/index.css); resolving it here
      // means they never render once at the wrong offset and then jump.
      api.getPlatform(),
      // And the OS UI direction, which can differ from the app's language: an
      // Arabic Mac draws the traffic lights on the right whatever language
      // the app is in. Only an RTL OS is stamped, so an LTR one renders as
      // before; not knowing it is not a reason to refuse to start.
      api.getOsDir().catch(() => "ltr"),
    ]);
    ({ locale, messages } = startup);
    document.documentElement.dataset.platform = platform;
    if (osDir === "rtl") document.documentElement.dataset.osDir = "rtl";
  } catch {
    root.innerHTML =
      '<div style="display:flex;height:100vh;align-items:center;justify-content:center;font-family:system-ui;font-size:14px;color:#666">Failed to start - could not reach the main process. Please restart the app.</div>';
    return;
  }
  createRoot(root).render(
    <StrictMode>
      <I18nProvider initial={locale} initialMessages={messages}>
        <App />
      </I18nProvider>
    </StrictMode>,
  );
})();
