import {
  ChevronDown,
  Loader2,
  Pause,
  Play,
  RotateCcw,
  Sparkles,
  X,
} from 'lucide-react';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { getStreamAudioBlob, getStreamInfo, searchMusic } from '../lib/apiClient';
import {
  fetchNativeStreamBlob,
  isTauriRuntime,
  isValidAudioPayload,
  openNativeOfflineStream,
  readEncryptedAudio,
} from '../lib/vaultBridge';
import type { AppSettings, CrossfadeCurve, Track } from '../types/music';
import {
  analyzeAudioBufferMixMeta,
  camelotForKey,
  DEFAULT_TRANSITION,
  extractWaveformBands,
  formatBarsLabel,
  getPresetMeta,
  MIX_EQ_OPTIONS,
  MIX_FILTER_OPTIONS,
  MIX_PRESETS,
  MUSICAL_KEY_OPTIONS,
  resolveMixTransition,
  type MixEqMode,
  type MixFilterMode,
  type MixPresetId,
  type MixTransition,
  type TrackMixMeta,
  type WaveformBands,
} from '../utils/mixEngine';
import { ArtworkImage } from './ArtworkImage';

interface MixTransitionPanelProps {
  fromTrack: Track;
  toTrack: Track;
  fromMeta?: TrackMixMeta | null;
  toMeta?: TrackMixMeta | null;
  transition: MixTransition;
  monochromeArtwork: boolean;
  instancePreset?: AppSettings['instancePreset'];
  audioQuality?: AppSettings['audioQuality'];
  isOffline?: boolean;
  onChange: (next: MixTransition) => void;
  onApplyToAll: (next: MixTransition) => void;
  onUpdateTrackMeta: (trackId: string, meta: TrackMixMeta | null) => void;
  onClose: () => void;
}

const CURVE_OPTIONS: Array<{ id: CrossfadeCurve; label: string }> = [
  { id: 'equal_power', label: 'Equal Power' },
  { id: 'smooth', label: 'Smooth' },
  { id: 'linear', label: 'Linear' },
];

// Shared decoded AudioBuffer cache so dragging waveforms or switching presets previews instantly
const BUFFER_CACHE_MAX = 10;
const DECODED_BUFFER_CACHE = new Map<string, AudioBuffer>();

function getCachedBuffer(trackId: string): AudioBuffer | null {
  return DECODED_BUFFER_CACHE.get(trackId) ?? null;
}

function setCachedBuffer(trackId: string, buffer: AudioBuffer): void {
  if (DECODED_BUFFER_CACHE.has(trackId)) {
    DECODED_BUFFER_CACHE.delete(trackId);
  }
  DECODED_BUFFER_CACHE.set(trackId, buffer);
  while (DECODED_BUFFER_CACHE.size > BUFFER_CACHE_MAX) {
    const oldest = DECODED_BUFFER_CACHE.keys().next().value;
    if (!oldest) break;
    DECODED_BUFFER_CACHE.delete(oldest);
  }
}

async function decodeTrackAudioBuffer(
  track: Track,
  audioCtx: AudioContext,
  preset: AppSettings['instancePreset'],
  audioQuality: AppSettings['audioQuality'],
  isOffline: boolean
): Promise<AudioBuffer> {
  const cached = getCachedBuffer(track.id);
  if (cached) return cached;

  const tryDecode = async (bytes: ArrayBuffer): Promise<AudioBuffer> => {
    // decodeAudioData detaches the buffer, so pass a copy
    const copy = bytes.slice(0);
    return audioCtx.decodeAudioData(copy);
  };

  // 1. Offline Cache first (instant & works in offline mode)
  if (isTauriRuntime()) {
    const native = await openNativeOfflineStream(track.id).catch(() => null);
    if (native?.streamProxyUrl) {
      try {
        const resp = await fetch(native.streamProxyUrl);
        if (resp.ok) {
          const buf = await resp.arrayBuffer();
          if (isValidAudioPayload(new Uint8Array(buf))) {
            const decoded = await tryDecode(buf);
            setCachedBuffer(track.id, decoded);
            return decoded;
          }
        }
      } catch {
        // fall through to encrypted vault
      }
    }
  }

  const vault = await readEncryptedAudio(track.id).catch(() => null);
  if (vault && isValidAudioPayload(vault.bytes)) {
    const arr = vault.bytes.buffer.slice(
      vault.bytes.byteOffset,
      vault.bytes.byteOffset + vault.bytes.byteLength
    ) as ArrayBuffer;
    const decoded = await tryDecode(arr);
    setCachedBuffer(track.id, decoded);
    return decoded;
  }

  if (isOffline) {
    throw new Error(`"${track.title}" isn't cached offline. Download it to preview in offline mode.`);
  }

  // 2. Online NewPipe API (with server NEWPIPE_API_KEY + YT Music fallback)
  const tryLoadById = async (candidateId: string, isAudio?: boolean): Promise<AudioBuffer | null> => {
    if (isTauriRuntime()) {
      try {
        const nativeBlob = await fetchNativeStreamBlob(candidateId, preset, audioQuality);
        if (nativeBlob.ok && isValidAudioPayload(nativeBlob.bytes)) {
          const arr = nativeBlob.bytes.buffer.slice(
            nativeBlob.bytes.byteOffset,
            nativeBlob.bytes.byteOffset + nativeBlob.bytes.byteLength
          ) as ArrayBuffer;
          return await tryDecode(arr);
        }
      } catch {
        // try next
      }
    }

    for (const forceFallback of [false, true]) {
      try {
        const info = await getStreamInfo(candidateId, preset, audioQuality, forceFallback, {
          title: track.title,
          artist: track.artist,
          isAudio,
        });
        if (info.playbackMode === 'direct' && info.streamProxyUrl) {
          const resp = await fetch(info.streamProxyUrl, { signal: AbortSignal.timeout(25000) });
          if (resp.ok) {
            const buf = await resp.arrayBuffer();
            if (isValidAudioPayload(new Uint8Array(buf))) {
              return await tryDecode(buf);
            }
          }
        }
      } catch {
        // fall through to blob endpoint
      }

      try {
        const blobRes = await getStreamAudioBlob(candidateId, preset, forceFallback);
        if (blobRes.ok && blobRes.buffer && isValidAudioPayload(new Uint8Array(blobRes.buffer))) {
          return await tryDecode(blobRes.buffer);
        }
      } catch {
        // try next fallback
      }
    }
    return null;
  };

  const primary = await tryLoadById(track.id, track.isAudio);
  if (primary) {
    setCachedBuffer(track.id, primary);
    return primary;
  }

  // 3. YT Music audio-only match fallback if original video/track stream was blocked
  if (track.title && track.title.trim()) {
    try {
      const cleanTitle = track.title.replace(/\([^)]*\)|\[[^\]]*\]/g, '').trim();
      const query = `${cleanTitle} ${track.artist || ''}`.trim();
      const searchRes = await searchMusic(query, 'songs');
      const alt = searchRes.tracks.find((t) => t.id && t.id !== track.id);
      if (alt) {
        const altBuf = await tryLoadById(alt.id, true);
        if (altBuf) {
          setCachedBuffer(track.id, altBuf);
          return altBuf;
        }
      }
    } catch {
      // ignore fallback search failure
    }
  }

  throw new Error(`Could not stream audio preview for "${track.title}".`);
}

function evalCurve(p: number, curve: CrossfadeCurve, dir: 'in' | 'out'): number {
  const x = Math.max(0, Math.min(1, p));
  if (curve === 'linear') return dir === 'in' ? x : 1 - x;
  if (curve === 'smooth') {
    const e = 0.5 - 0.5 * Math.cos(x * Math.PI);
    return dir === 'in' ? e : 1 - e;
  }
  return dir === 'in' ? Math.sin(x * Math.PI * 0.5) : Math.cos(x * Math.PI * 0.5);
}

function evalEqLowGainDb(p: number, dir: 'outgoing' | 'incoming', mode: MixEqMode): number {
  const x = Math.max(0, Math.min(1, p));
  if (mode === 'none') return 0;
  if (mode === 'bass_swap') {
    const swapT = Math.max(0, Math.min(1, (x - 0.45) / 0.1));
    const eased = swapT * swapT * (3 - 2 * swapT);
    return dir === 'outgoing' ? -18 * eased : -18 * (1 - eased);
  }
  if (mode === 'three_band_fade') {
    return dir === 'outgoing' ? -12 * x : -12 * (1 - x);
  }
  // bass_dip
  const dip = Math.sin(x * Math.PI);
  return dir === 'outgoing' ? -14 * Math.min(1, x * 1.15) : -14 * dip * (1 - x * 0.65);
}

function evalEqCurveNorm(p: number, dir: 'outgoing' | 'incoming', mode: MixEqMode): number {
  const db = evalEqLowGainDb(p, dir, mode);
  return Math.max(0, Math.min(1, (db + 18) / 18));
}

function evalFilterNorm(p: number, dir: 'outgoing' | 'incoming', mode: MixFilterMode): number {
  const x = Math.max(0, Math.min(1, p));
  if (mode === 'none') return 1;
  if (mode === 'highpass_sweep') {
    return dir === 'outgoing' ? 1 - Math.pow(x, 1.35) * 0.85 : Math.min(1, 0.25 + x * 0.85);
  }
  // lowpass_dip
  return dir === 'outgoing' ? Math.max(0.2, 1 - x * 0.78) : Math.min(1, 0.2 + Math.pow(x, 0.85) * 0.85);
}

function eqLabel(mode: MixEqMode): string {
  return MIX_EQ_OPTIONS.find((o) => o.id === mode)?.label ?? 'None';
}

function filterLabel(mode: MixFilterMode): string {
  return MIX_FILTER_OPTIONS.find((o) => o.id === mode)?.label ?? 'None';
}

function curveLabel(curve: CrossfadeCurve): string {
  return CURVE_OPTIONS.find((o) => o.id === curve)?.label ?? 'Equal Power';
}

interface ActivePreviewNodes {
  ctx: AudioContext;
  srcA: AudioBufferSourceNode;
  srcB: AudioBufferSourceNode;
  startCtxTime: number;
  totalSec: number;
  preRollSec: number;
  overlapSec: number;
}

const PRE_ROLL_SEC = 2.0;
const POST_ROLL_SEC = 2.0;
const OVERLAP_BOX_WIDTH = 310;
const BLEED_WIDTH = 66;
const TOTAL_SVG_W = OVERLAP_BOX_WIDTH + BLEED_WIDTH * 2;
const WAVE_HALF_H = 26;

export function MixTransitionPanel({
  fromTrack,
  toTrack,
  fromMeta,
  toMeta,
  transition,
  monochromeArtwork,
  instancePreset = 'auto',
  audioQuality = 'best',
  isOffline = false,
  onChange,
  onApplyToAll,
  onUpdateTrackMeta,
  onClose,
}: MixTransitionPanelProps) {
  const [editingMetaFor, setEditingMetaFor] = useState<'from' | 'to' | null>(null);
  const [openAccordion, setOpenAccordion] = useState<'volume' | 'eq' | 'filter' | null>(null);

  const [bufA, setBufA] = useState<AudioBuffer | null>(() => getCachedBuffer(fromTrack.id));
  const [bufB, setBufB] = useState<AudioBuffer | null>(() => getCachedBuffer(toTrack.id));
  const [loadingAudio, setLoadingAudio] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [previewPlaying, setPreviewPlaying] = useState(false);
  const [playheadFrac, setPlayheadFrac] = useState(0); // 0..1 inside overlap window

  const [dragState, setDragState] = useState<{
    track: 'from' | 'to';
    startX: number;
    origOffset: number;
  } | null>(null);

  const audioCtxRef = useRef<AudioContext | null>(null);
  const activePreviewRef = useRef<ActivePreviewNodes | null>(null);
  const rafRef = useRef<number | null>(null);
  const unmountedRef = useRef(false);

  const resolved = useMemo(
    () => resolveMixTransition(transition, fromMeta, toMeta),
    [transition, fromMeta, toMeta]
  );

  // Sync cached buffers when switching track pair
  useEffect(() => {
    setBufA(getCachedBuffer(fromTrack.id));
    setBufB(getCachedBuffer(toTrack.id));
    setPreviewError(null);
    setPlayheadFrac(0);
  }, [fromTrack.id, toTrack.id]);

  const stopPreview = useCallback((resetHead = false) => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    const active = activePreviewRef.current;
    activePreviewRef.current = null;
    if (active) {
      try {
        active.srcA.stop();
      } catch {
        // already stopped
      }
      try {
        active.srcB.stop();
      } catch {
        // already stopped
      }
      try {
        active.srcA.disconnect();
        active.srcB.disconnect();
      } catch {
        // ignore
      }
    }
    setPreviewPlaying(false);
    if (resetHead) {
      setPlayheadFrac(0);
    }
  }, []);

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      stopPreview(false);
      if (audioCtxRef.current && audioCtxRef.current.state !== 'closed') {
        void audioCtxRef.current.close().catch(() => {});
        audioCtxRef.current = null;
      }
    };
  }, [stopPreview]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        stopPreview(false);
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose, stopPreview]);

  const getOrCreateAudioCtx = useCallback((): AudioContext => {
    if (!audioCtxRef.current || audioCtxRef.current.state === 'closed') {
      const Ctx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      audioCtxRef.current = new Ctx();
    }
    return audioCtxRef.current;
  }, []);

  const ensureBuffersLoaded = useCallback(async (): Promise<{ a: AudioBuffer; b: AudioBuffer }> => {
    const ctx = getOrCreateAudioCtx();
    if (ctx.state === 'suspended') {
      await ctx.resume().catch(() => {});
    }
    const [a, b] = await Promise.all([
      decodeTrackAudioBuffer(fromTrack, ctx, instancePreset, audioQuality, isOffline),
      decodeTrackAudioBuffer(toTrack, ctx, instancePreset, audioQuality, isOffline),
    ]);
    if (!unmountedRef.current) {
      setBufA(a);
      setBufB(b);
      if (!fromMeta?.bpm) {
        const metaA = analyzeAudioBufferMixMeta(a);
        if (metaA) onUpdateTrackMeta(fromTrack.id, metaA);
      }
      if (!toMeta?.bpm) {
        const metaB = analyzeAudioBufferMixMeta(b);
        if (metaB) onUpdateTrackMeta(toTrack.id, metaB);
      }
    }
    return { a, b };
  }, [
    audioQuality,
    fromMeta?.bpm,
    fromTrack,
    getOrCreateAudioCtx,
    instancePreset,
    isOffline,
    onUpdateTrackMeta,
    toMeta?.bpm,
    toTrack,
  ]);

  const handleTogglePreview = useCallback(async () => {
    if (previewPlaying) {
      stopPreview(false);
      return;
    }
    if (loadingAudio) return;

    setPreviewError(null);
    setLoadingAudio(true);

    try {
      const { a, b } = await ensureBuffersLoaded();
      if (unmountedRef.current) return;

      const ctx = getOrCreateAudioCtx();
      if (ctx.state === 'suspended') {
        await ctx.resume().catch(() => {});
      }

      stopPreview(true);

      const isHardCut = resolved.preset === 'hard_cut' || resolved.durationSec <= 0;
      const overlapSec = isHardCut ? 0.08 : resolved.durationSec;
      const outOffsetSec = isHardCut ? Math.max(0.08, Math.min(a.duration - 0.5, 0.2)) : Math.min(resolved.outOffsetSec, Math.max(overlapSec, a.duration - 0.5));
      const inOffsetSec = Math.max(0, Math.min(Math.max(0, b.duration - overlapSec - 1), resolved.inOffsetSec));

      // Window timeline: [preRoll] [overlap] [postRoll]
      const overlapStartInA = Math.max(0, a.duration - outOffsetSec);
      const preRollSec = Math.min(PRE_ROLL_SEC, overlapStartInA);
      const postRollSec = Math.min(POST_ROLL_SEC, Math.max(0.5, b.duration - inOffsetSec - overlapSec));
      const totalSec = preRollSec + overlapSec + postRollSec;

      const now = ctx.currentTime + 0.05;
      const overlapStartCtx = now + preRollSec;

      // Graph A: srcA -> lowFilterA -> sweepFilterA -> gainA -> master -> dest
      const master = ctx.createGain();
      master.gain.setValueAtTime(0.92, now);
      master.connect(ctx.destination);

      const srcA = ctx.createBufferSource();
      srcA.buffer = a;
      const lowA = ctx.createBiquadFilter();
      lowA.type = 'lowshelf';
      lowA.frequency.setValueAtTime(220, now);
      lowA.gain.setValueAtTime(0, now);
      const filtA = ctx.createBiquadFilter();
      filtA.type = resolved.filterMode === 'lowpass_dip' ? 'lowpass' : 'highpass';
      filtA.frequency.setValueAtTime(resolved.filterMode === 'lowpass_dip' ? 20000 : 20, now);
      const gainA = ctx.createGain();
      gainA.gain.setValueAtTime(1, now);
      srcA.connect(lowA);
      lowA.connect(filtA);
      filtA.connect(gainA);
      gainA.connect(master);

      // Graph B: srcB -> lowFilterB -> sweepFilterB -> gainB -> master -> dest
      const srcB = ctx.createBufferSource();
      srcB.buffer = b;
      const lowB = ctx.createBiquadFilter();
      lowB.type = 'lowshelf';
      lowB.frequency.setValueAtTime(220, now);
      const filtB = ctx.createBiquadFilter();
      filtB.type = resolved.filterMode === 'lowpass_dip' ? 'lowpass' : 'highpass';
      const gainB = ctx.createGain();
      gainB.gain.setValueAtTime(0, now);
      srcB.connect(lowB);
      lowB.connect(filtB);
      filtB.connect(gainB);
      gainB.connect(master);

      // Schedule volume / EQ / filter automation along 40 points
      const steps = isHardCut ? 2 : 40;
      gainA.gain.setValueAtTime(1, overlapStartCtx);
      gainB.gain.setValueAtTime(0, overlapStartCtx);

      for (let i = 0; i <= steps; i++) {
        const p = i / steps;
        const t = overlapStartCtx + p * overlapSec;
        if (isHardCut) {
          gainA.gain.setValueAtTime(p < 0.5 ? 1 : 0, t);
          gainB.gain.setValueAtTime(p < 0.5 ? 0 : 1, t);
          continue;
        }
        const gOut = evalCurve(p, resolved.curve, 'out');
        const gIn = evalCurve(p, resolved.curve, 'in');
        gainA.gain.linearRampToValueAtTime(Math.max(0, Math.min(1, gOut)), t);
        gainB.gain.linearRampToValueAtTime(Math.max(0, Math.min(1, gIn)), t);

        const eqOutDb = evalEqLowGainDb(p, 'outgoing', resolved.eqMode);
        const eqInDb = evalEqLowGainDb(p, 'incoming', resolved.eqMode);
        lowA.gain.linearRampToValueAtTime(eqOutDb, t);
        lowB.gain.linearRampToValueAtTime(eqInDb, t);

        if (resolved.filterMode === 'highpass_sweep') {
          filtA.frequency.linearRampToValueAtTime(20 + Math.pow(p, 1.4) * 2600, t);
          filtB.frequency.linearRampToValueAtTime(Math.max(20, 900 * Math.pow(1 - p, 1.6)), t);
        } else if (resolved.filterMode === 'lowpass_dip') {
          filtA.frequency.linearRampToValueAtTime(Math.max(380, 18000 * Math.pow(1 - p, 1.8) + 380), t);
          filtB.frequency.linearRampToValueAtTime(Math.min(20000, 420 + Math.pow(p, 1.4) * 19580), t);
        }
      }

      // Initialize B's starting EQ/filter before playback starts
      lowB.gain.setValueAtTime(isHardCut ? 0 : evalEqLowGainDb(0, 'incoming', resolved.eqMode), overlapStartCtx);
      if (resolved.filterMode === 'highpass_sweep' && !isHardCut) {
        filtB.frequency.setValueAtTime(920, overlapStartCtx);
      } else if (resolved.filterMode === 'lowpass_dip' && !isHardCut) {
        filtB.frequency.setValueAtTime(420, overlapStartCtx);
      } else {
        filtB.frequency.setValueAtTime(resolved.filterMode === 'lowpass_dip' ? 20000 : 20, overlapStartCtx);
      }

      const startPosA = Math.max(0, overlapStartInA - preRollSec);
      srcA.start(now, startPosA, preRollSec + overlapSec + 0.05);
      srcB.start(overlapStartCtx, inOffsetSec, overlapSec + postRollSec + 0.05);

      const active: ActivePreviewNodes = {
        ctx,
        srcA,
        srcB,
        startCtxTime: now,
        totalSec,
        preRollSec,
        overlapSec,
      };
      activePreviewRef.current = active;
      setPreviewPlaying(true);

      const tick = () => {
        if (activePreviewRef.current !== active) return;
        const elapsed = ctx.currentTime - active.startCtxTime;
        if (elapsed >= active.totalSec) {
          stopPreview(true);
          return;
        }
        // Map playhead to overlap box [0..1] (extending slightly left during preRoll and right during postRoll)
        const frac = (elapsed - active.preRollSec) / Math.max(0.1, active.overlapSec);
        setPlayheadFrac(Math.max(-0.08, Math.min(1.08, frac)));
        rafRef.current = requestAnimationFrame(tick);
      };
      rafRef.current = requestAnimationFrame(tick);
    } catch (err) {
      if (!unmountedRef.current) {
        setPreviewError(err instanceof Error ? err.message : 'Unable to load audio preview.');
      }
    } finally {
      if (!unmountedRef.current) {
        setLoadingAudio(false);
      }
    }
  }, [
    ensureBuffersLoaded,
    getOrCreateAudioCtx,
    loadingAudio,
    previewPlaying,
    resolved,
    stopPreview,
  ]);

  // Helper to commit edits, flipping 'auto' -> 'custom' on manual tweaks
  const updateCustom = useCallback(
    (patch: Partial<MixTransition>) => {
      const basePreset = transition.preset === 'auto' ? 'custom' : transition.preset;
      onChange({
        ...transition,
        preset: patch.preset ?? basePreset,
        durationSec: patch.durationSec ?? resolved.durationSec,
        curve: patch.curve ?? resolved.curve,
        eqMode: patch.eqMode ?? resolved.eqMode,
        filterMode: patch.filterMode ?? resolved.filterMode,
        outOffsetSec: patch.outOffsetSec ?? resolved.outOffsetSec,
        inOffsetSec: patch.inOffsetSec ?? resolved.inOffsetSec,
        eqSweep: (patch.eqMode ?? resolved.eqMode) !== 'none' || (patch.filterMode ?? resolved.filterMode) !== 'none',
      });
    },
    [onChange, resolved, transition]
  );

  const handleSelectPreset = (presetId: MixPresetId) => {
    stopPreview(true);
    const meta = getPresetMeta(presetId);
    onChange({
      preset: presetId,
      durationSec: presetId === 'hard_cut' ? 0 : meta.defaultDuration,
      curve: meta.defaultCurve,
      eqSweep: meta.defaultEqSweep,
      eqMode: meta.defaultEqMode,
      filterMode: meta.defaultFilterMode,
      outOffsetSec: presetId === 'hard_cut' ? 0 : meta.defaultDuration,
      inOffsetSec: resolved.inOffsetSec,
    });
  };

  // Drag-to-position handlers for outgoing (top) & incoming (bottom) track waveforms
  const effectiveDurationSec = Math.max(1, resolved.durationSec || 4);
  const pxPerSec = OVERLAP_BOX_WIDTH / effectiveDurationSec;
  const maxTrackAOffset = Math.min(60, Math.max(effectiveDurationSec, (bufA?.duration ?? fromTrack.durationSeconds ?? 180) - 4));
  const maxTrackBOffset = Math.min(60, Math.max(0, (bufB?.duration ?? toTrack.durationSeconds ?? 180) - effectiveDurationSec - 4));

  const startWaveformDrag = (track: 'from' | 'to', e: ReactPointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    stopPreview(true);
    e.currentTarget.setPointerCapture(e.pointerId);
    setDragState({
      track,
      startX: e.clientX,
      origOffset: track === 'from' ? resolved.outOffsetSec : resolved.inOffsetSec,
    });
  };

  const moveWaveformDrag = (track: 'from' | 'to', e: ReactPointerEvent<HTMLDivElement>) => {
    if (!dragState || dragState.track !== track) return;
    const dx = e.clientX - dragState.startX;
    const deltaSec = dx / pxPerSec;
    if (track === 'from') {
      // Dragging Track A right pulls earlier audio into overlap -> larger outOffsetSec
      const nextOut = Math.round(Math.max(effectiveDurationSec, Math.min(maxTrackAOffset, dragState.origOffset + deltaSec)) * 10) / 10;
      updateCustom({ outOffsetSec: nextOut });
    } else {
      // Dragging Track B left skips deeper into intro -> larger inOffsetSec
      const nextIn = Math.round(Math.max(0, Math.min(maxTrackBOffset, dragState.origOffset - deltaSec)) * 10) / 10;
      updateCustom({ inOffsetSec: nextIn });
    }
  };

  const endWaveformDrag = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!dragState) return;
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // ignore
    }
    setDragState(null);
  };

  // Extract visible multi-band waveforms across [BLEED_LEFT + OVERLAP + BLEED_RIGHT]
  const visibleWindowSec = (TOTAL_SVG_W / OVERLAP_BOX_WIDTH) * effectiveDurationSec;
  const bleedSec = (BLEED_WIDTH / OVERLAP_BOX_WIDTH) * effectiveDurationSec;

  const waveA = useMemo<WaveformBands | null>(() => {
    if (!bufA) return null;
    const overlapStartA = Math.max(0, bufA.duration - resolved.outOffsetSec);
    const sliceStart = Math.max(0, overlapStartA - bleedSec);
    return extractWaveformBands(bufA, sliceStart, visibleWindowSec, 118);
  }, [bleedSec, bufA, resolved.outOffsetSec, visibleWindowSec]);

  const waveB = useMemo<WaveformBands | null>(() => {
    if (!bufB) return null;
    const sliceStart = Math.max(0, resolved.inOffsetSec - bleedSec);
    return extractWaveformBands(bufB, sliceStart, visibleWindowSec, 118);
  }, [bleedSec, bufB, resolved.inOffsetSec, visibleWindowSec]);

  // SVG paths for Volume (Cyan), EQ (Yellow), Filter (Magenta) curves inside the overlap box
  const overlayPaths = useMemo(() => {
    const steps = 48;
    const topVol: string[] = [];
    const botVol: string[] = [];
    const topEq: string[] = [];
    const botEq: string[] = [];
    const topFilt: string[] = [];
    const botFilt: string[] = [];

    const isHard = resolved.preset === 'hard_cut';
    const xStart = BLEED_WIDTH;
    const w = OVERLAP_BOX_WIDTH;

    // Track A band y-range: 28..88, Track B band y-range: 112..172
    const mapY = (norm: number, topY: number, bandH: number) => topY + (1 - norm) * bandH;

    for (let i = 0; i <= steps; i++) {
      const p = i / steps;
      const x = xStart + p * w;
      const vOut = isHard ? (p < 0.5 ? 1 : 0) : evalCurve(p, resolved.curve, 'out');
      const vIn = isHard ? (p < 0.5 ? 0 : 1) : evalCurve(p, resolved.curve, 'in');
      topVol.push(`${i === 0 ? 'M' : 'L'} ${x.toFixed(1)} ${mapY(vOut, 26, 48).toFixed(1)}`);
      botVol.push(`${i === 0 ? 'M' : 'L'} ${x.toFixed(1)} ${mapY(vIn, 118, 48).toFixed(1)}`);

      const eqOut = isHard ? 1 : evalEqCurveNorm(p, 'outgoing', resolved.eqMode);
      const eqIn = isHard ? 1 : evalEqCurveNorm(p, 'incoming', resolved.eqMode);
      topEq.push(`${i === 0 ? 'M' : 'L'} ${x.toFixed(1)} ${mapY(eqOut, 48, 30).toFixed(1)}`);
      botEq.push(`${i === 0 ? 'M' : 'L'} ${x.toFixed(1)} ${mapY(eqIn, 132, 30).toFixed(1)}`);

      if (resolved.filterMode !== 'none' && !isHard) {
        const fOut = evalFilterNorm(p, 'outgoing', resolved.filterMode);
        const fIn = evalFilterNorm(p, 'incoming', resolved.filterMode);
        topFilt.push(`${i === 0 ? 'M' : 'L'} ${x.toFixed(1)} ${mapY(fOut, 32, 42).toFixed(1)}`);
        botFilt.push(`${i === 0 ? 'M' : 'L'} ${x.toFixed(1)} ${mapY(fIn, 122, 42).toFixed(1)}`);
      }
    }

    // Extend Volume line gently into bottom Track B left bracket (matching Spotify visual)
    const botVolBracket = `M ${(xStart + 2).toFixed(1)} ${mapY(1, 118, 48).toFixed(1)} L ${(xStart + 2).toFixed(1)} ${mapY(0, 118, 48).toFixed(1)}`;
    const topVolExtend = `M ${(xStart + w).toFixed(1)} ${mapY(0, 26, 48).toFixed(1)} L ${(xStart + w).toFixed(1)} ${mapY(0, 26, 48).toFixed(1)}`;

    return {
      topVol: topVol.join(' '),
      botVol: botVol.join(' '),
      botVolBracket,
      topVolExtend,
      topEq: topEq.join(' '),
      botEq: botEq.join(' '),
      topFilt: topFilt.length ? topFilt.join(' ') : null,
      botFilt: botFilt.length ? botFilt.join(' ') : null,
    };
  }, [resolved]);

  // Beat grid lines matching BPM or fallback 4-beat bar feel
  const gridLinePositions = useMemo(() => {
    const refBpm = fromMeta?.bpm || toMeta?.bpm || 0;
    const totalBeats =
      refBpm >= 55 && refBpm <= 220
        ? Math.max(4, Math.min(32, Math.round((effectiveDurationSec * refBpm) / 60)))
        : 16;
    const lines: Array<{ x: number; isBar: boolean }> = [];
    for (let i = 0; i <= totalBeats; i++) {
      lines.push({
        x: BLEED_WIDTH + (i / totalBeats) * OVERLAP_BOX_WIDTH,
        isBar: i % 4 === 0,
      });
    }
    return lines;
  }, [effectiveDurationSec, fromMeta?.bpm, toMeta?.bpm]);

  const barsLabel = useMemo(
    () => formatBarsLabel(resolved.durationSec, fromMeta?.bpm || toMeta?.bpm),
    [fromMeta?.bpm, resolved.durationSec, toMeta?.bpm]
  );

  const renderWaveformBars = (
    bands: WaveformBands | null,
    centerY: number,
    clipSide: 'out' | 'in',
    offsetSec: number
  ) => {
    if (!bands) {
      // Honest flat neutral baseline until audio is decoded
      return (
        <g opacity={0.45}>
          {Array.from({ length: 64 }).map((_, i) => {
            const x = (i / 63) * TOTAL_SVG_W;
            const inWindow = x >= BLEED_WIDTH && x <= BLEED_WIDTH + OVERLAP_BOX_WIDTH;
            return (
              <rect
                key={i}
                x={x - 1}
                y={centerY - 2}
                width={2}
                height={4}
                rx={1}
                fill={inWindow ? 'rgba(255,255,255,0.22)' : 'rgba(255,255,255,0.08)'}
              />
            );
          })}
        </g>
      );
    }

    const count = bands.low.length;
    const barW = Math.max(1.5, TOTAL_SVG_W / count - 0.8);
    // Keep visual hint of audio tail fading gently for Track A beyond overlap end
    const visualEndX =
      clipSide === 'out'
        ? BLEED_WIDTH + OVERLAP_BOX_WIDTH + Math.max(0, (offsetSec - effectiveDurationSec) * pxPerSec)
        : TOTAL_SVG_W;

    return (
      <g>
        {bands.low.map((lv, i) => {
          const x = (i / count) * TOTAL_SVG_W;
          if (clipSide === 'out' && x > Math.min(TOTAL_SVG_W, visualEndX)) return null;
          if (clipSide === 'in' && x < Math.max(0, BLEED_WIDTH - offsetSec * pxPerSec)) return null;

          const mv = bands.mid[i] ?? 0;
          const hv = bands.high[i] ?? 0;
          const inWindow = x >= BLEED_WIDTH && x <= BLEED_WIDTH + OVERLAP_BOX_WIDTH;
          const baseAlpha = inWindow ? 1 : 0.42;

          // Subtle taper near end of Track A when inside overlap
          const lowH = Math.max(1.5, lv * WAVE_HALF_H * 0.96);
          const midH = Math.max(1, mv * WAVE_HALF_H * 0.72);
          const hiH = Math.max(0.8, hv * WAVE_HALF_H * 0.36);

          return (
            <g key={i} opacity={baseAlpha}>
              <rect
                x={x}
                y={centerY - lowH}
                width={barW}
                height={lowH * 2}
                rx={0.7}
                fill="#2142B8"
              />
              <rect
                x={x}
                y={centerY - midH}
                width={barW}
                height={midH * 2}
                rx={0.7}
                fill="#B56E2C"
              />
              {inWindow && (
                <rect
                  x={x}
                  y={centerY - hiH}
                  width={barW}
                  height={hiH * 2}
                  rx={0.5}
                  fill="#F5E9D6"
                />
              )}
            </g>
          );
        })}
      </g>
    );
  };

  const renderTrackRow = (track: Track, meta: TrackMixMeta | null | undefined, which: 'from' | 'to') => (
    <div className="flex items-center justify-between gap-3 px-4">
      <div className="flex items-center gap-3 min-w-0 flex-1">
        <ArtworkImage
          src={track.thumbnail}
          trackId={track.id}
          alt={track.title}
          className="w-10 h-10 rounded-md shrink-0"
          monochrome={monochromeArtwork}
        />
        <div className="min-w-0 flex items-baseline gap-1.5 truncate">
          <span className="text-[14px] font-semibold text-white truncate">{track.title}</span>
          <span aria-hidden="true" className="text-zinc-500 shrink-0">
            ·
          </span>
          <span className="text-[13px] text-zinc-400 truncate">{track.artist}</span>
        </div>
      </div>

      <button
        type="button"
        onClick={() => setEditingMetaFor((cur) => (cur === which ? null : which))}
        title="Click to edit BPM & musical key"
        className="flex items-center gap-2 shrink-0 cursor-pointer group"
      >
        <span className="text-[13px] font-medium text-zinc-300 group-hover:text-white tabular-nums transition-colors">
          {meta?.bpm ? `${meta.bpm} BPM` : '— BPM'}
        </span>
        <span
          className={`inline-flex items-center justify-center min-w-[30px] h-[22px] px-1.5 rounded-[5px] text-[12px] font-bold tabular-nums leading-none ${
            meta?.camelot
              ? 'bg-[#2EE6C5] text-black'
              : 'bg-white/10 text-zinc-400 group-hover:text-white'
          }`}
        >
          {meta?.camelot || '—'}
        </span>
      </button>
    </div>
  );

  const renderInlineMetaEditor = (which: 'from' | 'to') => {
    const track = which === 'from' ? fromTrack : toTrack;
    const meta = which === 'from' ? fromMeta : toMeta;
    const bpmVal = meta?.bpm ? String(meta.bpm) : '';
    const keyVal = meta?.key || '';
    return (
      <div className="mx-4 px-3 py-2 rounded-xl bg-[#1E1E1E] border border-white/10 flex items-center justify-between gap-2">
        <span className="text-[11px] text-zinc-300 truncate">{track.title}</span>
        <div className="flex items-center gap-1.5 shrink-0">
          <input
            type="number"
            min={50}
            max={220}
            value={bpmVal}
            placeholder="BPM"
            aria-label={`BPM for ${track.title}`}
            onChange={(e) => {
              const raw = e.target.value.trim();
              if (!raw) {
                if (!keyVal) onUpdateTrackMeta(track.id, null);
                else
                  onUpdateTrackMeta(track.id, {
                    bpm: 0,
                    key: keyVal,
                    camelot: camelotForKey(keyVal),
                    source: 'manual',
                  });
                return;
              }
              const parsed = Math.max(50, Math.min(220, Math.round(Number(raw))));
              if (Number.isFinite(parsed)) {
                onUpdateTrackMeta(track.id, {
                  bpm: parsed,
                  key: keyVal,
                  camelot: keyVal ? camelotForKey(keyVal) : '',
                  source: 'manual',
                });
              }
            }}
            className="w-16 h-7 px-2 rounded-md bg-black/50 border border-white/10 text-[11px] font-mono tabular-nums text-white placeholder:text-zinc-500 focus:outline-none focus:border-[#2EE6C5]"
          />
          <select
            value={keyVal}
            aria-label={`Musical key for ${track.title}`}
            onChange={(e) => {
              const nextKey = e.target.value;
              if (!nextKey && !meta?.bpm) {
                onUpdateTrackMeta(track.id, null);
                return;
              }
              onUpdateTrackMeta(track.id, {
                bpm: meta?.bpm || 0,
                key: nextKey,
                camelot: nextKey ? camelotForKey(nextKey) : '',
                source: 'manual',
              });
            }}
            className="h-7 px-1.5 rounded-md bg-black/50 border border-white/10 text-[11px] text-white focus:outline-none focus:border-[#2EE6C5]"
          >
            <option value="">Key</option>
            {MUSICAL_KEY_OPTIONS.map((k) => (
              <option key={k.key} value={k.key}>
                {k.camelot} · {k.key}
              </option>
            ))}
          </select>
        </div>
      </div>
    );
  };

  const playheadX = BLEED_WIDTH + playheadFrac * OVERLAP_BOX_WIDTH;
  const activePresetId = transition.preset;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 backdrop-blur-sm p-3"
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          stopPreview(false);
          onClose();
        }
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Edit mix transition"
        className="w-full max-w-[442px] rounded-3xl bg-[#111111] border border-white/10 shadow-2xl py-4 flex flex-col gap-3.5 max-h-[94vh] overflow-y-auto no-scrollbar overflow-x-hidden"
      >
        {/* Top Outgoing Track Row */}
        {renderTrackRow(fromTrack, fromMeta, 'from')}
        {editingMetaFor === 'from' && renderInlineMetaEditor('from')}

        {/* Stacked Draggable Waveform Overlap Window */}
        <div className="relative w-full h-[214px] select-none overflow-hidden">
          {/* Dark rounded overlap window box */}
          <div
            className="absolute top-0 bottom-[14px] rounded-2xl bg-[#222222] border border-white/[0.06] pointer-events-none"
            style={{
              left: `${(BLEED_WIDTH / TOTAL_SVG_W) * 100}%`,
              width: `${(OVERLAP_BOX_WIDTH / TOTAL_SVG_W) * 100}%`,
            }}
          />

          {/* SVG: beat grid + multi-band waveforms + Volume / EQ / Filter curves + green playhead */}
          <svg
            viewBox={`0 0 ${TOTAL_SVG_W} 198`}
            className="absolute inset-x-0 top-0 w-full h-[200px] pointer-events-none"
            preserveAspectRatio="none"
          >
            {/* Vertical beat/bar grid lines inside overlap window */}
            {gridLinePositions.map((line, i) => (
              <line
                key={i}
                x1={line.x}
                y1={4}
                x2={line.x}
                y2={194}
                stroke={line.isBar ? 'rgba(255,255,255,0.12)' : 'rgba(255,255,255,0.05)'}
                strokeWidth={line.isBar ? 1 : 0.75}
              />
            ))}

            {/* Track A Multi-band Waveform (top) */}
            {renderWaveformBars(waveA, 56, 'out', resolved.outOffsetSec)}

            {/* Track B Multi-band Waveform (bottom) */}
            {renderWaveformBars(waveB, 146, 'in', resolved.inOffsetSec)}

            {/* Cyan Volume Curves */}
            <path d={overlayPaths.topVol} fill="none" stroke="#38BDF8" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" />
            <path d={overlayPaths.botVol} fill="none" stroke="#38BDF8" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" />
            <path d={overlayPaths.botVolBracket} fill="none" stroke="#38BDF8" strokeWidth="1.6" opacity="0.65" />

            {/* Yellow EQ Curves */}
            {resolved.eqMode !== 'none' && (
              <>
                <path d={overlayPaths.topEq} fill="none" stroke="#FACC15" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" />
                <path d={overlayPaths.botEq} fill="none" stroke="#FACC15" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" />
              </>
            )}

            {/* Magenta Filter Curves */}
            {overlayPaths.topFilt && (
              <path d={overlayPaths.topFilt} fill="none" stroke="#E855A0" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
            )}
            {overlayPaths.botFilt && (
              <path d={overlayPaths.botFilt} fill="none" stroke="#E855A0" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
            )}

            {/* Bright green vertical playhead line */}
            <line
              x1={Math.max(BLEED_WIDTH - 2, Math.min(BLEED_WIDTH + OVERLAP_BOX_WIDTH + 2, playheadX))}
              y1={2}
              x2={Math.max(BLEED_WIDTH - 2, Math.min(BLEED_WIDTH + OVERLAP_BOX_WIDTH + 2, playheadX))}
              y2={196}
              stroke="#1ED760"
              strokeWidth="2.4"
              strokeLinecap="round"
            />
          </svg>

          {/* Transparent drag hit-zone: Upper track (Track A outro offset) */}
          <div
            role="slider"
            tabIndex={0}
            aria-label="Drag outgoing track position"
            aria-valuemin={Math.round(effectiveDurationSec)}
            aria-valuemax={Math.round(maxTrackAOffset)}
            aria-valuenow={Math.round(resolved.outOffsetSec)}
            onPointerDown={(e) => startWaveformDrag('from', e)}
            onPointerMove={(e) => moveWaveformDrag('from', e)}
            onPointerUp={endWaveformDrag}
            onPointerCancel={endWaveformDrag}
            className="absolute inset-x-0 top-0 h-[84px] cursor-grab active:cursor-grabbing touch-none"
          />

          {/* Transparent drag hit-zone: Lower track (Track B intro offset) */}
          <div
            role="slider"
            tabIndex={0}
            aria-label="Drag incoming track position"
            aria-valuemin={0}
            aria-valuemax={Math.round(maxTrackBOffset)}
            aria-valuenow={Math.round(resolved.inOffsetSec)}
            onPointerDown={(e) => startWaveformDrag('to', e)}
            onPointerMove={(e) => moveWaveformDrag('to', e)}
            onPointerUp={endWaveformDrag}
            onPointerCancel={endWaveformDrag}
            className="absolute inset-x-0 top-[114px] h-[84px] cursor-grab active:cursor-grabbing touch-none"
          />

          {/* Centered Floating Play / Pause Preview Button */}
          <button
            type="button"
            onClick={() => void handleTogglePreview()}
            aria-label={previewPlaying ? 'Pause transition preview' : 'Play transition preview'}
            className="absolute left-1/2 top-[99px] -translate-x-1/2 -translate-y-1/2 w-[56px] h-[34px] rounded-xl bg-[#3A3A3A]/90 hover:bg-[#4A4A4A] border border-white/10 shadow-lg flex items-center justify-center text-white transition-colors cursor-pointer z-10"
          >
            {loadingAudio ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : previewPlaying ? (
              <Pause className="w-4 h-4" fill="currentColor" />
            ) : (
              <Play className="w-4 h-4 ml-0.5" fill="currentColor" />
            )}
          </button>

          {/* Subtle status caption when waveforms aren't loaded yet */}
          {!bufA && !bufB && !loadingAudio && !previewError && (
            <span className="pointer-events-none absolute left-1/2 top-[66px] -translate-x-1/2 text-[10px] text-zinc-400/90 whitespace-nowrap">
              Press play to load waveforms &amp; preview
            </span>
          )}

          {/* Overlapping Bottom-Center Bars Pill */}
          <div className="pointer-events-none absolute left-1/2 bottom-0 -translate-x-1/2 px-4 py-1.5 rounded-full bg-[#2A2A2A] border border-white/[0.06] text-[13px] font-semibold text-white shadow-md z-10 whitespace-nowrap">
            {barsLabel}
          </div>
        </div>

        {/* Preview Error Banner (only shown if preview fails to load) */}
        {previewError && (
          <p className="mx-4 text-[11px] text-red-400 text-center leading-snug">{previewError}</p>
        )}

        {/* Bottom Incoming Track Row */}
        {renderTrackRow(toTrack, toMeta, 'to')}
        {editingMetaFor === 'to' && renderInlineMetaEditor('to')}

        {/* Divider with Centered "Presets" */}
        <div className="flex items-center gap-3 px-4 pt-1">
          <div className="h-px flex-1 bg-white/10" />
          <span className="text-[12px] font-medium text-zinc-400">Presets</span>
          <div className="h-px flex-1 bg-white/10" />
        </div>

        {/* Horizontal Scrollable Preset Strip */}
        <div className="flex items-center gap-2 px-4 overflow-x-auto no-scrollbar pb-0.5">
          {MIX_PRESETS.map((preset) => {
            const active = activePresetId === preset.id;
            return (
              <button
                key={preset.id}
                type="button"
                onClick={() => handleSelectPreset(preset.id)}
                className={`shrink-0 h-10 px-4 rounded-xl text-[13px] font-semibold inline-flex items-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap ${
                  active
                    ? 'bg-white text-black'
                    : 'bg-[#1D1D1D] text-zinc-200 hover:bg-[#2A2A2A]'
                }`}
              >
                {preset.id === 'auto' && <Sparkles className="w-3.5 h-3.5" />}
                <span>{preset.label}</span>
              </button>
            );
          })}
        </div>

        {/* Accordion Controls: Volume / EQ / Filter */}
        <div className="flex flex-col gap-2 px-4">
          {/* Volume Accordion */}
          <div className="rounded-xl bg-[#1A1A1A] border border-white/[0.04] overflow-hidden">
            <button
              type="button"
              onClick={() => setOpenAccordion((v) => (v === 'volume' ? null : 'volume'))}
              className="w-full px-3.5 py-3 flex items-center justify-between gap-2 cursor-pointer hover:bg-white/[0.03] transition-colors"
            >
              <div className="flex items-center gap-2.5">
                <span className="w-[3px] h-4 rounded-full bg-[#38BDF8]" />
                <span className="text-[14px] font-semibold text-white">Volume</span>
              </div>
              <div className="flex items-center gap-1.5 text-[13px] text-zinc-400">
                <span>
                  {transition.preset === 'custom'
                    ? 'Custom'
                    : resolved.preset === 'hard_cut'
                      ? 'Cut'
                      : `${curveLabel(resolved.curve)} · ${resolved.durationSec}s`}
                </span>
                <ChevronDown
                  className={`w-4 h-4 transition-transform ${
                    openAccordion === 'volume' ? 'rotate-180' : ''
                  }`}
                />
              </div>
            </button>

            {openAccordion === 'volume' && (
              <div className="px-3.5 pb-3.5 pt-1 flex flex-col gap-3 border-t border-white/[0.05]">
                <div className="flex flex-col gap-1.5">
                  <div className="flex items-center justify-between text-[11px]">
                    <span className="text-zinc-400">Overlap Length</span>
                    <span className="font-mono tabular-nums text-white">
                      {resolved.durationSec}s · {barsLabel}
                    </span>
                  </div>
                  <input
                    type="range"
                    min={1}
                    max={24}
                    step={0.5}
                    value={resolved.durationSec || 4}
                    aria-label="Transition overlap duration"
                    onChange={(e) => {
                      const dur = Number(e.target.value);
                      stopPreview(true);
                      updateCustom({
                        durationSec: dur,
                        outOffsetSec: Math.max(dur, resolved.outOffsetSec),
                      });
                    }}
                    className="w-full accent-[#38BDF8] cursor-pointer"
                  />
                </div>
                <div className="flex items-center gap-1.5">
                  {CURVE_OPTIONS.map((opt) => {
                    const active = resolved.curve === opt.id;
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => {
                          stopPreview(true);
                          updateCustom({ curve: opt.id });
                        }}
                        className={`flex-1 py-1.5 rounded-lg text-[12px] font-medium transition-colors cursor-pointer ${
                          active
                            ? 'bg-[#38BDF8]/20 text-[#38BDF8] border border-[#38BDF8]/40'
                            : 'bg-white/[0.05] text-zinc-300 border border-transparent hover:bg-white/10'
                        }`}
                      >
                        {opt.label}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
          </div>

          {/* EQ Accordion */}
          <div className="rounded-xl bg-[#1A1A1A] border border-white/[0.04] overflow-hidden">
            <button
              type="button"
              onClick={() => setOpenAccordion((v) => (v === 'eq' ? null : 'eq'))}
              className="w-full px-3.5 py-3 flex items-center justify-between gap-2 cursor-pointer hover:bg-white/[0.03] transition-colors"
            >
              <div className="flex items-center gap-2.5">
                <span className="w-[3px] h-4 rounded-full bg-[#FACC15]" />
                <span className="text-[14px] font-semibold text-white">EQ</span>
              </div>
              <div className="flex items-center gap-1.5 text-[13px] text-zinc-400">
                <span>{eqLabel(resolved.eqMode)}</span>
                <ChevronDown
                  className={`w-4 h-4 transition-transform ${
                    openAccordion === 'eq' ? 'rotate-180' : ''
                  }`}
                />
              </div>
            </button>

            {openAccordion === 'eq' && (
              <div className="px-3.5 pb-3.5 pt-2 grid grid-cols-2 gap-1.5 border-t border-white/[0.05]">
                {MIX_EQ_OPTIONS.map((opt) => {
                  const active = resolved.eqMode === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => {
                        stopPreview(true);
                        updateCustom({ eqMode: opt.id as MixEqMode });
                      }}
                      className={`py-2 px-2.5 rounded-lg text-[12px] font-medium transition-colors cursor-pointer ${
                        active
                          ? 'bg-[#FACC15]/20 text-[#FACC15] border border-[#FACC15]/40'
                          : 'bg-white/[0.05] text-zinc-300 border border-transparent hover:bg-white/10'
                      }`}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          {/* Filter Accordion */}
          <div className="rounded-xl bg-[#1A1A1A] border border-white/[0.04] overflow-hidden">
            <button
              type="button"
              onClick={() => setOpenAccordion((v) => (v === 'filter' ? null : 'filter'))}
              className="w-full px-3.5 py-3 flex items-center justify-between gap-2 cursor-pointer hover:bg-white/[0.03] transition-colors"
            >
              <div className="flex items-center gap-2.5">
                <span className="w-[3px] h-4 rounded-full bg-[#E855A0]" />
                <span className="text-[14px] font-semibold text-white">Filter</span>
              </div>
              <div className="flex items-center gap-1.5 text-[13px] text-zinc-400">
                <span>{filterLabel(resolved.filterMode)}</span>
                <ChevronDown
                  className={`w-4 h-4 transition-transform ${
                    openAccordion === 'filter' ? 'rotate-180' : ''
                  }`}
                />
              </div>
            </button>

            {openAccordion === 'filter' && (
              <div className="px-3.5 pb-3.5 pt-2 flex flex-wrap gap-1.5 border-t border-white/[0.05]">
                {MIX_FILTER_OPTIONS.map((opt) => {
                  const active = resolved.filterMode === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => {
                        stopPreview(true);
                        updateCustom({ filterMode: opt.id as MixFilterMode });
                      }}
                      className={`flex-1 min-w-[90px] py-2 px-2.5 rounded-lg text-[12px] font-medium transition-colors cursor-pointer ${
                        active
                          ? 'bg-[#E855A0]/20 text-[#E855A0] border border-[#E855A0]/40'
                          : 'bg-white/[0.05] text-zinc-300 border border-transparent hover:bg-white/10'
                      }`}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        </div>

        {/* Compact Footer Actions */}
        <div className="flex items-center justify-between gap-2 px-4 pt-2 border-t border-white/[0.08]">
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={() => {
                stopPreview(true);
                onChange({ ...DEFAULT_TRANSITION });
              }}
              className="inline-flex items-center gap-1.5 text-xs text-zinc-400 hover:text-white transition-colors cursor-pointer"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              <span>Reset</span>
            </button>
            <button
              type="button"
              onClick={() => {
                stopPreview(false);
                onClose();
              }}
              aria-label="Close transition editor"
              className="w-7 h-7 rounded-lg flex items-center justify-center text-zinc-400 hover:text-white hover:bg-white/10 transition-colors cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => onApplyToAll(transition)}
              className="h-8 px-3 rounded-lg bg-white/10 hover:bg-white/15 text-xs text-white transition-colors cursor-pointer"
            >
              Apply to all
            </button>
            <button
              type="button"
              onClick={() => {
                stopPreview(false);
                onClose();
              }}
              className="h-8 px-4 rounded-lg bg-white hover:bg-zinc-200 text-black text-xs font-semibold transition-colors cursor-pointer"
            >
              Done
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
