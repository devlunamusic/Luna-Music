import type { CrossfadeCurve, Track } from '../types/music';

export type MixPresetId =
  | 'custom'
  | 'auto'
  | 'fade'
  | 'rise'
  | 'blend'
  | 'wave'
  | 'bass_swap'
  | 'hard_cut';

export type MixEqMode = 'none' | 'bass_swap' | 'three_band_fade' | 'bass_dip';
export type MixFilterMode = 'none' | 'highpass_sweep' | 'lowpass_dip';

export interface MixTransition {
  preset: MixPresetId;
  durationSec: number; // 0..24
  curve: CrossfadeCurve;
  eqSweep: boolean;
  eqMode?: MixEqMode;
  filterMode?: MixFilterMode;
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
  curve: CrossfadeCurve;
  eqSweep: boolean;
  eqMode: MixEqMode;
  filterMode: MixFilterMode;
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
}

export const MIX_EQ_OPTIONS: Array<{ id: MixEqMode; label: string }> = [
  { id: 'none', label: 'None' },
  { id: 'three_band_fade', label: '3-band fade' },
  { id: 'bass_swap', label: 'Bass swap' },
  { id: 'bass_dip', label: 'Bass dip' },
];

export const MIX_FILTER_OPTIONS: Array<{ id: MixFilterMode; label: string }> = [
  { id: 'none', label: 'None' },
  { id: 'highpass_sweep', label: 'High-pass sweep' },
  { id: 'lowpass_dip', label: 'Low-pass dip' },
];

export const MIX_PRESETS: MixPresetMeta[] = [
  {
    id: 'custom',
    label: 'Custom',
    shortDesc: 'Fine-tune volume, EQ, filter, and track overlap',
    defaultDuration: 8,
    defaultCurve: 'equal_power',
    defaultEqSweep: true,
    defaultEqMode: 'three_band_fade',
    defaultFilterMode: 'none',
  },
  {
    id: 'auto',
    label: 'Auto',
    shortDesc: 'Adapts transition to tempo and key',
    defaultDuration: 8,
    defaultCurve: 'equal_power',
    defaultEqSweep: true,
    defaultEqMode: 'three_band_fade',
    defaultFilterMode: 'none',
  },
  {
    id: 'fade',
    label: 'Fade',
    shortDesc: 'Gentle smooth volume fade',
    defaultDuration: 6,
    defaultCurve: 'smooth',
    defaultEqSweep: false,
    defaultEqMode: 'none',
    defaultFilterMode: 'none',
  },
  {
    id: 'rise',
    label: 'Rise',
    shortDesc: 'High-pass sweep out into the next drop',
    defaultDuration: 6,
    defaultCurve: 'smooth',
    defaultEqSweep: true,
    defaultEqMode: 'bass_dip',
    defaultFilterMode: 'highpass_sweep',
  },
  {
    id: 'blend',
    label: 'Blend',
    shortDesc: 'Balanced overlap with soft 3-band EQ fade',
    defaultDuration: 8,
    defaultCurve: 'equal_power',
    defaultEqSweep: true,
    defaultEqMode: 'three_band_fade',
    defaultFilterMode: 'none',
  },
  {
    id: 'wave',
    label: 'Wave',
    shortDesc: 'Swooping low-pass filter wave into incoming groove',
    defaultDuration: 8,
    defaultCurve: 'smooth',
    defaultEqSweep: true,
    defaultEqMode: 'bass_dip',
    defaultFilterMode: 'lowpass_dip',
  },
  {
    id: 'bass_swap',
    label: 'Bass Swap',
    shortDesc: 'DJ-style low-end switch halfway through',
    defaultDuration: 8,
    defaultCurve: 'equal_power',
    defaultEqSweep: true,
    defaultEqMode: 'bass_swap',
    defaultFilterMode: 'none',
  },
  {
    id: 'hard_cut',
    label: 'Hard Cut',
    shortDesc: 'Instant switch with zero overlap',
    defaultDuration: 0,
    defaultCurve: 'linear',
    defaultEqSweep: false,
    defaultEqMode: 'none',
    defaultFilterMode: 'none',
  },
];

export const DEFAULT_TRANSITION: MixTransition = {
  preset: 'auto',
  durationSec: 8,
  curve: 'equal_power',
  eqSweep: true,
  eqMode: 'three_band_fade',
  filterMode: 'none',
  inOffsetSec: 0,
};

export function getTransitionKey(fromTrackId: string, toTrackId: string): string {
  return `${fromTrackId}->${toTrackId}`;
}

export function getPresetMeta(id: MixPresetId): MixPresetMeta {
  return MIX_PRESETS.find((p) => p.id === id) ?? MIX_PRESETS[0];
}

export function formatBarsLabel(durationSec: number, bpm?: number): string {
  if (durationSec <= 0) return 'Cut';
  if (bpm && bpm >= 55 && bpm <= 220) {
    const secPerBar = (60 / bpm) * 4;
    const bars = Math.max(1, Math.round(durationSec / secPerBar));
    return `${bars} ${bars === 1 ? 'bar' : 'bars'}`;
  }
  const rounded = Math.round(durationSec * 2) / 2;
  return `${rounded}s`;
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

export function resolveMixTransition(
  transition: MixTransition | undefined | null,
  fromMeta?: TrackMixMeta | null,
  toMeta?: TrackMixMeta | null
): ResolvedMixTransition {
  const base = transition ?? DEFAULT_TRANSITION;
  const clampedIn = Math.max(0, Math.min(60, Math.round((base.inOffsetSec ?? 0) * 10) / 10));

  if (base.preset !== 'auto') {
    if (base.preset === 'hard_cut') {
      return {
        preset: 'hard_cut',
        durationSec: 0,
        curve: 'linear',
        eqSweep: false,
        eqMode: 'none',
        filterMode: 'none',
        outOffsetSec: 0,
        inOffsetSec: clampedIn,
        isAuto: false,
      };
    }
    const presetMeta = getPresetMeta(base.preset);
    const dur = Math.max(1, Math.min(24, Math.round(base.durationSec * 2) / 2));
    const eqMode = base.eqMode ?? presetMeta.defaultEqMode;
    const filterMode = base.filterMode ?? presetMeta.defaultFilterMode;
    const outOffsetSec =
      typeof base.outOffsetSec === 'number' && Number.isFinite(base.outOffsetSec)
        ? Math.max(dur, Math.min(60, Math.round(base.outOffsetSec * 10) / 10))
        : dur;
    return {
      preset: base.preset,
      durationSec: dur,
      curve: base.curve,
      eqSweep: eqMode !== 'none' || filterMode !== 'none' || base.eqSweep,
      eqMode,
      filterMode,
      outOffsetSec,
      inOffsetSec: clampedIn,
      isAuto: false,
    };
  }

  // Smart Auto selection based on BPM & harmonic key compatibility
  const keyComp = compareKeys(fromMeta, toMeta);
  const bpmComp = compareBpm(fromMeta, toMeta);
  const absBpmDiff = bpmComp.diff === null ? null : Math.abs(bpmComp.diff);

  if (
    (keyComp.status === 'exact' || keyComp.status === 'harmonic') &&
    absBpmDiff !== null &&
    absBpmDiff <= 6
  ) {
    return {
      preset: 'bass_swap',
      durationSec: 8,
      curve: 'equal_power',
      eqSweep: true,
      eqMode: 'bass_swap',
      filterMode: 'none',
      outOffsetSec: 8,
      inOffsetSec: clampedIn,
      isAuto: true,
    };
  }
  if (absBpmDiff !== null && absBpmDiff >= 18) {
    return {
      preset: 'rise',
      durationSec: 6,
      curve: 'smooth',
      eqSweep: true,
      eqMode: 'bass_dip',
      filterMode: 'highpass_sweep',
      outOffsetSec: 6,
      inOffsetSec: clampedIn,
      isAuto: true,
    };
  }
  if (keyComp.status === 'contrast') {
    return {
      preset: 'fade',
      durationSec: 6,
      curve: 'smooth',
      eqSweep: false,
      eqMode: 'none',
      filterMode: 'none',
      outOffsetSec: 6,
      inOffsetSec: clampedIn,
      isAuto: true,
    };
  }
  return {
    preset: 'blend',
    durationSec: 8,
    curve: 'equal_power',
    eqSweep: true,
    eqMode: 'three_band_fade',
    filterMode: 'none',
    outOffsetSec: 8,
    inOffsetSec: clampedIn,
    isAuto: true,
  };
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
