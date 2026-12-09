import { isValidAudioPayload, sniffAudioMime } from './vaultBridge';

const DEFAULT_INNERTUBE_API_KEY = 'AIzaSyAO_FJ2SlqU8Q4STEHLGCilw_Y9_11qcW8';
const CHUNK_SIZE = 512 * 1024; // 512 KB chunks for fast parallel streaming without throttling
const MAX_AUDIO_BYTES = 80 * 1024 * 1024; // 80 MB safety cap

export interface CapturedAudioEntry {
  bytes: Uint8Array;
  mimeType: string;
  timestamp: number;
}

// In-memory LRU cache of audio captured during live playback or background streaming
const capturedTrackAudioMemory = new Map<string, CapturedAudioEntry>();
const MAX_IN_MEMORY_CAPTURES = 8;

export function setCapturedTrackAudio(
  trackId: string,
  bytes: Uint8Array,
  mimeType = 'audio/mp4'
): void {
  const cleanId = trackId.trim();
  if (!cleanId || !isValidAudioPayload(bytes)) return;

  const resolvedMime = sniffAudioMime(bytes, mimeType);
  if (capturedTrackAudioMemory.size >= MAX_IN_MEMORY_CAPTURES) {
    const oldestKey = capturedTrackAudioMemory.keys().next().value;
    if (oldestKey) capturedTrackAudioMemory.delete(oldestKey);
  }

  capturedTrackAudioMemory.set(cleanId, {
    bytes,
    mimeType: resolvedMime,
    timestamp: Date.now(),
  });
}

export function getCapturedTrackAudio(trackId: string): CapturedAudioEntry | null {
  const cleanId = trackId.trim();
  if (!cleanId) return null;
  const entry = capturedTrackAudioMemory.get(cleanId);
  if (!entry) return null;

  // Max 2-hour validity in memory
  if (Date.now() - entry.timestamp > 2 * 60 * 60 * 1000) {
    capturedTrackAudioMemory.delete(cleanId);
    return null;
  }
  return entry;
}

export function hasCapturedTrackAudio(trackId: string): boolean {
  return Boolean(getCapturedTrackAudio(trackId));
}

export function clearCapturedTrackAudio(trackId?: string): void {
  if (trackId) {
    capturedTrackAudioMemory.delete(trackId.trim());
  } else {
    capturedTrackAudioMemory.clear();
  }
}

interface InnertubeClient {
  name: string;
  id: string;
  version: string;
  ua: string;
  client: Record<string, unknown>;
}

const INNERTUBE_CLIENTS: InnertubeClient[] = [
  {
    name: 'ios',
    id: '5',
    version: '20.11.6',
    ua: 'com.google.ios.youtube/20.11.6 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X)',
    client: {
      clientName: 'IOS',
      clientVersion: '20.11.6',
      deviceMake: 'Apple',
      deviceModel: 'iPhone16,2',
      osName: 'iPhone',
      osVersion: '18.3.2.22D82',
      hl: 'en',
      gl: 'US',
    },
  },
  {
    name: 'android',
    id: '3',
    version: '20.10.38',
    ua: 'com.google.android.youtube/20.10.38 (Linux; U; Android 14) gzip',
    client: {
      clientName: 'ANDROID',
      clientVersion: '20.10.38',
      deviceMake: 'Google',
      deviceModel: 'Pixel 8',
      osName: 'Android',
      osVersion: '14',
      androidSdkVersion: 34,
      hl: 'en',
      gl: 'US',
    },
  },
  {
    name: 'visionos',
    id: '101',
    version: '1.02',
    ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15',
    client: {
      clientName: 'VISIONOS',
      clientVersion: '1.02',
      deviceMake: 'Apple',
      deviceModel: 'RealityDevice17,1',
      osName: 'visionOS',
      osVersion: '26.5.23O471',
      hl: 'en',
      gl: 'US',
    },
  },
  {
    name: 'android_vr',
    id: '28',
    version: '1.65.10',
    ua: 'com.google.android.apps.youtube.vr.oculus/1.65.10 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip',
    client: {
      clientName: 'ANDROID_VR',
      clientVersion: '1.65.10',
      deviceMake: 'Oculus',
      deviceModel: 'Quest 3',
      osName: 'Android',
      osVersion: '12L',
      androidSdkVersion: 32,
      hl: 'en',
      gl: 'US',
    },
  },
];

interface PlayerAudioFormat {
  url: string;
  mimeType: string;
  bitrate: number;
  itag: number;
  contentLength?: number;
}

/**
 * Downloads an audio URL in fast 512KB parallel HTTP Range chunks
 */
export async function downloadAudioStreamRanged(
  url: string,
  userAgent: string,
  totalBytes: number,
  signal?: AbortSignal
): Promise<Uint8Array | null> {
  if (totalBytes <= 0 || totalBytes > MAX_AUDIO_BYTES) return null;

  const numChunks = Math.ceil(totalBytes / CHUNK_SIZE);
  const chunks: (Uint8Array | null)[] = new Array(numChunks).fill(null);
  const workerCount = Math.min(4, numChunks);
  let nextChunkIdx = 0;
  let fatalError = false;

  async function worker() {
    while (!fatalError && !signal?.aborted) {
      const idx = nextChunkIdx++;
      if (idx >= numChunks) break;

      const start = idx * CHUNK_SIZE;
      const end = Math.min(start + CHUNK_SIZE - 1, totalBytes - 1);
      const expectedLen = end - start + 1;

      let fetched: Uint8Array | null = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const resp = await fetch(url, {
            headers: {
              'User-Agent': userAgent,
              Range: `bytes=${start}-${end}`,
            },
            signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10000)]) : AbortSignal.timeout(10000),
          });

          if (!resp.ok && resp.status !== 206) {
            if (resp.status === 403 || resp.status === 404 || resp.status === 410) {
              fatalError = true;
              return;
            }
            continue;
          }

          const buf = await resp.arrayBuffer();
          if (buf.byteLength === expectedLen) {
            fetched = new Uint8Array(buf);
            break;
          }
        } catch {
          // retry once after small backoff
        }
      }

      if (!fetched) {
        fatalError = true;
        return;
      }
      chunks[idx] = fetched;
    }
  }

  await Promise.all(Array.from({ length: workerCount }, worker));
  if (fatalError || signal?.aborted) return null;

  let totalCollected = 0;
  for (const c of chunks) {
    if (!c) return null;
    totalCollected += c.byteLength;
  }
  if (totalCollected !== totalBytes) return null;

  const result = new Uint8Array(totalBytes);
  let offset = 0;
  for (const c of chunks) {
    result.set(c!, offset);
    offset += c!.byteLength;
  }
  return result;
}

/**
 * Resolves player candidates from YouTube Innertube directly in the frontend browser context
 */
async function resolveInnertubeCandidate(
  videoId: string,
  innertubeApiKey = DEFAULT_INNERTUBE_API_KEY
): Promise<{ client: InnertubeClient; format: PlayerAudioFormat } | null> {
  const promises = INNERTUBE_CLIENTS.map(async (ic) => {
    const resp = await fetch(
      `https://youtubei.googleapis.com/youtubei/v1/player?key=${encodeURIComponent(innertubeApiKey)}&prettyPrint=false`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': ic.ua,
          'X-Goog-Api-Format-Version': '2',
          'X-YouTube-Client-Name': ic.id,
          'X-YouTube-Client-Version': ic.version,
        },
        body: JSON.stringify({
          videoId,
          contentCheckOk: true,
          racyCheckOk: true,
          context: { client: ic.client },
        }),
        signal: AbortSignal.timeout(4500),
      }
    );

    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const json = (await resp.json()) as {
      playabilityStatus?: { status?: string };
      streamingData?: {
        adaptiveFormats?: Array<{
          url?: string;
          mimeType?: string;
          bitrate?: number;
          itag?: number;
          contentLength?: string;
        }>;
      };
    };

    if (json.playabilityStatus?.status !== 'OK') {
      throw new Error(json.playabilityStatus?.status || 'NOT_OK');
    }

    const audioFormats = (json.streamingData?.adaptiveFormats || []).filter(
      (f): f is Required<Pick<typeof f, 'url' | 'mimeType' | 'bitrate' | 'itag'>> & typeof f =>
        typeof f.url === 'string' &&
        !f.url.includes('sabr=1') &&
        (f.mimeType || '').startsWith('audio/')
    );

    if (audioFormats.length === 0) throw new Error('NO_AUDIO');

    // Prefer high-bitrate M4A (140) or WebM (251)
    audioFormats.sort((a, b) => {
      const aScore = (b.bitrate || 0) + (a.itag === 140 ? 30000 : 0);
      const bScore = (a.bitrate || 0) + (b.itag === 140 ? 30000 : 0);
      return aScore - bScore;
    });

    const best = audioFormats[0];
    const cl = Number(best.contentLength || 0);

    return {
      client: ic,
      format: {
        url: best.url,
        mimeType: best.mimeType,
        bitrate: best.bitrate,
        itag: best.itag,
        contentLength: cl > 0 ? cl : undefined,
      },
    };
  });

  try {
    return await Promise.any(promises);
  } catch {
    return null;
  }
}

/**
 * Primary In-App Stream Capture:
 * 1. Checks in-memory captured audio from active/recent playback
 * 2. Directly streams chunks from verified client profiles in-app
 * 3. Falls back to stream proxy or mirrors if direct is restricted
 */
export async function captureTrackAudioInApp(
  trackId: string,
  preset = 'auto',
  customProxyUrl?: string
): Promise<{ ok: boolean; bytes?: Uint8Array; mimeType?: string; provider?: string; error?: string }> {
  const cleanId = trackId.trim();
  if (!cleanId) return { ok: false, error: 'Invalid track ID' };

  // 1. Instant save from in-memory stream capture (e.g. while or after playing)
  const mem = getCapturedTrackAudio(cleanId);
  if (mem && isValidAudioPayload(mem.bytes)) {
    return {
      ok: true,
      bytes: mem.bytes,
      mimeType: mem.mimeType,
      provider: 'inapp_stream_memory',
    };
  }

  // 2. Direct browser-context parallel Innertube extraction
  try {
    const resolved = await resolveInnertubeCandidate(cleanId);
    if (resolved?.format.url && resolved.format.contentLength) {
      const bytes = await downloadAudioStreamRanged(
        resolved.format.url,
        resolved.client.ua,
        resolved.format.contentLength
      );
      if (bytes && isValidAudioPayload(bytes)) {
        const mime = sniffAudioMime(bytes, resolved.format.mimeType);
        setCapturedTrackAudio(cleanId, bytes, mime);
        return {
          ok: true,
          bytes,
          mimeType: mime,
          provider: `inapp_direct_${resolved.client.name}`,
        };
      }
    }
  } catch {
    // Continue to proxy/mirror fallbacks
  }

  // 3. Fallback: Stream Proxy or Mirror Fetch
  const base = (customProxyUrl || '').trim().replace(/\/+$/, '');
  const proxyUrl = base
    ? `${base}/api/newpipe/stream-audio/${encodeURIComponent(cleanId)}?preset=${encodeURIComponent(preset)}`
    : `/api/newpipe/stream-audio/${encodeURIComponent(cleanId)}?preset=${encodeURIComponent(preset)}`;

  try {
    const resp = await fetch(proxyUrl, { signal: AbortSignal.timeout(35000) });
    const ct = resp.headers.get('content-type') || '';
    if (resp.ok && !ct.includes('text/html') && !ct.includes('application/json')) {
      const buf = await resp.arrayBuffer();
      const u8 = new Uint8Array(buf);
      if (isValidAudioPayload(u8)) {
        const mime = sniffAudioMime(u8, ct || 'audio/mp4');
        setCapturedTrackAudio(cleanId, u8, mime);
        return {
          ok: true,
          bytes: u8,
          mimeType: mime,
          provider: 'inapp_stream_proxy',
        };
      }
    }
  } catch {
    // Fallback failed
  }

  return {
    ok: false,
    error: 'In-app stream capture could not extract a valid audio stream. Play the track once in the player to capture it live.',
  };
}
