import { useCallback, useEffect, useRef, useState } from 'react';
import { getStreamInfo } from '../lib/apiClient';
import { isValidAudioPayload, readEncryptedAudio, sniffAudioMime } from '../lib/vaultBridge';
import type { AppSettings, Track } from '../types/music';

declare global {
  interface Window {
    YT?: {
      Player: new (
        el: HTMLElement | string,
        opts: {
          height?: string;
          width?: string;
          videoId?: string;
          playerVars?: Record<string, string | number>;
          events?: {
            onReady?: () => void;
            onStateChange?: (e: { data: number }) => void;
            onError?: () => void;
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

  const audioRef = useRef<HTMLAudioElement | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const eqFiltersRef = useRef<BiquadFilterNode[]>([]);
  const eqConnectedRef = useRef(false);
  const compressorRef = useRef<DynamicsCompressorNode | null>(null);

  const objectUrlRef = useRef<string | null>(null);
  const ytContainerRef = useRef<HTMLDivElement | null>(null);
  const ytPlayerRef = useRef<YTPlayer | null>(null);
  const ytReadyRef = useRef(false);
  const activeEngineRef = useRef<'html5' | 'yt'>('html5');
  const handleEndedRef = useRef<() => void>(() => {});
  const nextTrackRef = useRef<() => void>(() => {});
  const playbackRateRef = useRef(1);
  const playSeqRef = useRef(0);

  const silenceSkippedRef = useRef(false);
  const autoMixTriggeredRef = useRef(false);
  const isFadingOutRef = useRef(false);
  const fadeIntervalRef = useRef<number | null>(null);
  const needsInitialLoadRef = useRef(false);
  const pendingSeekRef = useRef(0);
  const pendingYtSeekRef = useRef(0);
  const pendingYtVideoIdRef = useRef<string | null>(null);
  const pendingYtSeqRef = useRef(0);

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

  const ensureEqGraph = useCallback((gains: number[]) => {
    const audio = audioRef.current;
    if (!audio || typeof window === 'undefined') return;
    try {
      const shouldConnect =
        !eqConnectedRef.current &&
        (gains.some((g) => g !== 0) || settingsRef.current.audioNormalization !== false);

      if (shouldConnect) {
        const AudioCtx =
          window.AudioContext ||
          (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
        if (!AudioCtx) return;
        const ctx = new AudioCtx();
        const source = ctx.createMediaElementSource(audio);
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

        source.connect(filters[0]);
        for (let i = 0; i < filters.length - 1; i++) {
          filters[i].connect(filters[i + 1]);
        }
        filters[filters.length - 1].connect(compressor);
        compressor.connect(ctx.destination);

        audioCtxRef.current = ctx;
        eqFiltersRef.current = filters;
        compressorRef.current = compressor;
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
    } catch {
      // keep direct HTML5 playback uninterrupted if AudioContext fails
    }
  }, []);

  useEffect(() => {
    if (compressorRef.current && audioCtxRef.current) {
      compressorRef.current.ratio.setTargetAtTime(
        settings.audioNormalization !== false ? 12 : 1,
        audioCtxRef.current.currentTime,
        0.05
      );
    } else if (settings.audioNormalization !== false && audioRef.current && !eqConnectedRef.current) {
      ensureEqGraph(eqGains);
    }
  }, [settings.audioNormalization, ensureEqGraph, eqGains]);

  const revokeObjectUrl = useCallback(() => {
    if (objectUrlRef.current) {
      URL.revokeObjectURL(objectUrlRef.current);
      objectUrlRef.current = null;
    }
  }, []);

  const stopAllEngines = useCallback(() => {
    pendingYtVideoIdRef.current = null;
    pendingYtSeekRef.current = 0;
    if (audioRef.current) {
      audioRef.current.pause();
      audioRef.current.removeAttribute('src');
      audioRef.current.load();
    }
    revokeObjectUrl();
    if (ytPlayerRef.current) {
      try {
        ytPlayerRef.current.pauseVideo?.();
        if (ytReadyRef.current) {
          ytPlayerRef.current.stopVideo();
        }
      } catch {
        // ignore
      }
    }
  }, [revokeObjectUrl]);

  const trySkipSilence = useCallback((currSec: number, seekFn: (sec: number) => void, dur: number) => {
    if (settingsRef.current.skipSilence === false) return;
    if (silenceSkippedRef.current) return;
    if (dur > 6 && currSec < 0.25) {
      silenceSkippedRef.current = true;
      seekFn(0.5);
    }
  }, []);

  const tryAutoMix = useCallback((currSec: number, dur: number) => {
    if (!settingsRef.current.autoMix) return;
    if (autoMixTriggeredRef.current) return;
    if (dur > 15 && dur - currSec <= 3.2 && dur - currSec > 0.4) {
      autoMixTriggeredRef.current = true;
      const origVol = volumeRef.current;
      let step = 0;
      const steps = 8;
      const mixInterval = window.setInterval(() => {
        step++;
        const factor = Math.max(0, 1 - step / steps);
        if (activeEngineRef.current === 'html5' && audioRef.current) {
          audioRef.current.volume = origVol * factor;
        } else if (activeEngineRef.current === 'yt' && ytPlayerRef.current) {
          ytPlayerRef.current.setVolume(Math.round(origVol * 100 * factor));
        }
        if (step >= steps) {
          window.clearInterval(mixInterval);
          if (activeEngineRef.current === 'html5' && audioRef.current) {
            audioRef.current.volume = origVol;
          } else if (activeEngineRef.current === 'yt' && ytPlayerRef.current) {
            ytPlayerRef.current.setVolume(Math.round(origVol * 100));
          }
          nextTrackRef.current();
        }
      }, 120);
    }
  }, []);

  const trySkipSilenceRef = useRef(trySkipSilence);
  trySkipSilenceRef.current = trySkipSilence;
  const tryAutoMixRef = useRef(tryAutoMix);
  tryAutoMixRef.current = tryAutoMix;

  useEffect(() => {
    const audio = new Audio();
    audio.preload = 'auto';
    audio.volume = volumeRef.current;
    audio.playbackRate = playbackRateRef.current;
    audioRef.current = audio;

    const onTime = () => {
      if (activeEngineRef.current !== 'html5') {
        if (!audio.paused) audio.pause();
        return;
      }
      const cur = audio.currentTime || 0;
      setCurrentTime(cur);
      const dur = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : durationRef.current;
      if (dur > 0) {
        setDuration(dur);
      }
      if (!silenceSkippedRef.current && cur < 0.25 && dur > 6) {
        trySkipSilenceRef.current(cur, (s) => { audio.currentTime = s; }, dur);
      }
      tryAutoMixRef.current(cur, dur);
    };
    const onPlay = () => {
      if (activeEngineRef.current !== 'html5') {
        if (!audio.paused) audio.pause();
        return;
      }
      setIsPlaying(true);
      setIsBuffering(false);
      const cur = audio.currentTime || 0;
      const dur = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : durationRef.current;
      if (!silenceSkippedRef.current && cur < 0.25 && dur > 6) {
        trySkipSilenceRef.current(cur, (s) => { audio.currentTime = s; }, dur);
      }
    };
    const onPause = () => {
      if (activeEngineRef.current === 'html5') {
        setIsPlaying(false);
      }
    };
    const onWaiting = () => {
      if (activeEngineRef.current === 'html5') {
        setIsBuffering(true);
      }
    };
    const onCanPlay = () => {
      if (activeEngineRef.current === 'html5') {
        setIsBuffering(false);
      }
    };
    const onEnded = () => {
      if (activeEngineRef.current === 'html5') {
        handleEndedRef.current();
      }
    };
    const onError = () => {
      if (activeEngineRef.current === 'html5' && audio.getAttribute('src')) {
        setIsBuffering(false);
        setIsPlaying(false);
        if (isOfflineRef.current) {
          setPlaybackError(
            'Offline audio could not be decoded. The download may be incomplete or damaged; please delete and redownload it in online mode.'
          );
        } else {
          setPlaybackError('Audio stream failed to decode.');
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

    return () => {
      audio.removeEventListener('timeupdate', onTime);
      audio.removeEventListener('playing', onPlay);
      audio.removeEventListener('pause', onPause);
      audio.removeEventListener('waiting', onWaiting);
      audio.removeEventListener('canplay', onCanPlay);
      audio.removeEventListener('ended', onEnded);
      audio.removeEventListener('error', onError);
      audio.pause();
      audio.removeAttribute('src');
      revokeObjectUrl();
      if (fadeIntervalRef.current) {
        window.clearInterval(fadeIntervalRef.current);
        fadeIntervalRef.current = null;
      }
      eqConnectedRef.current = false;
      void audioCtxRef.current?.close().catch(() => {});
    };
  }, [revokeObjectUrl]);

  useEffect(() => {
    const interval = window.setInterval(() => {
      if (activeEngineRef.current === 'yt' && ytPlayerRef.current && ytReadyRef.current) {
        try {
          const t = ytPlayerRef.current.getCurrentTime();
          const d = ytPlayerRef.current.getDuration();
          if (Number.isFinite(t)) {
            setCurrentTime(t);
            if (!silenceSkippedRef.current && t < 0.25 && d > 6) {
              trySkipSilence(t, (s) => { ytPlayerRef.current?.seekTo(s, true); }, d);
            }
            if (Number.isFinite(d) && d > 0) {
              tryAutoMix(t, d);
            }
          }
          if (Number.isFinite(d) && d > 0) setDuration(d);
        } catch {
          // ignore
        }
      }
    }, 250);
    return () => window.clearInterval(interval);
  }, [tryAutoMix, trySkipSilence]);

  const loadYtAndPlay = useCallback(
    async (videoId: string, initialSeekSeconds = 0, seq = playSeqRef.current) => {
      await ensureYouTubeIframeApi();
      if (seq !== playSeqRef.current || activeEngineRef.current !== 'yt') return;
      if (!ytContainerRef.current || !window.YT?.Player) {
        throw new Error('Audio embed bridge unavailable');
      }

      pendingYtVideoIdRef.current = videoId;
      pendingYtSeekRef.current = initialSeekSeconds > 0 ? initialSeekSeconds : 0;
      pendingYtSeqRef.current = seq;

      if (!ytPlayerRef.current) {
        await new Promise<void>((resolve) => {
          ytPlayerRef.current = new window.YT!.Player(ytContainerRef.current!, {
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
              origin: window.location.origin,
            },
            events: {
              onReady: () => {
                ytReadyRef.current = true;
                if (
                  activeEngineRef.current !== 'yt' ||
                  pendingYtSeqRef.current !== playSeqRef.current ||
                  !pendingYtVideoIdRef.current
                ) {
                  try {
                    ytPlayerRef.current?.stopVideo();
                  } catch {
                    // ignore
                  }
                  resolve();
                  return;
                }
                ytPlayerRef.current?.unMute?.();
                ytPlayerRef.current?.setVolume(Math.round(volumeRef.current * 100));
                ytPlayerRef.current?.setPlaybackRate?.(playbackRateRef.current);
                if (pendingYtVideoIdRef.current !== videoId) {
                  ytPlayerRef.current?.loadVideoById(pendingYtVideoIdRef.current);
                }
                if (pendingYtSeekRef.current > 0) {
                  ytPlayerRef.current?.seekTo(pendingYtSeekRef.current, true);
                  pendingYtSeekRef.current = 0;
                }
                ytPlayerRef.current?.playVideo();
                resolve();
              },
              onStateChange: (ev) => {
                const st = window.YT?.PlayerState;
                if (!st) return;
                if (activeEngineRef.current !== 'yt') {
                  if (ev.data === st.PLAYING || ev.data === st.BUFFERING) {
                    try {
                      ytPlayerRef.current?.pauseVideo();
                      ytPlayerRef.current?.stopVideo();
                    } catch {
                      // ignore
                    }
                  }
                  return;
                }
                if (ev.data === st.PLAYING) {
                  ytPlayerRef.current?.setPlaybackRate?.(playbackRateRef.current);
                  if (pendingYtSeekRef.current > 0) {
                    const seekSec = pendingYtSeekRef.current;
                    pendingYtSeekRef.current = 0;
                    ytPlayerRef.current?.seekTo(seekSec, true);
                  }
                  setIsPlaying(true);
                  setIsBuffering(false);
                } else if (ev.data === st.PAUSED) {
                  setIsPlaying(false);
                } else if (ev.data === st.BUFFERING) {
                  setIsBuffering(true);
                } else if (ev.data === st.ENDED) {
                  handleEndedRef.current();
                }
              },
              onError: () => {
                if (activeEngineRef.current === 'yt') {
                  setIsBuffering(false);
                  setIsPlaying(false);
                  setPlaybackError('This track is restricted by upstream embed permissions.');
                }
              },
            },
          });
        });
      } else {
        if (seq !== playSeqRef.current || activeEngineRef.current !== 'yt') return;
        ytPlayerRef.current.unMute?.();
        ytPlayerRef.current.setVolume(Math.round(volumeRef.current * 100));
        ytPlayerRef.current.loadVideoById(videoId);
        ytPlayerRef.current.setPlaybackRate?.(playbackRateRef.current);
        ytPlayerRef.current.playVideo();
      }
    },
    []
  );

  const startTrack = useCallback(
    async (track: Track, initialSeekSeconds = 0, isResume = false) => {
      const seq = ++playSeqRef.current;
      const resumeAt = Math.max(0, initialSeekSeconds || 0);
      if (!isResume) {
        onTrackStartRef.current?.(track);
      }
      needsInitialLoadRef.current = false;
      pendingSeekRef.current = 0;
      silenceSkippedRef.current = resumeAt > 0;
      autoMixTriggeredRef.current = false;
      if (fadeIntervalRef.current) {
        window.clearInterval(fadeIntervalRef.current);
        fadeIntervalRef.current = null;
        isFadingOutRef.current = false;
      }
      setPlaybackError(null);
      setIsBuffering(true);
      setCurrentTime(resumeAt);
      setDuration(track.durationSeconds || 0);
      stopAllEngines();

      const applyHtml5ResumeSeek = (audioEl: HTMLAudioElement) => {
        if (resumeAt <= 0) return;
        const doSeek = () => {
          if (seq !== playSeqRef.current) return;
          try {
            audioEl.currentTime = resumeAt;
          } catch {
            // ignore if metadata not yet loaded
          }
        };
        if (audioEl.readyState >= 1) {
          doSeek();
        } else {
          audioEl.addEventListener('loadedmetadata', doSeek, { once: true });
        }
      };

      // Use encrypted offline cache storage ONLY when offline mode is active
      if (isOffline) {
        try {
          const cached = await readEncryptedAudio(track.id);
          if (seq !== playSeqRef.current) return;
          if (cached && isValidAudioPayload(cached.bytes) && audioRef.current) {
            activeEngineRef.current = 'html5';
            const detectedMime = sniffAudioMime(cached.bytes, cached.mimeType || 'audio/mp4');
            const blob = new Blob([new Uint8Array(cached.bytes)], {
              type: detectedMime,
            });
            const url = URL.createObjectURL(blob);
            objectUrlRef.current = url;
            audioRef.current.src = url;
            audioRef.current.volume = volumeRef.current;
            audioRef.current.playbackRate = playbackRateRef.current;
            ensureEqGraph(eqGainsRef.current);
            setPlaybackOrigin('offline_vault');
            applyHtml5ResumeSeek(audioRef.current);
            await audioRef.current.play();
            if (seq !== playSeqRef.current) return;
            if (resumeAt > 0 && Math.abs((audioRef.current.currentTime || 0) - resumeAt) > 1.5) {
              try {
                audioRef.current.currentTime = resumeAt;
              } catch {
                // ignore
              }
            }
            setIsPlaying(true);
            setIsBuffering(false);
            return;
          }
        } catch {
          if (seq !== playSeqRef.current) return;
        }
        setIsBuffering(false);
        setIsPlaying(false);
        setPlaybackOrigin('idle');
        setPlaybackError(
          `"${track.title}" is not downloaded or incomplete in your offline cache. Please connect online to download it.`
        );
        return;
      }

      try {
        const info = await getStreamInfo(track.id, settings.instancePreset, settings.proxyServerUrl);
        if (seq !== playSeqRef.current) return;

        if (info.durationSeconds && info.durationSeconds > 0) {
          setDuration(info.durationSeconds);
        }

        if (info.playbackMode === 'direct' && info.streamProxyUrl && audioRef.current) {
          activeEngineRef.current = 'html5';
          audioRef.current.src = info.streamProxyUrl;
          audioRef.current.volume = volumeRef.current;
          audioRef.current.playbackRate = playbackRateRef.current;
          ensureEqGraph(eqGainsRef.current);
          setPlaybackOrigin('newpipe_stream');
          applyHtml5ResumeSeek(audioRef.current);
          await audioRef.current.play();
          if (seq !== playSeqRef.current) return;
          if (resumeAt > 0 && Math.abs((audioRef.current.currentTime || 0) - resumeAt) > 1.5) {
            try {
              audioRef.current.currentTime = resumeAt;
            } catch {
              // ignore
            }
          }
          setIsPlaying(true);
          setIsBuffering(false);
          return;
        }

        stopAllEngines();
        activeEngineRef.current = 'yt';
        setPlaybackOrigin('youtube_embed');
        await loadYtAndPlay(track.id, resumeAt, seq);
      } catch {
        if (seq !== playSeqRef.current) return;
        // Fallback: directly attempt YouTube embed playback if stream resolution fails
        try {
          stopAllEngines();
          activeEngineRef.current = 'yt';
          setPlaybackOrigin('youtube_embed');
          await loadYtAndPlay(track.id, resumeAt, seq);
        } catch (ytErr) {
          if (seq !== playSeqRef.current) return;
          setIsBuffering(false);
          setIsPlaying(false);
          setPlaybackError(ytErr instanceof Error ? ytErr.message : 'Unable to stream track');
        }
      }
    },
    [ensureEqGraph, isOffline, loadYtAndPlay, settings.instancePreset, settings.proxyServerUrl, stopAllEngines]
  );

  const restoreTrack = useCallback(
    (track: Track, resumeSeconds: number = 0, restoredQueue?: Track[]) => {
      playSeqRef.current++;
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
    [stopAllEngines]
  );

  const playTrack = useCallback(
    (track: Track, newQueue?: Track[]) => {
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
    [startTrack]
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
    if (queue.length === 0) return;
    if (repeat === 'one' && currentTrack) {
      void startTrack(currentTrack);
      return;
    }
    let nextIdx = currentIndex + 1;
    if ((shuffle || settingsRef.current.autoMix) && queue.length > 1) {
      do {
        nextIdx = Math.floor(Math.random() * queue.length);
      } while (nextIdx === currentIndex);
    } else if (nextIdx >= queue.length) {
      if (repeat === 'all') {
        nextIdx = 0;
      } else {
        setIsPlaying(false);
        return;
      }
    }
    setCurrentIndex(nextIdx);
    void startTrack(queue[nextIdx]);
  }, [currentIndex, currentTrack, queue, repeat, shuffle, startTrack]);

  useEffect(() => {
    handleEndedRef.current = nextTrack;
    nextTrackRef.current = nextTrack;
  }, [nextTrack]);

  const prevTrack = useCallback(() => {
    if (queue.length === 0) return;
    if (currentTime > 3) {
      if (needsInitialLoadRef.current) {
        pendingSeekRef.current = 0;
        setCurrentTime(0);
        return;
      }
      if (activeEngineRef.current === 'html5' && audioRef.current) {
        audioRef.current.currentTime = 0;
      } else if (activeEngineRef.current === 'yt' && ytPlayerRef.current) {
        ytPlayerRef.current.seekTo(0, true);
      }
      setCurrentTime(0);
      return;
    }
    const prevIdx = currentIndex - 1 < 0 ? queue.length - 1 : currentIndex - 1;
    setCurrentIndex(prevIdx);
    void startTrack(queue[prevIdx]);
  }, [currentIndex, currentTime, queue, startTrack]);

  const togglePlay = useCallback(() => {
    if (!currentTrack) return;

    if (needsInitialLoadRef.current) {
      const seekSec = pendingSeekRef.current;
      needsInitialLoadRef.current = false;
      pendingSeekRef.current = 0;
      void startTrack(currentTrack, seekSec, true);
      return;
    }

    if (isFadingOutRef.current && fadeIntervalRef.current) {
      window.clearInterval(fadeIntervalRef.current);
      fadeIntervalRef.current = null;
      isFadingOutRef.current = false;
      if (activeEngineRef.current === 'html5' && audioRef.current) {
        audioRef.current.volume = volumeRef.current;
        void audioRef.current.play();
      } else if (activeEngineRef.current === 'yt' && ytPlayerRef.current) {
        ytPlayerRef.current.setVolume(Math.round(volumeRef.current * 100));
        ytPlayerRef.current.playVideo();
        setIsPlaying(true);
      }
      return;
    }

    const isCurrentlyPlaying =
      activeEngineRef.current === 'html5'
        ? !audioRef.current?.paused
        : isPlaying;

    if (isCurrentlyPlaying) {
      if (settingsRef.current.fadeOutOnStop === false) {
        if (activeEngineRef.current === 'html5' && audioRef.current) {
          audioRef.current.pause();
        } else if (activeEngineRef.current === 'yt' && ytPlayerRef.current) {
          ytPlayerRef.current.pauseVideo();
          setIsPlaying(false);
        }
        return;
      }

      isFadingOutRef.current = true;
      const originalVol = volumeRef.current;
      let step = 0;
      const steps = 18;
      const stepDuration = 25; // ~450ms smooth fade-out
      fadeIntervalRef.current = window.setInterval(() => {
        step++;
        const progress = Math.min(1, step / steps);
        // Exponential fade-out curve (feels natural and gradual to human hearing)
        const factor = Math.max(0, Math.pow(1 - progress, 1.5));
        if (activeEngineRef.current === 'html5' && audioRef.current) {
          audioRef.current.volume = originalVol * factor;
        } else if (activeEngineRef.current === 'yt' && ytPlayerRef.current) {
          ytPlayerRef.current.setVolume(Math.round(originalVol * 100 * factor));
        }

        if (step >= steps) {
          if (fadeIntervalRef.current) {
            window.clearInterval(fadeIntervalRef.current);
            fadeIntervalRef.current = null;
          }
          isFadingOutRef.current = false;
          if (activeEngineRef.current === 'html5' && audioRef.current) {
            audioRef.current.pause();
            audioRef.current.volume = originalVol;
          } else if (activeEngineRef.current === 'yt' && ytPlayerRef.current) {
            ytPlayerRef.current.pauseVideo();
            ytPlayerRef.current.setVolume(Math.round(originalVol * 100));
            setIsPlaying(false);
          }
        }
      }, stepDuration);
    } else {
      if (fadeIntervalRef.current) {
        window.clearInterval(fadeIntervalRef.current);
        fadeIntervalRef.current = null;
        isFadingOutRef.current = false;
      }
      if (activeEngineRef.current === 'html5' && audioRef.current) {
        audioRef.current.volume = volumeRef.current;
        if (audioCtxRef.current?.state === 'suspended') {
          void audioCtxRef.current.resume().catch(() => {});
        }
        void audioRef.current.play();
      } else if (activeEngineRef.current === 'yt' && ytPlayerRef.current) {
        ytPlayerRef.current.setVolume(Math.round(volumeRef.current * 100));
        ytPlayerRef.current.playVideo();
        setIsPlaying(true);
      }
    }
  }, [currentTrack, isPlaying, startTrack]);

  const seek = useCallback((seconds: number) => {
    setCurrentTime(seconds);
    if (needsInitialLoadRef.current) {
      pendingSeekRef.current = seconds;
      return;
    }
    if (activeEngineRef.current === 'html5' && audioRef.current) {
      audioRef.current.currentTime = seconds;
    } else if (activeEngineRef.current === 'yt' && ytPlayerRef.current) {
      ytPlayerRef.current.seekTo(seconds, true);
    }
  }, []);

  const setVolume = useCallback((vol: number) => {
    const clamped = Math.max(0, Math.min(1, vol));
    setVolumeState(clamped);
    if (audioRef.current) audioRef.current.volume = clamped;
    if (ytPlayerRef.current && ytReadyRef.current) {
      ytPlayerRef.current.setVolume(Math.round(clamped * 100));
    }
  }, []);

  const setPlaybackRate = useCallback((rate: number) => {
    const clamped = Math.max(0.5, Math.min(2, rate));
    playbackRateRef.current = clamped;
    setPlaybackRateState(clamped);
    if (audioRef.current) {
      audioRef.current.playbackRate = clamped;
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
      const gains = [...EQ_PRESETS[preset].gains];
      setEqPresetState(preset);
      setEqGainsState(gains);
      ensureEqGraph(gains);
    },
    [ensureEqGraph]
  );

  const setEqBand = useCallback(
    (bandIdx: number, gainDb: number) => {
      const clamped = Math.max(-12, Math.min(12, Math.round(gainDb)));
      setEqPresetState('custom');
      setEqGainsState((prev) => {
        const next = [...prev];
        next[bandIdx] = clamped;
        ensureEqGraph(next);
        return next;
      });
    },
    [ensureEqGraph]
  );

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
