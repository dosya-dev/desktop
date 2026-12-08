// The /music child routes: an unknown /music path (On this Mac and list pages
// before their tasks land, a mistyped or stale saved path) lands on Listen
// now inside the layout, never on the app catch-all. The app catch-all goes
// to /onboarding, which sends a signed-in member back to the last saved route
// (RouteMemory saves every restorable path), so falling through to it looped
// forever. This test rebuilds that trio: RouteMemory, the catch-all and an
// onboarding that follows readLastRoute.
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Navigate, Outlet, Route, Routes, useLocation } from "react-router-dom";
import { readLastRoute, saveLastRoute } from "@/lib/route-restore";
import { musicChildRoutes } from "./music-routes";

beforeAll(() => { (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true; });

const seen: string[] = [];
function RouteMemory() {
  const location = useLocation();
  useEffect(() => {
    seen.push(location.pathname);
    saveLastRoute(location.pathname + location.search, window.localStorage);
  }, [location]);
  return null;
}
/** OnboardingPage for a signed-in member: straight back to the last route. */
function Onboarding() {
  return <Navigate to={readLastRoute(window.localStorage) ?? "/dashboard"} replace />;
}
const page = (name: string) => () => <p data-page={name}>{name}</p>;
const pages = {
  ListenNow: page("listen"), Playlists: page("playlists"), Albums: page("albums"), TagAlbum: page("tag-album"),
  Artists: page("artists"), Artist: page("artist"), Songs: page("songs"), List: page("list"),
  Offline: page("offline"),
};

let root: Root | null = null;
let container: HTMLDivElement | null = null;
beforeEach(() => { localStorage.clear(); seen.length = 0; });
afterEach(() => {
  if (root) act(() => root!.unmount());
  container?.remove();
  root = null; container = null;
});

async function mount(at: string) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      <MemoryRouter initialEntries={[at]}>
        <RouteMemory />
        <Routes>
          <Route path="/onboarding" element={<Onboarding />} />
          <Route path="/dashboard" element={<p data-page="dashboard" />} />
          <Route path="/music" element={<Outlet />}>{musicChildRoutes(pages)}</Route>
          <Route path="*" element={<Navigate to="/onboarding" replace />} />
        </Routes>
      </MemoryRouter>,
    );
  });
  for (let i = 0; i < 5; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}
const shown = () => container!.querySelector("[data-page]")?.getAttribute("data-page");

describe("music routes", () => {
  it.each(["/music/lists", "/music/nope/deeper", "/music"])("%s lands on Listen now with no loop", async (at) => {
    await mount(at);
    expect(shown()).toBe("listen");
    expect(seen.at(-1)).toBe("/music/listen");
    expect(seen).not.toContain("/onboarding");
    expect(seen.length).toBeLessThanOrEqual(2);
    expect(readLastRoute(window.localStorage)).toBe("/music/listen");
  });

  it("a bad /music path saved by an older run restores to Listen now, not a loop", async () => {
    localStorage.setItem("dosya_last_route", "/music/nope");
    await mount("/onboarding");
    expect(shown()).toBe("listen");
    expect(seen.at(-1)).toBe("/music/listen");
    expect(seen.length).toBeLessThanOrEqual(3);
  });

  it("On this Mac opens at /music/offline", async () => {
    await mount("/music/offline");
    expect(shown()).toBe("offline");
  });

  it("known pages still open", async () => {
    await mount("/music/artists/k1");
    expect(shown()).toBe("artist");
  });

  it("a list page opens at /music/lists/:id", async () => {
    await mount("/music/lists/l1");
    expect(shown()).toBe("list");
  });
});
