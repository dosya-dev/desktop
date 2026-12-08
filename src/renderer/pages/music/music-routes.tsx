/**
 * The child routes of the /music layout route (App.tsx), kept here so the
 * routing can be tested without loading the whole app.
 *
 * The catch-all is load-bearing: an unmatched /music path would otherwise
 * fall to the app's own catch-all (→ /onboarding), and RouteMemory has
 * already saved that path, so OnboardingPage would send a signed-in member
 * straight back to it: a redirect loop that dosya_last_route keeps across
 * relaunches. Inside the layout, every unknown /music path (a mistyped one, a
 * stale saved one, a page from a later version) lands on Listen now instead.
 */
import type { ComponentType } from "react";
import { Navigate, Route } from "react-router-dom";

export interface MusicPages {
  ListenNow: ComponentType;
  Playlists: ComponentType;
  Albums: ComponentType;
  TagAlbum: ComponentType;
  Artists: ComponentType;
  Artist: ComponentType;
  Songs: ComponentType;
  List: ComponentType;
  Offline: ComponentType;
}

export function musicChildRoutes(p: MusicPages) {
  return (
    <>
      <Route index element={<Navigate to="/music/listen" replace />} />
      <Route path="listen" element={<p.ListenNow />} />
      <Route path="playlists" element={<p.Playlists />} />
      <Route path="albums" element={<p.Albums />} />
      <Route path="albums/tags/:key" element={<p.TagAlbum />} />
      <Route path="artists" element={<p.Artists />} />
      <Route path="artists/:key" element={<p.Artist />} />
      <Route path="songs" element={<p.Songs />} />
      <Route path="lists/:id" element={<p.List />} />
      <Route path="offline" element={<p.Offline />} />
      <Route path="*" element={<Navigate to="/music/listen" replace />} />
    </>
  );
}
