import { useEffect, useRef, type ReactNode } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { TitleBar } from "./TitleBar";
import { Sidebar } from "./Sidebar";
import { useSyncStore } from "@/lib/sync-store";
import { DeletionBanner } from "@/components/DeletionBanner";
import { SupportChatBoot } from "@/components/support-chat/SupportChatBoot";
import { LiveAnnouncer } from "./LiveAnnouncer";
import { ShellShareHost } from "@/components/shell/ShellShareHost";
import { PlayerBar } from "@/components/music/PlayerBar";
import { MiniPlayerBridge } from "@/components/music/MiniPlayerBridge";
import { useT } from "@/lib/i18n";

/** The window title for what is on screen: the page's heading, else the sidebar entry that is current. */
export function pageTitle(main: HTMLElement | null, nav: HTMLElement | null): string {
  const heading = main?.querySelector("h1")?.textContent?.trim();
  const current = nav?.querySelector('[aria-current="page"]')?.textContent?.trim();
  const name = heading || current;
  return name ? `${name} - dosya` : "dosya";
}

/**
 * Focus a heading or region that is not normally focusable. It becomes
 * focusable only until focus leaves it, so a later click on the page does
 * not park focus there, and it never shows a ring (it is a landmark for
 * assistive tech, not a control).
 */
function focusLandmark(el: HTMLElement) {
  if (!el.hasAttribute("tabindex")) {
    el.setAttribute("tabindex", "-1");
    const outline = el.style.outline;
    el.style.outline = "none";
    el.addEventListener("blur", () => { el.removeAttribute("tabindex"); el.style.outline = outline; }, { once: true });
  }
  el.focus({ preventScroll: true });
}

/**
 * Route changes for keyboard and screen reader users: the window title names
 * the page, and after a navigation focus moves to the new page's heading (or
 * the main region) instead of staying on a link that may no longer exist.
 * A page that already put focus inside itself (an autoFocus field) keeps it.
 */
function useRouteFocusAndTitle(main: React.RefObject<HTMLElement | null>) {
  const { pathname } = useLocation();
  const first = useRef(true);

  useEffect(() => {
    const el = main.current;
    if (!el) return;
    const nav = document.querySelector<HTMLElement>("aside");
    let timer: ReturnType<typeof setTimeout> | null = null;
    const update = () => {
      timer = null;
      const next = pageTitle(el, nav);
      if (document.title !== next) document.title = next;
    };
    update();
    // Headings often arrive with the page's data, so follow the content for a while.
    const mo = typeof MutationObserver === "undefined" ? null : new MutationObserver(() => {
      if (timer === null) timer = setTimeout(update, 250);
    });
    mo?.observe(el, { childList: true, subtree: true, characterData: true });
    return () => {
      mo?.disconnect();
      if (timer !== null) clearTimeout(timer);
    };
  }, [pathname, main]);

  useEffect(() => {
    if (first.current) { first.current = false; return; }
    const el = main.current;
    if (!el) return;
    const raf = requestAnimationFrame(() => {
      if (el.contains(document.activeElement) && document.activeElement !== el) return;
      focusLandmark(el.querySelector<HTMLElement>("h1") ?? el);
    });
    return () => cancelAnimationFrame(raf);
  }, [pathname, main]);
}

export function AppShell({ children }: { children: ReactNode }) {
  const navigate = useNavigate();
  const t = useT();
  const mainRef = useRef<HTMLElement>(null);
  useRouteFocusAndTitle(mainRef);

  // One shared sync-status subscription for the whole authenticated session.
  // TitleBar, Sidebar, Dashboard and SyncPage all read from this store.
  useEffect(() => useSyncStore.getState().init(), []);

  // The sidebar advertises Cmd K / Ctrl+K next to Search; this listener is
  // what keeps that promise true everywhere in the authenticated shell.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "k") {
        e.preventDefault();
        navigate("/search");
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [navigate]);

  return (
    <div className="flex h-screen flex-col">
      {/* Hidden until focused: the first Tab stop skips the title bar and the sidebar. */}
      <a
        href="#main-content"
        onClick={(e) => {
          // HashRouter: a real jump to #main-content would be read as a route.
          e.preventDefault();
          if (mainRef.current) focusLandmark(mainRef.current);
        }}
        className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:inset-s-2 focus:z-[100] focus:rounded-lg focus:bg-[var(--color-bg)] focus:px-3 focus:py-2 focus:text-sm focus:font-medium focus:text-[var(--color-text)] focus:shadow-lg focus:outline-none focus:ring-2 focus:ring-[var(--color-primary)]"
      >
        {t("navigation.action.skipToMainContent")}
      </a>
      <TitleBar />
      {/* Above the scroll container: a pending deletion must stay visible while
          the user scrolls, not scroll away with the page. */}
      <DeletionBanner />
      <SupportChatBoot />
      <LiveAnnouncer />
      {/* "Share with dosya…" from File Explorer (Windows). Renders nothing until asked. */}
      <ShellShareHost />
      <div className="flex flex-1 overflow-hidden">
        <Sidebar />
        {/* `relative` is load-bearing: MapPage lays itself out with
            `absolute inset-0`, and without a positioned ancestor here that
            resolves against the viewport - painting the map over the sidebar
            with no way back out. Any page that fills its area absolutely
            anchors to the content region because of this. */}
        <main ref={mainRef} id="main-content" className="relative flex-1 overflow-y-auto p-6 outline-none">{children}</main>
      </div>
      {/* Below everything, full width: music keeps playing on every page. Renders nothing while the queue is empty. */}
      <PlayerBar />
      {/* Feeds the mini player window, if one is open. Renders nothing. */}
      <MiniPlayerBridge />
    </div>
  );
}
