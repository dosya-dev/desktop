/**
 * Album share links, cached. Mirrors apps/web/src/hooks/use-album-links.ts,
 * minus the reply (the desktop moderates but does not reply).
 *
 * Keys: ['album-links', ws, albumId] is the album's links,
 * ['album-link-comments', ws, albumId, linkId] one link's thread. Every write
 * invalidates both, because a delete or a block changes the link's counts.
 */
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useWorkspace } from '@/lib/workspace-context';
import {
  createAlbumLink, deleteLinkComment, listAlbumLinks, listLinkComments, revokeAlbumLink, setVisitorBlocked, updateAlbumLink,
  type AlbumLinkOptions,
} from '@/lib/album-api';

export const albumLinksQueryKey = (ws: string, albumId: string) => ['album-links', ws, albumId] as const;
export const albumLinkCommentsQueryKey = (ws: string, albumId: string, linkId: string) => ['album-link-comments', ws, albumId, linkId] as const;

const useWs = () => useWorkspace().active?.id ?? '';

/** The album's links; `enabled` false (flag off) asks nothing. */
export function useAlbumLinks(albumId: string, enabled: boolean) {
  const ws = useWs();
  return useQuery({
    queryKey: albumLinksQueryKey(ws, albumId),
    queryFn: () => listAlbumLinks(ws, albumId),
    enabled: enabled && !!ws && !!albumId,
  });
}

/**
 * One link's thread, paged from the newest back (`before` cursor). Each page
 * is newest first; `fetchNextPage` loads OLDER comments. The panel shows the
 * loaded window oldest first with "Load older" on top.
 */
export function useLinkComments(albumId: string, linkId: string | null) {
  const ws = useWs();
  return useInfiniteQuery({
    queryKey: albumLinkCommentsQueryKey(ws, albumId, linkId ?? ''),
    queryFn: ({ pageParam }) => listLinkComments(ws, albumId, linkId!, { fileId: 'any', before: pageParam ?? undefined }),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.older_cursor,
    enabled: !!ws && !!linkId,
  });
}

function useLinkMutation<V, R>(albumId: string, fn: (ws: string, vars: V) => Promise<R>) {
  const ws = useWs();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (vars: V) => fn(ws, vars),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: albumLinksQueryKey(ws, albumId) });
      void qc.invalidateQueries({ queryKey: ['album-link-comments', ws, albumId] });
    },
  });
}

export const useCreateAlbumLink = (albumId: string) =>
  useLinkMutation(albumId, (ws, opts: AlbumLinkOptions) => createAlbumLink(ws, albumId, opts));
export const useUpdateAlbumLink = (albumId: string) =>
  useLinkMutation(albumId, (ws, v: { linkId: string; patch: Partial<AlbumLinkOptions> }) => updateAlbumLink(ws, albumId, v.linkId, v.patch));
export const useRevokeAlbumLink = (albumId: string) =>
  useLinkMutation(albumId, (_ws, linkId: string) => revokeAlbumLink(linkId));
export const useDeleteLinkComment = (albumId: string) =>
  useLinkMutation(albumId, (ws, v: { linkId: string; commentId: string }) => deleteLinkComment(ws, albumId, v.linkId, v.commentId));
export const useSetVisitorBlocked = (albumId: string) =>
  useLinkMutation(albumId, (ws, v: { linkId: string; visitorId: string; blocked: boolean }) =>
    setVisitorBlocked(ws, albumId, v.linkId, v.visitorId, v.blocked));
