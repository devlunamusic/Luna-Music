import {
  Check,
  Download,
  Heart,
  Lock,
  Moon,
  Pause,
  Play,
  RefreshCw,
  Repeat,
  Repeat1,
  Shuffle,
  SkipBack,
  SkipForward,
  SlidersHorizontal,
  Volume2,
  VolumeX,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import {
  EQ_BANDS_HZ,
  EQ_PRESETS,
  type EqPresetId,
  type PlaybackOrigin,
  type SleepTimerMode,
} from '../hooks/useAudioPlayer';
import {
  isTrackFullyDownloaded,
  type LikedTrackEntry,
  type Track,
} from '../types/music';
import { formatTime } from '../utils/format';
import { ArtworkImage } from './ArtworkImage';
import { ArtistAvatar } from './ArtistAvatar';
import { ArtistLinks, getPrimaryArtistName } from './ArtistLinks';
import { MarqueeText } from './MarqueeText';

interface PlayerBarProps {
  currentTrack: Track | null;
  isPlaying: boolean;
  isBuffering: boolean;
  currentTime: number;
  duration: number;
  volume: number;
  playbackRate: number;
  eqPreset: EqPresetId;
  eqGains: number[];
  playbackOrigin: PlaybackOrigin;
  shuffle: boolean;
  repeat: 'off' | 'all' | 'one';
  sleepTimerMode: SleepTimerMode;
  sleepTimerRemainingSec: number | null;
  isLiked: boolean;
  downloadEntry?: LikedTrackEntry | null;
  monochromeArtwork: boolean;
  allowFullplayer?: boolean;
  simplified?: boolean;
  queueOpen: boolean;
  nowPlayingOpen: boolean;
  onTogglePlay: () => void;
  onPrev: () => void;
  onNext: () => void;
  onSeek: (sec: number) => void;
  onVolume: (vol: number) => void;
  onSetPlaybackRate: (rate: number) => void;
  onApplyEqPreset: (preset: Exclude<EqPresetId, 'custom'>) => void;
  onSetEqBand: (bandIdx: number, gainDb: number) => void;
  onToggleShuffle: () => void;
  onCycleRepeat: () => void;
  onSetSleepTimerMinutes: (minutes: number | null) => void;
  onSetSleepTimerEndOfTrack: () => void;
  onClearSleepTimer: () => void;
  onToggleLike: (track: Track) => void;
  onDownloadTrack?: (track: Track) => void;
  onOpenSettings: () => void;
  onToggleQueue: () => void;
  onToggleNowPlaying: () => void;
  onOpenArtist?: (artistName: string) => void;
}

const SPEED_OPTIONS = [0.5, 0.75, 1, 1.25, 1.5, 2];
const SLEEP_PRESET_MINUTES = [5, 10, 15, 30, 45, 60];

function formatSleepCountdown(seconds: number): string {
  const clamped = Math.max(0, Math.floor(seconds));
  const hrs = Math.floor(clamped / 3600);
  const mins = Math.floor((clamped % 3600) / 60);
  const secs = clamped % 60;
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

function formatSleepBadge(mode: SleepTimerMode, remainingSec: number | null): string | null {
  if (mode === 'end_of_track') return 'Track';
  if (mode === 'duration' && remainingSec !== null) {
    if (remainingSec < 60) return formatSleepCountdown(remainingSec);
    return `${Math.ceil(remainingSec / 60)}m`;
  }
  return null;
}

function SpeedPlayIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      className="w-[17px] h-[17px]"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M12 3.25a8.75 8.75 0 1 1 0 17.5" />
      <path d="M8.5 3.95a8.8 8.8 0 0 0-2.6 1.5" />
      <path d="M4.2 8.1a8.8 8.8 0 0 0-.9 3.1" />
      <path d="M3.5 14.3a8.8 8.8 0 0 0 1.4 2.8" />
      <path d="M7.2 19.3a8.8 8.8 0 0 0 2.1 1" />
      <polygon points="10.2,8.6 15.6,12 10.2,15.4" fill="currentColor" stroke="none" />
    </svg>
  );
}

function QueueDrawerIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      className="w-[17px] h-[17px]"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="3" y="4.5" width="18" height="15" rx="3" />
      <line x1="14.5" y1="4.5" x2="14.5" y2="19.5" />
      <line x1="6.5" y1="9.5" x2="11" y2="9.5" />
      <line x1="6.5" y1="14.5" x2="11" y2="14.5" />
    </svg>
  );
}

function OpenFullplayerIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      className="w-[17px] h-[17px]"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="3.5" y="3.5" width="17" height="17" rx="3.5" />
      <rect x="6.5" y="13.5" width="4" height="4" rx="1" />
      <path d="M12.5 11.5 17 7" />
      <path d="M13.5 7H17v3.5" />
    </svg>
  );
}

export function PlayerBar({
  currentTrack,
  isPlaying,
  isBuffering,
  currentTime,
  duration,
  volume,
  playbackRate,
  eqPreset,
  eqGains,
  playbackOrigin,
  shuffle,
  repeat,
  sleepTimerMode,
  sleepTimerRemainingSec,
  isLiked,
  downloadEntry,
  monochromeArtwork,
  allowFullplayer = true,
  simplified = false,
  queueOpen,
  nowPlayingOpen,
  onTogglePlay,
  onPrev,
  onNext,
  onSeek,
  onVolume,
  onSetPlaybackRate,
  onApplyEqPreset,
  onSetEqBand,
  onToggleShuffle,
  onCycleRepeat,
  onSetSleepTimerMinutes,
  onSetSleepTimerEndOfTrack,
  onClearSleepTimer,
  onToggleLike,
  onDownloadTrack,
  onOpenSettings,
  onToggleQueue,
  onToggleNowPlaying,
  onOpenArtist,
}: PlayerBarProps) {
  const safeDuration = duration > 0 ? duration : 1;
  const sleepActive = sleepTimerMode !== 'off';
  const sleepBadge = formatSleepBadge(sleepTimerMode, sleepTimerRemainingSec);

  const [activePopover, setActivePopover] = useState<'eq' | 'speed' | 'sleep' | null>(null);
  const popoverRootRef = useRef<HTMLDivElement | null>(null);

  const seekTrackRef = useRef<HTMLDivElement | null>(null);
  const draggingSeekRef = useRef(false);
  const scrubTimeRef = useRef<number | null>(null);
  const [scrubTime, setScrubTime] = useState<number | null>(null);

  const volumeTrackRef = useRef<HTMLDivElement | null>(null);
  const draggingVolRef = useRef(false);

  const displayedTime = scrubTime ?? currentTime;
  const progressRatio = Math.max(0, Math.min(1, displayedTime / safeDuration));

  useEffect(() => {
    draggingSeekRef.current = false;
    scrubTimeRef.current = null;
    setScrubTime(null);
  }, [currentTrack?.id]);

  useEffect(() => {
    if (!activePopover) return;
    const handleOutside = (e: MouseEvent) => {
      if (popoverRootRef.current && !popoverRootRef.current.contains(e.target as Node)) {
        setActivePopover(null);
      }
    };
    window.addEventListener('mousedown', handleOutside);
    return () => window.removeEventListener('mousedown', handleOutside);
  }, [activePopover]);

  const calcSeekFromClientX = (clientX: number): number | null => {
    const el = seekTrackRef.current;
    if (!el || !currentTrack || duration <= 0) return null;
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

  return (
    <footer
      onClick={() => {
        if (currentTrack && allowFullplayer) onToggleNowPlaying();
      }}
      title={currentTrack && allowFullplayer ? 'Open Fullplayer & Lyrics' : undefined}
      className={`h-[74px] px-5 grid grid-cols-[1.05fr_1.5fr_1.05fr] items-center gap-4 shrink-0 relative transition-all duration-300 rounded-xl bg-[var(--luna-surface)] border border-transparent ${
        currentTrack && allowFullplayer ? 'cursor-pointer hover:bg-[var(--luna-surface-hover)]' : ''
      }`}
    >
      {/* Left: Cover + Auto-Marquee Title/Artist + Inline Heart */}
      <div className="relative flex items-center gap-3 min-w-0">
        {currentTrack ? (
          <>
            <ArtworkImage
              src={currentTrack.thumbnail}
              trackId={currentTrack.id}
              alt={currentTrack.title}
              className="w-12 h-12 rounded-md shrink-0"
              monochrome={monochromeArtwork}
            />
            <div className="flex-1 min-w-0">
              <MarqueeText
                text={currentTrack.title}
                className="text-sm font-medium text-white"
              />
              <div className="flex items-center gap-1.5 mt-0.5 min-w-0">
                {!simplified && playbackOrigin === 'offline_vault' && (
                  <Lock className="w-3 h-3 text-white shrink-0" />
                )}
                {!simplified && (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      onOpenArtist?.(getPrimaryArtistName(currentTrack.artist));
                    }}
                    title={`Open artist page for ${getPrimaryArtistName(currentTrack.artist)}`}
                    aria-label={`Open artist ${getPrimaryArtistName(currentTrack.artist)}`}
                    className="shrink-0 rounded-full cursor-pointer hover:opacity-90 transition-opacity"
                  >
                    <ArtistAvatar
                      artist={currentTrack.artist}
                      className="w-4 h-4 rounded-full shrink-0"
                      monochrome={monochromeArtwork}
                    />
                  </button>
                )}
                <div className="flex-1 min-w-0">
                  <MarqueeText
                    text={currentTrack.artist}
                    className="text-xs text-[#9E9E9E]"
                  >
                    <ArtistLinks
                      artist={currentTrack.artist}
                      onOpenArtist={onOpenArtist}
                      className="text-xs text-[#9E9E9E]"
                      linkClassName="hover:text-white hover:underline cursor-pointer transition-colors"
                    />
                  </MarqueeText>
                </div>
              </div>
            </div>
            {!simplified && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onToggleLike(currentTrack);
                }}
                aria-label={isLiked ? 'Remove from Liked songs' : 'Add to Liked songs'}
                title={isLiked ? 'Remove from Liked songs' : 'Add to Liked songs'}
                className={`w-8 h-8 rounded flex items-center justify-center shrink-0 cursor-pointer transition-colors ${
                  isLiked ? 'text-white' : 'text-[#9E9E9E] hover:text-white'
                }`}
              >
                <Heart className="w-4 h-4" fill={isLiked ? 'currentColor' : 'none'} />
              </button>
            )}
          </>
        ) : (
          <div className="text-xs text-[#9E9E9E] pl-1">Select a track to play</div>
        )}
      </div>

      {/* Center: Transport + Dot-Free Progress Bar */}
      <div className="relative flex flex-col items-center gap-1 pt-1 max-w-xl w-full mx-auto">
        <div className="flex items-center gap-4">
          {!simplified && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onToggleShuffle();
              }}
              aria-label="Toggle shuffle"
              className={`w-6 h-6 rounded flex items-center justify-center transition-colors cursor-pointer ${
                shuffle ? 'text-white' : 'text-[#9E9E9E] hover:text-white'
              }`}
            >
              <Shuffle className="w-[12.5px] h-[12.5px]" />
            </button>
          )}

          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onPrev();
            }}
            disabled={!currentTrack}
            aria-label="Previous track"
            className="w-6 h-6 rounded flex items-center justify-center text-zinc-200 hover:text-white disabled:opacity-30 transition-colors cursor-pointer"
          >
            <SkipBack className="w-[14.5px] h-[14.5px]" fill="currentColor" />
          </button>

          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onTogglePlay();
            }}
            disabled={!currentTrack}
            aria-label={isPlaying ? 'Pause' : 'Play'}
            className="w-8 h-8 rounded-full bg-white text-black hover:bg-zinc-200 flex items-center justify-center disabled:opacity-30 transition-all active:scale-95 cursor-pointer"
          >
            {isBuffering ? (
              <span className="w-3 h-3 border-2 border-black border-t-transparent rounded-full animate-spin" />
            ) : isPlaying ? (
              <Pause className="w-3.5 h-3.5" fill="currentColor" />
            ) : (
              <Play className="w-3.5 h-3.5 ml-0.5" fill="currentColor" />
            )}
          </button>

          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onNext();
            }}
            disabled={!currentTrack}
            aria-label="Next track"
            className="w-6 h-6 rounded flex items-center justify-center text-zinc-200 hover:text-white disabled:opacity-30 transition-colors cursor-pointer"
          >
            <SkipForward className="w-[14.5px] h-[14.5px]" fill="currentColor" />
          </button>

          {!simplified && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onCycleRepeat();
              }}
              aria-label="Cycle repeat mode"
              className={`w-6 h-6 rounded flex items-center justify-center transition-colors cursor-pointer ${
                repeat !== 'off' ? 'text-white' : 'text-[#9E9E9E] hover:text-white'
              }`}
            >
              {repeat === 'one' ? (
                <Repeat1 className="w-[12.5px] h-[12.5px]" />
              ) : (
                <Repeat className="w-[12.5px] h-[12.5px]" />
              )}
            </button>
          )}
        </div>

        <div className="w-full flex items-center gap-3">
          {!simplified && (
            <span className="w-9 text-right font-mono text-[11px] text-[#9E9E9E] tabular-nums">
              {formatTime(displayedTime)}
            </span>
          )}
          <div
            ref={seekTrackRef}
            role="slider"
            tabIndex={0}
            aria-label="Seek track position"
            aria-valuemin={0}
            aria-valuemax={Math.round(safeDuration)}
            aria-valuenow={Math.round(displayedTime)}
            onClick={(e) => e.stopPropagation()}
            onKeyDown={(e) => {
              if (!currentTrack) return;
              if (e.key === 'ArrowRight') {
                e.preventDefault();
                onSeek(Math.min(safeDuration > 0.35 ? safeDuration - 0.15 : safeDuration, currentTime + 5));
              } else if (e.key === 'ArrowLeft') {
                e.preventDefault();
                onSeek(Math.max(0, currentTime - 5));
              }
            }}
            onPointerDown={(e) => {
              e.stopPropagation();
              if (!currentTrack) return;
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
            className="flex-1 h-3.5 flex items-center cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/60 rounded"
          >
            <div className="w-full h-1 rounded-full overflow-hidden bg-[#2E2E2E]">
              <div
                className="h-full bg-white transition-[width] duration-75"
                style={{ width: `${Math.round(progressRatio * 1000) / 10}%` }}
              />
            </div>
          </div>
          {!simplified && (
            <span className="w-9 font-mono text-[11px] text-[#9E9E9E] tabular-nums">
              {formatTime(duration)}
            </span>
          )}
        </div>
      </div>

      {/* Right: Download, Equalizer, Speed Adjustment, Queue, Volume, Open Fullplayer */}
      <div
        ref={popoverRootRef}
        onClick={(e) => e.stopPropagation()}
        className="relative flex items-center justify-end gap-1"
      >
        {!simplified && (
          <>
        {/* 0. Download Track, Artwork & Lyrics Button */}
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
              disabled={!currentTrack}
              onClick={() => {
                if (currentTrack && !isDownloading) {
                  onDownloadTrack?.(currentTrack);
                }
              }}
              title={
                !currentTrack
                  ? 'Download track'
                  : isDownloading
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
              className={`w-7 h-7 rounded flex items-center justify-center disabled:opacity-30 cursor-pointer transition-colors ${
                isFullyDownloaded
                  ? 'text-emerald-400 hover:text-emerald-300'
                  : isDownloading
                    ? 'text-white'
                    : 'text-[#9E9E9E] hover:text-white'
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

        {/* 1. Equalizer Button & Popover */}
        <button
          type="button"
          onClick={() => setActivePopover((p) => (p === 'eq' ? null : 'eq'))}
          title="Equalizer"
          aria-label="Equalizer"
          className={`w-7 h-7 rounded flex items-center justify-center cursor-pointer transition-colors ${
            activePopover === 'eq' || eqPreset !== 'flat'
              ? 'text-white'
              : 'text-[#9E9E9E] hover:text-white'
          }`}
        >
          <SlidersHorizontal className="w-4 h-4" />
        </button>

        {/* 2. Speed Adjustment Button & Popover */}
        <button
          type="button"
          onClick={() => setActivePopover((p) => (p === 'speed' ? null : 'speed'))}
          title={`Playback Speed (${playbackRate}x)`}
          aria-label={`Playback speed ${playbackRate}x`}
          className={`w-7 h-7 rounded flex items-center justify-center cursor-pointer transition-colors ${
            activePopover === 'speed' || playbackRate !== 1
              ? 'text-white'
              : 'text-[#9E9E9E] hover:text-white'
          }`}
        >
          <SpeedPlayIcon />
        </button>

        {/* 2b. Sleep Timer Button & Popover */}
        <button
          type="button"
          onClick={() => setActivePopover((p) => (p === 'sleep' ? null : 'sleep'))}
          title={
            sleepTimerMode === 'end_of_track'
              ? 'Sleep Timer (after current track)'
              : sleepTimerMode === 'duration' && sleepTimerRemainingSec !== null
                ? `Sleep Timer (${formatSleepCountdown(sleepTimerRemainingSec)} left)`
                : 'Sleep Timer'
          }
          aria-label="Sleep Timer"
          className={`h-7 rounded flex items-center justify-center gap-1 cursor-pointer transition-colors ${
            sleepBadge ? 'px-1.5' : 'w-7'
          } ${
            activePopover === 'sleep' || sleepActive
              ? 'text-white'
              : 'text-[#9E9E9E] hover:text-white'
          }`}
        >
          <Moon className="w-[15px] h-[15px] shrink-0" />
          {sleepBadge && (
            <span className="font-mono text-[10px] leading-none tabular-nums whitespace-nowrap">
              {sleepBadge}
            </span>
          )}
        </button>

        {/* 3. Queue Drawer Button */}
        <button
          type="button"
          onClick={onToggleQueue}
          title="Queue"
          aria-label="Toggle playback queue"
          className={`w-7 h-7 rounded flex items-center justify-center cursor-pointer transition-colors ${
            queueOpen ? 'text-white' : 'text-[#9E9E9E] hover:text-white'
          }`}
        >
          <QueueDrawerIcon />
        </button>
          </>
        )}

        {/* 4. Volume Mute + Dot-Free Volume Slider */}
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => onVolume(volume > 0 ? 0 : 0.8)}
            aria-label={volume === 0 ? 'Unmute' : 'Mute'}
            className="w-7 h-7 rounded flex items-center justify-center text-[#9E9E9E] hover:text-white cursor-pointer transition-colors"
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
              if (draggingVolRef.current) {
                updateVolumeFromClientX(e.clientX);
              }
            }}
            onPointerUp={(e) => {
              draggingVolRef.current = false;
              e.currentTarget.releasePointerCapture(e.pointerId);
            }}
            className="w-20 h-5 flex items-center cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/60 rounded"
          >
            <div className="w-full h-1 rounded-full overflow-hidden bg-[#2E2E2E]">
              <div
                className="h-full bg-white transition-[width] duration-75"
                style={{ width: `${Math.round(volume * 100)}%` }}
              />
            </div>
          </div>
        </div>

        {/* 5. Open Fullplayer Button */}
        {allowFullplayer && (
          <button
            type="button"
            onClick={onToggleNowPlaying}
            disabled={!currentTrack}
            title={nowPlayingOpen ? 'Close Fullplayer' : 'Open Fullplayer'}
            aria-label={nowPlayingOpen ? 'Close Fullplayer' : 'Open Fullplayer'}
            className="w-7 h-7 rounded flex items-center justify-center text-[#9E9E9E] hover:text-white disabled:opacity-30 cursor-pointer transition-colors"
          >
            <OpenFullplayerIcon />
          </button>
        )}

        {/* Equalizer Floating Popover */}
        {activePopover === 'eq' && (
          <div className="absolute right-0 bottom-16 w-72 rounded-2xl shadow-lg p-4 z-50 bg-[#1A1A1A] border border-white/10">
            <div className="flex items-center justify-between mb-3">
              <span className="text-xs font-semibold text-white">5-Band Equalizer</span>
              <button
                type="button"
                onClick={() => {
                  setActivePopover(null);
                  onOpenSettings();
                }}
                className="text-[11px] text-[#9E9E9E] hover:text-white cursor-pointer"
              >
                Audio Settings
              </button>
            </div>

            <div className="flex flex-wrap gap-1 mb-3">
              {(Object.keys(EQ_PRESETS) as Array<Exclude<EqPresetId, 'custom'>>).map((id) => (
                <button
                  key={id}
                  type="button"
                  onClick={() => onApplyEqPreset(id)}
                  className={`px-2 py-1 rounded text-[11px] cursor-pointer transition-colors ${
                    eqPreset === id
                      ? 'bg-white text-black font-semibold'
                      : 'bg-[#262626] text-zinc-300 hover:text-white'
                  }`}
                >
                  {EQ_PRESETS[id].label}
                </button>
              ))}
            </div>

            <div className="flex flex-col gap-2">
              {EQ_BANDS_HZ.map((hz, idx) => (
                <label key={hz} className="flex items-center gap-2 text-[11px]">
                  <span className="w-11 font-mono text-[#9E9E9E] tabular-nums">
                    {hz >= 1000 ? `${hz / 1000}kHz` : `${hz}Hz`}
                  </span>
                  <input
                    type="range"
                    min={-12}
                    max={12}
                    step={1}
                    value={eqGains[idx] ?? 0}
                    onChange={(e) => onSetEqBand(idx, Number(e.target.value))}
                    className="flex-1 accent-white cursor-pointer"
                  />
                  <span className="w-8 text-right font-mono text-white tabular-nums">
                    {(eqGains[idx] ?? 0) > 0 ? `+${eqGains[idx]}` : eqGains[idx] ?? 0}
                  </span>
                </label>
              ))}
            </div>
          </div>
        )}

        {/* Speed Adjustment Floating Popover */}
        {activePopover === 'speed' && (
          <div className="absolute right-8 bottom-16 w-48 rounded-2xl shadow-lg p-2 z-50 bg-[#1A1A1A] border border-white/10">
            <p className="px-2 py-1 text-[11px] font-medium text-[#9E9E9E]">Playback Speed</p>
            <div className="grid grid-cols-3 gap-1 mt-1">
              {SPEED_OPTIONS.map((rate) => {
                const active = Math.abs(playbackRate - rate) < 0.01;
                return (
                  <button
                    key={rate}
                    type="button"
                    onClick={() => {
                      onSetPlaybackRate(rate);
                      setActivePopover(null);
                    }}
                    className={`h-8 rounded-lg font-mono text-xs tabular-nums cursor-pointer transition-colors ${
                      active
                        ? 'bg-white text-black font-semibold'
                        : 'bg-[#242424] text-zinc-300 hover:text-white hover:bg-[#2E2E2E]'
                    }`}
                  >
                    {rate}x
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {/* Sleep Timer Floating Popover */}
        {activePopover === 'sleep' && (
          <div className="absolute right-4 bottom-16 w-56 rounded-2xl shadow-lg p-3 z-50 bg-[#1A1A1A] border border-white/10">
            <div className="flex items-center justify-between gap-2 mb-2.5">
              <span className="text-xs font-semibold text-white">Sleep Timer</span>
              {sleepTimerMode === 'duration' && sleepTimerRemainingSec !== null ? (
                <span className="font-mono text-[11px] text-zinc-300 tabular-nums">
                  {formatSleepCountdown(sleepTimerRemainingSec)}
                </span>
              ) : sleepTimerMode === 'end_of_track' ? (
                <span className="text-[11px] text-zinc-300">End of track</span>
              ) : (
                <span className="text-[11px] text-[#9E9E9E]">Off</span>
              )}
            </div>

            <div className="grid grid-cols-3 gap-1">
              {SLEEP_PRESET_MINUTES.map((mins) => {
                const isApproxActive =
                  sleepTimerMode === 'duration' &&
                  sleepTimerRemainingSec !== null &&
                  Math.ceil(sleepTimerRemainingSec / 60) === mins;
                return (
                  <button
                    key={mins}
                    type="button"
                    onClick={() => {
                      onSetSleepTimerMinutes(mins);
                      setActivePopover(null);
                    }}
                    className={`h-8 rounded-lg font-mono text-xs tabular-nums cursor-pointer transition-colors ${
                      isApproxActive
                        ? 'bg-white text-black font-semibold'
                        : 'bg-[#242424] text-zinc-300 hover:text-white hover:bg-[#2E2E2E]'
                    }`}
                  >
                    {mins}m
                  </button>
                );
              })}
            </div>

            <button
              type="button"
              onClick={() => {
                onSetSleepTimerEndOfTrack();
                setActivePopover(null);
              }}
              className={`w-full h-8 mt-1.5 px-2.5 rounded-lg text-xs cursor-pointer transition-colors ${
                sleepTimerMode === 'end_of_track'
                  ? 'bg-white text-black font-semibold'
                  : 'bg-[#242424] text-zinc-300 hover:text-white hover:bg-[#2E2E2E]'
              }`}
            >
              Stop after current track
            </button>

            <p className="text-[11px] text-[#9E9E9E] mt-2.5 leading-snug">
              Fades out smoothly over the final 10s
            </p>

            {sleepActive && (
              <button
                type="button"
                onClick={() => {
                  onClearSleepTimer();
                  setActivePopover(null);
                }}
                className="w-full h-7 mt-2 rounded-lg text-[11px] text-zinc-300 hover:text-white hover:bg-[#242424] transition-colors cursor-pointer"
              >
                Cancel timer
              </button>
            )}
          </div>
        )}
      </div>
    </footer>
  );
}
