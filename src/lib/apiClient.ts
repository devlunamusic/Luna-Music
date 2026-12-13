import type {
  ApiStatus,
  AppSettings,
  ArtistDetails,
  ArtistSummary,
  LyricsCandidate,
  LyricsResponse,
  PlaylistRow,
  PlaylistSummary,
  Track,
} from '../types/music';
import {
  cleanArtistLookupName,
  stripTopicSuffix,
  upgradeAvatarUrl,
  upgradeThumbnailUrl,
} from '../utils/format';
import {
  fetchArtistDetailsNative,
  fetchHomeFeedNative,
  fetchQueueSuggestionsNative,
  fetchSearchNative,
  fetchYouTubePlaylistNative,
  isTauriRuntime,
  isValidAudioPayload,
  prewarmNativeStream,
  resolveNativeStreamInfo,
  sniffAudioMime,
} from './vaultBridge';
import {
  getConfiguredProxyServer,
  resolveProxyEndpointUrl,
  sanitizeProxyServerUrl,
} from './proxyConfig';

function getActiveProxyBase(): { url: string; mode: 'fallback' | 'prefer' } | null {
  const cfg = getConfiguredProxyServer();
  if (!cfg.url || cfg.mode === 'off') return null;
  return { url: cfg.url, mode: cfg.mode };
}

export async function testProxyServerConnection(
  rawUrl: string
): Promise<{ ok: boolean; normalizedUrl: string; message: string }> {
  const cleanUrl = sanitizeProxyServerUrl(rawUrl);
  if (!cleanUrl) {
    return {
      ok: false,
      normalizedUrl: '',
      message: 'Enter a valid http:// or https:// server URL',
    };
  }
  const result = await safeFetchJson<ApiStatus>(`${cleanUrl}/api/newpipe/status`, {
    cache: 'no-store',
    signal: AbortSignal.timeout(7000),
  });
  if (result.ok && result.data?.newpipeConfigured) {
    return {
      ok: true,
      normalizedUrl: cleanUrl,
      message: 'Proxy server connected and NewPipe streaming is ready',
    };
  }
  return {
    ok: false,
    normalizedUrl: cleanUrl,
    message: result.status
      ? `Server responded with HTTP ${result.status}`
      : 'Could not reach /api/newpipe/status on that server',
  };
}

/**
 * Safely fetches a URL and parses JSON only if it is actually JSON.
 * Returns null if the response is HTML (e.g. <!DOCTYPE index.html in Tauri) or fails.
 */
export async function safeFetchJson<T>(
  url: string,
  init?: RequestInit
): Promise<{ ok: boolean; data?: T; isHtml?: boolean; status?: number }> {
  try {
    const res = await fetch(url, init);
    const contentType = res.headers.get('content-type') || '';
    const text = await res.text();

    const trimmed = text.trim();
    if (trimmed.startsWith('<!DOCTYPE') || trimmed.startsWith('<html') || trimmed.startsWith('<!doctype')) {
      return { ok: false, isHtml: true, status: res.status };
    }

    if (!res.ok) {
      return { ok: false, isHtml: false, status: res.status };
    }

    if (!contentType.includes('application/json') && !trimmed.startsWith('{') && !trimmed.startsWith('[')) {
      return { ok: false, isHtml: false, status: res.status };
    }

    const data = JSON.parse(text) as T;
    return { ok: true, data, status: res.status };
  } catch {
    return { ok: false, status: 0 };
  }
}

/**
 * Safe JSON wrapper for generic fetch
 */
export async function safeApiJson<T>(url: string, init?: RequestInit): Promise<T> {
  const result = await safeFetchJson<T>(url, init);
  if (result.ok && result.data !== undefined) {
    return result.data;
  }
  return handleGenericFallback<T>(url);
}

async function handleGenericFallback<T>(url: string): Promise<T> {
  const urlObj = new URL(url, window.location.origin);
  const pathname = urlObj.pathname;

  if (pathname.includes('/api/newpipe/home')) {
    const home = await getHomeFeed(1);
    return home as unknown as T;
  }
  if (pathname.includes('/api/newpipe/status')) {
    const status = await getApiStatus();
    return status as unknown as T;
  }
  if (pathname.includes('/api/lyrics')) {
    const lyrics = await getLyrics(urlObj.searchParams);
    return lyrics as unknown as T;
  }
  if (pathname.includes('/api/artist-image')) {
    const img = await getArtistImage(urlObj.searchParams.get('artist') || '');
    return img as unknown as T;
  }
  if (pathname.includes('/api/newpipe/search')) {
    const q = urlObj.searchParams.get('q') || '';
    const s = await searchMusic(q);
    return s as unknown as T;
  }

  throw new Error(`Fallback handler not found for ${url}`);
}

/**
 * Fetches Home Feed from live YouTube Music backend or direct mirrors
 */
export async function getHomeFeed(
  batch: number = 1,
  preset: string = 'auto',
  forceRefresh: boolean = false
): Promise<{
  tracks: Track[];
  playlists: PlaylistSummary[];
  playlistRows: PlaylistRow[];
  hasMore: boolean;
  source: string;
}> {
  const activeProxy = getActiveProxyBase();

  const tryProxyHome = async (base: string, sourceLabel: string) => {
    const refreshParam = forceRefresh ? `&refresh=1&_ts=${Date.now()}` : '';
    const targetUrl = `${base}/api/newpipe/home?batch=${batch}&preset=${encodeURIComponent(preset)}${refreshParam}`;
    const result = await safeFetchJson<{
      tracks?: Track[];
      playlists?: PlaylistSummary[];
      playlistRows?: PlaylistRow[];
      hasMore?: boolean;
    }>(targetUrl, {
      cache: forceRefresh ? 'no-store' : 'default',
      signal: AbortSignal.timeout(18000),
    });

    if (result.ok && result.data) {
      const rows = Array.isArray(result.data.playlistRows) ? result.data.playlistRows : [];
      const tracks = Array.isArray(result.data.tracks) ? result.data.tracks : [];
      const playlists =
        Array.isArray(result.data.playlists) && result.data.playlists.length > 0
          ? result.data.playlists
          : rows.flatMap((r) => r.items);

      if (tracks.length > 0 || rows.length > 0 || playlists.length > 0) {
        return {
          tracks,
          playlists,
          playlistRows: rows,
          hasMore: Boolean(result.data.hasMore),
          source: sourceLabel,
        };
      }
    }
    return null;
  };

  if (activeProxy?.mode === 'prefer') {
    const proxied = await tryProxyHome(activeProxy.url, 'proxy_server');
    if (proxied) return proxied;
  }

  // 1. Tauri Desktop native YouTube Music / Piped resolver (zero CORS, direct local engine)
  if (isTauriRuntime()) {
    const nativeFeed = await fetchHomeFeedNative(batch, preset);
    if (
      nativeFeed &&
      (nativeFeed.tracks.length > 0 || nativeFeed.playlistRows.length > 0)
    ) {
      return nativeFeed;
    }
  }

  // 2. Web browser: Try local Express backend
  if (!isTauriRuntime()) {
    const localFeed = await tryProxyHome('', 'web_backend');
    if (localFeed) return localFeed;
  }

  // 2b. Configured external proxy server fallback
  if (activeProxy?.mode === 'fallback') {
    const proxied = await tryProxyHome(activeProxy.url, 'proxy_server');
    if (proxied) return proxied;
  }

  // 3. Direct client-side Piped music-only fallback (songs + playlists mirrors)
  const mirrors =
    preset === 'piped_kavin'
      ? ['https://pipedapi.kavin.rocks', 'https://api.piped.private.coffee', 'https://pipedapi.ducks.party']
      : preset === 'piped_adminforge'
        ? ['https://pipedapi.adminforge.de', 'https://api.piped.private.coffee', 'https://pipedapi.ducks.party']
        : ['https://api.piped.private.coffee', 'https://pipedapi.ducks.party'];
  const directQueries = [
    'Top Hits Music',
    'Trending Music Hits',
    'Global Top Songs',
    'Popular Music Hits',
  ];
  const directQuery = directQueries[Math.floor(Math.random() * directQueries.length)];

  for (const mirror of mirrors) {
    try {
      const [musicSearchResp, playlistSearchResp] = await Promise.all([
        fetch(`${mirror}/search?q=${encodeURIComponent(directQuery)}&filter=music_songs`, {
          cache: 'no-store',
          headers: { Accept: 'application/json' },
          signal: AbortSignal.timeout(4500),
        }).catch(() => null),
        batch <= 1
          ? fetch(`${mirror}/search?q=${encodeURIComponent('Top Pop Hits')}&filter=music_playlists`, {
              cache: 'no-store',
              headers: { Accept: 'application/json' },
              signal: AbortSignal.timeout(4500),
            }).catch(() => null)
          : Promise.resolve(null),
      ]);

      if (!musicSearchResp?.ok) continue;

      const json = (await musicSearchResp.json()) as {
        items?: Array<{
          url?: string;
          title?: string;
          uploaderName?: string;
          duration?: number;
          thumbnail?: string;
          type?: string;
        }>;
      };

      const tracks: Track[] = [];
      const seen = new Set<string>();

      for (const item of json.items || []) {
        if (item.type && item.type !== 'stream') continue;
        const match = item.url?.match(/(?:v=|\/watch\?v=)([a-zA-Z0-9_-]{11})/);
        const id = match?.[1];
        const dur = Number(item.duration || 0);
        if (!id || dur <= 0 || seen.has(id)) continue;
        seen.add(id);
        const mins = Math.floor(dur / 60);
        const secs = dur % 60;
        tracks.push({
          id,
          title: item.title?.trim() || 'Untitled Track',
          artist: item.uploaderName?.trim() || 'Unknown Artist',
          durationSeconds: dur,
          durationLabel: `${mins}:${String(secs).padStart(2, '0')}`,
          thumbnail: upgradeThumbnailUrl(item.thumbnail, id),
          source: 'newpipe',
          isAudio: true,
        });
      }

      const playlists: PlaylistSummary[] = [];
      const seenPlaylists = new Set<string>();
      if (playlistSearchResp?.ok) {
        try {
          const plJson = (await playlistSearchResp.json()) as {
            items?: Array<{
              url?: string;
              name?: string;
              title?: string;
              uploaderName?: string;
              thumbnail?: string;
              videos?: number;
            }>;
          };
          for (const item of plJson.items || []) {
            const listMatch = item.url?.match(/[?&]list=([a-zA-Z0-9_-]+)/);
            const id = listMatch?.[1];
            const title = (item.name || item.title || '').trim();
            if (!id || !title || seenPlaylists.has(id)) continue;
            seenPlaylists.add(id);
            playlists.push({
              id: id.startsWith('VL') ? id : `VL${id}`,
              title,
              subtitle:
                item.uploaderName?.trim() ||
                (item.videos ? `${item.videos} tracks` : 'Curated Playlist'),
              thumbnail: upgradeThumbnailUrl(item.thumbnail),
            });
          }
        } catch {
          // ignore playlist mirror parse error
        }
      }

      if (tracks.length > 0 || playlists.length > 0) {
        for (let i = tracks.length - 1; i > 0; i--) {
          const j = Math.floor(Math.random() * (i + 1));
          [tracks[i], tracks[j]] = [tracks[j], tracks[i]];
        }
        const playlistRows: PlaylistRow[] =
          playlists.length > 0
            ? [{ id: 'row-curated-playlists', title: 'Curated Playlists', items: playlists.slice(0, 20) }]
            : [];
        return {
          tracks: tracks.slice(0, 48),
          playlists: playlists.slice(0, 20),
          playlistRows,
          hasMore: false,
          source: 'piped_direct',
        };
      }
    } catch {
      // try next mirror
    }
  }

  return {
    tracks: [],
    playlists: [],
    playlistRows: [],
    hasMore: false,
    source: 'unavailable',
  };
}

/**
 * Fetches status of the streaming engine
 */
export async function getApiStatus(): Promise<ApiStatus> {
  const activeProxy = getActiveProxyBase();
  if (activeProxy) {
    const proxyRes = await safeFetchJson<ApiStatus>(`${activeProxy.url}/api/newpipe/status`, {
      signal: AbortSignal.timeout(6000),
    });
    if (proxyRes.ok && proxyRes.data) {
      return proxyRes.data;
    }
  }
  if (isTauriRuntime()) {
    return {
      newpipeConfigured: true,
      apiKeyConfigured: true,
      zeroServerStorage: true,
      presets: ['auto', 'piped_private', 'piped_adminforge', 'piped_kavin'],
    };
  }
  const result = await safeFetchJson<ApiStatus>('/api/newpipe/status');
  if (result.ok && result.data) {
    return result.data;
  }
  return {
    newpipeConfigured: false,
    apiKeyConfigured: false,
    zeroServerStorage: true,
    presets: ['auto', 'piped_private', 'piped_adminforge', 'piped_kavin'],
  };
}

/**
 * Searches for music (prioritizing audio tracks first)
 */
function sortAudioFirst(tracks: Track[]): Track[] {
  const rank = (t: Track) => (t.isAudio === true ? 0 : t.isAudio === false ? 2 : 1);
  return [...tracks].sort((a, b) => rank(a) - rank(b));
}

function filterAudioPreference(tracks: Track[], filter: string): Track[] {
  if (filter === 'videos') return tracks;
  return sortAudioFirst(tracks);
}

export async function searchMusic(
  query: string,
  filter: string = 'all',
  signal?: AbortSignal
): Promise<{ tracks: Track[]; playlists: PlaylistSummary[]; artists: ArtistSummary[] }> {
  const trimmed = query.trim();
  if (!trimmed) return { tracks: [], playlists: [], artists: [] };

  const activeProxy = getActiveProxyBase();

  const tryProxySearch = async (base: string) => {
    if (signal?.aborted) return null;
    const targetUrl = `${base}/api/newpipe/search?q=${encodeURIComponent(trimmed)}&filter=${encodeURIComponent(filter)}`;
    const result = await safeFetchJson<{
      tracks?: Track[];
      playlists?: PlaylistSummary[];
      artists?: ArtistSummary[];
    }>(targetUrl, { signal: signal || AbortSignal.timeout(10000) });
    if (
      result.ok &&
      result.data &&
      ((Array.isArray(result.data.tracks) && result.data.tracks.length > 0) ||
        (Array.isArray(result.data.artists) && result.data.artists.length > 0))
    ) {
      const normalizedTracks = (result.data.tracks || []).map((t) => ({
        ...t,
        artist: stripTopicSuffix(t.artist) || 'Unknown Artist',
        thumbnail: upgradeThumbnailUrl(t.thumbnail, t.id),
      }));
      return {
        tracks: filterAudioPreference(normalizedTracks, filter),
        playlists: (result.data.playlists || []).map((p) => ({
          ...p,
          thumbnail: upgradeThumbnailUrl(p.thumbnail),
        })),
        artists: (result.data.artists || []).map((a) => ({
          ...a,
          name: stripTopicSuffix(a.name) || a.name,
          thumbnail: upgradeAvatarUrl(a.thumbnail),
        })),
      };
    }
    return null;
  };

  if (activeProxy?.mode === 'prefer') {
    const proxied = await tryProxySearch(activeProxy.url);
    if (proxied) return proxied;
  }

  // 1. Tauri Desktop native YouTube Music search (zero CORS, direct local engine)
  if (isTauriRuntime() && !signal?.aborted) {
    const native = await fetchSearchNative(trimmed, filter);
    if (signal?.aborted) return { tracks: [], playlists: [], artists: [] };
    if (native && (native.tracks.length > 0 || native.artists.length > 0)) {
      return {
        tracks: filterAudioPreference(native.tracks, filter),
        playlists: native.playlists,
        artists: native.artists.map((a) => ({
          ...a,
          thumbnail: upgradeAvatarUrl(a.thumbnail),
        })),
      };
    }
  }

  // 2. Web browser: Try local Express backend
  if (!isTauriRuntime() && !signal?.aborted) {
    const localRes = await tryProxySearch('');
    if (localRes) return localRes;
  }

  // 2b. Configured external proxy server fallback
  if (activeProxy?.mode === 'fallback' && !signal?.aborted) {
    const proxied = await tryProxySearch(activeProxy.url);
    if (proxied) return proxied;
  }

  // 2. Direct client-side search via public Piped instances
  const mirrors = [
    'https://api.piped.private.coffee',
    'https://pipedapi.adminforge.de',
    'https://pipedapi.kavin.rocks',
  ];

  for (const mirror of mirrors) {
    try {
      const [songsResp, channelsResp] = await Promise.all([
        fetch(`${mirror}/search?q=${encodeURIComponent(trimmed)}&filter=music_songs`, {
          headers: { Accept: 'application/json' },
          signal: signal || AbortSignal.timeout(4500),
        }),
        fetch(`${mirror}/search?q=${encodeURIComponent(trimmed)}&filter=channels`, {
          headers: { Accept: 'application/json' },
          signal: signal || AbortSignal.timeout(4500),
        }).catch(() => null),
      ]);

      let artists: ArtistSummary[] = [];
      if (channelsResp?.ok) {
        const chJson = (await channelsResp.json()) as {
          items?: Array<{
            url?: string;
            name?: string;
            thumbnail?: string;
            avatarUrl?: string;
            subscribers?: number;
          }>;
        };
        artists = (chJson.items || [])
          .map((ch): ArtistSummary | null => {
            const match = ch.url?.match(/\/channel\/(UC[a-zA-Z0-9_-]{10,})/);
            const id = match?.[1];
            if (!id || !ch.name) return null;
            const sub =
              typeof ch.subscribers === 'number' && ch.subscribers > 0
                ? `${new Intl.NumberFormat('en', { notation: 'compact' }).format(ch.subscribers)} subscribers`
                : undefined;
            return {
              id,
              name: stripTopicSuffix(ch.name) || ch.name,
              thumbnail: upgradeAvatarUrl(ch.avatarUrl || ch.thumbnail || ''),
              ...(sub ? { subscriberText: sub } : {}),
            };
          })
          .filter((a): a is ArtistSummary => a !== null)
          .slice(0, 8);
      }

      if (songsResp.ok) {
        const json = (await songsResp.json()) as {
          items?: Array<{
            url?: string;
            title?: string;
            uploaderName?: string;
            duration?: number;
            thumbnail?: string;
          }>;
        };

        const tracks: Track[] = (json.items || [])
          .map((item): Track | null => {
            const match = item.url?.match(/(?:v=|\/watch\?v=)([a-zA-Z0-9_-]{11})/);
            const id = match?.[1];
            if (!id) return null;
            const dur = item.duration || 180;
            const mins = Math.floor(dur / 60);
            const secs = dur % 60;
            return {
              id,
              title: item.title || trimmed,
              artist: stripTopicSuffix(item.uploaderName) || 'Unknown Artist',
              durationSeconds: dur,
              durationLabel: `${mins}:${String(secs).padStart(2, '0')}`,
              thumbnail: upgradeThumbnailUrl(item.thumbnail, id),
              source: 'newpipe',
              isAudio: true,
            };
          })
          .filter((t): t is Track => t !== null);

        if (tracks.length > 0 || artists.length > 0) {
          return { tracks: sortAudioFirst(tracks), playlists: [], artists };
        }
      }
    } catch {
      // Try next mirror
    }
  }

  return {
    tracks: [],
    playlists: [],
    artists: [],
  };
}

/**
 * Fetches full artist page & discography via NewPipe API / YouTube Music
 */
export async function getArtistDetails(
  params: { id?: string; name?: string; preset?: string }
): Promise<ArtistDetails> {
  const cleanParamName = stripTopicSuffix(params.name) || params.name;

  const activeProxy = getActiveProxyBase();

  const tryProxyArtist = async (base: string): Promise<ArtistDetails | null> => {
    const qs = new URLSearchParams();
    if (params.id) qs.set('id', params.id);
    if (cleanParamName) qs.set('name', cleanParamName);
    if (params.preset) qs.set('preset', params.preset);

    const result = await safeFetchJson<ArtistDetails>(`${base}/api/newpipe/artist?${qs.toString()}`, {
      signal: AbortSignal.timeout(10000),
    });
    if (result.ok && result.data) {
      return {
        ...result.data,
        name: stripTopicSuffix(result.data.name) || result.data.name,
        thumbnail: upgradeAvatarUrl(result.data.thumbnail || ''),
        bannerUrl: upgradeThumbnailUrl(result.data.bannerUrl || result.data.thumbnail || ''),
        topTracks: (result.data.topTracks || []).map((t) => ({
          ...t,
          artist: stripTopicSuffix(t.artist) || 'Unknown Artist',
          thumbnail: upgradeThumbnailUrl(t.thumbnail, t.id),
        })),
        albums: (result.data.albums || []).map((al) => ({
          ...al,
          thumbnail: upgradeThumbnailUrl(al.thumbnail),
        })),
        playlists: (result.data.playlists || []).map((pl) => ({
          ...pl,
          thumbnail: upgradeThumbnailUrl(pl.thumbnail),
        })),
        relatedArtists: (result.data.relatedArtists || []).map((ra) => ({
          ...ra,
          name: stripTopicSuffix(ra.name) || ra.name,
          thumbnail: upgradeAvatarUrl(ra.thumbnail),
        })),
      };
    }
    return null;
  };

  if (activeProxy?.mode === 'prefer') {
    const proxied = await tryProxyArtist(activeProxy.url);
    if (proxied) return proxied;
  }

  // 1. Tauri Desktop native YouTube Music artist resolver (zero CORS, direct local engine)
  if (isTauriRuntime()) {
    const native = await fetchArtistDetailsNative({ id: params.id, name: cleanParamName });
    if (
      native &&
      (native.topTracks.length > 0 ||
        native.albums.length > 0 ||
        native.playlists.length > 0 ||
        native.relatedArtists.length > 0)
    ) {
      return native;
    }
  }

  // 2. Web browser: Try local Express backend
  if (!isTauriRuntime()) {
    const localArtist = await tryProxyArtist('');
    if (localArtist) return localArtist;
  }

  // 2b. Configured external proxy server fallback
  if (activeProxy?.mode === 'fallback') {
    const proxied = await tryProxyArtist(activeProxy.url);
    if (proxied) return proxied;
  }

  // 3. Browser direct Piped mirror fallback
  const fallbackName =
    cleanArtistLookupName(cleanParamName || params.id || 'Artist') ||
    stripTopicSuffix(cleanParamName || params.id || 'Artist') ||
    'Artist';
  const mirrors = [
    'https://api.piped.private.coffee',
    'https://pipedapi.adminforge.de',
    'https://pipedapi.kavin.rocks',
  ];

  let channelId = params.id && /^UC[a-zA-Z0-9_-]{10,}$/.test(params.id) ? params.id : '';
  let resolvedName = fallbackName;
  let thumbnail = '';
  let bannerUrl = '';
  let description = '';
  let subscriberText = '';
  const topTracks: Track[] = [];

  for (const mirror of mirrors) {
    try {
      if (!channelId && fallbackName) {
        const chSearch = await fetch(
          `${mirror}/search?q=${encodeURIComponent(fallbackName)}&filter=channels`,
          { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(4500) }
        );
        if (chSearch.ok) {
          const chJson = (await chSearch.json()) as {
            items?: Array<{ url?: string; name?: string; thumbnail?: string; avatarUrl?: string }>;
          };
          const hit = (chJson.items || [])[0];
          const m = hit?.url?.match(/\/channel\/(UC[a-zA-Z0-9_-]{10,})/);
          if (m?.[1]) {
            channelId = m[1];
            if (hit?.name) resolvedName = stripTopicSuffix(hit.name) || resolvedName;
            if (hit?.avatarUrl || hit?.thumbnail) {
              thumbnail = upgradeAvatarUrl(hit.avatarUrl || hit.thumbnail || '');
            }
          }
        }
      }

      if (channelId) {
        const chResp = await fetch(`${mirror}/channel/${encodeURIComponent(channelId)}`, {
          headers: { Accept: 'application/json' },
          signal: AbortSignal.timeout(5000),
        });
        if (chResp.ok) {
          const ch = (await chResp.json()) as {
            name?: string;
            avatarUrl?: string;
            bannerUrl?: string;
            description?: string;
            subscriberCount?: number;
            relatedStreams?: Array<{
              url?: string;
              title?: string;
              uploaderName?: string;
              duration?: number;
              thumbnail?: string;
              type?: string;
            }>;
          };
          if (ch.name) resolvedName = stripTopicSuffix(ch.name) || resolvedName;
          if (ch.avatarUrl) thumbnail = upgradeAvatarUrl(ch.avatarUrl);
          if (ch.bannerUrl) bannerUrl = upgradeThumbnailUrl(ch.bannerUrl);
          if (ch.description) description = ch.description;
          if (typeof ch.subscriberCount === 'number' && ch.subscriberCount > 0) {
            subscriberText = `${new Intl.NumberFormat('en', { notation: 'compact' }).format(ch.subscriberCount)} subscribers`;
          }
          for (const s of ch.relatedStreams || []) {
            if (s.type && s.type !== 'stream') continue;
            const m = s.url?.match(/(?:v=|\/watch\?v=)([a-zA-Z0-9_-]{11})/);
            const id = m?.[1];
            if (!id) continue;
            const dur = Number(s.duration || 0);
            const mins = Math.floor(dur / 60);
            const secs = dur % 60;
            topTracks.push({
              id,
              title: s.title?.trim() || 'Untitled Track',
              artist: stripTopicSuffix(s.uploaderName) || resolvedName,
              durationSeconds: dur,
              durationLabel: `${mins}:${String(secs).padStart(2, '0')}`,
              thumbnail: upgradeThumbnailUrl(s.thumbnail, id),
              source: 'newpipe',
            });
          }
          if (topTracks.length > 0 || resolvedName) break;
        }
      }
    } catch {
      // try next mirror
    }
  }

  if (topTracks.length < 8 && resolvedName) {
    const searchRes = await searchMusic(resolvedName, 'songs');
    const seen = new Set(topTracks.map((t) => t.id));
    for (const t of searchRes.tracks) {
      if (!seen.has(t.id)) {
        seen.add(t.id);
        topTracks.push(t);
      }
    }
  }

  return {
    id: channelId || resolvedName,
    name: stripTopicSuffix(resolvedName) || resolvedName,
    thumbnail: thumbnail || topTracks[0]?.thumbnail || '',
    bannerUrl: bannerUrl || thumbnail || topTracks[0]?.thumbnail || '',
    description,
    subscriberText,
    topTracks: sortAudioFirst(topTracks).slice(0, 30),
    albums: [],
    playlists: [],
    relatedArtists: [],
    source: 'newpipe',
  };
}

export function parseYouTubePlaylistId(input: string): string | null {
  const trimmed = input.trim().replace(/^["'<(\s]+|["'>).\s]+$/g, '');
  if (!trimmed) return null;

  const normalizeCandidate = (raw: string): string | null => {
    const clean = raw.trim().replace(/^["'<(\s]+|["'>).\s]+$/g, '');
    if (!/^[a-zA-Z0-9_-]{2,128}$/.test(clean)) return null;
    if (clean.startsWith('MPREb_')) return clean;
    return clean.startsWith('VL') ? clean.slice(2) : clean;
  };

  if (/^[a-zA-Z0-9_-]{8,128}$/.test(trimmed)) {
    return normalizeCandidate(trimmed);
  }

  // Extract first URL if pasted with surrounding share text
  const urlInTextMatch = trimmed.match(/https?:\/\/[^\s"'<>]+/i);
  const candidateStrings = urlInTextMatch ? [urlInTextMatch[0], trimmed] : [trimmed];

  for (const rawStr of candidateStrings) {
    let decoded = rawStr;
    try {
      if (/%3A%2F%2F|%3Flist%3D|%26list%3D/i.test(rawStr)) {
        decoded = decodeURIComponent(rawStr);
      }
    } catch {
      // keep raw
    }

    for (const attempt of [rawStr, decoded]) {
      try {
        const withProto = /^https?:\/\//i.test(attempt) ? attempt : `https://${attempt}`;
        const url = new URL(withProto);
        const listParam = url.searchParams.get('list')?.trim();
        if (listParam) {
          const norm = normalizeCandidate(listParam);
          if (norm) return norm;
        }
        const nextParam = url.searchParams.get('next') || url.searchParams.get('q') || url.searchParams.get('u');
        if (nextParam && nextParam !== attempt) {
          const nested = parseYouTubePlaylistId(nextParam);
          if (nested) return nested;
        }
        const browseMatch = url.pathname.match(/\/browse\/([a-zA-Z0-9_-]{8,128})/);
        if (browseMatch?.[1]) {
          const norm = normalizeCandidate(browseMatch[1]);
          if (norm) return norm;
        }
      } catch {
        const m = attempt.match(/[?&]list=([a-zA-Z0-9_-]{2,128})/);
        if (m?.[1]) {
          const norm = normalizeCandidate(m[1]);
          if (norm) return norm;
        }
      }
    }
  }

  return null;
}

/**
 * Fetches playlist track listing & metadata.
 */
export async function getPlaylistDetails(
  playlistId: string,
  strict: boolean = false
): Promise<{
  id?: string;
  title?: string;
  subtitle?: string;
  thumbnail?: string;
  tracks: Track[];
}> {
  const cleanId = playlistId.startsWith('VL') ? playlistId.slice(2) : playlistId;

  const activeProxy = getActiveProxyBase();

  const tryProxyPlaylist = async (base: string) => {
    const targetUrl = `${base}/api/newpipe/playlist/${encodeURIComponent(playlistId)}`;
    const result = await safeFetchJson<{
      id?: string;
      title?: string;
      subtitle?: string;
      thumbnail?: string;
      tracks?: Track[];
    }>(targetUrl, { signal: AbortSignal.timeout(12000) });
    if (result.ok && result.data && Array.isArray(result.data.tracks) && result.data.tracks.length > 0) {
      return {
        id: result.data.id || cleanId,
        title: result.data.title,
        subtitle: result.data.subtitle,
        thumbnail: upgradeThumbnailUrl(result.data.thumbnail),
        tracks: result.data.tracks.map((t) => ({
          ...t,
          artist: stripTopicSuffix(t.artist) || 'Unknown Artist',
          thumbnail: upgradeThumbnailUrl(t.thumbnail, t.id),
        })),
      };
    }
    return null;
  };

  if (activeProxy?.mode === 'prefer') {
    const proxied = await tryProxyPlaylist(activeProxy.url);
    if (proxied) return proxied;
  }

  // 1. Tauri Desktop native YouTube Innertube + Next + Invidious resolver (zero CORS, direct engine)
  if (isTauriRuntime()) {
    const nativePlaylist = await fetchYouTubePlaylistNative(playlistId);
    if (nativePlaylist && nativePlaylist.tracks.length > 0) {
      return nativePlaylist;
    }
  }

  // 2. Web browser: Try local Express backend server
  if (!isTauriRuntime()) {
    const localPlaylist = await tryProxyPlaylist('');
    if (localPlaylist) return localPlaylist;
  }

  // 2b. Configured external proxy server fallback
  if (activeProxy?.mode === 'fallback') {
    const proxied = await tryProxyPlaylist(activeProxy.url);
    if (proxied) return proxied;
  }

  // 3. Direct CORS-enabled Invidious playlist lookup
  for (const invBase of ['https://inv.nadeko.net', 'https://yewtu.be']) {
    try {
      const resp = await fetch(`${invBase}/api/v1/playlists/${encodeURIComponent(cleanId)}`, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(6500),
      });
      if (!resp.ok) continue;
      const ct = resp.headers.get('content-type') || '';
      if (!ct.includes('application/json')) continue;
      const json = (await resp.json()) as {
        title?: string;
        author?: string;
        playlistThumbnail?: string;
        videos?: Array<{
          videoId?: string;
          title?: string;
          author?: string;
          lengthSeconds?: number;
          videoThumbnails?: Array<{ url?: string; width?: number }>;
        }>;
      };
      const seen = new Set<string>();
      const tracks: Track[] = [];
      for (const v of json.videos || []) {
        const id = v.videoId?.trim() || '';
        if (!/^[a-zA-Z0-9_-]{11}$/.test(id) || seen.has(id)) continue;
        seen.add(id);
        const dur = Number(v.lengthSeconds || 0);
        const mins = Math.floor(dur / 60);
        const secs = dur % 60;
        const rawThumb =
          (v.videoThumbnails || []).find((t) => t.url?.startsWith('https://'))?.url || '';
        tracks.push({
          id,
          title: v.title?.trim() || 'Playlist Track',
          artist: v.author?.trim() || 'Artist',
          durationSeconds: dur,
          durationLabel: `${mins}:${String(secs).padStart(2, '0')}`,
          thumbnail: upgradeThumbnailUrl(rawThumb, id),
          source: 'ytmusic',
        });
      }
      if (tracks.length > 0) {
        const cover =
          json.playlistThumbnail && json.playlistThumbnail.startsWith('https://')
            ? upgradeThumbnailUrl(json.playlistThumbnail)
            : '';
        return {
          id: cleanId,
          title: json.title?.trim() || 'YouTube Playlist',
          subtitle: json.author?.trim() || 'Imported from YouTube',
          thumbnail: cover || tracks[0]?.thumbnail || '',
          tracks,
        };
      }
    } catch {
      // try next Invidious node
    }
  }

  // 4. Direct Piped playlist lookup fallback
  const mirrors = ['https://api.piped.private.coffee', 'https://pipedapi.kavin.rocks'];
  for (const mirror of mirrors) {
    try {
      const resp = await fetch(`${mirror}/playlists/${encodeURIComponent(cleanId)}`, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(5500),
      });
      if (resp.ok) {
        const json = (await resp.json()) as {
          name?: string;
          uploader?: string;
          thumbnailUrl?: string;
          relatedStreams?: Array<{
            url?: string;
            title?: string;
            uploaderName?: string;
            duration?: number;
            thumbnail?: string;
          }>;
        };
        const tracks: Track[] = (json.relatedStreams || [])
          .map((item): Track | null => {
            const match = item.url?.match(/(?:v=|\/watch\?v=)([a-zA-Z0-9_-]{11})/);
            const id = match?.[1];
            if (!id) return null;
            const dur = item.duration || 180;
            const mins = Math.floor(dur / 60);
            const secs = dur % 60;
            return {
              id,
              title: item.title || 'Playlist Track',
              artist: item.uploaderName || 'Artist',
              durationSeconds: dur,
              durationLabel: `${mins}:${String(secs).padStart(2, '0')}`,
              thumbnail: upgradeThumbnailUrl(item.thumbnail, id),
              source: 'newpipe',
            };
          })
          .filter((t): t is Track => t !== null);

        if (tracks.length > 0) {
          return {
            id: cleanId,
            title: json.name || 'YouTube Playlist',
            subtitle: json.uploader || 'Imported from YouTube',
            thumbnail: upgradeThumbnailUrl(json.thumbnailUrl) || tracks[0]?.thumbnail || '',
            tracks,
          };
        }
      }
    } catch {
      // try next
    }
  }

  if (strict) {
    throw new Error('Could not load tracks from that YouTube playlist. Make sure it is public or unlisted.');
  }

  return { tracks: [] };
}

/**
 * Fetches lyrics using LRCLIB
 */
export async function getLyrics(
  params: URLSearchParams
): Promise<LyricsResponse> {
  if (!isTauriRuntime()) {
    const queryParams = new URLSearchParams(params);
    queryParams.set('provider', 'lrclib');
    const targetUrl = `/api/lyrics?${queryParams.toString()}`;

    const result = await safeFetchJson<LyricsResponse>(targetUrl);
    if (result.ok && result.data && (result.data.syncedLyrics || result.data.plainLyrics)) {
      return {
        ...result.data,
        provider: 'LRCLIB',
      };
    }
  }

  const title = params.get('title') || 'Song';
  const artist = params.get('artist') || 'Artist';
  const provider = 'LRCLIB';

  // Direct client-side LRCLIB fetch (CORS supported)
  try {
    const lrclibResp = await fetch(
      `https://lrclib.net/api/search?track_name=${encodeURIComponent(title)}&artist_name=${encodeURIComponent(artist)}`,
      {
        headers: { 'User-Agent': 'LunaMusic/1.0' },
        signal: AbortSignal.timeout(4500),
      }
    );
    if (lrclibResp.ok) {
      const list = (await lrclibResp.json()) as Array<{
        trackName?: string;
        artistName?: string;
        syncedLyrics?: string;
        plainLyrics?: string;
      }>;
      const best = list[0];
      if (best && (best.syncedLyrics || best.plainLyrics)) {
        return {
          provider,
          trackName: best.trackName || title,
          artistName: best.artistName || artist,
          syncedLyrics: best.syncedLyrics || null,
          plainLyrics: best.plainLyrics || null,
          candidates: [
            {
              id: 1,
              trackName: best.trackName || title,
              artistName: best.artistName || artist,
              syncedLyrics: best.syncedLyrics || null,
              plainLyrics: best.plainLyrics || null,
            },
          ],
        };
      }
    }
  } catch {
    // ignore
  }

  return {
    provider,
    trackName: title,
    artistName: artist,
    syncedLyrics: null,
    plainLyrics: null,
    candidates: [],
  };
}

/**
 * Fetches artist image
 */
export async function getArtistImage(
  artist: string
): Promise<{ url: string; authoritative?: boolean }> {
  const clean = cleanArtistLookupName(artist);

  if (!clean || /^(unknown artist|various artists|artist)$/i.test(clean)) {
    return { url: '' };
  }

  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return { url: '' };
  }

  // 1. Desktop Tauri native resolver (YouTube Music + Piped channels, zero CORS issues, saves to local cache/artists)
  if (isTauriRuntime()) {
    try {
      const { fetchAndCacheArtistImage } = await import('./vaultBridge');
      const dataUrl = await fetchAndCacheArtistImage(clean);
      if (dataUrl) {
        return { url: dataUrl, authoritative: true };
      }
    } catch {
      // fall through
    }
  }

  // 2. Web browser: Try local Express backend
  if (!isTauriRuntime()) {
    const targetUrl = `/api/artist-image?artist=${encodeURIComponent(clean)}`;
    const result = await safeFetchJson<{ url?: string; authoritative?: boolean }>(targetUrl);
    if (result.ok && result.data?.url) {
      return {
        url: upgradeAvatarUrl(result.data.url),
        authoritative: result.data.authoritative !== false,
      };
    }
  }

  // 3. Direct Piped mirrors (channel search - authoritative)
  const mirrors = [
    'https://api.piped.private.coffee',
    'https://pipedapi.adminforge.de',
    'https://pipedapi.kavin.rocks',
  ];
  for (const mirror of mirrors) {
    try {
      const resp = await fetch(`${mirror}/search?q=${encodeURIComponent(clean)}&filter=channels`, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(3500),
      });
      if (resp.ok) {
        const json = (await resp.json()) as {
          items?: Array<{ name?: string; verified?: boolean; thumbnail?: string; avatarUrl?: string }>;
        };
        const items = json.items || [];
        const best =
          items.find((it) => stripTopicSuffix(it.name).toLowerCase() === clean.toLowerCase()) ||
          items.find((it) => it.verified) ||
          items[0];
        const raw = best?.avatarUrl || best?.thumbnail;
        if (raw) {
          return { url: upgradeAvatarUrl(raw), authoritative: true };
        }
      }
    } catch {
      // try next
    }
  }

  // 4. Piped music_songs uploaderAvatar fallback (non-authoritative)
  for (const mirror of mirrors) {
    try {
      const resp = await fetch(`${mirror}/search?q=${encodeURIComponent(clean)}&filter=music_songs`, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(3500),
      });
      if (resp.ok) {
        const json = (await resp.json()) as {
          items?: Array<{ uploaderAvatar?: string }>;
        };
        const hit = (json.items || []).find((it) => Boolean(it.uploaderAvatar));
        if (hit?.uploaderAvatar) {
          return { url: upgradeAvatarUrl(hit.uploaderAvatar), authoritative: false };
        }
      }
    } catch {
      // try next
    }
  }

  // 5. Browser CORS-safe iTunes track artwork fallback (non-authoritative)
  try {
    const itunesResp = await fetch(
      `https://itunes.apple.com/search?term=${encodeURIComponent(clean)}&entity=musicTrack&limit=1`,
      { signal: AbortSignal.timeout(3500) }
    );
    if (itunesResp.ok) {
      const itunesJson = (await itunesResp.json()) as {
        results?: Array<{ artworkUrl100?: string }>;
      };
      const art = itunesJson.results?.[0]?.artworkUrl100;
      if (art) {
        return { url: art.replace(/100x100bb\./, '600x600bb.'), authoritative: false };
      }
    }
  } catch {
    // ignore
  }

  return { url: '' };
}

async function probeBrowserAudioStreamUrl(url: string): Promise<boolean> {
  try {
    const resp = await fetch(url, {
      headers: { Range: 'bytes=0-1023' },
      signal: AbortSignal.timeout(1600),
    });
    if (!resp.ok && resp.status !== 206) {
      await resp.body?.cancel().catch(() => {});
      return false;
    }
    const ct = (resp.headers.get('content-type') || '').toLowerCase();
    await resp.body?.cancel().catch(() => {});
    if (ct.includes('text/html') || ct.includes('application/json') || ct.includes('text/plain')) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

const BROWSER_AUDIO_SONG_ID_CACHE = new Map<string, string>();

function stripVideoTitleTags(raw: string): string {
  return raw
    .replace(/\((official\s*(music\s*)?video|music\s*video|lyric\s*video|official\s*visualizer|visualizer|official\s*audio|audio|lyrics|4k|hd)\)/gi, ' ')
    .replace(/\[(official\s*(music\s*)?video|music\s*video|lyric\s*video|official\s*visualizer|visualizer|official\s*audio|audio|lyrics|4k|hd)\]/gi, ' ')
    .replace(/\|\s*(official\s*(music\s*)?video|music\s*video)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function hasVideoTitleMarker(raw?: string): boolean {
  if (!raw) return false;
  return /(official\s*(music\s*)?video|music\s*video|lyric\s*video|visualizer)/i.test(raw);
}

function normalizeAudioCmp(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export async function resolveBrowserAudioSongId(track: Track): Promise<string> {
  if (!track?.id) return '';
  const cached = BROWSER_AUDIO_SONG_ID_CACHE.get(track.id);
  if (cached) return cached;
  if (track.isAudio === true || !hasVideoTitleMarker(track.title)) {
    return track.id;
  }

  const cleanTitle = stripVideoTitleTags(track.title || '');
  if (!cleanTitle || /^untitled/i.test(cleanTitle)) {
    return track.id;
  }
  const cleanedArtist = cleanArtistLookupName(track.artist || '');
  const cleanArtist =
    cleanedArtist && !/^(unknown artist|artist)$/i.test(cleanedArtist)
      ? cleanedArtist
      : '';
  const query = cleanArtist ? `${cleanTitle} ${cleanArtist}` : cleanTitle;

  try {
    const res = await searchMusic(query, 'songs', AbortSignal.timeout(950));
    const normTitle = normalizeAudioCmp(cleanTitle);
    const titleWords = normTitle.split(' ').filter(Boolean);
    const artistWords = normalizeAudioCmp(cleanArtist)
      .split(' ')
      .filter((w) => w.length >= 2);
    const best = res.tracks.find((c) => {
      if (!c.id || c.id === track.id || c.isAudio === false) return false;
      const ct = normalizeAudioCmp(stripVideoTitleTags(c.title));
      if (!ct) return false;
      const titleMatch =
        ct === normTitle ||
        (titleWords.length >= 2 && (ct.includes(normTitle) || normTitle.includes(ct)));
      if (!titleMatch) return false;
      if (artistWords.length === 0) return true;
      const combined = `${normalizeAudioCmp(c.artist)} ${ct}`;
      return artistWords.some((w) => combined.includes(w));
    });
    const chosen = best?.id || track.id;
    if (BROWSER_AUDIO_SONG_ID_CACHE.size >= 512) {
      BROWSER_AUDIO_SONG_ID_CACHE.clear();
    }
    BROWSER_AUDIO_SONG_ID_CACHE.set(track.id, chosen);
    return chosen;
  } catch {
    return track.id;
  }
}

export interface StreamInfoResult {
  playbackMode: 'direct' | 'embed';
  streamUrl: string | null;
  durationSeconds?: number;
  provider?: string;
}

const STREAM_INFO_CACHE = new Map<string, { data: StreamInfoResult; expiresAt: number }>();
const STREAM_INFO_IN_FLIGHT = new Map<string, Promise<StreamInfoResult>>();
const PREWARM_SEEN = new Map<string, number>();

export function prewarmStreamInfo(
  videoId: string,
  preset: AppSettings['instancePreset'] = 'auto',
  audioQuality: AppSettings['audioQuality'] = 'best',
  trackMeta?: { title?: string; artist?: string; isAudio?: boolean }
): void {
  const cleanId = videoId?.trim();
  if (!cleanId) return;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
  const now = Date.now();
  const prev = PREWARM_SEEN.get(cleanId) || 0;
  if (now - prev < 60_000) return;
  if (PREWARM_SEEN.size >= 80) {
    const oldest = PREWARM_SEEN.keys().next().value;
    if (oldest) PREWARM_SEEN.delete(oldest);
  }
  PREWARM_SEEN.set(cleanId, now);

  if (isTauriRuntime()) {
    void prewarmNativeStream(cleanId, preset, audioQuality, trackMeta);
    return;
  }

  const cacheKey = `${cleanId}:${preset}:${audioQuality}`;
  const cached = STREAM_INFO_CACHE.get(cacheKey);
  if (cached && cached.expiresAt > now) return;

  void getStreamInfo(cleanId, preset, audioQuality, false, trackMeta, true).catch(() => {});
}

export async function getStreamInfo(
  videoId: string,
  preset: AppSettings['instancePreset'] = 'auto',
  audioQuality: AppSettings['audioQuality'] = 'best',
  forceFallback = false,
  trackMeta?: { title?: string; artist?: string; isAudio?: boolean },
  isPreload = false
): Promise<StreamInfoResult> {
  const cacheKey = `${videoId}:${preset}:${audioQuality}`;
  if (!forceFallback) {
    const cached = STREAM_INFO_CACHE.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.data;
    }
    const existing = STREAM_INFO_IN_FLIGHT.get(cacheKey);
    if (existing) {
      return existing;
    }
  }

  const activeProxy = getActiveProxyBase();

  const fetchStreamViaBase = async (base: string, timeoutMs: number): Promise<StreamInfoResult | null> => {
    const url = `${base}/api/newpipe/streams/${encodeURIComponent(videoId)}?preset=${encodeURIComponent(preset)}${forceFallback ? '&fallback=1' : ''}`;
    const result = await safeFetchJson<StreamInfoResult>(url, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (result.ok && result.data) {
      if (result.data.playbackMode === 'direct' && result.data.streamUrl) {
        return {
          ...result.data,
          streamUrl: base ? resolveProxyEndpointUrl(base, result.data.streamUrl) : result.data.streamUrl,
        };
      }
      return result.data;
    }
    return null;
  };

  const run = async (): Promise<StreamInfoResult> => {
    if (isTauriRuntime()) {
      const nativeStream = await resolveNativeStreamInfo(
        videoId,
        preset,
        audioQuality,
        forceFallback,
        trackMeta,
        isPreload
      );
      if (nativeStream?.playbackMode === 'direct' && nativeStream.streamUrl) {
        return nativeStream;
      }
      if (activeProxy) {
        const proxyData = await fetchStreamViaBase(activeProxy.url, forceFallback ? 12000 : 8000);
        if (proxyData?.playbackMode === 'direct' && proxyData.streamUrl) {
          return proxyData;
        }
      }
      return {
        playbackMode: 'embed',
        streamUrl: null,
        durationSeconds: 180,
      };
    }

    let serverEmbedFallback: StreamInfoResult | null = null;
    const primaryBase = activeProxy?.mode === 'prefer' ? activeProxy.url : '';

    const serverTask = fetchStreamViaBase(primaryBase, forceFallback ? 9000 : 4800)
      .then((data) => {
        if (data) {
          if (data.playbackMode === 'direct' && data.streamUrl) {
            return data;
          }
          if (data.playbackMode === 'embed') {
            serverEmbedFallback = {
              playbackMode: 'embed',
              streamUrl: null,
              durationSeconds: data.durationSeconds || 180,
              provider: data.provider,
            };
          }
        }
        throw new Error('Server did not return direct stream');
      });

    const secondaryProxyTask =
      activeProxy && activeProxy.mode === 'fallback'
        ? fetchStreamViaBase(activeProxy.url, forceFallback ? 10000 : 6500).then((data) => {
            if (data?.playbackMode === 'direct' && data.streamUrl) {
              return data;
            }
            throw new Error('Proxy server did not return direct stream');
          })
        : null;

    // Browser direct Piped / Invidious mirror fallback (raced in parallel with serverTask)
    const pipedMirrors = [
      ...(preset === 'piped_kavin' ? ['https://pipedapi.kavin.rocks'] : []),
      'https://api.piped.private.coffee',
      'https://pipedapi.ducks.party',
      'https://pipedapi.kavin.rocks',
    ].filter((v, i, a) => a.indexOf(v) === i);

    const invidiousNodes = [
      'https://inv.nadeko.net',
      'https://invidious.nerdvpn.de',
      'https://yewtu.be',
    ];

    const mirrorTimeoutMs = forceFallback ? 5000 : 3200;
    const raceBudgetMs = forceFallback ? 9500 : 5000;

    try {
      const directWinner = await Promise.race([
        Promise.any([
          serverTask,
          ...(secondaryProxyTask ? [secondaryProxyTask] : []),
          ...pipedMirrors.map(async (mirror) => {
            const resp = await fetch(`${mirror}/streams/${encodeURIComponent(videoId)}`, {
              headers: { Accept: 'application/json' },
              signal: AbortSignal.timeout(mirrorTimeoutMs),
            });
            if (!resp.ok) throw new Error('Mirror failed');
            const json = (await resp.json()) as {
              duration?: number;
              audioStreams?: Array<{ url?: string; mimeType?: string; bitrate?: number }>;
            };
            const streams = (json.audioStreams || [])
              .filter((s) => {
                if (!s.url || s.url.includes('sabr=1')) return false;
                const m = (s.mimeType || '').toLowerCase();
                if (
                  m.includes('ec-3') ||
                  m.includes('eac3') ||
                  m.includes('ac-3') ||
                  m.includes('ac3') ||
                  m.includes('dtse') ||
                  m.includes('dts') ||
                  m.includes('mlpa') ||
                  m.includes('ac-4') ||
                  m.includes('iamf')
                ) {
                  return false;
                }
                return m.startsWith('audio/') || m.includes('webm') || m.includes('mp4');
              })
              .sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0));
            for (const cand of streams.slice(0, 2)) {
              if (cand.url && (await probeBrowserAudioStreamUrl(cand.url))) {
                return {
                  playbackMode: 'direct' as const,
                  streamUrl: cand.url,
                  durationSeconds: Number(json.duration || 0) || undefined,
                  provider: mirror,
                };
              }
            }
            throw new Error('No reachable audio stream from current IP');
          }),
          ...invidiousNodes.map(async (nodeUrl) => {
            try {
              const infoResp = await fetch(`${nodeUrl}/api/v1/videos/${encodeURIComponent(videoId)}`, {
                headers: { Accept: 'application/json' },
                signal: AbortSignal.timeout(mirrorTimeoutMs),
              });
              if (infoResp.ok) {
                const json = (await infoResp.json()) as {
                  lengthSeconds?: number;
                  adaptiveFormats?: Array<{ url?: string; type?: string; bitrate?: string | number }>;
                };
                const formats = (json.adaptiveFormats || [])
                  .filter((f) => {
                    if (!f.url || f.url.includes('sabr=1')) return false;
                    const m = (f.type || '').toLowerCase();
                    if (
                      m.includes('ec-3') ||
                      m.includes('eac3') ||
                      m.includes('ac-3') ||
                      m.includes('ac3') ||
                      m.includes('dtse') ||
                      m.includes('dts') ||
                      m.includes('mlpa') ||
                      m.includes('ac-4') ||
                      m.includes('iamf')
                    ) {
                      return false;
                    }
                    return m.startsWith('audio/') || m.includes('webm') || m.includes('mp4');
                  })
                  .sort((a, b) => Number(b.bitrate || 0) - Number(a.bitrate || 0));
                for (const cand of formats.slice(0, 2)) {
                  if (cand.url && (await probeBrowserAudioStreamUrl(cand.url))) {
                    return {
                      playbackMode: 'direct' as const,
                      streamUrl: cand.url,
                      durationSeconds: Number(json.lengthSeconds || 0) || undefined,
                      provider: nodeUrl,
                    };
                  }
                }
              }
            } catch {
              // fall back to local node stream below
            }
            const invUrl = `${nodeUrl}/latest_version?id=${encodeURIComponent(videoId)}&itag=140&local=true`;
            if (await probeBrowserAudioStreamUrl(invUrl)) {
              return {
                playbackMode: 'direct' as const,
                streamUrl: invUrl,
                provider: nodeUrl,
              };
            }
            throw new Error('Invidious audio stream unavailable');
          }),
        ]),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), raceBudgetMs)),
      ]);
      if (directWinner) return directWinner;
    } catch {
      // final fallback to embed player
    }

    return (
      serverEmbedFallback || {
        playbackMode: 'embed',
        streamUrl: null,
        durationSeconds: 180,
      }
    );
  };

  const promise = run().then((res) => {
    if (res.playbackMode === 'direct' && res.streamUrl) {
      if (STREAM_INFO_CACHE.size >= 60) {
        const first = STREAM_INFO_CACHE.keys().next().value;
        if (first) STREAM_INFO_CACHE.delete(first);
      }
      STREAM_INFO_CACHE.set(cacheKey, {
        data: res,
        expiresAt: Date.now() + 3 * 60 * 1000,
      });
    }
    return res;
  });

  if (!forceFallback) {
    STREAM_INFO_IN_FLIGHT.set(cacheKey, promise);
  }
  try {
    return await promise;
  } finally {
    if (!forceFallback) {
      STREAM_INFO_IN_FLIGHT.delete(cacheKey);
    }
  }
}

/**
 * Fetches LRCLIB lyrics for background offline caching
 */
export async function prefetchLyricsForTrack(
  track: Track
): Promise<{ provider: 'lrclib'; candidate: LyricsCandidate } | null> {
  try {
    const params = new URLSearchParams({
      title: track.title,
      artist: track.artist,
      videoId: track.id,
      duration: String(Math.round(track.durationSeconds || 0)),
      provider: 'lrclib',
    });
    if (track.album) params.set('album', track.album);
    const data = await getLyrics(params);
    if (data.syncedLyrics || data.plainLyrics) {
      return {
        provider: 'lrclib',
        candidate: {
          id: 1,
          trackName: data.trackName || track.title,
          artistName: data.artistName || track.artist,
          syncedLyrics: data.syncedLyrics,
          plainLyrics: data.plainLyrics,
        },
      };
    }
  } catch {
    // ignore lyrics prefetch failure
  }
  return null;
}

/**
 * Fetches stream audio binary for offline encryption vault (web browser fallback)
 */
export async function getStreamAudioBlob(
  videoId: string,
  preset: string = 'auto',
  forceFallback = false
): Promise<{ ok: boolean; buffer?: ArrayBuffer; mimeType?: string; error?: string }> {
  const activeProxy = getActiveProxyBase();
  const tryFetchBlobFromBase = async (base: string) => {
    const targetUrl = `${base}/api/newpipe/stream-audio/${encodeURIComponent(videoId)}?preset=${encodeURIComponent(preset)}${forceFallback ? '&fallback=1' : ''}&download=1`;
    try {
      const resp = await fetch(targetUrl, {
        signal: AbortSignal.timeout(35000),
      });
      const contentType = resp.headers.get('content-type') || '';
      const expectedLen = Number(resp.headers.get('content-length') || 0);
      if (resp.ok && !contentType.includes('text/html') && !contentType.includes('application/json')) {
        const buffer = await resp.arrayBuffer();
        const u8 = new Uint8Array(buffer);
        if (
          isValidAudioPayload(u8) &&
          (expectedLen <= 0 || u8.byteLength === expectedLen)
        ) {
          const mime = sniffAudioMime(u8, contentType || 'audio/webm');
          return { ok: true, buffer, mimeType: mime };
        }
      }
    } catch {
      // continue to fallback
    }
    return null;
  };

  if (activeProxy?.mode === 'prefer') {
    const proxiedBlob = await tryFetchBlobFromBase(activeProxy.url);
    if (proxiedBlob) return proxiedBlob;
  }

  if (!isTauriRuntime()) {
    const localBlob = await tryFetchBlobFromBase('');
    if (localBlob) return localBlob;
  }

  if (activeProxy?.mode === 'fallback') {
    const proxiedBlob = await tryFetchBlobFromBase(activeProxy.url);
    if (proxiedBlob) return proxiedBlob;
  }

  const mirrors = [
    'https://api.piped.private.coffee',
    'https://pipedapi.ducks.party',
    'https://pipedapi.kavin.rocks',
    'https://pipedapi-libre.kavin.rocks',
  ];

  const invidiousNodes = [
    'https://inv.nadeko.net',
    'https://invidious.nerdvpn.de',
    'https://yewtu.be',
  ];

  try {
    const fallbackBlob = await Promise.race([
      Promise.any([
        ...mirrors.map(async (mirror) => {
          const streamResp = await fetch(`${mirror}/streams/${encodeURIComponent(videoId)}`, {
            headers: { Accept: 'application/json' },
            signal: AbortSignal.timeout(4500),
          });
          if (!streamResp.ok) throw new Error('Mirror failed');
          const json = (await streamResp.json()) as {
            audioStreams?: Array<{ url?: string; mimeType?: string; bitrate?: number }>;
          };
          const audioStreams = (json.audioStreams || []).filter((s) => {
            if (!s.url || s.url.includes('sabr=1')) return false;
            const mime = (s.mimeType || '').toLowerCase();
            return mime.startsWith('audio/') || mime.includes('webm') || mime.includes('mp4');
          });
          audioStreams.sort((a, b) => {
            const isWebmA = (a.mimeType || '').includes('webm') || (a.mimeType || '').includes('opus');
            const isWebmB = (b.mimeType || '').includes('webm') || (b.mimeType || '').includes('opus');
            return ((b.bitrate || 0) + (isWebmB ? 25000 : 0)) - ((a.bitrate || 0) + (isWebmA ? 25000 : 0));
          });
          for (const candidate of audioStreams.slice(0, 2)) {
            if (!candidate.url) continue;
            const audioResp = await fetch(candidate.url, { signal: AbortSignal.timeout(15000) });
            if (!audioResp.ok) continue;
            const ct = (audioResp.headers.get('content-type') || '').toLowerCase();
            if (
              ct.includes('text/html') ||
              ct.includes('application/json') ||
              ct.includes('text/plain') ||
              ct.includes('application/xml')
            ) {
              continue;
            }
            const expectedLen = Number(audioResp.headers.get('content-length') || 0);
            const buffer = await audioResp.arrayBuffer();
            const u8 = new Uint8Array(buffer);
            if (
              isValidAudioPayload(u8) &&
              (expectedLen <= 0 || u8.byteLength === expectedLen)
            ) {
              const mime = sniffAudioMime(u8, ct || 'audio/webm');
              return { ok: true as const, buffer, mimeType: mime };
            }
          }
          throw new Error('No playable audio stream candidate');
        }),
        ...invidiousNodes.map(async (nodeUrl) => {
          try {
            const infoResp = await fetch(`${nodeUrl}/api/v1/videos/${encodeURIComponent(videoId)}`, {
              headers: { Accept: 'application/json' },
              signal: AbortSignal.timeout(4500),
            });
            if (infoResp.ok) {
              const json = (await infoResp.json()) as {
                adaptiveFormats?: Array<{ url?: string; type?: string; bitrate?: string | number }>;
              };
              const formats = (json.adaptiveFormats || [])
                .filter((f) => {
                  if (!f.url || f.url.includes('sabr=1')) return false;
                  const mime = (f.type || '').toLowerCase();
                  return mime.startsWith('audio/') || mime.includes('webm') || mime.includes('mp4');
                })
                .sort((a, b) => Number(b.bitrate || 0) - Number(a.bitrate || 0));
              for (const cand of formats.slice(0, 2)) {
                if (!cand.url) continue;
                const audioResp = await fetch(cand.url, { signal: AbortSignal.timeout(15000) });
                if (!audioResp.ok) continue;
                const ct = (audioResp.headers.get('content-type') || '').toLowerCase();
                if (ct.includes('text/html') || ct.includes('application/json')) continue;
                const expectedLen = Number(audioResp.headers.get('content-length') || 0);
                const buffer = await audioResp.arrayBuffer();
                const u8 = new Uint8Array(buffer);
                if (isValidAudioPayload(u8) && (expectedLen <= 0 || u8.byteLength === expectedLen)) {
                  const mime = sniffAudioMime(u8, ct || cand.type || 'audio/mp4');
                  return { ok: true as const, buffer, mimeType: mime };
                }
              }
            }
          } catch {
            // fall back to direct Invidious local stream endpoint
          }
          for (const itag of ['140', '251']) {
            const audioResp = await fetch(
              `${nodeUrl}/latest_version?id=${encodeURIComponent(videoId)}&itag=${itag}&local=true`,
              { signal: AbortSignal.timeout(15000) }
            );
            if (!audioResp.ok) continue;
            const ct = (audioResp.headers.get('content-type') || '').toLowerCase();
            if (ct.includes('text/html') || ct.includes('application/json')) continue;
            const expectedLen = Number(audioResp.headers.get('content-length') || 0);
            const buffer = await audioResp.arrayBuffer();
            const u8 = new Uint8Array(buffer);
            if (isValidAudioPayload(u8) && (expectedLen <= 0 || u8.byteLength === expectedLen)) {
              const mime = sniffAudioMime(u8, ct || (itag === '251' ? 'audio/webm' : 'audio/mp4'));
              return { ok: true as const, buffer, mimeType: mime };
            }
          }
          throw new Error('Invidious blob unavailable');
        }),
      ]),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 22000)),
    ]);
    if (fallbackBlob) return fallbackBlob;
    return { ok: false, error: 'Audio stream unavailable in current browser environment' };
  } catch {
    return { ok: false, error: 'Audio stream unavailable in current browser environment' };
  }
}

/**
 * Fetches YouTube Music / NewPipe Up Next suggested queue tracks for a single song.
 */
export async function getSuggestedQueueForTrack(
  track: Track,
  preset: string = 'auto',
  signal?: AbortSignal
): Promise<Track[]> {
  if (!track?.id) return [];

  const seen = new Set<string>([track.id]);
  const filterFresh = (list: Track[]): Track[] => {
    const out: Track[] = [];
    for (const item of list) {
      if (!item?.id || seen.has(item.id)) continue;
      seen.add(item.id);
      out.push({
        ...item,
        thumbnail: upgradeThumbnailUrl(item.thumbnail, item.id),
      });
    }
    return out;
  };

  const activeProxy = getActiveProxyBase();

  const tryProxySuggestions = async (base: string) => {
    if (signal?.aborted) return null;
    const qs = new URLSearchParams({ preset });
    if (track.title) qs.set('title', track.title);
    if (track.artist) qs.set('artist', track.artist);
    const targetUrl = `${base}/api/newpipe/suggestions/${encodeURIComponent(track.id)}?${qs.toString()}`;

    const result = await safeFetchJson<{ tracks?: Track[] }>(targetUrl, {
      signal: signal || AbortSignal.timeout(10000),
    });
    if (signal?.aborted) return [];
    if (result.ok && Array.isArray(result.data?.tracks) && result.data.tracks.length > 0) {
      return filterFresh(result.data.tracks);
    }
    return null;
  };

  if (activeProxy?.mode === 'prefer') {
    const proxied = await tryProxySuggestions(activeProxy.url);
    if (proxied && proxied.length > 0) return proxied;
    if (signal?.aborted) return [];
  }

  // 1. Tauri Desktop native YouTube Music / YouTube / Piped Up Next resolver (zero CORS, direct local engine)
  if (isTauriRuntime()) {
    const native = await fetchQueueSuggestionsNative(track);
    if (signal?.aborted) return [];
    if (native.length > 0) {
      return filterFresh(native);
    }
  }

  // 2. Web browser: Try local Express backend
  if (!isTauriRuntime()) {
    const localSuggestions = await tryProxySuggestions('');
    if (signal?.aborted) return [];
    if (localSuggestions && localSuggestions.length > 0) {
      return localSuggestions;
    }
  }

  // 2b. Configured external proxy server fallback
  if (activeProxy?.mode === 'fallback') {
    const proxied = await tryProxySuggestions(activeProxy.url);
    if (signal?.aborted) return [];
    if (proxied && proxied.length > 0) return proxied;
  }

  // 3. Browser direct Piped /streams/:videoId relatedStreams fallback
  const mirrors =
    preset === 'piped_kavin'
      ? ['https://pipedapi.kavin.rocks', 'https://api.piped.private.coffee', 'https://pipedapi.adminforge.de']
      : preset === 'piped_adminforge'
        ? ['https://pipedapi.adminforge.de', 'https://api.piped.private.coffee', 'https://pipedapi.kavin.rocks']
        : ['https://api.piped.private.coffee', 'https://pipedapi.adminforge.de', 'https://pipedapi.kavin.rocks'];

  for (const mirror of mirrors) {
    if (signal?.aborted) return [];
    try {
      const resp = await fetch(`${mirror}/streams/${encodeURIComponent(track.id)}`, {
        headers: { Accept: 'application/json' },
        signal: signal || AbortSignal.timeout(4500),
      });
      if (!resp.ok) continue;
      const json = (await resp.json()) as {
        relatedStreams?: Array<{
          url?: string;
          title?: string;
          uploaderName?: string;
          duration?: number;
          thumbnail?: string;
          type?: string;
        }>;
      };
      const out: Track[] = [];
      for (const s of json.relatedStreams || []) {
        if (s.type && s.type !== 'stream') continue;
        const m = s.url?.match(/(?:v=|\/watch\?v=)([a-zA-Z0-9_-]{11})/);
        const id = m?.[1];
        if (!id || seen.has(id)) continue;
        seen.add(id);
        const dur = Number(s.duration || 0);
        const mins = Math.floor(dur / 60);
        const secs = dur % 60;
        out.push({
          id,
          title: s.title?.trim() || 'Untitled Track',
          artist: s.uploaderName?.trim() || 'Unknown Artist',
          durationSeconds: dur,
          durationLabel: `${mins}:${String(secs).padStart(2, '0')}`,
          thumbnail: upgradeThumbnailUrl(s.thumbnail, id),
          source: 'newpipe',
        });
      }
      if (out.length > 0) return out.slice(0, 25);
    } catch {
      // try next mirror
    }
  }

  // 4. Artist search fallback if upstream relatedStreams unavailable
  const cleanArtist = track.artist
    .split(/[,&]/)[0]
    .replace(/\s+(feat\.|ft\.|featuring)\s+.*$/i, '')
    .trim();
  const q = cleanArtist && !/^(unknown artist|various artists|artist)$/i.test(cleanArtist)
    ? cleanArtist
    : track.title;
  if (q && !signal?.aborted) {
    try {
      const searchRes = await searchMusic(q, 'songs', signal);
      return filterFresh(searchRes.tracks).slice(0, 20);
    } catch {
      // ignore
    }
  }

  return [];
}

/**
 * Builds personalized Top Track suggestions from seed tracks derived from the user's listening history.
 */
export async function getPersonalizedTopTracks(
  seeds: Track[],
  preset: string = 'auto',
  signal?: AbortSignal
): Promise<Track[]> {
  if (seeds.length === 0) return [];
  const chosenSeeds = seeds.slice(0, 3);
  const outcomes = await Promise.allSettled(
    chosenSeeds.map((seed) =>
      getSuggestedQueueForTrack(seed, preset, signal)
    )
  );
  if (signal?.aborted) return [];

  const buckets: Track[][] = outcomes.map((res) =>
    res.status === 'fulfilled'
      ? res.value.filter(
          (t) =>
            Boolean(t?.id && t.title) &&
            (t.durationSeconds > 0 || t.durationLabel !== '0:00')
        )
      : []
  );

  const seedIds = new Set(chosenSeeds.map((s) => s.id));
  const seen = new Set<string>();
  const combined: Track[] = [];
  const maxLen = Math.max(0, ...buckets.map((b) => b.length));

  for (let i = 0; i < maxLen; i++) {
    for (const bucket of buckets) {
      const candidate = bucket[i];
      if (!candidate || seen.has(candidate.id) || seedIds.has(candidate.id)) continue;
      seen.add(candidate.id);
      combined.push(candidate);
      if (combined.length >= 36) return combined;
    }
  }

  return combined;
}



