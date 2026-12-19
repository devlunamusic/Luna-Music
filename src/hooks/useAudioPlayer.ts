import { useCallback, useEffect, useRef, useState } from 'react';
import {
  getStreamAudioBlob,
  getStreamInfo,
  prewarmStreamInfo,
} from '../lib/apiClient';
import {
  fetchNativeStreamBlob,
  getLastNativeStreamError,
  isTauriRuntime,
  isValidAudioPayload,
  openNativeOfflineStream,
  readEncryptedAudio,
  resolveNativeStreamInfo,
  sniffAudioMime,
} from '../lib/vaultBridge';
import type { AppSettings, CrossfadeCurve, Track } from '../types/music';
import {
  analyzeAudioBufferMixMeta,
  evalMixEqGainDb,
  evalMixFilterNorm,
  evalMixVolumeValue,
  mixFilterNormToBiquad,
  resolveMixTransition,
  type ResolvedMixTransition,
  type TrackMixMeta,
} from '../utils/mixEngine';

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
  const origDur = original.durationSeconds || 0;
  const candDur = candidate.durationSeconds || 0;
  if (origDur > 0 && candDur > 0 && Math.abs(origDur - candDur) > 12) {
    return false;
  }
  const versionQualifierRe = /\b(remix|live|acoustic|slowed|sped\s*up|instrumental|mashup|nightcore|8d|reverb|lofi)\b/gi;
  const origQuals = new Set((original.title.match(versionQualifierRe) || []).map((q) => q.toLowerCase()));
  const candQuals = new Set((candidate.title.match(versionQualifierRe) || []).map((q) => q.toLowerCase()));
  if (origQuals.size !== candQuals.size || [...origQuals].some((q) => !candQuals.has(q))) {
    return false;
  }

  const origCore = normalizeCoreTitleForAudioMatch(original.title, original.artist);
  const candCore = normalizeCoreTitleForAudioMatch(candidate.title, candidate.artist);
  if (!origCore || !candCore) return false;

  if (origCore !== candCore) {
    const stopWords = new Set(['the', 'and', 'with', 'for', 'from', 'official', 'video', 'audio', 'song']);
    const toTokens = (s: string) =>
      s
        .split(/\s+/)
        .filter((w) => w.length >= 2 && !stopWords.has(w));
    const origTokens = toTokens(origCore);
    const candTokens = toTokens(candCore);
    if (origTokens.length === 0 || candTokens.length === 0) return false;
    if (origTokens.length <= 2 || candTokens.length <= 2) return false;

    const origSet = new Set(origTokens);
    const shared = candTokens.filter((t) => origSet.has(t)).length;
    const candRatio = shared / candTokens.length;
    const origRatio = shared / origTokens.length;
    if (candRatio < 0.85 || origRatio < 0.85) return false;
  }

  const origArtist = cleanArtistForFallback(original.artist).toLowerCase();
  if (!origArtist || origArtist === 'unknown artist') return false;
  const candArtist = cleanArtistForFallback(candidate.artist).toLowerCase();
  if (!candArtist || candArtist === 'unknown artist') return false;
  if (candArtist === origArtist || candArtist.includes(origArtist) || origArtist.includes(candArtist)) {
    return true;
  }
  const candFull = `${candArtist} ${candidate.title.toLowerCase()}`;
  const artistWords = origArtist.split(/\s+/).filter((w) => w.length >= 2);
  if (artistWords.length === 0) return false;
  const matchedArtistWords = artistWords.filter((w) => candFull.includes(w)).length;
  return matchedArtistWords >= Math.ceil(artistWords.length * 0.6);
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
  loadVideoById: (idOrOpts: string | { videoId: string; startSeconds?: number }) => void;
  playVideo: () => void;
  pauseVideo: () => void;
  stopVideo: () => void;
  seekTo: (seconds: number, allowSeekAhead: boolean) => void;
  setVolume: (vol: number) => void;
  unMute?: () => void;
  setPlaybackRate?: (rate: number) => void;
  getCurrentTime: () => number;
  getDuration: () => number;
  getPlayerState?: () => number;
  destroy: () => void;
}

export type PlaybackOrigin = 'idle' | 'offline_vault' | 'newpipe_stream' | 'youtube_embed';
export type EqPresetId = 'flat' | 'bass' | 'vocal' | 'midnight' | 'electronic' | 'custom';
export type SleepTimerMode = 'off' | 'duration' | 'end_of_track';

const SLEEP_FADE_MS = 10_000;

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
  lowFilter: BiquadFilterNode | null;
  highFilter: BiquadFilterNode | null;
  gain: GainNode | null;
  webAudioConnected: boolean;
  level: number;
}

export interface AudioPlayerMixHooks {
  resolveTransition?: (fromTrack: Track, toTrack: Track) => ResolvedMixTransition;
  isPlaylistMixActive?: () => boolean;
  onTrackMixMetaAnalyzed?: (trackId: string, meta: TrackMixMeta) => void;
}

interface PreloadedTrackState {
  forTrackIndex: number;
  nextIndex: number;
  track: Track;
  deckId: DeckId;
  mode: 'html5' | 'yt';
  origin: PlaybackOrigin;
  durationSeconds: number;
  streamUrl?: string;
  introOffsetSec?: number;
  ready: boolean;
  loading: boolean;
}

function getCrossfadeSeconds(settings: AppSettings): number {
  const raw = Number(settings.crossfadeSeconds);
  if (!Number.isFinite(raw)) return 4;
  return Math.max(1, Math.min(12, Math.round(raw * 2) / 2));
}

function getAutoCrossfadeMs(settings: AppSettings): number {
  return Math.round(getCrossfadeSeconds(settings) * 1000);
}

function getCrossfadeCurve(settings: AppSettings): CrossfadeCurve {
  const curve = settings.crossfadeCurve;
  if (curve === 'smooth' || curve === 'linear' || curve === 'equal_power') {
    return curve;
  }
  return 'equal_power';
}

function evalCrossfadeCurve(
  progress: number,
  curve: CrossfadeCurve,
  direction: 'in' | 'out'
): number {
  const p = Math.max(0, Math.min(1, progress));
  if (curve === 'linear') {
    return direction === 'in' ? p : 1 - p;
  }
  if (curve === 'smooth') {
    const eased = 0.5 - 0.5 * Math.cos(p * Math.PI);
    return direction === 'in' ? eased : 1 - eased;
  }
  return direction === 'in' ? Math.sin(p * Math.PI * 0.5) : Math.cos(p * Math.PI * 0.5);
}

function computeAnalyserRms(analyser: AnalyserNode, buf: Uint8Array<ArrayBuffer>): number {
  analyser.getByteTimeDomainData(buf);
  let sumSq = 0;
  for (let i = 0; i < buf.length; i++) {
    const centered = (buf[i] - 128) / 128;
    sumSq += centered * centered;
  }
  return Math.sqrt(sumSq / buf.length);
}

function findLeadingSoundOffsetSeconds(
  audioBuffer: AudioBuffer,
  maxTrackDuration?: number
): number {
  const sampleRate = audioBuffer.sampleRate;
  if (!sampleRate || audioBuffer.length === 0) return 0;

  const winSamples = Math.max(256, Math.floor(sampleRate * 0.04));
  const maxSamples = Math.min(audioBuffer.length, Math.floor(sampleRate * 15));
  const channels = Math.min(2, audioBuffer.numberOfChannels);
  const threshold = 0.024;

  for (let offset = 0; offset + winSamples <= maxSamples; offset += winSamples) {
    let peakRms = 0;
    for (let ch = 0; ch < channels; ch++) {
      const data = audioBuffer.getChannelData(ch);
      let sumSq = 0;
      for (let i = offset; i < offset + winSamples; i++) {
        const s = data[i];
        sumSq += s * s;
      }
      const rms = Math.sqrt(sumSq / winSamples);
      if (rms > peakRms) peakRms = rms;
    }
    if (peakRms >= threshold) {
      const hitSec = offset / sampleRate;
      const trimmed = Math.max(0, hitSec - 0.12);
      const maxCap = Math.min(12, Math.max(0, (maxTrackDuration || audioBuffer.duration || 30) * 0.25));
      return Math.min(trimmed, maxCap);
    }
  }
  return 0;
}

async function detectLeadingSilenceSeconds(
  source: Uint8Array | string,
  ctx: AudioContext | null,
  maxTrackDuration?: number,
  onDecoded?: (decoded: AudioBuffer) => void
): Promise<number> {
  if (!ctx) return 0;
  try {
    let rawBuffer: ArrayBuffer | null = null;
    if (source instanceof Uint8Array) {
      const limit = source.byteLength <= 4 * 1024 * 1024 ? source.byteLength : 1024 * 1024;
      rawBuffer = source.slice(0, limit).buffer;
    } else if (typeof source === 'string' && source) {
      const controller = new AbortController();
      const timeoutId = window.setTimeout(() => controller.abort(), 1800);
      try {
        const resp = await fetch(source, {
          headers: { Range: 'bytes=0-655359' },
          signal: controller.signal,
        });
        if (resp.ok || resp.status === 206) {
          const buf = await resp.arrayBuffer();
          rawBuffer = buf.byteLength > 1024 * 1024 ? buf.slice(0, 1024 * 1024) : buf;
        }
      } finally {
        window.clearTimeout(timeoutId);
      }
    }
    if (!rawBuffer || rawBuffer.byteLength < 1024) return 0;
    const decoded = await ctx.decodeAudioData(rawBuffer);
    if (onDecoded) {
      try {
        onDecoded(decoded);
      } catch {
        // ignore analysis errors
      }
    }
    return findLeadingSoundOffsetSeconds(decoded, maxTrackDuration);
  } catch {
    return 0;
  }
}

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
    let settled = false;
    const finishResolve = () => {
      if (settled) return;
      settled = true;
      window.clearInterval(interval);
      window.clearTimeout(timeoutId);
      resolve();
    };
    const finishReject = (err: Error) => {
      if (settled) return;
      settled = true;
      window.clearInterval(interval);
      window.clearTimeout(timeoutId);
      ytApiPromise = null;
      reject(err);
    };
    const prevCallback = window.onYouTubeIframeAPIReady;
    window.onYouTubeIframeAPIReady = () => {
      prevCallback?.();
      finishResolve();
    };
    const existing = document.querySelector('script[src="https://www.youtube.com/iframe_api"]');
    if (!existing) {
      const script = document.createElement('script');
      script.src = 'https://www.youtube.com/iframe_api';
      script.async = true;
      script.onerror = () => finishReject(new Error('Failed loading YouTube IFrame API'));
      document.head.appendChild(script);
    }
    const interval = window.setInterval(() => {
      if (window.YT?.Player) {
        finishResolve();
      }
    }, 100);
    const timeoutId = window.setTimeout(() => {
      if (window.YT?.Player) {
        finishResolve();
      } else {
        finishReject(new Error('Timed out loading YouTube IFrame API'));
      }
    }, 6000);
  });
  return ytApiPromise;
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
  audio.preload = 'auto';
  if (shouldAttachCorsAttribute(url)) {
    audio.crossOrigin = 'anonymous';
  } else {
    audio.removeAttribute('crossorigin');
  }
  audio.src = url;
}

function isPlayInterruptedError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const name = 'name' in err ? String((err as { name?: unknown }).name || '') : '';
  const msg = 'message' in err ? String((err as { message?: unknown }).message || '') : '';
  return (
    name === 'AbortError' ||
    msg.includes('interrupted by a call to pause') ||
    msg.includes('interrupted by a new load request')
  );
}

async function safePlayElement(audio: HTMLAudioElement): Promise<boolean> {
  try {
    const p = audio.play();
    if (p && typeof p.then === 'function') {
      await p;
    }
    return true;
  } catch (err) {
    if (isPlayInterruptedError(err)) {
      return false;
    }
    throw err;
  }
}

function playHtml5WithTimeout(audio: HTMLAudioElement, timeoutMs = 7000): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      audio.removeEventListener('error', onError);
      audio.removeEventListener('playing', onPlaying);
      audio.removeEventListener('canplay', onCanPlay);
      window.clearTimeout(timer);
    };
    const finishResolve = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };
    const finishReject = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const onError = () => {
      finishReject(new Error(audio.error?.message || 'HTML5 audio load failed'));
    };
    const onPlaying = () => finishResolve();
    const onCanPlay = () => {
      if (!audio.paused) finishResolve();
    };
    const timer = window.setTimeout(() => {
      if (audio.readyState >= 2 && !audio.paused) {
        finishResolve();
      } else {
        finishReject(new Error('HTML5 audio load timed out'));
      }
    }, timeoutMs);

    audio.addEventListener('error', onError, { once: true });
    audio.addEventListener('playing', onPlaying, { once: true });
    audio.addEventListener('canplay', onCanPlay, { once: true });

    const playPromise = audio.play();
    if (playPromise && typeof playPromise.then === 'function') {
      playPromise.then(
        () => {
          if (audio.readyState >= 2) {
            finishResolve();
          }
        },
        (err) => {
          finishReject(err instanceof Error ? err : new Error(String(err)));
        }
      );
    } else if (audio.readyState >= 2) {
      finishResolve();
    }
  });
}

export function useAudioPlayer(
  settings: AppSettings,
  isOffline: boolean,
  onTrackStart?: (track: Track) => void,
  mixHooks?: AudioPlayerMixHooks
) {
  const mixHooksRef = useRef<AudioPlayerMixHooks | undefined>(mixHooks);
  mixHooksRef.current = mixHooks;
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
  const [sleepTimerMode, setSleepTimerMode] = useState<SleepTimerMode>('off');
  const [sleepTimerRemainingSec, setSleepTimerRemainingSec] = useState<number | null>(null);

  const sleepTimerModeRef = useRef<SleepTimerMode>('off');
  const sleepTimerEndAtRef = useRef<number | null>(null);
  const sleepTimerIntervalRef = useRef<number | null>(null);
  const sleepFadeFactorRef = useRef(1);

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

  const ytContainerRef = useRef<HTMLDivElement | null>(null);
  const ytPlayerRef = useRef<YTPlayer | null>(null);
  const ytReadyRef = useRef(false);
  const ytHostModeRef = useRef<'nocookie' | 'standard'>('nocookie');
  const activeEngineRef = useRef<'html5' | 'yt'>('html5');
  const handleEndedRef = useRef<() => void>(() => {});
  const nextTrackRef = useRef<() => void>(() => {});
  const playbackRateRef = useRef(1);
  const playSeqRef = useRef(0);

  const crossfadeTriggeredRef = useRef(false);
  const crossfadeInProgressRef = useRef(false);
  const preloadedRef = useRef<PreloadedTrackState | null>(null);
  const preloadStartedForRef = useRef<string | null>(null);
  const preloadFailedAtRef = useRef<{ key: string; at: number } | null>(null);

  const isFadingOutRef = useRef(false);
  const isEchoingOutRef = useRef(false);
  const fadeIntervalRef = useRef<number | null>(null);
  const echoPauseDeckTimerRef = useRef<number | null>(null);
  const echoTailTimerRef = useRef<number | null>(null);
  const crossfadeTimerRef = useRef<number | null>(null);
  const outgoingFadeTimerRef = useRef<number | null>(null);
  const incomingFadeTimerRef = useRef<number | null>(null);
  const ytFadeTimerRef = useRef<number | null>(null);
  const ytWatchdogTimerRef = useRef<number | null>(null);
  const html5WatchdogTimerRef = useRef<number | null>(null);
  const ytBufferingSinceRef = useRef<number | null>(null);
  const ytLastProgressRef = useRef<{ t: number; at: number }>({ t: 0, at: 0 });
  const html5StallBaseTimeRef = useRef<number | null>(null);
  const lastPlaybackPosRef = useRef<{ seq: number; sec: number }>({ seq: 0, sec: 0 });
  const analyserBufRef = useRef<Uint8Array<ArrayBuffer> | null>(null);
  const analyserHeardAudioRef = useRef(false);
  const outroSilenceStartAtRef = useRef<number | null>(null);

  const needsInitialLoadRef = useRef(false);
  const pendingSeekRef = useRef(0);
  const pendingYtSeekRef = useRef(0);
  const pendingYtVideoIdRef = useRef<string | null>(null);
  const pendingYtSeqRef = useRef(0);
  const activeOnlineTrackRef = useRef<{ track: Track; seq: number; crossfadeInMs: number } | null>(null);
  const activeVaultTrackRef = useRef<{ track: Track; seq: number } | null>(null);
  const offlineRecoveryFnRef = useRef<(stallAtSec: number) => Promise<void>>(async () => {});
  const lastPlaybackErrorDetailRef = useRef<string | null>(null);
  const html5RecoveryPromiseRef = useRef<{ seq: number; promise: Promise<boolean> } | null>(null);
  const ytRecoveryStateRef = useRef<{
    seq: number;
    directTried: boolean;
    fallbackDirectTried: boolean;
    blobTried: boolean;
    ytTried: boolean;
    altHostTried: boolean;
    altTracks: Track[] | null;
    altIndex: number;
    inFlight: boolean;
  }>({
    seq: 0,
    directTried: false,
    fallbackDirectTried: false,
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
      deck.audio.volume = Math.max(
        0,
        Math.min(1, volumeRef.current * sleepFadeFactorRef.current * clamped)
      );
    }
  }, []);

  const applyEffectiveVolume = useCallback((factor: number) => {
    const clampedFactor = Math.max(0, Math.min(1, factor));
    sleepFadeFactorRef.current = clampedFactor;
    const effective = Math.max(0, Math.min(1, volumeRef.current * clampedFactor));

    if (masterGainRef.current && audioCtxRef.current) {
      try {
        masterGainRef.current.gain.setTargetAtTime(effective, audioCtxRef.current.currentTime, 0.04);
      } catch {
        masterGainRef.current.gain.value = effective;
      }
    }
    if (decksRef.current) {
      (['A', 'B'] as const).forEach((id) => {
        const d = decksRef.current![id];
        if (!d.webAudioConnected) {
          d.audio.volume = Math.max(0, Math.min(1, effective * d.level));
        }
      });
    }
    if (ytPlayerRef.current && ytReadyRef.current && typeof ytPlayerRef.current.setVolume === 'function') {
      try {
        ytPlayerRef.current.setVolume(Math.round(effective * 100));
      } catch {
        // ignore
      }
    }
  }, []);

  const revokeDeckObjectUrl = useCallback((deckId: DeckId) => {
    const deck = decksRef.current?.[deckId];
    if (deck?.objectUrl) {
      URL.revokeObjectURL(deck.objectUrl);
      deck.objectUrl = null;
    }
  }, []);

  const resetDeckFilters = useCallback((deckId: DeckId) => {
    const deck = decksRef.current?.[deckId];
    const ctx = audioCtxRef.current;
    if (!deck) return;
    if (deck.lowFilter) {
      try {
        if (ctx) deck.lowFilter.gain.setValueAtTime(0, ctx.currentTime);
        else deck.lowFilter.gain.value = 0;
      } catch {
        deck.lowFilter.gain.value = 0;
      }
    }
    if (deck.highFilter) {
      try {
        deck.highFilter.type = 'highpass';
        if (ctx) deck.highFilter.frequency.setValueAtTime(20, ctx.currentTime);
        else deck.highFilter.frequency.value = 20;
      } catch {
        deck.highFilter.frequency.value = 20;
      }
    }
  }, []);

  const applyDeckMixFilter = useCallback(
    (
      deckId: DeckId,
      role: 'outgoing' | 'incoming',
      progress: number,
      transition: ResolvedMixTransition
    ) => {
      const deck = decksRef.current?.[deckId];
      const ctx = audioCtxRef.current;
      if (!deck || !deck.webAudioConnected || !deck.lowFilter || !deck.highFilter) return;
      const eqMode = transition.eqMode ?? 'none';
      const filterMode = transition.filterMode ?? 'none';
      if (eqMode === 'none' && filterMode === 'none') {
        resetDeckFilters(deckId);
        return;
      }
      const p = Math.max(0, Math.min(1, progress));
      const eqPoints = role === 'outgoing' ? transition.eqOutPoints : transition.eqInPoints;
      const filterPoints = role === 'outgoing' ? transition.filterOutPoints : transition.filterInPoints;

      const lowGainDb =
        eqMode === 'none' ? 0 : evalMixEqGainDb(p, role, eqMode, eqPoints);

      let filterType: BiquadFilterType = 'highpass';
      let filterFreqHz = 20;

      if (filterMode !== 'none') {
        const fNorm = evalMixFilterNorm(p, role, filterMode, filterPoints);
        const mapped = mixFilterNormToBiquad(fNorm);
        filterType = mapped.type;
        filterFreqHz = mapped.freqHz;
      } else if (eqMode === 'three_band_fade' && role === 'outgoing') {
        filterType = 'highpass';
        filterFreqHz = 20 + 110 * p;
      }

      try {
        deck.highFilter.type = filterType;
        if (ctx) {
          deck.lowFilter.gain.setTargetAtTime(lowGainDb, ctx.currentTime, 0.03);
          deck.highFilter.frequency.setTargetAtTime(filterFreqHz, ctx.currentTime, 0.03);
        } else {
          deck.lowFilter.gain.value = lowGainDb;
          deck.highFilter.frequency.value = filterFreqHz;
        }
      } catch {
        // ignore audio param failures
      }
    },
    [resetDeckFilters]
  );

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
      resetDeckFilters(deckId);
      revokeDeckObjectUrl(deckId);
      setDeckLevel(deckId, deckId === activeDeckRef.current ? 1 : 0);
    },
    [resetDeckFilters, revokeDeckObjectUrl, setDeckLevel]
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
    ytBufferingSinceRef.current = null;
    html5StallBaseTimeRef.current = null;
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

  useEffect(() => {
    if (!isTauriRuntime() && !isOffline) {
      void ensureYouTubeIframeApi().catch(() => {});
    }
  }, [isOffline]);

  const ensureAudioGraph = useCallback(
    (gains: number[], forceConnect: boolean = false) => {
      if (typeof window === 'undefined' || !decksRef.current) return;
      try {
        const shouldConnect =
          !eqConnectedRef.current &&
          (forceConnect ||
            gains.some((g) => g !== 0) ||
            settingsRef.current.audioNormalization !== false ||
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
          masterGain.gain.setValueAtTime(
            Math.max(0, Math.min(1, volumeRef.current * sleepFadeFactorRef.current)),
            ctx.currentTime
          );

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
              const lowFilter = ctx.createBiquadFilter();
              lowFilter.type = 'lowshelf';
              lowFilter.frequency.value = 220;
              lowFilter.gain.value = 0;
              const highFilter = ctx.createBiquadFilter();
              highFilter.type = 'highpass';
              highFilter.frequency.value = 20;
              highFilter.Q.value = 0.7;
              const gain = ctx.createGain();
              const initialLevel = deckId === activeDeckRef.current ? deck.level : 0;
              gain.gain.setValueAtTime(initialLevel, ctx.currentTime);
              deck.audio.volume = 1;

              source.connect(analyser);
              analyser.connect(lowFilter);
              lowFilter.connect(highFilter);
              highFilter.connect(gain);
              gain.connect(filters[0]);

              deck.source = source;
              deck.analyser = analyser;
              deck.lowFilter = lowFilter;
              deck.highFilter = highFilter;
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
            Math.max(0, Math.min(1, volumeRef.current * sleepFadeFactorRef.current)),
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

  useEffect(() => {
    if (settings.autoMix) {
      ensureAudioGraph(eqGainsRef.current, true);
    }
  }, [settings.autoMix, ensureAudioGraph]);



  const clearPreloadState = useCallback(() => {
    const pre = preloadedRef.current;
    preloadedRef.current = null;
    preloadStartedForRef.current = null;
    preloadFailedAtRef.current = null;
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

    if (shuf && q.length > 1) {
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
      onComplete?: () => void,
      curveOverride?: CrossfadeCurve,
      mixTransition?: ResolvedMixTransition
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
      const activeCurve = mixTransition?.curve ?? curveOverride ?? getCrossfadeCurve(settingsRef.current);
      const role = timerSlot === 'incoming' ? 'incoming' : 'outgoing';
      const baseRate = playbackRateRef.current;
      const startBeatRatio =
        timerSlot === 'incoming' && mixTransition?.beatmatch
          ? mixTransition.beatmatchStartRatio
          : 1;
      const deckEl = decksRef.current?.[deckId]?.audio;
      if (deckEl && startBeatRatio !== 1) {
        try {
          deckEl.playbackRate = baseRate * startBeatRatio;
        } catch {
          // ignore
        }
      }
      const startTime = performance.now();
      setDeckLevel(deckId, fromFactor);
      slotRef.current = window.setInterval(() => {
        const elapsed = performance.now() - startTime;
        const p = Math.max(0, Math.min(1, elapsed / durationMs));
        let val: number;
        if (mixTransition) {
          const pts =
            timerSlot === 'incoming'
              ? mixTransition.volumeInPoints
              : mixTransition.volumeOutPoints;
          const v = evalMixVolumeValue(
            p,
            timerSlot === 'incoming' ? 'in' : 'out',
            mixTransition.volumeMode,
            activeCurve,
            pts
          );
          val =
            timerSlot === 'incoming'
              ? fromFactor + (toFactor - fromFactor) * v
              : toFactor + (fromFactor - toFactor) * v;
          applyDeckMixFilter(deckId, role, p, mixTransition);
        } else {
          val =
            toFactor >= fromFactor
              ? fromFactor + (toFactor - fromFactor) * evalCrossfadeCurve(p, activeCurve, 'in')
              : toFactor + (fromFactor - toFactor) * evalCrossfadeCurve(p, activeCurve, 'out');
        }
        setDeckLevel(deckId, val);
        if (deckEl && startBeatRatio !== 1) {
          try {
            const curRatio = startBeatRatio + (1 - startBeatRatio) * p;
            deckEl.playbackRate = playbackRateRef.current * curRatio;
          } catch {
            // ignore
          }
        }
        if (p >= 1) {
          if (slotRef.current) {
            window.clearInterval(slotRef.current);
            slotRef.current = null;
          }
          if (mixTransition) {
            resetDeckFilters(deckId);
          }
          if (deckEl && startBeatRatio !== 1) {
            try {
              deckEl.playbackRate = playbackRateRef.current;
            } catch {
              // ignore
            }
          }
          onComplete?.();
        }
      }, 25);
    },
    [applyDeckMixFilter, resetDeckFilters, setDeckLevel]
  );

  const preloadNextTrack = useCallback(
    async (nextIdx: number, activeTrackIndex: number, seq: number) => {
      // Never touch the standby deck while it is actively fading out during a crossfade
      if (crossfadeInProgressRef.current) return;
      const nextTrackObj = queueRef.current[nextIdx];
      if (!nextTrackObj) return;
      const key = `${activeTrackIndex}:${nextIdx}:${nextTrackObj.id}`;
      const existingPre = preloadedRef.current;
      if (
        existingPre &&
        existingPre.forTrackIndex === activeTrackIndex &&
        existingPre.nextIndex === nextIdx &&
        existingPre.track.id === nextTrackObj.id &&
        (existingPre.ready || existingPre.loading)
      ) {
        return;
      }
      const failInfo = preloadFailedAtRef.current;
      if (failInfo && failInfo.key === key && Date.now() - failInfo.at < 3500) {
        return;
      }

      preloadStartedForRef.current = key;

      const standbyId = getStandbyDeckId(activeDeckRef.current);
      if (standbyId === activeDeckRef.current) {
        preloadStartedForRef.current = null;
        return;
      }
      clearDeckAudio(standbyId);

      const state: PreloadedTrackState = {
        forTrackIndex: activeTrackIndex,
        nextIndex: nextIdx,
        track: nextTrackObj,
        deckId: standbyId,
        mode: 'html5',
        origin: 'idle',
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

      const markPreloadFailed = (clearStandby = true) => {
        if (clearStandby) clearDeckAudio(standbyId);
        state.ready = false;
        state.loading = false;
        if (preloadedRef.current === state) {
          preloadFailedAtRef.current = { key, at: Date.now() };
          if (preloadStartedForRef.current === key) {
            preloadStartedForRef.current = null;
          }
        }
      };

      const waitForStandbyReady = (audio: HTMLAudioElement, minReadyState: number, timeoutMs: number) =>
        new Promise<boolean>((resolve) => {
          let settled = false;
          const done = (ok: boolean) => {
            if (settled) return;
            settled = true;
            window.clearTimeout(timer);
            audio.removeEventListener('loadedmetadata', onCheck);
            audio.removeEventListener('canplay', onCheck);
            audio.removeEventListener('canplaythrough', onCheck);
            audio.removeEventListener('error', onErr);
            resolve(ok);
          };
          const timer = window.setTimeout(() => {
            done(!audio.error && audio.readyState >= Math.min(2, minReadyState));
          }, timeoutMs);
          const onCheck = () => {
            if (audio.error) {
              done(false);
              return;
            }
            if (audio.readyState >= minReadyState) {
              done(true);
            }
          };
          const onErr = () => done(false);

          if (audio.error) {
            done(false);
            return;
          }
          if (audio.readyState >= minReadyState) {
            done(true);
            return;
          }
          audio.addEventListener('loadedmetadata', onCheck);
          audio.addEventListener('canplay', onCheck);
          audio.addEventListener('canplaythrough', onCheck);
          audio.addEventListener('error', onErr, { once: true });
        });

      const nativeOffline = isTauriRuntime()
        ? await openNativeOfflineStream(nextTrackObj.id).catch(() => null)
        : null;
      if (!isStillValid()) {
        if (preloadStartedForRef.current === key) preloadStartedForRef.current = null;
        return;
      }

      if (nativeOffline?.streamProxyUrl) {
        try {
          ensureAudioGraph(eqGainsRef.current, true);
          const standby = getDeck(standbyId);
          if (!standby) {
            markPreloadFailed(false);
            return;
          }

          assignAudioSource(standby.audio, nativeOffline.streamProxyUrl);
          standby.audio.load();
          standby.audio.playbackRate = playbackRateRef.current;
          setDeckLevel(standbyId, 0);

          const loopbackLoaded = await waitForStandbyReady(standby.audio, 2, 4500);
          if (!isStillValid()) {
            clearDeckAudio(standbyId);
            if (preloadStartedForRef.current === key) preloadStartedForRef.current = null;
            return;
          }

          if (loopbackLoaded) {
            if (Number.isFinite(standby.audio.duration) && standby.audio.duration > 0) {
              state.durationSeconds = standby.audio.duration;
            }
            if (settingsRef.current.autoMix === true && settingsRef.current.skipSilence === true) {
              state.introOffsetSec = await detectLeadingSilenceSeconds(
                nativeOffline.streamProxyUrl,
                audioCtxRef.current,
                state.durationSeconds,
                (decoded) => {
                  const meta = analyzeAudioBufferMixMeta(decoded);
                  if (meta) mixHooksRef.current?.onTrackMixMetaAnalyzed?.(nextTrackObj.id, meta);
                }
              );
              if (!isStillValid()) {
                clearDeckAudio(standbyId);
                if (preloadStartedForRef.current === key) preloadStartedForRef.current = null;
                return;
              }
            }
            state.origin = 'offline_vault';
            state.mode = 'html5';
            state.ready = true;
            state.loading = false;
            preloadFailedAtRef.current = null;
            return;
          }

          clearDeckAudio(standbyId);
        } catch {
          clearDeckAudio(standbyId);
        }
      }

      const cachedPreload = await readEncryptedAudio(nextTrackObj.id).catch(() => null);
      if (!isStillValid()) {
        if (preloadStartedForRef.current === key) preloadStartedForRef.current = null;
        return;
      }

      if (isOfflineRef.current || cachedPreload) {
        try {
          const cached = cachedPreload;
          if (!cached || !isValidAudioPayload(cached.bytes)) {
            markPreloadFailed(false);
            return;
          }

          ensureAudioGraph(eqGainsRef.current, true);
          const standby = getDeck(standbyId);
          if (!standby) {
            markPreloadFailed(false);
            return;
          }

          const detectedMime = sniffAudioMime(cached.bytes, cached.mimeType || 'audio/mp4');
          const blob = new Blob([new Uint8Array(cached.bytes)], { type: detectedMime });
          const url = URL.createObjectURL(blob);
          standby.objectUrl = url;
          assignAudioSource(standby.audio, url);
          standby.audio.load();
          standby.audio.playbackRate = playbackRateRef.current;
          setDeckLevel(standbyId, 0);

          const blobLoaded = await waitForStandbyReady(standby.audio, 2, 4500);
          if (!isStillValid()) {
            clearDeckAudio(standbyId);
            if (preloadStartedForRef.current === key) preloadStartedForRef.current = null;
            return;
          }
          if (!blobLoaded) {
            markPreloadFailed(true);
            return;
          }

          if (Number.isFinite(standby.audio.duration) && standby.audio.duration > 0) {
            state.durationSeconds = standby.audio.duration;
          }
          if (settingsRef.current.autoMix === true && settingsRef.current.skipSilence === true) {
            state.introOffsetSec = await detectLeadingSilenceSeconds(
              cached.bytes,
              audioCtxRef.current,
              state.durationSeconds,
              (decoded) => {
                const meta = analyzeAudioBufferMixMeta(decoded);
                if (meta) mixHooksRef.current?.onTrackMixMetaAnalyzed?.(nextTrackObj.id, meta);
              }
            );
            if (!isStillValid()) {
              clearDeckAudio(standbyId);
              if (preloadStartedForRef.current === key) preloadStartedForRef.current = null;
              return;
            }
          }
          state.origin = 'offline_vault';
          state.mode = 'html5';
          state.ready = true;
          state.loading = false;
          preloadFailedAtRef.current = null;
        } catch {
          markPreloadFailed(true);
        }
        return;
      }

      // Online preload: try direct stream first, fall back to full audio blob (with fallback mirror retry)
      const loadBlobFallbackOnStandby = async (audioTrackId: string): Promise<boolean> => {
        for (const forceFallback of [false, true]) {
          try {
            const blobRes = await getStreamAudioBlob(
              audioTrackId,
              settingsRef.current.instancePreset,
              forceFallback
            );
            if (!isStillValid()) return false;
            if (!blobRes.ok || !blobRes.buffer || !isValidAudioPayload(new Uint8Array(blobRes.buffer))) {
              continue;
            }
            const standby = getDeck(standbyId);
            if (!standby) return false;
            clearDeckAudio(standbyId);
            const mime = sniffAudioMime(new Uint8Array(blobRes.buffer), blobRes.mimeType || 'audio/mp4');
            const url = URL.createObjectURL(new Blob([blobRes.buffer], { type: mime }));
            standby.objectUrl = url;
            assignAudioSource(standby.audio, url);
            standby.audio.load();
            standby.audio.playbackRate = playbackRateRef.current;
            setDeckLevel(standbyId, 0);

            const ok = await waitForStandbyReady(standby.audio, 2, 6000);
            if (!isStillValid() || !ok) {
              if (!ok) clearDeckAudio(standbyId);
              continue;
            }
            if (Number.isFinite(standby.audio.duration) && standby.audio.duration > 0) {
              state.durationSeconds = standby.audio.duration;
            }
            state.mode = 'html5';
            state.origin = 'newpipe_stream';
            state.streamUrl = url;
            return true;
          } catch {
            // retry with fallback mirror
          }
        }
        return false;
      };

      try {
        const cachedAudioId = await resolveAudioTrackIdRef.current(nextTrackObj);
        if (!isStillValid()) {
          if (preloadStartedForRef.current === key) preloadStartedForRef.current = null;
          return;
        }

        ensureAudioGraph(eqGainsRef.current, true);
        const standby = getDeck(standbyId);
        if (!standby) {
          markPreloadFailed(false);
          return;
        }

        const info = await getStreamInfo(
          cachedAudioId,
          settingsRef.current.instancePreset,
          settingsRef.current.audioQuality || 'best',
          false,
          {
            title: nextTrackObj.title,
            artist: nextTrackObj.artist,
            isAudio: nextTrackObj.isAudio,
          }
        );
        if (!isStillValid()) {
          if (preloadStartedForRef.current === key) preloadStartedForRef.current = null;
          return;
        }

        if (info.durationSeconds && info.durationSeconds > 0) {
          state.durationSeconds = info.durationSeconds;
        }

        let directReady = false;
        if (info.playbackMode === 'direct' && info.streamProxyUrl) {
          state.mode = 'html5';
          state.origin = 'newpipe_stream';
          state.streamUrl = info.streamProxyUrl;
          assignAudioSource(standby.audio, info.streamProxyUrl);
          standby.audio.load();
          standby.audio.playbackRate = playbackRateRef.current;
          setDeckLevel(standbyId, 0);

          directReady = await waitForStandbyReady(standby.audio, 2, 8000);
          if (
            !directReady &&
            !standby.audio.error &&
            (standby.audio.readyState >= 2 ||
              (standby.audio.readyState >= 1 && standby.audio.buffered.length > 0))
          ) {
            directReady = true;
          }
          if (!isStillValid()) {
            clearDeckAudio(standbyId);
            if (preloadStartedForRef.current === key) preloadStartedForRef.current = null;
            return;
          }
          if (directReady && Number.isFinite(standby.audio.duration) && standby.audio.duration > 0) {
            state.durationSeconds = standby.audio.duration;
          }
        }

        if (!directReady) {
          clearDeckAudio(standbyId);
          const blobOk = await loadBlobFallbackOnStandby(cachedAudioId);
          if (!isStillValid()) {
            clearDeckAudio(standbyId);
            if (preloadStartedForRef.current === key) preloadStartedForRef.current = null;
            return;
          }
          if (!blobOk) {
            markPreloadFailed(true);
            return;
          }
        }

        if (
          settingsRef.current.autoMix === true &&
          settingsRef.current.skipSilence === true &&
          state.streamUrl
        ) {
          state.introOffsetSec = await detectLeadingSilenceSeconds(
            state.streamUrl,
            audioCtxRef.current,
            state.durationSeconds,
            (decoded) => {
              const meta = analyzeAudioBufferMixMeta(decoded);
              if (meta) mixHooksRef.current?.onTrackMixMetaAnalyzed?.(nextTrackObj.id, meta);
            }
          );
          if (!isStillValid()) {
            clearDeckAudio(standbyId);
            if (preloadStartedForRef.current === key) preloadStartedForRef.current = null;
            return;
          }
        }

        state.ready = true;
        state.loading = false;
        preloadFailedAtRef.current = null;
      } catch {
        markPreloadFailed(true);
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

      const initialSeek = initialSeekSeconds > 0 ? initialSeekSeconds : 0;
      pendingYtVideoIdRef.current = videoId;
      pendingYtSeekRef.current = initialSeek;
      pendingYtSeqRef.current = seq;
      ytBufferingSinceRef.current = null;
      ytLastProgressRef.current = { t: initialSeek, at: Date.now() };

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
        }, 8000);
      };

      if (!ytPlayerRef.current) {
        const allowOriginParam =
          typeof window !== 'undefined' &&
          !isTauriRuntime() &&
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
              ...(initialSeek > 0 ? { start: Math.floor(initialSeek) } : {}),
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
                  const targetId = pendingYtVideoIdRef.current;
                  const targetSeek = pendingYtSeekRef.current;
                  ytPlayerRef.current?.loadVideoById?.(
                    targetSeek > 0 ? { videoId: targetId, startSeconds: targetSeek } : targetId
                  );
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
                  ytBufferingSinceRef.current = null;
                  ytPlayerRef.current?.setPlaybackRate?.(playbackRateRef.current);
                  if (pendingYtSeekRef.current > 0) {
                    const seekSec = pendingYtSeekRef.current;
                    pendingYtSeekRef.current = 0;
                    const curYt = ytPlayerRef.current?.getCurrentTime?.() || 0;
                    if (Math.abs(curYt - seekSec) > 1.2) {
                      ytPlayerRef.current?.seekTo?.(seekSec, true);
                    }
                  }
                  ytLastProgressRef.current = {
                    t: ytPlayerRef.current?.getCurrentTime?.() || 0,
                    at: Date.now(),
                  };
                  setPlaybackError(null);
                  setIsPlaying(true);
                  setIsBuffering(false);
                } else if (ev.data === st.PAUSED) {
                  clearYtWatchdog();
                  ytBufferingSinceRef.current = null;
                  setIsPlaying(false);
                } else if (ev.data === st.BUFFERING) {
                  if (!ytBufferingSinceRef.current) {
                    ytBufferingSinceRef.current = Date.now();
                  }
                  setIsBuffering(true);
                  if (!ytWatchdogTimerRef.current) {
                    armYtWatchdog();
                  }
                } else if (ev.data === st.ENDED) {
                  clearYtWatchdog();
                  ytBufferingSinceRef.current = null;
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
        pendingYtSeekRef.current = startSec;
        if (ytReadyRef.current && typeof ytPlayerRef.current?.loadVideoById === 'function') {
          ytPlayerRef.current.unMute?.();
          startYtFadeIn();
          ytPlayerRef.current.loadVideoById(
            startSec > 0 ? { videoId, startSeconds: startSec } : videoId
          );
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
                ytPlayerRef.current.loadVideoById(
                  startSec > 0 ? { videoId, startSeconds: startSec } : videoId
                );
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
            fallbackDirectTried: false,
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

        const trackedPos =
          lastPlaybackPosRef.current.seq === seq ? lastPlaybackPosRef.current.sec : 0;
        const rawPos =
          activeEngineRef.current === 'html5'
            ? deck.audio.currentTime || 0
            : ytPlayerRef.current?.getCurrentTime?.() || 0;
        const bestPos = Math.max(Number.isFinite(rawPos) ? rawPos : 0, trackedPos);
        const resumeAtSec = Number.isFinite(bestPos) && bestPos > 0.4 ? bestPos : 0;

        const clearHtml5Watchdog = () => {
          if (html5WatchdogTimerRef.current) {
            window.clearTimeout(html5WatchdogTimerRef.current);
            html5WatchdogTimerRef.current = null;
          }
          html5StallBaseTimeRef.current = null;
        };

        const armHtml5Watchdog = () => {
          clearHtml5Watchdog();
          const baseTime =
            lastPlaybackPosRef.current.seq === seq ? Math.max(resumeAtSec, lastPlaybackPosRef.current.sec) : resumeAtSec;
          html5StallBaseTimeRef.current = baseTime;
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
            if (
              audioEl &&
              !audioEl.paused &&
              audioEl.readyState < 3 &&
              Math.abs((audioEl.currentTime || 0) - baseTime) < 0.15
            ) {
              lastPlaybackErrorDetailRef.current =
                lastPlaybackErrorDetailRef.current || 'HTTP audio stream stalled during playback';
              void recoveryFnRef.current('html5');
            }
          }, 6500);
        };

        const tryPlayDirectUrl = async (url: string, isBlobUrl: boolean): Promise<boolean> => {
          if (seq !== playSeqRef.current) return true;
          // If the current HTML5 deck recovered on its own while fallback was downloading, keep playing seamlessly
          if (
            sourceFailureReason === 'html5' &&
            activeEngineRef.current === 'html5' &&
            activeDeckRef.current === deckId &&
            !deck.audio.paused &&
            !deck.audio.error &&
            deck.audio.readyState >= 3 &&
            (deck.audio.currentTime || 0) > bestPos + 1.5
          ) {
            return true;
          }
          const latestPos =
            lastPlaybackPosRef.current.seq === seq ? lastPlaybackPosRef.current.sec : 0;
          const targetResumeSec = Math.max(resumeAtSec, Number.isFinite(latestPos) ? latestPos : 0);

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

          const standbyId = deckId === 'A' ? 'B' : 'A';
          const targetDeck = decksRef.current?.[standbyId] || deck;
          const targetId = decksRef.current?.[standbyId] ? standbyId : deckId;

          // Prepare standby deck without wiping active deck prematurely
          clearDeckAudio(targetId);
          ensureAudioGraph(eqGainsRef.current, crossfadeInMs > 0);
          activeEngineRef.current = 'html5';
          if (isBlobUrl) {
            targetDeck.objectUrl = url;
          }
          assignAudioSource(targetDeck.audio, url);
          targetDeck.audio.playbackRate = playbackRateRef.current;
          setDeckLevel(targetId, crossfadeInMs > 0 ? 0 : 1);
          setPlaybackOrigin('newpipe_stream');

          if (targetResumeSec > 0.4) {
            let seekApplied = false;
            const doResumeSeek = () => {
              if (seekApplied || seq !== playSeqRef.current) return;
              try {
                if (Math.abs((targetDeck.audio.currentTime || 0) - targetResumeSec) > 0.8) {
                  targetDeck.audio.currentTime = targetResumeSec;
                }
                seekApplied = true;
              } catch {
                // ignore
              }
            };
            if (targetDeck.audio.readyState >= 1) {
              doResumeSeek();
            } else {
              targetDeck.audio.addEventListener('loadedmetadata', doResumeSeek, { once: true });
              targetDeck.audio.addEventListener('canplay', doResumeSeek, { once: true });
            }
          }
          if (!isBlobUrl) {
            armHtml5Watchdog();
          }
          if (audioCtxRef.current?.state === 'suspended') {
            void audioCtxRef.current.resume().catch(() => {});
          }
          const started = await safePlayElement(targetDeck.audio);
          if (!started || seq !== playSeqRef.current) return true;

          // Swap active deck to target deck and clean up previous deck
          if (targetId !== deckId) {
            activeDeckRef.current = targetId;
            clearDeckAudio(deckId);
          }

          if (targetResumeSec > 0.4 && Math.abs((targetDeck.audio.currentTime || 0) - targetResumeSec) > 1.5) {
            try {
              targetDeck.audio.currentTime = targetResumeSec;
            } catch {
              // ignore
            }
          }
          if (crossfadeInMs > 0) {
            rampDeckGain(targetId, 0, 1, crossfadeInMs, 'incoming');
          } else {
            setDeckLevel(targetId, 1);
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
              forceFb,
              {
                title: track.title,
                artist: track.artist,
                isAudio: track.isAudio,
              }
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
        ): Promise<{ played: boolean; hadDirectUrl: boolean }> => {
          if (isTauriRuntime()) {
            const nativeFallback = await resolveNativeStreamInfo(
              targetVideoId,
              settingsRef.current.instancePreset,
              settingsRef.current.audioQuality || 'best',
              forceFb,
              {
                title: track.title,
                artist: track.artist,
                isAudio: track.isAudio,
              }
            );
            if (seq !== playSeqRef.current) return { played: true, hadDirectUrl: true };
            if (nativeFallback?.playbackMode === 'direct' && nativeFallback.streamProxyUrl) {
              try {
                const played = await tryPlayDirectUrl(nativeFallback.streamProxyUrl, false);
                if (played) return { played: true, hadDirectUrl: true };
              } catch (err) {
                lastPlaybackErrorDetailRef.current =
                  err instanceof Error ? err.message : String(err);
              }
              return { played: false, hadDirectUrl: true };
            } else {
              const nativeErr = getLastNativeStreamError();
              if (nativeErr) {
                lastPlaybackErrorDetailRef.current = nativeErr;
              }
              return { played: false, hadDirectUrl: false };
            }
          } else {
            const streamFallback = await getStreamInfo(
              targetVideoId,
              settingsRef.current.instancePreset,
              settingsRef.current.audioQuality || 'best',
              forceFb,
              {
                title: track.title,
                artist: track.artist,
                isAudio: track.isAudio,
              }
            );
            if (seq !== playSeqRef.current) return { played: true, hadDirectUrl: true };
            if (streamFallback.playbackMode === 'direct' && streamFallback.streamProxyUrl) {
              try {
                const played = await tryPlayDirectUrl(streamFallback.streamProxyUrl, false);
                if (played) return { played: true, hadDirectUrl: true };
              } catch (err) {
                lastPlaybackErrorDetailRef.current =
                  err instanceof Error ? err.message : String(err);
              }
              return { played: false, hadDirectUrl: true };
            }
          }
          return { played: false, hadDirectUrl: false };
        };

        try {
          setIsBuffering(true);
          setPlaybackError(null);

          // Check local offline vault before hitting network/embed recovery (also covers online playback stalls)
          if (!ytState.blobTried) {
            const cachedVault = await readEncryptedAudio(track.id).catch(() => null);
            if (seq !== playSeqRef.current) return true;
            if (cachedVault && isValidAudioPayload(cachedVault.bytes)) {
              const mime = sniffAudioMime(cachedVault.bytes, cachedVault.mimeType || 'audio/mp4');
              const blobUrl = URL.createObjectURL(
                new Blob([new Uint8Array(cachedVault.bytes)], { type: mime })
              );
              try {
                const played = await tryPlayDirectUrl(blobUrl, true);
                if (played) {
                  setPlaybackOrigin('offline_vault');
                  return true;
                }
              } catch {
                URL.revokeObjectURL(blobUrl);
              }
            }
          }

          if (isTauriRuntime()) {
            // In Tauri desktop: only fall back to force-fallback URL + RAM blob when an initial
            // direct stream actually started and failed/stalled; skip redundant RAM blob download
            // if fallback direct resolution returned no URL (extractors + download rescue already failed).
            if (sourceFailureReason === 'html5' && ytState.directTried) {
              let fallbackHadDirectUrl = true;
              if (!ytState.fallbackDirectTried) {
                ytState.fallbackDirectTried = true;
                const fallbackDirectRes = await tryResolveDirectForId(track.id, true);
                if (fallbackDirectRes.played || seq !== playSeqRef.current) {
                  return true;
                }
                fallbackHadDirectUrl = fallbackDirectRes.hadDirectUrl;
              }

              if (!ytState.blobTried && fallbackHadDirectUrl) {
                ytState.blobTried = true;
                const blobOk = await tryPlayBlobForId(track.id, false);
                if (blobOk || seq !== playSeqRef.current) {
                  return true;
                }
              }
            }
          } else if (
            sourceFailureReason === 'html5' &&
            !ytState.fallbackDirectTried
          ) {
            ytState.fallbackDirectTried = true;
            ytState.directTried = true;
            const directRes = await tryResolveDirectForId(track.id, true);
            if (directRes.played || seq !== playSeqRef.current) {
              return true;
            }
          }

          if (!isTauriRuntime() && sourceFailureReason === 'html5' && !ytState.ytTried && seq === playSeqRef.current) {
            ytState.ytTried = true;
            try {
              stopAllEngines();
              activeEngineRef.current = 'yt';
              setPlaybackOrigin('youtube_embed');
              await loadYtAndPlayRef.current(track.id, resumeAtSec, seq, crossfadeInMs);
              return true;
            } catch {
              // fall through to embed bypass chain
            }
          }

          // Bypass Stage 3: Switch between youtube-nocookie.com and standard youtube.com host (browser path)
          if (!isTauriRuntime() && !ytState.altHostTried && seq === playSeqRef.current) {
            ytState.altHostTried = true;
            const altHost = ytHostModeRef.current === 'nocookie' ? 'standard' : 'nocookie';
            stopAllEngines();
            activeEngineRef.current = 'yt';
            setPlaybackOrigin('youtube_embed');
            await loadYtAndPlayRef.current(track.id, resumeAtSec, seq, crossfadeInMs, altHost);
            return true;
          }

          // If yt_embed failed on both hosts (browser path), try direct blob download
          if (!isTauriRuntime() && sourceFailureReason === 'yt_embed' && !ytState.blobTried) {
            ytState.directTried = true;
            ytState.blobTried = true;
            const blobOk = await tryPlayBlobForId(track.id, true);
            if (blobOk || seq !== playSeqRef.current) {
              return true;
            }
          }



          // Final desktop rescue: try YouTube IFrame embed only after all native direct, blob, and alt-track extractors fail
          if (isTauriRuntime() && !ytState.ytTried && seq === playSeqRef.current) {
            ytState.ytTried = true;
            try {
              stopAllEngines();
              activeEngineRef.current = 'yt';
              setPlaybackOrigin('youtube_embed');
              await loadYtAndPlayRef.current(track.id, resumeAtSec, seq, crossfadeInMs, 'standard');
              return true;
            } catch {
              // ignore embed failure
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

  offlineRecoveryFnRef.current = async (stallAtSec: number) => {
    const activeVault = activeVaultTrackRef.current;
    if (!activeVault || activeVault.seq !== playSeqRef.current) return;
    const seq = activeVault.seq;
    const deckId = activeDeckRef.current;
    const deck = decksRef.current?.[deckId];
    if (!deck) return;

    const src = deck.audio.getAttribute('src') || '';
    if (!src.startsWith('blob:')) {
      try {
        const cached = await readEncryptedAudio(activeVault.track.id);
        if (seq !== playSeqRef.current) return;
        if (cached && isValidAudioPayload(cached.bytes)) {
          const standbyId = deckId === 'A' ? 'B' : 'A';
          const targetDeck = decksRef.current?.[standbyId] || deck;
          const targetId = decksRef.current?.[standbyId] ? standbyId : deckId;

          clearDeckAudio(targetId);
          ensureAudioGraph(eqGainsRef.current, false);
          activeEngineRef.current = 'html5';
          const mime = sniffAudioMime(cached.bytes, cached.mimeType || 'audio/mp4');
          const blobUrl = URL.createObjectURL(new Blob([new Uint8Array(cached.bytes)], { type: mime }));
          targetDeck.objectUrl = blobUrl;
          assignAudioSource(targetDeck.audio, blobUrl);
          targetDeck.audio.playbackRate = playbackRateRef.current;
          setDeckLevel(targetId, 1);
          setPlaybackOrigin('offline_vault');

          if (stallAtSec > 0.3) {
            const applySeek = () => {
              if (seq !== playSeqRef.current) return;
              try {
                targetDeck.audio.currentTime = stallAtSec;
              } catch {
                // ignore
              }
            };
            if (targetDeck.audio.readyState >= 1) applySeek();
            else targetDeck.audio.addEventListener('loadedmetadata', applySeek, { once: true });
          }

          if (audioCtxRef.current?.state === 'suspended') {
            void audioCtxRef.current.resume().catch(() => {});
          }
          await playHtml5WithTimeout(targetDeck.audio, 6000);
          if (seq !== playSeqRef.current) return;

          if (targetId !== deckId) {
            activeDeckRef.current = targetId;
            clearDeckAudio(deckId);
          }
          setIsPlaying(true);
          setIsBuffering(false);
          setPlaybackError(null);
          return;
        }
      } catch {
        if (seq !== playSeqRef.current) return;
      }
    }

    if (seq !== playSeqRef.current) return;
    setIsBuffering(false);
    setIsPlaying(false);
    setPlaybackError(
      'Offline audio could not be decoded. The download may be incomplete or damaged; please delete and redownload it in online mode.'
    );
  };

  const resolveAudioTrackId = useCallback(async (track: Track): Promise<string> => {
    return track.id;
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
        mixTransition?: ResolvedMixTransition;
      }
    ) => {
      const seq = ++playSeqRef.current;
      html5RecoveryPromiseRef.current = null;
      lastPlaybackErrorDetailRef.current = null;
      ytRecoveryStateRef.current = {
        seq,
        directTried: false,
        fallbackDirectTried: false,
        blobTried: false,
        ytTried: false,
        altHostTried: false,
        altTracks: null,
        altIndex: 0,
        inFlight: false,
      };
      const resumeAt = Math.max(0, initialSeekSeconds || 0);
      lastPlaybackPosRef.current = { seq, sec: resumeAt };
      const crossfadeInMs = options?.crossfadeInMs ?? 0;
      const preserveOutgoing = options?.preserveOutgoingDeckId;
      const activeMixTransition = options?.mixTransition;
      activeOnlineTrackRef.current = null;
      activeVaultTrackRef.current = { track, seq };

      if (!isResume) {
        onTrackStartRef.current?.(track);
      }

      needsInitialLoadRef.current = false;
      pendingSeekRef.current = 0;
      crossfadeTriggeredRef.current = false;
      analyserHeardAudioRef.current = false;
      outroSilenceStartAtRef.current = null;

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
      ytBufferingSinceRef.current = null;
      html5StallBaseTimeRef.current = null;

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

      const prewarmQueueAhead = (playingTrackId: string) => {
        const q = queueRef.current;
        const idx = currentIndexRef.current;
        if (!isOfflineRef.current) {
          const candidates = [
            q[idx + 1] ?? (repeatRef.current === 'all' && q.length > 1 ? q[0] : undefined),
            q[idx + 2],
          ].filter((t): t is Track => Boolean(t?.id && t.id !== playingTrackId));
          for (const t of candidates) {
            prewarmStreamInfo(
              t.id,
              settingsRef.current.instancePreset,
              settingsRef.current.audioQuality || 'best',
              {
                title: t.title,
                artist: t.artist,
                isAudio: t.isAudio,
              }
            );
          }
        }
        if (sleepTimerModeRef.current !== 'end_of_track' && !shuffleRef.current) {
          const nextIdx =
            idx + 1 < q.length ? idx + 1 : repeatRef.current === 'all' && q.length > 1 ? 0 : -1;
          if (nextIdx >= 0 && nextIdx !== idx) {
            window.setTimeout(() => {
              if (
                seq === playSeqRef.current &&
                currentIndexRef.current === idx &&
                !crossfadeInProgressRef.current
              ) {
                void preloadNextTrackRef.current(nextIdx, idx, seq);
              }
            }, 150);
          }
        }
      };

      const tryPlayVaultId = async (vaultTrackId: string): Promise<boolean> => {
        const deck = getDeck(targetDeckId);
        if (!deck) return false;
        const effectiveStartSec = resumeAt;

        // Zero-copy native loopback stream for offline files on PC desktop (falls back cleanly to Blob if needed)
        if (isTauriRuntime()) {
          try {
            const nativeOffline = await openNativeOfflineStream(vaultTrackId);
            if (seq !== playSeqRef.current) return true;
            if (nativeOffline?.streamProxyUrl) {
              ensureAudioGraph(eqGainsRef.current, crossfadeInMs > 0);
              activeEngineRef.current = 'html5';
              assignAudioSource(deck.audio, nativeOffline.streamProxyUrl);
              deck.audio.playbackRate = playbackRateRef.current;
              setDeckLevel(targetDeckId, crossfadeInMs > 0 ? 0 : 1);
              setPlaybackOrigin('offline_vault');
              applyHtml5ResumeSeek(deck.audio, effectiveStartSec);
              if (audioCtxRef.current?.state === 'suspended') {
                void audioCtxRef.current.resume().catch(() => {});
              }
              await playHtml5WithTimeout(deck.audio, 5000);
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
                rampDeckGain(
                  targetDeckId,
                  0,
                  1,
                  crossfadeInMs,
                  'incoming',
                  undefined,
                  activeMixTransition?.curve,
                  activeMixTransition
                );
              }
              setIsPlaying(true);
              setIsBuffering(false);
              prewarmQueueAhead(vaultTrackId);
              return true;
            }
          } catch {
            if (seq !== playSeqRef.current) return true;
            clearDeckAudio(targetDeckId);
          }
        }

        // Blob fallback (both Web and Tauri desktop when loopback stream is unavailable or stalled)
        try {
          const cached = await readEncryptedAudio(vaultTrackId);
          if (seq !== playSeqRef.current) return true;
          if (cached && isValidAudioPayload(cached.bytes)) {
            ensureAudioGraph(eqGainsRef.current, crossfadeInMs > 0);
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
            if (audioCtxRef.current?.state === 'suspended') {
              void audioCtxRef.current.resume().catch(() => {});
            }
            await playHtml5WithTimeout(deck.audio, 6000);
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
              rampDeckGain(
                targetDeckId,
                0,
                1,
                crossfadeInMs,
                'incoming',
                undefined,
                activeMixTransition?.curve,
                activeMixTransition
              );
            }

            setIsPlaying(true);
            setIsBuffering(false);
            prewarmQueueAhead(vaultTrackId);
            return true;
          }
        } catch {
          if (seq !== playSeqRef.current) return true;
          clearDeckAudio(targetDeckId);
        }
        return false;
      };

      // Always play from offline encrypted cache first whenever cached — in both offline & online mode (saves data)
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

      if (!isTauriRuntime()) {
        void ensureYouTubeIframeApi().catch(() => {});
      }

      // On Web when online and track is NOT cached, resolve official audio ID & stream concurrently
      const earlyWebOnlinePromise =
        !isTauriRuntime()
          ? (async () => {
              const resolvedId = await resolveAudioTrackId(track);
              const resolvedTrackObj: Track =
                resolvedId !== track.id ? { ...track, id: resolvedId, isAudio: true } : track;
              const streamInfo = await getStreamInfo(
                resolvedId,
                settingsRef.current.instancePreset,
                settingsRef.current.audioQuality || 'best',
                false,
                {
                  title: resolvedTrackObj.title,
                  artist: resolvedTrackObj.artist,
                  isAudio: resolvedTrackObj.isAudio,
                }
              );
              return { resolvedId, resolvedTrackObj, streamInfo };
            })()
          : null;
      if (earlyWebOnlinePromise) {
        void earlyWebOnlinePromise.catch(() => {});
      }

      try {
        const earlyOutcome = earlyWebOnlinePromise ? await earlyWebOnlinePromise : null;
        if (seq !== playSeqRef.current) return;

        const playVideoId = earlyOutcome
          ? earlyOutcome.resolvedId
          : await resolveAudioTrackId(track);
        if (seq !== playSeqRef.current) return;

        if (!isTauriRuntime() && playVideoId !== track.id && (await tryPlayVaultId(playVideoId))) {
          return;
        }
        if (seq !== playSeqRef.current) return;

        const resolvedTrack: Track =
          earlyOutcome?.resolvedTrackObj ||
          (playVideoId !== track.id ? { ...track, id: playVideoId, isAudio: true } : track);
        activeOnlineTrackRef.current = { track: resolvedTrack, seq, crossfadeInMs };
        const deck = getDeck(targetDeckId);

        const info = earlyOutcome
          ? earlyOutcome.streamInfo
          : await getStreamInfo(
              playVideoId,
              settingsRef.current.instancePreset,
              settingsRef.current.audioQuality || 'best',
              false,
              {
                title: resolvedTrack.title,
                artist: resolvedTrack.artist,
                isAudio: resolvedTrack.isAudio,
              }
            );
        if (seq !== playSeqRef.current) return;

        if (info.durationSeconds && info.durationSeconds > 0) {
          setDuration(info.durationSeconds);
        }

        if (info.playbackMode === 'direct' && info.streamProxyUrl && deck) {
          ytRecoveryStateRef.current.directTried = true;
          ensureAudioGraph(eqGainsRef.current, crossfadeInMs > 0);
          activeEngineRef.current = 'html5';
          if (info.streamProxyUrl.startsWith('blob:')) {
            deck.objectUrl = info.streamProxyUrl;
          }
          assignAudioSource(deck.audio, info.streamProxyUrl);
          deck.audio.playbackRate = playbackRateRef.current;
          setDeckLevel(targetDeckId, crossfadeInMs > 0 ? 0 : 1);
          setPlaybackOrigin(info.provider === 'offline_vault' ? 'offline_vault' : 'newpipe_stream');
          applyHtml5ResumeSeek(deck.audio, resumeAt);

          if (!info.streamProxyUrl.startsWith('blob:')) {
            html5StallBaseTimeRef.current = 0;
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
              if (
                audioEl &&
                !audioEl.paused &&
                audioEl.readyState < 2 &&
                audioEl.buffered.length === 0 &&
                (audioEl.currentTime || 0) < 0.05
              ) {
                lastPlaybackErrorDetailRef.current =
                  lastPlaybackErrorDetailRef.current || 'HTTP audio stream stalled before first frame';
                void recoveryFnRef.current('html5');
              }
            }, 8500);
          }

          if (audioCtxRef.current?.state === 'suspended') {
            void audioCtxRef.current.resume().catch(() => {});
          }
          const started = await safePlayElement(deck.audio);
          if (!started || seq !== playSeqRef.current) return;

          if (resumeAt > 0 && Math.abs((deck.audio.currentTime || 0) - resumeAt) > 1.5) {
            try {
              deck.audio.currentTime = resumeAt;
            } catch {
              // ignore
            }
          }

          if (crossfadeInMs > 0) {
            rampDeckGain(
              targetDeckId,
              0,
              1,
              crossfadeInMs,
              'incoming',
              undefined,
              activeMixTransition?.curve,
              activeMixTransition
            );
          }

          setIsPlaying(true);
          setIsBuffering(false);
          window.setTimeout(() => {
            if (seq === playSeqRef.current) {
              prewarmQueueAhead(playVideoId);
            }
          }, 250);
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
        await loadYtAndPlay(playVideoId, resumeAt, seq, crossfadeInMs);
      } catch (err) {
        if (seq !== playSeqRef.current || isPlayInterruptedError(err)) return;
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
      stopAllEngines,
    ]
  );

  const executeAutoTransition = useCallback(
    (nextIdx: number, fadeOverrideMs?: number) => {
      if (crossfadeInProgressRef.current) return;
      const q = queueRef.current;
      const nextTrackObj = q[nextIdx];
      if (!nextTrackObj) return;

      const pre = preloadedRef.current;
      const outgoingId = activeDeckRef.current;
      const outgoingDeck = getDeck(outgoingId);
      const outgoingTrack = q[currentIndexRef.current];
      const isHtml5Now = activeEngineRef.current === 'html5' && Boolean(outgoingDeck);
      const playlistMixOn = Boolean(mixHooksRef.current?.isPlaylistMixActive?.());
      const mixEnabled = settingsRef.current.autoMix === true || playlistMixOn;
      const resolvedTransition: ResolvedMixTransition =
        outgoingTrack && mixHooksRef.current?.resolveTransition
          ? mixHooksRef.current.resolveTransition(outgoingTrack, nextTrackObj)
          : resolveMixTransition(null);
      const configuredFadeMs =
        fadeOverrideMs !== undefined
          ? fadeOverrideMs
          : Math.round(resolvedTransition.durationSec * 1000);
      const useCrossfade = mixEnabled && configuredFadeMs > 0;
      const fadeDurationMs = configuredFadeMs;
      const activeCurve = resolvedTransition.curve;

      // Case 1: Preloaded HTML5 standby deck ready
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
        if (incomingDeck && !incomingDeck.audio.error && incomingDeck.audio.readyState >= 1) {
          clearTransitionTimers();
          const seq = ++playSeqRef.current;
          preloadedRef.current = null;
          preloadStartedForRef.current = null;
          preloadFailedAtRef.current = null;

          const maxIncomingOffset = Math.max(
            0,
            (pre.durationSeconds || nextTrackObj.durationSeconds || 30) - 5
          );
          const manualInOffset = useCrossfade ? resolvedTransition.inOffsetSec || 0 : 0;
          const silenceOffset =
            useCrossfade &&
            settingsRef.current.skipSilence === true &&
            pre.introOffsetSec &&
            pre.introOffsetSec > 0.25
              ? pre.introOffsetSec
              : 0;
          const startOffsetSec = Math.min(
            maxIncomingOffset,
            manualInOffset > 0 ? manualInOffset : silenceOffset
          );

          activeDeckRef.current = incomingId;
          activeEngineRef.current = 'html5';
          activeOnlineTrackRef.current =
            pre.origin === 'newpipe_stream'
              ? { track: nextTrackObj, seq, crossfadeInMs: useCrossfade ? fadeDurationMs : 0 }
              : null;
          lastPlaybackPosRef.current = { seq, sec: startOffsetSec };
          ytRecoveryStateRef.current = {
            seq,
            directTried: pre.origin === 'newpipe_stream',
            fallbackDirectTried: false,
            blobTried: false,
            ytTried: false,
            altHostTried: false,
            altTracks: null,
            altIndex: 0,
            inFlight: false,
          };
          crossfadeTriggeredRef.current = false;
          analyserHeardAudioRef.current = false;
          outroSilenceStartAtRef.current = null;
          needsInitialLoadRef.current = false;
          pendingSeekRef.current = 0;

          setCurrentIndex(nextIdx);
          onTrackStartRef.current?.(nextTrackObj);
          setPlaybackOrigin(pre.origin);
          setPlaybackError(null);
          setDuration(pre.durationSeconds || nextTrackObj.durationSeconds || 0);
          setCurrentTime(startOffsetSec);

          try {
            if (startOffsetSec > 0) {
              try {
                incomingDeck.audio.currentTime = startOffsetSec;
              } catch {
                // ignore
              }
            }
            const baseRate = playbackRateRef.current;
            const beatStartRatio =
              useCrossfade && resolvedTransition.beatmatch
                ? resolvedTransition.beatmatchStartRatio
                : 1;
            incomingDeck.audio.playbackRate = baseRate * beatStartRatio;

            if (!useCrossfade) {
              clearDeckAudio(outgoingId);
              setDeckLevel(incomingId, 1);
              void safePlayElement(incomingDeck.audio).catch(() => {});
              setIsPlaying(true);
              setIsBuffering(false);
              return;
            }

            crossfadeInProgressRef.current = true;
            setDeckLevel(incomingId, 0);
            void safePlayElement(incomingDeck.audio).catch(() => {});
            setIsPlaying(true);
            setIsBuffering(false);
          } catch {
            crossfadeInProgressRef.current = false;
            void startTrack(nextTrackObj, startOffsetSec, false, {
              crossfadeInMs: useCrossfade ? fadeDurationMs : 0,
              mixTransition: useCrossfade ? resolvedTransition : undefined,
            });
            return;
          }

          const startTime = performance.now();
          const outStartLevel = outgoingDeck?.level ?? 1;
          const beatStartRatio =
            resolvedTransition.beatmatch ? resolvedTransition.beatmatchStartRatio : 1;
          crossfadeTimerRef.current = window.setInterval(() => {
            if (seq !== playSeqRef.current) {
              if (crossfadeTimerRef.current) {
                window.clearInterval(crossfadeTimerRef.current);
                crossfadeTimerRef.current = null;
              }
              if (beatStartRatio !== 1) {
                try {
                  incomingDeck.audio.playbackRate = playbackRateRef.current;
                } catch {
                  // ignore
                }
              }
              clearDeckAudio(outgoingId);
              crossfadeInProgressRef.current = false;
              return;
            }
            const p = Math.max(0, Math.min(1, (performance.now() - startTime) / fadeDurationMs));
            const outFactor =
              outStartLevel *
              evalMixVolumeValue(
                p,
                'out',
                resolvedTransition.volumeMode,
                activeCurve,
                resolvedTransition.volumeOutPoints
              );
            const inFactor = evalMixVolumeValue(
              p,
              'in',
              resolvedTransition.volumeMode,
              activeCurve,
              resolvedTransition.volumeInPoints
            );
            setDeckLevel(outgoingId, outFactor);
            setDeckLevel(incomingId, inFactor);
            applyDeckMixFilter(outgoingId, 'outgoing', p, resolvedTransition);
            applyDeckMixFilter(incomingId, 'incoming', p, resolvedTransition);
            if (beatStartRatio !== 1) {
              try {
                const curRatio = beatStartRatio + (1 - beatStartRatio) * p;
                incomingDeck.audio.playbackRate = playbackRateRef.current * curRatio;
              } catch {
                // ignore
              }
            }

            if (p >= 1) {
              if (crossfadeTimerRef.current) {
                window.clearInterval(crossfadeTimerRef.current);
                crossfadeTimerRef.current = null;
              }
              if (beatStartRatio !== 1) {
                try {
                  incomingDeck.audio.playbackRate = playbackRateRef.current;
                } catch {
                  // ignore
                }
              }
              clearDeckAudio(outgoingId);
              resetDeckFilters(incomingId);
              setDeckLevel(incomingId, 1);
              crossfadeInProgressRef.current = false;
              // Immediately begin preloading the following track once the outgoing deck is free
              if (sleepTimerModeRef.current !== 'end_of_track' && !shuffleRef.current) {
                const upcomingIdx = pickNextIndexRef.current();
                if (upcomingIdx !== null && upcomingIdx !== currentIndexRef.current) {
                  void preloadNextTrackRef.current(
                    upcomingIdx,
                    currentIndexRef.current,
                    playSeqRef.current
                  );
                }
              }
            }
          }, 25);
          return;
        }
      }

      // Case 2: No crossfade (Auto Mix OFF or manual cut) -> switch to next track
      if (!useCrossfade) {
        clearTransitionTimers();
        setCurrentIndex(nextIdx);
        void startTrack(nextTrackObj, 0, false, {
          crossfadeInMs: 0,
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
        const manualInOffset = Math.max(0, resolvedTransition.inOffsetSec || 0);
        rampDeckGain(
          outgoingId,
          outgoingDeck?.level ?? 1,
          0,
          fadeDurationMs,
          'outgoing',
          () => {
            clearDeckAudio(outgoingId);
            crossfadeInProgressRef.current = false;
            if (sleepTimerModeRef.current !== 'end_of_track' && !shuffleRef.current) {
              const upcomingIdx = pickNextIndexRef.current();
              if (upcomingIdx !== null && upcomingIdx !== currentIndexRef.current) {
                void preloadNextTrackRef.current(
                  upcomingIdx,
                  currentIndexRef.current,
                  playSeqRef.current
                );
              }
            }
          },
          activeCurve,
          resolvedTransition
        );
        void startTrack(nextTrackObj, manualInOffset, false, {
          crossfadeInMs: fadeDurationMs,
          preserveOutgoingDeckId: outgoingId,
          mixTransition: resolvedTransition,
        });
        return;
      }

      // Case 4: Auto Mix ON with outgoing YouTube embed -> fade down, then fade next track in
      if (activeEngineRef.current === 'yt' && ytPlayerRef.current) {
        clearTransitionTimers();
        crossfadeInProgressRef.current = true;
        const startTime = performance.now();
        const ytStartVol = Math.round(volumeRef.current * 100);
        const fadeOutMs = Math.min(fadeDurationMs, 2500);
        ytFadeTimerRef.current = window.setInterval(() => {
          const p = Math.max(0, Math.min(1, (performance.now() - startTime) / fadeOutMs));
          try {
            ytPlayerRef.current?.setVolume(
              Math.round(ytStartVol * evalCrossfadeCurve(p, activeCurve, 'out'))
            );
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
              crossfadeInMs: fadeOutMs,
            });
          }
        }, 30);
      }
    },
    [
      applyDeckMixFilter,
      clearDeckAudio,
      clearTransitionTimers,
      getDeck,
      getStandbyDeckId,
      rampDeckGain,
      resetDeckFilters,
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

  // Automatically prewarm stream metadata and preload the next track in the queue
  // onto the standby deck every time playback starts or the queue order changes.
  useEffect(() => {
    if (!isPlaying || isBuffering) return;
    if (sleepTimerMode === 'end_of_track') return;
    if (currentIndex < 0 || queue.length <= 1) return;
    if (repeat === 'one' || shuffle) return;

    const nextIdx = currentIndex + 1 < queue.length ? currentIndex + 1 : repeat === 'all' ? 0 : -1;
    if (nextIdx < 0 || nextIdx === currentIndex) return;
    const nextTrackObj = queue[nextIdx];
    if (!nextTrackObj) return;

    const expectedSeq = playSeqRef.current;
    const expectedCurrentIdx = currentIndex;
    const timer = window.setTimeout(() => {
      if (playSeqRef.current !== expectedSeq || currentIndexRef.current !== expectedCurrentIdx) {
        return;
      }
      if (!isOffline && !isTauriRuntime()) {
        prewarmStreamInfo(
          nextTrackObj.id,
          settingsRef.current.instancePreset,
          settingsRef.current.audioQuality,
          {
            title: nextTrackObj.title,
            artist: nextTrackObj.artist,
            isAudio: nextTrackObj.isAudio,
          }
        );
      }
      void preloadNextTrackRef.current(nextIdx, expectedCurrentIdx, expectedSeq);
    }, 250);

    return () => window.clearTimeout(timer);
  }, [
    currentIndex,
    isBuffering,
    isOffline,
    isPlaying,
    queue,
    repeat,
    settings.audioQuality,
    settings.instancePreset,
    shuffle,
    sleepTimerMode,
  ]);

  useEffect(() => {
    if (!isTauriRuntime()) {
      void ensureYouTubeIframeApi().catch(() => {});
    }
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
        lowFilter: null,
        highFilter: null,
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

      const clearDeckStallWatchdog = () => {
        if (html5WatchdogTimerRef.current) {
          window.clearTimeout(html5WatchdogTimerRef.current);
          html5WatchdogTimerRef.current = null;
        }
        html5StallBaseTimeRef.current = null;
      };

      const armDeckStallWatchdog = () => {
        if (
          activeEngineRef.current !== 'html5' ||
          activeDeckRef.current !== deckId ||
          audio.paused ||
          !audio.getAttribute('src')
        ) {
          return;
        }
        if (html5WatchdogTimerRef.current) return;
        const stallAt = audio.currentTime || 0;
        html5StallBaseTimeRef.current = stallAt;
        const stalledSeq = playSeqRef.current;
        html5WatchdogTimerRef.current = window.setTimeout(() => {
          html5WatchdogTimerRef.current = null;
          if (
            stalledSeq !== playSeqRef.current ||
            activeEngineRef.current !== 'html5' ||
            activeDeckRef.current !== deckId ||
            audio.paused
          ) {
            return;
          }
          if (audio.readyState < 3 && Math.abs((audio.currentTime || 0) - stallAt) < 0.15) {
            lastPlaybackErrorDetailRef.current =
              lastPlaybackErrorDetailRef.current || 'Audio stream stalled during playback';
            if (isOfflineRef.current) {
              void offlineRecoveryFnRef.current(stallAt);
            } else {
              void recoveryFnRef.current('html5');
            }
          }
        }, 6000);
      };

      const onTime = () => {
        if (activeEngineRef.current !== 'html5' || activeDeckRef.current !== deckId) {
          return;
        }
        const cur = audio.currentTime || 0;
        if (cur > 0) {
          lastPlaybackPosRef.current = { seq: playSeqRef.current, sec: cur };
        }
        if (
          (!audio.paused && audio.readyState >= 3) ||
          ((html5StallBaseTimeRef.current !== null || html5WatchdogTimerRef.current !== null) &&
            Math.abs(cur - (html5StallBaseTimeRef.current ?? 0)) >= 0.15)
        ) {
          clearDeckStallWatchdog();
          setIsBuffering(false);
        }
        setCurrentTime(cur);
        const dur =
          Number.isFinite(audio.duration) && audio.duration > 0
            ? audio.duration
            : durationRef.current;
        if (dur > 0) {
          setDuration(dur);
        }

        const playlistMixOn = Boolean(mixHooksRef.current?.isPlaylistMixActive?.());
        const autoMixOn = settingsRef.current.autoMix === true || playlistMixOn;
        const skipSilenceOn = autoMixOn && settingsRef.current.skipSilence === true;
        const curTrackObj = queueRef.current[currentIndexRef.current];
        const previewNextIdx = pickNextIndexRef.current();
        const previewNextTrack =
          previewNextIdx !== null ? queueRef.current[previewNextIdx] : undefined;
        const fadeSec =
          curTrackObj && previewNextTrack && mixHooksRef.current?.resolveTransition
            ? mixHooksRef.current.resolveTransition(curTrackObj, previewNextTrack).outOffsetSec
            : getCrossfadeSeconds(settingsRef.current);

        if (deck.webAudioConnected && deck.analyser && dur > 16 && cur > 2) {
          if (!analyserBufRef.current || analyserBufRef.current.length !== deck.analyser.fftSize) {
            analyserBufRef.current = new Uint8Array(deck.analyser.fftSize);
          }
          const rms = computeAnalyserRms(deck.analyser, analyserBufRef.current);
          if (rms > 0.025 && cur < dur - Math.max(fadeSec + 6, 10)) {
            analyserHeardAudioRef.current = true;
          }
          if (
            skipSilenceOn &&
            analyserHeardAudioRef.current &&
            !crossfadeTriggeredRef.current &&
            !crossfadeInProgressRef.current
          ) {
            const outroScanWindow = Math.max(fadeSec + 10, 15);
            if (dur - cur <= outroScanWindow && dur - cur > fadeSec + 0.35) {
              if (rms < 0.02) {
                if (outroSilenceStartAtRef.current === null) {
                  outroSilenceStartAtRef.current = performance.now();
                }
              } else {
                outroSilenceStartAtRef.current = null;
              }
            } else {
              outroSilenceStartAtRef.current = null;
            }
          }
        }

        // Always keep the upcoming track preloaded & retried in the background while the current song plays
        if (sleepTimerModeRef.current !== 'end_of_track' && !shuffleRef.current) {
          const bgNextIdx = pickNextIndexRef.current();
          if (bgNextIdx !== null) {
            const bgPre = preloadedRef.current;
            const bgNextTrack = queueRef.current[bgNextIdx];
            const bgReady = Boolean(
              bgPre &&
                bgPre.ready &&
                bgPre.nextIndex === bgNextIdx &&
                bgNextTrack &&
                bgPre.track.id === bgNextTrack.id
            );
            if (!bgReady) {
              void preloadNextTrackRef.current(
                bgNextIdx,
                currentIndexRef.current,
                playSeqRef.current
              );
            }
          }
        }

        if (!autoMixOn || dur <= fadeSec + 4 || sleepTimerModeRef.current === 'end_of_track') return;

        const nextIdx = pickNextIndexRef.current();
        if (nextIdx === null) return;

        const preloadLeadSec = skipSilenceOn
          ? Math.max(18, fadeSec + 14)
          : Math.max(12, fadeSec + 8);
        if (dur - cur <= preloadLeadSec) {
          void preloadNextTrackRef.current(nextIdx, currentIndexRef.current, playSeqRef.current);
        }

        if (crossfadeTriggeredRef.current || crossfadeInProgressRef.current) return;

        // With Skip Silence ON: transition early when outro drops into sustained low energy/silence
        if (
          skipSilenceOn &&
          outroSilenceStartAtRef.current !== null &&
          performance.now() - outroSilenceStartAtRef.current >= 650 &&
          dur - cur <= Math.max(fadeSec + 10, 15)
        ) {
          outroSilenceStartAtRef.current = null;
          crossfadeTriggeredRef.current = true;
          executeAutoTransitionRef.current(nextIdx);
          return;
        }

        // With Auto Mix ON: trigger crossfade slightly before the configured overlap window
        if (dur - cur <= fadeSec + 0.35) {
          crossfadeTriggeredRef.current = true;
          executeAutoTransitionRef.current(nextIdx);
        }
      };

      const onPlay = () => {
        if (activeEngineRef.current !== 'html5' || activeDeckRef.current !== deckId) {
          return;
        }
        clearDeckStallWatchdog();
        if (audioCtxRef.current?.state === 'suspended') {
          void audioCtxRef.current.resume().catch(() => {});
        }
        setPlaybackError(null);
        setIsPlaying(true);
        setIsBuffering(false);
      };

      const onPause = () => {
        if (activeEngineRef.current === 'html5' && activeDeckRef.current === deckId) {
          clearDeckStallWatchdog();
          outroSilenceStartAtRef.current = null;
          setIsPlaying(false);
        }
      };

      const onWaiting = () => {
        if (activeEngineRef.current === 'html5' && activeDeckRef.current === deckId) {
          setIsBuffering(true);
          armDeckStallWatchdog();
        }
      };

      const onStalled = () => {
        if (activeEngineRef.current === 'html5' && activeDeckRef.current === deckId && !audio.paused) {
          setIsBuffering(true);
          armDeckStallWatchdog();
        }
      };

      const onCanPlay = () => {
        if (activeEngineRef.current === 'html5' && activeDeckRef.current === deckId) {
          clearDeckStallWatchdog();
          setIsBuffering(false);
        }
      };

      const onEnded = () => {
        if (activeEngineRef.current === 'html5' && activeDeckRef.current === deckId) {
          clearDeckStallWatchdog();
          handleEndedRef.current();
        }
      };

      const onError = () => {
        if (
          activeEngineRef.current === 'html5' &&
          activeDeckRef.current === deckId &&
          audio.getAttribute('src')
        ) {
          clearDeckStallWatchdog();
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
      audio.addEventListener('stalled', onStalled);
      audio.addEventListener('loadeddata', onCanPlay);
      audio.addEventListener('canplay', onCanPlay);
      audio.addEventListener('ended', onEnded);
      audio.addEventListener('error', onError);

      cleanups.push(() => {
        audio.removeEventListener('timeupdate', onTime);
        audio.removeEventListener('playing', onPlay);
        audio.removeEventListener('pause', onPause);
        audio.removeEventListener('waiting', onWaiting);
        audio.removeEventListener('stalled', onStalled);
        audio.removeEventListener('loadeddata', onCanPlay);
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
          const st = window.YT?.PlayerState;
          const pState = ytPlayerRef.current.getPlayerState?.();
          if (Number.isFinite(t)) {
            setCurrentTime(t);
            if (t > 0 && st && pState === st.PLAYING) {
              lastPlaybackPosRef.current = { seq: playSeqRef.current, sec: t };
            }
            if (Math.abs(t - ytLastProgressRef.current.t) >= 0.1) {
              ytLastProgressRef.current = { t, at: Date.now() };
              ytBufferingSinceRef.current = null;
              if (ytWatchdogTimerRef.current) {
                window.clearTimeout(ytWatchdogTimerRef.current);
                ytWatchdogTimerRef.current = null;
              }
            }
          }
          if (Number.isFinite(d) && d > 0) {
            setDuration(d);
          }

          if (st && pState === st.BUFFERING) {
            if (!ytBufferingSinceRef.current) {
              ytBufferingSinceRef.current = Date.now();
            } else if (
              Date.now() - ytBufferingSinceRef.current > 7500 &&
              !ytWatchdogTimerRef.current
            ) {
              ytBufferingSinceRef.current = null;
              lastPlaybackErrorDetailRef.current =
                lastPlaybackErrorDetailRef.current || 'YouTube player stalled while buffering';
              void recoveryFnRef.current('yt_embed');
            }
          } else if (st && pState === st.PLAYING) {
            ytBufferingSinceRef.current = null;
          }

          const playlistMixOn = Boolean(mixHooksRef.current?.isPlaylistMixActive?.());
          const autoMixOn = settingsRef.current.autoMix === true || playlistMixOn;
          const curTrackObj = queueRef.current[currentIndexRef.current];
          const previewNextIdx = pickNextIndexRef.current();
          const previewNextTrack =
            previewNextIdx !== null ? queueRef.current[previewNextIdx] : undefined;
          const fadeSec =
            curTrackObj && previewNextTrack && mixHooksRef.current?.resolveTransition
              ? mixHooksRef.current.resolveTransition(curTrackObj, previewNextTrack).outOffsetSec
              : getCrossfadeSeconds(settingsRef.current);
          const preloadLeadSec = Math.max(12, fadeSec + 8);
          if (
            autoMixOn &&
            sleepTimerModeRef.current !== 'end_of_track' &&
            Number.isFinite(t) &&
            Number.isFinite(d) &&
            d > fadeSec + 5 &&
            !crossfadeTriggeredRef.current &&
            !crossfadeInProgressRef.current
          ) {
            const nextIdx = pickNextIndexRef.current();
            if (nextIdx !== null) {
              if (d - t <= preloadLeadSec) {
                void preloadNextTrackRef.current(
                  nextIdx,
                  currentIndexRef.current,
                  playSeqRef.current
                );
              }
              if (d - t <= fadeSec + 0.4 && d - t > 0.2) {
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
      if (!isOfflineRef.current && fresh[0]?.id) {
        const targetTrack = fresh[0];
        const preset = settingsRef.current.instancePreset;
        const quality = settingsRef.current.audioQuality || 'best';
        window.setTimeout(() => {
          if (!isOfflineRef.current) {
            prewarmStreamInfo(targetTrack.id, preset, quality, {
              title: targetTrack.title,
              artist: targetTrack.artist,
              isAudio: targetTrack.isAudio,
            });
          }
        }, 200);
      }
      return [...prev, ...fresh];
    });
  }, []);

  const reorderQueue = useCallback(
    (fromIndex: number, toIndex: number) => {
      if (fromIndex === toIndex) return;
      clearPreloadState();
      setQueue((prev) => {
        if (
          fromIndex < 0 ||
          toIndex < 0 ||
          fromIndex >= prev.length ||
          toIndex >= prev.length
        ) {
          return prev;
        }
        const next = [...prev];
        const [moved] = next.splice(fromIndex, 1);
        next.splice(toIndex, 0, moved);
        return next;
      });
      setCurrentIndex((prevIdx) => {
        if (prevIdx < 0) return prevIdx;
        if (prevIdx === fromIndex) return toIndex;
        if (fromIndex < prevIdx && toIndex >= prevIdx) return prevIdx - 1;
        if (fromIndex > prevIdx && toIndex <= prevIdx) return prevIdx + 1;
        return prevIdx;
      });
    },
    [clearPreloadState]
  );

  const removeFromQueue = useCallback(
    (index: number) => {
      const q = queueRef.current;
      if (index < 0 || index >= q.length) return;
      clearPreloadState();
      const idx = currentIndexRef.current;

      if (index === idx) {
        if (q.length === 1) {
          playSeqRef.current++;
          clearTransitionTimers();
          activeOnlineTrackRef.current = null;
          stopAllEngines();
          setQueue([]);
          setCurrentIndex(-1);
          setIsPlaying(false);
          setIsBuffering(false);
          setCurrentTime(0);
          setDuration(0);
          setPlaybackOrigin('idle');
          return;
        }
        const nextQueue = q.filter((_, i) => i !== index);
        const replacementIdx = index >= nextQueue.length ? 0 : index;
        const replacementTrack = nextQueue[replacementIdx];
        const wasPlaying = isPlayingRef.current;
        setQueue(nextQueue);
        setCurrentIndex(replacementIdx);
        if (replacementTrack) {
          if (wasPlaying) {
            clearTransitionTimers();
            void startTrack(replacementTrack, 0, false, { crossfadeInMs: 0 });
          } else {
            playSeqRef.current++;
            clearTransitionTimers();
            stopAllEngines();
            setDuration(replacementTrack.durationSeconds || 0);
            setCurrentTime(0);
            setPlaybackOrigin('idle');
            needsInitialLoadRef.current = true;
            pendingSeekRef.current = 0;
          }
        }
        return;
      }

      setQueue((prev) => prev.filter((_, i) => i !== index));
      if (index < idx) {
        setCurrentIndex((prevIdx) => Math.max(0, prevIdx - 1));
      }
    },
    [clearPreloadState, clearTransitionTimers, startTrack, stopAllEngines]
  );

  const clearQueue = useCallback(
    (options?: { keepCurrent?: boolean }) => {
      const keepCurrent = options?.keepCurrent ?? true;
      clearPreloadState();
      const q = queueRef.current;
      const idx = currentIndexRef.current;
      const active = idx >= 0 && idx < q.length ? q[idx] : null;

      if (keepCurrent && active) {
        setQueue([active]);
        setCurrentIndex(0);
        return;
      }

      playSeqRef.current++;
      clearTransitionTimers();
      activeOnlineTrackRef.current = null;
      stopAllEngines();
      setQueue([]);
      setCurrentIndex(-1);
      setIsPlaying(false);
      setIsBuffering(false);
      setCurrentTime(0);
      setDuration(0);
      setPlaybackOrigin('idle');
    },
    [clearPreloadState, clearTransitionTimers, stopAllEngines]
  );

  const stopSleepTimerTick = useCallback(() => {
    if (sleepTimerIntervalRef.current !== null) {
      window.clearInterval(sleepTimerIntervalRef.current);
      sleepTimerIntervalRef.current = null;
    }
  }, []);

  const clearSleepTimer = useCallback(() => {
    stopSleepTimerTick();
    sleepTimerModeRef.current = 'off';
    sleepTimerEndAtRef.current = null;
    setSleepTimerMode('off');
    setSleepTimerRemainingSec(null);
    if (sleepFadeFactorRef.current < 1) {
      applyEffectiveVolume(1);
    }
  }, [applyEffectiveVolume, stopSleepTimerTick]);

  const pauseForSleepTimer = useCallback(() => {
    stopSleepTimerTick();
    sleepTimerModeRef.current = 'off';
    sleepTimerEndAtRef.current = null;
    setSleepTimerMode('off');
    setSleepTimerRemainingSec(null);

    clearTransitionTimers();
    const activeDeck = getDeck(activeDeckRef.current);
    if (activeEngineRef.current === 'html5' && activeDeck) {
      try {
        activeDeck.audio.pause();
      } catch {
        // ignore
      }
    } else if (activeEngineRef.current === 'yt' && ytPlayerRef.current) {
      try {
        ytPlayerRef.current.pauseVideo?.();
      } catch {
        // ignore
      }
    }
    setIsPlaying(false);
    setIsBuffering(false);
    // Restore effective volume right after pause so resuming later plays at normal volume
    window.setTimeout(() => {
      applyEffectiveVolume(1);
    }, 80);
  }, [applyEffectiveVolume, clearTransitionTimers, getDeck, stopSleepTimerTick]);

  const setSleepTimerMinutes = useCallback(
    (minutes: number | null) => {
      stopSleepTimerTick();
      if (!minutes || minutes <= 0) {
        clearSleepTimer();
        return;
      }
      const totalMs = Math.round(minutes * 60 * 1000);
      const endAt = Date.now() + totalMs;
      sleepTimerModeRef.current = 'duration';
      sleepTimerEndAtRef.current = endAt;
      applyEffectiveVolume(1);
      setSleepTimerMode('duration');
      setSleepTimerRemainingSec(Math.ceil(totalMs / 1000));

      const fadeWindowMs = Math.min(SLEEP_FADE_MS, totalMs);
      sleepTimerIntervalRef.current = window.setInterval(() => {
        const target = sleepTimerEndAtRef.current;
        if (!target || sleepTimerModeRef.current !== 'duration') {
          stopSleepTimerTick();
          return;
        }
        const remainingMs = Math.max(0, target - Date.now());
        setSleepTimerRemainingSec(Math.ceil(remainingMs / 1000));

        if (remainingMs <= 0) {
          pauseForSleepTimer();
          return;
        }

        if (remainingMs <= fadeWindowMs && isPlayingRef.current) {
          const p = Math.max(0, Math.min(1, remainingMs / fadeWindowMs));
          // Smooth cosine fade-out (1 -> 0)
          const eased = 0.5 - 0.5 * Math.cos(p * Math.PI);
          applyEffectiveVolume(eased);
        } else if (sleepFadeFactorRef.current < 1) {
          applyEffectiveVolume(1);
        }
      }, 200);
    },
    [applyEffectiveVolume, clearSleepTimer, pauseForSleepTimer, stopSleepTimerTick]
  );

  const setSleepTimerEndOfTrack = useCallback(() => {
    stopSleepTimerTick();
    if (sleepTimerModeRef.current === 'end_of_track') {
      clearSleepTimer();
      return;
    }
    sleepTimerModeRef.current = 'end_of_track';
    sleepTimerEndAtRef.current = null;
    applyEffectiveVolume(1);
    setSleepTimerMode('end_of_track');
    setSleepTimerRemainingSec(null);
  }, [applyEffectiveVolume, clearSleepTimer, stopSleepTimerTick]);

  useEffect(() => {
    return () => {
      if (sleepTimerIntervalRef.current !== null) {
        window.clearInterval(sleepTimerIntervalRef.current);
        sleepTimerIntervalRef.current = null;
      }
    };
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
    if (shuf && q.length > 1) {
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

    // Manual skip: always switch immediately without Auto Mix crossfade
    if (
      activeEngineRef.current === 'html5' &&
      pre &&
      pre.ready &&
      pre.nextIndex === nextIdx &&
      pre.track.id === nextObj.id &&
      pre.mode === 'html5'
    ) {
      executeAutoTransition(nextIdx, 0);
      return;
    }

    clearTransitionTimers();
    setCurrentIndex(nextIdx);
    void startTrack(nextObj, 0, false, {
      crossfadeInMs: 0,
    });
  }, [
    clearTransitionTimers,
    executeAutoTransition,
    startTrack,
    unlockAudioContext,
  ]);

  useEffect(() => {
    handleEndedRef.current = () => {
      if (sleepTimerModeRef.current === 'end_of_track') {
        pauseForSleepTimer();
        return;
      }
      nextTrack();
    };
    nextTrackRef.current = nextTrack;
  }, [nextTrack, pauseForSleepTimer]);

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

    const prevIdx = idx - 1 < 0 ? q.length - 1 : idx - 1;
    const prevObj = q[prevIdx];
    if (!prevObj) return;

    clearTransitionTimers();
    setCurrentIndex(prevIdx);
    void startTrack(prevObj, 0, false, { crossfadeInMs: 0 });
  }, [
    clearTransitionTimers,
    currentTime,
    getDeck,
    startTrack,
    unlockAudioContext,
  ]);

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
          void safePlayElement(activeDeck.audio)
            .then((ok) => {
              if (!ok && activeDeck.audio.paused) setIsPlaying(false);
            })
            .catch(() => {
              setIsPlaying(false);
            });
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
        void safePlayElement(activeDeck.audio)
          .then((ok) => {
            if (!ok && activeDeck.audio.paused) setIsPlaying(false);
          })
          .catch(() => {
            setIsPlaying(false);
          });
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
      crossfadeTriggeredRef.current = false;
      outroSilenceStartAtRef.current = null;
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
      const effective = Math.max(0, Math.min(1, clamped * sleepFadeFactorRef.current));

      if (masterGainRef.current && audioCtxRef.current) {
        try {
          masterGainRef.current.gain.setTargetAtTime(effective, audioCtxRef.current.currentTime, 0.015);
        } catch {
          masterGainRef.current.gain.value = effective;
        }
      }
      if (decksRef.current) {
        (['A', 'B'] as const).forEach((id) => {
          const d = decksRef.current![id];
          if (!d.webAudioConnected) {
            d.audio.volume = Math.max(0, Math.min(1, effective * d.level));
          }
        });
      }
      if (ytPlayerRef.current && ytReadyRef.current && typeof ytPlayerRef.current.setVolume === 'function') {
        ytPlayerRef.current.setVolume(Math.round(effective * 100));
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
              !isTauriRuntime() &&
              (window.location.protocol === 'https:' || window.location.protocol === 'http:');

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
                    ytBufferingSinceRef.current = null;
                    ytPlayerRef.current?.setPlaybackRate?.(playbackRateRef.current);
                    if (pendingYtSeekRef.current > 0) {
                      const seekSec = pendingYtSeekRef.current;
                      pendingYtSeekRef.current = 0;
                      ytPlayerRef.current?.seekTo?.(seekSec, true);
                    }
                    ytLastProgressRef.current = {
                      t: ytPlayerRef.current?.getCurrentTime?.() || 0,
                      at: Date.now(),
                    };
                    setPlaybackError(null);
                    setIsPlaying(true);
                    setIsBuffering(false);
                  } else if (ev.data === st.PAUSED) {
                    if (ytWatchdogTimerRef.current) {
                      window.clearTimeout(ytWatchdogTimerRef.current);
                      ytWatchdogTimerRef.current = null;
                    }
                    ytBufferingSinceRef.current = null;
                    setIsPlaying(false);
                  } else if (ev.data === st.BUFFERING) {
                    if (!ytBufferingSinceRef.current) {
                      ytBufferingSinceRef.current = Date.now();
                    }
                    setIsBuffering(true);
                    if (!ytWatchdogTimerRef.current) {
                      const stalledSeq = playSeqRef.current;
                      ytWatchdogTimerRef.current = window.setTimeout(() => {
                        ytWatchdogTimerRef.current = null;
                        if (stalledSeq !== playSeqRef.current || activeEngineRef.current !== 'yt') return;
                        lastPlaybackErrorDetailRef.current =
                          lastPlaybackErrorDetailRef.current || 'YouTube player timed out buffering';
                        void (async () => {
                          const recovered = await recoveryFnRef.current('yt_embed');
                          if (!recovered && stalledSeq === playSeqRef.current && activeEngineRef.current === 'yt') {
                            setIsBuffering(false);
                            setIsPlaying(false);
                            setPlaybackError(
                              lastPlaybackErrorDetailRef.current || 'Unable to play this track.'
                            );
                          }
                        })();
                      }, 4500);
                    }
                  } else if (ev.data === st.ENDED) {
                    if (ytWatchdogTimerRef.current) {
                      window.clearTimeout(ytWatchdogTimerRef.current);
                      ytWatchdogTimerRef.current = null;
                    }
                    ytBufferingSinceRef.current = null;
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
    sleepTimerMode,
    sleepTimerRemainingSec,
    ytContainerRef,
    playTrack,
    restoreTrack,
    addToQueue,
    reorderQueue,
    removeFromQueue,
    clearQueue,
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
    setSleepTimerMinutes,
    setSleepTimerEndOfTrack,
    clearSleepTimer,
    clearError: () => setPlaybackError(null),
  };
}
