import { Check, Heart, MoreVertical, Pause, Play, Plus, RefreshCw, WifiOff } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { prewarmStreamInfo } from '../../lib/apiClient';
import type {
  LikedTrackEntry,
  PlaylistRow,
  PlaylistSummary,
  Track,
  UserPlaylist,
} from '../../types/music';
import { ArtworkImage } from '../ArtworkImage';

interface HomePageProps {
  tracks: Track[];
  playlistRows: PlaylistRow[];
  playlists: PlaylistSummary[];
  isLoggedIn: boolean;
  hasPersonalHistory?: boolean;
  forYouTracks: Track[];
  loading: boolean;
  loadingMore: boolean;
  hasMore: boolean;
  error: string | null;
  isOffline: boolean;
  offlineModeEnabled?: boolean;
  onGoOnline?: () => void;
  onRefresh: () => void;
  onFetchMore: () => void;
  currentTrackId?: string;
  isPlaying: boolean;
  onPlayTrack: (track: Track, queue?: Track[]) => void;
  onTogglePlay: () => void;
  likedMap: Map<string, LikedTrackEntry>;
  onToggleLike: (track: Track) => void;
  userPlaylists: UserPlaylist[];
  onAddToPlaylist: (playlistId: string, track: Track) => void;
  onOpenRemotePlaylist: (playlist: PlaylistSummary) => void;
  onOpenAuth?: () => void;
  monochromeArtwork: boolean;
}

function useDragScroll(hasMore: boolean, loadingMore: boolean, onFetchMore: () => void) {
  const ref = useRef<HTMLDivElement | null>(null);
  const dragState = useRef<{ active: boolean; startX: number; scrollLeft: number; moved: boolean }>({
    active: false,
    startX: 0,
    scrollLeft: 0,
    moved: false,
  });

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    const el = ref.current;
    if (!el || e.pointerType !== 'mouse' || e.button !== 0) return;
    dragState.current = {
      active: true,
      startX: e.clientX,
      scrollLeft: el.scrollLeft,
      moved: false,
    };
  };

  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const el = ref.current;
    if (!el || !dragState.current.active) return;
    const dx = e.clientX - dragState.current.startX;
    if (Math.abs(dx) > 4) {
      dragState.current.moved = true;
      el.scrollLeft = dragState.current.scrollLeft - dx;
    }
  };

  const onPointerUpOrLeave = () => {
    dragState.current.active = false;
  };

  const onScroll = (e: React.UIEvent<HTMLDivElement>) => {
    if (!hasMore || loadingMore) return;
    const el = e.currentTarget;
    const remaining = el.scrollWidth - (el.scrollLeft + el.clientWidth);
    if (remaining < 180) {
      onFetchMore();
    }
  };

  const wasDragged = () => dragState.current.moved;

  return { ref, onPointerDown, onPointerMove, onPointerUpOrLeave, onScroll, wasDragged };
}

function PlaylistCollectionRow({
  row,
  hasMore,
  loadingMore,
  onFetchMore,
  onOpenRemotePlaylist,
  monochromeArtwork,
}: {
  row: PlaylistRow;
  hasMore: boolean;
  loadingMore: boolean;
  onFetchMore: () => void;
  onOpenRemotePlaylist: (playlist: PlaylistSummary) => void;
  monochromeArtwork: boolean;
}) {
  const drag = useDragScroll(hasMore, loadingMore, onFetchMore);

  return (
    <section className="flex flex-col gap-2.5">
      <h2
        className="text-[1.6rem] leading-tight tracking-tight font-semibold text-white"
        style={{ fontFamily: 'var(--font-display)' }}
      >
        {row.title}
      </h2>

      <div
        ref={drag.ref}
        onPointerDown={drag.onPointerDown}
        onPointerMove={drag.onPointerMove}
        onPointerUp={drag.onPointerUpOrLeave}
        onPointerLeave={drag.onPointerUpOrLeave}
        onScroll={drag.onScroll}
        className="flex gap-1.5 overflow-x-auto overscroll-x-contain touch-pan-x touch-pan-y no-scrollbar select-none cursor-grab active:cursor-grabbing"
      >
        {row.items.map((pl) => (
          <button
            key={pl.id}
            type="button"
            onClick={() => {
              if (!drag.wasDragged()) onOpenRemotePlaylist(pl);
            }}
            className="group w-[184px] shrink-0 text-left p-1.5 rounded-lg hover:bg-[#1E1E1E] transition-colors cursor-pointer flex flex-col gap-1.5"
          >
            <ArtworkImage
              src={pl.thumbnail}
              alt={pl.title}
              className="w-[170px] h-[170px] rounded-lg pointer-events-none"
              monochrome={monochromeArtwork}
            />
            <div className="min-w-0 px-0.5">
              <p className="text-[13px] font-medium text-white truncate">{pl.title}</p>
              <p className="text-[11px] text-[#9E9E9E] truncate mt-0.5">{pl.subtitle}</p>
            </div>
          </button>
        ))}
      </div>
    </section>
  );
}

export function HomePage({
  tracks,
  playlistRows,
  playlists,
  isLoggedIn,
  hasPersonalHistory,
  forYouTracks,
  loading,
  loadingMore,
  hasMore,
  error,
  isOffline,
  offlineModeEnabled,
  onGoOnline,
  onRefresh,
  onFetchMore,
  currentTrackId,
  isPlaying,
  onPlayTrack,
  onTogglePlay,
  likedMap,
  onToggleLike,
  userPlaylists,
  onAddToPlaylist,
  onOpenRemotePlaylist,
  onOpenAuth,
  monochromeArtwork,
}: HomePageProps) {
  const [openMenuId, setOpenMenuId] = useState<string | null>(null);
  const [addedFeedback, setAddedFeedback] = useState<string | null>(null);

  const effectiveRows: PlaylistRow[] = (
    playlistRows.length > 0
      ? playlistRows
      : playlists.length > 0
        ? [{ id: 'row-pop-hits', title: 'Pop Hits', items: playlists }]
        : []
  ).slice(0, 4);

  const visibleForYou = forYouTracks.slice(0, 10);

  useEffect(() => {
    if (isOffline) return;
    const topTracks = [...visibleForYou, ...tracks]
      .filter((t) => t?.id && t.id !== currentTrackId)
      .filter((t, i, arr) => arr.findIndex((x) => x.id === t.id) === i)
      .slice(0, 2);
    if (topTracks.length === 0) return;

    const timers = topTracks.map((t, idx) =>
      window.setTimeout(() => {
        prewarmStreamInfo(t.id, 'auto', 'best', {
          title: t.title,
          artist: t.artist,
          isAudio: t.isAudio,
        });
      }, idx === 0 ? 150 : 500)
    );
    return () => {
      timers.forEach((id) => window.clearTimeout(id));
    };
  }, [isOffline, currentTrackId, tracks, forYouTracks]);

  const renderCompactTrackRow = (track: Track, queue: Track[], scopePrefix: string) => {
    const isCurrent = track.id === currentTrackId;
    const likedEntry = likedMap.get(track.id);
    const isLiked = Boolean(likedEntry);
    const menuKey = `${scopePrefix}:${track.id}`;
    const menuOpen = openMenuId === menuKey;

    return (
      <div
        key={menuKey}
        className={`group relative flex items-center gap-3 px-2 py-1.5 rounded-lg transition-colors duration-150 ${
          isCurrent ? 'bg-[#222222]' : 'hover:bg-[#1C1C1C]'
        }`}
      >
        <button
          type="button"
          onMouseEnter={() => {
            if (!isCurrent) prewarmStreamInfo(track.id, 'auto', 'best', { title: track.title, artist: track.artist, isAudio: track.isAudio });
          }}
          onPointerDown={() => {
            if (!isCurrent) prewarmStreamInfo(track.id, 'auto', 'best', { title: track.title, artist: track.artist, isAudio: track.isAudio });
          }}
          onClick={() => (isCurrent ? onTogglePlay() : onPlayTrack(track, queue))}
          className="flex items-center gap-3 min-w-0 flex-1 text-left cursor-pointer"
        >
          <div className="relative w-11 h-11 rounded-md overflow-hidden shrink-0">
            <ArtworkImage
              src={track.thumbnail}
              trackId={track.id}
              alt={track.title}
              className="w-11 h-11"
              monochrome={monochromeArtwork}
            />
            <span
              className={`absolute inset-0 bg-black/55 flex items-center justify-center transition-opacity ${
                isCurrent ? 'opacity-100' : 'opacity-0 group-hover:opacity-100'
              }`}
            >
              {isCurrent && isPlaying ? (
                <Pause className="w-4 h-4 text-white" fill="currentColor" />
              ) : (
                <Play className="w-4 h-4 text-white ml-0.5" fill="currentColor" />
              )}
            </span>
          </div>

          <div className="min-w-0 flex-1">
            <p className="text-[13px] font-medium text-white truncate">{track.title}</p>
            <p className="text-xs text-[#9E9E9E] truncate mt-0.5">{track.artist}</p>
          </div>
        </button>

        <div className="flex items-center gap-1.5 shrink-0">
          <span className="font-mono text-xs text-[#9E9E9E] tabular-nums">
            {track.durationLabel}
          </span>

          <button
            type="button"
            onClick={() => setOpenMenuId(menuOpen ? null : menuKey)}
            aria-label={`Track options for ${track.title}`}
            className="w-7 h-7 rounded flex items-center justify-center text-[#9E9E9E] hover:text-white cursor-pointer"
          >
            <MoreVertical className="w-4 h-4" />
          </button>
        </div>

        {menuOpen && (
          <div className="absolute right-1 top-12 z-30 w-52 bg-[#1A1A1A] border border-zinc-800 rounded-md shadow-2xl p-1.5">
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
                const feedbackKey = `${menuKey}:${pl.id}`;
                return (
                  <button
                    key={pl.id}
                    type="button"
                    onClick={() => {
                      onAddToPlaylist(pl.id, track);
                      setAddedFeedback(feedbackKey);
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
                    {(already || addedFeedback === feedbackKey) && (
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
  };

  return (
    <div className="w-full px-5 lg:px-7 py-4 flex flex-col gap-7">
      {isOffline && (
        <div className="px-3.5 py-2 rounded-xl bg-[#181818] border border-white/[0.06] flex items-center justify-between gap-3">
          <div className="flex items-center gap-2 text-xs text-zinc-300 min-w-0">
            <WifiOff className="w-3.5 h-3.5 text-zinc-400 shrink-0" />
            <span className="truncate">
              {offlineModeEnabled
                ? 'Offline mode is on. Switch to online mode to browse Home.'
                : 'No internet connection. Connect to open in online mode.'}
            </span>
          </div>
          {offlineModeEnabled && onGoOnline && (
            <button
              type="button"
              onClick={onGoOnline}
              className="h-7 px-3 rounded-lg bg-[#262626] hover:bg-[#303030] text-xs font-medium text-white shrink-0 transition-colors cursor-pointer"
            >
              Go online
            </button>
          )}
        </div>
      )}

      {/* Top Tracks — Compact 3-Column Grid */}
      <section className="flex flex-col gap-2.5 pt-1">
        {isOffline || loading ? (
          <>
            <div className="flex items-center justify-between h-9">
              <div className="h-7 w-36 bg-[#1C1C1C] rounded animate-pulse" />
              {!isOffline && (
                <div className="h-8 w-20 bg-[#1C1C1C] rounded animate-pulse" />
              )}
            </div>
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-x-6 gap-y-2">
              {Array.from({ length: 9 }).map((_, i) => (
                <div
                  key={i}
                  className="h-14 rounded-lg bg-[#1A1A1A] animate-pulse"
                />
              ))}
            </div>
          </>
        ) : (
          <>
            <div className="flex items-center justify-between">
              <h2
                className="text-[1.6rem] leading-tight tracking-tight font-semibold text-white"
                style={{ fontFamily: 'var(--font-display)' }}
              >
                For You
              </h2>
              <button
                type="button"
                onClick={onRefresh}
                className="h-8 px-3 rounded border border-zinc-800 bg-[#1A1A1A] text-xs text-zinc-300 hover:text-white hover:border-zinc-600 flex items-center gap-1.5 cursor-pointer"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                <span>Refresh</span>
              </button>
            </div>

            {error ? (
              <div className="p-5 rounded-lg border border-zinc-800 bg-[#1A1A1A] flex items-center justify-between gap-4">
                <div>
                  <p className="text-sm font-medium text-white">Unable to fetch live feed</p>
                  <p className="text-xs text-zinc-400 mt-1">{error}</p>
                </div>
                <button
                  type="button"
                  onClick={onRefresh}
                  className="h-9 px-4 rounded-md bg-white text-black text-xs font-semibold hover:bg-zinc-200 cursor-pointer"
                >
                  Retry
                </button>
              </div>
            ) : tracks.length === 0 ? (
              <div className="p-8 rounded-lg border border-zinc-900 bg-[#1A1A1A] text-center text-sm text-zinc-400">
                No chart tracks returned. Try searching directly in Search.
              </div>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-x-6 gap-y-1">
                {tracks.slice(0, 15).map((track) =>
                  renderCompactTrackRow(track, tracks, 'top')
                )}
              </div>
            )}
          </>
        )}
      </section>

      {/* Personalized For You (visible only when signed in or YouTube data active, online, and after 10 played songs) */}
      {(hasPersonalHistory ?? isLoggedIn) && !isOffline && forYouTracks.length >= 10 && (
        loading ? (
          <section className="flex flex-col gap-2.5 pb-1">
            <div className="h-7 w-36 bg-[#1C1C1C] rounded animate-pulse" />
            <div className="flex gap-1.5 overflow-hidden">
              {Array.from({ length: 8 }).map((_, i) => (
                <div key={i} className="w-[184px] shrink-0 flex flex-col gap-1.5 p-1.5">
                  <div className="w-[170px] h-[170px] rounded-lg bg-[#1C1C1C] animate-pulse" />
                  <div className="h-3.5 w-32 bg-[#1C1C1C] rounded animate-pulse mt-0.5" />
                  <div className="h-3 w-20 bg-[#1C1C1C] rounded animate-pulse" />
                </div>
              ))}
            </div>
          </section>
        ) : (
          <section className="flex flex-col gap-2.5 pb-1">
            <div className="flex items-center justify-between gap-4">
              <h2
                className="text-[1.6rem] leading-tight tracking-tight font-semibold text-white"
                style={{ fontFamily: 'var(--font-display)' }}
              >
                Jump back in
              </h2>
            </div>

            <div className="flex gap-1.5 overflow-x-auto overscroll-x-contain touch-pan-x touch-pan-y no-scrollbar select-none">
            {forYouTracks.map((track) => {
              const isCurrent = track.id === currentTrackId;
              const likedEntry = likedMap.get(track.id);
              const isLiked = Boolean(likedEntry);
              const menuKey = `foryou_card:${track.id}`;
              const menuOpen = openMenuId === menuKey;

              return (
                <div
                  key={track.id}
                  className="group relative w-[184px] shrink-0 text-left p-1.5 rounded-lg hover:bg-[#1E1E1E] transition-colors flex flex-col gap-1.5"
                >
                  <button
                    type="button"
                    onMouseEnter={() => {
                      if (!isCurrent) prewarmStreamInfo(track.id, 'auto', 'best', { title: track.title, artist: track.artist, isAudio: track.isAudio });
                    }}
                    onPointerDown={() => {
                      if (!isCurrent) prewarmStreamInfo(track.id, 'auto', 'best', { title: track.title, artist: track.artist, isAudio: track.isAudio });
                    }}
                    onClick={() => (isCurrent ? onTogglePlay() : onPlayTrack(track, forYouTracks))}
                    className="group/card relative w-[170px] h-[170px] rounded-lg overflow-hidden shrink-0 cursor-pointer block text-left"
                  >
                      <ArtworkImage
                        src={track.thumbnail}
                        trackId={track.id}
                        alt={track.title}
                        className="w-[170px] h-[170px]"
                        monochrome={monochromeArtwork}
                      />
                      <span
                        className={`absolute inset-0 bg-black/55 flex items-center justify-center transition-opacity ${
                          isCurrent ? 'opacity-100' : 'opacity-0 group-hover/card:opacity-100'
                        }`}
                      >
                        {isCurrent && isPlaying ? (
                          <Pause className="w-8 h-8 text-white" fill="currentColor" />
                        ) : (
                          <Play className="w-8 h-8 text-white ml-0.5" fill="currentColor" />
                        )}
                      </span>
                    </button>

                    <div className="min-w-0 px-0.5 flex items-start justify-between gap-1">
                      <div className="min-w-0 flex-1">
                        <p className="text-[13px] font-medium text-white truncate">{track.title}</p>
                        <p className="text-[11px] text-[#9E9E9E] truncate mt-0.5">{track.artist}</p>
                      </div>

                      <button
                        type="button"
                        onClick={() => setOpenMenuId(menuOpen ? null : menuKey)}
                        aria-label={`Track options for ${track.title}`}
                        className="w-6 h-6 rounded flex items-center justify-center text-[#9E9E9E] hover:text-white shrink-0 cursor-pointer"
                      >
                        <MoreVertical className="w-4 h-4" />
                      </button>
                    </div>

                    {menuOpen && (
                      <div className="absolute right-2 top-28 z-30 w-52 bg-[#1A1A1A] border border-zinc-800 rounded-md shadow-2xl p-1.5">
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
                            const feedbackKey = `${menuKey}:${pl.id}`;
                            return (
                              <button
                                key={pl.id}
                                type="button"
                                onClick={() => {
                                  onAddToPlaylist(pl.id, track);
                                  setAddedFeedback(feedbackKey);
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
                                {(already || addedFeedback === feedbackKey) && (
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
              </div>
          </section>
        )
      )}

      {/* Curated YouTube Music Playlist Collections */}
      {isOffline || loading ? (
        <div className="flex flex-col gap-7">
          {Array.from({ length: 4 }).map((_, rIdx) => (
            <div key={rIdx} className="flex flex-col gap-2.5">
              <div className="h-7 w-44 bg-[#1C1C1C] rounded animate-pulse" />
              <div className="flex gap-1.5 overflow-hidden">
                {Array.from({ length: 8 }).map((__, i) => (
                  <div key={i} className="w-[184px] shrink-0 flex flex-col gap-1.5 p-1.5">
                    <div className="w-[170px] h-[170px] rounded-lg bg-[#1C1C1C] animate-pulse" />
                    <div className="h-3 w-28 bg-[#1C1C1C] rounded animate-pulse" />
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>
      ) : effectiveRows.length === 0 ? null : (
        effectiveRows.map((row) => (
          <PlaylistCollectionRow
            key={row.id}
            row={row}
            hasMore={hasMore}
            loadingMore={loadingMore}
            onFetchMore={onFetchMore}
            onOpenRemotePlaylist={onOpenRemotePlaylist}
            monochromeArtwork={monochromeArtwork}
          />
        ))
      )}
    </div>
  );
}
