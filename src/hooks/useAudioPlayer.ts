import { useCallback, useEffect, useRef, useState } from 'react';
import { getStreamAudioBlob, getStreamInfo, searchMusic } from '../lib/apiClient';
import {
  fetchNativeStreamBlob,
  getLastNativeStreamError,
  isTauriRuntime,
  isValidAudioPayload,
  readEncryptedAudio,
  resolveNativeStreamInfo,
  sniffAudioMime,
} from '../lib/vaultBridge';
import type { AppSettings, Track } from '../types/music';

function cleanTrackTitleForFallback(raw: string): string {
  return raw
    .replace(/\((?:official\s*(?:music\s*)?video|music\s*video|official\s*audio|lyric\s*video|lyrics|visualizer|hd|4k)\)/gi, '')
    .replace(/\[(?:official\s*(?:music\s*)?video|music\s*video|official\s*audio|lyric\s*video|lyrics|visualizer|hd|4k)\]/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function cleanArtistForFallback(raw: string): string {
  const cleaned = raw
    .replace(/\s*-\s*Topic$/i, '')
    .replace(/VEVO$/i, '')
    .trim();
  if (!cleaned || /^unknown artist$/i.test(cleaned) || /^youtube music$/i.test(cleaned)) {
    return '';
  }
  return cleaned;
}

function isUndesiredCoverOrKaraoke(candidateTitle: string, originalTitle: string): boolean {
  const origLower = originalTitle.toLowerCase();
  const candLower = candidateTitle.toLowerCase();
  const flaggedTerms = ['karaoke', 'instrumental', 'tribute', 'originally performed by', 'in the style of', 'ringtone', '8d audio'];
  if (flaggedTerms.some((term) => candLower.includes(term) && !origLower.includes(term))) {
    return true;
  }
  const variantTerms = ['live', 'remix', 'acoustic', 'sped up', 'slowed'];
  return variantTerms.some((term) => {
    const re = new RegExp(`\\b${term}\\b`, 'i');
    return re.test(candLower) && !re.test(origLower);
  });
}

function normalizeCoreTitleForAudioMatch(rawTitle: string, rawArtist: string): string {
  let s = cleanTrackTitleForFallback(rawTitle);
  const dashIdx = s.indexOf(' - ');
  if (dashIdx > 0 && dashIdx < s.length - 3) {
    const prefix = s.slice(0, dashIdx).toLowerCase().trim();
    const cleanedArt = cleanArtistForFallback(rawArtist).toLowerCase();
    if (!cleanedArt || prefix.includes(cleanedArt) || cleanedArt.includes(prefix) || prefix.split(/\s+/).length <= 4) {
      s = s.slice(dashIdx + 3).trim();
    }
  }
  return s
    .replace(/\((?:feat\.?|ft\.?|featuring)\b[^)]*\)/gi, '')
    .replace(/\[(?:feat\.?|ft\.?|featuring)\b[^\]]*\]/gi, '')
    .replace(/\b(?:feat\.?|ft\.?|featuring)\b.*$/i, '')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function matchesTrackStrictly(candidate: Track, original: Track): boolean {
  if (isUndesiredCoverOrKaraoke(candidate.title, original.title)) {
    return false;
  }
  const origCore = normalizeCoreTitleForAudioMatch(original.title, original.artist);
  const candCore = normalizeCoreTitleForAudioMatch(candidate.title, candidate.artist);
  if (!origCore || !candCore) return false;
  if (origCore === candCore) return true;

  const stopWords = new Set(['the', 'and', 'with', 'for', 'from', 'official', 'video', 'audio', 'song']);
  const toTokens = (s: string) =>
    s
      .split(/\s+/)
      .filter((w) => w.length >= 2 && !stopWords.has(w));
  const origTokens = toTokens(origCore);
  const candTokens = toTokens(candCore);
  if (origTokens.length === 0 || candTokens.length === 0) return false;

  const origSet = new Set(origTokens);
  const shared = candTokens.filter((t) => origSet.has(t)).length;
  const candRatio = shared / candTokens.length;
  const origRatio = shared / origTokens.length;
  if (candRatio < 0.6 || origRatio < 0.6) return false;

  const origArtist = cleanArtistForFallback(original.artist).toLowerCase();
  if (!origArtist) return true;
  const candArtist = cleanArtistForFallback(candidate.artist).toLowerCase();
  const candFull = `${candArtist} ${candidate.title.toLowerCase()}`;
  const artistWords = origArtist.split(/\s+/).filter((w) => w.length >= 2);
  return artistWords.length === 0 || artistWords.some((w) => candFull.includes(w));
}

declare global {
  interface Window {
    YT?: {
      Player: new (
        el: HTMLElement | string,
        opts: {
          host?: string;
          height?: string;
          width?: string;
          videoId?: string;
          playerVars?: Record<string, string | number>;
          events?: {
            onReady?: () => void;
            onStateChange?: (e: { data: number }) => void;
            onError?: (e?: { data?: number }) => void;
          };
        }
      ) => YTPlayer;
      PlayerState: { ENDED: number; PLAYING: number; PAUSED: number; BUFFERING: number };
    };
    onYouTubeIframeAPIReady?: () => void;
  }
}

interface YTPlayer {
  loadVideoById: (id: string) => void;
  playVideo: () => void;
  pauseVideo: () => void;
  stopVideo: () => void;
  seekTo: (seconds: number, allowSeekAhead: boolean) => void;
  setVolume: (vol: number) => void;
  unMute?: () => void;
  setPlaybackRate?: (rate: number) => void;
  getCurrentTime: () => number;
  getDuration: () => number;
  destroy: () => void;
}

export type PlaybackOrigin = 'idle' | 'offline_vault' | 'newpipe_stream' | 'youtube_embed';
export type EqPresetId = 'flat' | 'bass' | 'vocal' | 'midnight' | 'electronic' | 'custom';

export const EQ_BANDS_HZ = [60, 230, 910, 3600, 14000] as const;

export const EQ_PRESETS: Record<Exclude<EqPresetId, 'custom'>, { label: string; gains: number[] }> = {
  flat: { label: 'Flat', gains: [0, 0, 0, 0, 0] },
  bass: { label: 'Bass Boost', gains: [6, 4, 0, -1, 1] },
  vocal: { label: 'Vocal', gains: [-2, 0, 4, 4, 1] },
  midnight: { label: 'Midnight', gains: [4, 2, -1, 2, -2] },
  electronic: { label: 'Electronic', gains: [5, 2, -1, 3, 5] },
};

type DeckId = 'A' | 'B';

interface DeckNodes {
  id: DeckId;
  audio: HTMLAudioElement;
  objectUrl: string | null;
  source: MediaElementAudioSourceNode | null;
  analyser: AnalyserNode | null;
  gain: GainNode | null;
  webAudioConnected: boolean;
  level: number;
}

interface SilenceBounds {
  introEndSec: number;
  outroStartSec: number | null;
  duration: number;
}

interface PreloadedTrackState {
  forTrackIndex: number;
  nextIndex: number;
  track: Track;
  deckId: DeckId;
  mode: 'html5' | 'yt';
  origin: PlaybackOrigin;
  introEndSec: number;
  outroStartSec: number | null;
  durationSeconds: number;
  streamUrl?: string;
  ready: boolean;
  loading: boolean;
}

const INTRO_SILENCE_RMS = 0.015;
const OUTRO_SILENCE_RMS = 0.013;
const AUTO_CROSSFADE_MS = 2000;
const MANUAL_CROSSFADE_MS = 1100;

let ytApiPromise: Promise<void> | null = null;
function ensureYouTubeIframeApi(): Promise<void> {
  if (typeof window === 'undefined') return Promise.reject();
  if (window.YT?.Player) return Promise.resolve();
  if (ytApiPromise) return ytApiPromise;

  ytApiPromise = new Promise((resolve, reject) => {
    if (window.YT?.Player) {
      resolve();
      return;
    }
    const prevCallback = window.onYouTubeIframeAPIReady;
    window.onYouTubeIframeAPIReady = () => {
      prevCallback?.();
      resolve();
    };
    const existing = document.querySelector('script[src="https://www.youtube.com/iframe_api"]');
    if (!existing) {
      const script = document.createElement('script');
      script.src = 'https://www.youtube.com/iframe_api';
      script.async = true;
      script.onerror = () => reject(new Error('Failed loading YouTube IFrame API'));
      document.head.appendChild(script);
    }
    const interval = setInterval(() => {
      if (window.YT?.Player) {
        clearInterval(interval);
        resolve();
      }
    }, 100);
    setTimeout(() => {
      clearInterval(interval);
      if (window.YT?.Player) resolve();
    }, 5000);
  });
  return ytApiPromise;
}

function measureAnalyserRms(analyser: AnalyserNode | null, scratch: Float32Array<ArrayBuffer>): number {
  if (!analyser) return -1;
  try {
    analyser.getFloatTimeDomainData(scratch);
    let sum = 0;
    for (let i = 0; i < scratch.length; i++) {
      const v = scratch[i];
      sum += v * v;
    }
    return Math.sqrt(sum / scratch.length);
  } catch {
    return -1;
  }
}

function isUrlBufferedAhead(audio: HTMLAudioElement, targetSec: number): boolean {
  try {
    for (let i = 0; i < audio.buffered.length; i++) {
      if (audio.buffered.start(i) <= targetSec && audio.buffered.end(i) >= targetSec + 0.2) {
        return true;
      }
    }
  } catch {
    // ignore
  }
  return false;
}

function shouldAttachCorsAttribute(url: string): boolean {
  if (!url || url.startsWith('blob:') || url.startsWith('/') || url.startsWith('data:')) {
    return false;
  }
  try {
    const parsed = new URL(url, window.location.href);
    if (parsed.origin === window.location.origin) return false;
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function assignAudioSource(audio: HTMLAudioElement, url: string) {
  if (shouldAttachCorsAttribute(url)) {
    audio.crossOrigin = 'anonymous';
  } else {
    audio.removeAttribute('crossorigin');
  }
  audio.src = url;
}

async function analyzeBufferSilenceBounds(
  bytes: Uint8Array,
  ctxHint: AudioContext | null,
  timeoutMs: number
): Promise<SilenceBounds | null> {
  if (typeof window === 'undefined') return null;
  const AudioCtx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtx) return null;

  let tempCtx: AudioContext | null = null;
  try {
    const ctx = ctxHint || new AudioCtx();
    if (!ctxHint) tempCtx = ctx;

    const copied = bytes.slice(0).buffer;
    const decoded = await Promise.race<AudioBuffer | null>([
      ctx.decodeAudioData(copied).catch(() => null),
      new Promise<null>((resolve) => window.setTimeout(() => resolve(null), timeoutMs)),
    ]);

    if (!decoded || decoded.duration <= 2) return null;

    const sampleRate = decoded.sampleRate;
    const duration = decoded.duration;
    const ch0 = decoded.getChannelData(0);
    const ch1 = decoded.numberOfChannels > 1 ? decoded.getChannelData(1) : null;
    const winSamples = Math.max(1, Math.floor(sampleRate * 0.025)); // 25ms window
    const totalWindows = Math.floor(ch0.length / winSamples);
    if (totalWindows <= 4) return null;

    const windowRms = (w: number): number => {
      const start = w * winSamples;
      const end = Math.min(ch0.length, start + winSamples);
      let sum = 0;
      let count = 0;
      for (let i = start; i < end; i += 2) {
        const s = ch1 ? (Math.abs(ch0[i]) + Math.abs(ch1[i])) * 0.5 : Math.abs(ch0[i]);
        sum += s * s;
        count++;
      }
      return count > 0 ? Math.sqrt(sum / count) : 0;
    };

    const maxIntroWindows = Math.min(totalWindows - 1, Math.floor(Math.min(18, duration * 0.3) / 0.025));
    let introWin = 0;
    let consecutiveLoud = 0;
    for (let w = 0; w <= maxIntroWindows; w++) {
      const rms = windowRms(w);
      if (rms >= 0.017) {
        consecutiveLoud++;
        if (consecutiveLoud >= 2 || rms >= 0.04) {
          introWin = Math.max(0, w - (consecutiveLoud - 1));
          break;
        }
      } else {
        consecutiveLoud = 0;
      }
    }

    let introEndSec = Math.max(0, introWin * 0.025 - 0.05);
    if (introEndSec < 0.2) introEndSec = 0;

    const minOutroScanStartSec = Math.max(duration * 0.65, duration - 24);
    const minOutroWin = Math.max(introWin + 1, Math.floor(minOutroScanStartSec / 0.025));
    let lastLoudWin = totalWindows - 1;
    let foundLoudTail = false;
    for (let w = totalWindows - 1; w >= minOutroWin; w--) {
      if (windowRms(w) >= 0.015) {
        lastLoudWin = w;
        foundLoudTail = true;
        break;
      }
    }

    let outroStartSec: number | null = null;
    if (foundLoudTail) {
      const candidate = Math.min(duration, (lastLoudWin + 1) * 0.025 + 0.15);
      if (duration - candidate >= 0.7) {
        outroStartSec = candidate;
      }
    }

    return { introEndSec, outroStartSec, duration };
  } catch {
    return null;
  } finally {
    if (tempCtx) {
      void tempCtx.close().catch(() => {});
    }
  }
}

export function useAudioPlayer(
  settings: AppSettings,
  isOffline: boolean,
  onTrackStart?: (track: Track) => void
) {
  const [queue, setQueue] = useState<Track[]>([]);
  const [currentIndex, setCurrentIndex] = useState<number>(-1);
  const [isPlaying, setIsPlaying] = useState(false);
  const [isBuffering, setIsBuffering] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [volume, setVolumeState] = useState(0.82);
  const [playbackRate, setPlaybackRateState] = useState(1);
  const [eqPreset, setEqPresetState] = useState<EqPresetId>('flat');
  const [eqGains, setEqGainsState] = useState<number[]>([0, 0, 0, 0, 0]);
  const [playbackOrigin, setPlaybackOrigin] = useState<PlaybackOrigin>('idle');
  const [playbackError, setPlaybackError] = useState<string | null>(null);
  const [shuffle, setShuffle] = useState(false);
  const [repeat, setRepeat] = useState<'off' | 'all' | 'one'>('off');

  const decksRef = useRef<{ A: DeckNodes; B: DeckNodes } | null>(null);
  const activeDeckRef = useRef<DeckId>('A');

  const audioCtxRef = useRef<AudioContext | null>(null);
  const eqFiltersRef = useRef<BiquadFilterNode[]>([]);
  const compressorRef = useRef<DynamicsCompressorNode | null>(null);
  const dryStopGainRef = useRef<GainNode | null>(null);
  const echoSendGainRef = useRef<GainNode | null>(null);
  const echoDelayRef = useRef<DelayNode | null>(null);
  const echoFilterRef = useRef<BiquadFilterNode | null>(null);
  const echoFeedbackGainRef = useRef<GainNode | null>(null);
  const echoWetGainRef = useRef<GainNode | null>(null);
  const masterGainRef = useRef<GainNode | null>(null);
  const eqConnectedRef = useRef(false);
  const analyserScratchRef = useRef<Float32Array<ArrayBuffer>>(new Float32Array(new ArrayBuffer(1024 * 4)));

  const ytContainerRef = useRef<HTMLDivElement | null>(null);
  const ytPlayerRef = useRef<YTPlayer | null>(null);
  const ytReadyRef = useRef(false);
  const ytHostModeRef = useRef<'nocookie' | 'standard'>('nocookie');
  const activeEngineRef = useRef<'html5' | 'yt'>('html5');
  const handleEndedRef = useRef<() => void>(() => {});
  const nextTrackRef = useRef<() => void>(() => {});
  const playbackRateRef = useRef(1);
  const playSeqRef = useRef(0);

  const silenceBoundsCacheRef = useRef<Map<string, SilenceBounds>>(new Map());
  const currentOutroStartRef = useRef<number | null>(null);
  const silenceSkippedRef = useRef(false);
  const trailingSilenceSinceRef = useRef<number | null>(null);
  const crossfadeTriggeredRef = useRef(false);
  const crossfadeInProgressRef = useRef(false);
  const preloadedRef = useRef<PreloadedTrackState | null>(null);
  const preloadStartedForRef = useRef<string | null>(null);

  const isFadingOutRef = useRef(false);
  const isEchoingOutRef = useRef(false);
  const fadeIntervalRef = useRef<number | null>(null);
  const echoPauseDeckTimerRef = useRef<number | null>(null);
  const echoTailTimerRef = useRef<number | null>(null);
  const crossfadeTimerRef = useRef<number | null>(null);
  const outgoingFadeTimerRef = useRef<number | null>(null);
  const incomingFadeTimerRef = useRef<number | null>(null);
  const liveIntroProbeTimerRef = useRef<number | null>(null);
  const standbyProbeTimerRef = useRef<number | null>(null);
  const ytFadeTimerRef = useRef<number | null>(null);
  const ytWatchdogTimerRef = useRef<number | null>(null);
  const html5WatchdogTimerRef = useRef<number | null>(null);

  const needsInitialLoadRef = useRef(false);
  const pendingSeekRef = useRef(0);
  const pendingYtSeekRef = useRef(0);
  const pendingYtVideoIdRef = useRef<string | null>(null);
  const pendingYtSeqRef = useRef(0);
  const activeOnlineTrackRef = useRef<{ track: Track; seq: number; crossfadeInMs: number } | null>(null);
  const resolvedAudioIdCacheRef = useRef<Map<string, string>>(new Map());
  const lastPlaybackErrorDetailRef = useRef<string | null>(null);
  const preferNativeBlobRef = useRef(false);
  const html5RecoveryPromiseRef = useRef<{ seq: number; promise: Promise<boolean> } | null>(null);
  const ytRecoveryStateRef = useRef<{
    seq: number;
    directTried: boolean;
    blobTried: boolean;
    ytTried: boolean;
    altHostTried: boolean;
    altTracks: Track[] | null;
    altIndex: number;
    inFlight: boolean;
  }>({
    seq: 0,
    directTried: false,
    blobTried: false,
    ytTried: false,
    altHostTried: false,
    altTracks: null,
    altIndex: 0,
    inFlight: false,
  });
  const recoveryFnRef = useRef<(reason: 'html5' | 'yt_embed') => Promise<boolean>>(async () => false);
  const resolveAudioTrackIdRef = useRef<(track: Track) => Promise<string>>(async (t) => t.id);

  const queueRef = useRef(queue);
  queueRef.current = queue;
  const currentIndexRef = useRef(currentIndex);
  currentIndexRef.current = currentIndex;
  const shuffleRef = useRef(shuffle);
  shuffleRef.current = shuffle;
  const repeatRef = useRef(repeat);
  repeatRef.current = repeat;
  const isPlayingRef = useRef(isPlaying);
  isPlayingRef.current = isPlaying;

  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const volumeRef = useRef(volume);
  volumeRef.current = volume;
  const durationRef = useRef(duration);
  durationRef.current = duration;
  const eqGainsRef = useRef(eqGains);
  eqGainsRef.current = eqGains;
  const onTrackStartRef = useRef(onTrackStart);
  onTrackStartRef.current = onTrackStart;
  const isOfflineRef = useRef(isOffline);
  isOfflineRef.current = isOffline;

  const currentTrack = currentIndex >= 0 && currentIndex < queue.length ? queue[currentIndex] : null;

  const getDeck = useCallback((id: DeckId): DeckNodes | null => {
    return decksRef.current ? decksRef.current[id] : null;
  }, []);

  const getStandbyDeckId = useCallback((activeId: DeckId): DeckId => {
    return activeId === 'A' ? 'B' : 'A';
  }, []);

  const setDeckLevel = useCallback((deckId: DeckId, factor: number) => {
    const deck = decksRef.current?.[deckId];
    if (!deck) return;
    const clamped = Math.max(0, Math.min(1, factor));
    deck.level = clamped;
    if (deck.webAudioConnected && deck.gain && audioCtxRef.current) {
      deck.audio.volume = 1;
      try {
        deck.gain.gain.setValueAtTime(clamped, audioCtxRef.current.currentTime);
      } catch {
        deck.gain.gain.value = clamped;
      }
    } else {
      deck.audio.volume = Math.max(0, Math.min(1, volumeRef.current * clamped));
    }
  }, []);

  const revokeDeckObjectUrl = useCallback((deckId: DeckId) => {
    const deck = decksRef.current?.[deckId];
    if (deck?.objectUrl) {
      URL.revokeObjectURL(deck.objectUrl);
      deck.objectUrl = null;
    }
  }, []);

  const clearDeckAudio = useCallback(
    (deckId: DeckId) => {
      const deck = decksRef.current?.[deckId];
      if (!deck) return;
      try {
        deck.audio.pause();
        deck.audio.playbackRate = playbackRateRef.current;
        deck.audio.removeAttribute('src');
        deck.audio.load();
      } catch {
        // ignore
      }
      revokeDeckObjectUrl(deckId);
      setDeckLevel(deckId, deckId === activeDeckRef.current ? 1 : 0);
    },
    [revokeDeckObjectUrl, setDeckLevel]
  );

  const cancelStopEcho = useCallback((immediate = false) => {
    if (echoPauseDeckTimerRef.current) {
      window.clearTimeout(echoPauseDeckTimerRef.current);
      echoPauseDeckTimerRef.current = null;
    }
    if (echoTailTimerRef.current) {
      window.clearTimeout(echoTailTimerRef.current);
      echoTailTimerRef.current = null;
    }
    if (fadeIntervalRef.current) {
      window.clearInterval(fadeIntervalRef.current);
      fadeIntervalRef.current = null;
    }
    isFadingOutRef.current = false;
    isEchoingOutRef.current = false;

    const ctx = audioCtxRef.current;
    const dry = dryStopGainRef.current;
    const send = echoSendGainRef.current;
    const fb = echoFeedbackGainRef.current;
    const wet = echoWetGainRef.current;
    if (!ctx || !dry || !send || !fb || !wet) return;

    try {
      const now = ctx.currentTime;
      dry.gain.cancelScheduledValues(now);
      send.gain.cancelScheduledValues(now);
      fb.gain.cancelScheduledValues(now);
      wet.gain.cancelScheduledValues(now);
      if (immediate) {
        dry.gain.setValueAtTime(1, now);
        send.gain.setValueAtTime(1, now);
        fb.gain.setValueAtTime(0, now);
        wet.gain.setValueAtTime(0, now);
      } else {
        fb.gain.setTargetAtTime(0, now, 0.015);
        wet.gain.setTargetAtTime(0, now, 0.015);
        dry.gain.setTargetAtTime(1, now, 0.012);
        send.gain.setTargetAtTime(1, now, 0.012);
      }
    } catch {
      // ignore Web Audio automation edge cases
    }
  }, []);

  const clearTransitionTimers = useCallback(() => {
    cancelStopEcho(true);
    if (crossfadeTimerRef.current) {
      window.clearInterval(crossfadeTimerRef.current);
      crossfadeTimerRef.current = null;
    }
    if (outgoingFadeTimerRef.current) {
      window.clearInterval(outgoingFadeTimerRef.current);
      outgoingFadeTimerRef.current = null;
    }
    if (incomingFadeTimerRef.current) {
      window.clearInterval(incomingFadeTimerRef.current);
      incomingFadeTimerRef.current = null;
    }
    if (liveIntroProbeTimerRef.current) {
      window.clearInterval(liveIntroProbeTimerRef.current);
      liveIntroProbeTimerRef.current = null;
    }
    if (standbyProbeTimerRef.current) {
      window.clearInterval(standbyProbeTimerRef.current);
      standbyProbeTimerRef.current = null;
    }
    if (ytFadeTimerRef.current) {
      window.clearInterval(ytFadeTimerRef.current);
      ytFadeTimerRef.current = null;
    }
    if (ytWatchdogTimerRef.current) {
      window.clearTimeout(ytWatchdogTimerRef.current);
      ytWatchdogTimerRef.current = null;
    }
    if (html5WatchdogTimerRef.current) {
      window.clearTimeout(html5WatchdogTimerRef.current);
      html5WatchdogTimerRef.current = null;
    }
    crossfadeInProgressRef.current = false;
  }, [cancelStopEcho]);

  const unlockAudioContext = useCallback(() => {
    if (typeof window === 'undefined') return;
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    try {
      if (!audioCtxRef.current) {
        audioCtxRef.current = new AudioCtx();
      }
      if (audioCtxRef.current.state === 'suspended') {
        void audioCtxRef.current.resume().catch(() => {});
      }
    } catch {
      // Keep direct HTML5 playback uninterrupted if AudioContext cannot unlock
    }
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onGesture = () => {
      if (audioCtxRef.current && audioCtxRef.current.state === 'suspended') {
        void audioCtxRef.current.resume().catch(() => {});
      }
    };
    window.addEventListener('pointerdown', onGesture, { passive: true, capture: true });
    window.addEventListener('keydown', onGesture, { passive: true, capture: true });
    window.addEventListener('touchstart', onGesture, { passive: true, capture: true });
    return () => {
      window.removeEventListener('pointerdown', onGesture, true);
      window.removeEventListener('keydown', onGesture, true);
      window.removeEventListener('touchstart', onGesture, true);
    };
  }, []);

  const ensureAudioGraph = useCallback(
    (gains: number[], forceConnect: boolean = false) => {
      if (typeof window === 'undefined' || !decksRef.current) return;
      try {
        const shouldConnect =
          !eqConnectedRef.current &&
          (forceConnect ||
            gains.some((g) => g !== 0) ||
            settingsRef.current.audioNormalization !== false ||
            settingsRef.current.skipSilence !== false ||
            settingsRef.current.autoMix === true);

        if (shouldConnect) {
          const AudioCtx =
            window.AudioContext ||
            (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
          if (!AudioCtx) return;

          const ctx = audioCtxRef.current || new AudioCtx();
          if (ctx.state === 'suspended') {
            void ctx.resume().catch(() => {});
          }
          const filters = EQ_BANDS_HZ.map((freq, idx) => {
            const f = ctx.createBiquadFilter();
            f.type = idx === 0 ? 'lowshelf' : idx === EQ_BANDS_HZ.length - 1 ? 'highshelf' : 'peaking';
            f.frequency.value = freq;
            f.Q.value = 1.1;
            f.gain.value = gains[idx] || 0;
            return f;
          });

          const compressor = ctx.createDynamicsCompressor();
          compressor.threshold.setValueAtTime(-24, ctx.currentTime);
          compressor.knee.setValueAtTime(30, ctx.currentTime);
          compressor.ratio.setValueAtTime(
            settingsRef.current.audioNormalization !== false ? 12 : 1,
            ctx.currentTime
          );
          compressor.attack.setValueAtTime(0.003, ctx.currentTime);
          compressor.release.setValueAtTime(0.25, ctx.currentTime);

          const masterGain = ctx.createGain();
          masterGain.gain.setValueAtTime(volumeRef.current, ctx.currentTime);

          for (let i = 0; i < filters.length - 1; i++) {
            filters[i].connect(filters[i + 1]);
          }
          filters[filters.length - 1].connect(compressor);
          compressor.connect(masterGain);
          masterGain.connect(ctx.destination);

          (['A', 'B'] as const).forEach((deckId) => {
            const deck = decksRef.current![deckId];
            if (!deck.webAudioConnected) {
              const source = ctx.createMediaElementSource(deck.audio);
              const analyser = ctx.createAnalyser();
              analyser.fftSize = 1024;
              analyser.smoothingTimeConstant = 0.2;
              const gain = ctx.createGain();
              const initialLevel = deckId === activeDeckRef.current ? deck.level : 0;
              gain.gain.setValueAtTime(initialLevel, ctx.currentTime);
              deck.audio.volume = 1;

              source.connect(analyser);
              analyser.connect(gain);
              gain.connect(filters[0]);

              deck.source = source;
              deck.analyser = analyser;
              deck.gain = gain;
              deck.webAudioConnected = true;
            }
          });

          audioCtxRef.current = ctx;
          eqFiltersRef.current = filters;
          compressorRef.current = compressor;
          masterGainRef.current = masterGain;
          eqConnectedRef.current = true;
        }

        if (audioCtxRef.current && audioCtxRef.current.state === 'suspended') {
          void audioCtxRef.current.resume().catch(() => {});
        }
        eqFiltersRef.current.forEach((f, idx) => {
          f.gain.value = gains[idx] || 0;
        });
        if (compressorRef.current && audioCtxRef.current) {
          compressorRef.current.ratio.setTargetAtTime(
            settingsRef.current.audioNormalization !== false ? 12 : 1,
            audioCtxRef.current.currentTime,
            0.05
          );
        }
        if (masterGainRef.current && audioCtxRef.current) {
          masterGainRef.current.gain.setTargetAtTime(
            volumeRef.current,
            audioCtxRef.current.currentTime,
            0.02
          );
        }
      } catch {
        // Keep direct HTML5 playback uninterrupted if AudioContext fails
      }
    },
    []
  );

  useEffect(() => {
    if (compressorRef.current && audioCtxRef.current) {
      compressorRef.current.ratio.setTargetAtTime(
        settings.audioNormalization !== false ? 12 : 1,
        audioCtxRef.current.currentTime,
        0.05
      );
    }
  }, [settings.audioNormalization]);



  const clearPreloadState = useCallback(() => {
    if (standbyProbeTimerRef.current) {
      window.clearInterval(standbyProbeTimerRef.current);
      standbyProbeTimerRef.current = null;
    }
    const pre = preloadedRef.current;
    preloadedRef.current = null;
    preloadStartedForRef.current = null;
    if (pre && pre.deckId !== activeDeckRef.current) {
      clearDeckAudio(pre.deckId);
    }
  }, [clearDeckAudio]);

  const stopAllEngines = useCallback(
    (preserveDeckId?: DeckId) => {
      pendingYtVideoIdRef.current = null;
      pendingYtSeekRef.current = 0;
      clearPreloadState();
      (['A', 'B'] as const).forEach((deckId) => {
        if (preserveDeckId && deckId === preserveDeckId) return;
        clearDeckAudio(deckId);
      });
      if (ytPlayerRef.current) {
        try {
          ytPlayerRef.current.pauseVideo?.();
          if (ytReadyRef.current) {
            ytPlayerRef.current.stopVideo?.();
          }
        } catch {
          // ignore
        }
      }
    },
    [clearDeckAudio, clearPreloadState]
  );

  const pickNextIndex = useCallback((): number | null => {
    const q = queueRef.current;
    const idx = currentIndexRef.current;
    const rep = repeatRef.current;
    const shuf = shuffleRef.current;
    if (q.length === 0) return null;
    if (rep === 'one') return null;

    if ((shuf || settingsRef.current.autoMix) && q.length > 1) {
      let nextIdx = idx;
      let tries = 0;
      do {
        nextIdx = Math.floor(Math.random() * q.length);
        tries++;
      } while (nextIdx === idx && tries < 8);
      return nextIdx;
    }

    const nextIdx = idx + 1;
    if (nextIdx >= q.length) {
      return rep === 'all' ? 0 : null;
    }
    return nextIdx;
  }, []);

  const rampDeckGain = useCallback(
    (
      deckId: DeckId,
      fromFactor: number,
      toFactor: number,
      durationMs: number,
      timerSlot: 'incoming' | 'outgoing',
      onComplete?: () => void
    ) => {
      const slotRef = timerSlot === 'incoming' ? incomingFadeTimerRef : outgoingFadeTimerRef;
      if (slotRef.current) {
        window.clearInterval(slotRef.current);
        slotRef.current = null;
      }
      if (durationMs <= 0) {
        setDeckLevel(deckId, toFactor);
        onComplete?.();
        return;
      }
      const startTime = performance.now();
      setDeckLevel(deckId, fromFactor);
      slotRef.current = window.setInterval(() => {
        const elapsed = performance.now() - startTime;
        const p = Math.max(0, Math.min(1, elapsed / durationMs));
        const val = fromFactor + (toFactor - fromFactor) * p;
        setDeckLevel(deckId, val);
        if (p >= 1) {
          if (slotRef.current) {
            window.clearInterval(slotRef.current);
            slotRef.current = null;
          }
          onComplete?.();
        }
      }, 25);
    },
    [setDeckLevel]
  );

  const startLiveIntroProbe = useCallback(
    (deckId: DeckId, seq: number, finalFadeInMs: number) => {
      if (liveIntroProbeTimerRef.current) {
        window.clearInterval(liveIntroProbeTimerRef.current);
        liveIntroProbeTimerRef.current = null;
      }
      const deck = decksRef.current?.[deckId];
      if (!deck) return;

      if (settingsRef.current.skipSilence === false || !deck.webAudioConnected || !deck.analyser) {
        if (finalFadeInMs > 0) {
          rampDeckGain(deckId, 0, 1, finalFadeInMs, 'incoming');
        } else {
          setDeckLevel(deckId, 1);
        }
        return;
      }

      const startMs = performance.now();
      let zeroSignalCount = 0;
      let loudConfirmCount = 0;
      let lastJumpTime = -1;

      setDeckLevel(deckId, finalFadeInMs > 0 ? 0.04 : 0.12);

      const finishProbe = () => {
        if (liveIntroProbeTimerRef.current) {
          window.clearInterval(liveIntroProbeTimerRef.current);
          liveIntroProbeTimerRef.current = null;
        }
        silenceSkippedRef.current = true;
        const curLevel = decksRef.current?.[deckId]?.level ?? 0.12;
        rampDeckGain(deckId, curLevel, 1, Math.max(90, finalFadeInMs), 'incoming');
      };

      liveIntroProbeTimerRef.current = window.setInterval(() => {
        const d = decksRef.current?.[deckId];
        if (
          !d ||
          seq !== playSeqRef.current ||
          activeDeckRef.current !== deckId ||
          activeEngineRef.current !== 'html5'
        ) {
          if (liveIntroProbeTimerRef.current) {
            window.clearInterval(liveIntroProbeTimerRef.current);
            liveIntroProbeTimerRef.current = null;
          }
          return;
        }

        const elapsed = performance.now() - startMs;
        const cur = d.audio.currentTime || 0;
        if (elapsed > 2600 || cur >= 10) {
          finishProbe();
          return;
        }
        if (d.audio.paused || d.audio.readyState < 2) return;

        const rms = measureAnalyserRms(d.analyser, analyserScratchRef.current);
        if (rms <= 0.00001) {
          zeroSignalCount++;
          // If AudioContext produces zero data while time advances (e.g. un-CORS'd stream), restore volume right away
          if (zeroSignalCount >= 10 && cur > 0.45) {
            finishProbe();
            return;
          }
        } else {
          zeroSignalCount = 0;
        }

        if (rms >= INTRO_SILENCE_RMS) {
          loudConfirmCount++;
          if (loudConfirmCount >= 1) {
            finishProbe();
            return;
          }
        } else {
          loudConfirmCount = 0;
          if (rms > 0.00001 && cur - lastJumpTime >= 0.18) {
            const target = cur + 0.4;
            if (isUrlBufferedAhead(d.audio, target)) {
              try {
                d.audio.currentTime = target;
                lastJumpTime = target;
              } catch {
                // ignore
              }
            }
          }
        }
      }, 40);
    },
    [rampDeckGain, setDeckLevel]
  );

  const preloadNextTrack = useCallback(
    async (nextIdx: number, activeTrackIndex: number, seq: number) => {
      const nextTrackObj = queueRef.current[nextIdx];
      if (!nextTrackObj) return;
      const key = `${activeTrackIndex}:${nextIdx}:${nextTrackObj.id}`;
      if (preloadStartedForRef.current === key) return;
      preloadStartedForRef.current = key;

      const standbyId = getStandbyDeckId(activeDeckRef.current);
      clearDeckAudio(standbyId);

      const state: PreloadedTrackState = {
        forTrackIndex: activeTrackIndex,
        nextIndex: nextIdx,
        track: nextTrackObj,
        deckId: standbyId,
        mode: 'html5',
        origin: 'idle',
        introEndSec: 0,
        outroStartSec: null,
        durationSeconds: nextTrackObj.durationSeconds || 0,
        ready: false,
        loading: true,
      };
      preloadedRef.current = state;

      const isStillValid = () =>
        seq === playSeqRef.current &&
        preloadedRef.current === state &&
        currentIndexRef.current === activeTrackIndex &&
        !crossfadeInProgressRef.current;

      const skipIntroEnabled = settingsRef.current.skipSilence !== false;

      const cachedPreload = await readEncryptedAudio(nextTrackObj.id).catch(() => null);
      if (!isStillValid()) return;

      if (isOfflineRef.current || cachedPreload) {
        try {
          const cached = cachedPreload;
          if (!isStillValid()) return;
          if (!cached || !isValidAudioPayload(cached.bytes)) {
            state.loading = false;
            return;
          }

          ensureAudioGraph(eqGainsRef.current, true);
          let introEndSec = 0;
          let outroStartSec: number | null = null;

          if (skipIntroEnabled) {
            const cachedBounds = silenceBoundsCacheRef.current.get(nextTrackObj.id);
            const bounds =
              cachedBounds ||
              (await analyzeBufferSilenceBounds(cached.bytes, audioCtxRef.current, 1500));
            if (!isStillValid()) return;
            if (bounds) {
              silenceBoundsCacheRef.current.set(nextTrackObj.id, bounds);
              introEndSec = bounds.introEndSec;
              outroStartSec = bounds.outroStartSec;
              state.durationSeconds = bounds.duration || state.durationSeconds;
            }
          }

          const standby = getDeck(standbyId);
          if (!standby) return;

          const detectedMime = sniffAudioMime(cached.bytes, cached.mimeType || 'audio/mp4');
          const blob = new Blob([new Uint8Array(cached.bytes)], { type: detectedMime });
          const url = URL.createObjectURL(blob);
          standby.objectUrl = url;
          assignAudioSource(standby.audio, url);
          standby.audio.playbackRate = playbackRateRef.current;
          setDeckLevel(standbyId, 0);

          await new Promise<void>((resolve) => {
            let settled = false;
            const done = () => {
              if (settled) return;
              settled = true;
              resolve();
            };
            const timer = window.setTimeout(done, 2500);
            const onReady = () => {
              window.clearTimeout(timer);
              done();
            };
            if (standby.audio.readyState >= 1) {
              onReady();
            } else {
              standby.audio.addEventListener('loadedmetadata', onReady, { once: true });
              standby.audio.addEventListener('error', onReady, { once: true });
            }
          });

          if (!isStillValid()) {
            clearDeckAudio(standbyId);
            return;
          }

          if (introEndSec > 0) {
            try {
              standby.audio.currentTime = introEndSec;
            } catch {
              // ignore
            }
          }
          if (Number.isFinite(standby.audio.duration) && standby.audio.duration > 0) {
            state.durationSeconds = standby.audio.duration;
          }
          state.origin = 'offline_vault';
          state.mode = 'html5';
          state.introEndSec = introEndSec;
          state.outroStartSec = outroStartSec;
          state.ready = true;
          state.loading = false;
        } catch {
          state.loading = false;
        }
        return;
      }

      // Online preload
      try {
        const cachedAudioId = await resolveAudioTrackIdRef.current(nextTrackObj);
        if (!isStillValid()) return;

        ensureAudioGraph(eqGainsRef.current, true);
        const standby = getDeck(standbyId);
        if (!standby) return;

        if (isTauriRuntime() && preferNativeBlobRef.current) {
          const blobRes = await fetchNativeStreamBlob(
            cachedAudioId,
            settingsRef.current.instancePreset,
            settingsRef.current.audioQuality || 'best',
            settingsRef.current.proxyServerUrl,
            false
          );
          if (!isStillValid()) return;
          if (!blobRes.ok) {
            state.ready = false;
            state.loading = false;
            return;
          }
          const mime = sniffAudioMime(blobRes.bytes, blobRes.mimeType || 'audio/mp4');
          const blobUrl = URL.createObjectURL(
            new Blob([new Uint8Array(blobRes.bytes)], { type: mime })
          );
          standby.objectUrl = blobUrl;
          state.mode = 'html5';
          state.origin = 'newpipe_stream';
          state.streamUrl = blobUrl;
          assignAudioSource(standby.audio, blobUrl);
          standby.audio.playbackRate = playbackRateRef.current;
          setDeckLevel(standbyId, 0);
        } else {
          const info = await getStreamInfo(
            cachedAudioId,
            settingsRef.current.instancePreset,
            settingsRef.current.proxyServerUrl,
            settingsRef.current.audioQuality || 'best'
          );
          if (!isStillValid()) return;

          if (info.durationSeconds && info.durationSeconds > 0) {
            state.durationSeconds = info.durationSeconds;
          }

          if (info.playbackMode !== 'direct' || !info.streamProxyUrl) {
            state.ready = false;
            state.loading = false;
            return;
          }

          state.mode = 'html5';
          state.origin = 'newpipe_stream';
          state.streamUrl = info.streamProxyUrl;
          assignAudioSource(standby.audio, info.streamProxyUrl);
          standby.audio.playbackRate = playbackRateRef.current;
          setDeckLevel(standbyId, 0);
        }

        await new Promise<void>((resolve) => {
          let settled = false;
          const done = () => {
            if (settled) return;
            settled = true;
            resolve();
          };
          const timer = window.setTimeout(done, 4500);
          const onReady = () => {
            window.clearTimeout(timer);
            done();
          };
          if (standby.audio.readyState >= 2) {
            onReady();
          } else {
            standby.audio.addEventListener('canplay', onReady, { once: true });
            standby.audio.addEventListener('error', onReady, { once: true });
          }
        });

        if (!isStillValid()) {
          clearDeckAudio(standbyId);
          return;
        }

        // Silently scan past leading silence on the standby deck (standbyGain = 0)
        if (skipIntroEnabled && standby.webAudioConnected && standby.analyser) {
          try {
            setDeckLevel(standbyId, 0);
            standby.audio.playbackRate = 1;
            await standby.audio.play();
            const scannedIntro = await new Promise<number>((resolve) => {
              const probeStart = performance.now();
              let loudCount = 0;
              let zeroFrames = 0;
              let lastJump = -1;
              if (standbyProbeTimerRef.current) {
                window.clearInterval(standbyProbeTimerRef.current);
              }
              standbyProbeTimerRef.current = window.setInterval(() => {
                if (!isStillValid()) {
                  if (standbyProbeTimerRef.current) {
                    window.clearInterval(standbyProbeTimerRef.current);
                    standbyProbeTimerRef.current = null;
                  }
                  resolve(0);
                  return;
                }
                const cur = standby.audio.currentTime || 0;
                if (performance.now() - probeStart > 2600 || cur >= 10) {
                  if (standbyProbeTimerRef.current) {
                    window.clearInterval(standbyProbeTimerRef.current);
                    standbyProbeTimerRef.current = null;
                  }
                  resolve(cur >= 10 ? 0.5 : Math.max(0, cur - 0.05));
                  return;
                }
                const rms = measureAnalyserRms(standby.analyser, analyserScratchRef.current);
                if (rms <= 0.00001) {
                  zeroFrames++;
                  if (zeroFrames >= 10) {
                    if (standbyProbeTimerRef.current) {
                      window.clearInterval(standbyProbeTimerRef.current);
                      standbyProbeTimerRef.current = null;
                    }
                    resolve(0);
                    return;
                  }
                } else {
                  zeroFrames = 0;
                }
                if (rms >= INTRO_SILENCE_RMS) {
                  loudCount++;
                  if (loudCount >= 1) {
                    if (standbyProbeTimerRef.current) {
                      window.clearInterval(standbyProbeTimerRef.current);
                      standbyProbeTimerRef.current = null;
                    }
                    resolve(Math.max(0, cur - 0.05));
                    return;
                  }
                } else if (rms > 0.00001 && cur - lastJump >= 0.18) {
                  const target = cur + 0.4;
                  if (isUrlBufferedAhead(standby.audio, target)) {
                    try {
                      standby.audio.currentTime = target;
                      lastJump = target;
                    } catch {
                      // ignore
                    }
                  }
                }
              }, 40);
            });

            if (!isStillValid()) {
              clearDeckAudio(standbyId);
              return;
            }
            standby.audio.pause();
            standby.audio.playbackRate = playbackRateRef.current;
            const introSec = scannedIntro >= 0.18 ? scannedIntro : 0;
            try {
              standby.audio.currentTime = introSec;
            } catch {
              // ignore
            }
            state.introEndSec = introSec;
          } catch {
            // If silent play probe wasn't allowed, fallback to live intro probe during crossfade
            standby.audio.pause();
            standby.audio.playbackRate = playbackRateRef.current;
            state.introEndSec = 0;
          }
        }

        if (Number.isFinite(standby.audio.duration) && standby.audio.duration > 0) {
          state.durationSeconds = standby.audio.duration;
        }
        state.ready = true;
        state.loading = false;
      } catch {
        state.loading = false;
      }
    },
    [clearDeckAudio, ensureAudioGraph, getDeck, getStandbyDeckId, setDeckLevel]
  );

  const loadYtAndPlay = useCallback(
    async (
      videoId: string,
      initialSeekSeconds = 0,
      seq = playSeqRef.current,
      fadeInMs = 0,
      hostOverride?: 'nocookie' | 'standard'
    ) => {
      await ensureYouTubeIframeApi();
      if (seq !== playSeqRef.current || activeEngineRef.current !== 'yt') return;
      if (!ytContainerRef.current || !window.YT?.Player) {
        throw new Error('Audio embed bridge unavailable');
      }

      if (hostOverride && hostOverride !== ytHostModeRef.current) {
        ytHostModeRef.current = hostOverride;
        if (ytPlayerRef.current) {
          try {
            ytPlayerRef.current.stopVideo?.();
            ytPlayerRef.current.destroy?.();
          } catch {
            // ignore
          }
          ytPlayerRef.current = null;
          ytReadyRef.current = false;
        }
      }

      pendingYtVideoIdRef.current = videoId;
      pendingYtSeekRef.current = initialSeekSeconds > 0 ? initialSeekSeconds : 0;
      pendingYtSeqRef.current = seq;

      const startYtFadeIn = () => {
        if (ytFadeTimerRef.current) {
          window.clearInterval(ytFadeTimerRef.current);
          ytFadeTimerRef.current = null;
        }
        if (fadeInMs <= 0) {
          if (typeof ytPlayerRef.current?.setVolume === 'function') {
            ytPlayerRef.current.setVolume(Math.round(volumeRef.current * 100));
          }
          return;
        }
        const startTime = performance.now();
        if (typeof ytPlayerRef.current?.setVolume === 'function') {
          ytPlayerRef.current.setVolume(0);
        }
        ytFadeTimerRef.current = window.setInterval(() => {
          if (seq !== playSeqRef.current || activeEngineRef.current !== 'yt') {
            if (ytFadeTimerRef.current) {
              window.clearInterval(ytFadeTimerRef.current);
              ytFadeTimerRef.current = null;
            }
            return;
          }
          const p = Math.max(0, Math.min(1, (performance.now() - startTime) / fadeInMs));
          const targetVol = Math.round(volumeRef.current * 100 * Math.sin(p * Math.PI * 0.5));
          try {
            if (typeof ytPlayerRef.current?.setVolume === 'function') {
              ytPlayerRef.current.setVolume(targetVol);
            }
          } catch {
            // ignore
          }
          if (p >= 1 && ytFadeTimerRef.current) {
            window.clearInterval(ytFadeTimerRef.current);
            ytFadeTimerRef.current = null;
          }
        }, 30);
      };

      const clearYtWatchdog = () => {
        if (ytWatchdogTimerRef.current) {
          window.clearTimeout(ytWatchdogTimerRef.current);
          ytWatchdogTimerRef.current = null;
        }
      };

      const armYtWatchdog = () => {
        clearYtWatchdog();
        ytWatchdogTimerRef.current = window.setTimeout(() => {
          ytWatchdogTimerRef.current = null;
          if (seq !== playSeqRef.current || activeEngineRef.current !== 'yt') return;
          lastPlaybackErrorDetailRef.current =
            lastPlaybackErrorDetailRef.current || 'YouTube player timed out waiting for playback';
          void (async () => {
            const recovered = await recoveryFnRef.current('yt_embed');
            if (!recovered && seq === playSeqRef.current && activeEngineRef.current === 'yt') {
              setIsBuffering(false);
              setIsPlaying(false);
              setPlaybackError(lastPlaybackErrorDetailRef.current || 'Unable to play this track.');
            }
          })();
        }, 7000);
      };

      if (!ytPlayerRef.current) {
        const allowOriginParam =
          typeof window !== 'undefined' &&
          (window.location.protocol === 'https:' || window.location.protocol === 'http:');
        const mountEl = document.createElement('div');
        ytContainerRef.current.replaceChildren(mountEl);
        const embedHost =
          ytHostModeRef.current === 'standard'
            ? 'https://www.youtube.com'
            : 'https://www.youtube-nocookie.com';

        await new Promise<void>((resolve) => {
          let settled = false;
          const finishInit = () => {
            if (!settled) {
              settled = true;
              resolve();
            }
          };
          const initTimeout = window.setTimeout(finishInit, 6000);

          ytPlayerRef.current = new window.YT!.Player(mountEl, {
            host: embedHost,
            height: '100%',
            width: '100%',
            videoId,
            playerVars: {
              autoplay: 1,
              controls: 0,
              disablekb: 1,
              fs: 0,
              modestbranding: 1,
              rel: 0,
              playsinline: 1,
              enablejsapi: 1,
              ...(allowOriginParam
                ? { origin: window.location.origin, widget_referrer: window.location.href }
                : {}),
            },
            events: {
              onReady: () => {
                window.clearTimeout(initTimeout);
                ytReadyRef.current = true;
                if (
                  activeEngineRef.current !== 'yt' ||
                  pendingYtSeqRef.current !== playSeqRef.current ||
                  !pendingYtVideoIdRef.current
                ) {
                  try {
                    ytPlayerRef.current?.stopVideo?.();
                  } catch {
                    // ignore
                  }
                  finishInit();
                  return;
                }
                ytPlayerRef.current?.unMute?.();
                startYtFadeIn();
                ytPlayerRef.current?.setPlaybackRate?.(playbackRateRef.current);
                if (pendingYtVideoIdRef.current !== videoId) {
                  ytPlayerRef.current?.loadVideoById?.(pendingYtVideoIdRef.current);
                }
                if (pendingYtSeekRef.current > 0) {
                  ytPlayerRef.current?.seekTo?.(pendingYtSeekRef.current, true);
                  pendingYtSeekRef.current = 0;
                }
                ytPlayerRef.current?.playVideo?.();
                armYtWatchdog();
                finishInit();
              },
              onStateChange: (ev) => {
                const st = window.YT?.PlayerState;
                if (!st) return;
                if (activeEngineRef.current !== 'yt') {
                  if (ev.data === st.PLAYING || ev.data === st.BUFFERING) {
                    try {
                      ytPlayerRef.current?.pauseVideo?.();
                      ytPlayerRef.current?.stopVideo?.();
                    } catch {
                      // ignore
                    }
                  }
                  return;
                }
                if (ev.data === st.PLAYING) {
                  clearYtWatchdog();
                  ytPlayerRef.current?.setPlaybackRate?.(playbackRateRef.current);
                  if (pendingYtSeekRef.current > 0) {
                    const seekSec = pendingYtSeekRef.current;
                    pendingYtSeekRef.current = 0;
                    ytPlayerRef.current?.seekTo?.(seekSec, true);
                  }
                  setIsPlaying(true);
                  setIsBuffering(false);
                } else if (ev.data === st.PAUSED) {
                  clearYtWatchdog();
                  setIsPlaying(false);
                } else if (ev.data === st.BUFFERING) {
                  setIsBuffering(true);
                } else if (ev.data === st.ENDED) {
                  clearYtWatchdog();
                  handleEndedRef.current();
                }
              },
              onError: (ev) => {
                window.clearTimeout(initTimeout);
                clearYtWatchdog();
                finishInit();
                if (ev?.data) {
                  lastPlaybackErrorDetailRef.current =
                    ev.data === 150 || ev.data === 101
                      ? `YouTube blocked embedded playback (${ev.data}) and direct audio streams could not be reached`
                      : `YouTube embed error (${ev.data})`;
                }
                if (activeEngineRef.current === 'yt') {
                  void (async () => {
                    const recovered = await recoveryFnRef.current('yt_embed');
                    if (!recovered && activeEngineRef.current === 'yt') {
                      setIsBuffering(false);
                      setIsPlaying(false);
                      setPlaybackError(lastPlaybackErrorDetailRef.current || 'Unable to play this track.');
                    }
                  })();
                }
              },
            },
          });
          const spawnedIframe = ytContainerRef.current?.querySelector('iframe');
          if (spawnedIframe) {
            spawnedIframe.referrerPolicy = 'strict-origin-when-cross-origin';
          }
        });
      } else {
        if (seq !== playSeqRef.current || activeEngineRef.current !== 'yt') return;
        const startSec = initialSeekSeconds > 0 ? initialSeekSeconds : 0;
        if (ytReadyRef.current && typeof ytPlayerRef.current?.loadVideoById === 'function') {
          ytPlayerRef.current.unMute?.();
          startYtFadeIn();
          ytPlayerRef.current.loadVideoById(videoId);
          ytPlayerRef.current.setPlaybackRate?.(playbackRateRef.current);
          if (typeof ytPlayerRef.current.playVideo === 'function') {
            ytPlayerRef.current.playVideo();
          }
          armYtWatchdog();
        } else {
          pendingYtVideoIdRef.current = videoId;
          pendingYtSeekRef.current = startSec;
          await new Promise<void>((resolve) => {
            const checkTimer = window.setInterval(() => {
              if (ytReadyRef.current && typeof ytPlayerRef.current?.loadVideoById === 'function') {
                window.clearInterval(checkTimer);
                ytPlayerRef.current.unMute?.();
                startYtFadeIn();
                ytPlayerRef.current.loadVideoById(videoId);
                ytPlayerRef.current.setPlaybackRate?.(playbackRateRef.current);
                ytPlayerRef.current.playVideo?.();
                armYtWatchdog();
                resolve();
              }
            }, 50);
            window.setTimeout(() => {
              window.clearInterval(checkTimer);
              resolve();
            }, 3000);
          });
        }
      }
    },
    []
  );

  const loadYtAndPlayRef = useRef(loadYtAndPlay);
  loadYtAndPlayRef.current = loadYtAndPlay;

  const recoverOnlinePlayback = useCallback(
    async (sourceFailureReason: 'html5' | 'yt_embed'): Promise<boolean> => {
      if (isOfflineRef.current) return false;
      const activeInfo = activeOnlineTrackRef.current;
      if (!activeInfo) return false;
      const { track, seq, crossfadeInMs } = activeInfo;
      if (seq !== playSeqRef.current) return false;

      if (sourceFailureReason === 'html5' && html5RecoveryPromiseRef.current?.seq === seq) {
        return html5RecoveryPromiseRef.current.promise;
      }

      const runRecovery = async (): Promise<boolean> => {
        if (ytRecoveryStateRef.current.seq !== seq) {
          ytRecoveryStateRef.current = {
            seq,
            directTried: false,
            blobTried: false,
            ytTried: false,
            altHostTried: false,
            altTracks: null,
            altIndex: 0,
            inFlight: false,
          };
        }
        const ytState = ytRecoveryStateRef.current;
        if (sourceFailureReason === 'yt_embed') {
          if (ytState.inFlight) return true;
          ytState.inFlight = true;
        }

        const deckId = activeDeckRef.current;
        const deck = decksRef.current?.[deckId];
        if (!deck) {
          if (sourceFailureReason === 'yt_embed') ytState.inFlight = false;
          return false;
        }

        const clearHtml5Watchdog = () => {
          if (html5WatchdogTimerRef.current) {
            window.clearTimeout(html5WatchdogTimerRef.current);
            html5WatchdogTimerRef.current = null;
          }
        };

        const armHtml5Watchdog = () => {
          clearHtml5Watchdog();
          html5WatchdogTimerRef.current = window.setTimeout(() => {
            html5WatchdogTimerRef.current = null;
            if (
              seq !== playSeqRef.current ||
              activeEngineRef.current !== 'html5' ||
              activeDeckRef.current !== deckId
            ) {
              return;
            }
            const audioEl = decksRef.current?.[deckId]?.audio;
            if (audioEl && audioEl.readyState < 2 && (audioEl.currentTime || 0) < 0.05) {
              lastPlaybackErrorDetailRef.current =
                lastPlaybackErrorDetailRef.current || 'HTTP audio stream stalled before first frame';
              void recoveryFnRef.current('html5');
            }
          }, 4000);
        };

        const tryPlayDirectUrl = async (url: string, isBlobUrl: boolean): Promise<boolean> => {
          if (seq !== playSeqRef.current) return true;
          clearHtml5Watchdog();
          if (ytPlayerRef.current) {
            try {
              ytPlayerRef.current.pauseVideo?.();
              if (ytReadyRef.current) {
                ytPlayerRef.current.stopVideo?.();
              }
            } catch {
              // ignore
            }
          }
          clearDeckAudio(deckId);
          ensureAudioGraph(
            eqGainsRef.current,
            settingsRef.current.skipSilence !== false || crossfadeInMs > 0
          );
          activeEngineRef.current = 'html5';
          if (isBlobUrl) {
            deck.objectUrl = url;
          }
          assignAudioSource(deck.audio, url);
          deck.audio.playbackRate = playbackRateRef.current;
          setDeckLevel(deckId, crossfadeInMs > 0 ? 0 : 1);
          setPlaybackOrigin('newpipe_stream');
          if (!isBlobUrl) {
            armHtml5Watchdog();
          }
          await deck.audio.play();
          if (seq !== playSeqRef.current) return true;
          if (crossfadeInMs > 0) {
            rampDeckGain(deckId, 0, 1, crossfadeInMs, 'incoming');
          } else {
            setDeckLevel(deckId, 1);
          }
          setIsPlaying(true);
          setIsBuffering(false);
          return true;
        };

        const tryPlayBlobForId = async (targetVideoId: string, forceFb: boolean): Promise<boolean> => {
          if (isTauriRuntime()) {
            const blobRes = await fetchNativeStreamBlob(
              targetVideoId,
              settingsRef.current.instancePreset,
              settingsRef.current.audioQuality || 'best',
              settingsRef.current.proxyServerUrl,
              forceFb
            );
            if (seq !== playSeqRef.current) return true;
            if (blobRes.ok) {
              const mime = sniffAudioMime(blobRes.bytes, blobRes.mimeType || 'audio/mp4');
              const blobUrl = URL.createObjectURL(
                new Blob([new Uint8Array(blobRes.bytes)], { type: mime })
              );
              try {
                const played = await tryPlayDirectUrl(blobUrl, true);
                if (played) {
                  preferNativeBlobRef.current = true;
                  return true;
                }
              } catch (err) {
                URL.revokeObjectURL(blobUrl);
                lastPlaybackErrorDetailRef.current =
                  err instanceof Error ? err.message : String(err);
              }
            } else {
              lastPlaybackErrorDetailRef.current = blobRes.error;
            }
            return false;
          }

          const blobRes = await getStreamAudioBlob(
            targetVideoId,
            settingsRef.current.instancePreset,
            settingsRef.current.proxyServerUrl,
            forceFb
          );
          if (seq !== playSeqRef.current) return true;
          if (blobRes.ok && blobRes.buffer) {
            const bytes = new Uint8Array(blobRes.buffer);
            const mime = sniffAudioMime(bytes, blobRes.mimeType || 'audio/mp4');
            const blobUrl = URL.createObjectURL(new Blob([bytes], { type: mime }));
            try {
              const played = await tryPlayDirectUrl(blobUrl, true);
              if (played) return true;
            } catch (err) {
              URL.revokeObjectURL(blobUrl);
              lastPlaybackErrorDetailRef.current =
                err instanceof Error ? err.message : String(err);
            }
          } else if (blobRes.error) {
            lastPlaybackErrorDetailRef.current = blobRes.error;
          }
          return false;
        };

        const tryResolveDirectForId = async (
          targetVideoId: string,
          forceFb: boolean
        ): Promise<boolean> => {
          if (isTauriRuntime()) {
            const nativeFallback = await resolveNativeStreamInfo(
              targetVideoId,
              settingsRef.current.instancePreset,
              settingsRef.current.audioQuality || 'best',
              settingsRef.current.proxyServerUrl,
              forceFb
            );
            if (seq !== playSeqRef.current) return true;
            if (nativeFallback?.playbackMode === 'direct' && nativeFallback.streamProxyUrl) {
              try {
                const played = await tryPlayDirectUrl(nativeFallback.streamProxyUrl, false);
                if (played) return true;
              } catch (err) {
                lastPlaybackErrorDetailRef.current =
                  err instanceof Error ? err.message : String(err);
              }
            } else {
              const nativeErr = getLastNativeStreamError();
              if (nativeErr) {
                lastPlaybackErrorDetailRef.current = nativeErr;
              }
            }
          } else {
            const streamFallback = await getStreamInfo(
              targetVideoId,
              settingsRef.current.instancePreset,
              settingsRef.current.proxyServerUrl,
              settingsRef.current.audioQuality || 'best',
              forceFb
            );
            if (seq !== playSeqRef.current) return true;
            if (streamFallback.playbackMode === 'direct' && streamFallback.streamProxyUrl) {
              try {
                const played = await tryPlayDirectUrl(streamFallback.streamProxyUrl, false);
                if (played) return true;
              } catch (err) {
                lastPlaybackErrorDetailRef.current =
                  err instanceof Error ? err.message : String(err);
              }
            }
          }
          return false;
        };

        try {
          setIsBuffering(true);
          setPlaybackError(null);

          if (!isTauriRuntime() && !ytState.directTried) {
            ytState.directTried = true;
            const directOk = await tryResolveDirectForId(track.id, true);
            if (directOk || seq !== playSeqRef.current) {
              return true;
            }
          }

          // Stage 2 (CORS/Range/PNA-proof): Download/decrypt verified audio bytes and play via local blob: URL
          if (!ytState.blobTried) {
            const reuseFirstAttempt = isTauriRuntime() && ytState.directTried;
            ytState.directTried = true;
            ytState.blobTried = true;
            if (reuseFirstAttempt) {
              const reuseOk = await tryPlayBlobForId(track.id, false);
              if (reuseOk || seq !== playSeqRef.current) {
                return true;
              }
            }
            const blobOk = await tryPlayBlobForId(track.id, true);
            if (blobOk || seq !== playSeqRef.current) {
              return true;
            }
          }

          const canUseYtEmbed = !isTauriRuntime();

          if (canUseYtEmbed && sourceFailureReason === 'html5' && !ytState.ytTried && seq === playSeqRef.current) {
            ytState.ytTried = true;
            try {
              stopAllEngines();
              activeEngineRef.current = 'yt';
              setPlaybackOrigin('youtube_embed');
              await loadYtAndPlayRef.current(track.id, 0, seq, crossfadeInMs);
              return true;
            } catch {
              // fall through to embed bypass chain
            }
          }

          // Bypass Stage 3: Switch between youtube-nocookie.com and standard youtube.com host
          if (canUseYtEmbed && !ytState.altHostTried && seq === playSeqRef.current) {
            ytState.altHostTried = true;
            const altHost = ytHostModeRef.current === 'nocookie' ? 'standard' : 'nocookie';
            stopAllEngines();
            activeEngineRef.current = 'yt';
            setPlaybackOrigin('youtube_embed');
            ytState.inFlight = false;
            await loadYtAndPlayRef.current(track.id, 0, seq, crossfadeInMs, altHost);
            return true;
          }

          // Bypass Stage 4: Substitute official YouTube Music audio/Topic uploads when music video embeds are blocked
          if (ytState.altTracks === null && seq === playSeqRef.current) {
            const cleanTitle = cleanTrackTitleForFallback(track.title);
            const cleanArtist = cleanArtistForFallback(track.artist);
            const baseQuery = `${cleanTitle} ${cleanArtist}`.trim() || track.title;
            const strictCandidates: Track[] = [];
            const looseCandidates: Track[] = [];
            const seenIds = new Set<string>([track.id]);

            const pushCandidate = (cand: Track) => {
              if (!cand.id || seenIds.has(cand.id)) return;
              if (isUndesiredCoverOrKaraoke(cand.title, track.title)) return;
              seenIds.add(cand.id);
              if (matchesTrackStrictly(cand, track)) {
                strictCandidates.push(cand);
              } else {
                looseCandidates.push(cand);
              }
            };

            const songRes = await searchMusic(
              baseQuery,
              'songs',
              settingsRef.current.proxyServerUrl
            ).catch(() => ({
              tracks: [] as Track[],
              playlists: [],
              artists: [],
            }));
            for (const cand of songRes.tracks) pushCandidate(cand);

            if (strictCandidates.length < 3) {
              const broadRes = await searchMusic(
                `${baseQuery} audio`.trim(),
                'all',
                settingsRef.current.proxyServerUrl
              ).catch(() => ({ tracks: [] as Track[], playlists: [], artists: [] }));
              for (const cand of broadRes.tracks) pushCandidate(cand);
            }

            const sortAudioFirst = (list: Track[]) =>
              [...list].sort((a, b) => {
                const rank = (t: Track) => (t.isAudio === true ? 0 : t.isAudio === false ? 2 : 1);
                return rank(a) - rank(b);
              });

            const ordered = [
              ...sortAudioFirst(strictCandidates),
              ...sortAudioFirst(looseCandidates),
            ];
            ytState.altTracks = ordered.slice(0, 5);
          }

          if (seq !== playSeqRef.current) return true;

          while (ytState.altTracks && ytState.altIndex < ytState.altTracks.length) {
            const alt = ytState.altTracks[ytState.altIndex++];
            if (!alt?.id) continue;

            const directAltOk = await tryResolveDirectForId(alt.id, true);
            if (directAltOk || seq !== playSeqRef.current) {
              return true;
            }
            const blobAltOk = await tryPlayBlobForId(alt.id, true);
            if (blobAltOk || seq !== playSeqRef.current) {
              return true;
            }

            if (canUseYtEmbed) {
              stopAllEngines();
              activeEngineRef.current = 'yt';
              setPlaybackOrigin('youtube_embed');
              ytState.inFlight = false;
              await loadYtAndPlayRef.current(alt.id, 0, seq, crossfadeInMs);
              return true;
            }
          }
        } catch (err) {
          if (seq !== playSeqRef.current) return true;
          lastPlaybackErrorDetailRef.current =
            err instanceof Error ? err.message : String(err);
        } finally {
          if (sourceFailureReason === 'yt_embed') {
            ytState.inFlight = false;
          }
        }

        return false;
      };

      if (sourceFailureReason === 'html5') {
        const promise = runRecovery().finally(() => {
          if (html5RecoveryPromiseRef.current?.promise === promise) {
            html5RecoveryPromiseRef.current = null;
          }
        });
        html5RecoveryPromiseRef.current = { seq, promise };
        return promise;
      }
      return runRecovery();
    },
    [clearDeckAudio, ensureAudioGraph, rampDeckGain, setDeckLevel, stopAllEngines]
  );

  recoveryFnRef.current = recoverOnlinePlayback;

  const resolveAudioTrackId = useCallback(async (track: Track): Promise<string> => {
    if (track.isAudio === true) return track.id;
    const cached = resolvedAudioIdCacheRef.current.get(track.id);
    if (cached) return cached;

    // Fast-path: If track.id is a standard 11-char YouTube ID and not explicitly marked as a music video,
    // use it immediately without executing a blocking external search query
    if (track.isAudio !== false && /^[a-zA-Z0-9_-]{11}$/.test(track.id)) {
      resolvedAudioIdCacheRef.current.set(track.id, track.id);
      return track.id;
    }

    const cleanTitle = cleanTrackTitleForFallback(track.title);
    const cleanArtist = cleanArtistForFallback(track.artist);
    const query = `${cleanTitle} ${cleanArtist}`.trim() || track.title;
    if (!query) return track.id;

    try {
      const songRes = await Promise.race([
        searchMusic(query, 'songs', settingsRef.current.proxyServerUrl),
        new Promise<{ tracks: Track[]; playlists: never[]; artists: never[] }>((resolve) =>
          window.setTimeout(() => resolve({ tracks: [], playlists: [], artists: [] }), 1500)
        ),
      ]);
      const match =
        songRes.tracks.find(
          (cand) => Boolean(cand.id) && cand.isAudio === true && matchesTrackStrictly(cand, track)
        ) ||
        (track.isAudio !== false
          ? songRes.tracks.find(
              (cand) => Boolean(cand.id) && cand.isAudio !== false && matchesTrackStrictly(cand, track)
            )
          : undefined);
      const chosenId = match?.id || track.id;
      resolvedAudioIdCacheRef.current.set(track.id, chosenId);
      return chosenId;
    } catch {
      return track.id;
    }
  }, []);

  resolveAudioTrackIdRef.current = resolveAudioTrackId;

  const startTrack = useCallback(
    async (
      track: Track,
      initialSeekSeconds = 0,
      isResume = false,
      options?: {
        crossfadeInMs?: number;
        preserveOutgoingDeckId?: DeckId;
        skipIntroHint?: boolean;
      }
    ) => {
      const seq = ++playSeqRef.current;
      html5RecoveryPromiseRef.current = null;
      lastPlaybackErrorDetailRef.current = null;
      ytRecoveryStateRef.current = {
        seq,
        directTried: false,
        blobTried: false,
        ytTried: false,
        altHostTried: false,
        altTracks: null,
        altIndex: 0,
        inFlight: false,
      };
      const resumeAt = Math.max(0, initialSeekSeconds || 0);
      const crossfadeInMs = options?.crossfadeInMs ?? 0;
      const preserveOutgoing = options?.preserveOutgoingDeckId;
      const skipSilenceActive = settingsRef.current.skipSilence !== false;
      activeOnlineTrackRef.current = null;

      if (!isResume) {
        onTrackStartRef.current?.(track);
      }

      needsInitialLoadRef.current = false;
      pendingSeekRef.current = 0;
      silenceSkippedRef.current = resumeAt > 0 || !skipSilenceActive;
      currentOutroStartRef.current = null;
      trailingSilenceSinceRef.current = null;
      crossfadeTriggeredRef.current = false;

      if (liveIntroProbeTimerRef.current) {
        window.clearInterval(liveIntroProbeTimerRef.current);
        liveIntroProbeTimerRef.current = null;
      }
      cancelStopEcho(true);
      if (ytFadeTimerRef.current) {
        window.clearInterval(ytFadeTimerRef.current);
        ytFadeTimerRef.current = null;
      }
      if (ytWatchdogTimerRef.current) {
        window.clearTimeout(ytWatchdogTimerRef.current);
        ytWatchdogTimerRef.current = null;
      }
      if (html5WatchdogTimerRef.current) {
        window.clearTimeout(html5WatchdogTimerRef.current);
        html5WatchdogTimerRef.current = null;
      }

      setPlaybackError(null);
      setIsBuffering(true);
      setCurrentTime(resumeAt);
      setDuration(track.durationSeconds || 0);
      stopAllEngines(preserveOutgoing);

      const targetDeckId = activeDeckRef.current;

      const applyHtml5ResumeSeek = (audioEl: HTMLAudioElement, seekTarget: number) => {
        if (seekTarget <= 0) return;
        const doSeek = () => {
          if (seq !== playSeqRef.current) return;
          try {
            audioEl.currentTime = seekTarget;
          } catch {
            // ignore
          }
        };
        if (audioEl.readyState >= 1) {
          doSeek();
        } else {
          audioEl.addEventListener('loadedmetadata', doSeek, { once: true });
        }
      };

      const tryPlayVaultId = async (vaultTrackId: string): Promise<boolean> => {
        try {
          const cached = await readEncryptedAudio(vaultTrackId);
          if (seq !== playSeqRef.current) return true;
          const deck = getDeck(targetDeckId);
          if (cached && isValidAudioPayload(cached.bytes) && deck) {
            ensureAudioGraph(eqGainsRef.current, skipSilenceActive || crossfadeInMs > 0);
            let effectiveStartSec = resumeAt;

            if (resumeAt === 0 && skipSilenceActive) {
              const cachedBounds = silenceBoundsCacheRef.current.get(vaultTrackId);
              const bounds =
                cachedBounds ||
                (await analyzeBufferSilenceBounds(cached.bytes, audioCtxRef.current, 450));
              if (seq !== playSeqRef.current) return true;
              if (bounds) {
                silenceBoundsCacheRef.current.set(vaultTrackId, bounds);
                effectiveStartSec = bounds.introEndSec;
                currentOutroStartRef.current = bounds.outroStartSec;
                silenceSkippedRef.current = true;
              }
            }

            activeEngineRef.current = 'html5';
            const detectedMime = sniffAudioMime(cached.bytes, cached.mimeType || 'audio/mp4');
            const blob = new Blob([new Uint8Array(cached.bytes)], { type: detectedMime });
            const url = URL.createObjectURL(blob);
            deck.objectUrl = url;
            assignAudioSource(deck.audio, url);
            deck.audio.playbackRate = playbackRateRef.current;
            setDeckLevel(targetDeckId, crossfadeInMs > 0 ? 0 : 1);
            setPlaybackOrigin('offline_vault');
            applyHtml5ResumeSeek(deck.audio, effectiveStartSec);
            await deck.audio.play();
            if (seq !== playSeqRef.current) return true;

            if (
              effectiveStartSec > 0 &&
              Math.abs((deck.audio.currentTime || 0) - effectiveStartSec) > 0.35
            ) {
              try {
                deck.audio.currentTime = effectiveStartSec;
              } catch {
                // ignore
              }
            }
            setCurrentTime(effectiveStartSec);

            if (crossfadeInMs > 0) {
              rampDeckGain(targetDeckId, 0, 1, crossfadeInMs, 'incoming');
            } else if (effectiveStartSec > 0 && skipSilenceActive) {
              rampDeckGain(targetDeckId, 0.15, 1, 80, 'incoming');
            }

            setIsPlaying(true);
            setIsBuffering(false);
            return true;
          }
        } catch {
          if (seq !== playSeqRef.current) return true;
        }
        return false;
      };

      // Encrypted offline vault playback (also used as instant local fast-path when already downloaded while online)
      if (await tryPlayVaultId(track.id)) {
        return;
      }
      if (seq !== playSeqRef.current) return;

      if (isOfflineRef.current) {
        setIsBuffering(false);
        setIsPlaying(false);
        setPlaybackOrigin('idle');
        setPlaybackError(
          `"${track.title}" is not downloaded or incomplete in your offline cache. Please connect online to download it.`
        );
        return;
      }

      // Online playback — always resolve official audio-only version when track is a music video or unverified
      if (!isTauriRuntime()) {
        void ensureYouTubeIframeApi().catch(() => {});
      }
      const playVideoId = await resolveAudioTrackId(track);
      if (seq !== playSeqRef.current) return;

      if (playVideoId !== track.id && (await tryPlayVaultId(playVideoId))) {
        return;
      }
      if (seq !== playSeqRef.current) return;

      const resolvedTrack: Track =
        playVideoId !== track.id ? { ...track, id: playVideoId, isAudio: true } : track;
      activeOnlineTrackRef.current = { track: resolvedTrack, seq, crossfadeInMs };
      try {
        const deck = getDeck(targetDeckId);
        if (isTauriRuntime() && preferNativeBlobRef.current && deck) {
          ytRecoveryStateRef.current.directTried = true;
          const blobRes = await fetchNativeStreamBlob(
            playVideoId,
            settingsRef.current.instancePreset,
            settingsRef.current.audioQuality || 'best',
            settingsRef.current.proxyServerUrl,
            false
          );
          if (seq !== playSeqRef.current) return;
          if (!blobRes.ok) {
            lastPlaybackErrorDetailRef.current = blobRes.error;
            throw new Error(blobRes.error);
          }
          const mime = sniffAudioMime(blobRes.bytes, blobRes.mimeType || 'audio/mp4');
          const blobUrl = URL.createObjectURL(
            new Blob([new Uint8Array(blobRes.bytes)], { type: mime })
          );
          ensureAudioGraph(eqGainsRef.current, skipSilenceActive || crossfadeInMs > 0);
          activeEngineRef.current = 'html5';
          deck.objectUrl = blobUrl;
          assignAudioSource(deck.audio, blobUrl);
          deck.audio.playbackRate = playbackRateRef.current;
          setDeckLevel(targetDeckId, crossfadeInMs > 0 ? 0 : 1);
          setPlaybackOrigin('newpipe_stream');
          applyHtml5ResumeSeek(deck.audio, resumeAt);
          await deck.audio.play();
          if (seq !== playSeqRef.current) return;

          if (resumeAt > 0 && Math.abs((deck.audio.currentTime || 0) - resumeAt) > 1.5) {
            try {
              deck.audio.currentTime = resumeAt;
            } catch {
              // ignore
            }
          }

          if (resumeAt === 0 && skipSilenceActive) {
            startLiveIntroProbe(targetDeckId, seq, crossfadeInMs);
          } else if (crossfadeInMs > 0) {
            rampDeckGain(targetDeckId, 0, 1, crossfadeInMs, 'incoming');
          }

          setIsPlaying(true);
          setIsBuffering(false);
          return;
        }

        const info = await getStreamInfo(
          playVideoId,
          settingsRef.current.instancePreset,
          settingsRef.current.proxyServerUrl,
          settingsRef.current.audioQuality || 'best'
        );
        if (seq !== playSeqRef.current) return;

        if (info.durationSeconds && info.durationSeconds > 0) {
          setDuration(info.durationSeconds);
        }

        if (info.playbackMode === 'direct' && info.streamProxyUrl && deck) {
          ytRecoveryStateRef.current.directTried = true;
          ensureAudioGraph(eqGainsRef.current, skipSilenceActive || crossfadeInMs > 0);
          activeEngineRef.current = 'html5';
          if (info.streamProxyUrl.startsWith('blob:')) {
            deck.objectUrl = info.streamProxyUrl;
          }
          assignAudioSource(deck.audio, info.streamProxyUrl);
          deck.audio.playbackRate = playbackRateRef.current;
          setDeckLevel(targetDeckId, crossfadeInMs > 0 ? 0 : 1);
          setPlaybackOrigin('newpipe_stream');
          applyHtml5ResumeSeek(deck.audio, resumeAt);

          if (!info.streamProxyUrl.startsWith('blob:')) {
            html5WatchdogTimerRef.current = window.setTimeout(() => {
              html5WatchdogTimerRef.current = null;
              if (
                seq !== playSeqRef.current ||
                activeEngineRef.current !== 'html5' ||
                activeDeckRef.current !== targetDeckId
              ) {
                return;
              }
              const audioEl = decksRef.current?.[targetDeckId]?.audio;
              if (audioEl && audioEl.readyState < 2 && (audioEl.currentTime || 0) < 0.05) {
                lastPlaybackErrorDetailRef.current =
                  lastPlaybackErrorDetailRef.current || 'HTTP audio stream stalled before first frame';
                void recoveryFnRef.current('html5');
              }
            }, 4000);
          }

          await deck.audio.play();
          if (seq !== playSeqRef.current) return;

          if (resumeAt > 0 && Math.abs((deck.audio.currentTime || 0) - resumeAt) > 1.5) {
            try {
              deck.audio.currentTime = resumeAt;
            } catch {
              // ignore
            }
          }

          if (resumeAt === 0 && skipSilenceActive) {
            startLiveIntroProbe(targetDeckId, seq, crossfadeInMs);
          } else if (crossfadeInMs > 0) {
            rampDeckGain(targetDeckId, 0, 1, crossfadeInMs, 'incoming');
          }

          setIsPlaying(true);
          setIsBuffering(false);
          return;
        }

        if (isTauriRuntime()) {
          const nativeErr = getLastNativeStreamError();
          if (nativeErr) {
            lastPlaybackErrorDetailRef.current = nativeErr;
          }
          const recovered = await recoverOnlinePlayback('html5');
          if (recovered || seq !== playSeqRef.current) return;
          setIsBuffering(false);
          setIsPlaying(false);
          setPlaybackError(
            lastPlaybackErrorDetailRef.current || 'Unable to stream track over current connection'
          );
          return;
        }

        stopAllEngines(preserveOutgoing);
        activeEngineRef.current = 'yt';
        setPlaybackOrigin('youtube_embed');
        const ytSeek =
          resumeAt > 0
            ? resumeAt
            : skipSilenceActive && options?.skipIntroHint && (info.durationSeconds || track.durationSeconds || 0) > 18
              ? 1.4
              : 0;
        await loadYtAndPlay(playVideoId, ytSeek, seq, crossfadeInMs);
      } catch (err) {
        if (seq !== playSeqRef.current) return;
        lastPlaybackErrorDetailRef.current =
          (err instanceof Error ? err.message : null) ||
          getLastNativeStreamError() ||
          lastPlaybackErrorDetailRef.current;
        const recovered = await recoverOnlinePlayback('html5');
        if (recovered || seq !== playSeqRef.current) return;
        setIsBuffering(false);
        setIsPlaying(false);
        setPlaybackError(
          lastPlaybackErrorDetailRef.current || 'Unable to stream track over current connection'
        );
      }
    },
    [
      cancelStopEcho,
      ensureAudioGraph,
      getDeck,
      loadYtAndPlay,
      rampDeckGain,
      recoverOnlinePlayback,
      resolveAudioTrackId,
      setDeckLevel,
      startLiveIntroProbe,
      stopAllEngines,
    ]
  );

  const executeAutoTransition = useCallback(
    (nextIdx: number) => {
      if (crossfadeInProgressRef.current) return;
      const q = queueRef.current;
      const nextTrackObj = q[nextIdx];
      if (!nextTrackObj) return;

      const pre = preloadedRef.current;
      const outgoingId = activeDeckRef.current;
      const outgoingDeck = getDeck(outgoingId);
      const isHtml5Now = activeEngineRef.current === 'html5' && Boolean(outgoingDeck);
      const useCrossfade = settingsRef.current.autoMix === true;
      const fadeDurationMs = AUTO_CROSSFADE_MS;

      // Case 1: Preloaded HTML5 standby deck cued past intro silence
      if (
        isHtml5Now &&
        pre &&
        pre.ready &&
        pre.nextIndex === nextIdx &&
        pre.track.id === nextTrackObj.id &&
        pre.mode === 'html5' &&
        pre.deckId !== outgoingId
      ) {
        const incomingId = pre.deckId;
        const incomingDeck = getDeck(incomingId);
        if (incomingDeck) {
          clearTransitionTimers();
          const seq = ++playSeqRef.current;
          preloadedRef.current = null;
          preloadStartedForRef.current = null;

          activeDeckRef.current = incomingId;
          activeEngineRef.current = 'html5';
          activeOnlineTrackRef.current =
            pre.origin === 'newpipe_stream'
              ? { track: nextTrackObj, seq, crossfadeInMs: useCrossfade ? fadeDurationMs : 0 }
              : null;
          silenceSkippedRef.current = true;
          currentOutroStartRef.current = pre.outroStartSec;
          trailingSilenceSinceRef.current = null;
          crossfadeTriggeredRef.current = false;
          needsInitialLoadRef.current = false;
          pendingSeekRef.current = 0;

          setCurrentIndex(nextIdx);
          onTrackStartRef.current?.(nextTrackObj);
          setPlaybackOrigin(pre.origin);
          setPlaybackError(null);
          setDuration(pre.durationSeconds || nextTrackObj.durationSeconds || 0);
          setCurrentTime(pre.introEndSec);

          try {
            if (
              pre.introEndSec > 0 &&
              Math.abs((incomingDeck.audio.currentTime || 0) - pre.introEndSec) > 0.3
            ) {
              incomingDeck.audio.currentTime = pre.introEndSec;
            }
            incomingDeck.audio.playbackRate = playbackRateRef.current;

            // If Auto Mix is OFF, switch instantaneously with NO crossfade transition
            if (!useCrossfade) {
              clearDeckAudio(outgoingId);
              setDeckLevel(incomingId, 1);
              void incomingDeck.audio.play();
              setIsPlaying(true);
              setIsBuffering(false);
              return;
            }

            crossfadeInProgressRef.current = true;
            setDeckLevel(incomingId, 0);
            void incomingDeck.audio.play();
            setIsPlaying(true);
            setIsBuffering(false);
          } catch {
            crossfadeInProgressRef.current = false;
            void startTrack(nextTrackObj, pre.introEndSec, false, {
              crossfadeInMs: useCrossfade ? fadeDurationMs : 0,
              skipIntroHint: true,
            });
            return;
          }

          const startTime = performance.now();
          const outStartLevel = outgoingDeck?.level ?? 1;
          crossfadeTimerRef.current = window.setInterval(() => {
            if (seq !== playSeqRef.current) {
              if (crossfadeTimerRef.current) {
                window.clearInterval(crossfadeTimerRef.current);
                crossfadeTimerRef.current = null;
              }
              clearDeckAudio(outgoingId);
              crossfadeInProgressRef.current = false;
              return;
            }
            const p = Math.max(0, Math.min(1, (performance.now() - startTime) / fadeDurationMs));
            const outFactor = outStartLevel * Math.cos(p * Math.PI * 0.5);
            const inFactor = Math.sin(p * Math.PI * 0.5);
            setDeckLevel(outgoingId, outFactor);
            setDeckLevel(incomingId, inFactor);

            if (p >= 1) {
              if (crossfadeTimerRef.current) {
                window.clearInterval(crossfadeTimerRef.current);
                crossfadeTimerRef.current = null;
              }
              clearDeckAudio(outgoingId);
              setDeckLevel(incomingId, 1);
              crossfadeInProgressRef.current = false;
            }
          }, 25);
          return;
        }
      }

      // Case 2: No crossfade (Auto Mix OFF) -> instant cut to next track past silent intro
      if (!useCrossfade) {
        clearTransitionTimers();
        setCurrentIndex(nextIdx);
        void startTrack(nextTrackObj, 0, false, {
          crossfadeInMs: 0,
          skipIntroHint: true,
        });
        return;
      }

      // Case 3: Auto Mix ON with outgoing HTML5 -> crossfade while starting next track on standby deck
      if (isHtml5Now) {
        clearTransitionTimers();
        crossfadeInProgressRef.current = true;
        const incomingId = getStandbyDeckId(outgoingId);
        activeDeckRef.current = incomingId;
        setCurrentIndex(nextIdx);
        rampDeckGain(outgoingId, outgoingDeck?.level ?? 1, 0, fadeDurationMs, 'outgoing', () => {
          clearDeckAudio(outgoingId);
          crossfadeInProgressRef.current = false;
        });
        void startTrack(nextTrackObj, 0, false, {
          crossfadeInMs: fadeDurationMs,
          preserveOutgoingDeckId: outgoingId,
          skipIntroHint: true,
        });
        return;
      }

      // Case 4: Auto Mix ON with outgoing YouTube embed -> fade down, then fade next track in
      if (activeEngineRef.current === 'yt' && ytPlayerRef.current) {
        clearTransitionTimers();
        crossfadeInProgressRef.current = true;
        const startTime = performance.now();
        const ytStartVol = Math.round(volumeRef.current * 100);
        const fadeOutMs = 1100;
        ytFadeTimerRef.current = window.setInterval(() => {
          const p = Math.max(0, Math.min(1, (performance.now() - startTime) / fadeOutMs));
          try {
            ytPlayerRef.current?.setVolume(Math.round(ytStartVol * Math.cos(p * Math.PI * 0.5)));
          } catch {
            // ignore
          }
          if (p >= 1) {
            if (ytFadeTimerRef.current) {
              window.clearInterval(ytFadeTimerRef.current);
              ytFadeTimerRef.current = null;
            }
            crossfadeInProgressRef.current = false;
            setCurrentIndex(nextIdx);
            void startTrack(nextTrackObj, 0, false, {
              crossfadeInMs: 1100,
              skipIntroHint: true,
            });
          }
        }, 30);
      }
    },
    [
      clearDeckAudio,
      clearTransitionTimers,
      getDeck,
      getStandbyDeckId,
      rampDeckGain,
      setDeckLevel,
      startTrack,
    ]
  );

  // Keep refs updated for audio event callbacks
  const executeAutoTransitionRef = useRef(executeAutoTransition);
  executeAutoTransitionRef.current = executeAutoTransition;
  const preloadNextTrackRef = useRef(preloadNextTrack);
  preloadNextTrackRef.current = preloadNextTrack;
  const pickNextIndexRef = useRef(pickNextIndex);
  pickNextIndexRef.current = pickNextIndex;

  useEffect(() => {
    const createDeck = (id: DeckId): DeckNodes => {
      const audio = new Audio();
      audio.preload = 'auto';
      audio.volume = volumeRef.current;
      audio.playbackRate = playbackRateRef.current;
      return {
        id,
        audio,
        objectUrl: null,
        source: null,
        analyser: null,
        gain: null,
        webAudioConnected: false,
        level: id === 'A' ? 1 : 0,
      };
    };

    const deckA = createDeck('A');
    const deckB = createDeck('B');
    decksRef.current = { A: deckA, B: deckB };

    const cleanups: Array<() => void> = [];

    (['A', 'B'] as const).forEach((deckId) => {
      const deck = deckId === 'A' ? deckA : deckB;
      const audio = deck.audio;

      const onTime = () => {
        if (activeEngineRef.current !== 'html5' || activeDeckRef.current !== deckId) {
          return;
        }
        const cur = audio.currentTime || 0;
        setCurrentTime(cur);
        const dur =
          Number.isFinite(audio.duration) && audio.duration > 0
            ? audio.duration
            : durationRef.current;
        if (dur > 0) {
          setDuration(dur);
        }

        const skipSilenceOn = settingsRef.current.skipSilence !== false;
        const autoMixOn = settingsRef.current.autoMix === true;
        if ((!skipSilenceOn && !autoMixOn) || dur <= 12) return;

        const nextIdx = pickNextIndexRef.current();
        if (nextIdx === null) return;

        // Preload upcoming track when within last 12 seconds
        if (dur - cur <= 12) {
          void preloadNextTrackRef.current(nextIdx, currentIndexRef.current, playSeqRef.current);
        }

        if (crossfadeTriggeredRef.current || crossfadeInProgressRef.current) return;

        // With Auto Mix ON: trigger crossfade ~2.35s before end (or earlier on trailing silence)
        // Without Auto Mix (Skip Silence ON): only cut early on detected trailing silence or right at track end (0.25s)
        let shouldTrigger = false;
        if (autoMixOn && dur - cur <= 2.35) {
          shouldTrigger = true;
        } else if (!autoMixOn && skipSilenceOn && dur - cur <= 0.25) {
          shouldTrigger = true;
        } else if (
          skipSilenceOn &&
          currentOutroStartRef.current !== null &&
          cur >= currentOutroStartRef.current &&
          dur - cur <= 15
        ) {
          shouldTrigger = true;
        } else if (skipSilenceOn && cur > dur * 0.65 && dur - cur <= 12 && deck.webAudioConnected) {
          const rms = measureAnalyserRms(deck.analyser, analyserScratchRef.current);
          if (rms > 0.00001 && rms < OUTRO_SILENCE_RMS) {
            if (trailingSilenceSinceRef.current === null) {
              trailingSilenceSinceRef.current = performance.now();
            } else if (performance.now() - trailingSilenceSinceRef.current >= 320) {
              shouldTrigger = true;
            }
          } else {
            trailingSilenceSinceRef.current = null;
          }
        }

        if (shouldTrigger) {
          crossfadeTriggeredRef.current = true;
          executeAutoTransitionRef.current(nextIdx);
        }
      };

      const onPlay = () => {
        if (activeEngineRef.current !== 'html5' || activeDeckRef.current !== deckId) {
          return;
        }
        if (html5WatchdogTimerRef.current) {
          window.clearTimeout(html5WatchdogTimerRef.current);
          html5WatchdogTimerRef.current = null;
        }
        if (audioCtxRef.current?.state === 'suspended') {
          void audioCtxRef.current.resume().catch(() => {});
        }
        setPlaybackError(null);
        setIsPlaying(true);
        setIsBuffering(false);
      };

      const onPause = () => {
        if (activeEngineRef.current === 'html5' && activeDeckRef.current === deckId) {
          if (html5WatchdogTimerRef.current) {
            window.clearTimeout(html5WatchdogTimerRef.current);
            html5WatchdogTimerRef.current = null;
          }
          setIsPlaying(false);
        }
      };

      const onWaiting = () => {
        if (activeEngineRef.current === 'html5' && activeDeckRef.current === deckId) {
          setIsBuffering(true);
        }
      };

      const onCanPlay = () => {
        if (activeEngineRef.current === 'html5' && activeDeckRef.current === deckId) {
          if (html5WatchdogTimerRef.current) {
            window.clearTimeout(html5WatchdogTimerRef.current);
            html5WatchdogTimerRef.current = null;
          }
          setIsBuffering(false);
        }
      };

      const onEnded = () => {
        if (activeEngineRef.current === 'html5' && activeDeckRef.current === deckId) {
          if (html5WatchdogTimerRef.current) {
            window.clearTimeout(html5WatchdogTimerRef.current);
            html5WatchdogTimerRef.current = null;
          }
          handleEndedRef.current();
        }
      };

      const onError = () => {
        if (
          activeEngineRef.current === 'html5' &&
          activeDeckRef.current === deckId &&
          audio.getAttribute('src')
        ) {
          if (html5WatchdogTimerRef.current) {
            window.clearTimeout(html5WatchdogTimerRef.current);
            html5WatchdogTimerRef.current = null;
          }
          const mediaErr = audio.error;
          const codeLabel =
            mediaErr?.code === 1
              ? 'Playback aborted'
              : mediaErr?.code === 2
                ? 'Audio stream network error'
                : mediaErr?.code === 3
                  ? 'Audio stream decode error'
                  : mediaErr?.code === 4
                    ? 'Audio source unsupported or unreachable'
                    : 'Audio playback error';
          lastPlaybackErrorDetailRef.current =
            mediaErr?.message ? `${codeLabel}: ${mediaErr.message}` : codeLabel;

          if (isOfflineRef.current) {
            setIsBuffering(false);
            setIsPlaying(false);
            setPlaybackError(
              'Offline audio could not be decoded. The download may be incomplete or damaged; please delete and redownload it in online mode.'
            );
          } else {
            void (async () => {
              const recovered = await recoveryFnRef.current('html5');
              if (!recovered && activeEngineRef.current === 'html5' && activeDeckRef.current === deckId) {
                setIsBuffering(false);
                setIsPlaying(false);
                setPlaybackError(lastPlaybackErrorDetailRef.current || 'Audio stream failed to decode.');
              }
            })();
          }
        }
      };

      audio.addEventListener('timeupdate', onTime);
      audio.addEventListener('playing', onPlay);
      audio.addEventListener('pause', onPause);
      audio.addEventListener('waiting', onWaiting);
      audio.addEventListener('canplay', onCanPlay);
      audio.addEventListener('ended', onEnded);
      audio.addEventListener('error', onError);

      cleanups.push(() => {
        audio.removeEventListener('timeupdate', onTime);
        audio.removeEventListener('playing', onPlay);
        audio.removeEventListener('pause', onPause);
        audio.removeEventListener('waiting', onWaiting);
        audio.removeEventListener('canplay', onCanPlay);
        audio.removeEventListener('ended', onEnded);
        audio.removeEventListener('error', onError);
        audio.pause();
        audio.removeAttribute('src');
        if (deck.objectUrl) {
          URL.revokeObjectURL(deck.objectUrl);
          deck.objectUrl = null;
        }
      });
    });

    return () => {
      cleanups.forEach((fn) => fn());
      clearTransitionTimers();
      eqConnectedRef.current = false;
      void audioCtxRef.current?.close().catch(() => {});
      audioCtxRef.current = null;
      decksRef.current = null;
    };
  }, [clearTransitionTimers]);

  // Poll YouTube IFrame player progress + trigger preload & crossfade transition
  useEffect(() => {
    const interval = window.setInterval(() => {
      if (activeEngineRef.current === 'yt' && ytPlayerRef.current && ytReadyRef.current) {
        try {
          const t = ytPlayerRef.current.getCurrentTime();
          const d = ytPlayerRef.current.getDuration();
          if (Number.isFinite(t)) {
            setCurrentTime(t);
          }
          if (Number.isFinite(d) && d > 0) {
            setDuration(d);
          }
          const skipSilenceOn = settingsRef.current.skipSilence !== false;
          const autoMixOn = settingsRef.current.autoMix === true;
          if (
            (skipSilenceOn || autoMixOn) &&
            Number.isFinite(t) &&
            Number.isFinite(d) &&
            d > 14 &&
            !crossfadeTriggeredRef.current &&
            !crossfadeInProgressRef.current
          ) {
            const nextIdx = pickNextIndexRef.current();
            if (nextIdx !== null) {
              if (d - t <= 12) {
                void preloadNextTrackRef.current(
                  nextIdx,
                  currentIndexRef.current,
                  playSeqRef.current
                );
              }
              if (autoMixOn && d - t <= 2.4 && d - t > 0.2) {
                crossfadeTriggeredRef.current = true;
                executeAutoTransitionRef.current(nextIdx);
              } else if (!autoMixOn && skipSilenceOn && d - t <= 0.35 && d - t > 0.05) {
                crossfadeTriggeredRef.current = true;
                executeAutoTransitionRef.current(nextIdx);
              }
            }
          }
        } catch {
          // ignore
        }
      }
    }, 250);
    return () => window.clearInterval(interval);
  }, []);

  const restoreTrack = useCallback(
    (track: Track, resumeSeconds: number = 0, restoredQueue?: Track[]) => {
      playSeqRef.current++;
      clearTransitionTimers();
      activeOnlineTrackRef.current = null;
      stopAllEngines();
      const clampedSeek =
        track.durationSeconds && track.durationSeconds > 0
          ? Math.max(0, Math.min(resumeSeconds || 0, Math.max(0, track.durationSeconds - 1)))
          : Math.max(0, resumeSeconds || 0);
      const nextQueue = restoredQueue && restoredQueue.length > 0 ? restoredQueue : [track];
      const idx = nextQueue.findIndex((t) => t.id === track.id);
      setQueue(nextQueue);
      setCurrentIndex(idx >= 0 ? idx : 0);
      setIsPlaying(false);
      setIsBuffering(false);
      setPlaybackOrigin('idle');
      setPlaybackError(null);
      setDuration(track.durationSeconds || 0);
      setCurrentTime(clampedSeek);
      needsInitialLoadRef.current = true;
      pendingSeekRef.current = clampedSeek;
    },
    [clearTransitionTimers, stopAllEngines]
  );

  const playTrack = useCallback(
    (track: Track, newQueue?: Track[]) => {
      unlockAudioContext();
      clearTransitionTimers();
      needsInitialLoadRef.current = false;
      pendingSeekRef.current = 0;
      if (newQueue && newQueue.length > 0) {
        const idx = newQueue.findIndex((t) => t.id === track.id);
        setQueue(newQueue);
        setCurrentIndex(idx >= 0 ? idx : 0);
      } else {
        setQueue((prev) => {
          const idx = prev.findIndex((t) => t.id === track.id);
          if (idx >= 0) {
            setCurrentIndex(idx);
            return prev;
          }
          const updated = [track, ...prev];
          setCurrentIndex(0);
          return updated;
        });
      }
      void startTrack(track);
    },
    [clearTransitionTimers, startTrack, unlockAudioContext]
  );

  const addToQueue = useCallback((tracksToAdd: Track[]) => {
    if (tracksToAdd.length === 0) return;
    setQueue((prev) => {
      const existing = new Set(prev.map((t) => t.id));
      const fresh = tracksToAdd.filter((t) => !existing.has(t.id));
      if (fresh.length === 0) return prev;
      return [...prev, ...fresh];
    });
  }, []);

  const nextTrack = useCallback(() => {
    unlockAudioContext();
    const q = queueRef.current;
    const idx = currentIndexRef.current;
    const rep = repeatRef.current;
    const shuf = shuffleRef.current;
    if (q.length === 0) return;

    if (rep === 'one' && q[idx]) {
      clearTransitionTimers();
      void startTrack(q[idx]);
      return;
    }

    let nextIdx = idx + 1;
    if ((shuf || settingsRef.current.autoMix) && q.length > 1) {
      let tries = 0;
      do {
        nextIdx = Math.floor(Math.random() * q.length);
        tries++;
      } while (nextIdx === idx && tries < 8);
    } else if (nextIdx >= q.length) {
      if (rep === 'all') {
        nextIdx = 0;
      } else {
        clearTransitionTimers();
        setIsPlaying(false);
        return;
      }
    }

    const nextObj = q[nextIdx];
    if (!nextObj) return;

    const pre = preloadedRef.current;
    const useCrossfade = isPlayingRef.current && settingsRef.current.autoMix === true;

    if (useCrossfade) {
      // If next track happens to be preloaded & ready, use zero-gap dual-deck crossfade
      if (
        activeEngineRef.current === 'html5' &&
        pre &&
        pre.ready &&
        pre.nextIndex === nextIdx &&
        pre.track.id === nextObj.id &&
        pre.mode === 'html5'
      ) {
        executeAutoTransition(nextIdx);
        return;
      }

      if (activeEngineRef.current === 'html5') {
        const outgoingId = activeDeckRef.current;
        const outgoingDeck = getDeck(outgoingId);
        const incomingId = getStandbyDeckId(outgoingId);
        clearTransitionTimers();
        activeDeckRef.current = incomingId;
        setCurrentIndex(nextIdx);

        if (outgoingDeck && !outgoingDeck.audio.paused) {
          rampDeckGain(
            outgoingId,
            outgoingDeck.level || 1,
            0,
            MANUAL_CROSSFADE_MS,
            'outgoing',
            () => {
              clearDeckAudio(outgoingId);
            }
          );
          void startTrack(nextObj, 0, false, {
            crossfadeInMs: MANUAL_CROSSFADE_MS,
            preserveOutgoingDeckId: outgoingId,
            skipIntroHint: true,
          });
        } else {
          void startTrack(nextObj, 0, false, {
            crossfadeInMs: 850,
            skipIntroHint: true,
          });
        }
        return;
      }

      if (activeEngineRef.current === 'yt' && ytPlayerRef.current) {
        clearTransitionTimers();
        const ytStartVol = Math.round(volumeRef.current * 100);
        const startTime = performance.now();
        const fadeOutMs = 550;
        ytFadeTimerRef.current = window.setInterval(() => {
          const p = Math.max(0, Math.min(1, (performance.now() - startTime) / fadeOutMs));
          try {
            ytPlayerRef.current?.setVolume(Math.round(ytStartVol * (1 - p)));
          } catch {
            // ignore
          }
          if (p >= 1) {
            if (ytFadeTimerRef.current) {
              window.clearInterval(ytFadeTimerRef.current);
              ytFadeTimerRef.current = null;
            }
            setCurrentIndex(nextIdx);
            void startTrack(nextObj, 0, false, {
              crossfadeInMs: 900,
              skipIntroHint: true,
            });
          }
        }, 25);
        return;
      }
    }

    // No crossfade (Auto Mix OFF): instant gapless switch (skips intro silence if Skip Silence is ON)
    if (
      activeEngineRef.current === 'html5' &&
      pre &&
      pre.ready &&
      pre.nextIndex === nextIdx &&
      pre.track.id === nextObj.id &&
      pre.mode === 'html5'
    ) {
      executeAutoTransition(nextIdx);
      return;
    }

    clearTransitionTimers();
    setCurrentIndex(nextIdx);
    void startTrack(nextObj, 0, false, {
      crossfadeInMs: 0,
      skipIntroHint: settingsRef.current.skipSilence !== false,
    });
  }, [
    clearDeckAudio,
    clearTransitionTimers,
    executeAutoTransition,
    getDeck,
    getStandbyDeckId,
    rampDeckGain,
    startTrack,
    unlockAudioContext,
  ]);

  useEffect(() => {
    handleEndedRef.current = nextTrack;
    nextTrackRef.current = nextTrack;
  }, [nextTrack]);

  const prevTrack = useCallback(() => {
    unlockAudioContext();
    const q = queueRef.current;
    const idx = currentIndexRef.current;
    if (q.length === 0) return;

    if (currentTime > 3) {
      if (needsInitialLoadRef.current) {
        pendingSeekRef.current = 0;
        setCurrentTime(0);
        return;
      }
      if (activeEngineRef.current === 'html5') {
        const deck = getDeck(activeDeckRef.current);
        if (deck) deck.audio.currentTime = 0;
      } else if (activeEngineRef.current === 'yt') {
        if (ytPlayerRef.current && ytReadyRef.current && typeof ytPlayerRef.current.seekTo === 'function') {
          ytPlayerRef.current.seekTo(0, true);
        } else {
          pendingYtSeekRef.current = 0;
        }
      }
      setCurrentTime(0);
      return;
    }

    clearTransitionTimers();
    const prevIdx = idx - 1 < 0 ? q.length - 1 : idx - 1;
    setCurrentIndex(prevIdx);
    void startTrack(q[prevIdx]);
  }, [clearTransitionTimers, currentTime, getDeck, startTrack, unlockAudioContext]);

  const togglePlay = useCallback(() => {
    unlockAudioContext();
    const q = queueRef.current;
    const idx = currentIndexRef.current;
    const track = idx >= 0 && idx < q.length ? q[idx] : null;
    if (!track) return;

    if (needsInitialLoadRef.current) {
      const seekSec = pendingSeekRef.current;
      needsInitialLoadRef.current = false;
      pendingSeekRef.current = 0;
      void startTrack(track, seekSec, true, { crossfadeInMs: 0 });
      return;
    }

    // If paused mid-crossfade, cancel outgoing fade cleanly
    if (crossfadeInProgressRef.current) {
      clearTransitionTimers();
      const standbyId = getStandbyDeckId(activeDeckRef.current);
      clearDeckAudio(standbyId);
      setDeckLevel(activeDeckRef.current, 1);
    }

    if (isEchoingOutRef.current || isFadingOutRef.current) {
      cancelStopEcho(false);
      const activeId = activeDeckRef.current;
      const activeDeck = getDeck(activeId);
      if (activeEngineRef.current === 'html5' && activeDeck) {
        if (audioCtxRef.current?.state === 'suspended') {
          void audioCtxRef.current.resume().catch(() => {});
        }
        setDeckLevel(activeId, 1);
        if (activeDeck.audio.paused) {
          void activeDeck.audio.play();
        } else {
          setIsPlaying(true);
        }
      } else if (
        activeEngineRef.current === 'yt' &&
        ytPlayerRef.current &&
        ytReadyRef.current &&
        typeof ytPlayerRef.current.playVideo === 'function'
      ) {
        if (ytFadeTimerRef.current) {
          window.clearInterval(ytFadeTimerRef.current);
          ytFadeTimerRef.current = null;
        }
        const targetVol = Math.round(volumeRef.current * 100);
        ytPlayerRef.current.setVolume?.(targetVol);
        ytPlayerRef.current.playVideo();
        setIsPlaying(true);
      }
      return;
    }

    const activeId = activeDeckRef.current;
    const activeDeck = getDeck(activeId);
    const isCurrentlyPlaying =
      activeEngineRef.current === 'html5' ? Boolean(activeDeck && !activeDeck.audio.paused) : isPlaying;

    if (isCurrentlyPlaying) {
      if (incomingFadeTimerRef.current) {
        window.clearInterval(incomingFadeTimerRef.current);
        incomingFadeTimerRef.current = null;
      }
      if (ytFadeTimerRef.current) {
        window.clearInterval(ytFadeTimerRef.current);
        ytFadeTimerRef.current = null;
      }

      if (activeEngineRef.current === 'html5' && activeDeck) {
        activeDeck.audio.pause();
        setIsPlaying(false);
      } else if (
        activeEngineRef.current === 'yt' &&
        ytPlayerRef.current &&
        ytReadyRef.current &&
        typeof ytPlayerRef.current.pauseVideo === 'function'
      ) {
        try {
          ytPlayerRef.current.pauseVideo();
        } catch {
          // ignore
        }
        setIsPlaying(false);
      } else {
        setIsPlaying(false);
      }
    } else {
      cancelStopEcho(false);
      if (activeEngineRef.current === 'html5' && activeDeck) {
        if (audioCtxRef.current?.state === 'suspended') {
          void audioCtxRef.current.resume().catch(() => {});
        }
        setDeckLevel(activeId, 1);
        void activeDeck.audio.play();
      } else if (
        activeEngineRef.current === 'yt' &&
        ytPlayerRef.current &&
        ytReadyRef.current &&
        typeof ytPlayerRef.current.playVideo === 'function'
      ) {
        const targetVol = Math.round(volumeRef.current * 100);
        if (ytFadeTimerRef.current) {
          window.clearInterval(ytFadeTimerRef.current);
          ytFadeTimerRef.current = null;
        }
        ytPlayerRef.current.setVolume?.(targetVol);
        ytPlayerRef.current.playVideo();
        setIsPlaying(true);
      }
    }
  }, [cancelStopEcho, clearDeckAudio, clearTransitionTimers, ensureAudioGraph, getDeck, getStandbyDeckId, isPlaying, setDeckLevel, startTrack, unlockAudioContext]);

  const seek = useCallback(
    (seconds: number) => {
      unlockAudioContext();
      setCurrentTime(seconds);
      trailingSilenceSinceRef.current = null;
      crossfadeTriggeredRef.current = false;
      if (isEchoingOutRef.current) {
        cancelStopEcho(true);
      }
      if (crossfadeInProgressRef.current) {
        clearTransitionTimers();
        const standbyId = getStandbyDeckId(activeDeckRef.current);
        clearDeckAudio(standbyId);
        setDeckLevel(activeDeckRef.current, 1);
      }
      if (needsInitialLoadRef.current) {
        pendingSeekRef.current = seconds;
        return;
      }
      const deck = getDeck(activeDeckRef.current);
      if (activeEngineRef.current === 'html5' && deck) {
        deck.audio.currentTime = seconds;
      } else if (activeEngineRef.current === 'yt') {
        if (ytPlayerRef.current && ytReadyRef.current && typeof ytPlayerRef.current.seekTo === 'function') {
          ytPlayerRef.current.seekTo(seconds, true);
        } else {
          pendingYtSeekRef.current = seconds;
        }
      }
    },
    [cancelStopEcho, clearDeckAudio, clearTransitionTimers, getDeck, getStandbyDeckId, setDeckLevel, unlockAudioContext]
  );

  const setVolume = useCallback(
    (vol: number) => {
      const clamped = Math.max(0, Math.min(1, vol));
      volumeRef.current = clamped;
      setVolumeState(clamped);

      if (masterGainRef.current && audioCtxRef.current) {
        try {
          masterGainRef.current.gain.setTargetAtTime(clamped, audioCtxRef.current.currentTime, 0.015);
        } catch {
          masterGainRef.current.gain.value = clamped;
        }
      }
      if (decksRef.current) {
        (['A', 'B'] as const).forEach((id) => {
          const d = decksRef.current![id];
          if (!d.webAudioConnected) {
            d.audio.volume = Math.max(0, Math.min(1, clamped * d.level));
          }
        });
      }
      if (ytPlayerRef.current && ytReadyRef.current && typeof ytPlayerRef.current.setVolume === 'function') {
        ytPlayerRef.current.setVolume(Math.round(clamped * 100));
      }
    },
    []
  );

  const setPlaybackRate = useCallback((rate: number) => {
    const clamped = Math.max(0.5, Math.min(2, rate));
    playbackRateRef.current = clamped;
    setPlaybackRateState(clamped);
    if (decksRef.current) {
      decksRef.current.A.audio.playbackRate = clamped;
      decksRef.current.B.audio.playbackRate = clamped;
    }
    if (ytPlayerRef.current && ytReadyRef.current) {
      try {
        ytPlayerRef.current.setPlaybackRate?.(clamped);
      } catch {
        // ignore unsupported YT playbackRate
      }
    }
  }, []);

  const applyEqPreset = useCallback(
    (preset: Exclude<EqPresetId, 'custom'>) => {
      unlockAudioContext();
      const gains = [...EQ_PRESETS[preset].gains];
      setEqPresetState(preset);
      setEqGainsState(gains);
      ensureAudioGraph(gains, true);
    },
    [ensureAudioGraph, unlockAudioContext]
  );

  const setEqBand = useCallback(
    (bandIdx: number, gainDb: number) => {
      unlockAudioContext();
      const clamped = Math.max(-12, Math.min(12, Math.round(gainDb)));
      setEqPresetState('custom');
      setEqGainsState((prev) => {
        const next = [...prev];
        next[bandIdx] = clamped;
        ensureAudioGraph(next, true);
        return next;
      });
    },
    [ensureAudioGraph, unlockAudioContext]
  );

  useEffect(() => {
    if (!isOffline && !isTauriRuntime()) {
      void ensureYouTubeIframeApi()
        .then(() => {
          if (
            typeof window !== 'undefined' &&
            window.YT?.Player &&
            ytContainerRef.current &&
            !ytPlayerRef.current
          ) {
            const mountEl = document.createElement('div');
            ytContainerRef.current.replaceChildren(mountEl);
            const embedHost =
              ytHostModeRef.current === 'standard'
                ? 'https://www.youtube.com'
                : 'https://www.youtube-nocookie.com';
            const allowOriginParam =
              window.location.protocol === 'https:' || window.location.protocol === 'http:';

            ytPlayerRef.current = new window.YT.Player(mountEl, {
              host: embedHost,
              height: '100%',
              width: '100%',
              videoId: '',
              playerVars: {
                autoplay: 0,
                controls: 0,
                disablekb: 1,
                fs: 0,
                modestbranding: 1,
                rel: 0,
                playsinline: 1,
                enablejsapi: 1,
                ...(allowOriginParam
                  ? { origin: window.location.origin, widget_referrer: window.location.href }
                  : {}),
              },
              events: {
                onReady: () => {
                  ytReadyRef.current = true;
                },
                onStateChange: (ev: { data: number }) => {
                  const st = window.YT?.PlayerState;
                  if (!st) return;
                  if (activeEngineRef.current !== 'yt') {
                    if (ev.data === st.PLAYING || ev.data === st.BUFFERING) {
                      try {
                        ytPlayerRef.current?.pauseVideo?.();
                        ytPlayerRef.current?.stopVideo?.();
                      } catch {
                        // ignore
                      }
                    }
                    return;
                  }
                  if (ev.data === st.PLAYING) {
                    if (ytWatchdogTimerRef.current) {
                      window.clearTimeout(ytWatchdogTimerRef.current);
                      ytWatchdogTimerRef.current = null;
                    }
                    ytPlayerRef.current?.setPlaybackRate?.(playbackRateRef.current);
                    if (pendingYtSeekRef.current > 0) {
                      const seekSec = pendingYtSeekRef.current;
                      pendingYtSeekRef.current = 0;
                      ytPlayerRef.current?.seekTo?.(seekSec, true);
                    }
                    setPlaybackError(null);
                    setIsPlaying(true);
                    setIsBuffering(false);
                  } else if (ev.data === st.PAUSED) {
                    if (ytWatchdogTimerRef.current) {
                      window.clearTimeout(ytWatchdogTimerRef.current);
                      ytWatchdogTimerRef.current = null;
                    }
                    setIsPlaying(false);
                  } else if (ev.data === st.BUFFERING) {
                    setIsBuffering(true);
                  } else if (ev.data === st.ENDED) {
                    if (ytWatchdogTimerRef.current) {
                      window.clearTimeout(ytWatchdogTimerRef.current);
                      ytWatchdogTimerRef.current = null;
                    }
                    handleEndedRef.current();
                  }
                },
                onError: (ev?: { data?: number }) => {
                  if (ytWatchdogTimerRef.current) {
                    window.clearTimeout(ytWatchdogTimerRef.current);
                    ytWatchdogTimerRef.current = null;
                  }
                  if (ev?.data) {
                    lastPlaybackErrorDetailRef.current =
                      ev.data === 150 || ev.data === 101
                        ? `YouTube blocked embedded playback (${ev.data}) and direct audio streams could not be reached`
                        : `YouTube embed error (${ev.data})`;
                  }
                  if (activeEngineRef.current === 'yt') {
                    void (async () => {
                      const recovered = await recoveryFnRef.current('yt_embed');
                      if (!recovered && activeEngineRef.current === 'yt') {
                        setIsBuffering(false);
                        setIsPlaying(false);
                        setPlaybackError(
                          lastPlaybackErrorDetailRef.current || 'Unable to play this track.'
                        );
                      }
                    })();
                  }
                },
              },
            });
            const spawnedIframe = ytContainerRef.current?.querySelector('iframe');
            if (spawnedIframe) {
              spawnedIframe.referrerPolicy = 'strict-origin-when-cross-origin';
            }
          }
        })
        .catch(() => {});
    }
  }, [isOffline]);

  useEffect(() => {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
    if (!currentTrack) {
      navigator.mediaSession.metadata = null;
      navigator.mediaSession.playbackState = 'none';
      return;
    }
    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: currentTrack.title,
        artist: currentTrack.artist,
        album: currentTrack.album || 'Luna Music',
        artwork: currentTrack.thumbnail
          ? [{ src: currentTrack.thumbnail, sizes: '512x512', type: 'image/jpeg' }]
          : [],
      });
    } catch {
      // ignore unsupported MediaMetadata environments
    }
  }, [currentTrack]);

  useEffect(() => {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
    navigator.mediaSession.playbackState = isPlaying
      ? 'playing'
      : currentTrack
        ? 'paused'
        : 'none';
  }, [currentTrack, isPlaying]);

  return {
    queue,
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
    playbackError,
    shuffle,
    repeat,
    ytContainerRef,
    playTrack,
    restoreTrack,
    addToQueue,
    togglePlay,
    nextTrack,
    prevTrack,
    seek,
    setVolume,
    setPlaybackRate,
    applyEqPreset,
    setEqBand,
    setShuffle,
    setRepeat,
    clearError: () => setPlaybackError(null),
  };
}
