import {
  ArrowDownUp,
  Check,
  Download,
  FileText,
  Image,
  Lock,
  MoreVertical,
  Music,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Search,
  Shuffle,
  Trash2,
  User as UserIcon,
  WifiOff,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  isTrackAudioCached,
  isTrackFullyDownloaded,
  type LikedTrackEntry,
  type Track,
} from '../../types/music';
import { cleanArtistLookupName } from '../../utils/format';
import { ArtworkImage } from '../ArtworkImage';

interface DownloadsPageProps {
  downloadedEntries: LikedTrackEntry[];
  isOffline: boolean;
  offlineModeEnabled: boolean;
  onToggleOfflineMode: () => void;
  isLoggedIn: boolean;
  onOpenAuth: () => void;
  currentTrackId?: string;
  isPlaying: boolean;
  onPlayTrack: (track: Track, queue?: Track[]) => void;
  onTogglePlay: () => void;
  onRemoveDownload: (track: Track) => void;
  onRemoveAudio?: (track: Track) => void;
  onRemoveArtwork?: (track: Track) => void;
  onRemoveArtistImage?: (track: Track) => void;
  onRemoveLyrics?: (track: Track) => void;
  onSyncUncached: () => void;
  isDownloadingOffline?: boolean;
  downloadsPaused?: boolean;
  onCacheTrack: (track: Track) => void;
  onCacheAudio: (track: Track) => void;
  onCacheArtwork: (track: Track) => void;
  onCacheArtistImage?: (track: Track) => void;
  onCacheLyrics: (track: Track) => void;
  onAddToQueue: (tracks: Track[]) => void;
  onGoSearch: () => void;
  monochromeArtwork: boolean;
}

type SortMode = 'recent' | 'title' | 'artist';

function formatTotalDuration(entries: LikedTrackEntry[]): string {
  const totalSec = entries.reduce((sum, e) => sum + (e.track.durationSeconds || 0), 0);
  if (totalSec <= 0) return '0 min';
  const totalMin = Math.round(totalSec / 60);
  const hrs = Math.floor(totalMin / 60);
  const mins = totalMin % 60;
  if (hrs > 0) return `${hrs} hr ${mins} min`;
  return `${Math.max(1, totalMin)} min`;
}

export function DownloadsPage({
  downloadedEntries,
  isOffline,
  offlineModeEnabled,
  onToggleOfflineMode,
  isLoggedIn,
  onOpenAuth,
  currentTrackId,
  isPlaying,
  onPlayTrack,
  onTogglePlay,
  onRemoveDownload,
  onRemoveAudio,
  onRemoveArtwork,
  onRemoveArtistImage,
  onRemoveLyrics,
  onSyncUncached,
  isDownloadingOffline = false,
  downloadsPaused = false,
  onCacheTrack,
  onCacheAudio,
  onCacheArtwork,
  onCacheArtistImage,
  onCacheLyrics,
  onAddToQueue,
  onGoSearch,
  monochromeArtwork,
}: DownloadsPageProps) {
  const [filterText, setFilterText] = useState('');
  const [sortMode, setSortMode] = useState<SortMode>('recent');
  const [openMenuId, setOpenMenuId] = useState<string | null>(null);

  const scrollRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    scrollRef.current?.focus({ preventScroll: true });
  }, []);

  useEffect(() => {
    if (!openMenuId) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (!target?.closest('[data-downloads-menu]')) {
        setOpenMenuId(null);
      }
    };
    window.addEventListener('mousedown', onDown);
    return () => window.removeEventListener('mousedown', onDown);
  }, [openMenuId]);

  const filteredEntries = useMemo(() => {
    const q = filterText.trim().toLowerCase();
    const list = downloadedEntries.filter((e) =>
      q
        ? e.track.title.toLowerCase().includes(q) ||
          e.track.artist.toLowerCase().includes(q) ||
          (e.track.album || '').toLowerCase().includes(q)
        : true
    );
    if (sortMode === 'title') {
      return [...list].sort((a, b) => a.track.title.localeCompare(b.track.title));
    }
    if (sortMode === 'artist') {
      return [...list].sort((a, b) => a.track.artist.localeCompare(b.track.artist));
    }
    return list;
  }, [downloadedEntries, filterText, sortMode]);

  const filteredTracks = useMemo(
    () => filteredEntries.map((e) => e.track),
    [filteredEntries]
  );

  const fullyDownloadedCount = downloadedEntries.filter((e) =>
    isTrackFullyDownloaded(e)
  ).length;
  const hasUncached = downloadedEntries.some((e) => !isTrackFullyDownloaded(e));
  const totalDurationLabel = useMemo(
    () => formatTotalDuration(downloadedEntries),
    [downloadedEntries]
  );

  const isDownloadsPlaying =
    isPlaying && filteredTracks.some((t) => t.id === currentTrackId);

  const handlePlayAll = () => {
    if (filteredTracks.length === 0) return;
    if (isDownloadsPlaying) {
      onTogglePlay();
    } else {
      onPlayTrack(filteredTracks[0], filteredTracks);
    }
  };

  const handleShufflePlay = () => {
    if (filteredTracks.length === 0) return;
    const shuffled = [...filteredTracks];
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
      ? 'Sort: Recently Downloaded'
      : sortMode === 'title'
        ? 'Sort: Title (A–Z)'
        : 'Sort: Artist (A–Z)';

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
              <Download className="w-12 h-12 sm:w-14 sm:h-14 text-white/80" />
            </div>

            <div className="flex flex-col gap-1.5 min-w-0 pb-0.5">
              <h1
                className="text-4xl sm:text-5xl font-bold text-white tracking-tight leading-none"
                style={{ fontFamily: 'var(--font-display)' }}
              >
                Downloads
              </h1>
              <p className="text-xs sm:text-sm text-zinc-300/85 mt-1 font-normal">
                {downloadedEntries.length > 0 ? (
                  <>
                    {downloadedEntries.length}{' '}
                    {downloadedEntries.length === 1 ? 'track' : 'tracks'}
                    {' · '}
                    {totalDurationLabel}
                    {' · '}
                    {fullyDownloadedCount} of {downloadedEntries.length} ready offline
                  </>
                ) : (
                  'Local offline cache · Tracks, artwork & lyrics'
                )}
              </p>
            </div>
          </section>

          {/* Action Toolbar */}
          <div className="flex items-center justify-between gap-3 flex-wrap">
            <div className="flex items-center gap-2.5 flex-wrap">
              <button
                type="button"
                disabled={filteredTracks.length === 0}
                onClick={handlePlayAll}
                className="h-9 px-4 rounded-lg bg-[#E4F0CC] hover:bg-[#d7e8b6] text-black text-xs font-semibold disabled:opacity-40 flex items-center gap-1.5 transition-colors cursor-pointer"
              >
                {isDownloadsPlaying ? (
                  <Pause className="w-3.5 h-3.5" fill="currentColor" />
                ) : (
                  <Play className="w-3.5 h-3.5" fill="currentColor" />
                )}
                <span>{isDownloadsPlaying ? 'Pause' : 'Play all'}</span>
              </button>

              <button
                type="button"
                disabled={filteredTracks.length === 0}
                onClick={handleShufflePlay}
                title="Shuffle play"
                aria-label="Shuffle play downloads"
                className="w-10 h-9 rounded-lg bg-white/10 hover:bg-white/15 text-white disabled:opacity-40 flex items-center justify-center transition-colors cursor-pointer"
              >
                <Shuffle className="w-4 h-4" />
              </button>

              <button
                type="button"
                onClick={onToggleOfflineMode}
                title={
                  offlineModeEnabled
                    ? 'Offline Mode (Active) · Click to go online'
                    : 'Offline Mode · Play from cached downloads'
                }
                aria-label={offlineModeEnabled ? 'Turn off Offline Mode' : 'Turn on Offline Mode'}
                className={`h-9 px-3.5 rounded-lg text-xs font-medium flex items-center gap-1.5 transition-colors cursor-pointer ${
                  offlineModeEnabled
                    ? 'bg-white text-black font-semibold hover:bg-zinc-200'
                    : 'bg-white/10 hover:bg-white/15 text-white'
                }`}
              >
                <WifiOff className="w-3.5 h-3.5" />
                <span>{offlineModeEnabled ? 'Offline Mode On' : 'Offline Mode'}</span>
              </button>

              {!isOffline && (hasUncached || isDownloadingOffline) && (
                <button
                  type="button"
                  onClick={onSyncUncached}
                  title={
                    isDownloadingOffline
                      ? 'Pause offline downloads'
                      : downloadsPaused
                        ? 'Resume downloading missing tracks, artwork, and lyrics'
                        : 'Download missing track audio, artwork, and lyrics into local cache'
                  }
                  className={`h-9 px-3 rounded-lg text-xs font-medium text-white flex items-center gap-1.5 transition-colors cursor-pointer ${
                    isDownloadingOffline
                      ? 'bg-white/20 hover:bg-white/25'
                      : 'bg-white/10 hover:bg-white/15'
                  }`}
                >
                  {isDownloadingOffline ? (
                    <>
                      <Pause className="w-3.5 h-3.5" fill="currentColor" />
                      <span>Pause download</span>
                    </>
                  ) : downloadsPaused ? (
                    <>
                      <Download className="w-3.5 h-3.5" />
                      <span>Resume download</span>
                    </>
                  ) : (
                    <>
                      <RefreshCw className="w-3.5 h-3.5" />
                      <span>Download missing</span>
                    </>
                  )}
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
                  placeholder="Search in downloads"
                  aria-label="Search in downloads"
                  className="w-full h-9 pl-8 pr-3 rounded-lg bg-white/10 border border-white/[0.06] text-xs text-white placeholder:text-zinc-400 focus:outline-none focus:border-white/25 transition-colors"
                />
              </div>

              <button
                type="button"
                disabled={filteredTracks.length === 0}
                onClick={() => onAddToQueue(filteredTracks)}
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

          {/* Rounded Dark Track List Container */}
          {downloadedEntries.length === 0 ? (
            <div className="p-12 rounded-2xl bg-black/35 border border-white/[0.06] flex flex-col items-center text-center gap-4">
              <Download className="w-9 h-9 text-zinc-500" strokeWidth={1.5} />
              <div>
                <p className="text-base font-medium text-white">No downloaded tracks yet</p>
                <p className="text-xs text-zinc-400 mt-1 max-w-md">
                  Use the download button in the miniplayer or full player to save track audio, artwork, and lyrics for offline playback.
                </p>
              </div>
              <button
                type="button"
                onClick={onGoSearch}
                className="h-9 px-5 rounded-lg bg-white text-black text-xs font-semibold hover:bg-zinc-200 cursor-pointer"
              >
                Discover Music
              </button>
            </div>
          ) : filteredEntries.length === 0 ? (
            <div className="p-10 rounded-2xl bg-black/35 border border-white/[0.06] text-center text-xs text-zinc-400">
              No downloaded tracks match &ldquo;{filterText}&rdquo;.
            </div>
          ) : (
            <div className="flex flex-col gap-0.5">
              {filteredEntries.map((entry) => {
                const { track } = entry;
                const isCurrent = track.id === currentTrackId;
                const menuOpen = openMenuId === track.id;

                const hasAudio = isTrackAudioCached(entry);
                const hasArtwork = Boolean(entry.hasArtwork);
                const hasArtistImage = Boolean(entry.hasArtistImage);
                const hasLyrics = Boolean(entry.hasLyrics);
                const fullyDownloaded = isTrackFullyDownloaded(entry);
                const cachingAudio = Boolean(
                  entry.cachingAudio || entry.cacheStatus === 'encrypting'
                );
                const cachingArtwork = Boolean(entry.cachingArtwork);
                const cachingArtistImage = Boolean(entry.cachingArtistImage);
                const cachingLyrics = Boolean(entry.cachingLyrics);
                const isAnyCaching =
                  cachingAudio || cachingArtwork || cachingArtistImage || cachingLyrics;

                const cleanArtist = cleanArtistLookupName(track.artist);
                const canHaveArtistImage = Boolean(
                  cleanArtist && !/^(unknown artist|various artists|artist)$/i.test(cleanArtist)
                );

                const missingParts: string[] = [];
                if (!hasAudio) missingParts.push('track');
                if (!hasArtwork) missingParts.push('artwork');
                if (!hasLyrics) missingParts.push('lyrics');

                const menuMissingParts = [...missingParts];
                if (!hasArtistImage && canHaveArtistImage) {
                  menuMissingParts.push('artist image');
                }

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
                        isCurrent ? onTogglePlay() : onPlayTrack(track, filteredTracks)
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
                          {fullyDownloaded && (
                            <Lock
                              className="w-3 h-3 text-zinc-400 shrink-0"
                              aria-label="Downloaded offline (track, artwork & lyrics)"
                            />
                          )}
                          {!fullyDownloaded && isAnyCaching && (
                            <RefreshCw
                              className="w-3 h-3 text-zinc-300 animate-spin shrink-0"
                              aria-label="Downloading to offline cache"
                            />
                          )}
                          {!fullyDownloaded && !isAnyCaching && (
                            <span
                              className="px-1.5 py-0.5 rounded bg-amber-500/15 text-[10px] font-medium text-amber-300 shrink-0"
                              title={`Missing: ${missingParts.join(', ')}`}
                            >
                              {hasAudio ? 'Partial' : 'Incomplete'}
                            </span>
                          )}
                          <span className="truncate">{track.artist}</span>
                        </p>
                      </div>
                    </button>

                    <div className="flex items-center gap-2 shrink-0 relative" data-downloads-menu>
                      {!fullyDownloaded && !isAnyCaching && !isOffline && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            onCacheTrack(track);
                          }}
                          title={`Download missing: ${missingParts.join(', ')}${entry.cacheNote ? ` · ${entry.cacheNote}` : ''}`}
                          aria-label={`Download ${track.title} (${missingParts.join(', ')}) to offline cache`}
                          className="w-7 h-7 rounded-lg flex items-center justify-center text-zinc-400 hover:text-white hover:bg-white/10 transition-colors cursor-pointer"
                        >
                          <Download className="w-3.5 h-3.5" />
                        </button>
                      )}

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
                        <div className="absolute right-0 top-10 z-30 w-72 bg-[#1A1A1A] border border-white/10 rounded-xl shadow-2xl p-1.5 flex flex-col gap-1">
                          <p className="px-2.5 pt-1.5 pb-1 text-[11px] font-medium text-zinc-400">
                            Offline Cache Assets
                          </p>

                          {/* Track Audio Row */}
                          <div className="w-full px-2.5 py-1.5 rounded-lg text-xs flex items-center justify-between gap-2 bg-white/[0.03] hover:bg-white/[0.06] transition-colors">
                            <span className="flex items-center gap-2 min-w-0">
                              <Music className="w-3.5 h-3.5 text-zinc-400 shrink-0" />
                              <span className="truncate text-zinc-200">Track audio</span>
                            </span>
                            <div className="flex items-center gap-1.5 shrink-0">
                              {cachingAudio ? (
                                <span className="flex items-center gap-1 text-[11px] text-zinc-400">
                                  <RefreshCw className="w-3 h-3 animate-spin" />
                                  <span>Downloading</span>
                                </span>
                              ) : hasAudio ? (
                                <>
                                  <span className="flex items-center gap-1 text-[11px] text-emerald-400">
                                    <Check className="w-3 h-3" />
                                    <span>Cached</span>
                                  </span>
                                  <button
                                    type="button"
                                    title="Delete cached audio"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      onRemoveAudio?.(track);
                                    }}
                                    className="p-1 rounded text-zinc-400 hover:text-red-400 hover:bg-red-500/10 cursor-pointer transition-colors"
                                  >
                                    <Trash2 className="w-3.5 h-3.5" />
                                  </button>
                                </>
                              ) : (
                                <button
                                  type="button"
                                  disabled={isOffline}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    if (!isOffline) onCacheAudio(track);
                                  }}
                                  className="flex items-center gap-1 px-2 py-0.5 rounded text-[11px] bg-white/10 hover:bg-white/20 text-white cursor-pointer disabled:opacity-40 disabled:cursor-default transition-colors"
                                >
                                  <Download className="w-3 h-3" />
                                  <span>{isOffline ? 'Offline' : 'Download'}</span>
                                </button>
                              )}
                            </div>
                          </div>

                          {/* Artwork Row */}
                          <div className="w-full px-2.5 py-1.5 rounded-lg text-xs flex items-center justify-between gap-2 bg-white/[0.03] hover:bg-white/[0.06] transition-colors">
                            <span className="flex items-center gap-2 min-w-0">
                              <Image className="w-3.5 h-3.5 text-zinc-400 shrink-0" />
                              <span className="truncate text-zinc-200">Artwork</span>
                            </span>
                            <div className="flex items-center gap-1.5 shrink-0">
                              {cachingArtwork ? (
                                <span className="flex items-center gap-1 text-[11px] text-zinc-400">
                                  <RefreshCw className="w-3 h-3 animate-spin" />
                                  <span>Downloading</span>
                                </span>
                              ) : hasArtwork ? (
                                <>
                                  <span className="flex items-center gap-1 text-[11px] text-emerald-400">
                                    <Check className="w-3 h-3" />
                                    <span>Cached</span>
                                  </span>
                                  <button
                                    type="button"
                                    title="Delete cached artwork"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      onRemoveArtwork?.(track);
                                    }}
                                    className="p-1 rounded text-zinc-400 hover:text-red-400 hover:bg-red-500/10 cursor-pointer transition-colors"
                                  >
                                    <Trash2 className="w-3.5 h-3.5" />
                                  </button>
                                </>
                              ) : (
                                <button
                                  type="button"
                                  disabled={isOffline}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    if (!isOffline) onCacheArtwork(track);
                                  }}
                                  className="flex items-center gap-1 px-2 py-0.5 rounded text-[11px] bg-white/10 hover:bg-white/20 text-white cursor-pointer disabled:opacity-40 disabled:cursor-default transition-colors"
                                >
                                  <Download className="w-3 h-3" />
                                  <span>{isOffline ? 'Offline' : 'Download'}</span>
                                </button>
                              )}
                            </div>
                          </div>

                          {/* Artist Image Row */}
                          <div className="w-full px-2.5 py-1.5 rounded-lg text-xs flex items-center justify-between gap-2 bg-white/[0.03] hover:bg-white/[0.06] transition-colors">
                            <span className="flex items-center gap-2 min-w-0">
                              <UserIcon className="w-3.5 h-3.5 text-zinc-400 shrink-0" />
                              <span className="truncate text-zinc-200">Artist image</span>
                            </span>
                            <div className="flex items-center gap-1.5 shrink-0">
                              {cachingArtistImage ? (
                                <span className="flex items-center gap-1 text-[11px] text-zinc-400">
                                  <RefreshCw className="w-3 h-3 animate-spin" />
                                  <span>Downloading</span>
                                </span>
                              ) : hasArtistImage ? (
                                <>
                                  <span className="flex items-center gap-1 text-[11px] text-emerald-400">
                                    <Check className="w-3 h-3" />
                                    <span>Cached</span>
                                  </span>
                                  <button
                                    type="button"
                                    title="Delete cached artist image"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      onRemoveArtistImage?.(track);
                                    }}
                                    className="p-1 rounded text-zinc-400 hover:text-red-400 hover:bg-red-500/10 cursor-pointer transition-colors"
                                  >
                                    <Trash2 className="w-3.5 h-3.5" />
                                  </button>
                                </>
                              ) : (
                                <button
                                  type="button"
                                  disabled={isOffline || !canHaveArtistImage}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    if (!isOffline && canHaveArtistImage) {
                                      onCacheArtistImage?.(track);
                                    }
                                  }}
                                  className="flex items-center gap-1 px-2 py-0.5 rounded text-[11px] bg-white/10 hover:bg-white/20 text-white cursor-pointer disabled:opacity-40 disabled:cursor-default transition-colors"
                                >
                                  <Download className="w-3 h-3" />
                                  <span>
                                    {isOffline ? 'Offline' : canHaveArtistImage ? 'Download' : 'Unavailable'}
                                  </span>
                                </button>
                              )}
                            </div>
                          </div>

                          {/* Lyrics Row */}
                          <div className="w-full px-2.5 py-1.5 rounded-lg text-xs flex items-center justify-between gap-2 bg-white/[0.03] hover:bg-white/[0.06] transition-colors">
                            <span className="flex items-center gap-2 min-w-0">
                              <FileText className="w-3.5 h-3.5 text-zinc-400 shrink-0" />
                              <span className="truncate text-zinc-200">Lyrics</span>
                            </span>
                            <div className="flex items-center gap-1.5 shrink-0">
                              {cachingLyrics ? (
                                <span className="flex items-center gap-1 text-[11px] text-zinc-400">
                                  <RefreshCw className="w-3 h-3 animate-spin" />
                                  <span>Downloading</span>
                                </span>
                              ) : hasLyrics ? (
                                <>
                                  <span className="flex items-center gap-1 text-[11px] text-emerald-400">
                                    <Check className="w-3 h-3" />
                                    <span>Cached</span>
                                  </span>
                                  <button
                                    type="button"
                                    title="Delete cached lyrics"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      onRemoveLyrics?.(track);
                                    }}
                                    className="p-1 rounded text-zinc-400 hover:text-red-400 hover:bg-red-500/10 cursor-pointer transition-colors"
                                  >
                                    <Trash2 className="w-3.5 h-3.5" />
                                  </button>
                                </>
                              ) : (
                                <button
                                  type="button"
                                  disabled={isOffline}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    if (!isOffline) onCacheLyrics(track);
                                  }}
                                  className="flex items-center gap-1 px-2 py-0.5 rounded text-[11px] bg-white/10 hover:bg-white/20 text-white cursor-pointer disabled:opacity-40 disabled:cursor-default transition-colors"
                                >
                                  <Download className="w-3 h-3" />
                                  <span>{isOffline ? 'Offline' : 'Download'}</span>
                                </button>
                              )}
                            </div>
                          </div>

                          {menuMissingParts.length > 0 && !isAnyCaching && !isOffline && (
                            <button
                              type="button"
                              onClick={() => onCacheTrack(track)}
                              className="w-full text-left px-2.5 py-1.5 rounded-lg text-xs text-zinc-200 hover:bg-white/10 flex items-center gap-2 cursor-pointer mt-0.5"
                            >
                              <Download className="w-3.5 h-3.5 text-zinc-400" />
                              <span>
                                {menuMissingParts.length > 1
                                  ? 'Download all missing'
                                  : `Download ${menuMissingParts[0]}`}
                              </span>
                            </button>
                          )}

                          {entry.cacheNote && !fullyDownloaded && (
                            <p className="px-2.5 py-1 text-[11px] text-zinc-400 leading-snug">
                              {entry.cacheNote}
                            </p>
                          )}

                          <button
                            type="button"
                            onClick={() => {
                              onRemoveDownload(track);
                              setOpenMenuId(null);
                            }}
                            className="w-full text-left px-2.5 py-2 mt-1 border-t border-white/10 rounded-lg text-xs text-red-400 hover:text-red-300 hover:bg-red-500/10 flex items-center gap-2 cursor-pointer transition-colors"
                          >
                            <Trash2 className="w-3.5 h-3.5 text-red-400 shrink-0" />
                            <span>Remove from Downloads</span>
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
