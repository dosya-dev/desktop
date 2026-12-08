/**
 * Which web permissions a document in the app's session may have.
 *
 * Strix #39 (CWE-862): the app registered no permission handlers, so
 * Electron's default - grant everything, no prompt - applied to every frame
 * in the session. The ONLYOFFICE document server is framed by design, and a
 * script there (or in anything it nests) could raise OS notifications under
 * the app's name and launch arbitrary OS protocol handlers (`openExternal`,
 * e.g. smb://attacker/share), and any future script bug in the renderer
 * would have had silent camera, microphone, geolocation and clipboard-read.
 *
 * Deny by default. The app's own renderer gets only what it actually uses
 * (copy-to-clipboard buttons, the video player's fullscreen); the document
 * server gets the same two so the editor's copy and fullscreen keep working.
 * Nothing else is granted to anyone. `openExternal` is never granted: every
 * legitimate external link goes through the window's setWindowOpenHandler,
 * which already restricts to http(s) and hands it to the system browser.
 *
 * Pure (no electron import) so node --test can load it; session.ts installs it.
 */
import { originAllowed } from "./trusted-origins.ts";

/** What the app's own renderer may use: navigator.clipboard.writeText and the player's fullscreen. */
const APP_PERMISSIONS: ReadonlySet<string> = new Set(["clipboard-sanitized-write", "fullscreen"]);

/** What the framed document server may use: the editor's copy and fullscreen, nothing more. */
const DOCS_PERMISSIONS: ReadonlySet<string> = new Set(["clipboard-sanitized-write", "fullscreen"]);

export interface PermissionOrigins {
  /** The renderer's origin(s): app://bundle, plus the Vite dev server in `electron-vite dev`. */
  app: readonly string[];
  /** The ONLYOFFICE document server base, or null for none. */
  docs: string | null;
}

/**
 * Whether `permission` may be granted to a frame at `requestingUrl`. Fails
 * closed on anything unexpected: an unknown permission, a missing or
 * unparseable URL, a blob:/data:/about: frame, or any other origin.
 */
export function permissionAllowed(
  permission: string,
  requestingUrl: string | null | undefined,
  origins: PermissionOrigins,
): boolean {
  if (permission === "openExternal") return false;
  if (typeof requestingUrl !== "string" || requestingUrl.length === 0) return false;
  if (APP_PERMISSIONS.has(permission) && originAllowed(requestingUrl, origins.app)) return true;
  if (origins.docs && DOCS_PERMISSIONS.has(permission) && originAllowed(requestingUrl, [origins.docs])) return true;
  return false;
}

/**
 * The permission-CHECK decision (Chromium checks before it requests, and
 * answers APIs like navigator.permissions.query from the check alone, so the
 * request handler by itself is not enough). Both the origin Chromium names
 * and, when given, the requesting frame's URL must pass.
 */
export function permissionCheckAllowed(
  permission: string,
  requestingOrigin: string | null | undefined,
  requestingUrl: string | null | undefined,
  origins: PermissionOrigins,
): boolean {
  if (!permissionAllowed(permission, requestingOrigin, origins)) return false;
  if (requestingUrl && !permissionAllowed(permission, requestingUrl, origins)) return false;
  return true;
}
