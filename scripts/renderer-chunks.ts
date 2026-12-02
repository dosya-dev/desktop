/**
 * Which vendor chunk a renderer module lands in (rollup manualChunks).
 *
 * Kept out of electron.vite.config.ts so it can be unit-tested. Packages are
 * matched by their exact node_modules directory, never by a loose substring:
 * the old `id.includes("/react/")` also caught `zustand/esm/react/shallow.mjs`,
 * which put that file in vendor-react while its own import (zustand's shallow)
 * stayed in vendor. The two chunks then imported each other, and the window
 * died at boot with "Cannot access 'y' before initialization" (2026-11-27).
 * scripts/check-chunk-cycles.mjs fails the build if any chunk cycle comes back.
 */

/** The package name of a module id inside node_modules, or null. Handles scopes and nested node_modules. */
export function packageOf(id: string): string | null {
  const norm = id.replace(/\\/g, "/");
  const at = norm.lastIndexOf("/node_modules/");
  if (at < 0) return null;
  const rest = norm.slice(at + "/node_modules/".length).split("/");
  if (!rest[0]) return null;
  return rest[0].startsWith("@") ? (rest[1] ? `${rest[0]}/${rest[1]}` : null) : rest[0];
}

const EDITOR = new Set(["codemirror", "style-mod", "w3c-keyname", "crelt", "marked", "dompurify"]);

export function rendererChunkFor(id: string): string | undefined {
  const pkg = packageOf(id);
  if (!pkg) return undefined;
  if (pkg === "react" || pkg === "react-dom" || pkg === "scheduler") return "vendor-react";
  if (pkg === "react-router" || pkg === "react-router-dom" || pkg.startsWith("@remix-run/")) return "vendor-router";
  if (pkg.startsWith("@tanstack/")) return "vendor-query";
  if (pkg === "lucide-react") return "vendor-icons";
  // Lazy-only heavyweights get their own chunks so the entry does not depend
  // on them: maplibre (Map page) and shiki (code viewer) together were ~4.2 MB
  // of the old catch-all vendor chunk, parsed on every window start.
  if (pkg === "maplibre-gl" || pkg.startsWith("@maplibre/") || pkg === "pmtiles" || pkg === "supercluster") return "vendor-map";
  if (pkg === "shiki" || pkg.startsWith("@shikijs/") || pkg.includes("oniguruma")) return "vendor-shiki";
  if (pkg.startsWith("@sentry/") || pkg.startsWith("@sentry-internal/")) return "vendor-sentry";
  // The text editor (/text-editor): CodeMirror and helpers, plus marked and
  // DOMPurify for the preview. Lazy-only.
  if (pkg.startsWith("@codemirror/") || pkg.startsWith("@lezer/") || EDITOR.has(pkg)) return "vendor-editor";
  // Video.js is ~270 kB minified and only the video viewer needs it.
  if (pkg === "video.js" || pkg.startsWith("@videojs/") || pkg.startsWith("videojs-")) return "videojs";
  return "vendor";
}
