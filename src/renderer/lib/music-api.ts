/**
 * Typed calls for the Music routes (apps/api/src/pages/api/music/*). Every
 * call names the workspace: GET/DELETE carry `workspace_id` in the query,
 * writes carry it in the body. The shapes mirror the API's
 * (lib/music/summary.ts, lib/music/library.ts, lib/repo/types.ts); the desktop app
 * deploys standalone, so nothing is imported from apps/api.
 *
 * Plain functions, no React: @/hooks/use-music wraps them in TanStack Query.
 */
import { api, ApiError } from '@/lib/api-client';
import { idChunks, MAX_IDS_PER_REQUEST } from '@/lib/id-chunks';

export type MusicKind = 'playlist' | 'album';
export type MusicRole = 'viewer' | 'contributor' | 'editor';
/** What the caller may do in a list. `owner` is the creator, never a stored role. */
export type MusicAccess = 'owner' | MusicRole;
export type MusicAlbumType = 'album' | 'ep' | 'single' | 'live' | 'mixtape' | 'compilation';

/** One playlist or music album as GET /api/music/lists returns it (row plus the caller's own numbers). */
export interface MusicList {
  id: string;
  created_by: string;
  kind: MusicKind;
  title: string;
  description: string | null;
  cover_file_id: string | null;
  home_folder_id: string | null;
  artist: string | null;
  album_type: MusicAlbumType | null;
  release_date: string | null;
  genre: string | null;
  created_at: number;
  updated_at: number;
  access: MusicAccess;
  song_count: number;
  duration_ms: number;
  /** Up to 4 openable songs, in list order. */
  cover_file_ids: string[];
  member_count: number;
  is_shared: boolean;
  owner_name: string | null;
}

export interface MusicMember {
  list_id?: string;
  principal_type: 'user' | 'workspace';
  principal_id: string;
  role: MusicRole;
  added_by?: string;
  added_at?: number;
}

/** A member row as PUT /api/music/lists/:id/members takes it. */
export type MusicMemberEntry = Pick<MusicMember, 'principal_type' | 'principal_id' | 'role'>;

export type MusicHomeFolderState = 'ok' | 'trashed' | 'missing';

export interface MusicListDetail {
  list: MusicList;
  members: MusicMember[];
  /** Null for a playlist, which has no folder. */
  home_folder: { id: string | null; state: MusicHomeFolderState; can_upload?: boolean; reason?: string | null } | null;
}

export interface MusicListPatch {
  title?: string;
  description?: string | null;
  cover_file_id?: string | null;
  artist?: string | null;
  album_type?: MusicAlbumType | null;
  release_date?: string | null;
  genre?: string | null;
}

export interface MusicCreateInput extends MusicListPatch {
  kind: MusicKind;
  title: string;
  fileIds?: string[];
}

/** The tag half of a song; absent keys mean no tag row yet. */
export interface AudioMeta {
  title: string | null;
  artist: string | null;
  album: string | null;
  album_artist: string | null;
  track_no: number | null;
  disc_no: number | null;
  year: number | null;
  genre: string | null;
  duration_ms: number | null;
  has_artwork: 0 | 1;
  status: 'done' | 'none' | 'error';
  read_at: number;
}

/** One song of a list, as GET /api/music/lists/:id/items returns it. */
export interface MusicItem {
  file_id: string;
  position: number;
  added_by: string;
  added_at: number;
  name: string;
  size_bytes: number;
  extension: string | null;
  meta: Partial<AudioMeta> | null;
}

/** One song of the library (GET /api/music/library view=songs): file fields plus tags (tag keys absent without a tag row). */
export interface LibrarySong extends Partial<AudioMeta> {
  file_id: string;
  name: string;
  folder_id: string | null;
  extension: string | null;
  size_bytes: number;
  created_at: number;
}

export interface TagAlbum {
  key: string;
  album: string;
  artist: string;
  year: number | null;
  song_count: number;
  duration_ms: number;
  cover_file_id: string;
}

export interface TagArtist {
  key: string;
  artist: string;
  song_count: number;
  album_count: number;
  cover_file_id: string;
}

export type LibraryView = 'songs' | 'albums' | 'artists';

export interface LibraryParams {
  view?: LibraryView;
  /** Album key: narrows songs to one tag album, in disc/track order. */
  album?: string;
  /** Artist key: narrows any view to one artist. */
  artist?: string;
  q?: string;
  /** Songs view only: the caller's most played songs of the last 30 days, most plays first (at most 50). */
  top?: boolean;
  /** The server's cursor: an offset as a string. */
  cursor?: string;
  limit?: number;
}

export interface LibraryPage<T = LibrarySong | TagAlbum | TagArtist> {
  view: LibraryView;
  items: T[];
  next_cursor: string | null;
  total: number;
  /** The workspace holds more audio than the server's read cap; the grouping covers the newest uploads only. */
  truncated: boolean;
}

export type MusicRecent = { kind: 'list'; list: MusicList } | { kind: 'song'; song: LibrarySong };

export interface MusicHome {
  recent: MusicRecent[];
  counts: { songs: number; favourites: number; recently_added: number; most_played: number; missing_tags: number };
}

/** PUT items refused because the list changed under the caller (409 stale_order): reload, then reorder again. */
export class StaleOrderError extends Error {
  constructor() {
    super('stale_order');
    this.name = 'StaleOrderError';
  }
}

/** The most songs one list holds (the API's MUSIC_LIMITS.maxItems in lib/music/gate.ts); past it a POST is 409 list_full. */
export const MUSIC_LIST_MAX_ITEMS = 5000;

/** The list is at its song limit (409 list_full). */
export class ListFullError extends Error {
  readonly max: number | null;
  constructor(max: number | null) {
    super('list_full');
    this.name = 'ListFullError';
    this.max = max;
  }
}

const qs = (ws: string, extra: Record<string, string> = {}) => new URLSearchParams({ workspace_id: ws, ...extra }).toString();
const id = (s: string) => encodeURIComponent(s);

/**
 * createMusicList made the list but a later batch of songs (more than 500)
 * failed to add. The list exists: `list` is it, `cause` is the original error
 * (a ListFullError, say). Callers should refresh and tell the member the list
 * was made without all its songs.
 */
export class PartialCreateError extends Error {
  readonly list: MusicList;
  readonly cause: unknown;
  constructor(list: MusicList, cause: unknown) {
    super('partial_create');
    this.name = 'PartialCreateError';
    this.list = list;
    this.cause = cause;
  }
}

/** Turns the two 409 codes into their error classes; anything else passes through. */
async function guarded<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err) {
    if (err instanceof ApiError && err.status === 409) {
      const body = err.data;
      if (body?.error === 'stale_order') throw new StaleOrderError();
      if (body?.error === 'list_full') throw new ListFullError(typeof body.max === 'number' ? body.max : null);
    }
    throw err;
  }
}

/** True when the music routes refuse because Music is off for this workspace (404 music_not_enabled). */
export function isMusicNotEnabled(err: unknown): boolean {
  return err instanceof ApiError && err.status === 404 && err.data?.error === 'music_not_enabled';
}

export async function listMusic(ws: string, kind?: MusicKind): Promise<MusicList[]> {
  const data = await api.get<{ ok: boolean; lists: MusicList[] }>(`/api/music/lists?${qs(ws, kind ? { kind } : {})}`);
  return data.lists ?? [];
}

/** More than 500 songs: the list is made with the first 500 and the rest are added after. */
export async function createMusicList(ws: string, input: MusicCreateInput): Promise<MusicList> {
  const { fileIds = [], ...fields } = input;
  const body: Record<string, unknown> = { workspace_id: ws, ...fields };
  if (fileIds.length > 0) body.file_ids = fileIds.slice(0, MAX_IDS_PER_REQUEST);
  const data = await guarded(() => api.post<{ ok: boolean; list: MusicList }>('/api/music/lists', body));
  if (fileIds.length > MAX_IDS_PER_REQUEST) {
    try {
      await addItems(ws, data.list.id, fileIds.slice(MAX_IDS_PER_REQUEST));
    } catch (err) {
      throw new PartialCreateError(data.list, err);
    }
  }
  return data.list;
}

export async function getMusicList(ws: string, listId: string): Promise<MusicListDetail> {
  const data = await api.get<{ ok: boolean } & MusicListDetail>(`/api/music/lists/${id(listId)}?${qs(ws)}`);
  return { list: data.list, members: data.members ?? [], home_folder: data.home_folder ?? null };
}

export async function updateMusicList(ws: string, listId: string, patch: MusicListPatch): Promise<MusicList | null> {
  const data = await api.patch<{ ok: boolean; list?: MusicList }>(`/api/music/lists/${id(listId)}`, { workspace_id: ws, ...patch });
  return data.list ?? null;
}

export async function deleteMusicList(ws: string, listId: string, keepFolder: boolean): Promise<void> {
  await api.delete(`/api/music/lists/${id(listId)}?${qs(ws, { keep_folder: keepFolder ? '1' : '0' })}`);
}

/** The songs in order, only those the caller can open; `hiddenCount` is how many they cannot. */
export async function listItems(ws: string, listId: string): Promise<{ items: MusicItem[]; hiddenCount: number }> {
  const data = await api.get<{ ok: boolean; items: MusicItem[]; hidden_count?: number }>(`/api/music/lists/${id(listId)}/items?${qs(ws)}`);
  return { items: data.items ?? [], hiddenCount: data.hidden_count ?? 0 };
}

export async function addItems(ws: string, listId: string, fileIds: string[]): Promise<number> {
  let added = 0;
  for (const part of idChunks(fileIds)) {
    const data = await guarded(() => api.post<{ ok: boolean; added: number }>(`/api/music/lists/${id(listId)}/items`, { workspace_id: ws, file_ids: part }));
    added += data.added ?? 0;
  }
  return added;
}

export async function removeItems(ws: string, listId: string, fileIds: string[]): Promise<number> {
  let removed = 0;
  for (const part of idChunks(fileIds)) {
    const data = await api.delete<{ ok: boolean; removed: number }>(`/api/music/lists/${id(listId)}/items`, { workspace_id: ws, file_ids: part });
    removed += data.removed ?? 0;
  }
  return removed;
}

/** `fileIds` must be exactly the list's current songs, each once; otherwise StaleOrderError. */
export async function reorderItems(ws: string, listId: string, fileIds: string[]): Promise<void> {
  await guarded(() => api.put(`/api/music/lists/${id(listId)}/items`, { workspace_id: ws, file_ids: fileIds }));
}

export async function getMembers(ws: string, listId: string): Promise<MusicMember[]> {
  const data = await api.get<{ ok: boolean; members: MusicMember[] }>(`/api/music/lists/${id(listId)}/members?${qs(ws)}`);
  return data.members ?? [];
}

/**
 * Replaces the member list. With `base`, the list the edit was made on, the
 * server applies only the difference to the list it has. Answers the stored
 * list, or null when the answer carries none.
 */
export async function setMembers(
  ws: string,
  listId: string,
  members: MusicMemberEntry[],
  base?: MusicMemberEntry[],
): Promise<MusicMember[] | null> {
  const data = await api.put<{ ok: boolean; members?: MusicMember[] }>(`/api/music/lists/${id(listId)}/members`, { workspace_id: ws, members, base });
  return data.members ?? null;
}

/** A music album's upload target: its home folder, made anew when the old one is trashed or gone. */
export async function ensureMusicHomeFolder(ws: string, listId: string): Promise<string> {
  const data = await api.post<{ ok: boolean; folder_id: string }>(`/api/music/lists/${id(listId)}/home-folder`, { workspace_id: ws });
  return data.folder_id;
}

export async function getLibrary(ws: string, params: LibraryParams = {}): Promise<LibraryPage> {
  const extra: Record<string, string> = {};
  if (params.view) extra.view = params.view;
  if (params.album) extra.album = params.album;
  if (params.artist) extra.artist = params.artist;
  if (params.q) extra.q = params.q;
  if (params.top) extra.top = '1';
  if (params.cursor) extra.cursor = params.cursor;
  if (params.limit) extra.limit = String(params.limit);
  const data = await api.get<{ ok?: boolean } & LibraryPage>(`/api/music/library?${qs(ws, extra)}`);
  return { view: data.view, items: data.items ?? [], next_cursor: data.next_cursor ?? null, total: data.total ?? 0, truncated: data.truncated === true };
}

export async function getMusicHome(ws: string): Promise<MusicHome> {
  const data = await api.get<{ ok: boolean } & MusicHome>(`/api/music/home?${qs(ws)}`);
  return { recent: data.recent ?? [], counts: data.counts };
}

/** Records that the caller started a song (204). The server drops a repeat inside 30 s. */
export async function recordPlay(ws: string, fileId: string, listId?: string | null): Promise<void> {
  const body: Record<string, unknown> = { workspace_id: ws, file_id: fileId };
  if (listId) body.list_id = listId;
  await api.post('/api/music/plays', body);
}
