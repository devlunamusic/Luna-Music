import { invoke } from '@tauri-apps/api/core';
import { BotGuardClient } from 'bgutils-js/botguard';
import { buildURL, GOOG_API_KEY } from 'bgutils-js/utils';
import { WebPoMinter } from 'bgutils-js/webpo';
import { Innertube, Platform, type Types } from 'youtubei.js/web';

export interface LinerProfile {
  clientName: string;
  clientVersion: string;
  clientIdHeader: string;
  origin: string;
  userAgent: string;
  includeUserAgentInContext?: boolean;
  requiresJsPlayer?: boolean;
  extraContext?: Record<string, unknown>;
}

export const TV_PROFILE: LinerProfile = {
  clientName: 'TVHTML5',
  clientVersion: '7.20260707.07.00',
  clientIdHeader: '7',
  origin: 'https://www.youtube.com',
  userAgent:
    'Mozilla/5.0 (ChromiumStylePlatform) Cobalt/25.lts.30.1034943-gold (unlike Gecko), Unknown_TV_Unknown_0/Unknown (Unknown, Unknown)',
  includeUserAgentInContext: true,
  requiresJsPlayer: true,
};

export const VISIONOS_PROFILE: LinerProfile = {
  clientName: 'VISIONOS',
  clientVersion: '1.02',
  clientIdHeader: '101',
  origin: 'https://www.youtube.com',
  userAgent:
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15',
  includeUserAgentInContext: true,
  extraContext: {
    osName: 'visionOS',
    osVersion: '26.5.23O471',
    deviceMake: 'Apple',
    deviceModel: 'RealityDevice17,1',
  },
};

export const ANDROID_VR_PROFILE: LinerProfile = {
  clientName: 'ANDROID_VR',
  clientVersion: '1.65.10',
  clientIdHeader: '28',
  origin: 'https://www.youtube.com',
  userAgent:
    'com.google.android.apps.youtube.vr.oculus/1.65.10 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip',
  includeUserAgentInContext: true,
  extraContext: {
    osName: 'Android',
    osVersion: '12L',
    deviceMake: 'Oculus',
    deviceModel: 'Quest 3',
    androidSdkVersion: 32,
  },
};

export const IOS_PROFILE: LinerProfile = {
  clientName: 'IOS',
  clientVersion: '20.10.4',
  clientIdHeader: '5',
  origin: 'https://www.youtube.com',
  userAgent: 'com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X)',
  includeUserAgentInContext: false,
  extraContext: {
    deviceMake: 'Apple',
    deviceModel: 'iPhone16,2',
    osName: 'iPhone',
    osVersion: '18.3.2.22D82',
  },
};

export const ANDROID_PROFILE: LinerProfile = {
  clientName: 'ANDROID',
  clientVersion: '20.10.38',
  clientIdHeader: '3',
  origin: 'https://www.youtube.com',
  userAgent: 'com.google.android.youtube/20.10.38 (Linux; U; Android 14) gzip',
  includeUserAgentInContext: false,
  extraContext: {
    deviceMake: 'Google',
    deviceModel: 'Pixel 8',
    osName: 'Android',
    osVersion: '14',
    androidSdkVersion: 34,
  },
};

export const LINER_PLAYBACK_PROFILES: readonly LinerProfile[] = [
  VISIONOS_PROFILE,
  TV_PROFILE,
  ANDROID_VR_PROFILE,
  IOS_PROFILE,
  ANDROID_PROFILE,
];

interface AudioFormat {
  itag: number;
  url: string;
  mimeType: string;
  bitrate: number;
  contentLength?: number;
  signatureCipher?: string;
}

export interface ResolvedLinerStream {
  url: string;
  mimeType: string;
  bitrate: number;
  itag: number;
  contentLength?: number;
  clientName: string;
  userAgent?: string;
}

const DEFAULT_CHUNK_SIZE = 1024 * 1024;
const DEFAULT_CONCURRENCY = 4;
const MAX_CHUNK_ATTEMPTS = 3;
const PROBE_OFFSET = 1_048_576 + 4096;
const WEB_CLIENT_VERSION = '2.20250925.01.00';
const BG_REQUEST_KEY = 'O43z0dpjhgX20SCx4KAo';
const REFRESH_MARGIN_MS = 10 * 60 * 1000;
const DEFAULT_TTL_SECONDS = 6 * 60 * 60;
const WEB_REMIX_COOLDOWN_MS = 5 * 60 * 1000;
const WEB_REMIX_FAILURES_BEFORE_COOLDOWN = 3;

let evaluatorInstalled = false;
let lastWorkingProfile: LinerProfile | null = null;
let cachedVisitorData: { value: string; expiresAt: number } | null = null;
let visitorDataPromise: Promise<string> | null = null;
let webRemixRetryAt = 0;
let webRemixFailures = 0;

interface WebRemixSession {
  visitorData: string;
  innertube: Innertube;
}
let sessionPromise: Promise<WebRemixSession> | null = null;

interface MinterEntry {
  minter: WebPoMinter;
  expiresAt: number;
}
let cachedMinter: MinterEntry | null = null;
let pendingMinter: Promise<MinterEntry> | null = null;

function base64ToUint8Array(b64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function isTauriEnv(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

async function nativeBridgeFetch(
  input: RequestInfo | URL,
  init?: RequestInit
): Promise<Response> {
  if (!isTauriEnv()) {
    return fetch(input, init);
  }

  let url: string;
  let method = 'GET';
  const headers: Record<string, string> = {};
  let bodyStr: string | null = null;

  if (input instanceof Request) {
    url = input.url;
    method = init?.method || input.method || 'GET';
    input.headers.forEach((v, k) => {
      headers[k] = v;
    });
    if (!init?.body && method !== 'GET' && method !== 'HEAD') {
      try {
        const txt = await input.clone().text();
        if (txt) bodyStr = txt;
      } catch {
        // ignore unreadable body
      }
    }
  } else {
    url = typeof input === 'string' ? input : input.toString();
    if (init?.method) method = init.method;
  }

  if (init?.headers) {
    const h = new Headers(init.headers);
    h.forEach((v, k) => {
      headers[k] = v;
    });
  }

  if (init?.body !== undefined && init.body !== null) {
    if (typeof init.body === 'string') {
      bodyStr = init.body;
    } else if (init.body instanceof Uint8Array || init.body instanceof ArrayBuffer) {
      const view = init.body instanceof Uint8Array ? init.body : new Uint8Array(init.body);
      bodyStr = new TextDecoder().decode(view);
    } else {
      bodyStr = String(init.body);
    }
  }

  if (init?.signal?.aborted) {
    throw init.signal.reason ?? new DOMException('Aborted', 'AbortError');
  }

  const res = await invoke<{
    status: number;
    headers: Record<string, string>;
    body_base64: string;
  }>('vault_http_request', {
    url,
    method: method.toUpperCase(),
    headers,
    body: bodyStr,
    timeoutSecs: 25,
  });

  if (init?.signal?.aborted) {
    throw init.signal.reason ?? new DOMException('Aborted', 'AbortError');
  }

  const bytes = res.body_base64 ? base64ToUint8Array(res.body_base64) : new Uint8Array(0);
  const respHeaders = new Headers();
  for (const [k, v] of Object.entries(res.headers || {})) {
    try {
      respHeaders.set(k, v);
    } catch {
      // skip disallowed header names
    }
  }

  // Response constructor rejects body for 204/304
  const emptyBodyStatus = res.status === 204 || res.status === 304;
  return new Response(emptyBodyStatus ? null : bytes, {
    status: res.status || 200,
    headers: respHeaders,
  });
}

function installPlayerEvaluator(): void {
  if (evaluatorInstalled) return;
  Platform.shim.eval = async (data: Types.BuildScriptResult, env: Record<string, Types.VMPrimative>) => {
    const fn = new Function(
      '__linerN',
      '__linerSp',
      '__linerSig',
      `${data.output}\nreturn process(__linerN, __linerSp, __linerSig);`
    ) as (n: string, sp: string, sig: string) => unknown;

    const result = fn(String(env.n ?? ''), String(env.sp ?? ''), String(env.sig ?? ''));
    const out: Record<string, string> = {};
    if (result && typeof result === 'object') {
      for (const [k, v] of Object.entries(result)) {
        if (typeof v === 'string') out[k] = v;
      }
    }
    return out;
  };
  evaluatorInstalled = true;
}

async function getClientVisitorData(): Promise<string> {
  if (cachedVisitorData && Date.now() < cachedVisitorData.expiresAt && cachedVisitorData.value) {
    return cachedVisitorData.value;
  }
  if (!visitorDataPromise) {
    visitorDataPromise = (async () => {
      const resp = await nativeBridgeFetch('https://www.youtube.com/youtubei/v1/visitor_id?prettyPrint=false', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'https://www.youtube.com',
        },
        body: JSON.stringify({
          context: {
            client: {
              clientName: 'WEB',
              clientVersion: '2.20250925.01.00',
              hl: 'en',
              gl: 'US',
            },
          },
        }),
      });
      if (!resp.ok) {
        throw new Error(`visitor_id returned HTTP ${resp.status}`);
      }
      const json = (await resp.json()) as { responseContext?: { visitorData?: string } };
      const vd = json.responseContext?.visitorData || '';
      if (!vd) throw new Error('YouTube returned empty visitorData');
      cachedVisitorData = { value: vd, expiresAt: Date.now() + 15 * 60 * 1000 };
      return vd;
    })().finally(() => {
      visitorDataPromise = null;
    });
  }
  return visitorDataPromise;
}

function resetClientVisitorData(): void {
  cachedVisitorData = null;
  visitorDataPromise = null;
}

async function getWebRemixSession(visitorData: string): Promise<WebRemixSession> {
  const existing = sessionPromise ? await sessionPromise.catch(() => null) : null;
  if (existing && existing.visitorData === visitorData) {
    return existing;
  }
  sessionPromise = Innertube.create({
    visitor_data: visitorData,
    user_agent: navigator.userAgent,
    generate_session_locally: true,
    retrieve_player: true,
    fetch: (input, init) => nativeBridgeFetch(input, { ...init, credentials: 'omit' }),
  }).then((innertube) => ({ visitorData, innertube }));
  sessionPromise.catch(() => {
    sessionPromise = null;
  });
  return sessionPromise;
}

interface RawChallenge {
  interpreterUrl?: {
    privateDoNotAccessOrElseTrustedResourceUrlWrappedValue?: string;
  };
  interpreterJavascript?: {
    privateDoNotAccessOrElseSafeScriptWrappedValue?: string;
  };
  program?: string;
  globalName?: string;
}

async function createBotGuardMinter(): Promise<MinterEntry> {
  const challengeResp = await nativeBridgeFetch('https://www.youtube.com/youtubei/v1/att/get?prettyPrint=false', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: 'https://www.youtube.com',
    },
    body: JSON.stringify({
      context: {
        client: {
          clientName: 'WEB',
          clientVersion: WEB_CLIENT_VERSION,
          hl: 'en',
          gl: 'US',
        },
      },
      engagementType: 'ENGAGEMENT_TYPE_UNBOUND',
    }),
  });
  if (!challengeResp.ok) {
    throw new Error(`att/get returned HTTP ${challengeResp.status}`);
  }
  const challengeBody = (await challengeResp.json()) as { bgChallenge?: RawChallenge };
  const raw = challengeBody.bgChallenge;
  const interpreterUrl = raw?.interpreterUrl?.privateDoNotAccessOrElseTrustedResourceUrlWrappedValue;
  const interpreterScript = raw?.interpreterJavascript?.privateDoNotAccessOrElseSafeScriptWrappedValue;
  if (!raw?.program || !raw.globalName || !(interpreterUrl || interpreterScript)) {
    throw new Error('BotGuard challenge missing fields');
  }

  let scriptCode = interpreterScript;
  if (!scriptCode && interpreterUrl) {
    const absUrl = interpreterUrl.startsWith('//') ? `https:${interpreterUrl}` : interpreterUrl;
    const jsResp = await nativeBridgeFetch(absUrl);
    if (!jsResp.ok) throw new Error(`BotGuard interpreter HTTP ${jsResp.status}`);
    scriptCode = await jsResp.text();
  }
  if (scriptCode) {
    new Function(scriptCode)();
  }

  const botguard = await BotGuardClient.create({
    program: raw.program,
    globalName: raw.globalName,
    globalObject: globalThis as Record<string, unknown>,
  });
  const webPoSignalOutput: Parameters<typeof WebPoMinter.create>[1] = [];
  const botguardResponse = await botguard.snapshot({ webPoSignalOutput });

  const itResp = await nativeBridgeFetch(buildURL('GenerateIT', true), {
    method: 'POST',
    headers: {
      'content-type': 'application/json+protobuf',
      'x-goog-api-key': GOOG_API_KEY,
      'x-user-agent': 'grpc-web-javascript/0.1',
    },
    body: JSON.stringify([BG_REQUEST_KEY, botguardResponse]),
  });
  if (!itResp.ok) {
    throw new Error(`GenerateIT returned HTTP ${itResp.status}`);
  }
  const [token, ttlSeconds] = (await itResp.json()) as [string | null, number?];
  if (!token) {
    throw new Error('GenerateIT returned empty integrity token');
  }

  const minter = await WebPoMinter.create(
    { integrityToken: token.replace(/\+/g, '-').replace(/\//g, '_') },
    webPoSignalOutput
  );
  const ttlMs = (ttlSeconds && ttlSeconds > 0 ? ttlSeconds : DEFAULT_TTL_SECONDS) * 1000;
  return {
    minter,
    expiresAt: Date.now() + Math.max(ttlMs - REFRESH_MARGIN_MS, 60_000),
  };
}

async function mintWebPoToken(identifier: string): Promise<string | null> {
  if (typeof document === 'undefined') return null;
  try {
    if (!cachedMinter || Date.now() >= cachedMinter.expiresAt) {
      pendingMinter ??= createBotGuardMinter()
        .then((entry) => {
          cachedMinter = entry;
          return entry;
        })
        .finally(() => {
          pendingMinter = null;
        });
      cachedMinter = await pendingMinter;
    }
    return await cachedMinter.minter.mintAsWebsafeString(identifier);
  } catch {
    cachedMinter = null;
    return null;
  }
}

function selectBestFormat(formats: AudioFormat[], quality: string = 'best'): AudioFormat | null {
  if (formats.length === 0) return null;
  const order =
    quality === 'saver'
      ? [139, 249, 250, 140, 251]
      : quality === 'balanced'
        ? [140, 250, 251, 139, 249]
        : [140, 251, 250, 139, 249];

  for (const itag of order) {
    const match = formats.find((f) => f.itag === itag);
    if (match) return match;
  }

  const sorted = [...formats].sort((a, b) => {
    const aMp4 = a.mimeType.includes('mp4') ? 1 : 0;
    const bMp4 = b.mimeType.includes('mp4') ? 1 : 0;
    if (aMp4 !== bMp4) return bMp4 - aMp4;
    return quality === 'saver' ? a.bitrate - b.bitrate : b.bitrate - a.bitrate;
  });
  return sorted[0] ?? null;
}

export function isGoogleVideoUrl(url: string): boolean {
  try {
    return new URL(url).hostname.endsWith('.googlevideo.com');
  } catch {
    return false;
  }
}

export async function assertStreamReachable(
  url: string,
  contentLength?: number,
  userAgent?: string,
  signal?: AbortSignal
): Promise<void> {
  const probe = new URL(url);
  const offset = contentLength && contentLength > PROBE_OFFSET ? PROBE_OFFSET : 0;
  probe.searchParams.set('range', `${offset}-${offset}`);

  const headers: Record<string, string> = {};
  if (userAgent) headers['User-Agent'] = userAgent;

  const response = await nativeBridgeFetch(probe.toString(), {
    headers,
    signal,
  });
  await response.body?.cancel().catch(() => undefined);
  if (!response.ok) {
    throw new Error(`stream url rejected with HTTP ${response.status}`);
  }
}

function withQueryRange(url: string, start: number, end: number): string {
  const parsed = new URL(url);
  parsed.searchParams.set('range', `${start}-${end}`);
  return parsed.toString();
}

async function runWorkerPool<T>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<void>
): Promise<void> {
  let nextIdx = 0;
  const count = Math.min(concurrency, items.length);
  await Promise.all(
    Array.from({ length: count }, async () => {
      while (nextIdx < items.length) {
        const idx = nextIdx++;
        await worker(items[idx]);
      }
    })
  );
}

async function fetchGoogleVideoChunk(
  url: string,
  start: number,
  end: number,
  userAgent?: string,
  signal?: AbortSignal
): Promise<Uint8Array> {
  const expected = end - start + 1;
  let lastError: unknown = null;
  const headers: Record<string, string> = {};
  if (userAgent) headers['User-Agent'] = userAgent;

  for (let attempt = 0; attempt < MAX_CHUNK_ATTEMPTS; attempt++) {
    try {
      const response = await nativeBridgeFetch(withQueryRange(url, start, end), {
        headers,
        signal,
      });
      if (!response.ok) {
        throw new Error(`chunk ${start}-${end} returned HTTP ${response.status}`);
      }
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.byteLength !== expected) {
        throw new Error(`chunk ${start}-${end} returned ${bytes.byteLength} of ${expected} bytes`);
      }
      return bytes;
    } catch (err) {
      if (signal?.aborted) throw err;
      lastError = err;
    }
  }
  throw lastError;
}

export async function downloadAudioBytesLiner(
  url: string,
  options: {
    contentLength?: number;
    userAgent?: string;
    signal?: AbortSignal;
    chunkSize?: number;
    concurrency?: number;
  } = {}
): Promise<Uint8Array<ArrayBuffer> | null> {
  const total = options.contentLength;
  if (total && total > 0 && isGoogleVideoUrl(url)) {
    const chunkSize = options.chunkSize ?? DEFAULT_CHUNK_SIZE;
    const starts = Array.from(
      { length: Math.ceil(total / chunkSize) },
      (_, index) => index * chunkSize
    );
    const output = new Uint8Array(total);
    await runWorkerPool(starts, options.concurrency ?? DEFAULT_CONCURRENCY, async (start) => {
      const end = Math.min(start + chunkSize, total) - 1;
      const chunk = await fetchGoogleVideoChunk(url, start, end, options.userAgent, options.signal);
      output.set(chunk, start);
    });
    return output.byteLength > 0 ? output : null;
  }

  const headers: Record<string, string> = {};
  if (options.userAgent) headers['User-Agent'] = options.userAgent;
  const response = await nativeBridgeFetch(url, { headers, signal: options.signal });
  if (!response.ok && response.status !== 206) return null;
  const cl = Number(response.headers.get('content-length') || 0);
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (Number.isFinite(cl) && cl > 0 && bytes.byteLength < cl) return null;
  return bytes.byteLength > 0 ? bytes : null;
}

async function resolveViaWebRemix(
  videoId: string,
  quality: string,
  signal?: AbortSignal
): Promise<ResolvedLinerStream | null> {
  if (Date.now() < webRemixRetryAt) return null;

  installPlayerEvaluator();
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const [poToken, visitorData] = await Promise.all([
        mintWebPoToken(videoId),
        getClientVisitorData().catch(() => ''),
      ]);
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');

      const { innertube } = await getWebRemixSession(visitorData);
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');

      const info = await innertube.getBasicInfo(videoId, {
        client: 'YTMUSIC',
        ...(poToken ? { po_token: poToken } : {}),
      });
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');

      const status = info.playability_status?.status;
      if (status !== 'OK') {
        throw new Error(info.playability_status?.reason || `WEB_REMIX: ${status}`);
      }

      const audioFormats = (info.streaming_data?.adaptive_formats ?? []).filter(
        (f) => f.has_audio && !f.has_video && f.mime_type.startsWith('audio/')
      );
      const candidates: AudioFormat[] = audioFormats.map((f) => ({
        itag: f.itag,
        url: '',
        mimeType: f.mime_type,
        bitrate: f.bitrate || f.average_bitrate || 0,
        ...(Number(f.content_length) > 0 ? { contentLength: Number(f.content_length) } : {}),
      }));

      const best = selectBestFormat(candidates, quality);
      const source = best ? audioFormats.find((f) => f.itag === best.itag) : undefined;
      if (!best || !source) throw new Error('WEB_REMIX returned no audio formats');

      let urlStr = await source.decipher(innertube.session.player);
      if (poToken) {
        const parsed = new URL(urlStr);
        parsed.searchParams.set('pot', poToken);
        urlStr = parsed.toString();
      }

      await assertStreamReachable(urlStr, best.contentLength, undefined, signal);
      webRemixFailures = 0;
      return {
        url: urlStr,
        mimeType: best.mimeType.split(';')[0]?.trim() || 'audio/mp4',
        bitrate: best.bitrate || 128000,
        itag: best.itag,
        contentLength: best.contentLength,
        clientName: 'WEB_REMIX',
      };
    } catch (err) {
      if (signal?.aborted) throw err;
      sessionPromise = null;
      resetClientVisitorData();
    }
  }

  webRemixFailures += 1;
  if (webRemixFailures >= WEB_REMIX_FAILURES_BEFORE_COOLDOWN) {
    webRemixRetryAt = Date.now() + WEB_REMIX_COOLDOWN_MS;
    webRemixFailures = 0;
  }
  return null;
}

async function resolveWithLinerProfile(
  videoId: string,
  profile: LinerProfile,
  quality: string,
  signal?: AbortSignal
): Promise<ResolvedLinerStream> {
  let player: Innertube['session']['player'] | null = null;
  if (profile.requiresJsPlayer) {
    installPlayerEvaluator();
    const visitorData = await getClientVisitorData().catch(() => '');
    const { innertube } = await getWebRemixSession(visitorData);
    player = innertube.session.player;
  }

  const postPlayer = async (vd: string) => {
    const clientPayload: Record<string, unknown> = {
      clientName: profile.clientName,
      clientVersion: profile.clientVersion,
      hl: 'en',
      gl: 'US',
      ...(profile.includeUserAgentInContext ? { userAgent: profile.userAgent } : {}),
      ...(vd ? { visitorData: vd } : {}),
      ...(profile.extraContext || {}),
    };

    const body: Record<string, unknown> = {
      videoId,
      contentCheckOk: true,
      racyCheckOk: true,
      context: { client: clientPayload },
      ...(player?.signature_timestamp
        ? {
            playbackContext: {
              contentPlaybackContext: {
                signatureTimestamp: player.signature_timestamp,
              },
            },
          }
        : {}),
    };

    const headers: Record<string, string> = {
      'content-type': 'application/json',
      origin: profile.origin,
      'user-agent': profile.userAgent,
      'x-youtube-client-name': profile.clientIdHeader,
      'x-youtube-client-version': profile.clientVersion,
    };
    if (vd) headers['x-goog-visitor-id'] = vd;

    const resp = await nativeBridgeFetch('https://www.youtube.com/youtubei/v1/player?prettyPrint=false', {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal,
    });
    if (!resp.ok) {
      throw new Error(`${profile.clientName} returned HTTP ${resp.status}`);
    }
    return (await resp.json()) as {
      playabilityStatus?: { status?: string; reason?: string };
      streamingData?: { adaptiveFormats?: Array<Record<string, unknown>> };
    };
  };

  let visitorData = await getClientVisitorData().catch(() => '');
  let response = await postPlayer(visitorData);

  if (response.playabilityStatus?.status === 'LOGIN_REQUIRED') {
    resetClientVisitorData();
    visitorData = await getClientVisitorData().catch(() => '');
    response = await postPlayer(visitorData);
  }

  if (response.playabilityStatus?.status !== 'OK') {
    throw new Error(
      response.playabilityStatus?.reason ||
        `Playability status ${String(response.playabilityStatus?.status || 'UNKNOWN')}`
    );
  }

  const rawFormats = response.streamingData?.adaptiveFormats || [];
  const candidates: AudioFormat[] = [];
  for (const fmt of rawFormats) {
    const itag = typeof fmt.itag === 'number' ? fmt.itag : 0;
    const mimeType = typeof fmt.mimeType === 'string' ? fmt.mimeType : '';
    const url = typeof fmt.url === 'string' ? fmt.url : '';
    const signatureCipher =
      typeof fmt.signatureCipher === 'string' ? fmt.signatureCipher : undefined;
    if (!itag || !mimeType.startsWith('audio/')) continue;
    if (!url && !(player && signatureCipher)) continue;
    const bitrate =
      typeof fmt.bitrate === 'number' ? fmt.bitrate : Number(fmt.averageBitrate) || 128000;
    const contentLength = Number(fmt.contentLength);
    candidates.push({
      itag,
      url,
      mimeType,
      bitrate,
      ...(Number.isFinite(contentLength) && contentLength > 0 ? { contentLength } : {}),
      ...(signatureCipher ? { signatureCipher } : {}),
    });
  }

  const best = selectBestFormat(candidates, quality);
  if (!best) {
    throw new Error(`${profile.clientName} returned no usable audio formats`);
  }

  const resolvedUrl = player
    ? await player.decipher(best.url || undefined, best.signatureCipher)
    : best.url;
  if (!resolvedUrl) {
    throw new Error(`${profile.clientName} stream URL could not be deciphered`);
  }

  const uaForCdn = profile.clientName === 'TVHTML5' ? undefined : profile.userAgent;
  await assertStreamReachable(resolvedUrl, best.contentLength, uaForCdn, signal);

  return {
    url: resolvedUrl,
    mimeType: best.mimeType.split(';')[0]?.trim() || 'audio/mp4',
    bitrate: best.bitrate,
    itag: best.itag,
    contentLength: best.contentLength,
    clientName: profile.clientName,
    userAgent: uaForCdn,
  };
}

function orderedProfiles(): readonly LinerProfile[] {
  if (!lastWorkingProfile) return LINER_PLAYBACK_PROFILES;
  return [
    lastWorkingProfile,
    ...LINER_PLAYBACK_PROFILES.filter((p) => p !== lastWorkingProfile),
  ];
}

export async function downloadTrackWithLiner(
  trackId: string,
  quality: 'best' | 'balanced' | 'saver' = 'best',
  signal?: AbortSignal
): Promise<{ ok: boolean; bytes?: Uint8Array; mimeType?: string; provider?: string; error?: string }> {
  const failures: string[] = [];

  // 1. Try ordered direct profiles first (VISIONOS -> TVHTML5 -> ANDROID_VR -> IOS -> ANDROID)
  for (const profile of orderedProfiles()) {
    try {
      const stream = await resolveWithLinerProfile(trackId, profile, quality, signal);
      const bytes = await downloadAudioBytesLiner(stream.url, {
        contentLength: stream.contentLength,
        userAgent: stream.userAgent,
        signal,
      });
      if (bytes && bytes.byteLength >= 16384) {
        lastWorkingProfile = profile;
        return {
          ok: true,
          bytes,
          mimeType: stream.mimeType,
          provider: `liner_${stream.clientName.toLowerCase()}`,
        };
      }
      failures.push(`${profile.clientName}: incomplete audio bytes`);
    } catch (err) {
      if (signal?.aborted) {
        return { ok: false, error: 'Download cancelled' };
      }
      failures.push(`${profile.clientName}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // 2. Try WEB_REMIX (youtubei.js + BotGuard PoToken) if profiles failed
  try {
    const webStream = await resolveViaWebRemix(trackId, quality, signal);
    if (webStream) {
      const bytes = await downloadAudioBytesLiner(webStream.url, {
        contentLength: webStream.contentLength,
        signal,
      });
      if (bytes && bytes.byteLength >= 16384) {
        return {
          ok: true,
          bytes,
          mimeType: webStream.mimeType,
          provider: 'liner_web_remix',
        };
      }
    }
  } catch (err) {
    failures.push(`WEB_REMIX: ${err instanceof Error ? err.message : String(err)}`);
  }

  return {
    ok: false,
    error: failures[0] || 'YouTube refused every audio stream from this network',
  };
}
