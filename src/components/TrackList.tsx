import {
  Check,
  Heart,
  Loader2,
  Lock,
  Pause,
  Play,
  Plus,
  Upload,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { prewarmStreamInfo } from '../lib/apiClient';
import type { AppSettings, LikedTrackEntry, Track, UserPlaylist } from '../types/music';
import { formatBytes } from '../utils/format';
import { ArtworkImage } from './ArtworkImage';

interface TrackListProps {
  tracks: Track[];
  currentTrackId?: string;
  isPlaying: boolean;
  onPlayTrack: (track: Track) => void;
  onTogglePlay: () => void;
  likedMap: Map<string, LikedTrackEntry>;
  onToggleLike: (track: Track) => void;
  playlists: UserPlaylist[];
  onAddToPlaylist: (playlistId: string, track: Track) => void;
  monochromeArtwork: boolean;
  onAttachOfflineAudio?: (track: Track, file: File) => void;
  showCacheColumn?: boolean;
  audioQuality?: AppSettings['audioQuality'];
  instancePreset?: AppSettings['instancePreset'];
}

export function TrackList({
  tracks,
  currentTrackId,
  isPlaying,
  onPlayTrack,
  onTogglePlay,
  likedMap,
  onToggleLike,
  playlists,
  onAddToPlaylist,
  monochromeArtwork,
  onAttachOfflineAudio,
  showCacheColumn = false,
  audioQuality = 'balanced',
  instancePreset = 'auto',
}: TrackListProps) {
  const [openMenuId, setOpenMenuId] = useState<string | null>(null);
  const [addedFeedback, setAddedFeedback] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const attachTargetRef = useRef<Track | null>(null);

  useEffect(() => {
    if (!openMenuId) return;
    const handlePointerDown = (e: PointerEvent) => {
      const target = e.target as Element | null;
      if (target?.closest('[data-track-menu-root="true"]')) return;
      setOpenMenuId(null);
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpenMenuId(null);
    };
    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [openMenuId]);

  const handleTriggerAttach = (track: Track) => {
    attachTargetRef.current = track;
    fileInputRef.current?.click();
  };

  return (
    <div className="w-full">
      <input
        ref={fileInputRef}
        type="file"
        accept="audio/*"
        className="hidden"
        onChange={(e) => {
          const file = e.target.files?.[0];
          const target = attachTargetRef.current;
          if (file && target && onAttachOfflineAudio) {
            onAttachOfflineAudio(target, file);
          }
          e.target.value = '';
        }}
      />

      <div className="border-b border-white/10 pb-2 mb-1 grid grid-cols-[40px_1fr_auto] md:grid-cols-[40px_2fr_1.2fr_auto_auto] gap-4 px-3 text-xs text-[#9E9E9E]">
        <span className="font-mono tabular-nums text-center">#</span>
        <span>Title</span>
        <span className="hidden md:block">Album / Source</span>
        {showCacheColumn && <span className="hidden md:block">Vault</span>}
        <span className="text-right">Duration & Actions</span>
      </div>

      <div className="divide-y divide-white/[0.05]">
        {tracks.map((track, idx) => {
          const isCurrent = track.id === currentTrackId;
          const likedEntry = likedMap.get(track.id);
          const isLiked = Boolean(likedEntry);

          return (
            <div
              key={track.id}
              className={`group grid grid-cols-[40px_1fr_auto] md:grid-cols-[40px_2fr_1.2fr_auto_auto] gap-4 items-center px-3 py-2 rounded-lg transition-colors duration-150 ${
                isCurrent ? 'bg-[#222222]' : 'hover:bg-[#1C1C1C]'
              }`}
            >
              {/* Index / Play trigger */}
              <div className="flex items-center justify-center">
                <button
                  type="button"
                  onPointerDown={(e) => {
                    if (e.pointerType === 'mouse' && e.button === 0 && !isCurrent) {
                      prewarmStreamInfo(track.id, instancePreset, audioQuality, { title: track.title, artist: track.artist, isAudio: track.isAudio });
                    }
                  }}
                  onClick={() => (isCurrent ? onTogglePlay() : onPlayTrack(track))}
                  aria-label={isCurrent && isPlaying ? `Pause ${track.title}` : `Play ${track.title}`}
                  className="w-8 h-8 rounded flex items-center justify-center text-zinc-400 hover:text-white cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
                >
                  {isCurrent && isPlaying ? (
                    <Pause className="w-4 h-4 text-white" fill="currentColor" />
                  ) : isCurrent ? (
                    <Play className="w-4 h-4 text-white" fill="currentColor" />
                  ) : (
                    <>
                      <span className="font-mono text-xs tabular-nums group-hover:hidden">
                        {String(idx + 1).padStart(2, '0')}
                      </span>
                      <Play className="w-3.5 h-3.5 hidden group-hover:block text-white" fill="currentColor" />
                    </>
                  )}
                </button>
              </div>

              {/* Cover + Title + Artist */}
              <div
                className="flex items-center gap-3 min-w-0 cursor-pointer"
                onPointerDown={(e) => {
                  if (e.pointerType === 'mouse' && e.button === 0 && !isCurrent) {
                    prewarmStreamInfo(track.id, instancePreset, audioQuality, { title: track.title, artist: track.artist, isAudio: track.isAudio });
                  }
                }}
                onClick={() => (isCurrent ? onTogglePlay() : onPlayTrack(track))}
              >
                <ArtworkImage
                  src={track.thumbnail}
                  trackId={track.id}
                  alt={track.title}
                  className="w-10 h-10 rounded"
                  monochrome={monochromeArtwork}
                />
                <div className="min-w-0">
                  <p
                    className={`text-sm font-medium truncate ${
                      isCurrent ? 'text-white' : 'text-zinc-100'
                    }`}
                  >
                    {track.title}
                  </p>
                  <p className="text-xs text-zinc-400 truncate">{track.artist}</p>
                </div>
              </div>

              {/* Album / Source */}
              <div className="hidden md:flex items-center text-xs text-zinc-500 truncate">
                <span className="truncate">
                  {track.album || (track.source === 'newpipe' ? 'NewPipe Stream' : 'YouTube Music')}
                </span>
              </div>

              {/* Vault status column */}
              {showCacheColumn && (
                <div className="hidden md:flex items-center gap-2 text-xs text-zinc-400 font-mono tabular-nums whitespace-nowrap">
                  {likedEntry?.cacheStatus === 'encrypting' && (
                    <span className="flex items-center gap-1.5 text-zinc-300">
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      Encrypting
                    </span>
                  )}
                  {likedEntry?.cacheStatus === 'audio_encrypted' && (
                    <span className="flex items-center gap-1.5 text-white">
                      <Lock className="w-3.5 h-3.5" />
                      {formatBytes(likedEntry.encryptedBytes)}
                    </span>
                  )}
                  {likedEntry?.cacheStatus === 'metadata_encrypted' && (
                    <div className="flex items-center gap-2">
                      <span className="text-zinc-400">Meta Encrypted</span>
                      {onAttachOfflineAudio && (
                        <button
                          type="button"
                          onClick={() => handleTriggerAttach(track)}
                          title="Encrypt a local audio file for offline playback"
                          className="text-xs text-white underline underline-offset-2 hover:text-zinc-300 flex items-center gap-1 cursor-pointer"
                        >
                          <Upload className="w-3 h-3" />
                          Attach
                        </button>
                      )}
                    </div>
                  )}
                  {(!likedEntry || likedEntry.cacheStatus === 'none' || likedEntry.cacheStatus === 'error') && (
                    <span className="text-zinc-600">—</span>
                  )}
                </div>
              )}

              {/* Actions + Duration */}
              <div className="flex items-center justify-end gap-2 relative">
                {likedEntry?.cacheStatus === 'audio_encrypted' && !showCacheColumn && (
                  <span title="Encrypted Offline in Vault" className="text-white">
                    <Lock className="w-3.5 h-3.5" />
                  </span>
                )}

                <button
                  type="button"
                  onClick={() => onToggleLike(track)}
                  aria-label={isLiked ? `Remove ${track.title} from Liked songs` : `Add ${track.title} to Liked songs`}
                  title={isLiked ? 'Remove from Liked songs' : 'Add to Liked songs'}
                  className={`w-8 h-8 rounded flex items-center justify-center transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white ${
                    isLiked ? 'text-white' : 'text-zinc-500 hover:text-white'
                  }`}
                >
                  <Heart
                    className="w-4 h-4"
                    fill={isLiked ? 'currentColor' : 'none'}
                    strokeWidth={1.75}
                  />
                </button>

                <button
                  type="button"
                  data-track-menu-root={openMenuId === track.id ? 'true' : undefined}
                  aria-expanded={openMenuId === track.id}
                  aria-haspopup="menu"
                  onClick={() => setOpenMenuId(openMenuId === track.id ? null : track.id)}
                  aria-label={`Add ${track.title} to playlist`}
                  title="Add to playlist"
                  className="w-8 h-8 rounded flex items-center justify-center text-zinc-500 hover:text-white transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
                >
                  <Plus className="w-4 h-4" strokeWidth={1.75} />
                </button>

                <span className="w-12 text-right font-mono text-xs text-zinc-400 tabular-nums">
                  {track.durationLabel}
                </span>

                {openMenuId === track.id && (
                  <div
                    role="menu"
                    data-track-menu-root="true"
                    className="absolute right-0 top-10 z-30 w-52 bg-zinc-950 border border-zinc-800 rounded-md shadow-lg p-1.5"
                  >
                    <p className="px-2 py-1 text-[11px] text-zinc-500 border-b border-zinc-900 mb-1">
                      Add to Playlist
                    </p>
                    {playlists.length === 0 ? (
                      <p className="px-2 py-2 text-xs text-zinc-400">
                        Sign in and create a playlist in Playlists first.
                      </p>
                    ) : (
                      playlists.map((pl) => {
                        const already = pl.tracks.some((t) => t.id === track.id);
                        return (
                          <button
                            key={pl.id}
                            type="button"
                            onClick={() => {
                              onAddToPlaylist(pl.id, track);
                              setAddedFeedback(pl.id);
                              window.setTimeout(() => {
                                setAddedFeedback(null);
                                setOpenMenuId(null);
                              }, 500);
                            }}
                            className="w-full text-left px-2.5 py-1.5 rounded text-xs text-zinc-200 hover:bg-zinc-900 flex items-center justify-between cursor-pointer"
                          >
                            <span className="truncate">{pl.name}</span>
                            {(already || addedFeedback === pl.id) && (
                              <Check className="w-3.5 h-3.5 text-white shrink-0" />
                            )}
                          </button>
                        );
                      })
                    )}
                  </div>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
