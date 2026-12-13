import { Check, Heart, Loader2, MoreVertical, Play, Plus, Search, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { prewarmStreamInfo, searchMusic } from '../lib/apiClient';
import type { ArtistSummary, LikedTrackEntry, PlaylistSummary, Track, UserPlaylist } from '../types/music';
import { ArtistAvatar } from './ArtistAvatar';
import { ArtworkImage } from './ArtworkImage';

interface SearchOverlayProps {
  isOpen: boolean;
  isOffline: boolean;
  onClose: () => void;
  recentSearches: Track[];
  onAddRecentSearch: (track: Track) => void;
  onRemoveRecentSearch: (trackId: string) => void;
  onClearRecentSearches: () => void;
  onPlayTrack: (track: Track, queue?: Track[], options?: { suggestQueue?: boolean }) => void;
  likedMap: Map<string, LikedTrackEntry>;
  onToggleLike: (track: Track) => void;
  userPlaylists: UserPlaylist[];
  onAddToPlaylist: (playlistId: string, track: Track) => void;
  onOpenRemotePlaylist: (playlist: PlaylistSummary) => void;
  onOpenArtist: (artist: { id?: string; name: string }) => void;
  monochromeArtwork: boolean;
  isLoggedIn?: boolean;
  onOpenAuth?: () => void;
}

export function SearchOverlay({
  isOpen,
  isOffline,
  onClose,
  recentSearches,
  onAddRecentSearch,
  onRemoveRecentSearch,
  onClearRecentSearches,
  onPlayTrack,
  likedMap,
  onToggleLike,
  userPlaylists,
  onAddToPlaylist,
  onOpenRemotePlaylist,
  onOpenArtist,
  monochromeArtwork,
  isLoggedIn = true,
  onOpenAuth,
}: SearchOverlayProps) {
  const [query, setQuery] = useState('');
  const [tracks, setTracks] = useState<Track[]>([]);
  const [playlists, setPlaylists] = useState<PlaylistSummary[]>([]);
  const [artists, setArtists] = useState<ArtistSummary[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [openMenuId, setOpenMenuId] = useState<string | null>(null);
  const [addedFeedback, setAddedFeedback] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (isOpen) {
      window.setTimeout(() => inputRef.current?.focus(), 20);
    } else {
      setOpenMenuId(null);
    }
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, onClose]);

  useEffect(() => {
    const trimmed = query.trim();
    if (!isOpen || !trimmed || isOffline) {
      if (!trimmed) {
        setTracks([]);
        setPlaylists([]);
        setArtists([]);
        setError(null);
      }
      return;
    }

    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
       setLoading(true);
       setError(null);
       try {
         const data = await searchMusic(trimmed, 'all', controller.signal);
         setTracks(data.tracks || []);
         setPlaylists(data.playlists || []);
         setArtists(data.artists || []);
       } catch (err) {
         if ((err as Error).name !== 'AbortError') {
           setError('Unable to reach music search');
         }
       } finally {
         setLoading(false);
       }
     }, 320);

    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [isOffline, isOpen, query]);

  useEffect(() => {
    if (!isOpen || isOffline || !query.trim() || tracks.length === 0) return;
    const timers = tracks.slice(0, 2).map((t, idx) =>
      window.setTimeout(() => {
        prewarmStreamInfo(t.id, 'auto', 'best', {
          title: t.title,
          artist: t.artist,
          isAudio: t.isAudio,
        });
      }, idx === 0 ? 120 : 420)
    );
    return () => {
      timers.forEach((id) => window.clearTimeout(id));
    };
  }, [isOpen, isOffline, query, tracks]);

  if (!isOpen) return null;

  const trimmedQuery = query.trim();
  const showingRecent = !trimmedQuery;
  const visibleTracks = showingRecent ? recentSearches : tracks;

  return (
    <div
      className="fixed inset-0 z-50 bg-black/55 flex justify-center items-start pt-4 px-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Search music"
        className="w-full max-w-[560px] bg-[#1F1F1F] rounded-xl shadow-2xl border border-white/10 overflow-hidden flex flex-col"
      >
        {/* Top Search Input */}
        <div className="h-12 px-4 flex items-center gap-3 border-b border-white/10">
          <Search className="w-4 h-4 text-[#9E9E9E] shrink-0" />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            disabled={isOffline}
            placeholder={isOffline ? 'Search unavailable offline' : 'Search'}
            className="flex-1 bg-transparent text-sm text-white placeholder:text-[#9E9E9E] focus:outline-none disabled:opacity-50"
          />
          {loading && <Loader2 className="w-4 h-4 text-[#9E9E9E] animate-spin shrink-0" />}
          {query && (
            <button
              type="button"
              onClick={() => setQuery('')}
              aria-label="Clear search query"
              className="text-[#9E9E9E] hover:text-white cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          )}
        </div>

        {/* Results / Recent Searches Body */}
        <div className="max-h-[68vh] overflow-y-auto overflow-x-hidden overscroll-none px-3 py-3 flex flex-col gap-1">
          {showingRecent && (
            <div className="flex items-center justify-between px-2 pb-1.5">
              <span className="text-xs font-medium text-[#9E9E9E]">Recent searches</span>
              {recentSearches.length > 0 && (
                <button
                  type="button"
                  onClick={onClearRecentSearches}
                  className="text-xs text-[#9E9E9E] hover:text-white cursor-pointer"
                >
                  Clear
                </button>
              )}
            </div>
          )}

          {isOffline && (
            <p className="px-2 py-6 text-center text-xs text-[#9E9E9E]">
              Offline Mode is active. Switch back online to search live NewPipe streams.
            </p>
          )}

          {!isOffline && error && (
            <p className="px-2 py-4 text-xs text-zinc-300">{error}</p>
          )}

          {!isOffline && showingRecent && recentSearches.length === 0 && (
            <p className="px-2 py-8 text-center text-xs text-[#9E9E9E]">
              Type a song, artist, or playlist to search live via NewPipe API.
            </p>
          )}

          {!isOffline &&
            !showingRecent &&
            !loading &&
            tracks.length === 0 &&
            playlists.length === 0 &&
            artists.length === 0 && (
              <p className="px-2 py-8 text-center text-xs text-[#9E9E9E]">
                No results found for &ldquo;{trimmedQuery}&rdquo;.
              </p>
            )}

          {/* Matching Artists when typing */}
          {!isOffline && !showingRecent && artists.length > 0 && (
            <div className="pb-2 mb-1 border-b border-white/10">
              <p className="px-2 pb-1 text-[11px] text-[#9E9E9E]">Artists</p>
              {artists.slice(0, 4).map((artist) => (
                <button
                  key={artist.id}
                  type="button"
                  onClick={() => {
                    onOpenArtist({ id: artist.id, name: artist.name });
                    onClose();
                  }}
                  className="w-full flex items-center gap-3 px-2 py-1.5 rounded-lg hover:bg-[#2A2A2A] text-left cursor-pointer transition-colors"
                >
                  <div className="w-10 h-10 rounded-full overflow-hidden bg-[#262626] shrink-0">
                    <ArtistAvatar
                      artist={artist.name}
                      preferredSrc={artist.thumbnail || undefined}
                      className="w-10 h-10 object-cover"
                      monochrome={monochromeArtwork}
                    />
                  </div>
                  <div className="min-w-0 flex-1">
                    <p className="text-[13px] font-medium text-white truncate">{artist.name}</p>
                    <p className="text-xs text-[#9E9E9E] truncate">
                      Artist{artist.subscriberText ? ` · ${artist.subscriberText}` : ''}
                    </p>
                  </div>
                </button>
              ))}
            </div>
          )}

          {/* Tracks list */}
          {visibleTracks.map((track) => {
            const isLiked = likedMap.has(track.id);
            const menuOpen = openMenuId === track.id;
            return (
              <div
                key={track.id}
                className="group relative flex items-center gap-3 px-2 py-1.5 rounded-lg hover:bg-[#2A2A2A] transition-colors"
              >
                <button
                  type="button"
                  onMouseEnter={() => prewarmStreamInfo(track.id, 'auto', 'best', { title: track.title, artist: track.artist, isAudio: track.isAudio })}
                  onPointerDown={() => prewarmStreamInfo(track.id, 'auto', 'best', { title: track.title, artist: track.artist, isAudio: track.isAudio })}
                  onClick={() => {
                    onAddRecentSearch(track);
                    onPlayTrack(track, [track], { suggestQueue: true });
                    onClose();
                  }}
                  className="flex items-center gap-3 min-w-0 flex-1 text-left cursor-pointer"
                >
                  <div className="relative w-10 h-10 rounded-md overflow-hidden shrink-0">
                    <ArtworkImage
                      src={track.thumbnail}
                      trackId={track.id}
                      alt={track.title}
                      className="w-10 h-10"
                      monochrome={monochromeArtwork}
                    />
                    <span className="absolute inset-0 bg-black/55 flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity">
                      <Play className="w-3.5 h-3.5 text-white ml-0.5" fill="currentColor" />
                    </span>
                  </div>
                  <div className="min-w-0 flex-1">
                    <p className="text-[13px] font-medium text-white truncate">{track.title}</p>
                    <p className="text-xs text-[#9E9E9E] truncate">
                      {track.artist}
                      {!showingRecent && track.isAudio === true && (
                        <span className="text-zinc-500"> · Audio</span>
                      )}
                      {!showingRecent && track.isAudio === false && (
                        <span className="text-zinc-500"> · Video</span>
                      )}
                    </p>
                  </div>
                </button>

                <div className="flex items-center gap-1 shrink-0">
                  {track.durationLabel && track.durationLabel !== '0:00' && (
                    <span className="font-mono text-xs text-[#9E9E9E] tabular-nums mr-1">
                      {track.durationLabel}
                    </span>
                  )}

                  <button
                    type="button"
                    onClick={() => setOpenMenuId(menuOpen ? null : track.id)}
                    aria-label={`Options for ${track.title}`}
                    className="w-7 h-7 rounded flex items-center justify-center text-[#9E9E9E] hover:text-white cursor-pointer"
                  >
                    <MoreVertical className="w-4 h-4" />
                  </button>

                  {showingRecent && (
                    <button
                      type="button"
                      onClick={() => onRemoveRecentSearch(track.id)}
                      aria-label={`Remove ${track.title} from recent searches`}
                      className="w-7 h-7 rounded flex items-center justify-center text-[#9E9E9E] hover:text-white cursor-pointer"
                    >
                      <X className="w-4 h-4" />
                    </button>
                  )}
                </div>

                {menuOpen && (
                  <div className="absolute right-2 top-11 z-40 w-52 bg-[#161616] border border-zinc-800 rounded-md shadow-2xl p-1.5">
                    <button
                      type="button"
                      onClick={() => {
                        onToggleLike(track);
                        setOpenMenuId(null);
                      }}
                      className="w-full text-left px-2.5 py-2 rounded text-xs text-white hover:bg-[#262626] flex items-center gap-2 cursor-pointer"
                    >
                      <Heart className="w-3.5 h-3.5" fill={isLiked ? 'currentColor' : 'none'} />
                      <span>{isLiked ? 'Remove from Liked songs' : 'Add to Liked songs'}</span>
                    </button>
                    <p className="px-2.5 pt-2 pb-1 text-[11px] text-zinc-500 border-t border-zinc-800 mt-1">
                      Add to Playlist
                    </p>
                    {!isLoggedIn ? (
                      <button
                        type="button"
                        onClick={() => {
                          setOpenMenuId(null);
                          onOpenAuth?.();
                        }}
                        className="w-full text-left px-2.5 py-1.5 rounded text-xs text-white hover:bg-[#262626] cursor-pointer"
                      >
                        Sign in to use playlists
                      </button>
                    ) : userPlaylists.length === 0 ? (
                      <p className="px-2.5 py-1.5 text-xs text-zinc-400">No playlists yet</p>
                    ) : (
                      userPlaylists.map((pl) => {
                        const already = pl.tracks.some((t) => t.id === track.id);
                        return (
                          <button
                            key={pl.id}
                            type="button"
                            onClick={() => {
                              onAddToPlaylist(pl.id, track);
                              setAddedFeedback(`${track.id}:${pl.id}`);
                              window.setTimeout(() => {
                                setAddedFeedback(null);
                                setOpenMenuId(null);
                              }, 400);
                            }}
                            className="w-full text-left px-2.5 py-1.5 rounded text-xs text-zinc-200 hover:bg-[#262626] flex items-center justify-between cursor-pointer"
                          >
                            <span className="truncate flex items-center gap-1.5">
                              <Plus className="w-3 h-3 text-zinc-400" />
                              {pl.name}
                            </span>
                            {(already || addedFeedback === `${track.id}:${pl.id}`) && (
                              <Check className="w-3.5 h-3.5 text-white shrink-0" />
                            )}
                          </button>
                        );
                      })
                    )}
                  </div>
                )}
              </div>
            );
          })}

          {/* Matching Playlists when typing */}
          {!isOffline && !showingRecent && playlists.length > 0 && (
            <div className="pt-2 mt-1 border-t border-white/10">
              <p className="px-2 pb-1 text-[11px] text-[#9E9E9E]">Playlists &amp; Albums</p>
              {playlists.slice(0, 5).map((pl) => (
                <button
                  key={pl.id}
                  type="button"
                  onClick={() => {
                    onOpenRemotePlaylist(pl);
                    onClose();
                  }}
                  className="w-full flex items-center gap-3 px-2 py-1.5 rounded-lg hover:bg-[#2A2A2A] text-left cursor-pointer"
                >
                  <ArtworkImage
                    src={pl.thumbnail}
                    alt={pl.title}
                    className="w-10 h-10 rounded-md"
                    monochrome={monochromeArtwork}
                  />
                  <div className="min-w-0 flex-1">
                    <p className="text-[13px] font-medium text-white truncate">{pl.title}</p>
                    <p className="text-xs text-[#9E9E9E] truncate">{pl.subtitle}</p>
                  </div>
                </button>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
