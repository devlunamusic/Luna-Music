import {
  ArrowDownUp,
  ArrowLeft,
  Bookmark,
  Check,
  Download,
  Heart,
  ListMusic,
  ListPlus,
  Loader2,
  MoreVertical,
  Pause,
  Play,
  Plus,
  Search,
  Shuffle,
  Trash2,
  X,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { LikedTrackEntry, PlaylistSummary, Track, UserPlaylist } from '../../types/music';
import { upgradeThumbnailUrl } from '../../utils/format';
import { ArtworkImage } from '../ArtworkImage';

interface PlaylistsPageProps {
  playlists: UserPlaylist[];
  selectedPlaylistId: string | null;
  onSelectPlaylist: (id: string | null) => void;
  remotePlaylist: { summary: PlaylistSummary; tracks: Track[]; loading: boolean } | null;
  onClearRemotePlaylist: () => void;
  onCreatePlaylist: (name: string, description: string) => void;
  onImportYouTubePlaylist: (
    urlOrId: string,
    customName?: string
  ) => Promise<{ ok: boolean; message: string; playlistId?: string }>;
  onDeletePlaylist: (id: string) => void;
  onRemoveTrackFromPlaylist: (playlistId: string, trackId: string) => void;
  onSaveRemotePlaylistLocally: (summary: PlaylistSummary, tracks: Track[]) => void;
  onAddToQueue: (tracks: Track[]) => void;
  currentTrackId?: string;
  isPlaying: boolean;
  onPlayTrack: (track: Track, queue?: Track[]) => void;
  onTogglePlay: () => void;
  likedMap: Map<string, LikedTrackEntry>;
  onToggleLike: (track: Track) => void;
  onAddToPlaylist: (playlistId: string, track: Track) => void;
  monochromeArtwork: boolean;
  isLoggedIn: boolean;
  isCloudSynced: boolean;
  onOpenAuth: () => void;
}

type TrackSortMode = 'order' | 'title' | 'artist';
type PlaylistSortMode = 'recent' | 'name' | 'tracks';

function formatTracksDuration(tracks: Track[]): string {
  const totalSec = tracks.reduce((sum, t) => sum + (t.durationSeconds || 0), 0);
  if (totalSec <= 0) return '0 min';
  const totalMin = Math.round(totalSec / 60);
  const hrs = Math.floor(totalMin / 60);
  const mins = totalMin % 60;
  if (hrs > 0) return `${hrs} hr ${mins} min`;
  return `${Math.max(1, totalMin)} min`;
}

export function PlaylistsPage({
  playlists,
  selectedPlaylistId,
  onSelectPlaylist,
  remotePlaylist,
  onClearRemotePlaylist,
  onCreatePlaylist,
  onImportYouTubePlaylist,
  onDeletePlaylist,
  onRemoveTrackFromPlaylist,
  onSaveRemotePlaylistLocally,
  onAddToQueue,
  currentTrackId,
  isPlaying,
  onPlayTrack,
  onTogglePlay,
  likedMap,
  onToggleLike,
  onAddToPlaylist,
  monochromeArtwork,
  isLoggedIn,
  isCloudSynced,
  onOpenAuth,
}: PlaylistsPageProps) {
  const [activePanel, setActivePanel] = useState<'none' | 'create' | 'import'>('none');
  const [newName, setNewName] = useState('');
  const [newDesc, setNewDesc] = useState('');

  const [ytInput, setYtInput] = useState('');
  const [ytCustomName, setYtCustomName] = useState('');
  const [importing, setImporting] = useState(false);
  const [importFeedback, setImportFeedback] = useState<{ ok: boolean; text: string } | null>(null);

  const [filterText, setFilterText] = useState('');
  const [trackSort, setTrackSort] = useState<TrackSortMode>('order');
  const [playlistSort, setPlaylistSort] = useState<PlaylistSortMode>('recent');
  const [openMenuId, setOpenMenuId] = useState<string | null>(null);
  const [addedFeedback, setAddedFeedback] = useState<string | null>(null);

  const scrollRef = useRef<HTMLDivElement | null>(null);

  const activeLocal = useMemo(
    () => playlists.find((p) => p.id === selectedPlaylistId) || null,
    [playlists, selectedPlaylistId]
  );

  useEffect(() => {
    if (!isLoggedIn && activePanel !== 'none') {
      setActivePanel('none');
    }
  }, [isLoggedIn, activePanel]);

  useEffect(() => {
    setFilterText('');
    setOpenMenuId(null);
    scrollRef.current?.focus({ preventScroll: true });
  }, [remotePlaylist?.summary.id, selectedPlaylistId]);

  useEffect(() => {
    if (!openMenuId) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (!target?.closest('[data-playlist-menu]')) {
        setOpenMenuId(null);
      }
    };
    window.addEventListener('mousedown', onDown);
    return () => window.removeEventListener('mousedown', onDown);
  }, [openMenuId]);

  const filteredOverviewPlaylists = useMemo(() => {
    const q = filterText.trim().toLowerCase();
    const list = playlists.filter((pl) =>
      q
        ? pl.name.toLowerCase().includes(q) || pl.description.toLowerCase().includes(q)
        : true
    );
    if (playlistSort === 'name') {
      return [...list].sort((a, b) => a.name.localeCompare(b.name));
    }
    if (playlistSort === 'tracks') {
      return [...list].sort((a, b) => b.tracks.length - a.tracks.length);
    }
    return list;
  }, [filterText, playlistSort, playlists]);

  const allOverviewTracks = useMemo(
    () => playlists.flatMap((pl) => pl.tracks),
    [playlists]
  );

  const totalOverviewTracks = useMemo(
    () => playlists.reduce((sum, pl) => sum + pl.tracks.length, 0),
    [playlists]
  );

  const handleCreate = (e: React.FormEvent) => {
    e.preventDefault();
    if (!newName.trim()) return;
    onCreatePlaylist(newName.trim(), newDesc.trim());
    setNewName('');
    setNewDesc('');
    setActivePanel('none');
  };

  const handleImportSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!ytInput.trim() || importing) return;
    setImporting(true);
    setImportFeedback(null);
    try {
      const result = await onImportYouTubePlaylist(ytInput.trim(), ytCustomName.trim() || undefined);
      setImportFeedback({ ok: result.ok, text: result.message });
      if (result.ok) {
        setYtInput('');
        setYtCustomName('');
        setActivePanel('none');
        if (result.playlistId) {
          onSelectPlaylist(result.playlistId);
        }
      }
    } finally {
      setImporting(false);
    }
  };

  const renderDetailView = (opts: {
    mode: 'remote' | 'local';
    title: string;
    subtitle: string;
    thumbnail: string;
    tracks: Track[];
    loading?: boolean;
    sourceLabel: string;
    isSavedRemote?: boolean;
    onBack: () => void;
    onSaveRemote?: () => void;
    onDeleteLocal?: () => void;
    onRemoveTrack?: (trackId: string) => void;
  }) => {
    const q = filterText.trim().toLowerCase();
    const baseFiltered = opts.tracks.filter((t) =>
      q
        ? t.title.toLowerCase().includes(q) ||
          t.artist.toLowerCase().includes(q) ||
          (t.album || '').toLowerCase().includes(q)
        : true
    );
    const displayedTracks =
      trackSort === 'title'
        ? [...baseFiltered].sort((a, b) => a.title.localeCompare(b.title))
        : trackSort === 'artist'
          ? [...baseFiltered].sort((a, b) => a.artist.localeCompare(b.artist))
          : baseFiltered;

    const isListPlaying =
      isPlaying && displayedTracks.some((t) => t.id === currentTrackId);
    const totalDuration = formatTracksDuration(opts.tracks);

    const handlePlayAll = () => {
      if (displayedTracks.length === 0) return;
      if (isListPlaying) {
        onTogglePlay();
      } else {
        onPlayTrack(displayedTracks[0], displayedTracks);
      }
    };

    const handleShuffle = () => {
      if (displayedTracks.length === 0) return;
      const shuffled = [...displayedTracks];
      for (let i = shuffled.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
      }
      onPlayTrack(shuffled[0], shuffled);
    };

    const cycleTrackSort = () => {
      setTrackSort((prev) =>
        prev === 'order' ? 'title' : prev === 'title' ? 'artist' : 'order'
      );
    };

    const trackSortLabel =
      trackSort === 'order'
        ? 'Sort: Playlist Order'
        : trackSort === 'title'
          ? 'Sort: Title (A–Z)'
          : 'Sort: Artist (A–Z)';

    return (
      <div className="relative h-full overflow-hidden">
        {/* Stationary Ambient Top Gradient / Artwork Glow */}
        <div aria-hidden="true" className="pointer-events-none absolute inset-x-0 top-0 h-80 overflow-hidden">
          {opts.thumbnail ? (
            <>
              <img
                key={opts.thumbnail}
                src={upgradeThumbnailUrl(opts.thumbnail) || opts.thumbnail}
                alt=""
                referrerPolicy="no-referrer"
                onError={(e) => {
                  e.currentTarget.style.display = 'none';
                }}
                className={`w-full h-full object-cover blur-[85px] scale-125 opacity-35 ${
                  monochromeArtwork ? 'grayscale' : ''
                }`}
              />
              <div className="absolute inset-0 bg-gradient-to-b from-black/25 via-[#121212]/75 to-[#121212]" />
            </>
          ) : (
            <div
              className={`w-full h-full ${
                monochromeArtwork
                  ? 'bg-gradient-to-b from-[#232323] via-[#171717]/80 to-[#121212]'
                  : 'bg-gradient-to-b from-[#171E4B] via-[#141933]/80 to-[#121212]'
              }`}
            />
          )}
        </div>

        {/* Scrollable Inner Content */}
        <div
          ref={scrollRef}
          tabIndex={-1}
          className="relative z-10 h-full overflow-y-auto overflow-x-hidden overscroll-none no-scrollbar px-6 lg:px-9 py-6 lg:py-8 outline-none"
        >
          <div className="max-w-[1400px] mx-auto flex flex-col gap-5">
            <button
              type="button"
              onClick={opts.onBack}
              className="inline-flex items-center gap-2 text-xs text-zinc-300/80 hover:text-white w-fit cursor-pointer"
            >
              <ArrowLeft className="w-4 h-4" />
              <span>All playlists</span>
            </button>

            {/* Hero Header matching LikedPage */}
            <section className="flex flex-col sm:flex-row sm:items-end gap-5">
              <div className="w-28 h-28 sm:w-32 sm:h-32 rounded-2xl overflow-hidden bg-gradient-to-br from-white/15 via-white/10 to-white/5 border border-white/[0.08] shadow-[0_18px_40px_rgba(0,0,0,0.45)] flex items-center justify-center shrink-0">
                {opts.thumbnail ? (
                  <ArtworkImage
                    src={opts.thumbnail}
                    alt={opts.title}
                    className="w-full h-full"
                    monochrome={monochromeArtwork}
                  />
                ) : (
                  <ListMusic className="w-12 h-12 sm:w-14 sm:h-14 text-white/80" />
                )}
              </div>

              <div className="flex flex-col gap-1.5 min-w-0 pb-0.5">
                <h1
                  className="text-3xl sm:text-5xl font-bold text-white tracking-tight leading-tight line-clamp-2"
                  style={{ fontFamily: 'var(--font-display)' }}
                >
                  {opts.title}
                </h1>
                <p className="text-xs sm:text-sm text-zinc-300/85 mt-0.5 font-normal truncate">
                  {opts.tracks.length} {opts.tracks.length === 1 ? 'track' : 'tracks'}
                  {' · '}
                  {totalDuration}
                  {' · '}
                  {opts.sourceLabel}
                  {opts.subtitle ? ` · ${opts.subtitle}` : ''}
                </p>
              </div>
            </section>

            {/* Action Toolbar matching LikedPage */}
            <div className="flex items-center justify-between gap-3 flex-wrap">
              <div className="flex items-center gap-2.5">
                <button
                  type="button"
                  disabled={displayedTracks.length === 0}
                  onClick={handlePlayAll}
                  className="h-9 px-4 rounded-lg bg-[#E4F0CC] hover:bg-[#d7e8b6] text-black text-xs font-semibold disabled:opacity-40 flex items-center gap-1.5 transition-colors cursor-pointer"
                >
                  {isListPlaying ? (
                    <Pause className="w-3.5 h-3.5" fill="currentColor" />
                  ) : (
                    <Play className="w-3.5 h-3.5" fill="currentColor" />
                  )}
                  <span>{isListPlaying ? 'Pause' : 'Play all'}</span>
                </button>

                <button
                  type="button"
                  disabled={displayedTracks.length === 0}
                  onClick={handleShuffle}
                  title="Shuffle play"
                  aria-label="Shuffle play playlist"
                  className="w-10 h-9 rounded-lg bg-white/10 hover:bg-white/15 text-white disabled:opacity-40 flex items-center justify-center transition-colors cursor-pointer"
                >
                  <Shuffle className="w-4 h-4" />
                </button>

                {opts.mode === 'remote' && opts.onSaveRemote && (
                  <button
                    type="button"
                    disabled={opts.tracks.length === 0 || opts.isSavedRemote}
                    onClick={opts.onSaveRemote}
                    className="h-9 px-3.5 rounded-lg bg-white/10 hover:bg-white/15 text-xs font-medium text-white disabled:opacity-50 flex items-center gap-1.5 transition-colors cursor-pointer"
                  >
                    {opts.isSavedRemote ? (
                      <>
                        <Check className="w-3.5 h-3.5" />
                        <span>Saved</span>
                      </>
                    ) : (
                      <>
                        <Bookmark className="w-3.5 h-3.5" />
                        <span>Save to playlists</span>
                      </>
                    )}
                  </button>
                )}

                {opts.mode === 'local' && opts.onDeleteLocal && (
                  <button
                    type="button"
                    onClick={opts.onDeleteLocal}
                    className="h-9 px-3.5 rounded-lg bg-white/10 hover:bg-white/15 text-xs font-medium text-zinc-200 hover:text-white flex items-center gap-1.5 transition-colors cursor-pointer"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                    <span>Delete</span>
                  </button>
                )}
              </div>

              <div className="flex items-center gap-2">
                <div className="relative w-48 sm:w-60">
                  <Search className="w-3.5 h-3.5 text-zinc-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    type="text"
                    value={filterText}
                    onChange={(e) => setFilterText(e.target.value)}
                    placeholder="Search in playlist"
                    aria-label="Search in playlist"
                    className="w-full h-9 pl-8 pr-3 rounded-lg bg-white/10 border border-white/[0.06] text-xs text-white placeholder:text-zinc-400 focus:outline-none focus:border-white/25 transition-colors"
                  />
                </div>

                <button
                  type="button"
                  disabled={displayedTracks.length === 0}
                  onClick={() => onAddToQueue(displayedTracks)}
                  className="h-9 px-3.5 rounded-lg bg-white/10 hover:bg-white/15 text-xs font-medium text-white disabled:opacity-40 flex items-center gap-1.5 whitespace-nowrap transition-colors cursor-pointer"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>Add to queue</span>
                </button>

                <button
                  type="button"
                  onClick={cycleTrackSort}
                  title={trackSortLabel}
                  aria-label={trackSortLabel}
                  className="w-9 h-9 rounded-lg bg-white/10 hover:bg-white/15 text-white flex items-center justify-center transition-colors cursor-pointer"
                >
                  <ArrowDownUp className="w-4 h-4" />
                </button>
              </div>
            </div>

            {/* Track List Directly on Page */}
            {opts.loading ? (
              <div className="flex flex-col gap-1.5">
                {Array.from({ length: 8 }).map((_, i) => (
                  <div key={i} className="h-14 rounded-lg bg-white/[0.05] animate-pulse" />
                ))}
              </div>
            ) : opts.tracks.length === 0 ? (
              <div className="p-12 rounded-2xl bg-black/35 border border-white/[0.06] flex flex-col items-center text-center gap-3">
                <ListMusic className="w-9 h-9 text-zinc-500" strokeWidth={1.5} />
                <p className="text-base font-medium text-white">
                  {opts.mode === 'remote'
                    ? 'Could not load playlist tracks'
                    : 'No tracks in this playlist yet'}
                </p>
                <p className="text-xs text-zinc-400 max-w-md">
                  {opts.mode === 'remote'
                    ? 'Check your connection or go back to Home to pick another collection.'
                    : 'Use the menu on any song in Home, Search, or Liked songs to add tracks here.'}
                </p>
              </div>
            ) : displayedTracks.length === 0 ? (
              <div className="p-10 rounded-2xl bg-black/35 border border-white/[0.06] text-center text-xs text-zinc-400">
                No tracks match &ldquo;{filterText}&rdquo;.
              </div>
            ) : (
              <div className="flex flex-col gap-0.5">
                {displayedTracks.map((track) => {
                  const isCurrent = track.id === currentTrackId;
                  const isLiked = likedMap.has(track.id);
                  const menuOpen = openMenuId === track.id;

                  return (
                    <div
                      key={track.id}
                      className={`group relative flex items-center gap-3.5 px-3 py-2 rounded-lg transition-colors duration-150 ${
                        isCurrent ? 'bg-white/[0.1]' : 'hover:bg-white/[0.06]'
                      }`}
                    >
                      <button
                        type="button"
                        onClick={() =>
                          isCurrent ? onTogglePlay() : onPlayTrack(track, displayedTracks)
                        }
                        className="flex items-center gap-3.5 min-w-0 flex-1 text-left cursor-pointer"
                      >
                        <div className="relative w-10 h-10 rounded-md overflow-hidden shrink-0">
                          <ArtworkImage
                            src={track.thumbnail}
                            trackId={track.id}
                            alt={track.title}
                            className="w-10 h-10"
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
                          <p className="text-sm font-medium text-white truncate">{track.title}</p>
                          <p className="text-xs text-[#9E9E9E] truncate mt-0.5">
                            {track.artist}
                            {track.album ? ` · ${track.album}` : ''}
                          </p>
                        </div>
                      </button>

                      <div className="flex items-center gap-2 shrink-0 relative" data-playlist-menu>
                        <span className="font-mono text-xs text-[#9E9E9E] tabular-nums">
                          {track.durationLabel}
                        </span>

                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            setOpenMenuId(menuOpen ? null : track.id);
                          }}
                          aria-label={`More actions for ${track.title}`}
                          className="w-8 h-8 rounded-lg flex items-center justify-center text-zinc-400 hover:text-white hover:bg-white/10 transition-colors cursor-pointer"
                        >
                          <MoreVertical className="w-4 h-4" />
                        </button>

                        {menuOpen && (
                          <div className="absolute right-0 top-10 z-30 w-56 bg-[#1A1A1A] border border-white/10 rounded-xl shadow-2xl p-1.5 flex flex-col gap-0.5">
                            <button
                              type="button"
                              onClick={() => {
                                onAddToQueue([track]);
                                setOpenMenuId(null);
                              }}
                              className="w-full text-left px-2.5 py-2 rounded-lg text-xs text-zinc-200 hover:bg-white/10 flex items-center gap-2 cursor-pointer"
                            >
                              <ListPlus className="w-3.5 h-3.5 text-zinc-400" />
                              <span>Add to queue</span>
                            </button>

                            <button
                              type="button"
                              onClick={() => {
                                onToggleLike(track);
                                setOpenMenuId(null);
                              }}
                              className="w-full text-left px-2.5 py-2 rounded-lg text-xs text-zinc-200 hover:bg-white/10 flex items-center gap-2 cursor-pointer"
                            >
                              <Heart
                                className="w-3.5 h-3.5 text-zinc-400"
                                fill={isLiked ? 'currentColor' : 'none'}
                              />
                              <span>{isLiked ? 'Remove from Liked songs' : 'Add to Liked songs'}</span>
                            </button>

                            <p className="px-2.5 pt-2 pb-1 text-[11px] text-zinc-500 border-t border-white/10 mt-1">
                              Add to playlist
                            </p>
                            {!isLoggedIn ? (
                              <button
                                type="button"
                                onClick={() => {
                                  setOpenMenuId(null);
                                  onOpenAuth();
                                }}
                                className="w-full text-left px-2.5 py-1.5 rounded-lg text-xs text-white hover:bg-white/10 cursor-pointer"
                              >
                                Sign in to add to playlists
                              </button>
                            ) : playlists.length === 0 ? (
                              <p className="px-2.5 py-1.5 text-xs text-zinc-500">
                                No playlists yet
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
                                      setAddedFeedback(`${track.id}:${pl.id}`);
                                      window.setTimeout(() => {
                                        setAddedFeedback(null);
                                        setOpenMenuId(null);
                                      }, 350);
                                    }}
                                    className="w-full text-left px-2.5 py-1.5 rounded-lg text-xs text-zinc-200 hover:bg-white/10 flex items-center justify-between cursor-pointer"
                                  >
                                    <span className="truncate">{pl.name}</span>
                                    {(already || addedFeedback === `${track.id}:${pl.id}`) && (
                                      <Check className="w-3.5 h-3.5 text-white shrink-0" />
                                    )}
                                  </button>
                                );
                              })
                            )}

                            {opts.mode === 'local' && opts.onRemoveTrack && (
                              <button
                                type="button"
                                onClick={() => {
                                  opts.onRemoveTrack?.(track.id);
                                  setOpenMenuId(null);
                                }}
                                className="w-full text-left px-2.5 py-2 mt-1 border-t border-white/10 rounded-lg text-xs text-zinc-300 hover:text-white hover:bg-white/10 flex items-center gap-2 cursor-pointer"
                              >
                                <Trash2 className="w-3.5 h-3.5 text-zinc-400" />
                                <span>Remove from playlist</span>
                              </button>
                            )}
                          </div>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      </div>
    );
  };

  if (remotePlaylist) {
    const isSaved = playlists.some((p) => p.name === remotePlaylist.summary.title);
    return renderDetailView({
      mode: 'remote',
      title: remotePlaylist.summary.title,
      subtitle: remotePlaylist.summary.subtitle,
      thumbnail: remotePlaylist.summary.thumbnail,
      tracks: remotePlaylist.tracks,
      loading: remotePlaylist.loading,
      sourceLabel: 'YouTube Music',
      isSavedRemote: isSaved,
      onBack: onClearRemotePlaylist,
      onSaveRemote: () =>
        onSaveRemotePlaylistLocally(remotePlaylist.summary, remotePlaylist.tracks),
    });
  }

  if (activeLocal) {
    return renderDetailView({
      mode: 'local',
      title: activeLocal.name,
      subtitle: activeLocal.description,
      thumbnail: activeLocal.coverImage,
      tracks: activeLocal.tracks,
      sourceLabel:
        activeLocal.sourceType === 'youtube_import'
          ? 'Imported from YouTube'
          : isCloudSynced
            ? 'Personal cloud playlist'
            : 'Personal playlist',
      onBack: () => onSelectPlaylist(null),
      onDeleteLocal: () => {
        onDeletePlaylist(activeLocal.id);
        onSelectPlaylist(null);
      },
      onRemoveTrack: (trackId) => onRemoveTrackFromPlaylist(activeLocal.id, trackId),
    });
  }

  const isAnyOverviewPlaying =
    isPlaying && allOverviewTracks.some((t) => t.id === currentTrackId);

  const handlePlayAllOverview = () => {
    if (allOverviewTracks.length === 0) return;
    if (isAnyOverviewPlaying) {
      onTogglePlay();
    } else {
      onPlayTrack(allOverviewTracks[0], allOverviewTracks);
    }
  };

  const handleShuffleOverview = () => {
    if (allOverviewTracks.length === 0) return;
    const shuffled = [...allOverviewTracks];
    for (let i = shuffled.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
    }
    onPlayTrack(shuffled[0], shuffled);
  };

  const cyclePlaylistSort = () => {
    setPlaylistSort((prev) =>
      prev === 'recent' ? 'name' : prev === 'name' ? 'tracks' : 'recent'
    );
  };

  const playlistSortLabel =
    playlistSort === 'recent'
      ? 'Sort: Recently Added'
      : playlistSort === 'name'
        ? 'Sort: Name (A–Z)'
        : 'Sort: Most Tracks';

  return (
    <div className="relative h-full overflow-hidden">
      {/* Stationary Ambient Top Gradient Backdrop matching LikedPage */}
      <div
        aria-hidden="true"
        className={`pointer-events-none absolute inset-x-0 top-0 h-80 ${
          monochromeArtwork
            ? 'bg-gradient-to-b from-[#232323] via-[#171717]/80 to-[#121212]'
            : 'bg-gradient-to-b from-[#171E4B] via-[#141933]/80 to-[#121212]'
        }`}
      />

      <div
        ref={scrollRef}
        tabIndex={-1}
        className="relative z-10 h-full overflow-y-auto overflow-x-hidden overscroll-none no-scrollbar px-6 lg:px-9 py-6 lg:py-8 outline-none"
      >
        <div className="max-w-[1400px] mx-auto flex flex-col gap-5">
          {/* Hero Header matching LikedPage */}
          <section className="flex flex-col sm:flex-row sm:items-end gap-5 pt-1">
            <div className="w-28 h-28 sm:w-32 sm:h-32 rounded-2xl bg-gradient-to-br from-white/15 via-white/10 to-white/5 border border-white/[0.08] shadow-[0_18px_40px_rgba(0,0,0,0.45)] flex items-center justify-center shrink-0">
              <ListMusic className="w-12 h-12 sm:w-14 sm:h-14 text-white/80" />
            </div>

            <div className="flex flex-col gap-1.5 min-w-0 pb-0.5">
              <h1
                className="text-4xl sm:text-5xl font-bold text-white tracking-tight leading-none"
                style={{ fontFamily: 'var(--font-display)' }}
              >
                Playlists
              </h1>
              <p className="text-xs sm:text-sm text-zinc-300/85 mt-1 font-normal">
                {!isLoggedIn ? (
                  'Sign in to create and save playlists'
                ) : (
                  <>
                    {playlists.length} {playlists.length === 1 ? 'playlist' : 'playlists'}
                    {' · '}
                    {totalOverviewTracks} {totalOverviewTracks === 1 ? 'track' : 'tracks'}
                    {' · '}
                    {isCloudSynced ? 'Synced to your account' : 'Personal local vault'}
                  </>
                )}
              </p>
            </div>
          </section>

          {/* Action Toolbar matching LikedPage */}
          <div className="flex items-center justify-between gap-3 flex-wrap">
            <div className="flex items-center gap-2.5 flex-wrap">
              <button
                type="button"
                disabled={allOverviewTracks.length === 0}
                onClick={handlePlayAllOverview}
                className="h-9 px-4 rounded-lg bg-[#E4F0CC] hover:bg-[#d7e8b6] text-black text-xs font-semibold disabled:opacity-40 flex items-center gap-1.5 transition-colors cursor-pointer"
              >
                {isAnyOverviewPlaying ? (
                  <Pause className="w-3.5 h-3.5" fill="currentColor" />
                ) : (
                  <Play className="w-3.5 h-3.5" fill="currentColor" />
                )}
                <span>{isAnyOverviewPlaying ? 'Pause' : 'Play all'}</span>
              </button>

              <button
                type="button"
                disabled={allOverviewTracks.length === 0}
                onClick={handleShuffleOverview}
                title="Shuffle all playlist tracks"
                aria-label="Shuffle all playlist tracks"
                className="w-10 h-9 rounded-lg bg-white/10 hover:bg-white/15 text-white disabled:opacity-40 flex items-center justify-center transition-colors cursor-pointer"
              >
                <Shuffle className="w-4 h-4" />
              </button>

              <button
                type="button"
                onClick={() => {
                  if (!isLoggedIn) {
                    onOpenAuth();
                    return;
                  }
                  setImportFeedback(null);
                  setActivePanel((p) => (p === 'create' ? 'none' : 'create'));
                }}
                className={`h-9 px-3.5 rounded-lg text-xs font-medium flex items-center gap-1.5 transition-colors cursor-pointer ${
                  isLoggedIn && activePanel === 'create'
                    ? 'bg-white text-black'
                    : 'bg-white/10 hover:bg-white/15 text-white'
                }`}
              >
                <Plus className="w-3.5 h-3.5" />
                <span>New playlist</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  if (!isLoggedIn) {
                    onOpenAuth();
                    return;
                  }
                  setImportFeedback(null);
                  setActivePanel((p) => (p === 'import' ? 'none' : 'import'));
                }}
                className={`h-9 px-3.5 rounded-lg text-xs font-medium flex items-center gap-1.5 transition-colors cursor-pointer ${
                  isLoggedIn && activePanel === 'import'
                    ? 'bg-white text-black'
                    : 'bg-white/10 hover:bg-white/15 text-white'
                }`}
              >
                <Download className="w-3.5 h-3.5" />
                <span>Import from YouTube</span>
              </button>
            </div>

            <div className="flex items-center gap-2">
              <div className="relative w-48 sm:w-60">
                <Search className="w-3.5 h-3.5 text-zinc-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="text"
                  value={filterText}
                  onChange={(e) => setFilterText(e.target.value)}
                  placeholder="Search playlists"
                  aria-label="Search playlists"
                  className="w-full h-9 pl-8 pr-3 rounded-lg bg-white/10 border border-white/[0.06] text-xs text-white placeholder:text-zinc-400 focus:outline-none focus:border-white/25 transition-colors"
                />
              </div>

              <button
                type="button"
                onClick={cyclePlaylistSort}
                title={playlistSortLabel}
                aria-label={playlistSortLabel}
                className="w-9 h-9 rounded-lg bg-white/10 hover:bg-white/15 text-white flex items-center justify-center transition-colors cursor-pointer"
              >
                <ArrowDownUp className="w-4 h-4" />
              </button>
            </div>
          </div>

          {/* Inline Create Playlist Form */}
          {isLoggedIn && activePanel === 'create' && (
            <form
              onSubmit={handleCreate}
              className="p-4 sm:p-5 rounded-2xl bg-black/45 border border-white/[0.08] flex flex-col sm:flex-row gap-3 items-stretch sm:items-end"
            >
              <div className="flex-1 flex flex-col gap-1.5">
                <label className="text-xs text-zinc-400">Playlist name</label>
                <input
                  type="text"
                  required
                  value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                  placeholder="Late Night Monochrome"
                  className="h-9 px-3 rounded-lg bg-white/[0.06] border border-white/10 text-xs text-white focus:outline-none focus:border-white/30"
                />
              </div>
              <div className="flex-1 flex flex-col gap-1.5">
                <label className="text-xs text-zinc-400">Description (optional)</label>
                <input
                  type="text"
                  value={newDesc}
                  onChange={(e) => setNewDesc(e.target.value)}
                  placeholder="Ambient & chill favorites"
                  className="h-9 px-3 rounded-lg bg-white/[0.06] border border-white/10 text-xs text-white focus:outline-none focus:border-white/30"
                />
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="submit"
                  className="h-9 px-4 rounded-lg bg-white text-black text-xs font-semibold hover:bg-zinc-200 whitespace-nowrap cursor-pointer"
                >
                  Create
                </button>
                <button
                  type="button"
                  onClick={() => setActivePanel('none')}
                  aria-label="Close creator"
                  className="w-9 h-9 rounded-lg bg-white/10 hover:bg-white/15 text-zinc-300 flex items-center justify-center cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </form>
          )}

          {/* Inline Personal YouTube Playlist Importer */}
          {isLoggedIn && activePanel === 'import' && (
            <form
              onSubmit={(e) => void handleImportSubmit(e)}
              className="p-4 sm:p-5 rounded-2xl bg-black/45 border border-white/[0.08] flex flex-col gap-3"
            >
              <div className="flex items-center justify-between gap-3">
                <div>
                  <p className="text-xs font-semibold text-white">
                    Import Playlist from YouTube
                  </p>
                  <p className="text-[11px] text-zinc-400 mt-0.5">
                    Paste a public or unlisted YouTube / YouTube Music playlist URL or ID. Saved privately to your personal library.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setActivePanel('none')}
                  aria-label="Close YouTube importer"
                  className="w-8 h-8 rounded-lg bg-white/10 hover:bg-white/15 text-zinc-300 flex items-center justify-center shrink-0 cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              <div className="flex flex-col sm:flex-row gap-3 items-stretch sm:items-end">
                <div className="flex-[1.5] flex flex-col gap-1.5">
                  <label className="text-xs text-zinc-400">YouTube Playlist URL or ID</label>
                  <input
                    type="text"
                    required
                    value={ytInput}
                    onChange={(e) => setYtInput(e.target.value)}
                    placeholder="https://www.youtube.com/playlist?list=PL... or https://music.youtube.com/playlist?list=..."
                    className="h-9 px-3 rounded-lg bg-white/[0.06] border border-white/10 text-xs text-white placeholder:text-zinc-500 focus:outline-none focus:border-white/30"
                  />
                </div>
                <div className="flex-1 flex flex-col gap-1.5">
                  <label className="text-xs text-zinc-400">Custom name (optional)</label>
                  <input
                    type="text"
                    value={ytCustomName}
                    onChange={(e) => setYtCustomName(e.target.value)}
                    placeholder="Keep YouTube title"
                    className="h-9 px-3 rounded-lg bg-white/[0.06] border border-white/10 text-xs text-white placeholder:text-zinc-500 focus:outline-none focus:border-white/30"
                  />
                </div>
                <button
                  type="submit"
                  disabled={importing}
                  className="h-9 px-4 rounded-lg bg-[#E4F0CC] hover:bg-[#d7e8b6] text-black text-xs font-semibold disabled:opacity-50 flex items-center justify-center gap-1.5 whitespace-nowrap cursor-pointer"
                >
                  {importing ? (
                    <>
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      <span>Importing...</span>
                    </>
                  ) : (
                    <>
                      <Download className="w-3.5 h-3.5" />
                      <span>Import Playlist</span>
                    </>
                  )}
                </button>
              </div>

              {!isCloudSynced && (
                <div className="flex items-center justify-between gap-3 pt-1 text-[11px] text-zinc-400">
                  <span>Connect online to sync imported playlists to your cloud database.</span>
                  <button
                    type="button"
                    onClick={onOpenAuth}
                    className="text-white hover:underline font-medium shrink-0 cursor-pointer"
                  >
                    Account
                  </button>
                </div>
              )}

              {importFeedback && (
                <p
                  className={`text-xs ${
                    importFeedback.ok ? 'text-zinc-200' : 'text-red-300'
                  }`}
                >
                  {importFeedback.text}
                </p>
              )}
            </form>
          )}

          {/* Rounded Dark Playlist List Container matching LikedPage */}
          {!isLoggedIn ? (
            <div className="p-12 rounded-2xl bg-black/35 border border-white/[0.06] flex flex-col items-center text-center gap-4">
              <ListMusic className="w-9 h-9 text-zinc-500" strokeWidth={1.5} />
              <div>
                <p className="text-base font-medium text-white">Sign in to create playlists</p>
                <p className="text-xs text-zinc-400 mt-1 max-w-md">
                  Sign in or create an account to build personal playlists, save mixes, and import playlists directly from YouTube.
                </p>
              </div>
              <button
                type="button"
                onClick={onOpenAuth}
                className="h-9 px-5 rounded-lg bg-white text-black text-xs font-semibold hover:bg-zinc-200 cursor-pointer"
              >
                Sign in
              </button>
            </div>
          ) : playlists.length === 0 ? (
            <div className="p-12 rounded-2xl bg-black/35 border border-white/[0.06] flex flex-col items-center text-center gap-4">
              <ListMusic className="w-9 h-9 text-zinc-500" strokeWidth={1.5} />
              <div>
                <p className="text-base font-medium text-white">No playlists yet</p>
                <p className="text-xs text-zinc-400 mt-1 max-w-md">
                  Create a personal playlist or import a playlist directly from YouTube to keep it in your library.
                </p>
              </div>
              <div className="flex items-center gap-2.5 flex-wrap justify-center">
                <button
                  type="button"
                  onClick={() => setActivePanel('create')}
                  className="h-9 px-4 rounded-lg bg-white text-black text-xs font-semibold hover:bg-zinc-200 cursor-pointer"
                >
                  New playlist
                </button>
                <button
                  type="button"
                  onClick={() => setActivePanel('import')}
                  className="h-9 px-4 rounded-lg bg-white/10 hover:bg-white/15 text-white text-xs font-medium cursor-pointer"
                >
                  Import from YouTube
                </button>
              </div>
            </div>
          ) : filteredOverviewPlaylists.length === 0 ? (
            <div className="p-10 rounded-2xl bg-black/35 border border-white/[0.06] text-center text-xs text-zinc-400">
              No playlists match &ldquo;{filterText}&rdquo;.
            </div>
          ) : (
            <div className="flex flex-col gap-0.5">
              {filteredOverviewPlaylists.map((pl) => {
                const isPlPlaying =
                  isPlaying && pl.tracks.some((t) => t.id === currentTrackId);
                const menuOpen = openMenuId === pl.id;
                const durLabel = formatTracksDuration(pl.tracks);

                return (
                  <div
                    key={pl.id}
                    className={`group relative flex items-center gap-3.5 px-3 py-2 rounded-lg transition-colors duration-150 ${
                      isPlPlaying ? 'bg-white/[0.1]' : 'hover:bg-white/[0.06]'
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => onSelectPlaylist(pl.id)}
                      className="flex items-center gap-3.5 min-w-0 flex-1 text-left cursor-pointer"
                    >
                      <div className="relative w-11 h-11 rounded-md overflow-hidden shrink-0">
                        <ArtworkImage
                          src={pl.coverImage || pl.tracks[0]?.thumbnail || ''}
                          alt={pl.name}
                          className="w-11 h-11"
                          monochrome={monochromeArtwork}
                        />
                        {pl.tracks.length > 0 && (
                          <span
                            onClick={(e) => {
                              e.stopPropagation();
                              if (isPlPlaying) {
                                onTogglePlay();
                              } else {
                                onPlayTrack(pl.tracks[0], pl.tracks);
                              }
                            }}
                            className={`absolute inset-0 bg-black/55 flex items-center justify-center transition-opacity ${
                              isPlPlaying ? 'opacity-100' : 'opacity-0 group-hover:opacity-100'
                            }`}
                          >
                            {isPlPlaying ? (
                              <Pause className="w-4 h-4 text-white" fill="currentColor" />
                            ) : (
                              <Play className="w-4 h-4 text-white ml-0.5" fill="currentColor" />
                            )}
                          </span>
                        )}
                      </div>

                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2 min-w-0">
                          <p className="text-sm font-medium text-white truncate">{pl.name}</p>
                          {pl.sourceType === 'youtube_import' && (
                            <span className="px-1.5 py-0.5 rounded bg-white/10 text-[10px] font-medium text-zinc-300 shrink-0">
                              YouTube
                            </span>
                          )}
                        </div>
                        <p className="text-xs text-[#9E9E9E] truncate mt-0.5">
                          {pl.description ||
                            (pl.sourceType === 'youtube_import'
                              ? 'Imported YouTube playlist'
                              : 'Personal playlist')}
                        </p>
                      </div>
                    </button>

                    <div className="flex items-center gap-2.5 shrink-0 relative" data-playlist-menu>
                      <span className="font-mono text-xs text-[#9E9E9E] tabular-nums hidden sm:inline">
                        {pl.tracks.length} {pl.tracks.length === 1 ? 'track' : 'tracks'}
                        {pl.tracks.length > 0 ? ` · ${durLabel}` : ''}
                      </span>

                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          setOpenMenuId(menuOpen ? null : pl.id);
                        }}
                        aria-label={`More actions for ${pl.name}`}
                        className="w-8 h-8 rounded-lg flex items-center justify-center text-zinc-400 hover:text-white hover:bg-white/10 transition-colors cursor-pointer"
                      >
                        <MoreVertical className="w-4 h-4" />
                      </button>

                      {menuOpen && (
                        <div className="absolute right-0 top-10 z-30 w-52 bg-[#1A1A1A] border border-white/10 rounded-xl shadow-2xl p-1.5 flex flex-col gap-0.5">
                          <button
                            type="button"
                            disabled={pl.tracks.length === 0}
                            onClick={() => {
                              if (pl.tracks[0]) onPlayTrack(pl.tracks[0], pl.tracks);
                              setOpenMenuId(null);
                            }}
                            className="w-full text-left px-2.5 py-2 rounded-lg text-xs text-zinc-200 hover:bg-white/10 disabled:opacity-40 flex items-center gap-2 cursor-pointer"
                          >
                            <Play className="w-3.5 h-3.5 text-zinc-400" />
                            <span>Play playlist</span>
                          </button>

                          <button
                            type="button"
                            disabled={pl.tracks.length === 0}
                            onClick={() => {
                              onAddToQueue(pl.tracks);
                              setOpenMenuId(null);
                            }}
                            className="w-full text-left px-2.5 py-2 rounded-lg text-xs text-zinc-200 hover:bg-white/10 disabled:opacity-40 flex items-center gap-2 cursor-pointer"
                          >
                            <ListPlus className="w-3.5 h-3.5 text-zinc-400" />
                            <span>Add to queue</span>
                          </button>

                          <button
                            type="button"
                            onClick={() => {
                              onDeletePlaylist(pl.id);
                              setOpenMenuId(null);
                            }}
                            className="w-full text-left px-2.5 py-2 mt-1 border-t border-white/10 rounded-lg text-xs text-zinc-300 hover:text-white hover:bg-white/10 flex items-center gap-2 cursor-pointer"
                          >
                            <Trash2 className="w-3.5 h-3.5 text-zinc-400" />
                            <span>Delete playlist</span>
                          </button>
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
