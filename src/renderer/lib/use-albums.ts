/**
 * Ported from apps/web/src/hooks/use-albums.ts - keep in sync with the web copy.
 * Album data, cached. Glue only - the calls live in @/lib/album-api and the
 * page merge in @/lib/library-request, both unit tested.
 *
 * Keys: ['albums', ws] is the list, ['albums', ws, id] one album. Every write
 * invalidates both the album keys and the workspace's library keys, because
 * archiving, adding or removing changes what the timeline and the album
 * listings show.
 */
import { useCallback, useEffect } from 'react';
import { useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useWorkspace } from '@/lib/workspace-context';
import { useLibrary, type LibraryResult } from '@/lib/use-library';
import type { AlbumLayout } from '@/lib/album-layout';
import { LIBRARY_QUERY_ROOT, type LibrarySort } from '@/lib/library-request';
import {
  listAlbums, getAlbum, createAlbum, updateAlbum, deleteAlbum, addAlbumItems, removeAlbumItems,
  setAlbumMembers, ensureAlbumHomeFolder, archivePhotos, unarchivePhotos, listFormerMemberAlbums, takeoverAlbum,
  listPlaceTrips, getPlaceTrip, listAlbumCaptions, putAlbumCaption, getAlbumPlaces,
  type AlbumDetail, type AlbumPatch, type AlbumMemberEntry,
} from '@/lib/album-api';

export const ALBUMS_QUERY_ROOT = 'albums';
export const albumsQueryKey = (ws: string) => [ALBUMS_QUERY_ROOT, ws] as const;
export const albumQueryKey = (ws: string, id: string) => [ALBUMS_QUERY_ROOT, ws, id] as const;
export const formerMemberAlbumsQueryKey = (ws: string) => [ALBUMS_QUERY_ROOT, ws, '__former_members'] as const;
/** Under the album root, so archiving (which every album write invalidates) refreshes Places too. */
export const albumCaptionsQueryKey = (ws: string, id: string) => [ALBUMS_QUERY_ROOT, ws, id, '__captions'] as const;
export const albumPlacesQueryKey = (ws: string, id: string) => [ALBUMS_QUERY_ROOT, ws, id, '__places'] as const;
export const placeTripsQueryKey = (ws: string) => [ALBUMS_QUERY_ROOT, ws, '__places'] as const;
export const placeTripQueryKey = (ws: string, id: string) => [ALBUMS_QUERY_ROOT, ws, '__places', id] as const;

function useWs(): string {
  return useWorkspace().active?.id ?? '';
}

export function useAlbums() {
  const ws = useWs();
  return useQuery({ queryKey: albumsQueryKey(ws), queryFn: () => listAlbums(ws), enabled: !!ws });
}

export function useAlbum(id: string | null | undefined) {
  const ws = useWs();
  return useQuery({ queryKey: albumQueryKey(ws, id ?? ''), queryFn: () => getAlbum(ws, id!), enabled: !!ws && !!id });
}

/**
 * Read the album again each time a dialog over its page opens, and hand the
 * answer to the page's own entry, which the dialog is filled from. Asked
 * beside that query on purpose: when it fails, the list on the page is still
 * good to start from, and the page must not turn into an error behind the
 * dialog. Returns the same read for the dialog's own use: the members as the
 * server has them now.
 */
export function useRereadAlbum(id: string, open: boolean) {
  const ws = useWs();
  const qc = useQueryClient();
  const reread = useCallback(async () => {
    const key = albumQueryKey(ws, id);
    const seen = qc.getQueryState(key)?.dataUpdateCount;
    const fresh = await getAlbum(ws, id);
    // A save or a refetch that landed meanwhile is newer than this answer.
    if (fresh.album && qc.getQueryState(key)?.dataUpdateCount === seen) qc.setQueryData(key, fresh);
    return fresh.album ? fresh.members : undefined;
  }, [ws, id, qc]);
  useEffect(() => { if (open && ws) reread().catch(() => {}); }, [open, ws, reread]);
  return reread;
}

/** An album's photos and videos, month-grouped and paged exactly like the Library feeds. */
export function useAlbumItems(id: string | null | undefined, sort: LibrarySort = 'taken_desc'): LibraryResult {
  const ws = useWs();
  return useLibrary(ws && id ? { workspaceId: ws, kind: 'media', sort, q: '', albumId: id } : null);
}

export function useFormerMemberAlbums(enabled = true) {
  const ws = useWs();
  return useQuery({ queryKey: formerMemberAlbumsQueryKey(ws), queryFn: () => listFormerMemberAlbums(ws), enabled: !!ws && enabled });
}

/** Album > Places: the trip cards. */
export function usePlaceTrips() {
  const ws = useWs();
  return useQuery({ queryKey: placeTripsQueryKey(ws), queryFn: () => listPlaceTrips(ws), enabled: !!ws });
}

/** One trip's place sections. */
export function usePlaceTrip(id: string | null | undefined) {
  const ws = useWs();
  return useQuery({ queryKey: placeTripQueryKey(ws, id ?? ''), queryFn: () => getPlaceTrip(ws, id!), enabled: !!ws && !!id });
}

/** A Story album's day captions. */
export function useAlbumCaptions(albumId: string | null) {
  const ws = useWs();
  return useQuery({ queryKey: albumCaptionsQueryKey(ws, albumId ?? ''), queryFn: () => listAlbumCaptions(ws, albumId!), enabled: !!ws && !!albumId });
}

/** A Trip album's route sections and its photos without a location. */
export function useAlbumPlaces(albumId: string | null) {
  const ws = useWs();
  return useQuery({ queryKey: albumPlacesQueryKey(ws, albumId ?? ''), queryFn: () => getAlbumPlaces(ws, albumId!), enabled: !!ws && !!albumId });
}

/** Save (or, with an empty caption, delete) one day's caption, then refresh the captions. */
export function useSetAlbumCaption() {
  const ws = useWs();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { albumId: string; day: string; caption: string }) => putAlbumCaption(ws, v.albumId, v.day, v.caption),
    onSuccess: (_d, v) => {
      void qc.invalidateQueries({ queryKey: albumCaptionsQueryKey(ws, v.albumId) });
    },
  });
}

/**
 * A mutation bound to the active workspace that refreshes albums and library
 * on success. `keep` runs first and puts what the answer says into the cache.
 */
function useAlbumMutation<V, R>(fn: (ws: string, vars: V) => Promise<R>, keep?: (qc: QueryClient, ws: string, vars: V, answer: R) => void) {
  const ws = useWs();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (vars: V) => fn(ws, vars),
    onSuccess: (answer, vars) => {
      keep?.(qc, ws, vars, answer);
      void qc.invalidateQueries({ queryKey: albumsQueryKey(ws) });
      void qc.invalidateQueries({ queryKey: [LIBRARY_QUERY_ROOT, ws] });
    },
  });
}

export const useCreateAlbum = () =>
  useAlbumMutation((ws, v: { title: string; description?: string; fileIds?: string[]; layout?: AlbumLayout }) => createAlbum(ws, v));
export const useUpdateAlbum = () =>
  useAlbumMutation((ws, v: { id: string; patch: AlbumPatch }) => updateAlbum(ws, v.id, v.patch));
export const useDeleteAlbum = () =>
  useAlbumMutation((ws, v: { id: string; keepFolder: boolean }) => deleteAlbum(ws, v.id, v.keepFolder));
export const useAddAlbumItems = () =>
  useAlbumMutation((ws, v: { id: string; fileIds: string[] }) => addAlbumItems(ws, v.id, v.fileIds));
/** Rejects with InHomeFolderError (nothing removed) for photos that live in the home folder. */
export const useRemoveAlbumItems = () =>
  useAlbumMutation((ws, v: { id: string; fileIds: string[] }) => removeAlbumItems(ws, v.id, v.fileIds));
/** The stored list goes straight into the album's entry: a dialog opened next starts from it. */
export const useSetAlbumMembers = () =>
  useAlbumMutation(
    (ws, v: { id: string; members: AlbumMemberEntry[]; base?: AlbumMemberEntry[] }) => setAlbumMembers(ws, v.id, v.members, v.base),
    (qc, ws, v, members) => {
      if (members) qc.setQueryData<AlbumDetail>(albumQueryKey(ws, v.id), (old) => old && { ...old, members });
    },
  );
export const useEnsureAlbumHomeFolder = () =>
  useAlbumMutation((ws, v: { id: string }) => ensureAlbumHomeFolder(ws, v.id));
export const useArchivePhotos = () =>
  useAlbumMutation((ws, v: { fileIds: string[] }) => archivePhotos(ws, v.fileIds));
export const useUnarchivePhotos = () =>
  useAlbumMutation((ws, v: { fileIds: string[] }) => unarchivePhotos(ws, v.fileIds));
export const useTakeoverAlbum = () =>
  useAlbumMutation((ws, v: { id: string }) => takeoverAlbum(ws, v.id));
