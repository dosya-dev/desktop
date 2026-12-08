/**
 * Music UI state shared between the page that asks and the layout that
 * answers: "New playlist" (Listen now, Playlists) and "New album" (Albums)
 * open the one create dialog, which the Music layout renders.
 */
import { create } from "zustand";

interface MusicUiState {
  newPlaylistOpen: boolean;
  newAlbumOpen: boolean;
  openNewPlaylist(): void;
  closeNewPlaylist(): void;
  openNewAlbum(): void;
  closeNewAlbum(): void;
}

export const useMusicUi = create<MusicUiState>()((set) => ({
  newPlaylistOpen: false,
  newAlbumOpen: false,
  openNewPlaylist: () => set({ newPlaylistOpen: true, newAlbumOpen: false }),
  closeNewPlaylist: () => set({ newPlaylistOpen: false }),
  openNewAlbum: () => set({ newAlbumOpen: true, newPlaylistOpen: false }),
  closeNewAlbum: () => set({ newAlbumOpen: false }),
}));
