import {
  Check,
  ChevronDown,
  Clock,
  Download,
  Heart,
  Minus,
  Music2,
  Pause,
  Play,
  RefreshCw,
  Repeat,
  Repeat1,
  RotateCw,
  Shuffle,
  SkipBack,
  SkipForward,
  Square,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { PlaybackOrigin } from '../hooks/useAudioPlayer';
import {
  deriveArtworkCacheKey,
  getArtworkFromMemory,
  loadCachedTrackLyrics,
  readCachedArtworkUrl,
  saveCachedTrackLyrics,
} from '../lib/vaultBridge';
import { getLyrics } from '../lib/apiClient';
import {
  closeAppWindow,
  minimizeAppWindow,
  toggleMaximizeAppWindow,
} from '../lib/windowControls';
import {
  isTrackFullyDownloaded,
  type LikedTrackEntry,
  type LyricsCandidate,
  type LyricsProviderId,
  type Track,
} from '../types/music';
import {
  extractYouTubeIdFromThumbnail,
  formatTime,
  unwrapImageProxyUrl,
  upgradeThumbnailUrl,
} from '../utils/format';
import { ArtworkImage } from './ArtworkImage';
import { ArtistAvatar } from './ArtistAvatar';
import { ArtistLinks, getPrimaryArtistName } from './ArtistLinks';
import { MarqueeText } from './MarqueeText';

const LYRICS_PROVIDERS: Array<{ id: LyricsProviderId; label: string }> = [
  { id: 'lrclib', label: 'LRCLIB' },
  { id: 'kugou', label: 'KuGou' },
  { id: 'musixmatch', label: 'Musixmatch' },
  { id: 'simpmusic', label: 'SimpMusic' },
  { id: 'paxsenicx', label: 'Paxsenicx' },
];

function getProviderLabel(id: LyricsProviderId): string {
  return LYRICS_PROVIDERS.find((p) => p.id === id)?.label || 'LRCLIB';
}

interface ParsedLyricLine {
  id: string;
  time: number;
  text: string;
}

interface FullPlayerProps {
  isOpen: boolean;
  currentTrack: Track | null;
  isPlaying: boolean;
  isBuffering: boolean;
  isOffline: boolean;
  currentTime: number;
  duration: number;
  volume: number;
  playbackOrigin: PlaybackOrigin;
  shuffle: boolean;
  repeat: 'off' | 'all' | 'one';
  isLiked: boolean;
  downloadEntry?: LikedTrackEntry | null;
  monochromeArtwork: boolean;
  onClose: () => void;
  onTogglePlay: () => void;
  onPrev: () => void;
  onNext: () => void;
  onSeek: (sec: number) => void;
  onVolume: (vol: number) => void;
  onToggleShuffle: () => void;
  onCycleRepeat: () => void;
  onToggleLike: (track: Track) => void;
  onDownloadTrack?: (track: Track) => void;
  onOpenArtist?: (artistName: string) => void;
}

function parseLrc(synced: string): ParsedLyricLine[] {
  const lines: ParsedLyricLine[] = [];
  const rawLines = synced.split(/\r?\n/);
  const tagRe = /\[(\d{1,3}):(\d{2})(?:\.(\d{1,3}))?\]/g;

  for (let rowIdx = 0; rowIdx < rawLines.length; rowIdx++) {
    const raw = rawLines[rowIdx];
    const matches = Array.from(raw.matchAll(tagRe));
    if (matches.length === 0) continue;
    const text = raw.replace(tagRe, '').trim();

    for (let mIdx = 0; mIdx < matches.length; mIdx++) {
      const m = matches[mIdx];
      const mins = Number(m[1]);
      const secs = Number(m[2]);
      const fracRaw = m[3] || '0';
      const frac = fracRaw.length === 3 ? Number(fracRaw) / 1000 : Number(fracRaw) / Math.pow(10, fracRaw.length);
      const time = mins * 60 + secs + frac;
      lines.push({
        id: `${rowIdx}-${mIdx}-${time.toFixed(2)}`,
        time,
        text,
      });
    }
  }

  lines.sort((a, b) => a.time - b.time);
  return lines;
}

function formatOffset(offsetSec: number): string {
  const rounded = Math.round(offsetSec * 10) / 10;
  if (Math.abs(rounded) < 0.05) return '0.0s';
  return `${rounded > 0 ? '+' : ''}${rounded.toFixed(1)}s`;
}

function LyricsIcon() {
  return (
    <svg viewBox="0 0 18 18" className="w-4 h-4 shrink-0" fill="currentColor" aria-hidden="true">
      <rect x="2" y="3" width="14" height="2.2" rx="1.1" />
      <rect x="2" y="7.8" width="9.5" height="2.2" rx="1.1" />
      <rect x="2" y="12.6" width="12.5" height="2.2" rx="1.1" />
      <circle cx="14.5" cy="8.9" r="1.3" />
    </svg>
  );
}

export function FullPlayer({
  isOpen,
  currentTrack,
  isPlaying,
  isBuffering,
  isOffline,
  currentTime,
  duration,
  volume,
  shuffle,
  repeat,
  isLiked,
  downloadEntry,
  monochromeArtwork,
  onClose,
  onTogglePlay,
  onPrev,
  onNext,
  onSeek,
  onVolume,
  onToggleShuffle,
  onCycleRepeat,
  onToggleLike,
  onDownloadTrack,
  onOpenArtist,
}: FullPlayerProps) {
  const [lyricsLoading, setLyricsLoading] = useState(false);
  const [lyricsError, setLyricsError] = useState<string | null>(null);
  const [candidates, setCandidates] = useState<LyricsCandidate[]>([]);
  const [selectedCandidateId, setSelectedCandidateId] = useState<number | null>(null);
  const [offsetByTrack, setOffsetByTrack] = useState<Record<string, number>>({});
  const [autoFollow, setAutoFollow] = useState(true);
  const [lyricsProvider, setLyricsProvider] = useState<LyricsProviderId>('lrclib');
  const [providerMenuOpen, setProviderMenuOpen] = useState(false);
  const [ambientCachedSrc, setAmbientCachedSrc] = useState<string>('');
  const [ambientCandidateIdx, setAmbientCandidateIdx] = useState(0);

  const lyricsScrollRef = useRef<HTMLDivElement | null>(null);
  const lineRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const programmaticScrollRef = useRef(false);

  const seekTrackRef = useRef<HTMLDivElement | null>(null);
  const draggingSeekRef = useRef(false);
  const volumeTrackRef = useRef<HTMLDivElement | null>(null);
  const draggingVolRef = useRef(false);

  const safeDuration = duration > 0 ? duration : currentTrack?.durationSeconds || 1;
  const progressRatio = Math.max(0, Math.min(1, currentTime / safeDuration));

  const currentTrackId = currentTrack?.id || '';
  const offsetSeconds = currentTrackId ? offsetByTrack[currentTrackId] || 0 : 0;

  const activeCandidate = useMemo(() => {
    if (candidates.length === 0) return null;
    if (selectedCandidateId != null) {
      return candidates.find((c) => c.id === selectedCandidateId) || candidates[0];
    }
    return candidates[0];
  }, [candidates, selectedCandidateId]);

  const parsedSyncedLines = useMemo(() => {
    if (!activeCandidate?.syncedLyrics) return [];
    return parseLrc(activeCandidate.syncedLyrics);
  }, [activeCandidate]);

  const plainLines = useMemo(() => {
    if (parsedSyncedLines.length > 0 || !activeCandidate?.plainLyrics) return [];
    return activeCandidate.plainLyrics.split(/\r?\n/);
  }, [activeCandidate, parsedSyncedLines.length]);

  const activeLineIndex = useMemo(() => {
    if (parsedSyncedLines.length === 0) return -1;
    const adjustedTime = currentTime + offsetSeconds;
    if (adjustedTime < parsedSyncedLines[0].time) return 0;
    let active = -1;
    for (let i = 0; i < parsedSyncedLines.length; i++) {
      if (parsedSyncedLines[i].time <= adjustedTime + 0.15) {
        active = i;
      } else {
        break;
      }
    }
    return active;
  }, [currentTime, offsetSeconds, parsedSyncedLines]);

  const fetchLyricsForTrack = useCallback(
    async (track: Track, providerOverride?: LyricsProviderId) => {
      const activeProvider = providerOverride || lyricsProvider;
      setLyricsLoading(true);
      setLyricsError(null);

      try {
        const cached = await loadCachedTrackLyrics(track.id, activeProvider);
        if (cached && (cached.candidate.syncedLyrics || cached.candidate.plainLyrics)) {
          setCandidates([cached.candidate]);
          setSelectedCandidateId(cached.candidate.id);
          if (cached.provider !== activeProvider) {
            setLyricsProvider(cached.provider);
          }
          setLyricsLoading(false);
          if (isOffline) return;
        }
      } catch {
        // ignore cache read miss
      }

      if (isOffline) {
        setLyricsLoading(false);
        return;
      }

      try {
        const params = new URLSearchParams({
          title: track.title,
          artist: track.artist,
          videoId: track.id,
          duration: String(Math.round(track.durationSeconds || duration || 0)),
          provider: activeProvider,
        });
        if (track.album) params.set('album', track.album);

        const data = await getLyrics(params);
        if (data.syncedLyrics || data.plainLyrics) {
          const candidate: LyricsCandidate = {
            id: 1,
            trackName: data.trackName,
            artistName: data.artistName,
            syncedLyrics: data.syncedLyrics,
            plainLyrics: data.plainLyrics,
          };
          setCandidates([candidate]);
          setSelectedCandidateId(1);
          void saveCachedTrackLyrics(track.id, activeProvider, candidate);
        } else {
          setCandidates([]);
          setSelectedCandidateId(null);
        }
      } catch (err) {
        setLyricsError(err instanceof Error ? err.message : 'Unable to fetch lyrics');
      } finally {
        setLyricsLoading(false);
      }
    },
    [duration, isOffline, lyricsProvider]
  );

  const ambientCandidates = useMemo(() => {
    if (ambientCachedSrc) return [ambientCachedSrc];
    const thumb = currentTrack?.thumbnail || '';
    const trackId = currentTrack?.id;
    const out: string[] = [];
    const pushUnique = (u?: string) => {
      const c = u?.trim();
      if (c && !out.includes(c)) out.push(c);
    };
    if (thumb) {
      pushUnique(upgradeThumbnailUrl(thumb, trackId));
      pushUnique(unwrapImageProxyUrl(thumb));
    }
    const ytId =
      (trackId && /^[a-zA-Z0-9_-]{11}$/.test(trackId) ? trackId : null) ||
      extractYouTubeIdFromThumbnail(thumb);
    if (ytId) {
      pushUnique(`https://i.ytimg.com/vi/${ytId}/hqdefault.jpg`);
      pushUnique(`https://i.ytimg.com/vi/${ytId}/mqdefault.jpg`);
    }
    return out;
  }, [ambientCachedSrc, currentTrack?.id, currentTrack?.thumbnail]);

  const activeAmbientSrc = ambientCandidates[ambientCandidateIdx] || '';

  useEffect(() => {
    setAmbientCandidateIdx(0);
    const thumb = currentTrack?.thumbnail || '';
    const trackId = currentTrack?.id;
    const key =
      deriveArtworkCacheKey(thumb) ||
      (trackId && /^[a-zA-Z0-9_-]{11}$/.test(trackId) ? `yt_${trackId}` : null);
    if (!key) {
      setAmbientCachedSrc('');
      return;
    }
    const mem = getArtworkFromMemory(key);
    if (mem) {
      setAmbientCachedSrc(mem);
      return;
    }
    setAmbientCachedSrc('');
    let active = true;
    void readCachedArtworkUrl(key).then((cachedUrl) => {
      if (active && cachedUrl) {
        setAmbientCachedSrc(cachedUrl);
      }
    });
    return () => {
      active = false;
    };
  }, [currentTrack?.id, currentTrack?.thumbnail]);

  useEffect(() => {
    if (!isOpen || !currentTrack) return;
    setCandidates([]);
    setSelectedCandidateId(null);
    setAutoFollow(true);
    setProviderMenuOpen(false);
    void fetchLyricsForTrack(currentTrack);
  }, [currentTrack?.id, isOpen]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!isOpen || !autoFollow || activeLineIndex < 0) return;
    const line = parsedSyncedLines[activeLineIndex];
    if (!line) return;
    const el = lineRefs.current[line.id];
    if (el) {
      programmaticScrollRef.current = true;
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      window.setTimeout(() => {
        programmaticScrollRef.current = false;
      }, 350);
    }
  }, [activeLineIndex, autoFollow, isOpen, parsedSyncedLines]);

  useEffect(() => {
    if (!isOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (providerMenuOpen) setProviderMenuOpen(false);
        else onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isOpen, onClose, providerMenuOpen]);

  if (!isOpen || !currentTrack) return null;

  const adjustOffset = (delta: number) => {
    setOffsetByTrack((prev) => ({
      ...prev,
      [currentTrack.id]: Math.round(((prev[currentTrack.id] || 0) + delta) * 10) / 10,
    }));
  };

  const resetOffset = () => {
    setOffsetByTrack((prev) => ({ ...prev, [currentTrack.id]: 0 }));
  };

  const updateSeekFromClientX = (clientX: number) => {
    const el = seekTrackRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0) return;
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    onSeek(ratio * safeDuration);
  };

  const updateVolumeFromClientX = (clientX: number) => {
    const el = volumeTrackRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0) return;
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    onVolume(ratio);
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`Now Playing ${currentTrack.title}`}
      className="fixed inset-0 z-50 bg-[#14110E] text-white flex flex-col overflow-hidden select-none"
    >
      {/* Dynamic Artwork-Derived Ambient Background */}
      <div aria-hidden="true" className="absolute inset-0 pointer-events-none overflow-hidden">
        {activeAmbientSrc && (
          <img
            key={`${currentTrack.id}-${ambientCandidateIdx}`}
            src={activeAmbientSrc}
            alt=""
            referrerPolicy="no-referrer"
            onError={() => {
              if (!ambientCachedSrc) {
                setAmbientCandidateIdx((prev) => prev + 1);
              }
            }}
            onLoad={(e) => {
              if (
                !ambientCachedSrc &&
                activeAmbientSrc.includes('ytimg.com/vi/') &&
                e.currentTarget.naturalWidth === 120 &&
                e.currentTarget.naturalHeight === 90
              ) {
                setAmbientCandidateIdx((prev) => prev + 1);
              }
            }}
            className={`w-full h-full object-cover scale-125 blur-[90px] opacity-65 ${
              monochromeArtwork ? 'grayscale' : 'saturate-125'
            }`}
          />
        )}
        <div className="absolute inset-0 bg-gradient-to-br from-black/50 via-[#16120E]/55 to-black/75" />
      </div>

      {/* Upper Action Bar */}
      <header className="relative z-20 h-14 px-4 flex items-center justify-between shrink-0">
        {/* Top-Left Collapse Button */}
        <button
          type="button"
          onClick={onClose}
          title="Collapse to Miniplayer"
          aria-label="Collapse full player"
          className="w-8 h-8 rounded-lg bg-black/25 hover:bg-black/45 flex items-center justify-center text-white/85 hover:text-white transition-colors cursor-pointer"
        >
          <ChevronDown className="w-4 h-4" />
        </button>

        {/* Top-Center Lyrics Provider & Offset Bar */}
        <div className="relative">
          <div className="h-9 px-3 rounded-xl bg-black/40 backdrop-blur-md border border-white/10 flex items-center gap-2.5 text-xs text-white/90 shadow-lg">
            <button
              type="button"
              onClick={() => setProviderMenuOpen((o) => !o)}
              title="Switch Lyrics Provider (LRCLIB, KuGou, Musixmatch, SimpMusic, Paxsenicx)"
              className="flex items-center gap-2 font-medium text-white hover:text-white/80 cursor-pointer whitespace-nowrap"
            >
              <LyricsIcon />
              <span>{getProviderLabel(lyricsProvider)}</span>
            </button>

            <button
              type="button"
              onClick={() => {
                setAutoFollow(true);
                if (candidates.length === 0 && currentTrack) {
                  void fetchLyricsForTrack(currentTrack);
                }
              }}
              title="Re-sync & auto-follow current line"
              aria-label="Re-sync lyrics"
              className={`w-6 h-6 rounded flex items-center justify-center cursor-pointer transition-colors ${
                autoFollow ? 'text-white' : 'text-white/50 hover:text-white'
              }`}
            >
              <RotateCw className={`w-3.5 h-3.5 ${lyricsLoading ? 'animate-spin' : ''}`} />
            </button>

            <span className="w-px h-3.5 bg-white/15" aria-hidden="true" />

            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => adjustOffset(-0.5)}
                title="Delay lyrics (-0.5s)"
                aria-label="Decrease lyrics offset"
                className="w-6 h-6 rounded hover:bg-white/10 flex items-center justify-center text-white/75 hover:text-white cursor-pointer"
              >
                <Minus className="w-3 h-3" />
              </button>

              <button
                type="button"
                onClick={resetOffset}
                title="Reset lyrics timing offset"
                className="flex items-center gap-1 px-1.5 py-0.5 rounded hover:bg-white/10 font-mono text-[11px] text-white/90 tabular-nums cursor-pointer"
              >
                <Clock className="w-3 h-3 text-white/70" />
                <span>{formatOffset(offsetSeconds)}</span>
              </button>

              <button
                type="button"
                onClick={() => adjustOffset(0.5)}
                title="Advance lyrics (+0.5s)"
                aria-label="Increase lyrics offset"
                className="w-6 h-6 rounded hover:bg-white/10 flex items-center justify-center text-white/75 hover:text-white cursor-pointer"
              >
                <span className="text-sm leading-none">+</span>
              </button>
            </div>
          </div>

          {/* Provider Selector Menu Popover */}
          {providerMenuOpen && (
            <div className="absolute left-1/2 -translate-x-1/2 top-11 w-48 bg-[#1B1B1B]/95 backdrop-blur-xl border border-white/15 rounded-xl shadow-2xl p-1.5 z-40 flex flex-col gap-1">
              {LYRICS_PROVIDERS.map((prov) => {
                const selected = lyricsProvider === prov.id;
                return (
                  <button
                    key={prov.id}
                    type="button"
                    onClick={() => {
                      setLyricsProvider(prov.id);
                      setProviderMenuOpen(false);
                      setCandidates([]);
                      setSelectedCandidateId(null);
                      if (currentTrack) {
                        void fetchLyricsForTrack(currentTrack, prov.id);
                      }
                    }}
                    className={`w-full text-left px-3 py-2 rounded-lg text-xs font-medium cursor-pointer transition-colors flex items-center justify-between ${
                      selected ? 'bg-white/20 text-white' : 'text-white/80 hover:bg-white/10 hover:text-white'
                    }`}
                  >
                    <span>{prov.label}</span>
                    {selected && <Check className="w-3.5 h-3.5 text-white shrink-0" />}
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {/* Top-Right Controls */}
        <div className="h-8 px-1 rounded-lg bg-black/25 border border-white/10 flex items-center gap-0.5">
          <button
            type="button"
            onClick={() => void minimizeAppWindow(onClose)}
            title="Minimize"
            aria-label="Minimize"
            className="w-7 h-6 rounded flex items-center justify-center text-white/75 hover:text-white hover:bg-white/10 cursor-pointer"
          >
            <Minus className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={() => void toggleMaximizeAppWindow()}
            title="Maximize"
            aria-label="Maximize"
            className="w-7 h-6 rounded flex items-center justify-center text-white/75 hover:text-white hover:bg-white/10 cursor-pointer"
          >
            <Square className="w-3 h-3" />
          </button>
          <button
            type="button"
            onClick={() => void closeAppWindow(onClose)}
            title="Close"
            aria-label="Close"
            className="w-7 h-6 rounded flex items-center justify-center text-white/75 hover:text-white hover:bg-white/10 cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      </header>

      {/* Main Split Two-Column Fullplayer Canvas */}
      <div className="relative z-10 flex-1 min-h-0 max-w-6xl w-full mx-auto px-6 sm:px-10 lg:px-16 pb-8 grid grid-cols-1 md:grid-cols-2 gap-12 lg:gap-20 items-center">
        {/* Left Column: Large Artwork, Track Details, Seek Bar, Transport & Volume (Centered in Left Side) */}
        <div className="flex flex-col items-center justify-center w-full">
          <div className="flex flex-col items-center w-full max-w-[360px] mx-auto">
            <div className="w-full aspect-square rounded-xl overflow-hidden shadow-[0_24px_64px_rgba(0,0,0,0.55)]">
              <ArtworkImage
                src={currentTrack.thumbnail}
                trackId={currentTrack.id}
                alt={currentTrack.title}
                className="w-full h-full"
                monochrome={monochromeArtwork}
              />
            </div>

            <div className="w-full flex items-center justify-between gap-3 mt-5">
              <div className="min-w-0 flex-1">
                <div style={{ fontFamily: 'var(--font-display)' }}>
                  <MarqueeText
                    text={currentTrack.title}
                    className="text-xl font-bold text-white tracking-tight"
                  />
                </div>
                <div className="flex items-center gap-2 mt-1 min-w-0">
                  <button
                    type="button"
                    onClick={() => {
                      onClose();
                      onOpenArtist?.(getPrimaryArtistName(currentTrack.artist));
                    }}
                    title={`Open artist page for ${getPrimaryArtistName(currentTrack.artist)}`}
                    aria-label={`Open artist ${getPrimaryArtistName(currentTrack.artist)}`}
                    className="shrink-0 rounded-full cursor-pointer hover:opacity-90 transition-opacity"
                  >
                    <ArtistAvatar
                      artist={currentTrack.artist}
                      className="w-5 h-5 rounded-full shrink-0"
                      monochrome={monochromeArtwork}
                    />
                  </button>
                  <div className="flex-1 min-w-0">
                    <MarqueeText
                      text={currentTrack.artist}
                      className="text-sm text-white/75"
                    >
                      <ArtistLinks
                        artist={currentTrack.artist}
                        beforeOpenArtist={onClose}
                        onOpenArtist={onOpenArtist}
                        className="text-sm text-white/75"
                        linkClassName="hover:text-white hover:underline cursor-pointer transition-colors"
                      />
                    </MarqueeText>
                  </div>
                </div>
              </div>

              <div className="flex items-center gap-2 shrink-0">
                {(() => {
                  const isFullyDownloaded = isTrackFullyDownloaded(downloadEntry);
                  const isDownloading = Boolean(
                    downloadEntry &&
                      !isFullyDownloaded &&
                      (downloadEntry.cachingAudio ||
                        downloadEntry.cachingArtwork ||
                        downloadEntry.cachingLyrics ||
                        downloadEntry.cacheStatus === 'encrypting')
                  );
                  return (
                    <button
                      type="button"
                      onClick={() => {
                        if (!isDownloading) {
                          onDownloadTrack?.(currentTrack);
                        }
                      }}
                      title={
                        isDownloading
                          ? 'Downloading track, artwork & lyrics...'
                          : isFullyDownloaded
                            ? 'Downloaded offline (track, artwork & lyrics)'
                            : 'Download track, artwork & lyrics to cache'
                      }
                      aria-label={
                        isDownloading
                          ? 'Downloading track'
                          : isFullyDownloaded
                            ? 'Downloaded offline'
                            : 'Download track for offline'
                      }
                      className={`w-10 h-10 rounded-lg flex items-center justify-center shrink-0 transition-colors cursor-pointer ${
                        isFullyDownloaded
                          ? 'bg-emerald-500/20 text-emerald-300 hover:bg-emerald-500/30'
                          : isDownloading
                            ? 'bg-white/20 text-white'
                            : 'bg-white/10 text-white/80 hover:bg-white/20 hover:text-white'
                      }`}
                    >
                      {isDownloading ? (
                        <RefreshCw className="w-4 h-4 animate-spin" />
                      ) : isFullyDownloaded ? (
                        <Check className="w-4 h-4" />
                      ) : (
                        <Download className="w-4 h-4" />
                      )}
                    </button>
                  );
                })()}

                <button
                  type="button"
                  onClick={() => onToggleLike(currentTrack)}
                  title={isLiked ? 'Remove from Liked songs' : 'Add to Liked songs'}
                  aria-label={isLiked ? 'Remove from Liked songs' : 'Add to Liked songs'}
                  className={`w-10 h-10 rounded-lg flex items-center justify-center shrink-0 transition-colors cursor-pointer ${
                    isLiked
                      ? 'bg-white/20 text-white hover:bg-white/30'
                      : 'bg-white/10 text-white/80 hover:bg-white/20 hover:text-white'
                  }`}
                >
                  <Heart className="w-4 h-4" fill={isLiked ? 'currentColor' : 'none'} />
                </button>
              </div>
            </div>

            {/* Dot-Free Progress Seek Bar */}
            <div className="w-full mt-4">
              <div
                ref={seekTrackRef}
                role="slider"
                tabIndex={0}
                aria-label="Seek track position"
                aria-valuemin={0}
                aria-valuemax={Math.round(safeDuration)}
                aria-valuenow={Math.round(currentTime)}
                onKeyDown={(e) => {
                  if (e.key === 'ArrowRight') {
                    e.preventDefault();
                    onSeek(Math.min(safeDuration, currentTime + 5));
                  } else if (e.key === 'ArrowLeft') {
                    e.preventDefault();
                    onSeek(Math.max(0, currentTime - 5));
                  }
                }}
                onPointerDown={(e) => {
                  draggingSeekRef.current = true;
                  e.currentTarget.setPointerCapture(e.pointerId);
                  updateSeekFromClientX(e.clientX);
                }}
                onPointerMove={(e) => {
                  if (draggingSeekRef.current) updateSeekFromClientX(e.clientX);
                }}
                onPointerUp={(e) => {
                  draggingSeekRef.current = false;
                  e.currentTarget.releasePointerCapture(e.pointerId);
                }}
                className="w-full h-4 flex items-center cursor-pointer focus-visible:outline-none"
              >
                <div className="w-full h-1.5 bg-white/20 rounded-full overflow-hidden">
                  <div
                    className="h-full bg-white transition-[width] duration-75"
                    style={{ width: `${Math.round(progressRatio * 1000) / 10}%` }}
                  />
                </div>
              </div>

              <div className="flex items-center justify-between font-mono text-xs text-white/75 tabular-nums mt-0.5">
                <span>{formatTime(currentTime)}</span>
                <span>{formatTime(duration)}</span>
              </div>
            </div>

            {/* Transport Row */}
            <div className="flex items-center justify-center gap-6 mt-4">
              <button
                type="button"
                onClick={onToggleShuffle}
                aria-label="Toggle shuffle"
                className={`w-8 h-8 rounded flex items-center justify-center cursor-pointer transition-colors ${
                  shuffle ? 'text-white' : 'text-white/60 hover:text-white'
                }`}
              >
                <Shuffle className="w-4 h-4" />
              </button>

              <button
                type="button"
                onClick={onPrev}
                aria-label="Previous track"
                className="w-9 h-9 rounded flex items-center justify-center text-white/90 hover:text-white cursor-pointer transition-colors"
              >
                <SkipBack className="w-5 h-5" fill="currentColor" />
              </button>

              <button
                type="button"
                onClick={onTogglePlay}
                aria-label={isPlaying ? 'Pause' : 'Play'}
                className="w-12 h-12 rounded-full flex items-center justify-center text-white hover:scale-105 active:scale-95 transition-transform cursor-pointer"
              >
                {isBuffering ? (
                  <span className="w-6 h-6 border-2 border-white border-t-transparent rounded-full animate-spin" />
                ) : isPlaying ? (
                  <Pause className="w-8 h-8" fill="currentColor" />
                ) : (
                  <Play className="w-8 h-8 ml-0.5" fill="currentColor" />
                )}
              </button>

              <button
                type="button"
                onClick={onNext}
                aria-label="Next track"
                className="w-9 h-9 rounded flex items-center justify-center text-white/90 hover:text-white cursor-pointer transition-colors"
              >
                <SkipForward className="w-5 h-5" fill="currentColor" />
              </button>

              <button
                type="button"
                onClick={onCycleRepeat}
                aria-label="Cycle repeat mode"
                className={`w-8 h-8 rounded flex items-center justify-center cursor-pointer transition-colors ${
                  repeat !== 'off' ? 'text-white' : 'text-white/60 hover:text-white'
                }`}
              >
                {repeat === 'one' ? <Repeat1 className="w-4 h-4" /> : <Repeat className="w-4 h-4" />}
              </button>
            </div>

            {/* Volume Bar */}
            <div className="flex items-center justify-center gap-3 mt-4 w-full max-w-[240px]">
              <button
                type="button"
                onClick={() => onVolume(volume > 0 ? 0 : 0.8)}
                aria-label={volume === 0 ? 'Unmute' : 'Mute'}
                className="text-white/80 hover:text-white cursor-pointer shrink-0"
              >
                {volume === 0 ? <VolumeX className="w-4 h-4" /> : <Volume2 className="w-4 h-4" />}
              </button>

              <div
                ref={volumeTrackRef}
                role="slider"
                tabIndex={0}
                aria-label="Volume"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={Math.round(volume * 100)}
                onKeyDown={(e) => {
                  if (e.key === 'ArrowRight' || e.key === 'ArrowUp') {
                    e.preventDefault();
                    onVolume(Math.min(1, volume + 0.05));
                  } else if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') {
                    e.preventDefault();
                    onVolume(Math.max(0, volume - 0.05));
                  }
                }}
                onPointerDown={(e) => {
                  draggingVolRef.current = true;
                  e.currentTarget.setPointerCapture(e.pointerId);
                  updateVolumeFromClientX(e.clientX);
                }}
                onPointerMove={(e) => {
                  if (draggingVolRef.current) updateVolumeFromClientX(e.clientX);
                }}
                onPointerUp={(e) => {
                  draggingVolRef.current = false;
                  e.currentTarget.releasePointerCapture(e.pointerId);
                }}
                className="flex-1 h-4 flex items-center cursor-pointer focus-visible:outline-none"
              >
                <div className="w-full h-1.5 bg-white/20 rounded-full overflow-hidden">
                  <div
                    className="h-full bg-white transition-[width] duration-75"
                    style={{ width: `${Math.round(volume * 100)}%` }}
                  />
                </div>
              </div>
            </div>
          </div>
        </div>

        {/* Right Column: Live Synced Lyrics (Centered in Right Side) */}
        <div className="flex items-center justify-center w-full h-full min-h-0">
          <div
            ref={lyricsScrollRef}
            onWheel={() => {
              if (!programmaticScrollRef.current) setAutoFollow(false);
            }}
            onTouchMove={() => {
              if (!programmaticScrollRef.current) setAutoFollow(false);
            }}
            style={{
              WebkitMaskImage:
                'linear-gradient(to bottom, transparent 0%, black 12%, black 88%, transparent 100%)',
              maskImage:
                'linear-gradient(to bottom, transparent 0%, black 12%, black 88%, transparent 100%)',
            }}
            className="w-full max-w-lg max-h-[74vh] overflow-y-auto overflow-x-hidden overscroll-none no-scrollbar px-4 py-12 flex flex-col items-center gap-6 text-center select-text mx-auto"
          >
            {lyricsLoading && candidates.length === 0 ? (
              <div className="w-full flex flex-col items-center gap-5 my-auto">
                {Array.from({ length: 7 }).map((_, idx) => (
                  <div
                    key={idx}
                    className="h-8 rounded-lg bg-white/10 animate-pulse mx-auto"
                    style={{ width: `${58 + ((idx * 13) % 34)}%` }}
                  />
                ))}
              </div>
            ) : parsedSyncedLines.length > 0 ? (
              <div className="w-full flex flex-col items-center gap-6 my-auto py-16">
                {parsedSyncedLines.map((line, idx) => {
                  const isActive = idx === activeLineIndex;
                  const isPast = activeLineIndex >= 0 && idx < activeLineIndex;
                  const displayText = line.text || '♪';

                  return (
                    <button
                      key={line.id}
                      ref={(el) => {
                        lineRefs.current[line.id] = el;
                      }}
                      type="button"
                      onClick={() => {
                        setAutoFollow(true);
                        onSeek(Math.max(0, line.time - offsetSeconds));
                      }}
                      className={`w-full text-center text-2xl lg:text-[28px] font-bold leading-[1.3] tracking-tight transition-all duration-200 cursor-pointer ${
                        isActive
                          ? 'text-white opacity-100 scale-[1.02]'
                          : isPast
                            ? 'text-white/40 hover:text-white/75'
                            : 'text-white/45 hover:text-white/80'
                      }`}
                      style={{ fontFamily: 'var(--font-display)' }}
                    >
                      {displayText}
                    </button>
                  );
                })}
              </div>
            ) : plainLines.length > 0 ? (
              <div className="w-full flex flex-col items-center gap-5 my-auto py-10">
                {plainLines.map((line, idx) => (
                  <p
                    key={idx}
                    className="w-full text-center text-2xl lg:text-[26px] font-bold leading-[1.35] tracking-tight text-white/75"
                    style={{ fontFamily: 'var(--font-display)' }}
                  >
                    {line.trim() || '♪'}
                  </p>
                ))}
              </div>
            ) : (
              <div className="my-auto flex flex-col items-center text-center gap-3 text-white/65 mx-auto">
                <Music2 className="w-8 h-8 text-white/50" />
                <p
                  className="text-xl font-semibold text-white text-center"
                  style={{ fontFamily: 'var(--font-display)' }}
                >
                  {lyricsError || 'No synced lyrics found for this track'}
                </p>
                <p className="text-sm text-white/60 max-w-md text-center">
                  {isOffline
                    ? 'Lyrics were not cached locally for this track yet.'
                    : 'Try searching manually with the song title in the top action bar.'}
                </p>
                {!isOffline && (
                  <button
                    type="button"
                    onClick={() => setProviderMenuOpen(true)}
                    className="h-9 px-4 rounded-lg bg-white/15 hover:bg-white/25 text-xs font-medium text-white cursor-pointer"
                  >
                    Switch Provider / Retry
                  </button>
                )}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
