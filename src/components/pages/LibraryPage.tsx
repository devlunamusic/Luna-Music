import {
  ArrowDownUp,
  Check,
  ChevronRight,
  Download,
  Heart,
  Library,
  ListMusic,
  ListPlus,
  Lock,
  MoreVertical,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Search,
  Shuffle,
  Trash2,
  User as UserIcon,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  isTrackFullyDownloaded,
  type LikedTrackEntry,
  type PageId,
  type SubscribedArtist,
  type Track,
  type UserPlaylist,
  type VaultStats,
} from '../../types/music';
import { formatBytes } from '../../utils/format';
import { ArtworkImage } from '../ArtworkImage';

interface LibraryPageProps {
  likedEntries: LikedTrackEntry[];
  downloadedEntries: LikedTrackEntry[];
  downloadedMap?: Map<string, LikedTrackEntry>;
  userPlaylists: UserPlaylist[];
  recentTracks: Track[];
  subscribedArtists?: SubscribedArtist[];
  vaultStats: VaultStats | null;
  currentTrackId?: string;
  isPlaying: boolean;
  onPlayTrack: (track: Track, queue?: Track[]) => void;
  onTogglePlay: () => void;
  likedMap: Map<string, LikedTrackEntry>;
  onToggleLike: (track: Track) => void;
  onAddToPlaylist: (playlistId: string, track: Track) => void;
  onAddToQueue: (tracks: Track[]) => void;
  onNavigate: (page: PageId) => void;
  onOpenSearch: () => void;
  onSelectPlaylist: (playlistId: string) => void;
  onOpenArtist?: (artist: { id?: string; name: string }) => void;
  onRemoveFromRecent?: (trackId: string) => void;
  onClearAllRecent?: () => void;
  isLoggedIn?: boolean;
  onOpenAuth?: () => void;
  monochromeArtwork: boolean;
}


type SortMode = 'recent' | 'title' | 'artist';

function formatTracksDuration(tracks: Track[]): string {
  const totalSec = tracks.reduce((sum, t) => sum + (t.durationSeconds || 0), 0);
  if (totalSec <= 0) return '0 min';
  const totalMin = Math.round(totalSec / 60);
  const hrs = Math.floor(totalMin / 60);
  const mins = totalMin % 60;
  if (hrs > 0) return `${hrs} hr ${mins} min`;
  return `${Math.max(1, totalMin)} min`;
}

export function LibraryPage({
  likedEntries,
  downloadedEntries,
  downloadedMap,
  userPlaylists,
  recentTracks,
  subscribedArtists = [],
  vaultStats,
  currentTrackId,
  isPlaying,
  onPlayTrack,
  onTogglePlay,
  likedMap,
  onToggleLike,
  onAddToPlaylist,
  onAddToQueue,
  onNavigate,
  onOpenSearch,
  onSelectPlaylist,
  onOpenArtist,
  onRemoveFromRecent,
  onClearAllRecent,
  isLoggedIn = true,
  onOpenAuth,
  monochromeArtwork,
}: LibraryPageProps) {
  const [filterText, setFilterText] = useState('');
  const [sortMode, setSortMode] = useState<SortMode>('recent');
  const [openMenuId, setOpenMenuId] = useState<string | null>(null);
  const [addedFeedback, setAddedFeedback] = useState<string | null>(null);


  const scrollRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    scrollRef.current?.focus({ preventScroll: true });
  }, []);

  useEffect(() => {
    if (!openMenuId) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (!target?.closest('[data-library-menu]')) {
        setOpenMenuId(null);
      }
    };
    window.addEventListener('mousedown', onDown);
    return () => window.removeEventListener('mousedown', onDown);
  }, [openMenuId]);

  const visibleLikedEntries = useMemo(
    () => (isLoggedIn ? likedEntries : []),
    [isLoggedIn, likedEntries]
  );

  const cachedOfflineCount = downloadedEntries.filter((e) =>
    isTrackFullyDownloaded(e)
  ).length;

  const likedTracks = useMemo(
    () => visibleLikedEntries.map((e) => e.track),
    [visibleLikedEntries]
  );

  const downloadedTracks = useMemo(
    () => downloadedEntries.map((e) => e.track),
    [downloadedEntries]
  );

  const combinedLibraryTracks = useMemo(() => {
    const seen = new Set<string>();
    const out: Track[] = [];
    for (const t of [
      ...recentTracks,
      ...likedTracks,
      ...downloadedTracks,
      ...userPlaylists.flatMap((p) => p.tracks),
    ]) {
      if (!seen.has(t.id)) {
        seen.add(t.id);
        out.push(t);
      }
    }
    return out;
  }, [downloadedTracks, likedTracks, recentTracks, userPlaylists]);

  const filteredPlaylists = useMemo(() => {
    const q = filterText.trim().toLowerCase();
    const list = userPlaylists.filter((pl) =>
      q
        ? pl.name.toLowerCase().includes(q) || pl.description.toLowerCase().includes(q)
        : true
    );
    if (sortMode === 'title') {
      return [...list].sort((a, b) => a.name.localeCompare(b.name));
    }
    if (sortMode === 'artist') {
      return [...list].sort((a, b) => b.tracks.length - a.tracks.length);
    }
    return list;
  }, [filterText, sortMode, userPlaylists]);

  const filteredRecentTracks = useMemo(() => {
    const q = filterText.trim().toLowerCase();
    const list = recentTracks.filter((t) =>
      q
        ? t.title.toLowerCase().includes(q) ||
          t.artist.toLowerCase().includes(q) ||
          (t.album || '').toLowerCase().includes(q)
        : true
    );
    if (sortMode === 'title') {
      return [...list].sort((a, b) => a.title.localeCompare(b.title));
    }
    if (sortMode === 'artist') {
      return [...list].sort((a, b) => a.artist.localeCompare(b.artist));
    }
    return list;
  }, [filterText, recentTracks, sortMode]);

  const filteredArtists = useMemo(() => {
    const q = filterText.trim().toLowerCase();
    const list = subscribedArtists || [];
    if (!q) return list;
    return list.filter((a) => a.name.toLowerCase().includes(q));
  }, [filterText, subscribedArtists]);

  const playableTracks = filteredRecentTracks.length > 0 ? filteredRecentTracks : combinedLibraryTracks;
  const isLibraryPlaying = isPlaying && playableTracks.some((t) => t.id === currentTrackId);
  const isLikedPlaying = isPlaying && likedTracks.some((t) => t.id === currentTrackId);
  const isDownloadsPlaying = isPlaying && downloadedTracks.some((t) => t.id === currentTrackId);

  const handlePlayAll = () => {
    if (playableTracks.length === 0) return;
    if (isLibraryPlaying) {
      onTogglePlay();
    } else {
      onPlayTrack(playableTracks[0], playableTracks);
    }
  };

  const handleShufflePlay = () => {
    if (playableTracks.length === 0) return;
    const shuffled = [...playableTracks];
    for (let i = shuffled.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
    }
    onPlayTrack(shuffled[0], shuffled);
  };

  const cycleSort = () => {
    setSortMode((prev) =>
      prev === 'recent' ? 'title' : prev === 'title' ? 'artist' : 'recent'
    );
  };

  const sortLabel =
    sortMode === 'recent'
      ? 'Sort: Recently Played'
      : sortMode === 'title'
        ? 'Sort: Title (A–Z)'
        : 'Sort: Artist (A–Z)';

  const showLikedRow =
    !filterText.trim() || 'liked songs'.includes(filterText.trim().toLowerCase());
  const showDownloadsRow =
    !filterText.trim() || 'downloads'.includes(filterText.trim().toLowerCase());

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

      {/* Scrollable Inner Content */}
      <div
        ref={scrollRef}
        tabIndex={-1}
        className="relative z-10 h-full overflow-y-auto overflow-x-hidden overscroll-none no-scrollbar px-6 lg:px-9 py-6 lg:py-8 outline-none"
      >
        <div className="max-w-[1400px] mx-auto flex flex-col gap-5">
          {/* Hero Header matching LikedPage */}
          <section className="flex flex-col sm:flex-row sm:items-end gap-5 pt-1">
            <div className="w-28 h-28 sm:w-32 sm:h-32 rounded-2xl bg-gradient-to-br from-white/15 via-white/10 to-white/5 border border-white/[0.08] shadow-[0_18px_40px_rgba(0,0,0,0.45)] flex items-center justify-center shrink-0">
              <Library className="w-12 h-12 sm:w-14 sm:h-14 text-white/80" />
            </div>

            <div className="flex flex-col gap-1.5 min-w-0 pb-0.5">
              <h1
                className="text-4xl sm:text-5xl font-bold text-white tracking-tight leading-none"
                style={{ fontFamily: 'var(--font-display)' }}
              >
                Library
              </h1>
              <p className="text-xs sm:text-sm text-zinc-300/85 mt-1 font-normal">
                {visibleLikedEntries.length} liked
                {' · '}
                {userPlaylists.length} {userPlaylists.length === 1 ? 'playlist' : 'playlists'}
                {' · '}
                {subscribedArtists.length} {subscribedArtists.length === 1 ? 'artist' : 'artists'}
                {' · '}
                {cachedOfflineCount} downloaded
                {' · '}
                {formatBytes(vaultStats?.total_encrypted_bytes || 0)}
              </p>
            </div>
          </section>

          {/* Action Toolbar matching LikedPage */}
          <div className="flex items-center justify-between gap-3 flex-wrap">
            <div className="flex items-center gap-2.5 flex-wrap">
              <button
                type="button"
                disabled={playableTracks.length === 0}
                onClick={handlePlayAll}
                className="h-9 px-4 rounded-lg bg-[#E4F0CC] hover:bg-[#d7e8b6] text-black text-xs font-semibold disabled:opacity-40 flex items-center gap-1.5 transition-colors cursor-pointer"
              >
                {isLibraryPlaying ? (
                  <Pause className="w-3.5 h-3.5" fill="currentColor" />
                ) : (
                  <Play className="w-3.5 h-3.5" fill="currentColor" />
                )}
                <span>{isLibraryPlaying ? 'Pause' : 'Play all'}</span>
              </button>

              <button
                type="button"
                disabled={playableTracks.length === 0}
                onClick={handleShufflePlay}
                title="Shuffle play library"
                aria-label="Shuffle play library"
                className="w-10 h-9 rounded-lg bg-white/10 hover:bg-white/15 text-white disabled:opacity-40 flex items-center justify-center transition-colors cursor-pointer"
              >
                <Shuffle className="w-4 h-4" />
              </button>

              <button
                type="button"
                onClick={() => onNavigate('liked')}
                className="h-9 px-3.5 rounded-lg bg-white/10 hover:bg-white/15 text-xs font-medium text-white flex items-center gap-1.5 transition-colors cursor-pointer"
              >
                <Heart className="w-3.5 h-3.5" />
                <span>Liked songs</span>
              </button>

              <button
                type="button"
                onClick={() => onNavigate('downloads')}
                className="h-9 px-3.5 rounded-lg bg-white/10 hover:bg-white/15 text-xs font-medium text-white flex items-center gap-1.5 transition-colors cursor-pointer"
              >
                <Download className="w-3.5 h-3.5" />
                <span>Downloads</span>
              </button>

              <button
                type="button"
                onClick={() => onNavigate('playlists')}
                className="h-9 px-3.5 rounded-lg bg-white/10 hover:bg-white/15 text-xs font-medium text-white flex items-center gap-1.5 transition-colors cursor-pointer"
              >
                <ListMusic className="w-3.5 h-3.5" />
                <span>Playlists</span>
              </button>

              {subscribedArtists.length > 0 && (
                <button
                  type="button"
                  onClick={() => {
                    const el = document.getElementById('subscribed-artists-section');
                    el?.scrollIntoView({ behavior: 'smooth' });
                  }}
                  className="h-9 px-3.5 rounded-lg bg-white/10 hover:bg-white/15 text-xs font-medium text-white flex items-center gap-1.5 transition-colors cursor-pointer"
                >
                  <UserIcon className="w-3.5 h-3.5" />
                  <span>Artists ({subscribedArtists.length})</span>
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
                  placeholder="Search in library"
                  aria-label="Search in library"
                  className="w-full h-9 pl-8 pr-3 rounded-lg bg-white/10 border border-white/[0.06] text-xs text-white placeholder:text-zinc-400 focus:outline-none focus:border-white/25 transition-colors"
                />
              </div>

              <button
                type="button"
                disabled={playableTracks.length === 0}
                onClick={() => onAddToQueue(playableTracks)}
                className="h-9 px-3.5 rounded-lg bg-white/10 hover:bg-white/15 text-xs font-medium text-white disabled:opacity-40 flex items-center gap-1.5 whitespace-nowrap transition-colors cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Add to queue</span>
              </button>

              <button
                type="button"
                onClick={cycleSort}
                title={sortLabel}
                aria-label={sortLabel}
                className="w-9 h-9 rounded-lg bg-white/10 hover:bg-white/15 text-white flex items-center justify-center transition-colors cursor-pointer"
              >
                <ArrowDownUp className="w-4 h-4" />
              </button>
            </div>
          </div>

          {/* Collections Container matching LikedPage & PlaylistsPage */}
          {(showLikedRow || showDownloadsRow || filteredPlaylists.length > 0) && (
            <section className="flex flex-col gap-2">
              <div className="flex items-center justify-between px-1">
                <h2 className="text-xs font-semibold uppercase tracking-wider text-zinc-400">
                  Collections &amp; Playlists
                </h2>
                <button
                  type="button"
                  onClick={() => onNavigate('playlists')}
                  className="text-xs text-zinc-400 hover:text-white transition-colors cursor-pointer"
                >
                  Manage playlists
                </button>
              </div>

              <div className="flex flex-col gap-0.5">
                {showLikedRow && (
                  <div
                    className={`group relative flex items-center gap-3.5 px-3 py-2 rounded-lg transition-colors duration-150 ${
                      isLikedPlaying ? 'bg-white/[0.1]' : 'hover:bg-white/[0.06]'
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => onNavigate('liked')}
                      className="flex items-center gap-3.5 min-w-0 flex-1 text-left cursor-pointer"
                    >
                      <div className="relative w-10 h-10 rounded-md overflow-hidden shrink-0 bg-gradient-to-br from-white/15 via-white/10 to-white/5 border border-white/[0.08] flex items-center justify-center">
                        <Heart className="w-4 h-4 text-white/85" fill="currentColor" />
                        {likedTracks.length > 0 && (
                          <span
                            onClick={(e) => {
                              e.stopPropagation();
                              if (isLikedPlaying) {
                                onTogglePlay();
                              } else {
                                onPlayTrack(likedTracks[0], likedTracks);
                              }
                            }}
                            className={`absolute inset-0 bg-black/60 flex items-center justify-center transition-opacity ${
                              isLikedPlaying ? 'opacity-100' : 'opacity-0 group-hover:opacity-100'
                            }`}
                          >
                            {isLikedPlaying ? (
                              <Pause className="w-4 h-4 text-white" fill="currentColor" />
                            ) : (
                              <Play className="w-4 h-4 text-white ml-0.5" fill="currentColor" />
                            )}
                          </span>
                        )}
                      </div>

                      <div className="min-w-0 flex-1">
                        <p className="text-sm font-medium text-white truncate">Liked songs</p>
                        <p className="text-xs text-[#9E9E9E] truncate mt-0.5 flex items-center gap-1.5">
                          <span className="truncate">
                            {isLoggedIn
                              ? `${visibleLikedEntries.length} ${visibleLikedEntries.length === 1 ? 'track' : 'tracks'}`
                              : 'Sign in to view liked songs'}
                          </span>
                        </p>
                      </div>
                    </button>

                    <div className="flex items-center gap-2 shrink-0">
                      <span className="font-mono text-xs text-[#9E9E9E] tabular-nums hidden sm:inline">
                        {formatTracksDuration(likedTracks)}
                      </span>
                      <ChevronRight className="w-4 h-4 text-zinc-500 group-hover:text-white transition-colors" />
                    </div>
                  </div>
                )}

                {showDownloadsRow && (
                  <div
                    className={`group relative flex items-center gap-3.5 px-3 py-2 rounded-lg transition-colors duration-150 ${
                      isDownloadsPlaying ? 'bg-white/[0.1]' : 'hover:bg-white/[0.06]'
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => onNavigate('downloads')}
                      className="flex items-center gap-3.5 min-w-0 flex-1 text-left cursor-pointer"
                    >
                      <div className="relative w-10 h-10 rounded-md overflow-hidden shrink-0 bg-gradient-to-br from-white/15 via-white/10 to-white/5 border border-white/[0.08] flex items-center justify-center">
                        <Download className="w-4 h-4 text-white/85" />
                        {downloadedTracks.length > 0 && (
                          <span
                            onClick={(e) => {
                              e.stopPropagation();
                              if (isDownloadsPlaying) {
                                onTogglePlay();
                              } else {
                                onPlayTrack(downloadedTracks[0], downloadedTracks);
                              }
                            }}
                            className={`absolute inset-0 bg-black/60 flex items-center justify-center transition-opacity ${
                              isDownloadsPlaying ? 'opacity-100' : 'opacity-0 group-hover:opacity-100'
                            }`}
                          >
                            {isDownloadsPlaying ? (
                              <Pause className="w-4 h-4 text-white" fill="currentColor" />
                            ) : (
                              <Play className="w-4 h-4 text-white ml-0.5" fill="currentColor" />
                            )}
                          </span>
                        )}
                      </div>

                      <div className="min-w-0 flex-1">
                        <p className="text-sm font-medium text-white truncate">Downloads</p>
                        <p className="text-xs text-[#9E9E9E] truncate mt-0.5 flex items-center gap-1.5">
                          <Lock className="w-3 h-3 text-zinc-400 shrink-0" />
                          <span className="truncate">
                            {downloadedEntries.length}{' '}
                            {downloadedEntries.length === 1 ? 'track' : 'tracks'}
                            {' · '}
                            {cachedOfflineCount} ready offline
                          </span>
                        </p>
                      </div>
                    </button>

                    <div className="flex items-center gap-2 shrink-0">
                      <span className="font-mono text-xs text-[#9E9E9E] tabular-nums hidden sm:inline">
                        {formatTracksDuration(downloadedTracks)}
                      </span>
                      <ChevronRight className="w-4 h-4 text-zinc-500 group-hover:text-white transition-colors" />
                    </div>
                  </div>
                )}

                {filteredPlaylists.map((pl) => {
                  const isPlPlaying =
                    isPlaying && pl.tracks.some((t) => t.id === currentTrackId);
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
                        onClick={() => {
                          onSelectPlaylist(pl.id);
                          onNavigate('playlists');
                        }}
                        className="flex items-center gap-3.5 min-w-0 flex-1 text-left cursor-pointer"
                      >
                        <div className="relative w-10 h-10 rounded-md overflow-hidden shrink-0">
                          <ArtworkImage
                            src={pl.coverImage || pl.tracks[0]?.thumbnail || ''}
                            alt={pl.name}
                            className="w-10 h-10"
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
                              `${pl.tracks.length} ${pl.tracks.length === 1 ? 'track' : 'tracks'}`}
                          </p>
                        </div>
                      </button>

                      <div className="flex items-center gap-2 shrink-0">
                        <span className="font-mono text-xs text-[#9E9E9E] tabular-nums hidden sm:inline">
                          {pl.tracks.length} {pl.tracks.length === 1 ? 'track' : 'tracks'}
                          {pl.tracks.length > 0 ? ` · ${durLabel}` : ''}
                        </span>
                        <ChevronRight className="w-4 h-4 text-zinc-500 group-hover:text-white transition-colors" />
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>
          )}

          {/* Subscribed Artists Section */}
          <section id="subscribed-artists-section" className="flex flex-col gap-3">
            <div className="flex items-center justify-between px-1">
              <div className="flex items-center gap-2">
                <h2 className="text-xs font-semibold uppercase tracking-wider text-zinc-400">
                  Subscribed Artists
                </h2>
                <span className="font-mono text-[11px] text-zinc-500 tabular-nums">
                  {filteredArtists.length} {filteredArtists.length === 1 ? 'artist' : 'artists'}
                </span>
              </div>
            </div>

            {subscribedArtists.length === 0 ? (
              <div className="p-6 rounded-2xl bg-black/35 border border-white/[0.06] flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div className="flex items-center gap-3">
                  <div className="w-10 h-10 rounded-full bg-white/5 border border-white/[0.06] flex items-center justify-center text-zinc-400 shrink-0">
                    <UserIcon className="w-4 h-4" />
                  </div>
                  <div>
                    <p className="text-sm font-medium text-white">No subscribed artists yet</p>
                    <p className="text-xs text-zinc-400 mt-0.5">
                      {isLoggedIn
                        ? 'Open any artist page and click Subscribe to save them to your account database.'
                        : 'Sign in to load and save your subscribed artists across sessions.'}
                    </p>
                  </div>
                </div>
                {!isLoggedIn && onOpenAuth && (
                  <button
                    type="button"
                    onClick={onOpenAuth}
                    className="h-8 px-4 rounded-lg bg-white text-black text-xs font-semibold hover:bg-zinc-200 transition-colors cursor-pointer shrink-0 w-fit"
                  >
                    Sign in
                  </button>
                )}
              </div>
            ) : filteredArtists.length === 0 ? (
              <div className="p-6 rounded-2xl bg-black/35 border border-white/[0.06] text-center text-xs text-zinc-400">
                No subscribed artists match &ldquo;{filterText}&rdquo;.
              </div>
            ) : (
              <div className="flex flex-wrap gap-2">
                {filteredArtists.map((artist) => {
                  return (
                    <button
                      key={artist.id || artist.name}
                      type="button"
                      onClick={() => onOpenArtist?.({ id: artist.id, name: artist.name })}
                      className="group w-[112px] sm:w-[120px] shrink-0 flex flex-col items-center text-center p-2 rounded-xl hover:bg-white/[0.06] transition-all duration-200 cursor-pointer"
                    >
                      <div className="relative w-20 h-20 sm:w-24 sm:h-24 rounded-full overflow-hidden bg-white/10 mb-2 shadow-md group-hover:scale-105 transition-transform duration-200">
                        {artist.thumbnail ? (
                          <ArtworkImage
                            src={artist.thumbnail}
                            alt={artist.name}
                            className="w-full h-full object-cover rounded-full"
                            monochrome={monochromeArtwork}
                          />
                        ) : (
                          <div className="w-full h-full flex items-center justify-center bg-zinc-800 text-zinc-400">
                            <UserIcon className="w-8 h-8" />
                          </div>
                        )}
                      </div>
                      <p className="text-xs font-medium text-white truncate max-w-full group-hover:text-[#E4F0CC] transition-colors">
                        {artist.name}
                      </p>
                      <p className="text-[11px] text-zinc-400 truncate max-w-full mt-0.5">
                        {artist.subscriberText || 'Artist'}
                      </p>
                    </button>
                  );
                })}
              </div>
            )}
          </section>

          {/* Recently Played Track List matching LikedPage */}
          <section className="flex flex-col gap-2">
            <div className="flex items-center justify-between px-1">
              <div className="flex items-center gap-2">
                <h2 className="text-xs font-semibold uppercase tracking-wider text-zinc-400">
                  Recently Played
                </h2>
                <span className="font-mono text-[11px] text-zinc-500 tabular-nums">
                  {recentTracks.length} {recentTracks.length === 1 ? 'track' : 'tracks'}
                </span>
              </div>
              {recentTracks.length > 0 && onClearAllRecent && (
                <button
                  type="button"
                  onClick={onClearAllRecent}
                  className="text-xs text-zinc-500 hover:text-red-400 hover:underline transition-colors cursor-pointer"
                  title="Clear all listening history from local vault and cloud database"
                >
                  Clear history
                </button>
              )}
            </div>

            {recentTracks.length === 0 ? (
              <div className="p-12 rounded-2xl bg-black/35 border border-white/[0.06] flex flex-col items-center text-center gap-4">
                <Library className="w-9 h-9 text-zinc-500" strokeWidth={1.5} />
                <div>
                  <p className="text-base font-medium text-white">No listening history yet</p>
                  <p className="text-xs text-zinc-400 mt-1 max-w-md">
                    Stream any song or open your Liked songs to start building your local encrypted library.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={onOpenSearch}
                  className="h-9 px-5 rounded-lg bg-white text-black text-xs font-semibold hover:bg-zinc-200 cursor-pointer"
                >
                  Discover Music
                </button>
              </div>
            ) : filteredRecentTracks.length === 0 ? (
              <div className="p-10 rounded-2xl bg-black/35 border border-white/[0.06] text-center text-xs text-zinc-400">
                No tracks match &ldquo;{filterText}&rdquo;.
              </div>
            ) : (
              <div className="flex flex-col gap-0.5">
                {filteredRecentTracks.map((track) => {
                  const isCurrent = track.id === currentTrackId;
                  const isLiked = likedMap.has(track.id);
                  const downloadEntry = downloadedMap?.get(track.id);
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
                          isCurrent
                            ? onTogglePlay()
                            : onPlayTrack(track, filteredRecentTracks)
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
                          <p className="text-sm font-medium text-white truncate">
                            {track.title}
                          </p>
                          <p className="text-xs text-[#9E9E9E] truncate mt-0.5 flex items-center gap-1.5">
                            {isTrackFullyDownloaded(downloadEntry) && (
                              <Lock
                                className="w-3 h-3 text-zinc-400 shrink-0"
                                aria-label="Downloaded offline (track, artwork & lyrics)"
                              />
                            )}
                            {!isTrackFullyDownloaded(downloadEntry) &&
                              (downloadEntry?.cacheStatus === 'encrypting' ||
                                downloadEntry?.cachingAudio ||
                                downloadEntry?.cachingArtwork ||
                                downloadEntry?.cachingLyrics) && (
                              <RefreshCw
                                className="w-3 h-3 text-zinc-300 animate-spin shrink-0"
                                aria-label="Downloading to offline cache"
                              />
                            )}
                            <span className="truncate">{track.artist}</span>
                          </p>
                        </div>
                      </button>

                      <div className="flex items-center gap-1.5 shrink-0 relative" data-library-menu>
                        <span className="font-mono text-xs text-[#9E9E9E] tabular-nums">
                          {track.durationLabel}
                        </span>

                        {onRemoveFromRecent && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              onRemoveFromRecent(track.id);
                            }}
                            title="Remove from history and database"
                            aria-label={`Remove ${track.title} from recently played`}
                            className="w-8 h-8 rounded-lg flex items-center justify-center text-zinc-400 hover:text-red-400 hover:bg-red-500/10 opacity-0 group-hover:opacity-100 transition-all cursor-pointer"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        )}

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
                              <span>
                                {isLiked ? 'Remove from Liked songs' : 'Add to Liked songs'}
                              </span>
                            </button>

                            {onRemoveFromRecent && (
                              <button
                                type="button"
                                onClick={() => {
                                  onRemoveFromRecent(track.id);
                                  setOpenMenuId(null);
                                }}
                                className="w-full text-left px-2.5 py-2 rounded-lg text-xs text-red-400 hover:bg-red-500/10 hover:text-red-300 flex items-center gap-2 cursor-pointer transition-colors"
                              >
                                <Trash2 className="w-3.5 h-3.5 text-red-400" />
                                <span>Remove from history</span>
                              </button>
                            )}

                            <p className="px-2.5 pt-2 pb-1 text-[11px] text-zinc-500 border-t border-white/10 mt-1">
                              Add to playlist
                            </p>
                            {!isLoggedIn ? (
                              <button
                                type="button"
                                onClick={() => {
                                  setOpenMenuId(null);
                                  onOpenAuth?.();
                                }}
                                className="w-full text-left px-2.5 py-1.5 rounded-lg text-xs text-white hover:bg-white/10 cursor-pointer"
                              >
                                Sign in to use playlists
                              </button>
                            ) : userPlaylists.length === 0 ? (
                              <p className="px-2.5 py-1.5 text-xs text-zinc-500">
                                No local playlists yet
                              </p>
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
                          </div>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}
