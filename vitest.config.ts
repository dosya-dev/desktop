import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import path from "node:path";
import { acknowledgementsPlugin } from "./scripts/acknowledgements-plugin";

/**
 * Component-level renderer tests only. The main-process suite (src/main/**)
 * runs on Node's own test runner (`npm run test:unit`) and stays there - see
 * the comment on tsconfig.node.json's exclude for why. This config exists
 * because a component test needs a DOM and a JSX transform, which the
 * node:test path cannot give it.
 */
export default defineConfig({
  // The same virtual module the renderer build gets (AboutPage imports it).
  plugins: [react(), acknowledgementsPlugin(__dirname)],
  resolve: {
    // Mirrors tsconfig.web.json's "@/*" -> "./src/renderer/*" - a component
    // test's import graph reaches modules that use the alias (e.g.
    // session-reset.ts -> heic-cache.ts -> "@/lib/file-url") even when the
    // test file itself only uses relative imports.
    alias: {
      "@": path.resolve(__dirname, "./src/renderer"),
      // Straight at the source, like tsconfig.web.json: the package export is the
      // same file, but a worktree's node_modules can link another checkout's copy.
      "@dosya-dev/shared/files/ical": path.resolve(__dirname, "../../packages/shared/src/files/ical.ts"),
      // The bare package too, at its source folder (its exports map each subpath
      // to src/<subpath>.ts), so a worktree tests its own shared code.
      "@dosya-dev/shared": path.resolve(__dirname, "../../packages/shared/src"),
      // Longer keys first: the bare key is a prefix of the subpaths.
      "@dosya-dev/video-player/react": path.resolve(__dirname, "./vendor/video-player/react.tsx"),
      "@dosya-dev/video-player/skin.css": path.resolve(__dirname, "./vendor/video-player/skin.css"),
      "@dosya-dev/video-player": path.resolve(__dirname, "./vendor/video-player/index.ts"),
      "@dosya-dev/audio-player": path.resolve(__dirname, "./vendor/audio-player/index.ts"),
      "@dosya-dev/e2ee-core": path.resolve(__dirname, "./vendor/e2ee-core/index.js"),
      "@dosya-dev/e2ee-client": path.resolve(__dirname, "./vendor/e2ee-client/index.js"),
      "@dosya-dev/personas-engine": path.resolve(__dirname, "./vendor/personas-engine/index.js"),
      "@dosya-dev/face-reader": path.resolve(__dirname, "./vendor/face-reader/face_reader.js"),
      "@dosya-dev/onnxruntime-web": path.resolve(__dirname, "./vendor/onnxruntime-web/ort.webgpu.bundle.min.mjs"),
    },
  },
  test: {
    environment: "jsdom",
    globals: false,
    include: [
      "src/renderer/**/*.test.tsx",
      // i18n.ts imports the catalogs as extensionless/JSON bundler-style specifiers.
      "src/main/i18n.test.ts",
      "src/main/i18n.load.test.ts",
      // lan-peer.ts imports lan-protocol.ts with a bundler-style specifier,
      // which node:test cannot resolve, so its suite runs here instead (the
      // same reason as the sync files below).
      "src/renderer/lib/lan-peer.test.ts",
      // lan-transport.ts imports "@/lib/api-client" (a bundler-style path
      // alias) which node:test cannot resolve either - same reason as
      // lan-peer.ts above, so this suite runs here too.
      "src/renderer/lib/lan-transport.test.ts",
      // The reader's chapter sanitiser: needs DOMParser (jsdom), and is a
      // verbatim copy of apps/web's test, vitest's describe/it included.
      "src/renderer/lib/reader/reader-page/*.test.ts",
      // Pure-function tests ported straight from the web copy (see the file's
      // own header) - vitest's own `describe`/`it` don't run under node:test,
      // so this needs the same explicit carve-out as lan-peer.test.ts above.
      "src/renderer/lib/live-photos.test.ts",
      // Ported from the web app as well.
      "src/renderer/lib/find-matches.test.ts",
      "src/renderer/lib/fold.test.ts",
      // Same story as live-photos: vitest's describe/it, which node:test cannot
      // run. It was swept into the node:test glob and had been red there since
      // it was added.
      "src/renderer/lib/auth-direction.test.ts",
      // ai-search.ts imports "@/lib/api-client" (path alias), which node:test
      // cannot resolve - same reason as lan-transport.test.ts above.
      "src/renderer/lib/ai-search.test.ts",
      // album-api.ts imports "@/lib/api-client" too - same reason as ai-search.
      "src/renderer/lib/album-api.test.ts",
      "src/renderer/lib/album-search-query.test.ts",
      // personas.ts imports "@/lib/api-client" too - same reason as ai-search.
      "src/renderer/lib/personas.test.ts",
      // music-api.ts imports "@/lib/api-client" (path alias) - same reason.
      "src/renderer/lib/music-api.test.ts",
      // The Music player store uses "@/..." too - same reason.
      "src/renderer/stores/*.test.ts",
      // The Vault store and its seams use "@/..." and the vendored e2ee alias,
      // which node:test cannot resolve - same reason as lan-peer above.
      "src/renderer/lib/vault/*.test.ts",
      // On-device Personas: the engine host and its ports use "@/..." and the
      // vendored engine alias, which node:test cannot resolve - same reason
      // as the Vault store above.
      "src/renderer/lib/personas-device/*.test.ts",
      "src/renderer/lib/personas-device/ort/*.test.ts",
      // remote-client.ts and index.ts (SyncEngine) both use TS parameter
      // properties and extensionless relative imports (bundler-style
      // resolution) - Node's own test runner cannot load either (see the
      // comment in upload-doors.test.ts, and each file's own header
      // comment), so these two run on vitest instead of the node:test
      // convention every other src/main/**/*.test.ts file uses.
      "src/main/sync/remote-client.maintenance.test.ts",
      "src/main/sync/sync-engine-maintenance.test.ts",
      "src/main/sync/sync-engine-session-expired.test.ts",
      "src/main/sync/filesystem-safety.test.ts",
      "src/main/sync/sync-engine-path-safety.test.ts",
      "src/main/sync/sync-engine-sensitive.test.ts",
      "src/main/sync/sync-engine-keep-both-loop.test.ts",
      "src/main/sync/sync-engine-upload-keep-both.test.ts",
      "src/main/sync/sync-engine-pull-pairs.test.ts",
      "src/main/sync/sync-engine-keeps-going.test.ts",
      "src/main/sync/sync-engine-no-history.test.ts",
      "src/main/sync/sync-engine-download-guard.test.ts",
      "src/main/sync/remote-client.download-guard.test.ts",
      "src/main/sync/remote-poller.truncated.test.ts",
      "src/main/sync/remote-poller.clock.test.ts",
      "src/main/sync/sync-engine-truncated-listing.test.ts",
      "src/main/sync/remote-client.download-hash.test.ts",
      "src/main/sync/remote-client.upload-guard.test.ts",
      "src/main/sync/remote-client.one-shot.test.ts",
      "src/main/sync/remote-client.parts.test.ts",
      "src/main/sync/sync-engine-upload-prestat.test.ts",
      "src/main/sync/remote-client.path-safety.test.ts",
      "src/main/sync/remote-client.refusals.test.ts",
      "src/main/sync/sync-engine-refusals.test.ts",
      "src/main/sync/sync-engine-reconcile-asks.test.ts",
      "src/main/sync/sync-engine-touch.test.ts",
      "src/main/sync/chunker.test.ts",
      "src/main/sync/sync-engine-moves.test.ts",
      "src/main/sync/sync-engine-manifest-two-way.test.ts",
      "src/main/sync/sync-engine-excludes.test.ts",
      "src/main/sync/sync-engine-refused-folders.test.ts",
      "src/main/sync/sync-engine-long-names.test.ts",
      "src/main/sync/ipc-handlers.test.ts",
      "src/main/sync/config-file.test.ts",
      "src/main/sync/sync-engine-unreachable.test.ts",
      "src/main/sync/sync-engine-locked-folders.test.ts",
      "src/main/sync/sync-engine-icloud-stand-ins.test.ts",
      "src/main/sync/sync-engine-pull-renames.test.ts",
      "src/main/sync/sync-engine-bookmarks.test.ts",
      // LocalWatcher uses a TS parameter property too
      // (`private localPath: string`), so Node's type-stripping runner
      // refuses it with ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX - same reason as
      // the sync files above.
      "src/main/sync/local-watcher.test.ts",
      "src/main/sync/native-watcher.test.ts",
      "src/main/sync/remote-store.test.ts",
      "src/main/sync/reconciler-incremental.test.ts",
      "src/main/sync/sync-engine-incremental.test.ts",
      "src/main/sync/reconciler-index.test.ts",
      "src/main/sync/pull-plan.test.ts",
      "src/main/sync/reconciler-windowed.test.ts",
      "src/main/sync/reconciler-withheld.test.ts",
      "src/main/sync/remote-client.session-cookie.test.ts",
      // lan-receive.ts imports longPath from ./sync/paths with an
      // extensionless relative specifier (same bundler-style resolution as
      // the sync files above) - node:test cannot resolve it, so this one
      // runs here instead of the node:test convention every other
      // src/main/*.test.ts file uses.
      "src/main/lan-receive.test.ts",
      // ipc-sender.ts imports originAllowed from ./trusted-origins with the
      // same extensionless relative specifier, so its suite runs here for the
      // same reason as lan-receive above. Its sibling
      // src/main/ipc-gate-coverage.test.ts reads source files as plain text
      // and has no import graph, so that one stays on node:test.
      "src/main/ipc-sender.test.ts",
      // vault-save.ts grew an incremental sink that imports longPath from
      // ./sync/paths with the same extensionless relative specifier, so its
      // suite moved here from node:test for the same reason as lan-receive.
      "src/main/vault-save.test.ts",
      // session.ts, confirm-action.ts and updater.ts import Electron, which this suite
      // replaces with vi.mock - node:test has no such stand-in.
      "src/main/installed-copy.test.ts",
      "src/main/updater.flow.test.ts",
    ],
  },
});
