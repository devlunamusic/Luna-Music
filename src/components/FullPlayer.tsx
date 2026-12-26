import {
  AlignCenter,
  AlignJustify,
  AlignLeft,
  AlignRight,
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
import { AnimatePresence, MotionConfig, motion } from 'motion/react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { PlaybackOrigin } from '../hooks/useAudioPlayer';
import {
  deriveArtworkCacheKey,
  getArtworkFromMemory,
  loadCachedTrackLyrics,
  readCachedArtworkUrl,
  saveCachedTrackLyrics,
} from '../lib/vaultBridge';
import { getLyrics, romanizeLyricsLines } from '../lib/apiClient';
import {
  getCachedRomanizedLines,
  hasNonLatinScript,
  loadRomanizePreference,
  romanizeLineLocally,
  saveCachedRomanizedLines,
  saveRomanizePreference,
} from '../utils/romanizeLyrics';
import {
  closeAppWindow,
  minimizeAppWindow,
  toggleMaximizeAppWindow,
} from '../lib/windowControls';
import {
  isTrackFullyDownloaded,
  type LikedTrackEntry,
  type LyricsCandidate,
  type LyricsFontId,
  type LyricsFontSizeId,
  type LyricsProviderId,
  type Track,
} from '../types/music';
import {
  extractYouTubeIdFromThumbnail,
  formatTime,
  unwrapImageProxyUrl,
  upgradeThumbnailUrl,
} from '../utils/format';
import {
  getLyricsFontOption,
  getLyricsFontSizeOption,
} from '../utils/lyricsStyle';
import { ArtworkImage } from './ArtworkImage';
import { ArtistAvatar } from './ArtistAvatar';
import { ArtistLinks, getPrimaryArtistName } from './ArtistLinks';
import { MarqueeText } from './MarqueeText';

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
  lyricsProvider?: LyricsProviderId;
  autoScrollLyrics?: boolean;
  lyricsFont?: LyricsFontId;
  lyricsFontSize?: LyricsFontSizeId;
  onChangeLyricsProvider?: (provider: LyricsProviderId) => void;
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

type LyricsAlignment = 'center' | 'left' | 'right' | 'justify';

const LYRICS_ALIGN_KEY = 'luna_lyrics_align_v1';
const LYRICS_ALIGN_ORDER: LyricsAlignment[] = ['center', 'left', 'right', 'justify'];
const LYRICS_ALIGN_LABELS: Record<LyricsAlignment, string> = {
  center: 'Center',
  left: 'Left',
  right: 'Right',
  justify: 'Justify',
};
const LYRICS_ALIGN_CLASSES: Record<
  LyricsAlignment,
  { container: string; text: string; origin: string; dots: string }
> = {
  center: {
    container: 'items-center text-center',
    text: 'text-center',
    origin: 'origin-center',
    dots: 'justify-center',
  },
  left: {
    container: 'items-start text-left',
    text: 'text-left',
    origin: 'origin-left',
    dots: 'justify-start',
  },
  right: {
    container: 'items-end text-right',
    text: 'text-right',
    origin: 'origin-right',
    dots: 'justify-end',
  },
  justify: {
    container: 'items-stretch text-justify',
    text: 'text-justify',
    origin: 'origin-center',
    dots: 'justify-start',
  },
};

function loadLyricsAlignment(): LyricsAlignment {
  try {
    const saved = localStorage.getItem(LYRICS_ALIGN_KEY);
    if (saved && (LYRICS_ALIGN_ORDER as string[]).includes(saved)) {
      return saved as LyricsAlignment;
    }
  } catch {
    // ignore storage errors
  }
  return 'center';
}

function LyricsAlignIcon({ alignment }: { alignment: LyricsAlignment }) {
  if (alignment === 'left') return <AlignLeft className="w-3.5 h-3.5" />;
  if (alignment === 'right') return <AlignRight className="w-3.5 h-3.5" />;
  if (alignment === 'justify') return <AlignJustify className="w-3.5 h-3.5" />;
  return <AlignCenter className="w-3.5 h-3.5" />;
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
  lyricsProvider = 'lrclib',
  autoScrollLyrics = true,
  lyricsFont = 'outfit',
  lyricsFontSize = 'medium',
  onChangeLyricsProvider,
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
  const lyricsFontOpt = getLyricsFontOption(lyricsFont);
  const lyricsSizeOpt = getLyricsFontSizeOption(lyricsFontSize);
  const [lyricsError, setLyricsError] = useState<string | null>(null);
  const [activeProviderLabel, setActiveProviderLabel] = useState<string>(
    lyricsProvider === 'musixmatch' ? 'Musixmatch' : 'LRCLIB'
  );
  const [candidates, setCandidates] = useState<LyricsCandidate[]>([]);
  const [selectedCandidateId, setSelectedCandidateId] = useState<number | null>(null);
  const [offsetByTrack, setOffsetByTrack] = useState<Record<string, number>>({});
  const [ambientCachedSrc, setAmbientCachedSrc] = useState<string>('');
  const [ambientCandidateIdx, setAmbientCandidateIdx] = useState(0);
  const ambientCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const [romanizeEnabled, setRomanizeEnabled] = useState<boolean>(() => loadRomanizePreference());
  const [romanizedCacheEntry, setRomanizedCacheEntry] = useState<{
    trackId: string;
    lines: string[];
  } | null>(null);
  const [romanizing, setRomanizing] = useState(false);
  const [lyricsAlignment, setLyricsAlignment] = useState<LyricsAlignment>(() =>
    loadLyricsAlignment()
  );

  const cycleLyricsAlignment = useCallback(() => {
    setLyricsAlignment((prev) => {
      const next = LYRICS_ALIGN_ORDER[(LYRICS_ALIGN_ORDER.indexOf(prev) + 1) % LYRICS_ALIGN_ORDER.length];
      try {
        localStorage.setItem(LYRICS_ALIGN_KEY, next);
      } catch {
        // ignore storage errors
      }
      window.dispatchEvent(new CustomEvent('luna:lyrics-align-change', { detail: next }));
      return next;
    });
  }, []);

  useEffect(() => {
    const onAlignChange = (e: Event) => {
      const detail = (e as CustomEvent<string>).detail;
      if (detail && (LYRICS_ALIGN_ORDER as string[]).includes(detail)) {
        setLyricsAlignment(detail as LyricsAlignment);
      }
    };
    window.addEventListener('luna:lyrics-align-change', onAlignChange);
    return () => window.removeEventListener('luna:lyrics-align-change', onAlignChange);
  }, []);

  const alignCfg = LYRICS_ALIGN_CLASSES[lyricsAlignment];

  const lyricsScrollRef = useRef<HTMLDivElement | null>(null);
  const lineRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const scrollAnimRafRef = useRef<number | null>(null);

  const seekTrackRef = useRef<HTMLDivElement | null>(null);
  const draggingSeekRef = useRef(false);
  const scrubTimeRef = useRef<number | null>(null);
  const [scrubTime, setScrubTime] = useState<number | null>(null);
  const volumeTrackRef = useRef<HTMLDivElement | null>(null);
  const draggingVolRef = useRef(false);

  const safeDuration = duration > 0 ? duration : currentTrack?.durationSeconds || 1;
  const displayedTime = scrubTime ?? currentTime;
  const progressRatio = Math.max(0, Math.min(1, displayedTime / safeDuration));

  const currentTrackId = currentTrack?.id || '';

  useEffect(() => {
    draggingSeekRef.current = false;
    scrubTimeRef.current = null;
    setScrubTime(null);
  }, [currentTrackId]);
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

  const sourceLyricLines = useMemo(() => {
    if (parsedSyncedLines.length > 0) return parsedSyncedLines.map((l) => l.text);
    return plainLines;
  }, [parsedSyncedLines, plainLines]);

  const hasNonLatinLyrics = useMemo(
    () => hasNonLatinScript(sourceLyricLines),
    [sourceLyricLines]
  );

  const displayedLyricLines = useMemo(() => {
    if (!romanizeEnabled || !hasNonLatinLyrics) return sourceLyricLines;
    if (
      romanizedCacheEntry &&
      romanizedCacheEntry.trackId === currentTrackId &&
      romanizedCacheEntry.lines.length === sourceLyricLines.length
    ) {
      return romanizedCacheEntry.lines;
    }
    return sourceLyricLines.map(romanizeLineLocally);
  }, [currentTrackId, hasNonLatinLyrics, romanizeEnabled, romanizedCacheEntry, sourceLyricLines]);

  useEffect(() => {
    if (!isOpen || !romanizeEnabled || !hasNonLatinLyrics || !currentTrackId || sourceLyricLines.length === 0) {
      setRomanizing(false);
      return;
    }
    const cached = getCachedRomanizedLines(currentTrackId, sourceLyricLines);
    if (cached) {
      setRomanizedCacheEntry({ trackId: currentTrackId, lines: cached });
      setRomanizing(false);
      return;
    }
    if (isOffline) {
      setRomanizing(false);
      return;
    }

    const controller = new AbortController();
    setRomanizing(true);
    const hint = currentTrack ? `${currentTrack.title} - ${currentTrack.artist}` : '';
    void romanizeLyricsLines(sourceLyricLines, hint, controller.signal)
      .then((res) => {
        if (controller.signal.aborted || !res) return;
        saveCachedRomanizedLines(currentTrackId, sourceLyricLines, res);
        setRomanizedCacheEntry({ trackId: currentTrackId, lines: res });
      })
      .finally(() => {
        if (!controller.signal.aborted) setRomanizing(false);
      });

    return () => controller.abort();
  }, [currentTrack, currentTrackId, hasNonLatinLyrics, isOffline, isOpen, romanizeEnabled, sourceLyricLines]);

  const activeLineIndex = useMemo(() => {
    if (parsedSyncedLines.length === 0) return -1;
    const adjustedTime = currentTime + offsetSeconds;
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

  const firstSyncedLineTime = parsedSyncedLines[0]?.time ?? 0;
  const adjustedLyricTime = Math.max(0, currentTime + offsetSeconds);
  const showIntroDots =
    parsedSyncedLines.length > 0 && activeLineIndex < 0 && firstSyncedLineTime > 0.5;
  const introProgress =
    firstSyncedLineTime > 0
      ? Math.max(0, Math.min(1, adjustedLyricTime / firstSyncedLineTime))
      : 1;

  const fetchLyricsForTrack = useCallback(
    async (track: Track) => {
      setLyricsLoading(true);
      setLyricsError(null);
      setActiveProviderLabel(lyricsProvider === 'musixmatch' ? 'Musixmatch' : 'LRCLIB');

      if (isOffline) {
        try {
          const cached = await loadCachedTrackLyrics(track.id, lyricsProvider);
          if (cached && (cached.candidate.syncedLyrics || cached.candidate.plainLyrics)) {
            setActiveProviderLabel(cached.provider === 'musixmatch' ? 'Musixmatch' : 'LRCLIB');
            setCandidates([cached.candidate]);
            setSelectedCandidateId(cached.candidate.id);
          }
        } catch {
          // ignore cache read miss
        }
        setLyricsLoading(false);
        return;
      }

      try {
        const params = new URLSearchParams({
          title: track.title,
          artist: track.artist,
          videoId: track.id,
          duration: String(Math.round(track.durationSeconds || duration || 0)),
          provider: lyricsProvider,
        });
        if (track.album) params.set('album', track.album);

        const data = await getLyrics(params);
        const resolvedProv: LyricsProviderId =
          String(data.provider || '').toLowerCase() === 'musixmatch' ? 'musixmatch' : 'lrclib';
        setActiveProviderLabel(resolvedProv === 'musixmatch' ? 'Musixmatch' : 'LRCLIB');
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
          void saveCachedTrackLyrics(track.id, resolvedProv, candidate);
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
    const unwrapped = thumb ? unwrapImageProxyUrl(thumb) : '';
    const isYtImg = Boolean(
      unwrapped && (unwrapped.includes('ytimg.com/vi/') || unwrapped.includes('ytimg.com/vi_webp/'))
    );
    const ytId =
      extractYouTubeIdFromThumbnail(unwrapped) ||
      (trackId && /^[a-zA-Z0-9_-]{11}$/.test(trackId) ? trackId : null);

    if (unwrapped && !isYtImg) {
      pushUnique(upgradeThumbnailUrl(unwrapped, trackId, 'small'));
      pushUnique(unwrapped);
    }
    if (ytId) {
      pushUnique(`https://i.ytimg.com/vi/${ytId}/mqdefault.jpg`);
      pushUnique(`https://i.ytimg.com/vi/${ytId}/hqdefault.jpg`);
    }
    if (unwrapped && isYtImg) {
      pushUnique(upgradeThumbnailUrl(unwrapped, trackId, 'small'));
      pushUnique(unwrapped);
    }
    return out;
  }, [ambientCachedSrc, currentTrack?.id, currentTrack?.thumbnail]);

  const activeAmbientSrc = ambientCandidates[ambientCandidateIdx] || '';

  useEffect(() => {
    setAmbientCandidateIdx(0);
    if (!isOffline) {
      setAmbientCachedSrc('');
      return;
    }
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
  }, [currentTrack?.id, currentTrack?.thumbnail, isOffline]);

  useEffect(() => {
    if (!isOpen || !currentTrack) return;
    setCandidates([]);
    setSelectedCandidateId(null);
    void fetchLyricsForTrack(currentTrack);
  }, [currentTrack?.id, isOpen, isOffline, lyricsProvider]); // eslint-disable-line react-hooks/exhaustive-deps

  const scrollToLine = useCallback((lineId: string, smooth = true, lineIndex = 3) => {
    const container = lyricsScrollRef.current;
    const el = lineRefs.current[lineId];
    if (!container || !el) return;

    if (scrollAnimRafRef.current != null) {
      cancelAnimationFrame(scrollAnimRafRef.current);
      scrollAnimRafRef.current = null;
    }

    const startScrollTop = container.scrollTop;
    let elOffsetTop = 0;
    let node: HTMLElement | null = el;
    while (node && node !== container) {
      elOffsetTop += node.offsetTop;
      node = node.offsetParent as HTMLElement | null;
    }
    if (node !== container) {
      const containerRect = container.getBoundingClientRect();
      const elRect = el.getBoundingClientRect();
      elOffsetTop = elRect.top - containerRect.top + startScrollTop;
    }
    const centerOffsetTop = container.clientHeight / 2 - el.offsetHeight / 2;
    const innerWrapper = el.parentElement?.parentElement;
    const containerPadTop = parseFloat(getComputedStyle(container).paddingTop) || 0;
    const innerPadTop = innerWrapper ? parseFloat(getComputedStyle(innerWrapper).paddingTop) || 0 : 0;
    const topAnchor = containerPadTop + innerPadTop;
    const clampedIdx = Math.max(0, lineIndex);
    const anchorOffsetTop =
      clampedIdx >= 3 || centerOffsetTop <= topAnchor
        ? centerOffsetTop
        : topAnchor + ((centerOffsetTop - topAnchor) * clampedIdx) / 3;
    const targetScrollTop = Math.max(0, elOffsetTop - anchorOffsetTop);

    if (!smooth) {
      container.scrollTop = targetScrollTop;
      return;
    }

    const distance = targetScrollTop - startScrollTop;
    if (Math.abs(distance) < 1) {
      container.scrollTop = targetScrollTop;
      return;
    }

    const durationMs = 480;
    const startTime = performance.now();
    const easeOutQuart = (t: number) => 1 - Math.pow(1 - t, 4);

    const step = (now: number) => {
      const elapsed = now - startTime;
      const progress = Math.min(1, elapsed / durationMs);
      container.scrollTop = startScrollTop + distance * easeOutQuart(progress);
      if (progress < 1) {
        scrollAnimRafRef.current = requestAnimationFrame(step);
      } else {
        scrollAnimRafRef.current = null;
      }
    };

    scrollAnimRafRef.current = requestAnimationFrame(step);
  }, []);

  useEffect(() => {
    return () => {
      if (scrollAnimRafRef.current != null) {
        cancelAnimationFrame(scrollAnimRafRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!isOpen || !autoScrollLyrics) return;
    if (activeLineIndex <= 0) {
      if (scrollAnimRafRef.current != null) {
        cancelAnimationFrame(scrollAnimRafRef.current);
        scrollAnimRafRef.current = null;
      }
      const container = lyricsScrollRef.current;
      if (container) container.scrollTo({ top: 0, behavior: 'smooth' });
      return;
    }
    const line = parsedSyncedLines[activeLineIndex];
    if (!line) return;
    scrollToLine(line.id, true, activeLineIndex);
  }, [activeLineIndex, autoScrollLyrics, isOpen, parsedSyncedLines, scrollToLine]);

  useEffect(() => {
    if (!isOpen || !autoScrollLyrics || parsedSyncedLines.length === 0) return;
    if (activeLineIndex <= 0) {
      const container = lyricsScrollRef.current;
      if (container) container.scrollTop = 0;
      return;
    }
    const line = parsedSyncedLines[activeLineIndex];
    if (line) {
      const timer = window.setTimeout(() => {
        scrollToLine(line.id, false, activeLineIndex);
      }, 100);
      return () => clearTimeout(timer);
    }
  }, [autoScrollLyrics, parsedSyncedLines, isOpen, scrollToLine]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!isOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isOpen, onClose]);

  const adjustOffset = (delta: number) => {
    if (!currentTrack) return;
    setOffsetByTrack((prev) => ({
      ...prev,
      [currentTrack.id]: Math.round(((prev[currentTrack.id] || 0) + delta) * 10) / 10,
    }));
  };

  const resetOffset = () => {
    if (!currentTrack) return;
    setOffsetByTrack((prev) => ({ ...prev, [currentTrack.id]: 0 }));
  };

  const calcSeekFromClientX = (clientX: number): number | null => {
    const el = seekTrackRef.current;
    if (!el || safeDuration <= 0) return null;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0) return null;
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    const maxTarget = safeDuration > 0.35 ? safeDuration - 0.15 : safeDuration;
    return Math.max(0, Math.min(maxTarget, ratio * safeDuration));
  };

  const updateVolumeFromClientX = (clientX: number) => {
    const el = volumeTrackRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0) return;
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    onVolume(ratio);
  };

  const showPlayer = Boolean(isOpen && currentTrack);

  return (
    <MotionConfig reducedMotion="user">
      <AnimatePresence>
        {showPlayer && (
          <motion.div
            key="fullplayer-backdrop"
            aria-hidden="true"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0, transition: { duration: 0.26, ease: 'easeOut' } }}
            transition={{ duration: 0.32, ease: 'easeOut' }}
            className="fixed inset-0 z-[49] bg-black/70 pointer-events-none"
          />
        )}
        {showPlayer && currentTrack && (
          <motion.div
            key="fullplayer-overlay"
            initial={{ y: '100%', opacity: 0.72 }}
            animate={{ y: '0%', opacity: 1 }}
            exit={{
              y: '100%',
              opacity: 0.55,
              transition: { duration: 0.3, ease: [0.32, 0.72, 0, 1] },
            }}
            transition={{ duration: 0.38, ease: [0.22, 1, 0.36, 1] }}
            role="dialog"
            aria-modal="true"
            aria-label={`Now Playing ${currentTrack.title}`}
            className="luna-immersive-dark fixed inset-0 z-50 bg-[#14110E] text-white flex flex-col overflow-hidden select-none shadow-[0_-24px_64px_rgba(0,0,0,0.85)]"
          >
      {/* Dynamic Artwork-Derived Ambient Background (tiny 24x24 upscaled canvas eliminates heavy GPU blur passes) */}
      <div aria-hidden="true" className="absolute inset-0 pointer-events-none overflow-hidden">
        <canvas
          ref={ambientCanvasRef}
          width={24}
          height={24}
          className={`w-full h-full object-cover opacity-80 ${
            monochromeArtwork ? 'grayscale' : 'saturate-150'
          }`}
        />
        {activeAmbientSrc && (
          <img
            key={`${currentTrack.id}-${ambientCandidateIdx}`}
            src={activeAmbientSrc}
            alt=""
            decoding="async"
            referrerPolicy="no-referrer"
            onError={() => {
              if (!ambientCachedSrc) {
                setAmbientCandidateIdx((prev) => prev + 1);
              }
            }}
            onLoad={(e) => {
              const img = e.currentTarget;
              if (
                !ambientCachedSrc &&
                activeAmbientSrc.includes('ytimg.com/vi/') &&
                img.naturalWidth === 120 &&
                img.naturalHeight === 90
              ) {
                setAmbientCandidateIdx((prev) => prev + 1);
                return;
              }
              const canvas = ambientCanvasRef.current;
              const ctx = canvas?.getContext('2d');
              if (canvas && ctx) {
                try {
                  ctx.imageSmoothingEnabled = true;
                  ctx.imageSmoothingQuality = 'high';
                  ctx.clearRect(0, 0, 24, 24);
                  ctx.drawImage(img, 0, 0, 24, 24);
                } catch {
                  // ignore canvas draw errors
                }
              }
            }}
            className="hidden"
          />
        )}
        <div className="absolute inset-0 bg-gradient-to-br from-black/30 via-[#16120E]/40 to-black/65" />
      </div>

      {/* Upper Action Bar */}
      <header className="relative z-20 h-14 px-4 flex items-center justify-between shrink-0">
        {/* Top-Left Collapse Button */}
        <button
          type="button"
          onClick={onClose}
          title="Collapse to Miniplayer"
          aria-label="Collapse full player"
          className="w-8 h-8 rounded-lg bg-black/25 hover:bg-black/45 flex items-center justify-center text-white/90 hover:text-white transition-all cursor-pointer"
        >
          <ChevronDown className="w-4 h-4" />
        </button>

        {/* Top-Center Lyrics Provider & Offset Bar */}
        <div className="relative">
          <div className="h-9 px-3.5 rounded-xl bg-black/60 border border-white/15 flex items-center gap-2.5 text-xs text-white/90 shadow-lg">
            <span className="flex items-center gap-1.5 font-medium text-white whitespace-nowrap">
              <button
                type="button"
                onClick={cycleLyricsAlignment}
                title={`Lyrics alignment: ${LYRICS_ALIGN_LABELS[lyricsAlignment]} (click to change)`}
                aria-label={`Lyrics alignment: ${LYRICS_ALIGN_LABELS[lyricsAlignment]}. Click to change`}
                className="w-6 h-6 rounded flex items-center justify-center cursor-pointer transition-colors text-white/85 hover:text-white hover:bg-white/10"
              >
                <LyricsAlignIcon alignment={lyricsAlignment} />
              </button>
              {onChangeLyricsProvider ? (
                <button
                  type="button"
                  onClick={() =>
                    onChangeLyricsProvider(lyricsProvider === 'lrclib' ? 'musixmatch' : 'lrclib')
                  }
                  title={`Lyrics Provider: ${activeProviderLabel} (click to switch between LRCLIB and Musixmatch)`}
                  className="hover:text-white/80 transition-colors cursor-pointer"
                >
                  {activeProviderLabel}
                </button>
              ) : (
                <span title={`Lyrics Provider: ${activeProviderLabel}`}>{activeProviderLabel}</span>
              )}
            </span>

            <button
              type="button"
              onClick={() => {
                if (currentTrack) {
                  void fetchLyricsForTrack(currentTrack);
                }
                const line = parsedSyncedLines[activeLineIndex];
                if (line) {
                  scrollToLine(line.id, true);
                }
              }}
              title="Refresh & sync lyrics"
              aria-label="Refresh lyrics"
              className="w-6 h-6 rounded flex items-center justify-center cursor-pointer transition-colors text-white/75 hover:text-white"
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

            {hasNonLatinLyrics && (
              <>
                <span className="w-px h-3.5 bg-white/15" aria-hidden="true" />
                <button
                  type="button"
                  onClick={() => {
                    setRomanizeEnabled((prev) => {
                      const next = !prev;
                      saveRomanizePreference(next);
                      return next;
                    });
                  }}
                  title={
                    romanizeEnabled
                      ? 'Show original script lyrics'
                      : 'Show English-letter pronunciation (romanized)'
                  }
                  aria-label="Toggle romanized lyrics"
                  aria-pressed={romanizeEnabled}
                  className={`h-6 px-2 rounded-md text-[11px] font-semibold tracking-tight transition-colors cursor-pointer whitespace-nowrap ${
                    romanizeEnabled
                      ? 'bg-white text-black'
                      : 'text-white/75 hover:text-white hover:bg-white/10'
                  } ${romanizing ? 'opacity-75 animate-pulse' : ''}`}
                >
                  Aa
                </button>
              </>
            )}
          </div>
        </div>

        {/* Top-Right Controls */}
        <div className="h-8 px-1 rounded-lg bg-black/25 border border-white/10 flex items-center gap-0.5">
          <button
            type="button"
            onClick={() => void minimizeAppWindow(onClose)}
            title="Minimize"
            aria-label="Minimize"
            className="w-7 h-6 rounded hover:bg-white/10 flex items-center justify-center text-white/75 hover:text-white cursor-pointer"
          >
            <Minus className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={() => void toggleMaximizeAppWindow()}
            title="Maximize"
            aria-label="Maximize"
            className="w-7 h-6 rounded hover:bg-white/10 flex items-center justify-center text-white/75 hover:text-white cursor-pointer"
          >
            <Square className="w-3 h-3" />
          </button>
          <button
            type="button"
            onClick={() => void closeAppWindow(onClose)}
            title="Close"
            aria-label="Close"
            className="w-7 h-6 rounded hover:bg-white/10 flex items-center justify-center text-white/75 hover:text-white cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      </header>

      {/* Main Split Two-Column Fullplayer Canvas */}
      <motion.div
        initial={{ opacity: 0, y: 18, scale: 0.985 }}
        animate={{ opacity: 1, y: 0, scale: 1 }}
        exit={{
          opacity: 0,
          y: 12,
          scale: 0.99,
          transition: { duration: 0.24, ease: [0.32, 0.72, 0, 1] },
        }}
        transition={{ duration: 0.38, ease: [0.22, 1, 0.36, 1] }}
        className="relative z-10 flex-1 min-h-0 max-w-6xl w-full mx-auto px-6 sm:px-10 lg:px-16 pb-8 grid grid-cols-1 md:grid-cols-2 gap-12 md:gap-x-[calc(3rem+5%)] lg:gap-20 lg:gap-x-[calc(5rem+5%)] items-center"
      >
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
                      className={`w-10 h-10 rounded-lg flex items-center justify-center shrink-0 transition-all cursor-pointer ${
                        isFullyDownloaded
                          ? 'bg-white/20 text-white hover:bg-white/30'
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
                  className={`w-10 h-10 rounded-lg flex items-center justify-center shrink-0 transition-all cursor-pointer ${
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
                aria-valuenow={Math.round(displayedTime)}
                onKeyDown={(e) => {
                  if (e.key === 'ArrowRight') {
                    e.preventDefault();
                    onSeek(Math.min(safeDuration > 0.35 ? safeDuration - 0.15 : safeDuration, currentTime + 5));
                  } else if (e.key === 'ArrowLeft') {
                    e.preventDefault();
                    onSeek(Math.max(0, currentTime - 5));
                  }
                }}
                onPointerDown={(e) => {
                  draggingSeekRef.current = true;
                  e.currentTarget.setPointerCapture(e.pointerId);
                  const target = calcSeekFromClientX(e.clientX);
                  if (target !== null) {
                    scrubTimeRef.current = target;
                    setScrubTime(target);
                  }
                }}
                onPointerMove={(e) => {
                  if (!draggingSeekRef.current) return;
                  const target = calcSeekFromClientX(e.clientX);
                  if (target !== null) {
                    scrubTimeRef.current = target;
                    setScrubTime(target);
                  }
                }}
                onPointerUp={(e) => {
                  if (!draggingSeekRef.current) return;
                  draggingSeekRef.current = false;
                  if (e.currentTarget.hasPointerCapture(e.pointerId)) {
                    e.currentTarget.releasePointerCapture(e.pointerId);
                  }
                  const target = calcSeekFromClientX(e.clientX) ?? scrubTimeRef.current;
                  scrubTimeRef.current = null;
                  setScrubTime(null);
                  if (target !== null) {
                    onSeek(target);
                  }
                }}
                onPointerCancel={(e) => {
                  draggingSeekRef.current = false;
                  scrubTimeRef.current = null;
                  setScrubTime(null);
                  if (e.currentTarget.hasPointerCapture(e.pointerId)) {
                    e.currentTarget.releasePointerCapture(e.pointerId);
                  }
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
                <span>{formatTime(displayedTime)}</span>
                <span>{formatTime(duration)}</span>
              </div>
            </div>

            {/* Transport Row */}
            <div className="flex items-center justify-center gap-6 mt-4 transition-all">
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
                className="w-12 h-12 rounded-full flex items-center justify-center text-white hover:scale-105 active:scale-95 transition-all cursor-pointer"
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
                className="w-7 h-7 flex items-center justify-center text-white/80 hover:text-white cursor-pointer shrink-0"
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
        <div className="flex items-center justify-center w-full h-full min-h-0 relative">
          <div
            ref={lyricsScrollRef}
            style={{
              WebkitMaskImage:
                'linear-gradient(to bottom, transparent 0%, black 5%, black 88%, transparent 100%)',
              maskImage:
                'linear-gradient(to bottom, transparent 0%, black 5%, black 88%, transparent 100%)',
            }}
            className={`relative w-full max-w-lg max-h-[min(464px,72vh)] lg:max-h-[min(504px,74vh)] overflow-y-auto overflow-x-hidden overscroll-none no-scrollbar px-4 py-3 flex flex-col ${alignCfg.container} gap-6 select-text mx-auto`}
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
              <div className={`relative w-full flex flex-col ${alignCfg.container} gap-6 pt-[min(132px,20vh)] pb-[min(220px,36vh)]`}>
                {firstSyncedLineTime > 0.5 && (
                  <button
                    type="button"
                    onClick={() => onSeek(0)}
                    aria-label="Song intro"
                    className={`w-full flex items-center gap-1.5 ${alignCfg.dots} transition-all duration-500 ease-[cubic-bezier(0.22,1,0.36,1)] ${
                      showIntroDots
                        ? 'max-h-8 opacity-100 py-0.5 cursor-pointer'
                        : 'max-h-0 opacity-0 -mb-6 py-0 overflow-hidden pointer-events-none'
                    }`}
                  >
                    {[0, 1, 2].map((dotIdx) => {
                      const dotFill = Math.max(0, Math.min(1, (introProgress - dotIdx / 3) * 3));
                      const isCurrentDot = isPlaying && dotFill > 0 && dotFill < 1;
                      const dotScale = dotFill > 0 && dotFill < 1 ? 1.12 : dotFill >= 1 ? 1 : 0.9;
                      const dotOpacity = 0.25 + dotFill * 0.75;
                      return (
                        <span
                          key={dotIdx}
                          className={`w-1.5 h-1.5 rounded-full bg-white transition-[opacity,transform] duration-300 ease-out ${
                            isCurrentDot ? 'animate-pulse' : ''
                          }`}
                          style={{
                            opacity: dotOpacity,
                            transform: `scale(${dotScale})`,
                          }}
                        />
                      );
                    })}
                  </button>
                )}
                <div className={`w-full flex flex-col ${alignCfg.container} gap-6`}>
                  {parsedSyncedLines.map((line, idx) => {
                    const isActive = idx === activeLineIndex;
                    const isJustPassed = activeLineIndex > 0 && idx === activeLineIndex - 1;
                    const isPast = activeLineIndex >= 0 && idx < activeLineIndex;
                    const displayText = displayedLyricLines[idx] || line.text || '♪';

                    return (
                      <button
                        key={line.id}
                        ref={(el) => {
                          lineRefs.current[line.id] = el;
                        }}
                        type="button"
                        onClick={() => {
                          onSeek(Math.max(0, line.time - offsetSeconds));
                        }}
                        className={`w-full ${alignCfg.text} ${alignCfg.origin} ${lyricsSizeOpt.syncedClass} font-bold leading-[1.3] tracking-tight transition-all duration-500 ease-[cubic-bezier(0.22,1,0.36,1)] cursor-pointer ${
                          isActive
                            ? 'text-white lyric-line-drag-active'
                            : isJustPassed
                              ? 'text-white/40 hover:text-white/75 lyric-line-drag-passed'
                              : isPast
                                ? 'text-white/40 opacity-38 scale-[0.98] hover:text-white/75'
                                : 'text-white/45 opacity-45 scale-[0.98] hover:text-white/80'
                        }`}
                        style={{ fontFamily: lyricsFontOpt.fontFamily }}
                      >
                        {displayText}
                      </button>
                    );
                  })}
                </div>
              </div>
            ) : plainLines.length > 0 ? (
              <div className={`w-full flex flex-col ${alignCfg.container} gap-5 my-auto py-4`}>
                {plainLines.map((line, idx) => (
                  <p
                    key={idx}
                    className={`w-full ${alignCfg.text} ${lyricsSizeOpt.plainClass} font-bold leading-[1.35] tracking-tight text-white/75`}
                    style={{ fontFamily: lyricsFontOpt.fontFamily }}
                  >
                    {((displayedLyricLines[idx] ?? line) || '').trim() || '♪'}
                  </p>
                ))}
              </div>
            ) : (
              <div className="my-auto flex flex-col items-center text-center gap-3 text-white/65 mx-auto">
                <Music2 className="w-8 h-8 text-white/50" />
                <p
                  className={`${lyricsSizeOpt.emptyClass} font-semibold text-white text-center`}
                  style={{ fontFamily: lyricsFontOpt.fontFamily }}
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
                    onClick={() => void fetchLyricsForTrack(currentTrack)}
                    className="h-9 px-4 rounded-lg bg-white/15 hover:bg-white/25 text-xs font-medium text-white cursor-pointer"
                  >
                    Retry Lyrics
                  </button>
                )}
              </div>
            )}
          </div>
        </div>
      </motion.div>
          </motion.div>
        )}
      </AnimatePresence>
    </MotionConfig>
  );
}
