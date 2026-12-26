import {
  Check,
  ChevronDown,
  Loader2,
  Pause,
  Play,
  RotateCcw,
  X,
} from 'lucide-react';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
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
import type { AppSettings, Track } from '../types/music';
import {
  analyzeAudioBufferMixMeta,
  camelotForKey,
  cycleBarLength,
  DEFAULT_TRANSITION,
  evalMixEqGainDb,
  evalMixEqNorm,
  evalMixFilterNorm,
  evalMixVolumeValue,
  extractWaveformBands,
  formatBarsLabel,
  getPresetMeta,
  MIX_EQ_OPTIONS,
  MIX_FILTER_OPTIONS,
  MIX_PRESETS,
  MIX_VOLUME_OPTIONS,
  mixFilterNormToBiquad,
  MUSICAL_KEY_OPTIONS,
  resolveMixTransition,
  type MixCurvePoint,
  type MixEqMode,
  type MixFilterMode,
  type MixPresetId,
  type MixTransition,
  type MixVolumeMode,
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
  onApplyToAll?: (next: MixTransition) => void;
  onUpdateTrackMeta: (trackId: string, meta: TrackMixMeta | null) => void;
  onClose: () => void;
}

type CurveLayer = 'volume' | 'eq' | 'filter';
type CurveSide = 'out' | 'in';

// Shared decoded AudioBuffer cache so waveform drags stay fast without pinning large PCM buffers in RAM
const BUFFER_CACHE_MAX = 2;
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

function volumeLabel(mode: MixVolumeMode): string {
  if (mode === 'melt_curve') return 'Melt';
  if (mode === 'dissolve_curve') return 'Dissolve';
  return MIX_VOLUME_OPTIONS.find((o) => o.id === mode)?.label ?? 'Overlap';
}

function eqLabel(mode: MixEqMode): string {
  if (mode === 'end_cut') return 'End cut';
  return MIX_EQ_OPTIONS.find((o) => o.id === mode)?.label ?? 'None';
}

function filterLabel(mode: MixFilterMode): string {
  if (mode === 'rise_sweep') return 'Vocal rise';
  if (mode === 'wave_sweep') return 'Vocal / music swap';
  if (mode === 'melt_sweep') return 'Vocal melt';
  if (mode === 'dissolve_sweep') return 'Vocal lift';
  return MIX_FILTER_OPTIONS.find((o) => o.id === mode)?.label ?? 'None';
}

function samplePoints(evaluator: (p: number) => number, anchors = [0, 0.35, 0.65, 1]): MixCurvePoint[] {
  return anchors.map((p) => ({
    p,
    v: Math.round(Math.max(0, Math.min(1, evaluator(p))) * 100) / 100,
  }));
}

function layerColor(layer: CurveLayer): string {
  if (layer === 'volume') return '#E4F0CC';
  if (layer === 'eq') return '#E8C48B';
  return '#9CC5E8';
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
const SVG_HEIGHT = 198;
const WAVE_HALF_H = 26;

// Vertical bands matching the stacked Spotify-style waveform editor
const BAND_MAP: Record<CurveLayer, Record<CurveSide, { topY: number; bandH: number }>> = {
  volume: {
    out: { topY: 26, bandH: 48 },
    in: { topY: 118, bandH: 48 },
  },
  eq: {
    out: { topY: 48, bandH: 30 },
    in: { topY: 132, bandH: 30 },
  },
  filter: {
    out: { topY: 32, bandH: 42 },
    in: { topY: 122, bandH: 42 },
  },
};

function mapY(norm: number, layer: CurveLayer, side: CurveSide): number {
  const { topY, bandH } = BAND_MAP[layer][side];
  return topY + (1 - Math.max(0, Math.min(1, norm))) * bandH;
}

function unmapY(y: number, layer: CurveLayer, side: CurveSide): number {
  const { topY, bandH } = BAND_MAP[layer][side];
  return Math.max(0, Math.min(1, 1 - (y - topY) / bandH));
}

export function MixTransitionPanel({
  fromTrack,
  toTrack,
  fromMeta,
  toMeta,
  transition,
  monochromeArtwork,
  instancePreset = 'auto',
  audioQuality = 'balanced',
  isOffline = false,
  onChange,
  onApplyToAll,
  onUpdateTrackMeta,
  onClose,
}: MixTransitionPanelProps) {
  const [editingMetaFor, setEditingMetaFor] = useState<'from' | 'to' | null>(null);
  const [openMenu, setOpenMenu] = useState<CurveLayer | null>(null);
  const [activeCurveEdit, setActiveCurveEdit] = useState<CurveLayer | null>(null);

  const [bufA, setBufA] = useState<AudioBuffer | null>(() => getCachedBuffer(fromTrack.id));
  const [bufB, setBufB] = useState<AudioBuffer | null>(() => getCachedBuffer(toTrack.id));
  const [loadingAudio, setLoadingAudio] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [previewPlaying, setPreviewPlaying] = useState(false);
  const [playheadFrac, setPlayheadFrac] = useState(0);

  // Smooth local drag offsets while pointer is down so dragging never lags or sticks
  const [dragPreview, setDragPreview] = useState<{ outOffsetSec?: number; inOffsetSec?: number } | null>(null);
  const dragRef = useRef<{
    track: 'from' | 'to';
    pointerId: number;
    startX: number;
    origOffset: number;
  } | null>(null);

  const dotDragRef = useRef<{
    layer: CurveLayer;
    side: CurveSide;
    index: number;
    pointerId: number;
    startClientX: number;
    startClientY: number;
    moved: boolean;
  } | null>(null);

  const svgRef = useRef<SVGSVGElement | null>(null);
  const controlsAreaRef = useRef<HTMLDivElement | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const activePreviewRef = useRef<ActivePreviewNodes | null>(null);
  const rafRef = useRef<number | null>(null);
  const unmountedRef = useRef(false);

  const resolved = useMemo(
    () => resolveMixTransition(transition, fromMeta, toMeta),
    [transition, fromMeta, toMeta]
  );

  const displayOutOffset = dragPreview?.outOffsetSec ?? resolved.outOffsetSec;
  const displayInOffset = dragPreview?.inOffsetSec ?? resolved.inOffsetSec;

  // Sync cached buffers when switching track pair
  useEffect(() => {
    setBufA(getCachedBuffer(fromTrack.id));
    setBufB(getCachedBuffer(toTrack.id));
    setPreviewError(null);
    setPlayheadFrac(0);
    setDragPreview(null);
    setOpenMenu(null);
  }, [fromTrack.id, toTrack.id]);

  // Close floating dropdown menus on outside click
  useEffect(() => {
    if (!openMenu) return;
    const handleOutside = (e: PointerEvent) => {
      if (controlsAreaRef.current && !controlsAreaRef.current.contains(e.target as Node)) {
        setOpenMenu(null);
      }
    };
    window.addEventListener('pointerdown', handleOutside);
    return () => window.removeEventListener('pointerdown', handleOutside);
  }, [openMenu]);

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
      DECODED_BUFFER_CACHE.clear();
      if (audioCtxRef.current && audioCtxRef.current.state !== 'closed') {
        void audioCtxRef.current.close().catch(() => {});
        audioCtxRef.current = null;
      }
    };
  }, [stopPreview]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (openMenu) {
          setOpenMenu(null);
          return;
        }
        stopPreview(false);
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose, openMenu, stopPreview]);

  // Helper to commit edits while preserving all custom points & settings
  const updateCustom = useCallback(
    (patch: Partial<MixTransition>) => {
      const nextEqMode = patch.eqMode ?? resolved.eqMode;
      const nextFilterMode = patch.filterMode ?? resolved.filterMode;
      onChange({
        ...transition,
        preset: patch.preset ?? (transition.preset === 'auto' ? 'custom' : transition.preset),
        durationSec: patch.durationSec ?? resolved.durationSec,
        bars: patch.bars !== undefined ? patch.bars : transition.bars,
        curve: patch.curve ?? resolved.curve,
        volumeMode: patch.volumeMode ?? resolved.volumeMode,
        eqMode: nextEqMode,
        filterMode: nextFilterMode,
        volumeOutPoints:
          patch.volumeOutPoints !== undefined ? patch.volumeOutPoints : transition.volumeOutPoints,
        volumeInPoints:
          patch.volumeInPoints !== undefined ? patch.volumeInPoints : transition.volumeInPoints,
        eqOutPoints: patch.eqOutPoints !== undefined ? patch.eqOutPoints : transition.eqOutPoints,
        eqInPoints: patch.eqInPoints !== undefined ? patch.eqInPoints : transition.eqInPoints,
        filterOutPoints:
          patch.filterOutPoints !== undefined ? patch.filterOutPoints : transition.filterOutPoints,
        filterInPoints:
          patch.filterInPoints !== undefined ? patch.filterInPoints : transition.filterInPoints,
        beatmatch: patch.beatmatch !== undefined ? patch.beatmatch : resolved.beatmatch,
        outOffsetSec: patch.outOffsetSec ?? resolved.outOffsetSec,
        inOffsetSec: patch.inOffsetSec ?? resolved.inOffsetSec,
        eqSweep: nextEqMode !== 'none' || nextFilterMode !== 'none',
      });
    },
    [onChange, resolved, transition]
  );

  // Get or seed custom control points for a curve layer + side
  const getLayerPoints = useCallback(
    (layer: CurveLayer, side: CurveSide): MixCurvePoint[] => {
      if (layer === 'volume') {
        const existing = side === 'out' ? transition.volumeOutPoints : transition.volumeInPoints;
        if (existing && existing.length >= 2) return existing;
        return samplePoints((p) =>
          evalMixVolumeValue(p, side, resolved.volumeMode, resolved.curve, existing)
        );
      }
      if (layer === 'eq') {
        const existing = side === 'out' ? transition.eqOutPoints : transition.eqInPoints;
        if (existing && existing.length >= 2) return existing;
        const dir = side === 'out' ? 'outgoing' : 'incoming';
        return samplePoints((p) => evalMixEqNorm(p, dir, resolved.eqMode, existing));
      }
      const existing = side === 'out' ? transition.filterOutPoints : transition.filterInPoints;
      if (existing && existing.length >= 2) return existing;
      const dir = side === 'out' ? 'outgoing' : 'incoming';
      return samplePoints((p) => evalMixFilterNorm(p, dir, resolved.filterMode, existing));
    },
    [resolved, transition]
  );

  const commitLayerPoints = useCallback(
    (layer: CurveLayer, side: CurveSide, points: MixCurvePoint[], otherSidePoints?: MixCurvePoint[]) => {
      const sorted = [...points].sort((a, b) => a.p - b.p);
      if (layer === 'volume') {
        updateCustom({
          preset: 'custom',
          volumeMode: 'custom',
          volumeOutPoints: side === 'out' ? sorted : (otherSidePoints ?? getLayerPoints('volume', 'out')),
          volumeInPoints: side === 'in' ? sorted : (otherSidePoints ?? getLayerPoints('volume', 'in')),
        });
      } else if (layer === 'eq') {
        updateCustom({
          preset: 'custom',
          eqMode: 'custom',
          eqOutPoints: side === 'out' ? sorted : (otherSidePoints ?? getLayerPoints('eq', 'out')),
          eqInPoints: side === 'in' ? sorted : (otherSidePoints ?? getLayerPoints('eq', 'in')),
        });
      } else {
        updateCustom({
          preset: 'custom',
          filterMode: 'custom',
          filterOutPoints: side === 'out' ? sorted : (otherSidePoints ?? getLayerPoints('filter', 'out')),
          filterInPoints: side === 'in' ? sorted : (otherSidePoints ?? getLayerPoints('filter', 'in')),
        });
      }
    },
    [getLayerPoints, updateCustom]
  );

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

      const overlapSec = Math.max(1, resolved.durationSec);
      const outOffsetSec = Math.max(1, Math.min(a.duration - 0.5, resolved.outOffsetSec));
      const inOffsetSec = Math.max(0, Math.min(Math.max(0, b.duration - overlapSec - 1), resolved.inOffsetSec));

      const overlapStartInA = Math.max(0, a.duration - outOffsetSec);
      const preRollSec = Math.min(PRE_ROLL_SEC, overlapStartInA);
      const postRollSec = Math.min(POST_ROLL_SEC, Math.max(0.5, b.duration - inOffsetSec - overlapSec));
      const totalSec = preRollSec + overlapSec + postRollSec;

      const now = ctx.currentTime + 0.05;
      const overlapStartCtx = now + preRollSec;

      const master = ctx.createGain();
      master.gain.setValueAtTime(0.92, now);
      master.connect(ctx.destination);

      // Graph A: srcA -> lowA -> hpA -> lpA -> vocalCutA -> gainA -> master (clean vocal isolation + music-only vocal dip)
      const srcA = ctx.createBufferSource();
      srcA.buffer = a;
      const lowA = ctx.createBiquadFilter();
      lowA.type = 'lowshelf';
      lowA.frequency.setValueAtTime(220, now);
      lowA.gain.setValueAtTime(0, now);
      const hpA = ctx.createBiquadFilter();
      hpA.type = 'highpass';
      hpA.frequency.setValueAtTime(20, now);
      const lpA = ctx.createBiquadFilter();
      lpA.type = 'lowpass';
      lpA.frequency.setValueAtTime(20000, now);
      const vocalCutA = ctx.createBiquadFilter();
      vocalCutA.type = 'peaking';
      vocalCutA.frequency.setValueAtTime(1250, now);
      vocalCutA.Q.setValueAtTime(0.85, now);
      vocalCutA.gain.setValueAtTime(0, now);
      const gainA = ctx.createGain();
      gainA.gain.setValueAtTime(1, now);
      srcA.connect(lowA);
      lowA.connect(hpA);
      hpA.connect(lpA);
      lpA.connect(vocalCutA);
      vocalCutA.connect(gainA);
      gainA.connect(master);

      // Graph B: srcB -> lowB -> hpB -> lpB -> vocalCutB -> gainB -> master
      const srcB = ctx.createBufferSource();
      srcB.buffer = b;
      const lowB = ctx.createBiquadFilter();
      lowB.type = 'lowshelf';
      lowB.frequency.setValueAtTime(220, now);
      const hpB = ctx.createBiquadFilter();
      hpB.type = 'highpass';
      hpB.frequency.setValueAtTime(20, now);
      const lpB = ctx.createBiquadFilter();
      lpB.type = 'lowpass';
      lpB.frequency.setValueAtTime(20000, now);
      const vocalCutB = ctx.createBiquadFilter();
      vocalCutB.type = 'peaking';
      vocalCutB.frequency.setValueAtTime(1250, now);
      vocalCutB.Q.setValueAtTime(0.85, now);
      vocalCutB.gain.setValueAtTime(0, now);
      const gainB = ctx.createGain();
      gainB.gain.setValueAtTime(0, now);
      srcB.connect(lowB);
      lowB.connect(hpB);
      hpB.connect(lpB);
      lpB.connect(vocalCutB);
      vocalCutB.connect(gainB);
      gainB.connect(master);

      // Beatmatching playbackRate ramp on incoming track B
      const beatStartRatio = resolved.beatmatch ? resolved.beatmatchStartRatio : 1;
      if (beatStartRatio !== 1) {
        srcB.playbackRate.setValueAtTime(beatStartRatio, overlapStartCtx);
        srcB.playbackRate.linearRampToValueAtTime(1.0, overlapStartCtx + overlapSec);
      } else {
        srcB.playbackRate.setValueAtTime(1.0, now);
      }

      // Schedule volume / EQ / bipolar filter automation across 40 steps
      const steps = 40;
      const startVolOut = evalMixVolumeValue(
        0,
        'out',
        resolved.volumeMode,
        resolved.curve,
        resolved.volumeOutPoints
      );
      const startVolIn = evalMixVolumeValue(
        0,
        'in',
        resolved.volumeMode,
        resolved.curve,
        resolved.volumeInPoints
      );
      gainA.gain.setValueAtTime(startVolOut, overlapStartCtx);
      gainB.gain.setValueAtTime(startVolIn, overlapStartCtx);
      lowB.gain.setValueAtTime(
        evalMixEqGainDb(0, 'incoming', resolved.eqMode, resolved.eqInPoints),
        overlapStartCtx
      );

      for (let i = 0; i <= steps; i++) {
        const p = i / steps;
        const t = overlapStartCtx + p * overlapSec;
        const gOut = evalMixVolumeValue(
          p,
          'out',
          resolved.volumeMode,
          resolved.curve,
          resolved.volumeOutPoints
        );
        const gIn = evalMixVolumeValue(
          p,
          'in',
          resolved.volumeMode,
          resolved.curve,
          resolved.volumeInPoints
        );
        gainA.gain.linearRampToValueAtTime(Math.max(0, Math.min(1, gOut)), t);
        gainB.gain.linearRampToValueAtTime(Math.max(0, Math.min(1, gIn)), t);

        const eqOutDb = evalMixEqGainDb(p, 'outgoing', resolved.eqMode, resolved.eqOutPoints);
        const eqInDb = evalMixEqGainDb(p, 'incoming', resolved.eqMode, resolved.eqInPoints);
        lowA.gain.linearRampToValueAtTime(eqOutDb, t);
        lowB.gain.linearRampToValueAtTime(eqInDb, t);

        if (resolved.filterMode !== 'none') {
          const fOutNorm = evalMixFilterNorm(p, 'outgoing', resolved.filterMode, resolved.filterOutPoints);
          const fInNorm = evalMixFilterNorm(p, 'incoming', resolved.filterMode, resolved.filterInPoints);
          const outT = fOutNorm > 0.52 ? (fOutNorm - 0.5) / 0.5 : 0;
          const inT = fInNorm > 0.52 ? (fInNorm - 0.5) / 0.5 : 0;
          // Above 0.5: narrow HP+LP passband isolates vocal presence while cutting bass & highs
          hpA.frequency.linearRampToValueAtTime(outT > 0 ? 220 + outT * 240 : 20, t);
          lpA.frequency.linearRampToValueAtTime(outT > 0 ? 4800 - outT * 1500 : 20000, t);
          hpB.frequency.linearRampToValueAtTime(inT > 0 ? 220 + inT * 240 : 20, t);
          lpB.frequency.linearRampToValueAtTime(inT > 0 ? 4800 - inT * 1500 : 20000, t);
          // Below 0.5: peaking mid-cut dips vocal band leaving backing music intact
          const mapOut = mixFilterNormToBiquad(fOutNorm);
          const mapIn = mixFilterNormToBiquad(fInNorm);
          vocalCutA.gain.linearRampToValueAtTime(mapOut.type === 'peaking' ? mapOut.gainDb : 0, t);
          vocalCutB.gain.linearRampToValueAtTime(mapIn.type === 'peaking' ? mapIn.gainDb : 0, t);
        }
      }

      if (resolved.filterMode !== 'none') {
        const fIn0Norm = evalMixFilterNorm(0, 'incoming', resolved.filterMode, resolved.filterInPoints);
        const fIn0 = mixFilterNormToBiquad(fIn0Norm);
        const in0T = fIn0Norm > 0.52 ? (fIn0Norm - 0.5) / 0.5 : 0;
        hpB.frequency.setValueAtTime(in0T > 0 ? 220 + in0T * 240 : 20, overlapStartCtx);
        lpB.frequency.setValueAtTime(in0T > 0 ? 4800 - in0T * 1500 : 20000, overlapStartCtx);
        vocalCutB.gain.setValueAtTime(fIn0.type === 'peaking' ? fIn0.gainDb : 0, overlapStartCtx);
      }

      const startPosA = Math.max(0, overlapStartInA - preRollSec);
      srcA.start(now, startPosA, preRollSec + overlapSec + 0.05);
      const avgRatio = (beatStartRatio + 1) * 0.5;
      const bReadDuration = overlapSec * avgRatio + postRollSec + 0.25;
      srcB.start(overlapStartCtx, inOffsetSec, bReadDuration);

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

  const handleSelectPreset = (presetId: MixPresetId) => {
    stopPreview(true);
    setOpenMenu(null);
    const meta = getPresetMeta(presetId);
    setActiveCurveEdit(presetId === 'custom' ? 'volume' : null);
    const keepDuration = resolved.durationSec || meta.defaultDuration;
    onChange({
      preset: presetId,
      durationSec: keepDuration,
      bars: transition.bars,
      curve: meta.defaultCurve,
      volumeMode: meta.defaultVolumeMode ?? 'overlap',
      eqSweep: meta.defaultEqSweep,
      eqMode: meta.defaultEqMode,
      filterMode: meta.defaultFilterMode,
      beatmatch: resolved.beatmatch,
      outOffsetSec: keepDuration,
      inOffsetSec: resolved.inOffsetSec,
    });
  };

  const handleSelectVolumeMode = (mode: MixVolumeMode) => {
    stopPreview(true);
    setOpenMenu(null);
    if (mode === 'custom') {
      const outPts = transition.volumeOutPoints?.length
        ? transition.volumeOutPoints
        : getLayerPoints('volume', 'out');
      const inPts = transition.volumeInPoints?.length
        ? transition.volumeInPoints
        : getLayerPoints('volume', 'in');
      setActiveCurveEdit('volume');
      updateCustom({
        preset: 'custom',
        volumeMode: 'custom',
        volumeOutPoints: outPts,
        volumeInPoints: inPts,
      });
      return;
    }
    const mappedCurve =
      mode === 'crossfade' ? 'linear' : mode === 'smooth_crossfade' ? 'equal_power' : resolved.curve;
    if (activeCurveEdit === 'volume') setActiveCurveEdit(null);
    updateCustom({
      preset: 'custom',
      volumeMode: mode,
      curve: mappedCurve,
      volumeOutPoints: undefined,
      volumeInPoints: undefined,
    });
  };

  const handleSelectEqMode = (mode: MixEqMode) => {
    stopPreview(true);
    setOpenMenu(null);
    if (mode === 'custom') {
      const outPts = transition.eqOutPoints?.length ? transition.eqOutPoints : getLayerPoints('eq', 'out');
      const inPts = transition.eqInPoints?.length ? transition.eqInPoints : getLayerPoints('eq', 'in');
      setActiveCurveEdit('eq');
      updateCustom({
        preset: 'custom',
        eqMode: 'custom',
        eqOutPoints: outPts,
        eqInPoints: inPts,
      });
      return;
    }
    if (activeCurveEdit === 'eq') setActiveCurveEdit(null);
    updateCustom({
      preset: 'custom',
      eqMode: mode,
      eqOutPoints: undefined,
      eqInPoints: undefined,
    });
  };

  const handleSelectFilterMode = (mode: MixFilterMode) => {
    stopPreview(true);
    setOpenMenu(null);
    if (mode === 'custom') {
      const outPts = transition.filterOutPoints?.length
        ? transition.filterOutPoints
        : getLayerPoints('filter', 'out');
      const inPts = transition.filterInPoints?.length
        ? transition.filterInPoints
        : getLayerPoints('filter', 'in');
      setActiveCurveEdit('filter');
      updateCustom({
        preset: 'custom',
        filterMode: 'custom',
        filterOutPoints: outPts,
        filterInPoints: inPts,
      });
      return;
    }
    if (activeCurveEdit === 'filter') setActiveCurveEdit(null);
    updateCustom({
      preset: 'custom',
      filterMode: mode,
      filterOutPoints: undefined,
      filterInPoints: undefined,
    });
  };

  // Clickable 4 / 8 / 16 bars pill — adjusts the real transition period while keeping the current preset
  const handleCycleBars = () => {
    stopPreview(true);
    const refBpm = fromMeta?.bpm || toMeta?.bpm;
    const { bars, durationSec } = cycleBarLength(
      resolved.durationSec || 8,
      refBpm,
      transition.bars
    );
    updateCustom({
      preset: transition.preset,
      bars,
      durationSec,
      outOffsetSec: durationSec,
    });
  };

  // Smooth horizontal track drag (unlocked [1..maxTrackAOffset] and [0..maxTrackBOffset])
  const effectiveDurationSec = Math.max(1, resolved.durationSec || 4);
  const pxPerSec = OVERLAP_BOX_WIDTH / effectiveDurationSec;
  const rawDurA = bufA?.duration || fromTrack.durationSeconds || 180;
  const rawDurB = bufB?.duration || toTrack.durationSeconds || 180;
  const maxTrackAOffset = Math.max(24, Math.min(90, rawDurA - 2));
  const maxTrackBOffset = Math.max(0, Math.min(90, rawDurB - effectiveDurationSec - 2));

  const startWaveformDrag = (track: 'from' | 'to', e: ReactPointerEvent<HTMLDivElement>) => {
    if (dotDragRef.current) return;
    e.preventDefault();
    e.stopPropagation();
    stopPreview(true);
    setOpenMenu(null);
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // ignore
    }
    const origOffset = track === 'from' ? displayOutOffset : displayInOffset;
    dragRef.current = {
      track,
      pointerId: e.pointerId,
      startX: e.clientX,
      origOffset,
    };
  };

  const moveWaveformDrag = (track: 'from' | 'to', e: ReactPointerEvent<HTMLDivElement>) => {
    const active = dragRef.current;
    if (!active || active.track !== track || active.pointerId !== e.pointerId) return;
    const dx = e.clientX - active.startX;
    // Scale drag delta by rendered SVG pixel width for accurate 1:1 tracking on mobile/desktop
    const renderedWidth = svgRef.current?.getBoundingClientRect().width || TOTAL_SVG_W;
    const svgDx = (dx / renderedWidth) * TOTAL_SVG_W;
    const deltaSec = svgDx / pxPerSec;

    if (track === 'from') {
      const nextOut = Math.round(Math.max(1, Math.min(maxTrackAOffset, active.origOffset + deltaSec)) * 10) / 10;
      setDragPreview({ outOffsetSec: nextOut });
    } else {
      const nextIn = Math.round(Math.max(0, Math.min(maxTrackBOffset, active.origOffset - deltaSec)) * 10) / 10;
      setDragPreview({ inOffsetSec: nextIn });
    }
  };

  const endWaveformDrag = (e: ReactPointerEvent<HTMLDivElement>) => {
    const active = dragRef.current;
    if (!active || active.pointerId !== e.pointerId) return;
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // ignore
    }
    const committed = dragPreview;
    dragRef.current = null;
    setDragPreview(null);
    if (committed?.outOffsetSec !== undefined) {
      updateCustom({ outOffsetSec: committed.outOffsetSec });
    } else if (committed?.inOffsetSec !== undefined) {
      updateCustom({ inOffsetSec: committed.inOffsetSec });
    }
  };

  // Convert client pointer position to SVG coordinate space
  const clientToSvg = (clientX: number, clientY: number): { x: number; y: number } => {
    const rect = svgRef.current?.getBoundingClientRect();
    if (!rect || rect.width === 0 || rect.height === 0) return { x: BLEED_WIDTH, y: SVG_HEIGHT / 2 };
    return {
      x: ((clientX - rect.left) / rect.width) * TOTAL_SVG_W,
      y: ((clientY - rect.top) / rect.height) * SVG_HEIGHT,
    };
  };

  // Dot drag vs tap-to-remove handlers for custom Volume / EQ / Filter curve editing
  const startDotDrag = (
    layer: CurveLayer,
    side: CurveSide,
    index: number,
    e: ReactPointerEvent<SVGCircleElement>
  ) => {
    e.preventDefault();
    e.stopPropagation();
    stopPreview(true);
    setOpenMenu(null);
    setActiveCurveEdit(layer);
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // ignore
    }
    dotDragRef.current = {
      layer,
      side,
      index,
      pointerId: e.pointerId,
      startClientX: e.clientX,
      startClientY: e.clientY,
      moved: false,
    };
  };

  const moveDotDrag = (e: ReactPointerEvent<SVGSVGElement>) => {
    const d = dotDragRef.current;
    if (!d || d.pointerId !== e.pointerId) return;
    if (!d.moved) {
      const dist = Math.hypot(e.clientX - d.startClientX, e.clientY - d.startClientY);
      if (dist < 5) return;
      d.moved = true;
    }
    e.preventDefault();
    const { x, y } = clientToSvg(e.clientX, e.clientY);
    const p = Math.round(Math.max(0, Math.min(1, (x - BLEED_WIDTH) / OVERLAP_BOX_WIDTH)) * 100) / 100;
    const v = Math.round(unmapY(y, d.layer, d.side) * 100) / 100;
    const pts = [...getLayerPoints(d.layer, d.side)];
    if (!pts[d.index]) return;
    pts[d.index] = { p, v };
    commitLayerPoints(d.layer, d.side, pts);
  };

  const endDotDrag = (e: ReactPointerEvent<SVGSVGElement>) => {
    const d = dotDragRef.current;
    if (!d || d.pointerId !== e.pointerId) return;
    dotDragRef.current = null;
    // Touching / tapping a dot without dragging removes it (keep at least 2 points)
    if (!d.moved) {
      const pts = getLayerPoints(d.layer, d.side);
      if (pts.length > 2) {
        const next = pts.filter((_, i) => i !== d.index);
        commitLayerPoints(d.layer, d.side, next);
      }
    }
  };

  // Clicking directly on a curve line adds a draggable dot and enables custom editing
  const handleAddDotOnLine = (
    layer: CurveLayer,
    side: CurveSide,
    e: ReactMouseEvent<SVGPathElement>
  ) => {
    e.preventDefault();
    e.stopPropagation();
    stopPreview(true);
    setOpenMenu(null);
    setActiveCurveEdit(layer);
    const { x, y } = clientToSvg(e.clientX, e.clientY);
    const p = Math.round(Math.max(0.02, Math.min(0.98, (x - BLEED_WIDTH) / OVERLAP_BOX_WIDTH)) * 100) / 100;
    const v = Math.round(unmapY(y, layer, side) * 100) / 100;
    const pts = [...getLayerPoints(layer, side), { p, v }];
    commitLayerPoints(layer, side, pts);
  };

  // Extract visible multi-band waveforms across [BLEED_LEFT + OVERLAP + BLEED_RIGHT]
  const visibleWindowSec = (TOTAL_SVG_W / OVERLAP_BOX_WIDTH) * effectiveDurationSec;
  const bleedSec = (BLEED_WIDTH / OVERLAP_BOX_WIDTH) * effectiveDurationSec;

  const waveA = useMemo<WaveformBands | null>(() => {
    if (!bufA) return null;
    const overlapStartA = Math.max(0, bufA.duration - displayOutOffset);
    const sliceStart = Math.max(0, overlapStartA - bleedSec);
    return extractWaveformBands(bufA, sliceStart, visibleWindowSec, 118);
  }, [bleedSec, bufA, displayOutOffset, visibleWindowSec]);

  const waveB = useMemo<WaveformBands | null>(() => {
    if (!bufB) return null;
    const sliceStart = Math.max(0, displayInOffset - bleedSec);
    return extractWaveformBands(bufB, sliceStart, visibleWindowSec, 118);
  }, [bleedSec, bufB, displayInOffset, visibleWindowSec]);

  // SVG paths for Volume (Cyan), EQ (Yellow), Filter (Magenta) curves
  const overlayPaths = useMemo(() => {
    const steps = 48;
    const topVol: string[] = [];
    const botVol: string[] = [];
    const topEq: string[] = [];
    const botEq: string[] = [];
    const topFilt: string[] = [];
    const botFilt: string[] = [];

    const xStart = BLEED_WIDTH;
    const w = OVERLAP_BOX_WIDTH;

    for (let i = 0; i <= steps; i++) {
      const p = i / steps;
      const x = xStart + p * w;
      const vOut = evalMixVolumeValue(
        p,
        'out',
        resolved.volumeMode,
        resolved.curve,
        resolved.volumeOutPoints
      );
      const vIn = evalMixVolumeValue(
        p,
        'in',
        resolved.volumeMode,
        resolved.curve,
        resolved.volumeInPoints
      );
      topVol.push(`${i === 0 ? 'M' : 'L'} ${x.toFixed(1)} ${mapY(vOut, 'volume', 'out').toFixed(1)}`);
      botVol.push(`${i === 0 ? 'M' : 'L'} ${x.toFixed(1)} ${mapY(vIn, 'volume', 'in').toFixed(1)}`);

      const eqOut = evalMixEqNorm(p, 'outgoing', resolved.eqMode, resolved.eqOutPoints);
      const eqIn = evalMixEqNorm(p, 'incoming', resolved.eqMode, resolved.eqInPoints);
      topEq.push(`${i === 0 ? 'M' : 'L'} ${x.toFixed(1)} ${mapY(eqOut, 'eq', 'out').toFixed(1)}`);
      botEq.push(`${i === 0 ? 'M' : 'L'} ${x.toFixed(1)} ${mapY(eqIn, 'eq', 'in').toFixed(1)}`);

      if (resolved.filterMode !== 'none') {
        const fOut = evalMixFilterNorm(p, 'outgoing', resolved.filterMode, resolved.filterOutPoints);
        const fIn = evalMixFilterNorm(p, 'incoming', resolved.filterMode, resolved.filterInPoints);
        topFilt.push(`${i === 0 ? 'M' : 'L'} ${x.toFixed(1)} ${mapY(fOut, 'filter', 'out').toFixed(1)}`);
        botFilt.push(`${i === 0 ? 'M' : 'L'} ${x.toFixed(1)} ${mapY(fIn, 'filter', 'in').toFixed(1)}`);
      }
    }

    const botVolBracket = `M ${(xStart + 2).toFixed(1)} ${mapY(1, 'volume', 'in').toFixed(1)} L ${(xStart + 2).toFixed(1)} ${mapY(0, 'volume', 'in').toFixed(1)}`;
    const topVolBracket =
      resolved.volumeMode === 'overlap' || resolved.volumeMode === 'dissolve_curve'
        ? `M ${(xStart + w - 1).toFixed(1)} ${mapY(1, 'volume', 'out').toFixed(1)} L ${(xStart + w - 1).toFixed(1)} ${mapY(0, 'volume', 'out').toFixed(1)}`
        : null;

    return {
      topVol: topVol.join(' '),
      botVol: botVol.join(' '),
      botVolBracket,
      topVolBracket,
      topEq: topEq.join(' '),
      botEq: botEq.join(' '),
      topFilt: topFilt.length ? topFilt.join(' ') : null,
      botFilt: botFilt.length ? botFilt.join(' ') : null,
    };
  }, [resolved]);

  // Which curve layer currently shows interactive draggable dots
  const editableLayer: CurveLayer | null = useMemo(() => {
    if (activeCurveEdit) return activeCurveEdit;
    if (resolved.volumeMode === 'custom') return 'volume';
    if (resolved.eqMode === 'custom') return 'eq';
    if (resolved.filterMode === 'custom') return 'filter';
    return null;
  }, [activeCurveEdit, resolved.eqMode, resolved.filterMode, resolved.volumeMode]);

  // Beat grid lines matching BPM or explicit 4 / 8 / 16 bars
  const gridLinePositions = useMemo(() => {
    const refBpm = fromMeta?.bpm || toMeta?.bpm || 0;
    const totalBeats = transition.bars
      ? transition.bars * 4
      : refBpm >= 55 && refBpm <= 220
        ? Math.max(8, Math.min(64, Math.round((effectiveDurationSec * refBpm) / 60)))
        : 16;
    const lines: Array<{ x: number; isBar: boolean }> = [];
    for (let i = 0; i <= totalBeats; i++) {
      lines.push({
        x: BLEED_WIDTH + (i / totalBeats) * OVERLAP_BOX_WIDTH,
        isBar: i % 4 === 0,
      });
    }
    return lines;
  }, [effectiveDurationSec, fromMeta?.bpm, toMeta?.bpm, transition.bars]);

  const barsLabel = useMemo(
    () => formatBarsLabel(resolved.durationSec, fromMeta?.bpm || toMeta?.bpm, transition.bars),
    [fromMeta?.bpm, resolved.durationSec, toMeta?.bpm, transition.bars]
  );

  const renderWaveformBars = (
    bands: WaveformBands | null,
    centerY: number,
    clipSide: 'out' | 'in',
    offsetSec: number
  ) => {
    if (!bands) {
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

          const lowH = Math.max(1.5, lv * WAVE_HALF_H * 0.96);
          const midH = Math.max(1, mv * WAVE_HALF_H * 0.72);
          const hiH = Math.max(0.8, hv * WAVE_HALF_H * 0.36);

          return (
            <g key={i} opacity={baseAlpha}>
              <rect x={x} y={centerY - lowH} width={barW} height={lowH * 2} rx={0.7} fill="#4A554E" />
              <rect x={x} y={centerY - midH} width={barW} height={midH * 2} rx={0.7} fill="#9BA69B" />
              {inWindow && (
                <rect x={x} y={centerY - hiH} width={barW} height={hiH * 2} rx={0.5} fill="#E4F0CC" />
              )}
            </g>
          );
        })}
      </g>
    );
  };

  const renderTrackRow = (track: Track, meta: TrackMixMeta | null | undefined, which: 'from' | 'to') => (
    <div className="flex items-center justify-between gap-3 px-5">
      <div className="flex items-center gap-2.5 min-w-0 flex-1">
        <span className="font-mono text-[10px] tracking-wide text-zinc-500 w-7 shrink-0">
          {which === 'from' ? 'OUT' : 'IN'}
        </span>
        <ArtworkImage
          src={track.thumbnail}
          trackId={track.id}
          alt={track.title}
          className="w-8 h-8 rounded-md shrink-0"
          monochrome={monochromeArtwork}
        />
        <div className="min-w-0 flex items-baseline gap-1.5 truncate">
          <span className="text-xs font-medium text-white truncate">{track.title}</span>
          <span aria-hidden="true" className="text-zinc-600 text-[11px] shrink-0">
            ·
          </span>
          <span className="text-[11px] text-zinc-400 truncate">{track.artist}</span>
        </div>
      </div>

      <button
        type="button"
        onClick={() => setEditingMetaFor((cur) => (cur === which ? null : which))}
        title="Click to edit BPM & musical key"
        className="flex items-center gap-2 shrink-0 cursor-pointer group px-2 py-1 rounded-md hover:bg-white/[0.06] transition-colors"
      >
        <span className="font-mono text-[11px] text-zinc-300 group-hover:text-white tabular-nums transition-colors">
          {meta?.bpm ? `${meta.bpm} BPM` : '— BPM'}
        </span>
        <span aria-hidden="true" className="text-zinc-600 text-[11px]">
          ·
        </span>
        <span
          className={`font-mono text-[11px] font-semibold tabular-nums transition-colors ${
            meta?.camelot
              ? 'text-[#E4F0CC]'
              : 'text-zinc-500 group-hover:text-zinc-300'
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
      <div className="mx-5 px-3 py-2 rounded-lg bg-[#161616] border border-white/[0.08] flex flex-wrap items-center justify-between gap-2">
        <span className="text-[11px] text-zinc-400 truncate">
          {which === 'from' ? 'Outgoing' : 'Incoming'} tempo &amp; key
        </span>
        <div className="flex items-center gap-2 shrink-0">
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
            className="w-16 h-7 px-2 rounded-md bg-black/60 border border-white/[0.1] text-[11px] font-mono tabular-nums text-white placeholder:text-zinc-500 focus:outline-none focus:border-[#E4F0CC]"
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
            className="h-7 px-2 rounded-md bg-black/60 border border-white/[0.1] text-[11px] text-white focus:outline-none focus:border-[#E4F0CC]"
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

  const renderDotsForLayer = (layer: CurveLayer) => {
    const color = layerColor(layer);
    const outPts = getLayerPoints(layer, 'out');
    const inPts = getLayerPoints(layer, 'in');
    return (
      <g>
        {outPts.map((pt, idx) => (
          <circle
            key={`${layer}-out-${idx}`}
            cx={BLEED_WIDTH + pt.p * OVERLAP_BOX_WIDTH}
            cy={mapY(pt.v, layer, 'out')}
            r={5.5}
            fill={color}
            stroke="#111111"
            strokeWidth={2}
            className="cursor-move pointer-events-auto"
            onPointerDown={(e) => startDotDrag(layer, 'out', idx, e)}
            onContextMenu={(e) => e.preventDefault()}
          />
        ))}
        {inPts.map((pt, idx) => (
          <circle
            key={`${layer}-in-${idx}`}
            cx={BLEED_WIDTH + pt.p * OVERLAP_BOX_WIDTH}
            cy={mapY(pt.v, layer, 'in')}
            r={5.5}
            fill={color}
            stroke="#111111"
            strokeWidth={2}
            className="cursor-move pointer-events-auto"
            onPointerDown={(e) => startDotDrag(layer, 'in', idx, e)}
            onContextMenu={(e) => e.preventDefault()}
          />
        ))}
      </g>
    );
  };

  const playheadX = BLEED_WIDTH + playheadFrac * OVERLAP_BOX_WIDTH;
  const activePresetId = transition.preset;
  const hasBothBpms = Boolean(fromMeta?.bpm && toMeta?.bpm && fromMeta.bpm > 40 && toMeta.bpm > 40);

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
        className="w-full max-w-[760px] rounded-2xl bg-[#0E0E0E] border border-white/[0.09] shadow-2xl flex flex-col max-h-[92vh] overflow-y-auto no-scrollbar overflow-x-hidden"
      >
        {/* Studio Header */}
        <div className="flex items-center justify-between gap-4 px-5 py-4 border-b border-white/[0.07]">
          <div className="min-w-0">
            <h2 className="text-sm font-semibold text-white tracking-tight">Transition Editor</h2>
            <p className="text-[11px] text-zinc-400 truncate mt-0.5">
              {fromTrack.title}
              <span aria-hidden="true" className="mx-1.5 text-zinc-600">→</span>
              {toTrack.title}
            </p>
          </div>
          <button
            type="button"
            onClick={() => {
              stopPreview(false);
              onClose();
            }}
            aria-label="Close transition editor"
            className="w-8 h-8 rounded-lg flex items-center justify-center text-zinc-400 hover:text-white hover:bg-white/[0.07] transition-colors cursor-pointer shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Dual-Deck Timeline Section */}
        <div className="flex flex-col gap-2.5 py-4">
          {renderTrackRow(fromTrack, fromMeta, 'from')}
          {editingMetaFor === 'from' && renderInlineMetaEditor('from')}

          {/* Stacked Draggable Waveform Overlap Deck */}
          <div className="relative w-full h-[200px] select-none overflow-hidden bg-[#141414] border-y border-white/[0.06]">
            {/* Highlighted Overlap Window */}
            <div
              className="absolute inset-y-0 bg-white/[0.03] border-x border-white/[0.09] pointer-events-none"
              style={{
                left: `${(BLEED_WIDTH / TOTAL_SVG_W) * 100}%`,
                width: `${(OVERLAP_BOX_WIDTH / TOTAL_SVG_W) * 100}%`,
              }}
            />

            {/* Transparent drag hit-zone: Upper track (Track A outro offset) */}
            <div
              role="slider"
              tabIndex={0}
              aria-label="Drag outgoing track position"
              aria-valuemin={1}
              aria-valuemax={Math.round(maxTrackAOffset)}
              aria-valuenow={Math.round(displayOutOffset)}
              onPointerDown={(e) => startWaveformDrag('from', e)}
              onPointerMove={(e) => moveWaveformDrag('from', e)}
              onPointerUp={endWaveformDrag}
              onPointerCancel={endWaveformDrag}
              className="absolute inset-x-0 top-0 h-[96px] cursor-grab active:cursor-grabbing touch-none z-[1]"
            />

            {/* Transparent drag hit-zone: Lower track (Track B intro offset) */}
            <div
              role="slider"
              tabIndex={0}
              aria-label="Drag incoming track position"
              aria-valuemin={0}
              aria-valuemax={Math.round(maxTrackBOffset)}
              aria-valuenow={Math.round(displayInOffset)}
              onPointerDown={(e) => startWaveformDrag('to', e)}
              onPointerMove={(e) => moveWaveformDrag('to', e)}
              onPointerUp={endWaveformDrag}
              onPointerCancel={endWaveformDrag}
              className="absolute inset-x-0 top-[104px] h-[96px] cursor-grab active:cursor-grabbing touch-none z-[1]"
            />

            {/* SVG: beat grid + multi-band waveforms + interactive curves + dots + playhead */}
            <svg
              ref={svgRef}
              viewBox={`0 0 ${TOTAL_SVG_W} ${SVG_HEIGHT}`}
              className="absolute inset-0 w-full h-full pointer-events-none z-[2] touch-none"
              preserveAspectRatio="none"
              onPointerMove={moveDotDrag}
              onPointerUp={endDotDrag}
              onPointerCancel={endDotDrag}
            >
              {/* Horizontal deck separator */}
              <line x1="0" y1="100" x2={TOTAL_SVG_W} y2="100" stroke="rgba(255,255,255,0.06)" strokeWidth="1" />

              {/* Vertical beat/bar grid lines */}
              {gridLinePositions.map((line, i) => (
                <line
                  key={i}
                  x1={line.x}
                  y1={0}
                  x2={line.x}
                  y2={SVG_HEIGHT}
                  stroke={line.isBar ? 'rgba(255,255,255,0.11)' : 'rgba(255,255,255,0.04)'}
                  strokeWidth={line.isBar ? 1 : 0.75}
                />
              ))}

              {/* Track A Multi-band Waveform (top) */}
              {renderWaveformBars(waveA, 52, 'out', displayOutOffset)}

              {/* Track B Multi-band Waveform (bottom) */}
              {renderWaveformBars(waveB, 148, 'in', displayInOffset)}

              {/* Sage Volume Curves */}
              <path d={overlayPaths.topVol} fill="none" stroke="#E4F0CC" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
              <path d={overlayPaths.botVol} fill="none" stroke="#E4F0CC" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
              <path d={overlayPaths.botVolBracket} fill="none" stroke="#E4F0CC" strokeWidth="1.4" opacity="0.55" />
              {overlayPaths.topVolBracket && (
                <path d={overlayPaths.topVolBracket} fill="none" stroke="#E4F0CC" strokeWidth="1.4" opacity="0.55" />
              )}
              <path
                d={overlayPaths.topVol}
                fill="none"
                stroke="transparent"
                strokeWidth="12"
                className="pointer-events-auto cursor-crosshair"
                onClick={(e) => handleAddDotOnLine('volume', 'out', e)}
              />
              <path
                d={overlayPaths.botVol}
                fill="none"
                stroke="transparent"
                strokeWidth="12"
                className="pointer-events-auto cursor-crosshair"
                onClick={(e) => handleAddDotOnLine('volume', 'in', e)}
              />

              {/* Warm Sand EQ Curves */}
              {resolved.eqMode !== 'none' && (
                <>
                  <path d={overlayPaths.topEq} fill="none" stroke="#E8C48B" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" />
                  <path d={overlayPaths.botEq} fill="none" stroke="#E8C48B" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" />
                  <path
                    d={overlayPaths.topEq}
                    fill="none"
                    stroke="transparent"
                    strokeWidth="12"
                    className="pointer-events-auto cursor-crosshair"
                    onClick={(e) => handleAddDotOnLine('eq', 'out', e)}
                  />
                  <path
                    d={overlayPaths.botEq}
                    fill="none"
                    stroke="transparent"
                    strokeWidth="12"
                    className="pointer-events-auto cursor-crosshair"
                    onClick={(e) => handleAddDotOnLine('eq', 'in', e)}
                  />
                </>
              )}

              {/* Soft Ice Filter Curves */}
              {overlayPaths.topFilt && overlayPaths.botFilt && (
                <>
                  <path d={overlayPaths.topFilt} fill="none" stroke="#9CC5E8" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
                  <path d={overlayPaths.botFilt} fill="none" stroke="#9CC5E8" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
                  <path
                    d={overlayPaths.topFilt}
                    fill="none"
                    stroke="transparent"
                    strokeWidth="12"
                    className="pointer-events-auto cursor-crosshair"
                    onClick={(e) => handleAddDotOnLine('filter', 'out', e)}
                  />
                  <path
                    d={overlayPaths.botFilt}
                    fill="none"
                    stroke="transparent"
                    strokeWidth="12"
                    className="pointer-events-auto cursor-crosshair"
                    onClick={(e) => handleAddDotOnLine('filter', 'in', e)}
                  />
                </>
              )}

              {/* Sage-Cream Vertical Playhead */}
              <line
                x1={Math.max(BLEED_WIDTH - 2, Math.min(BLEED_WIDTH + OVERLAP_BOX_WIDTH + 2, playheadX))}
                y1={0}
                x2={Math.max(BLEED_WIDTH - 2, Math.min(BLEED_WIDTH + OVERLAP_BOX_WIDTH + 2, playheadX))}
                y2={SVG_HEIGHT}
                stroke="#E4F0CC"
                strokeWidth="2"
                strokeLinecap="round"
              />

              {/* Draggable Custom Control Dots */}
              {editableLayer && renderDotsForLayer(editableLayer)}
            </svg>

            {/* Empty waveform subtle hint */}
            {!bufA && !bufB && !loadingAudio && !previewError && (
              <span className="pointer-events-none absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 px-3 py-1 rounded-md bg-[#0E0E0E]/85 text-[11px] text-zinc-400 whitespace-nowrap z-[3]">
                Press Preview to load waveforms
              </span>
            )}
          </div>

          {renderTrackRow(toTrack, toMeta, 'to')}
          {editingMetaFor === 'to' && renderInlineMetaEditor('to')}
        </div>

        {/* Preview Error Banner */}
        {previewError && (
          <p className="mx-5 -mt-1 mb-2 text-[11px] text-red-400 leading-snug">{previewError}</p>
        )}

        {/* Transport & Length Strip */}
        <div className="px-5 py-3 border-t border-white/[0.07] flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <button
              type="button"
              onClick={() => void handleTogglePreview()}
              aria-label={previewPlaying ? 'Pause transition preview' : 'Play transition preview'}
              className="h-9 px-4 rounded-lg bg-white hover:bg-zinc-200 text-black text-xs font-semibold inline-flex items-center gap-2 transition-colors cursor-pointer whitespace-nowrap"
            >
              {loadingAudio ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : previewPlaying ? (
                <Pause className="w-3.5 h-3.5" fill="currentColor" />
              ) : (
                <Play className="w-3.5 h-3.5" fill="currentColor" />
              )}
              <span>{previewPlaying ? 'Pause' : 'Preview'}</span>
            </button>

            <button
              type="button"
              onClick={handleCycleBars}
              title={`Transition length: ${resolved.durationSec}s (click to switch 4 / 8 / 16 bars)`}
              className="h-9 px-3.5 rounded-lg bg-white/[0.06] hover:bg-white/[0.11] text-white font-mono text-xs tabular-nums transition-colors cursor-pointer whitespace-nowrap"
            >
              {barsLabel}
              <span aria-hidden="true" className="mx-1.5 text-zinc-500">·</span>
              <span className="text-zinc-300">{resolved.durationSec}s</span>
            </button>
          </div>

          {/* Inline Beatmatching Control */}
          <div className="flex items-center gap-3">
            <div className="text-right leading-tight">
              <p className="text-xs font-medium text-white">Beatmatching</p>
              <p className="font-mono text-[10px] text-zinc-400 tabular-nums">
                {hasBothBpms
                  ? `${fromMeta!.bpm} → ${toMeta!.bpm} BPM`
                  : 'Sync tempo'}
              </p>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={resolved.beatmatch}
              aria-label="Toggle beatmatching"
              onClick={() => {
                stopPreview(true);
                updateCustom({ beatmatch: !resolved.beatmatch });
              }}
              className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors cursor-pointer ${
                resolved.beatmatch ? 'bg-[#E4F0CC]' : 'bg-white/[0.14]'
              }`}
            >
              <span
                className={`inline-block h-4.5 w-4.5 transform rounded-full shadow transition-transform ${
                  resolved.beatmatch
                    ? 'translate-x-[22px] bg-[#0E0E0E]'
                    : 'translate-x-[3px] bg-white'
                }`}
              />
            </button>
          </div>
        </div>

        {/* Presets Strip */}
        <div className="px-5 py-3 border-t border-white/[0.07] flex flex-col gap-2">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-zinc-300">Style</span>
            <span className="text-[11px] text-zinc-500 truncate ml-3">
              {getPresetMeta(activePresetId).shortDesc}
            </span>
          </div>
          <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar pb-0.5">
            {MIX_PRESETS.map((preset) => {
              const active = activePresetId === preset.id;
              return (
                <button
                  key={preset.id}
                  type="button"
                  onClick={() => handleSelectPreset(preset.id)}
                  className={`shrink-0 h-8 px-3.5 rounded-lg text-xs font-medium transition-colors cursor-pointer whitespace-nowrap ${
                    active
                      ? 'bg-[#E4F0CC] text-[#0E0E0E]'
                      : 'bg-white/[0.05] text-zinc-300 hover:bg-white/[0.1] hover:text-white'
                  }`}
                >
                  {preset.label}
                </button>
              );
            })}
          </div>
        </div>

        {/* 3-Column Shaping Console: Volume / EQ / Filter */}
        <div
          ref={controlsAreaRef}
          className="relative px-5 py-3 border-t border-white/[0.07] grid grid-cols-1 sm:grid-cols-3 gap-2.5"
        >
          {/* Volume Selector */}
          <div className="relative">
            <button
              type="button"
              onClick={() => setOpenMenu((m) => (m === 'volume' ? null : 'volume'))}
              className={`w-full rounded-lg border px-3 py-2.5 flex items-center justify-between gap-2 text-left cursor-pointer transition-colors ${
                openMenu === 'volume'
                  ? 'bg-white/[0.08] border-[#E4F0CC]/50'
                  : 'bg-white/[0.03] border-white/[0.07] hover:bg-white/[0.06]'
              }`}
            >
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <span className="w-2 h-2 rounded-sm bg-[#E4F0CC] shrink-0" />
                  <span className="text-[11px] font-medium text-zinc-400">Volume</span>
                </div>
                <p className="text-xs font-medium text-white truncate mt-1">
                  {volumeLabel(resolved.volumeMode)}
                </p>
              </div>
              <ChevronDown
                className={`w-3.5 h-3.5 text-zinc-400 shrink-0 transition-transform ${
                  openMenu === 'volume' ? 'rotate-180' : ''
                }`}
              />
            </button>

            {openMenu === 'volume' && (
              <div
                role="menu"
                aria-label="Volume transition curve"
                className="absolute left-0 right-0 bottom-[calc(100%+6px)] z-30 rounded-xl bg-[#181818] border border-white/[0.1] shadow-2xl py-1 max-h-60 overflow-y-auto no-scrollbar"
              >
                {MIX_VOLUME_OPTIONS.map((opt) => {
                  const active = resolved.volumeMode === opt.id;
                  return (
                    <button
                      key={opt.id}
                      role="menuitemradio"
                      aria-checked={active}
                      type="button"
                      onClick={() => handleSelectVolumeMode(opt.id)}
                      className={`w-full px-3 py-2 flex items-center justify-between gap-3 text-xs font-medium text-left transition-colors hover:bg-white/[0.07] cursor-pointer ${
                        active ? 'text-[#E4F0CC]' : 'text-zinc-200'
                      }`}
                    >
                      <span className="truncate">{opt.label}</span>
                      {active && <Check className="w-3.5 h-3.5 text-[#E4F0CC] shrink-0" />}
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          {/* EQ Selector */}
          <div className="relative">
            <button
              type="button"
              onClick={() => setOpenMenu((m) => (m === 'eq' ? null : 'eq'))}
              className={`w-full rounded-lg border px-3 py-2.5 flex items-center justify-between gap-2 text-left cursor-pointer transition-colors ${
                openMenu === 'eq'
                  ? 'bg-white/[0.08] border-[#E8C48B]/50'
                  : 'bg-white/[0.03] border-white/[0.07] hover:bg-white/[0.06]'
              }`}
            >
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <span className="w-2 h-2 rounded-sm bg-[#E8C48B] shrink-0" />
                  <span className="text-[11px] font-medium text-zinc-400">EQ</span>
                </div>
                <p className="text-xs font-medium text-white truncate mt-1">
                  {eqLabel(resolved.eqMode)}
                </p>
              </div>
              <ChevronDown
                className={`w-3.5 h-3.5 text-zinc-400 shrink-0 transition-transform ${
                  openMenu === 'eq' ? 'rotate-180' : ''
                }`}
              />
            </button>

            {openMenu === 'eq' && (
              <div
                role="menu"
                aria-label="EQ transition mode"
                className="absolute left-0 right-0 bottom-[calc(100%+6px)] z-30 rounded-xl bg-[#181818] border border-white/[0.1] shadow-2xl py-1"
              >
                {MIX_EQ_OPTIONS.map((opt) => {
                  const active = resolved.eqMode === opt.id;
                  return (
                    <button
                      key={opt.id}
                      role="menuitemradio"
                      aria-checked={active}
                      type="button"
                      onClick={() => handleSelectEqMode(opt.id as MixEqMode)}
                      className={`w-full px-3 py-2 flex items-center justify-between gap-3 text-xs font-medium text-left transition-colors hover:bg-white/[0.07] cursor-pointer ${
                        active ? 'text-[#E4F0CC]' : 'text-zinc-200'
                      }`}
                    >
                      <span className="truncate">{opt.label}</span>
                      {active && <Check className="w-3.5 h-3.5 text-[#E4F0CC] shrink-0" />}
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          {/* Filter Selector */}
          <div className="relative">
            <button
              type="button"
              onClick={() => setOpenMenu((m) => (m === 'filter' ? null : 'filter'))}
              className={`w-full rounded-lg border px-3 py-2.5 flex items-center justify-between gap-2 text-left cursor-pointer transition-colors ${
                openMenu === 'filter'
                  ? 'bg-white/[0.08] border-[#9CC5E8]/50'
                  : 'bg-white/[0.03] border-white/[0.07] hover:bg-white/[0.06]'
              }`}
            >
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <span className="w-2 h-2 rounded-sm bg-[#9CC5E8] shrink-0" />
                  <span className="text-[11px] font-medium text-zinc-400">Filter</span>
                </div>
                <p className="text-xs font-medium text-white truncate mt-1">
                  {filterLabel(resolved.filterMode)}
                </p>
              </div>
              <ChevronDown
                className={`w-3.5 h-3.5 text-zinc-400 shrink-0 transition-transform ${
                  openMenu === 'filter' ? 'rotate-180' : ''
                }`}
              />
            </button>

            {openMenu === 'filter' && (
              <div
                role="menu"
                aria-label="Vocal and music filter mode"
                className="absolute left-0 right-0 bottom-[calc(100%+6px)] z-30 rounded-xl bg-[#181818] border border-white/[0.1] shadow-2xl py-1"
              >
                {MIX_FILTER_OPTIONS.map((opt) => {
                  const active = resolved.filterMode === opt.id;
                  return (
                    <button
                      key={opt.id}
                      role="menuitemradio"
                      aria-checked={active}
                      type="button"
                      onClick={() => handleSelectFilterMode(opt.id as MixFilterMode)}
                      className={`w-full px-3 py-2 flex items-center justify-between gap-3 text-xs font-medium text-left transition-colors hover:bg-white/[0.07] cursor-pointer ${
                        active ? 'text-[#E4F0CC]' : 'text-zinc-200'
                      }`}
                    >
                      <span className="truncate">{opt.label}</span>
                      {active && <Check className="w-3.5 h-3.5 text-[#E4F0CC] shrink-0" />}
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        </div>

        {/* Footer Actions */}
        <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-3.5 border-t border-white/[0.07]">
          <button
            type="button"
            onClick={() => {
              stopPreview(true);
              setActiveCurveEdit(null);
              setOpenMenu(null);
              onChange({ ...DEFAULT_TRANSITION });
            }}
            className="inline-flex items-center gap-1.5 text-xs text-zinc-400 hover:text-white transition-colors cursor-pointer whitespace-nowrap"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            <span>Reset</span>
          </button>

          <div className="flex items-center gap-2">
            {onApplyToAll && (
              <button
                type="button"
                onClick={() => {
                  stopPreview(false);
                  onApplyToAll(transition);
                }}
                className="h-8 px-3.5 rounded-lg bg-white/[0.07] hover:bg-white/[0.13] text-zinc-200 hover:text-white text-xs font-medium transition-colors cursor-pointer whitespace-nowrap"
              >
                Apply to all
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                stopPreview(false);
                onClose();
              }}
              className="h-8 px-5 rounded-lg bg-white hover:bg-zinc-200 text-black text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap"
            >
              Done
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
