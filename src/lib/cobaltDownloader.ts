import { invoke } from '@tauri-apps/api/core';

export interface CobaltResponse {
  status: 'tunnel' | 'redirect' | 'stream' | 'picker' | 'error' | 'local-processing';
  url?: string;
  filename?: string;
  picker?: Array<{ url: string; type?: string }>;
  error?: { code?: string; context?: Record<string, unknown> };
}

export interface CobaltDownloadResult {
  ok: boolean;
  bytes?: Uint8Array;
  mimeType?: string;
  provider?: string;
  filename?: string;
  error?: string;
}

export function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

export function normalizeCobaltBaseUrl(url?: string): string {
  if (!url) return '';
  const trimmed = url.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  if (!trimmed.startsWith('http://') && !trimmed.startsWith('https://')) {
    return `https://${trimmed}`;
  }
  return trimmed;
}

/**
 * Sends a standard Cobalt API request (v10 / v11 compatible).
 */
export async function queryCobaltApi(
  instanceUrl: string,
  videoId: string,
  options?: {
    apiKey?: string;
    audioQuality?: 'best' | 'balanced' | 'saver';
    audioFormat?: 'mp3' | 'ogg' | 'wav' | 'opus' | 'best';
    signal?: AbortSignal;
  }
): Promise<CobaltResponse> {
  const base = normalizeCobaltBaseUrl(instanceUrl);
  if (!base) {
    throw new Error('No Cobalt instance URL configured');
  }

  const endpoint = base.endsWith('/api/json')
    ? base
    : base.endsWith('/api/cobalt')
    ? base
    : `${base}/`;

  const quality = options?.audioQuality || 'best';
  const bitrate = quality === 'saver' ? '96' : quality === 'balanced' ? '128' : '320';
  const format = options?.audioFormat || 'best';

  const body = {
    url: `https://www.youtube.com/watch?v=${videoId}`,
    downloadMode: 'audio',
    audioFormat: format === 'best' ? 'mp3' : format,
    audioBitrate: bitrate,
    disableMetadata: false,
  };

  const headers: Record<string, string> = {
    Accept: 'application/json',
    'Content-Type': 'application/json',
  };

  if (options?.apiKey?.trim()) {
    const key = options.apiKey.trim();
    if (key.startsWith('Bearer ') || key.startsWith('Api-Key ')) {
      headers['Authorization'] = key;
    } else {
      headers['Authorization'] = `Api-Key ${key}`;
    }
  }

  // In Tauri runtime, use native vault_http_request to bypass WebView2 CORS restrictions
  if (isTauriRuntime()) {
    try {
      const res = await invoke<{ status: number; text: string }>('vault_http_request', {
        method: 'POST',
        url: endpoint,
        headers,
        bodyJson: JSON.stringify(body),
      });

      if (res.status >= 200 && res.status < 300) {
        return JSON.parse(res.text) as CobaltResponse;
      }
      try {
        const parsed = JSON.parse(res.text) as CobaltResponse;
        if (parsed.error?.code) {
          throw new Error(`Cobalt API error: ${parsed.error.code}`);
        }
      } catch {
        // use status code error
      }
      throw new Error(`Cobalt instance returned HTTP ${res.status}`);
    } catch (err) {
      throw new Error(err instanceof Error ? err.message : String(err));
    }
  }

  // In browser preview, route through server-side proxy to avoid CORS
  const proxyEndpoint = '/api/cobalt/resolve';
  const resp = await fetch(proxyEndpoint, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      instanceUrl: base,
      videoId,
      apiKey: options?.apiKey,
      audioQuality: quality,
      audioFormat: format,
    }),
    signal: options?.signal,
  });

  if (!resp.ok) {
    const errText = await resp.text().catch(() => '');
    try {
      const errJson = JSON.parse(errText) as { message?: string; error?: { code?: string } };
      throw new Error(errJson.message || errJson.error?.code || `HTTP ${resp.status}`);
    } catch {
      throw new Error(`Cobalt proxy failed with HTTP ${resp.status}`);
    }
  }

  return (await resp.json()) as CobaltResponse;
}

/**
 * Downloads binary audio bytes from a stream URL (resolving via Cobalt or direct chunking).
 */
export async function downloadStreamBytes(
  streamUrl: string,
  options?: {
    userAgent?: string;
    signal?: AbortSignal;
    onProgress?: (receivedBytes: number, totalBytes?: number) => void;
  }
): Promise<{ bytes: Uint8Array; mimeType: string }> {
  // In Tauri, if URL is a local or googlevideo stream, we can proxy or fetch directly
  const headers: Record<string, string> = {
    Accept: '*/*',
  };
  if (options?.userAgent) {
    headers['User-Agent'] = options.userAgent;
  }

  const resp = await fetch(streamUrl, {
    headers,
    signal: options?.signal,
  });

  if (!resp.ok && resp.status !== 206) {
    throw new Error(`Stream download failed with HTTP ${resp.status}`);
  }

  const contentType =
    resp.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() || 'audio/mp4';
  const contentLength = Number(resp.headers.get('content-length') || 0);

  if (!resp.body) {
    const ab = await resp.arrayBuffer();
    return { bytes: new Uint8Array(ab), mimeType: contentType };
  }

  const reader = resp.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      chunks.push(value);
      received += value.byteLength;
      if (options?.onProgress) {
        options.onProgress(received, contentLength > 0 ? contentLength : undefined);
      }
    }
  }

  const fullBytes = new Uint8Array(received);
  let offset = 0;
  for (const c of chunks) {
    fullBytes.set(c, offset);
    offset += c.byteLength;
  }

  return { bytes: fullBytes, mimeType: contentType };
}

/**
 * Full track download pipeline using Cobalt API.
 */
export async function downloadTrackWithCobalt(
  trackId: string,
  options?: {
    instanceUrl?: string;
    apiKey?: string;
    audioQuality?: 'best' | 'balanced' | 'saver';
    signal?: AbortSignal;
  }
): Promise<CobaltDownloadResult> {
  const instanceUrl = normalizeCobaltBaseUrl(options?.instanceUrl);

  try {
    const cobaltRes = await queryCobaltApi(instanceUrl || '/api/cobalt', trackId, options);

    let resolvedUrl: string | undefined;
    if (cobaltRes.status === 'tunnel' || cobaltRes.status === 'redirect' || cobaltRes.status === 'stream') {
      resolvedUrl = cobaltRes.url;
    } else if (cobaltRes.status === 'picker' && Array.isArray(cobaltRes.picker) && cobaltRes.picker.length > 0) {
      resolvedUrl = cobaltRes.picker[0].url;
    } else if (cobaltRes.url) {
      resolvedUrl = cobaltRes.url;
    }

    if (!resolvedUrl) {
      const errCode = cobaltRes.error?.code || cobaltRes.status;
      return {
        ok: false,
        error: `Cobalt could not provide stream (status: ${errCode})`,
      };
    }

    const { bytes, mimeType } = await downloadStreamBytes(resolvedUrl, {
      signal: options?.signal,
    });

    if (bytes.byteLength < 16384) {
      return {
        ok: false,
        error: 'Cobalt returned corrupted or incomplete audio payload',
      };
    }

    return {
      ok: true,
      bytes,
      mimeType,
      provider: 'cobalt',
      filename: cobaltRes.filename,
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Health-checks a Cobalt instance URL.
 */
export async function testCobaltInstance(
  instanceUrl: string,
  apiKey?: string
): Promise<{ ok: boolean; version?: string; latencyMs: number; error?: string }> {
  const base = normalizeCobaltBaseUrl(instanceUrl);
  if (!base) {
    return { ok: false, latencyMs: 0, error: 'Please enter a valid URL' };
  }

  const start = performance.now();
  const endpoint = `${base}/`;
  const headers: Record<string, string> = {
    Accept: 'application/json',
  };
  if (apiKey?.trim()) {
    const k = apiKey.trim();
    headers['Authorization'] = k.startsWith('Bearer ') || k.startsWith('Api-Key ') ? k : `Api-Key ${k}`;
  }

  try {
    if (isTauriRuntime()) {
      const res = await invoke<{ status: number; text: string }>('vault_http_request', {
        method: 'GET',
        url: endpoint,
        headers,
        bodyJson: null,
      });
      const latencyMs = Math.round(performance.now() - start);
      if (res.status === 200) {
        try {
          const parsed = JSON.parse(res.text) as { version?: string; cobalt?: { version?: string } };
          const version = parsed.version || parsed.cobalt?.version || 'v10+';
          return { ok: true, version, latencyMs };
        } catch {
          return { ok: true, version: 'online', latencyMs };
        }
      }
      return { ok: false, latencyMs, error: `Server returned HTTP ${res.status}` };
    }

    // In web preview, check via server ping endpoint
    const pingResp = await fetch('/api/cobalt/ping', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ instanceUrl: base, apiKey }),
      signal: AbortSignal.timeout(6000),
    });

    const latencyMs = Math.round(performance.now() - start);
    if (!pingResp.ok) {
      const errJson = (await pingResp.json().catch(() => ({}))) as { error?: string };
      return { ok: false, latencyMs, error: errJson.error || `HTTP ${pingResp.status}` };
    }
    const pingData = (await pingResp.json()) as { ok: boolean; version?: string };
    return { ok: true, version: pingData.version || 'online', latencyMs };
  } catch (err) {
    const latencyMs = Math.round(performance.now() - start);
    return {
      ok: false,
      latencyMs,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
