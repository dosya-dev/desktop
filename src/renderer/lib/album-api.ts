/**
 * Typed calls for the Album routes (apps/api/src/pages/api/albums/*,
 * files/[id]/albums.ts, photos/archive.ts). Every call names the workspace:
 * the album routes take `workspace_id` in the query for GET/DELETE and in the
 * body for writes, because albums have no file_home row of their own.
 *
 * Ported from apps/web/src/lib/album-api.ts - keep in sync with the web copy.
 * Plain functions, no React: the hooks in @/lib/use-albums wrap them in
 * TanStack Query, and tests call them against a mocked `api`.
 */
import { api, ApiError } from "@/lib/api-client";
import { idChunks, MAX_IDS_PER_REQUEST } from "@/lib/id-chunks";
import { viewerTzOffset, type LibraryItem } from "@/lib/library-request";
import type { AlbumLayout } from "@/lib/album-layout";
import { albumSearchParams, type ParsedAlbumQuery } from "@/lib/album-search-query";

export type AlbumRole = 'viewer' | 'contributor' | 'editor';
/** What the caller may do in an album. `owner` is the creator, never a stored role. */
export type AlbumAccess = 'owner' | AlbumRole;
/** The library sorts; PATCH sort_mode refuses anything else. */
export type AlbumSortMode = 'taken_desc' | 'taken_asc' | 'uploaded_desc';

/** One album as GET /api/albums lists it. */
export interface AlbumSummary {
  id: string;
  title: string;
  description: string | null;
  access: AlbumAccess;
  created_by: string;
  owner_name: string | null;
  cover: { file_id: string } | null;
  count: number;
  member_count: number;
  is_shared: boolean;
  /** Oldest and newest `taken_at` (unix seconds), null while empty. */
  from: number | null;
  to: number | null;
  home_folder_id: string | null;
  /** gallery | trip | story | board. Missing on older responses: read it through `layoutOf`. */
  layout?: string;
}

/** The stored album row (create, PATCH and GET /api/albums/:id return it). */
export interface AlbumRow {
  id: string;
  created_by: string;
  title: string;
  description: string | null;
  cover_file_id: string | null;
  home_folder_id: string | null;
  kind: string;
  /** Absent in older responses: read it with layoutOf(). */
  layout?: string;
  sort_mode: AlbumSortMode;
  created_at: number;
  updated_at: number;
}

export interface AlbumMember {
  album_id?: string;
  principal_type: 'user' | 'workspace';
  principal_id: string;
  role: AlbumRole;
  added_by?: string;
  added_at?: number;
}

/** A member row as PUT /api/albums/:id/members takes it. */
export type AlbumMemberEntry = Pick<AlbumMember, 'principal_type' | 'principal_id' | 'role'>;

export type HomeFolderState = 'ok' | 'trashed' | 'missing';
export type HomeFolderReason = null | 'role' | 'permission' | 'out_of_scope' | 'trashed';

export interface AlbumDetail {
  album: AlbumRow;
  access: AlbumAccess;
  members: AlbumMember[];
  home_folder: { id: string | null; state: HomeFolderState; can_upload: boolean; reason: HomeFolderReason };
}

export interface AlbumPatch {
  title?: string;
  description?: string | null;
  cover_file_id?: string | null;
  sort_mode?: AlbumSortMode;
  layout?: AlbumLayout;
}

/**
 * DELETE /api/albums/:id/items refused because some of the photos live in the
 * album's home folder: removing them would mean moving or deleting files, so
 * the server removes nothing and names them. removeAlbumItems then removes
 * the rest itself and throws this with only the home-folder ids, which are
 * still in the album; the caller offers the way out.
 */
export class InHomeFolderError extends Error {
  readonly fileIds: string[];
  constructor(fileIds: string[]) {
    super('in_home_folder');
    this.name = 'InHomeFolderError';
    this.fileIds = fileIds;
  }
}

const q = (ws: string, extra: Record<string, string> = {}) => new URLSearchParams({ workspace_id: ws, ...extra }).toString();
const id = (s: string) => encodeURIComponent(s);

export async function listAlbums(ws: string): Promise<AlbumSummary[]> {
  const data = await api.get<{ ok: boolean; albums: AlbumSummary[] }>(`/api/albums?${q(ws)}`);
  return data.albums ?? [];
}

/** More than 500 photos: the album is made with the first 500 and the rest are added after. */
export async function createAlbum(ws: string, input: { title: string; description?: string; fileIds?: string[]; layout?: AlbumLayout }): Promise<AlbumRow> {
  const body: Record<string, unknown> = { workspace_id: ws, title: input.title };
  if (input.description !== undefined) body.description = input.description;
  if (input.layout !== undefined) body.layout = input.layout;
  const ids = input.fileIds ?? [];
  if (ids.length > 0) body.file_ids = ids.slice(0, MAX_IDS_PER_REQUEST);
  const data = await api.post<{ ok: boolean; album: AlbumRow }>('/api/albums', body);
  if (ids.length > MAX_IDS_PER_REQUEST) await addAlbumItems(ws, data.album.id, ids.slice(MAX_IDS_PER_REQUEST));
  return data.album;
}

export async function getAlbum(ws: string, albumId: string): Promise<AlbumDetail> {
  const data = await api.get<{ ok: boolean } & AlbumDetail>(`/api/albums/${id(albumId)}?${q(ws)}`);
  return { album: data.album, access: data.access, members: data.members ?? [], home_folder: data.home_folder };
}

export async function updateAlbum(ws: string, albumId: string, patch: AlbumPatch): Promise<AlbumRow | null> {
  const data = await api.patch<{ ok: boolean; album?: AlbumRow }>(`/api/albums/${id(albumId)}`, { workspace_id: ws, ...patch });
  return data.album ?? null;
}

export async function deleteAlbum(ws: string, albumId: string, keepFolder: boolean): Promise<void> {
  await api.delete(`/api/albums/${id(albumId)}?${q(ws, { keep_folder: keepFolder ? '1' : '0' })}`);
}

export async function addAlbumItems(ws: string, albumId: string, fileIds: string[]): Promise<number> {
  let added = 0;
  for (const part of idChunks(fileIds)) {
    const data = await api.post<{ ok: boolean; added: number }>(`/api/albums/${id(albumId)}/items`, { workspace_id: ws, file_ids: part });
    added += data.added ?? 0;
  }
  return added;
}

async function removeOnce(ws: string, albumId: string, fileIds: string[]): Promise<number> {
  try {
    const data = await api.delete<{ ok: boolean; removed: number }>(`/api/albums/${id(albumId)}/items`, { workspace_id: ws, file_ids: fileIds });
    return data.removed ?? 0;
  } catch (err) {
    if (err instanceof ApiError && err.status === 409) {
      const body = err.data;
      if (body.error === 'in_home_folder') {
        const ids = Array.isArray(body.file_ids) ? body.file_ids.filter((x): x is string => typeof x === 'string') : [];
        throw new InHomeFolderError(ids);
      }
    }
    throw err;
  }
}

/**
 * Removes the pointers, 500 per request. Photos stored in the album's home
 * folder are refused by the server; every other one is still removed, and
 * the call then throws InHomeFolderError naming only the refused ones.
 */
export async function removeAlbumItems(ws: string, albumId: string, fileIds: string[]): Promise<number> {
  let removed = 0;
  const inFolder: string[] = [];
  for (const part of idChunks(fileIds)) {
    try {
      removed += await removeOnce(ws, albumId, part);
    } catch (err) {
      if (!(err instanceof InHomeFolderError)) throw err;
      inFolder.push(...err.fileIds);
      const refused = new Set(err.fileIds);
      const rest = part.filter((x) => !refused.has(x));
      if (rest.length > 0) removed += await removeOnce(ws, albumId, rest);
    }
  }
  if (inFolder.length > 0) throw new InHomeFolderError(inFolder);
  return removed;
}

/**
 * Replaces the member list. With `base`, the list the edit was made on, the
 * server applies only the difference to the list it has. Answers the stored
 * list, or null when the answer carries none.
 */
export async function setAlbumMembers(
  ws: string,
  albumId: string,
  members: AlbumMemberEntry[],
  base?: AlbumMemberEntry[],
): Promise<AlbumMember[] | null> {
  const data = await api.put<{ ok: boolean; members?: AlbumMember[] }>(`/api/albums/${id(albumId)}/members`, { workspace_id: ws, members, base });
  return data.members ?? null;
}

/** The album's upload target: its home folder, made anew when the old one is trashed or gone. */
export async function ensureAlbumHomeFolder(ws: string, albumId: string): Promise<string> {
  const data = await api.post<{ ok: boolean; home_folder_id: string }>(`/api/albums/${id(albumId)}/home-folder`, { workspace_id: ws });
  return data.home_folder_id;
}

export async function fileAlbums(ws: string, fileId: string): Promise<Array<{ id: string; title: string }>> {
  const data = await api.get<{ ok: boolean; albums: Array<{ id: string; title: string }> }>(`/api/files/${id(fileId)}/albums?${q(ws)}`);
  return data.albums ?? [];
}

async function archiveWrite(method: 'POST' | 'DELETE', ws: string, fileIds: string[]): Promise<number> {
  let changed = 0;
  for (const part of idChunks(fileIds)) {
    const data = await api[method === 'POST' ? 'post' : 'delete']<{ ok: boolean; changed: number }>('/api/photos/archive', { workspace_id: ws, file_ids: part });
    changed += data.changed ?? 0;
  }
  return changed;
}

export const archivePhotos = (ws: string, fileIds: string[]): Promise<number> => archiveWrite('POST', ws, fileIds);
export const unarchivePhotos = (ws: string, fileIds: string[]): Promise<number> => archiveWrite('DELETE', ws, fileIds);

/** An album whose owner has left the workspace, as GET /api/albums/former-members lists it. */
export interface FormerMemberAlbum {
  id: string;
  title: string;
  description: string | null;
  created_by: string;
  owner_name: string | null;
  home_folder_id: string | null;
  created_at: number;
  updated_at: number;
}

/** Albums whose owner has left the workspace (owner/admin roles only). */
export async function listFormerMemberAlbums(ws: string): Promise<FormerMemberAlbum[]> {
  const data = await api.get<{ ok: boolean; albums: FormerMemberAlbum[] }>(`/api/albums/former-members?${q(ws)}`);
  return data.albums ?? [];
}

export async function takeoverAlbum(ws: string, albumId: string): Promise<void> {
  await api.post(`/api/albums/${id(albumId)}/takeover`, { workspace_id: ws });
}

/** One place inside a trip, as GET /api/albums/places lists it. */
export interface TripPlace {
  key: string;
  name: string;
  country_code: string | null;
  country: string | null;
  count: number;
}

/** One place on a trip's route, in the order the trip reached it, at the centre of its photos (3 decimals). */
export interface TripStop {
  key: string;
  name: string;
  count: number;
  latitude: number;
  longitude: number;
}

/**
 * A trip: one stretch of geotagged photos and videos with no gap of more than
 * two days, at most a month long. `id` is `<firstUnix>-<lastUnix>`; `from`/`to` are unix seconds; `from_day`/`to_day` are YYYY-MM-DD in the viewer's zone.
 */
export interface PlaceTrip {
  id: string;
  from: number;
  to: number;
  from_day: string;
  to_day: string;
  count: number;
  /** Up to three place names for the title; `extra_places` counts the rest. */
  title_places: string[];
  extra_places: number;
  /** Up to four file ids for the card collage. */
  cover_file_ids: string[];
  places: TripPlace[];
  /** The route: every place in the order the trip reached it. */
  stops: TripStop[];
}

/** One place's photos and videos inside a trip (items have the Library row shape). */
export interface TripSection {
  key: string;
  name: string;
  country_code: string | null;
  country: string | null;
  /** The centre of the section's photos: its stop on the trip map. */
  latitude: number;
  longitude: number;
  from: number;
  to: number;
  from_day: string;
  to_day: string;
  count: number;
  items: LibraryItem[];
}

export interface PlaceTripDetail {
  trip: PlaceTrip;
  sections: TripSection[];
}

/** The server groups at most this many photos and videos into trips (the newest). */
export const PLACES_MAX_ITEMS = 20_000;
/** The place key the server gives photos with neither a town nor a country near them. */
export const UNNAMED_PLACE_KEY = 'unknown';

export interface PlaceTripList {
  trips: PlaceTrip[];
  /** True when the member has more than PLACES_MAX_ITEMS such items and only the newest were grouped. */
  truncated: boolean;
}

/** The member's trips, newest first. The zone decides where one day ends and the next begins. */
export async function listPlaceTrips(ws: string, tzOffset: number = viewerTzOffset()): Promise<PlaceTripList> {
  const data = await api.get<{ ok: boolean; trips?: PlaceTrip[]; truncated?: boolean }>(`/api/albums/places?${q(ws, { tz_offset: String(tzOffset) })}`);
  return { trips: data.trips ?? [], truncated: data.truncated === true };
}

/** True when the album routes refuse because Album is off for this workspace (404 album_not_enabled). */
export function isAlbumNotEnabled(err: unknown): boolean {
  return err instanceof ApiError && err.status === 404 && err.data.error === 'album_not_enabled';
}

/** True when the search routes refuse because Album or its search is off here (404 album_not_enabled / album_search_not_enabled). */
export function isAlbumSearchOff(err: unknown): boolean {
  return err instanceof ApiError && err.status === 404 && (err.data.error === 'album_not_enabled' || err.data.error === 'album_search_not_enabled');
}

export async function getPlaceTrip(ws: string, tripId: string, tzOffset: number = viewerTzOffset()): Promise<PlaceTripDetail> {
  const data = await api.get<{ ok: boolean } & PlaceTripDetail>(`/api/albums/places/trip?${q(ws, { id: tripId, tz_offset: String(tzOffset) })}`);
  return { trip: data.trip, sections: data.sections ?? [] };
}

/** One place on an album's Trip map: a Places trip section without `from`/`to`, which this route does not send. */
export type AlbumPlaceSection = Omit<TripSection, 'from' | 'to'>;

export interface AlbumPlaces {
  sections: AlbumPlaceSection[];
  /** Photos and videos with no location; nothing is dropped. */
  noLocation: LibraryItem[];
  truncated: boolean;
}

export async function listAlbumCaptions(ws: string, albumId: string): Promise<{ day: string; caption: string }[]> {
  const data = await api.get<{ ok: boolean; captions?: { day: string; caption: string }[] }>(`/api/albums/${id(albumId)}/captions?${q(ws)}`);
  return data.captions ?? [];
}

/** An empty caption deletes the day's caption. */
export async function putAlbumCaption(ws: string, albumId: string, day: string, caption: string): Promise<void> {
  await api.put(`/api/albums/${id(albumId)}/captions/${id(day)}`, { workspace_id: ws, caption });
}

export async function getAlbumPlaces(ws: string, albumId: string, tzOffset: number = viewerTzOffset()): Promise<AlbumPlaces> {
  const data = await api.get<{ ok: boolean; sections?: AlbumPlaceSection[]; no_location?: LibraryItem[]; truncated?: boolean }>(
    `/api/albums/${id(albumId)}/places?${q(ws, { tz_offset: String(tzOffset) })}`);
  return { sections: data.sections ?? [], noLocation: data.no_location ?? [], truncated: data.truncated === true };
}

// ── Search inside Photos (GET /api/albums/search and /search/place) ─────

/**
 * A search hit: a Library row, marked when it sits in the viewer's own
 * archive. `archived` is absent on a row whose archive state is not known
 * (a person's photos read on this device): no badge, no archive action.
 */
export interface SearchItem extends LibraryItem {
  archived?: boolean;
  /** How it matched: what is in the photo (AI search) or its name, camera or place. */
  match?: 'content' | 'meta';
}

/** A place whose name matched, with how many of the viewer's photos are there. */
export interface SearchPlace {
  /** A town index or `cc:<CC>`: the place page's route key. */
  key: string;
  name: string;
  country_code: string;
  country: string;
  count: number;
  cover_file_id: string;
}

/**
 * What the search says about the AI content part. `reason: null` with
 * `available: false` means it was not asked (a later page, no text), not that
 * it is missing.
 */
export interface SearchContent {
  available: boolean;
  partial?: boolean;
  reason: null | 'not_in_plan' | 'off' | 'busy' | 'unavailable';
  /** The viewer may switch AI search on in Settings (owner, or change_ai_search). */
  can_enable: boolean;
  indexing_pending: number;
}

export interface AlbumSearchResult {
  places: SearchPlace[];
  albums: AlbumSummary[];
  items: SearchItem[];
  /** Page on this, never on page length: a page may come back short with more behind it. */
  nextCursor: string | null;
  content: SearchContent;
}

export const CONTENT_NOT_ASKED: SearchContent = { available: false, reason: null, can_enable: false, indexing_pending: 0 };

/**
 * One page of search results. Only the parsed query's q, range and country
 * codes travel (albumSearchParams); the person stays on this device. With
 * `idsOnly` the server answers up to 1,000 ranked rows and nothing else, for
 * a caller that keeps only one person's photos.
 */
export async function searchAlbum(
  ws: string,
  p: ParsedAlbumQuery,
  opts: { cursor?: string | null; idsOnly?: boolean; signal?: AbortSignal; tzOffset?: number } = {},
): Promise<AlbumSearchResult> {
  const params = albumSearchParams(p, opts.tzOffset ?? viewerTzOffset());
  params.set('workspace_id', ws);
  if (opts.cursor) params.set('cursor', opts.cursor);
  if (opts.idsOnly) params.set('ids_only', '1');
  const data = await api.get<{
    ok: boolean; places?: SearchPlace[]; albums?: AlbumSummary[]; items?: SearchItem[]; next_cursor?: string | null; content?: SearchContent;
  }>(`/api/albums/search?${params}`, opts.signal);
  return {
    places: data.places ?? [],
    albums: data.albums ?? [],
    items: data.items ?? [],
    nextCursor: data.next_cursor ?? null,
    content: data.content ?? CONTENT_NOT_ASKED,
  };
}

export interface AlbumPlacePage {
  place: { key: string; name: string; country_code: string; country: string };
  items: SearchItem[];
  nextCursor: string | null;
  /** The server read only the newest PLACES_MAX_ITEMS geotagged photos. */
  truncated: boolean;
}

/** One page of a search place's photos, newest first. */
export async function searchAlbumPlace(ws: string, key: string, cursor?: string | null, tzOffset: number = viewerTzOffset()): Promise<AlbumPlacePage> {
  const extra: Record<string, string> = { key, tz_offset: String(tzOffset) };
  if (cursor) extra.cursor = cursor;
  const data = await api.get<{ ok: boolean; place: AlbumPlacePage['place']; items?: SearchItem[]; next_cursor?: string | null; truncated?: boolean }>(
    `/api/albums/search/place?${q(ws, extra)}`);
  return { place: data.place, items: data.items ?? [], nextCursor: data.next_cursor ?? null, truncated: data.truncated === true };
}

/** `prev` then the items of `next` not already shown (an offset cursor may repeat a row). */
export function mergeSearchItems<T extends { id: string }>(prev: T[], next: T[]): T[] {
  const seen = new Set(prev.map((x) => x.id));
  const out = [...prev];
  for (const x of next) {
    if (seen.has(x.id)) continue;
    seen.add(x.id);
    out.push(x);
  }
  return out;
}

// ── Memories (GET /api/albums/memories, /items, /dismiss, /hidden-files, /prefs) ──

export type MemoryKind = 'on_this_day' | 'trip_anniversary' | 'recent_trip' | 'month_highlights';

/**
 * One Memories card. `key` is `otd:YYYY-MM-DD`, `otdw:YYYY-MM-DD` (the week
 * around that day), `trip:<firstUnix>-<lastUnix>` or `month:YYYY-MM`.
 * `from`/`to` are the first and last photo's `taken_at` (unix seconds).
 */
export interface MemoryCard {
  key: string;
  kind: MemoryKind;
  title_parts: { years_ago?: number; window?: 'day' | 'week'; places?: string[]; month?: string };
  from: number;
  to: number;
  count: number;
  cover_file_id: string;
  years_ago?: number;
}

/** The person's own Memories settings: the switch and what they hid. */
export interface MemoryPrefs {
  memories_off: boolean;
  /** "MM-DD" month-days whose photos never show in Memories. */
  hidden_days: string[];
  /** Hidden cards (every key but `day:`), newest first. */
  dismissed: Array<{ key: string; created_at: number }>;
  /** Photos hidden from Memories that the person can still open, newest hidden first. */
  hidden_files: LibraryItem[];
}

const pad2 = (n: number) => String(n).padStart(2, '0');

/**
 * The viewer's own calendar day as YYYY-MM-DD. Memories are picked for the
 * day on this device's clock; the server accepts it when it lies within one
 * day of its UTC date, which every real zone does.
 */
export function localDateParam(d: Date = new Date()): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

type MemoryDay = { tzOffset?: number; date?: string };
const dayParams = (opts: MemoryDay = {}) => ({ tz_offset: String(opts.tzOffset ?? viewerTzOffset()), date: opts.date ?? localDateParam() });

/** The person's cards for today. Memories turned off answer `memories_off: true` with no cards. */
export async function getMemories(ws: string, opts?: MemoryDay): Promise<{ memories_off: boolean; cards: MemoryCard[] }> {
  const data = await api.get<{ ok: boolean; memories_off?: boolean; cards?: MemoryCard[] }>(`/api/albums/memories?${q(ws, dayParams(opts))}`);
  return { memories_off: data.memories_off === true, cards: data.cards ?? [] };
}

/** One card and its photos, in story order. */
export async function getMemoryItems(ws: string, key: string, opts?: MemoryDay): Promise<{ card: MemoryCard; items: LibraryItem[] }> {
  const data = await api.get<{ ok: boolean; card: MemoryCard; items?: LibraryItem[] }>(`/api/albums/memories/items?${q(ws, { key, ...dayParams(opts) })}`);
  return { card: data.card, items: data.items ?? [] };
}

/** Hide a card for this person; `day:MM-DD` hides every photo on that month-day. */
export async function dismissMemory(ws: string, key: string): Promise<void> {
  await api.post('/api/albums/memories/dismiss', { workspace_id: ws, key });
}

export async function undismissMemory(ws: string, key: string): Promise<void> {
  await api.delete('/api/albums/memories/dismiss', { workspace_id: ws, key });
}

async function memoryHiddenWrite(method: 'POST' | 'DELETE', ws: string, fileIds: string[]): Promise<void> {
  for (const part of idChunks(fileIds)) {
    await api[method === 'POST' ? 'post' : 'delete']('/api/albums/memories/hidden-files', { workspace_id: ws, file_ids: part });
  }
}

/** Keep these photos out of this person's Memories (nothing else changes). */
export const hideFromMemories = (ws: string, fileIds: string[]): Promise<void> => memoryHiddenWrite('POST', ws, fileIds);
export const unhideFromMemories = (ws: string, fileIds: string[]): Promise<void> => memoryHiddenWrite('DELETE', ws, fileIds);

export async function getMemoryPrefs(ws: string): Promise<MemoryPrefs> {
  const data = await api.get<{ ok: boolean } & Partial<MemoryPrefs>>(`/api/albums/memories/prefs?${q(ws)}`);
  return {
    memories_off: data.memories_off === true,
    hidden_days: data.hidden_days ?? [],
    dismissed: data.dismissed ?? [],
    hidden_files: data.hidden_files ?? [],
  };
}

export async function setMemoriesOff(ws: string, off: boolean): Promise<void> {
  await api.put('/api/albums/memories/prefs', { workspace_id: ws, memories_off: off });
}

/** A Memories read refused for a role without access_files (403). */
export function isForbidden(err: unknown): boolean {
  return err instanceof ApiError && err.status === 403;
}

// ── Share links (B4) ─────────────────────────────────────────────────────
// apps/api/src/pages/api/albums/[id]/links/* and lib/album/links/shape.ts.
// The desktop moderates (delete, block) but never replies, so there is no
// replyLinkComment here, unlike the web copy.

/** One album link as the authenticated link routes return it (AlbumLinkDto). */
export interface AlbumLink {
  id: string;
  /** null unless the caller may hand the link out (create_share_links and creator or view_all_shares). */
  token: string | null;
  url: string | null;
  created_by: string;
  created_at: number;
  live: boolean;
  revoked: boolean;
  expires_at: number | null;
  password_protected: boolean;
  max_downloads: number | null;
  lock_mode: 'none' | 'view_only';
  strip_metadata: boolean;
  title: string | null;
  message: string | null;
  comments_on: boolean;
  reactions_on: boolean;
  show_places: boolean;
  notify_owner: boolean;
  counts: { views: number; downloads: number; comments: number; hearts: number };
  /** What this caller may do, from the server; the UI reads only these. edit/revoke/moderate are false on a revoked link. */
  can: AlbumLinkCaps;
}

/** see_token: copy and QR; edit: settings; revoke: Revoke; moderate: delete a comment, block a visitor. */
export interface AlbumLinkCaps { edit: boolean; revoke: boolean; moderate: boolean; see_token: boolean }

/** The create and PATCH body (lib/album/links/validate.ts AlbumLinkOptions). */
export interface AlbumLinkOptions {
  password?: string | null;
  expires_at?: number | null;
  max_downloads?: number | null;
  lock_mode?: 'none' | 'view_only';
  strip_metadata?: boolean;
  title?: string | null;
  message?: string | null;
  comments_on?: boolean;
  reactions_on?: boolean;
  show_places?: boolean;
  notify_owner?: boolean;
}

export type LinkCommentAuthor =
  | {
    kind: 'visitor'; visitor_id: string; name: string; email: string | null; blocked: boolean;
    /** 'link': this link's block (Unblock lifts it); 'account': only the album owner's account block. */
    blocked_via?: 'link' | 'account' | null;
    dosya_user: boolean;
  }
  | { kind: 'member'; user_id: string; name: string };

/** One comment on a link's thread. `email` is only ever sent to an owner or editor. */
export interface LinkComment {
  id: string;
  file_id: string | null;
  body: string;
  created_at: number;
  author: LinkCommentAuthor;
}

const linkPath = (albumId: string, linkId: string) => `/api/albums/${id(albumId)}/links/${id(linkId)}`;

export async function listAlbumLinks(ws: string, albumId: string): Promise<AlbumLink[]> {
  const data = await api.get<{ ok: boolean; links?: AlbumLink[] }>(`/api/albums/${id(albumId)}/links?${q(ws)}`);
  return data.links ?? [];
}

export async function createAlbumLink(ws: string, albumId: string, opts: AlbumLinkOptions): Promise<AlbumLink> {
  const data = await api.post<{ ok: boolean; link: AlbumLink }>(`/api/albums/${id(albumId)}/links`, { workspace_id: ws, ...opts });
  return data.link;
}

export async function updateAlbumLink(ws: string, albumId: string, linkId: string, patch: Partial<AlbumLinkOptions>): Promise<AlbumLink> {
  const data = await api.patch<{ ok: boolean; link: AlbumLink }>(linkPath(albumId, linkId), { workspace_id: ws, ...patch });
  return data.link;
}

/** Revoking stays on the share route every link uses. */
export async function revokeAlbumLink(linkId: string): Promise<void> {
  await api.post(`/api/shares/${id(linkId)}/revoke`);
}

/**
 * One page of a link's thread, NEWEST first; `before` (a page's
 * `older_cursor`) loads the page before it. `fileId: 'any'` is every
 * comment on the link (the activity panel).
 */
export async function listLinkComments(
  ws: string, albumId: string, linkId: string, opts: { fileId?: string | 'any'; before?: string } = {},
): Promise<{ comments: LinkComment[]; older_cursor: string | null }> {
  const extra: Record<string, string> = {};
  if (opts.fileId) extra.file_id = opts.fileId;
  if (opts.before) extra.before = opts.before;
  const data = await api.get<{ ok: boolean; comments?: LinkComment[]; older_cursor?: string | null }>(
    `${linkPath(albumId, linkId)}/comments?${q(ws, extra)}`,
  );
  return { comments: data.comments ?? [], older_cursor: data.older_cursor ?? null };
}

// DELETE carries the workspace in the query (the album routes' rule) and in
// the body too, so either reading of the route finds it.
export async function deleteLinkComment(ws: string, albumId: string, linkId: string, commentId: string): Promise<void> {
  await api.delete(`${linkPath(albumId, linkId)}/comments/${id(commentId)}?${q(ws)}`, { workspace_id: ws });
}

export async function setVisitorBlocked(ws: string, albumId: string, linkId: string, visitorId: string, blocked: boolean): Promise<void> {
  const path = `${linkPath(albumId, linkId)}/visitors/${id(visitorId)}/block`;
  if (blocked) await api.post(path, { workspace_id: ws });
  else await api.delete(`${path}?${q(ws)}`, { workspace_id: ws });
}

/** POST .../links refused because the album already has its 20 live links. */
export function isLinkLimit(err: unknown): boolean {
  return err instanceof ApiError && err.status === 409 && /limit/i.test(err.message);
}

/**
 * The message for a failed link write: the 20-link cap in our words; a
 * refusal the server words for the user (a 400 - password rules, expiry or
 * cap limits - or a coded 403/409 such as the plan's link cap or links
 * turned off for the workspace) in the server's words; else the generic error.
 */
export function linkErrorText(t: (key: 'album.links.limit' | 'album.links.error') => string, err: unknown): string {
  if (isLinkLimit(err)) return t('album.links.limit');
  if (err instanceof ApiError) {
    const text = typeof err.data.error === 'string' ? err.data.error.trim() : '';
    const coded = typeof err.data.code === 'string' && err.data.code.length > 0;
    if (text && (err.status === 400 || ((err.status === 403 || err.status === 409) && coded))) return text;
  }
  return t('album.links.error');
}
