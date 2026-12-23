import type { CrossfadeCurve, Track } from '../types/music';

export type MixPresetId =
  | 'custom'
  | 'auto'
  | 'fade'
  | 'rise'
  | 'blend'
  | 'wave'
  | 'melt'
  | 'dissolve';

export type MixEqMode =
  | 'custom'
  | 'none'
  | 'bass_swap'
  | 'three_band_fade'
  | 'bass_dip'
  | 'end_cut';

export type MixFilterMode =
  | 'custom'
  | 'none'
  | 'highpass_sweep'
  | 'lowpass_dip'
  | 'rise_sweep'
  | 'wave_sweep'
  | 'melt_sweep'
  | 'dissolve_sweep';

export type MixVolumeMode =
  | 'custom'
  | 'smooth_crossfade'
  | 'overlap'
  | 'fade_in_fade_out'
  | 'cut_in_fade_out'
  | 'fade_in_cut_out'
  | 'center_cut'
  | 'crossfade'
  | 'fade_in_fast_out'
  | 'melt_curve'
  | 'dissolve_curve';

export interface MixCurvePoint {
  /** Normalized horizontal position inside overlap window (0..1) */
  p: number;
  /** Normalized vertical amplitude (0..1) */
  v: number;
}

export interface MixTransition {
  preset: MixPresetId;
  durationSec: number; // 1..64
  bars?: 4 | 8 | 16;
  curve: CrossfadeCurve;
  eqSweep: boolean;
  volumeMode?: MixVolumeMode;
  eqMode?: MixEqMode;
  filterMode?: MixFilterMode;
  volumeOutPoints?: MixCurvePoint[];
  volumeInPoints?: MixCurvePoint[];
  eqOutPoints?: MixCurvePoint[];
  eqInPoints?: MixCurvePoint[];
  filterOutPoints?: MixCurvePoint[];
  filterInPoints?: MixCurvePoint[];
  beatmatch?: boolean;
  /** Seconds before end of outgoing track where transition starts (default = durationSec) */
  outOffsetSec?: number;
  /** Seconds into incoming track where track enters (default = 0) */
  inOffsetSec?: number;
}

export interface WaveformBands {
  low: number[];
  mid: number[];
  high: number[];
  durationSec: number;
}

export interface TrackMixMeta {
  bpm: number;
  key: string; // e.g. "Am", "C", "F#m"
  camelot: string; // e.g. "8A", "8B", "11A"
  source: 'analyzed' | 'manual';
  analyzedAt?: number;
}

export interface PlaylistMixConfig {
  enabled: boolean;
  /** Optional custom track ordering (array of track IDs) */
  trackOrder?: string[];
  /** Keyed by `${fromTrackId}->${toTrackId}` */
  transitions: Record<string, MixTransition>;
}

export interface ResolvedMixTransition {
  preset: Exclude<MixPresetId, 'auto'>;
  durationSec: number;
  bars?: 4 | 8 | 16;
  curve: CrossfadeCurve;
  eqSweep: boolean;
  volumeMode: MixVolumeMode;
  eqMode: MixEqMode;
  filterMode: MixFilterMode;
  volumeOutPoints?: MixCurvePoint[];
  volumeInPoints?: MixCurvePoint[];
  eqOutPoints?: MixCurvePoint[];
  eqInPoints?: MixCurvePoint[];
  filterOutPoints?: MixCurvePoint[];
  filterInPoints?: MixCurvePoint[];
  beatmatch: boolean;
  /** Playback rate ratio for incoming track at transition start (1 when disabled/unknown BPM) */
  beatmatchStartRatio: number;
  outOffsetSec: number;
  inOffsetSec: number;
  isAuto: boolean;
}

export interface MixPresetMeta {
  id: MixPresetId;
  label: string;
  shortDesc: string;
  defaultDuration: number;
  defaultCurve: CrossfadeCurve;
  defaultEqSweep: boolean;
  defaultEqMode: MixEqMode;
  defaultFilterMode: MixFilterMode;
  defaultVolumeMode?: MixVolumeMode;
}

export const MIX_VOLUME_OPTIONS: Array<{ id: MixVolumeMode; label: string }> = [
  { id: 'custom', label: 'Custom' },
  { id: 'smooth_crossfade', label: 'Smooth crossfade' },
  { id: 'overlap', label: 'Overlap' },
  { id: 'fade_in_fade_out', label: 'Fade in fade out' },
  { id: 'cut_in_fade_out', label: 'Cut in fade out' },
  { id: 'fade_in_cut_out', label: 'Fade in cut out' },
  { id: 'center_cut', label: 'Center cut' },
  { id: 'crossfade', label: 'Crossfade' },
  { id: 'fade_in_fast_out', label: 'Fade in fast out' },
];

export const MIX_EQ_OPTIONS: Array<{ id: MixEqMode; label: string }> = [
  { id: 'custom', label: 'Custom' },
  { id: 'none', label: 'None' },
  { id: 'three_band_fade', label: '3-band fade' },
  { id: 'bass_swap', label: 'Bass swap' },
  { id: 'bass_dip', label: 'Bass dip' },
];

export const MIX_FILTER_OPTIONS: Array<{ id: MixFilterMode; label: string }> = [
  { id: 'custom', label: 'Custom' },
  { id: 'none', label: 'None' },
  { id: 'highpass_sweep', label: 'Isolate vocals' },
  { id: 'lowpass_dip', label: 'Music only' },
];

export const MIX_PRESETS: MixPresetMeta[] = [
  {
    id: 'custom',
    label: 'Custom',
    shortDesc: 'Fine-tune volume, EQ, filter, and track overlap',
    defaultDuration: 8,
    defaultCurve: 'equal_power',
    defaultEqSweep: true,
    defaultVolumeMode: 'custom',
    defaultEqMode: 'bass_swap',
    defaultFilterMode: 'none',
  },
  {
    id: 'auto',
    label: 'Auto',
    shortDesc: 'Adapts transition to tempo and key',
    defaultDuration: 8,
    defaultCurve: 'equal_power',
    defaultEqSweep: true,
    defaultVolumeMode: 'overlap',
    defaultEqMode: 'bass_swap',
    defaultFilterMode: 'none',
  },
  {
    id: 'fade',
    label: 'Fade',
    shortDesc: 'Smooth crossfade with mid-point bass swap',
    defaultDuration: 8,
    defaultCurve: 'smooth',
    defaultEqSweep: true,
    defaultVolumeMode: 'smooth_crossfade',
    defaultEqMode: 'bass_swap',
    defaultFilterMode: 'none',
  },
  {
    id: 'rise',
    label: 'Rise',
    shortDesc: 'Full overlap with rising filter sweep into the next drop',
    defaultDuration: 8,
    defaultCurve: 'equal_power',
    defaultEqSweep: true,
    defaultVolumeMode: 'overlap',
    defaultEqMode: 'end_cut',
    defaultFilterMode: 'rise_sweep',
  },
  {
    id: 'blend',
    label: 'Blend',
    shortDesc: 'Full overlap with sharp DJ bass swap',
    defaultDuration: 8,
    defaultCurve: 'equal_power',
    defaultEqSweep: true,
    defaultVolumeMode: 'overlap',
    defaultEqMode: 'bass_swap',
    defaultFilterMode: 'none',
  },
  {
    id: 'wave',
    label: 'Wave',
    shortDesc: 'Warm low-pass dip wave with bass swap',
    defaultDuration: 8,
    defaultCurve: 'equal_power',
    defaultEqSweep: true,
    defaultVolumeMode: 'overlap',
    defaultEqMode: 'bass_swap',
    defaultFilterMode: 'wave_sweep',
  },
  {
    id: 'melt',
    label: 'Melt',
    shortDesc: 'Half-fade overlap with bass swap and opposite filter sweep',
    defaultDuration: 8,
    defaultCurve: 'smooth',
    defaultEqSweep: true,
    defaultVolumeMode: 'melt_curve',
    defaultEqMode: 'bass_swap',
    defaultFilterMode: 'melt_sweep',
  },
  {
    id: 'dissolve',
    label: 'Dissolve',
    shortDesc: 'Gradual fade-in over outgoing track with gentle high-pass lift',
    defaultDuration: 8,
    defaultCurve: 'smooth',
    defaultEqSweep: true,
    defaultVolumeMode: 'dissolve_curve',
    defaultEqMode: 'end_cut',
    defaultFilterMode: 'dissolve_sweep',
  },
];

export const DEFAULT_TRANSITION: MixTransition = {
  preset: 'auto',
  durationSec: 8,
  curve: 'equal_power',
  eqSweep: true,
  volumeMode: 'overlap',
  eqMode: 'bass_swap',
  filterMode: 'none',
  beatmatch: false,
  inOffsetSec: 0,
};

export function getTransitionKey(fromTrackId: string, toTrackId: string): string {
  return `${fromTrackId}->${toTrackId}`;
}

export function getPresetMeta(id: MixPresetId): MixPresetMeta {
  return MIX_PRESETS.find((p) => p.id === id) ?? MIX_PRESETS[0];
}

export function evalControlPoints(
  points: MixCurvePoint[] | undefined,
  p: number,
  fallback: number
): number {
  if (!points || points.length === 0) return fallback;
  const x = Math.max(0, Math.min(1, p));
  const sorted = [...points].sort((a, b) => a.p - b.p);
  if (x <= sorted[0].p) return Math.max(0, Math.min(1, sorted[0].v));
  const last = sorted[sorted.length - 1];
  if (x >= last.p) return Math.max(0, Math.min(1, last.v));
  for (let i = 0; i < sorted.length - 1; i++) {
    const a = sorted[i];
    const b = sorted[i + 1];
    if (x >= a.p && x <= b.p) {
      const span = Math.max(0.0001, b.p - a.p);
      const t = (x - a.p) / span;
      return Math.max(0, Math.min(1, a.v + (b.v - a.v) * t));
    }
  }
  return fallback;
}

export function evalMixVolumeValue(
  p: number,
  dir: 'out' | 'in',
  mode: MixVolumeMode,
  curve: CrossfadeCurve,
  customPoints?: MixCurvePoint[]
): number {
  const x = Math.max(0, Math.min(1, p));
  if (mode === 'custom' && customPoints && customPoints.length >= 2) {
    return evalControlPoints(customPoints, x, dir === 'out' ? 1 - x : x);
  }
  switch (mode) {
    case 'overlap':
      if (dir === 'out') return x < 0.985 ? 1 : Math.max(0, (1 - x) / 0.015);
      return x < 0.015 ? x / 0.015 : 1;
    case 'melt_curve':
      if (dir === 'out') return x <= 0.5 ? 1 : Math.max(0, (1 - x) / 0.5);
      return x >= 0.5 ? 1 : Math.max(0, x / 0.5);
    case 'dissolve_curve':
      if (dir === 'out') return x < 0.985 ? 1 : Math.max(0, (1 - x) / 0.015);
      return x >= 0.5 ? 1 : Math.max(0, x / 0.5);
    case 'fade_in_fade_out':
      return dir === 'out' ? Math.max(0, 1 - x * 1.15) : Math.max(0, Math.min(1, (x - 0.1) / 0.9));
    case 'cut_in_fade_out':
      return dir === 'out' ? 0.5 + 0.5 * Math.cos(x * Math.PI) : x < 0.04 ? x / 0.04 : 1;
    case 'fade_in_cut_out':
      return dir === 'out' ? (x < 0.96 ? 1 : (1 - x) / 0.04) : Math.sin(x * Math.PI * 0.5);
    case 'center_cut':
      return dir === 'out' ? (x < 0.5 ? 1 : 0) : x < 0.5 ? 0 : 1;
    case 'crossfade':
      return dir === 'out' ? 1 - x : x;
    case 'fade_in_fast_out':
      return dir === 'out' ? Math.pow(1 - x, 2.6) : Math.sin(x * Math.PI * 0.5);
    case 'smooth_crossfade':
    case 'custom':
    default: {
      if (curve === 'linear') return dir === 'in' ? x : 1 - x;
      if (curve === 'smooth') {
        const e = 0.5 - 0.5 * Math.cos(x * Math.PI);
        return dir === 'in' ? e : 1 - e;
      }
      return dir === 'in' ? Math.sin(x * Math.PI * 0.5) : Math.cos(x * Math.PI * 0.5);
    }
  }
}

export function evalMixEqNorm(
  p: number,
  dir: 'outgoing' | 'incoming',
  mode: MixEqMode,
  customPoints?: MixCurvePoint[]
): number {
  const x = Math.max(0, Math.min(1, p));
  if (mode === 'custom' && customPoints && customPoints.length >= 2) {
    return evalControlPoints(customPoints, x, dir === 'outgoing' ? 1 - x : x);
  }
  if (mode === 'none') return 1;
  if (mode === 'end_cut') {
    const cutT = Math.max(0, Math.min(1, (x - 0.955) / 0.04));
    const eased = cutT * cutT * (3 - 2 * cutT);
    return dir === 'outgoing' ? 1 - eased : eased;
  }
  if (mode === 'bass_swap') {
    const swapT = Math.max(0, Math.min(1, (x - 0.47) / 0.06));
    const eased = swapT * swapT * (3 - 2 * swapT);
    return dir === 'outgoing' ? 1 - eased : eased;
  }
  if (mode === 'three_band_fade') {
    return dir === 'outgoing' ? 1 - x * 0.68 : 0.32 + x * 0.68;
  }
  // bass_dip
  const dip = Math.sin(x * Math.PI);
  return dir === 'outgoing' ? Math.max(0.22, 1 - x * 0.78) : Math.max(0.2, 1 - dip * 0.78 * (1 - x * 0.65));
}

export function evalMixEqGainDb(
  p: number,
  dir: 'outgoing' | 'incoming',
  mode: MixEqMode,
  customPoints?: MixCurvePoint[]
): number {
  if (mode === 'none') return 0;
  const norm = evalMixEqNorm(p, dir, mode, customPoints);
  return (norm - 1) * 20; // maps 1 -> 0 dB, 0 -> -20 dB
}

/**
 * Bipolar filter norm:
 * 0.5 = neutral / bypass (center of waveform)
 * 0.5..1.0 = high-pass sweep UP (removes bass)
 * 0.0..0.5 = low-pass sweep DOWN (removes highs / warm muffle)
 */
export function evalMixFilterNorm(
  p: number,
  dir: 'outgoing' | 'incoming',
  mode: MixFilterMode,
  customPoints?: MixCurvePoint[]
): number {
  const x = Math.max(0, Math.min(1, p));
  if (mode === 'custom' && customPoints && customPoints.length >= 2) {
    return evalControlPoints(customPoints, x, 0.5);
  }
  if (mode === 'none') return 0.5;
  if (mode === 'rise_sweep') {
    if (dir === 'outgoing') return x <= 0.5 ? 0.5 : 0.5 + ((x - 0.5) / 0.5) * 0.42;
    return x >= 0.5 ? 0.5 : 0.14 + (x / 0.5) * 0.36;
  }
  if (mode === 'wave_sweep') {
    if (dir === 'outgoing') return x <= 0.5 ? 0.5 : 0.5 - ((x - 0.5) / 0.5) * 0.35;
    return x >= 0.5 ? 0.5 : 0.14 + (x / 0.5) * 0.36;
  }
  if (mode === 'melt_sweep') {
    if (dir === 'outgoing') return x <= 0.5 ? 0.5 : 0.5 + ((x - 0.5) / 0.5) * 0.4;
    return x >= 0.5 ? 0.5 : 0.85 - (x / 0.5) * 0.35;
  }
  if (mode === 'dissolve_sweep') {
    if (dir === 'outgoing') return x <= 0.5 ? 0.5 : 0.5 + ((x - 0.5) / 0.5) * 0.28;
    return 0.5;
  }
  if (mode === 'highpass_sweep') {
    return dir === 'outgoing' ? 0.5 + Math.pow(x, 1.2) * 0.42 : 0.92 - Math.pow(x, 0.9) * 0.42;
  }
  // lowpass_dip
  return dir === 'outgoing' ? 0.5 - x * 0.36 : 0.14 + Math.pow(x, 0.85) * 0.36;
}

/**
 * Bipolar vocal / music filter norm:
 * 0.5 = neutral / bypass (full track: music + vocals)
 * 0.5..1.0 = isolate vocals (filters out bass & music instruments around vocal band)
 * 0.0..0.5 = music only (cuts vocal presence band while keeping backing instruments)
 */
export function mixFilterNormToBiquad(norm: number): {
  type: BiquadFilterType;
  freqHz: number;
  Q: number;
  gainDb: number;
} {
  const n = Math.max(0, Math.min(1, norm));
  if (n > 0.52) {
    const t = (n - 0.5) / 0.5;
    return {
      type: 'bandpass',
      freqHz: 1100 + t * 400,
      Q: 0.5 + t * 1.5,
      gainDb: 0,
    };
  }
  if (n < 0.48) {
    const t = n / 0.5; // 0 = max vocal cut, 1 = neutral
    return {
      type: 'peaking',
      freqHz: 1250,
      Q: 0.85,
      gainDb: -16 * (1 - t),
    };
  }
  return { type: 'allpass', freqHz: 1000, Q: 0.7, gainDb: 0 };
}

export function formatBarsLabel(
  durationSec: number,
  bpm?: number,
  explicitBars?: 4 | 8 | 16
): string {
  if (explicitBars) return `${explicitBars} bars`;
  if (durationSec <= 0) return 'Cut';
  if (bpm && bpm >= 55 && bpm <= 220) {
    const secPerBar = (60 / bpm) * 4;
    const bars = Math.max(1, Math.round(durationSec / secPerBar));
    return `${bars} ${bars === 1 ? 'bar' : 'bars'}`;
  }
  const approxBars = durationSec <= 6 ? 4 : durationSec <= 13 ? 8 : 16;
  return `${approxBars} bars`;
}

export function cycleBarLength(
  currentDurationSec: number,
  bpm?: number,
  currentBars?: 4 | 8 | 16
): {
  bars: 4 | 8 | 16;
  durationSec: number;
} {
  const secPerBar = bpm && bpm >= 55 && bpm <= 220 ? (60 / bpm) * 4 : 2;
  const activeBars =
    currentBars ??
    (bpm && bpm >= 55 && bpm <= 220
      ? currentDurationSec / secPerBar < 6
        ? 4
        : currentDurationSec / secPerBar < 12
          ? 8
          : 16
      : currentDurationSec <= 6
        ? 4
        : currentDurationSec <= 13
          ? 8
          : 16);
  const nextBars: 4 | 8 | 16 = activeBars === 4 ? 8 : activeBars === 8 ? 16 : 4;
  // Use exact BPM bar duration (capped safely at 64s) so 4 -> 8 -> 16 always scales noticeably
  const rawSec = bpm && bpm >= 55 && bpm <= 220 ? nextBars * secPerBar : nextBars;
  const durationSec = Math.max(2, Math.min(64, Math.round(rawSec * 2) / 2));
  return { bars: nextBars, durationSec };
}

/**
 * Extracts normalized low/mid/high visual energy bars from a decoded AudioBuffer
 * for Spotify-style multi-band waveform rendering.
 */
export function extractWaveformBands(
  buffer: AudioBuffer,
  sliceStartSec: number,
  sliceDurationSec: number,
  barCount = 96
): WaveformBands {
  const sr = buffer.sampleRate;
  const ch0 = buffer.getChannelData(0);
  const ch1 = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : null;
  const startSample = Math.max(0, Math.min(buffer.length - 1, Math.floor(sliceStartSec * sr)));
  const spanSamples = Math.max(barCount, Math.min(buffer.length - startSample, Math.floor(sliceDurationSec * sr)));
  const samplesPerBar = Math.max(1, Math.floor(spanSamples / barCount));

  const low = new Array<number>(barCount).fill(0);
  const mid = new Array<number>(barCount).fill(0);
  const high = new Array<number>(barCount).fill(0);

  let maxLow = 0.001;
  let maxMid = 0.001;
  let maxHigh = 0.001;

  for (let i = 0; i < barCount; i++) {
    const bStart = startSample + i * samplesPerBar;
    const bEnd = Math.min(buffer.length, bStart + samplesPerBar);
    const step = Math.max(1, Math.floor((bEnd - bStart) / 96));

    let lp = 0;
    let prev = 0;
    let sumL = 0;
    let sumM = 0;
    let sumH = 0;
    let count = 0;

    for (let s = bStart; s < bEnd; s += step) {
      const sample = ch1 ? (ch0[s] + ch1[s]) * 0.5 : ch0[s];
      // Simple 1-pole split approximating bass / mid / air energy
      lp += 0.12 * (sample - lp);
      const hp = sample - prev;
      prev = sample;
      const bp = sample - lp;
      sumL += lp * lp;
      sumM += bp * bp;
      sumH += hp * hp;
      count++;
    }

    const l = Math.sqrt(sumL / Math.max(1, count));
    const m = Math.sqrt(sumM / Math.max(1, count));
    const h = Math.sqrt(sumH / Math.max(1, count));
    low[i] = l;
    mid[i] = m;
    high[i] = h;
    if (l > maxLow) maxLow = l;
    if (m > maxMid) maxMid = m;
    if (h > maxHigh) maxHigh = h;
  }

  return {
    low: low.map((v) => Math.min(1, v / maxLow)),
    mid: mid.map((v) => Math.min(1, v / maxMid)),
    high: high.map((v) => Math.min(1, v / maxHigh)),
    durationSec: sliceDurationSec,
  };
}

// Krumhansl-Schmuckler major & minor pitch profiles
const MAJOR_PROFILE = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
const MINOR_PROFILE = [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];

const PITCH_NAMES = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'];
const MAJOR_CAMELOT = ['8B', '3B', '10B', '5B', '12B', '7B', '2B', '9B', '4B', '11B', '6B', '1B'];
const MINOR_CAMELOT = ['5A', '12A', '7A', '2A', '9A', '4A', '11A', '6A', '1A', '8A', '3A', '10A'];

export const MUSICAL_KEY_OPTIONS: Array<{ key: string; camelot: string }> = [
  ...PITCH_NAMES.map((name, i) => ({ key: name, camelot: MAJOR_CAMELOT[i] })),
  ...PITCH_NAMES.map((name, i) => ({ key: `${name}m`, camelot: MINOR_CAMELOT[i] })),
];

export function camelotForKey(keyName: string): string {
  const found = MUSICAL_KEY_OPTIONS.find((k) => k.key === keyName);
  return found?.camelot ?? '';
}

function parseCamelot(camelot: string): { num: number; letter: 'A' | 'B' } | null {
  const m = /^(\d{1,2})([AB])$/.exec(camelot.trim().toUpperCase());
  if (!m) return null;
  const num = Number(m[1]);
  if (num < 1 || num > 12) return null;
  return { num, letter: m[2] as 'A' | 'B' };
}

export type KeyCompatibility = 'exact' | 'harmonic' | 'energy' | 'contrast' | 'unknown';

export function compareKeys(a?: TrackMixMeta | null, b?: TrackMixMeta | null): {
  status: KeyCompatibility;
  label: string;
} {
  if (!a?.camelot || !b?.camelot) {
    return { status: 'unknown', label: 'No key data' };
  }
  const ca = parseCamelot(a.camelot);
  const cb = parseCamelot(b.camelot);
  if (!ca || !cb) return { status: 'unknown', label: 'No key data' };

  if (ca.num === cb.num && ca.letter === cb.letter) {
    return { status: 'exact', label: 'Exact key match' };
  }
  const diff = Math.min((ca.num - cb.num + 12) % 12, (cb.num - ca.num + 12) % 12);
  if ((diff === 1 && ca.letter === cb.letter) || (diff === 0 && ca.letter !== cb.letter)) {
    return { status: 'harmonic', label: 'Harmonic match' };
  }
  if (diff === 2 && ca.letter === cb.letter) {
    return { status: 'energy', label: 'Energy shift' };
  }
  return { status: 'contrast', label: 'Contrasting key' };
}

export function compareBpm(a?: TrackMixMeta | null, b?: TrackMixMeta | null): {
  diff: number | null;
  label: string;
} {
  if (!a?.bpm || !b?.bpm) return { diff: null, label: '' };
  const diff = Math.round(b.bpm - a.bpm);
  if (diff === 0) return { diff: 0, label: 'Same tempo' };
  return { diff, label: `${diff > 0 ? '+' : ''}${diff} BPM` };
}

function hashSeed(input: string): number {
  let h = 2166136261;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export interface AutoMixResolveOptions {
  /** Deterministic seed per song pair (e.g. `${fromId}->${toId}`) so preload & transition stay locked */
  seedKey?: string;
  /** Previous transition preset used, so consecutive auto transitions stay varied */
  previousPreset?: string | null;
}

function buildAutoPresetTransition(
  preset: Exclude<MixPresetId, 'auto' | 'custom'>,
  durationSec: number,
  beatmatch: boolean,
  beatmatchStartRatio: number,
  inOffsetSec: number
): ResolvedMixTransition {
  const clampedRatio = beatmatch
    ? Math.max(0.94, Math.min(1.06, beatmatchStartRatio))
    : 1;
  switch (preset) {
    case 'blend':
      return {
        preset: 'blend',
        durationSec,
        curve: 'equal_power',
        eqSweep: true,
        volumeMode: 'overlap',
        eqMode: 'bass_swap',
        filterMode: 'none',
        beatmatch,
        beatmatchStartRatio: clampedRatio,
        outOffsetSec: durationSec,
        inOffsetSec,
        isAuto: true,
      };
    case 'wave':
      return {
        preset: 'wave',
        durationSec,
        curve: 'equal_power',
        eqSweep: true,
        volumeMode: 'overlap',
        eqMode: 'bass_swap',
        filterMode: 'wave_sweep',
        beatmatch,
        beatmatchStartRatio: clampedRatio,
        outOffsetSec: durationSec,
        inOffsetSec,
        isAuto: true,
      };
    case 'rise':
      return {
        preset: 'rise',
        durationSec,
        curve: 'equal_power',
        eqSweep: true,
        volumeMode: 'overlap',
        eqMode: 'end_cut',
        filterMode: 'rise_sweep',
        beatmatch: false,
        beatmatchStartRatio: 1,
        outOffsetSec: durationSec,
        inOffsetSec,
        isAuto: true,
      };
    case 'dissolve':
      return {
        preset: 'dissolve',
        durationSec,
        curve: 'smooth',
        eqSweep: true,
        volumeMode: 'dissolve_curve',
        eqMode: 'end_cut',
        filterMode: 'dissolve_sweep',
        beatmatch: false,
        beatmatchStartRatio: 1,
        outOffsetSec: durationSec,
        inOffsetSec,
        isAuto: true,
      };
    case 'fade':
      return {
        preset: 'fade',
        durationSec,
        curve: 'smooth',
        eqSweep: true,
        volumeMode: 'smooth_crossfade',
        eqMode: 'bass_swap',
        filterMode: 'none',
        beatmatch: false,
        beatmatchStartRatio: 1,
        outOffsetSec: durationSec,
        inOffsetSec,
        isAuto: true,
      };
    case 'melt':
    default:
      return {
        preset: 'melt',
        durationSec,
        curve: 'smooth',
        eqSweep: true,
        volumeMode: 'melt_curve',
        eqMode: 'bass_swap',
        filterMode: 'melt_sweep',
        beatmatch,
        beatmatchStartRatio: clampedRatio,
        outOffsetSec: durationSec,
        inOffsetSec,
        isAuto: true,
      };
  }
}

export function resolveMixTransition(
  transition: MixTransition | undefined | null,
  fromMeta?: TrackMixMeta | null,
  toMeta?: TrackMixMeta | null,
  options?: AutoMixResolveOptions
): ResolvedMixTransition {
  const base = transition ?? DEFAULT_TRANSITION;
  const clampedIn = Math.max(0, Math.min(90, Math.round((base.inOffsetSec ?? 0) * 10) / 10));
  const beatmatch = Boolean(base.beatmatch);
  const beatmatchStartRatio =
    beatmatch && fromMeta?.bpm && toMeta?.bpm && fromMeta.bpm > 40 && toMeta.bpm > 40
      ? Math.max(0.85, Math.min(1.18, fromMeta.bpm / toMeta.bpm))
      : 1;

  if (base.preset !== 'auto') {
    // Gracefully map any legacy saved preset IDs (e.g., bass_swap, hard_cut)
    const rawPreset = base.preset as string;
    const normalizedPreset: Exclude<MixPresetId, 'auto'> =
      rawPreset === 'bass_swap'
        ? 'blend'
        : rawPreset === 'hard_cut'
          ? 'fade'
          : (MIX_PRESETS.some((p) => p.id === rawPreset && p.id !== 'auto')
              ? (rawPreset as Exclude<MixPresetId, 'auto'>)
              : 'blend');

    const presetMeta = getPresetMeta(normalizedPreset);
    const dur = Math.max(1, Math.min(64, Math.round((base.durationSec || presetMeta.defaultDuration) * 2) / 2));
    const volumeMode: MixVolumeMode = base.volumeMode ?? presetMeta.defaultVolumeMode ?? 'overlap';
    const eqMode: MixEqMode = base.eqMode ?? presetMeta.defaultEqMode;
    const filterMode: MixFilterMode = base.filterMode ?? presetMeta.defaultFilterMode;
    const outOffsetSec =
      typeof base.outOffsetSec === 'number' && Number.isFinite(base.outOffsetSec)
        ? Math.max(1, Math.min(90, Math.round(base.outOffsetSec * 10) / 10))
        : dur;
    return {
      preset: normalizedPreset,
      durationSec: dur,
      bars: base.bars,
      curve: base.curve,
      eqSweep: eqMode !== 'none' || filterMode !== 'none' || base.eqSweep,
      volumeMode,
      eqMode,
      filterMode,
      volumeOutPoints: base.volumeOutPoints,
      volumeInPoints: base.volumeInPoints,
      eqOutPoints: base.eqOutPoints,
      eqInPoints: base.eqInPoints,
      filterOutPoints: base.filterOutPoints,
      filterInPoints: base.filterInPoints,
      beatmatch,
      beatmatchStartRatio,
      outOffsetSec,
      inOffsetSec: clampedIn,
      isAuto: false,
    };
  }

  // Smart Spotify/Apple Music-style Auto Mix selection:
  // Choose a smooth, DJ-grade transition pool based on BPM & harmonic key compatibility,
  // then pick deterministically per song pair so preload & crossfade timing stay perfectly synced
  // while consecutive songs get varied transitions.
  const keyComp = compareKeys(fromMeta, toMeta);
  const bpmComp = compareBpm(fromMeta, toMeta);
  const absBpmDiff = bpmComp.diff === null ? null : Math.abs(bpmComp.diff);
  const rawAutoRatio =
    fromMeta?.bpm && toMeta?.bpm && fromMeta.bpm > 40 && toMeta.bpm > 40
      ? fromMeta.bpm / toMeta.bpm
      : 1;
  const allowAutoBeatmatch = absBpmDiff !== null && absBpmDiff > 0 && absBpmDiff <= 10;

  type AutoPreset = Exclude<MixPresetId, 'auto' | 'custom'>;
  let pool: AutoPreset[];
  let durations: number[];

  if (
    (keyComp.status === 'exact' || keyComp.status === 'harmonic') &&
    absBpmDiff !== null &&
    absBpmDiff <= 8
  ) {
    pool = ['blend', 'wave', 'melt'];
    durations = [8, 10, 12];
  } else if (absBpmDiff !== null && absBpmDiff >= 16) {
    pool = ['rise', 'dissolve', 'fade'];
    durations = [6, 7, 8];
  } else if (keyComp.status === 'contrast') {
    pool = ['fade', 'dissolve', 'melt'];
    durations = [6, 7, 8];
  } else {
    pool = ['fade', 'melt', 'blend', 'wave', 'dissolve', 'rise'];
    durations = [6, 8, 9, 10];
  }

  const prev = options?.previousPreset;
  if (prev && pool.length > 1) {
    const filtered = pool.filter((p) => p !== prev);
    if (filtered.length > 0) pool = filtered;
  }

  const seed = options?.seedKey ? hashSeed(options.seedKey) : 0;
  const chosenPreset = options?.seedKey ? pool[seed % pool.length] : pool[0];
  const chosenDuration = options?.seedKey
    ? durations[(seed >>> 5) % durations.length]
    : durations[Math.min(1, durations.length - 1)];

  return buildAutoPresetTransition(
    chosenPreset,
    chosenDuration,
    allowAutoBeatmatch && (chosenPreset === 'blend' || chosenPreset === 'wave' || chosenPreset === 'melt'),
    rawAutoRatio,
    clampedIn
  );
}

/**
 * Lightweight real-time BPM & musical key estimation from a decoded AudioBuffer.
 * Analyzes up to 45s from the middle of the track for accuracy without blocking the UI.
 */
export function analyzeAudioBufferMixMeta(buffer: AudioBuffer): TrackMixMeta | null {
  try {
    const sr = buffer.sampleRate;
    const totalSamples = buffer.length;
    if (!sr || totalSamples < sr * 4) return null;

    const analyzeSeconds = Math.min(45, totalSamples / sr);
    const analyzeSamples = Math.floor(analyzeSeconds * sr);
    const startSample = Math.max(0, Math.floor((totalSamples - analyzeSamples) / 2));

    const ch0 = buffer.getChannelData(0);
    const ch1 = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : null;

    // 1. Estimate BPM via downsampled energy envelope autocorrelation
    const hop = Math.max(256, Math.floor(sr / 100)); // ~100 Hz envelope
    const envLen = Math.floor(analyzeSamples / hop);
    const env = new Float32Array(envLen);

    for (let i = 0; i < envLen; i++) {
      const base = startSample + i * hop;
      let sum = 0;
      const step = 4;
      let count = 0;
      for (let j = 0; j < hop; j += step) {
        const s = ch1 ? (ch0[base + j] + ch1[base + j]) * 0.5 : ch0[base + j];
        sum += s * s;
        count++;
      }
      env[i] = Math.sqrt(sum / Math.max(1, count));
    }

    // First-difference onset strength (rectified)
    const onset = new Float32Array(envLen);
    let onsetMean = 0;
    for (let i = 1; i < envLen; i++) {
      const d = Math.max(0, env[i] - env[i - 1]);
      onset[i] = d;
      onsetMean += d;
    }
    onsetMean /= Math.max(1, envLen);

    const envRate = sr / hop;
    const minBpm = 72;
    const maxBpm = 168;
    const minLag = Math.floor((60 * envRate) / maxBpm);
    const maxLag = Math.min(Math.floor((60 * envRate) / minBpm), Math.floor(envLen / 2));

    let bestLag = Math.floor((60 * envRate) / 120);
    let bestScore = -Infinity;

    for (let lag = minLag; lag <= maxLag; lag++) {
      let sum = 0;
      const n = envLen - lag;
      for (let i = 0; i < n; i++) {
        sum += (onset[i] - onsetMean) * (onset[i + lag] - onsetMean);
      }
      // Subtle prior toward natural pop/dance tempos around 118 BPM
      const candidateBpm = (60 * envRate) / lag;
      const tempoPrior = 1 - 0.14 * Math.abs(Math.log2(candidateBpm / 118));
      const score = (sum / Math.max(1, n)) * tempoPrior;
      if (score > bestScore) {
        bestScore = score;
        bestLag = lag;
      }
    }

    let bpm = (60 * envRate) / bestLag;
    while (bpm < 72) bpm *= 2;
    while (bpm > 168) bpm /= 2;
    bpm = Math.round(bpm);

    // 2. Estimate musical key via Goertzel pitch-class chroma over 12 semi-tones x 3 octaves
    const chroma = new Float64Array(12);
    const frameSize = 2048;
    const maxFrames = 36;
    const frameStride = Math.max(frameSize, Math.floor((analyzeSamples - frameSize) / maxFrames));
    const octaves = [3, 4, 5]; // C3 (130Hz) .. B5 (987Hz)

    for (let f = 0; f < maxFrames; f++) {
      const fStart = startSample + f * frameStride;
      if (fStart + frameSize > totalSamples) break;

      for (let pc = 0; pc < 12; pc++) {
        for (const oct of octaves) {
          const midi = (oct + 1) * 12 + pc;
          const freq = 440 * Math.pow(2, (midi - 69) / 12);
          const k = (freq * frameSize) / sr;
          const omega = (2 * Math.PI * k) / frameSize;
          const coeff = 2 * Math.cos(omega);
          let q1 = 0;
          let q2 = 0;
          for (let n = 0; n < frameSize; n += 2) {
            const s = ch1 ? (ch0[fStart + n] + ch1[fStart + n]) * 0.5 : ch0[fStart + n];
            const q0 = coeff * q1 - q2 + s;
            q2 = q1;
            q1 = q0;
          }
          const magSq = q1 * q1 + q2 * q2 - q1 * q2 * coeff;
          chroma[pc] += Math.sqrt(Math.max(0, magSq));
        }
      }
    }

    const corr = (profile: number[], shift: number): number => {
      let meanC = 0;
      let meanP = 0;
      for (let i = 0; i < 12; i++) {
        meanC += chroma[(i + shift) % 12];
        meanP += profile[i];
      }
      meanC /= 12;
      meanP /= 12;
      let num = 0;
      let denC = 0;
      let denP = 0;
      for (let i = 0; i < 12; i++) {
        const dc = chroma[(i + shift) % 12] - meanC;
        const dp = profile[i] - meanP;
        num += dc * dp;
        denC += dc * dc;
        denP += dp * dp;
      }
      return num / Math.sqrt(Math.max(1e-9, denC * denP));
    };

    let bestCorr = -Infinity;
    let bestKey = 'C';
    let bestCamelot = '8B';

    for (let shift = 0; shift < 12; shift++) {
      const maj = corr(MAJOR_PROFILE, shift);
      if (maj > bestCorr) {
        bestCorr = maj;
        bestKey = PITCH_NAMES[shift];
        bestCamelot = MAJOR_CAMELOT[shift];
      }
      const min = corr(MINOR_PROFILE, shift);
      if (min > bestCorr) {
        bestCorr = min;
        bestKey = `${PITCH_NAMES[shift]}m`;
        bestCamelot = MINOR_CAMELOT[shift];
      }
    }

    return {
      bpm,
      key: bestKey,
      camelot: bestCamelot,
      source: 'analyzed',
      analyzedAt: Date.now(),
    };
  } catch {
    return null;
  }
}

export function applyPlaylistOrder(tracks: Track[], trackOrder?: string[]): Track[] {
  if (!trackOrder || trackOrder.length === 0) return tracks;
  const orderMap = new Map<string, number>();
  trackOrder.forEach((id, idx) => orderMap.set(id, idx));
  return [...tracks].sort((a, b) => {
    const ia = orderMap.get(a.id);
    const ib = orderMap.get(b.id);
    if (ia !== undefined && ib !== undefined) return ia - ib;
    if (ia !== undefined) return -1;
    if (ib !== undefined) return 1;
    return 0;
  });
}

// Local persistence (safe, instant, offline-ready, no Firestore schema conflicts)
const PLAYLIST_MIX_STORAGE_KEY = 'luna_playlist_mix_v1';
const TRACK_MIX_META_STORAGE_KEY = 'luna_track_mix_meta_v1';

export type PlaylistMixStore = Record<string, PlaylistMixConfig>;
export type TrackMixMetaStore = Record<string, TrackMixMeta>;

export function loadPlaylistMixStore(): PlaylistMixStore {
  try {
    const raw = localStorage.getItem(PLAYLIST_MIX_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as PlaylistMixStore) : {};
  } catch {
    return {};
  }
}

export function savePlaylistMixStore(store: PlaylistMixStore): void {
  try {
    localStorage.setItem(PLAYLIST_MIX_STORAGE_KEY, JSON.stringify(store));
  } catch {
    // ignore storage quota errors
  }
}

export function loadTrackMixMetaStore(): TrackMixMetaStore {
  try {
    const raw = localStorage.getItem(TRACK_MIX_META_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as TrackMixMetaStore) : {};
  } catch {
    return {};
  }
}

export function saveTrackMixMetaStore(store: TrackMixMetaStore): void {
  try {
    localStorage.setItem(TRACK_MIX_META_STORAGE_KEY, JSON.stringify(store));
  } catch {
    // ignore storage quota errors
  }
}
