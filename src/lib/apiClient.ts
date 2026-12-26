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
  normalizeArtistMatchKey,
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

export function getCleanBaseUrl(_customProxyUrl?: string): string {
  return '';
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

function filterHomePlaylistRows(rows: PlaylistRow[]): PlaylistRow[] {
  return rows.filter((row) => {
    const id = (row.id || '').trim().toLowerCase();
    const title = (row.title || '').trim().toLowerCase().replace(/\s+/g, ' ');
    return (
      id !== 'row-curated-playlists' &&
      id !== 'row-curated-playlist' &&
      id !== 'row-community-playlists' &&
      id !== 'row-community-playlist' &&
      !title.includes('curated playlist') &&
      !title.includes('community playlist')
    );
  });
}

/**
 * Fetches Home Feed from live NewPipe/YouTube Music backend or proxy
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
  // 1. Tauri Desktop native YouTube Music / Piped resolver (zero CORS, direct local engine)
  if (isTauriRuntime()) {
    const nativeFeed = await fetchHomeFeedNative(batch, preset, undefined, forceRefresh);
    if (
      nativeFeed &&
      (nativeFeed.tracks.length > 0 || nativeFeed.playlistRows.length > 0)
    ) {
      const filteredRows = filterHomePlaylistRows(nativeFeed.playlistRows || []);
      return {
        ...nativeFeed,
        playlistRows: filteredRows,
        playlists:
          filteredRows.length > 0
            ? filteredRows.flatMap((r) => r.items)
            : nativeFeed.playlistRows?.length
              ? []
              : nativeFeed.playlists,
      };
    }
  }

  // 2. Web browser: Try local Express backend or proxy server
  if (!isTauriRuntime()) {
    const refreshParam = forceRefresh ? `&refresh=1&_ts=${Date.now()}` : '';
    const targetUrl = `/api/newpipe/home?batch=${batch}&preset=${encodeURIComponent(preset)}${refreshParam}`;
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
      const rawRows = Array.isArray(result.data.playlistRows) ? result.data.playlistRows : [];
      const rows = filterHomePlaylistRows(rawRows);
      const tracks = Array.isArray(result.data.tracks) ? result.data.tracks : [];
      const playlists =
        rows.length > 0
          ? rows.flatMap((r) => r.items)
          : rawRows.length > 0
            ? []
            : Array.isArray(result.data.playlists)
              ? result.data.playlists
              : [];

      if (tracks.length > 0 || rows.length > 0 || playlists.length > 0) {
        return {
          tracks,
          playlists,
          playlistRows: rows,
          hasMore: Boolean(result.data.hasMore),
          source: 'web_backend',
        };
      }
    }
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
            ? [{ id: 'row-pop-hits', title: 'Pop Hits', items: playlists.slice(0, 20) }]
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
 * Fetches status of the streaming engine or proxy
 */
export async function getApiStatus(): Promise<ApiStatus> {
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

function filterAudioPreference(tracks: Track[], _filter: string): Track[] {
  return tracks;
}

export async function searchMusic(
  query: string,
  filter: string = 'all',
  signal?: AbortSignal
): Promise<{ tracks: Track[]; playlists: PlaylistSummary[]; artists: ArtistSummary[] }> {
  const trimmed = query.trim();
  if (!trimmed) return { tracks: [], playlists: [], artists: [] };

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
    const targetUrl = `/api/newpipe/search?q=${encodeURIComponent(trimmed)}&filter=${encodeURIComponent(filter)}`;
    const result = await safeFetchJson<{
      tracks?: Track[];
      playlists?: PlaylistSummary[];
      artists?: ArtistSummary[];
    }>(targetUrl, { signal });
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
          return { tracks, playlists: [], artists };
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
    const qs = new URLSearchParams();
    if (params.id) qs.set('id', params.id);
    if (cleanParamName) qs.set('name', cleanParamName);
    if (params.preset) qs.set('preset', params.preset);

    const result = await safeFetchJson<ArtistDetails>(`/api/newpipe/artist?${qs.toString()}`);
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
    topTracks: topTracks.slice(0, 30),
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

  // 1. Tauri Desktop native YouTube Innertube + Next + Invidious resolver (zero CORS, direct engine)
  if (isTauriRuntime()) {
    const nativePlaylist = await fetchYouTubePlaylistNative(playlistId);
    if (nativePlaylist && nativePlaylist.tracks.length > 0) {
      return nativePlaylist;
    }
  }

  // 2. Web browser: Try local Express backend server
  if (!isTauriRuntime()) {
    const targetUrl = `/api/newpipe/playlist/${encodeURIComponent(playlistId)}`;
    const result = await safeFetchJson<{
      id?: string;
      title?: string;
      subtitle?: string;
      thumbnail?: string;
      tracks?: Track[];
    }>(targetUrl);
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
  const requestedRaw = (params.get('provider') || 'lrclib').trim().toLowerCase();
  const requestedProvider: 'lrclib' | 'musixmatch' =
    requestedRaw === 'musixmatch' ? 'musixmatch' : 'lrclib';
  const requestedLabel = requestedProvider === 'musixmatch' ? 'Musixmatch' : 'LRCLIB';

  if (!isTauriRuntime()) {
    const queryParams = new URLSearchParams(params);
    queryParams.set('provider', requestedProvider);
    const targetUrl = `/api/lyrics?${queryParams.toString()}`;

    const result = await safeFetchJson<LyricsResponse>(targetUrl);
    if (result.ok && result.data && (result.data.syncedLyrics || result.data.plainLyrics)) {
      return {
        ...result.data,
        provider: result.data.provider || requestedLabel,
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
          items?: Array<{ name?: string; verified?: boolean; subscribers?: number; thumbnail?: string; avatarUrl?: string }>;
        };
        const items = json.items || [];
        const targetKey = normalizeArtistMatchKey(clean);
        const scored = items
          .map((it) => {
            const rawName = (it.name || '').trim();
            const isTopic = /\s*[-–—]\s*Topic$/i.test(rawName);
            const isVevo = /vevo$/i.test(rawName);
            const key = normalizeArtistMatchKey(rawName);
            const compactKey = key.replace(/[^a-z0-9]/g, '');
            const compactTarget = targetKey.replace(/[^a-z0-9]/g, '');
            const subs = typeof it.subscribers === 'number' && it.subscribers > 0 ? it.subscribers : 0;
            const hasImg = Boolean((it.avatarUrl || it.thumbnail || '').startsWith('http'));
            if (!hasImg || !key) return { it, score: -1 };
            let score = 0;
            if (key === targetKey) score += 1000;
            else if (compactTarget && compactKey === compactTarget) score += 880;
            else if (compactTarget && compactKey === `${compactTarget}vevo`) score += 700;
            else if (targetKey && key.startsWith(`${targetKey} `)) score += 180;
            else if (targetKey && key.includes(targetKey)) score += 80;
            else return { it, score: -1 };
            if (it.verified) score += 260;
            if (isTopic) score -= 220;
            if (isVevo) score -= 120;
            if (subs > 0) score += Math.min(350, Math.log10(subs) * 45);
            return { it, score };
          })
          .filter((entry) => entry.score >= 500)
          .sort((a, b) => b.score - a.score);
        const best = scored[0]?.it;
        const raw = best?.avatarUrl || best?.thumbnail;
        if (raw) {
          return { url: upgradeAvatarUrl(raw), authoritative: true };
        }
      }
    } catch {
      // try next
    }
  }

  // 4. Piped music_songs uploaderAvatar fallback (only when uploaderName matches artist)
  const targetMatchKey = normalizeArtistMatchKey(clean);
  for (const mirror of mirrors) {
    try {
      const resp = await fetch(`${mirror}/search?q=${encodeURIComponent(clean)}&filter=music_songs`, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(3500),
      });
      if (resp.ok) {
        const json = (await resp.json()) as {
          items?: Array<{ uploaderAvatar?: string; uploaderName?: string }>;
        };
        const hit = (json.items || []).find((it) => {
          if (!it.uploaderAvatar || !it.uploaderAvatar.startsWith('http')) return false;
          const uploaderKey = normalizeArtistMatchKey(it.uploaderName || '');
          return Boolean(targetMatchKey && uploaderKey && uploaderKey === targetMatchKey);
        });
        if (hit?.uploaderAvatar) {
          return { url: upgradeAvatarUrl(hit.uploaderAvatar), authoritative: false };
        }
      }
    } catch {
      // try next
    }
  }

  return { url: '' };
}

async function probeBrowserAudioStreamUrl(url: string): Promise<boolean> {
  try {
    const resp = await fetch(url, {
      headers: { Range: 'bytes=0-1023' },
      signal: AbortSignal.timeout(950),
    });
    if (!resp.ok && resp.status !== 206) {
      await resp.body?.cancel().catch(() => {});
      return false;
    }
    const ct = (resp.headers.get('content-type') || '').toLowerCase();
    if (ct.includes('text/html') || ct.includes('application/json') || ct.includes('text/plain')) {
      await resp.body?.cancel().catch(() => {});
      return false;
    }
    if (!resp.body) {
      const buf = await resp.arrayBuffer();
      return buf.byteLength >= 512;
    }
    const reader = resp.body.getReader();
    let totalBytes = 0;
    try {
      while (totalBytes < 2048) {
        const { done, value } = await reader.read();
        if (done || !value) break;
        totalBytes += value.byteLength;
      }
      await reader.cancel().catch(() => {});
    } catch {
      await reader.cancel().catch(() => {});
    }
    return totalBytes >= 512;
  } catch {
    return false;
  }
}

export async function resolveBrowserAudioSongId(track: Track): Promise<string> {
  return track?.id || '';
}

let clientMirrorsBlockedUntil = 0;
const CLIENT_MIRROR_COOLDOWN_MS = 5 * 60 * 1000;

export interface StreamInfoResult {
  playbackMode: 'direct' | 'embed';
  streamProxyUrl: string | null;
  durationSeconds?: number;
  provider?: string;
  mimeType?: string;
  bitrate?: number;
}

const STREAM_INFO_CACHE = new Map<string, { data: StreamInfoResult; expiresAt: number }>();
const STREAM_INFO_IN_FLIGHT = new Map<string, Promise<StreamInfoResult>>();
const PREWARM_SEEN = new Map<string, number>();
let hoverPrewarmTimer: number | null = null;

export function scheduleHoverPrewarmStreamInfo(
  videoId: string,
  preset: AppSettings['instancePreset'] = 'auto',
  audioQuality: AppSettings['audioQuality'] = 'balanced',
  trackMeta?: { title?: string; artist?: string; isAudio?: boolean }
): void {
  const cleanId = videoId?.trim();
  if (!cleanId || typeof window === 'undefined') return;
  if (hoverPrewarmTimer !== null) {
    window.clearTimeout(hoverPrewarmTimer);
  }
  hoverPrewarmTimer = window.setTimeout(() => {
    hoverPrewarmTimer = null;
    prewarmStreamInfo(cleanId, preset, audioQuality, trackMeta);
  }, 40);
}

export function prewarmStreamInfo(
  videoId: string,
  preset: AppSettings['instancePreset'] = 'auto',
  audioQuality: AppSettings['audioQuality'] = 'balanced',
  trackMeta?: { title?: string; artist?: string; isAudio?: boolean }
): void {
  const cleanId = videoId?.trim();
  if (!cleanId) return;
  if (hoverPrewarmTimer !== null && typeof window !== 'undefined') {
    window.clearTimeout(hoverPrewarmTimer);
    hoverPrewarmTimer = null;
  }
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

  void getStreamInfo(cleanId, preset, audioQuality, false, trackMeta).catch(() => {});
}

const OFFICIAL_AUDIO_ID_CACHE = new Map<string, string>();

export function hasVideoTitleMarker(raw?: string): boolean {
  if (!raw) return false;
  const lower = raw.toLowerCase();
  return (
    lower.includes('official music video') ||
    lower.includes('official video') ||
    lower.includes('music video') ||
    lower.includes('lyric video') ||
    lower.includes('visualizer') ||
    lower.includes('official mv') ||
    lower.includes('[mv]') ||
    lower.includes('(mv)') ||
    lower.includes(' m/v') ||
    lower.includes('full video') ||
    lower.includes('hd video') ||
    lower.includes('4k video') ||
    lower.includes('(video)') ||
    lower.includes('[video]') ||
    lower.includes('performance video') ||
    lower.includes('dance video') ||
    lower.includes('live video') ||
    lower.includes('video clip')
  );
}

const CLIENT_REJECTED_AUDIO_ITAGS = new Set<number>([
  18, 22, 37, 38, 43, 44, 45, 46, 59, 78, 82, 83, 84, 85, 91, 92, 93, 94, 95, 96,
  133, 134, 135, 136, 137, 138, 141, 160, 171, 242, 243, 244, 245, 246, 247, 248,
  250, 251, 256, 258, 271, 278, 298, 299, 302, 303, 308, 313, 315, 325, 327, 328,
  330, 331, 332, 333, 334, 335, 336, 337, 394, 395, 396, 397, 398, 399, 400, 401, 402,
]);

function isRejectedClientAudioUrl(url: string): boolean {
  const lower = url.toLowerCase();
  if (lower.includes('sabr=1') || lower.includes('mime=video')) return true;
  const m = url.match(/[?&]itag=(\d+)/i);
  if (m && CLIENT_REJECTED_AUDIO_ITAGS.has(Number(m[1]))) return true;
  return false;
}

function resolveClientAudioBitrate(rawBitrate: unknown, url: string): number | null {
  const parsed = Number(rawBitrate || 0);
  if (Number.isFinite(parsed) && parsed > 0) {
    return parsed <= 200_000 ? parsed : null;
  }
  const m = url.match(/[?&]itag=(\d+)/i);
  const itag = m ? Number(m[1]) : NaN;
  if (itag === 139) return 48_000;
  if (itag === 140) return 128_000;
  return null;
}

export async function resolveOfficialAudioIdClient(track: Track): Promise<string> {
  if (isTauriRuntime()) return track.id;
  if (track.isAudio === true && !hasVideoTitleMarker(track.title)) return track.id;
  const cached = OFFICIAL_AUDIO_ID_CACHE.get(track.id);
  if (cached) return cached;
  try {
    const params = new URLSearchParams();
    if (track.title) params.set('title', track.title);
    if (track.artist) params.set('artist', track.artist);
    if (track.isAudio !== undefined) params.set('isAudio', String(track.isAudio));
    const resp = await safeFetchJson<{ resolvedId?: string }>(
      `/api/newpipe/resolve-audio/${encodeURIComponent(track.id)}?${params.toString()}`,
      { signal: AbortSignal.timeout(4500) }
    );
    const resolvedId = resp.ok && resp.data?.resolvedId ? resp.data.resolvedId : track.id;
    if (resolvedId) {
      if (OFFICIAL_AUDIO_ID_CACHE.size >= 400) {
        const first = OFFICIAL_AUDIO_ID_CACHE.keys().next().value;
        if (first) OFFICIAL_AUDIO_ID_CACHE.delete(first);
      }
      OFFICIAL_AUDIO_ID_CACHE.set(track.id, resolvedId);
      return resolvedId;
    }
  } catch {
    // keep original track.id if offline/timeout
  }
  return track.id;
}

export async function getStreamInfo(
  videoId: string,
  preset: AppSettings['instancePreset'] = 'auto',
  audioQuality: AppSettings['audioQuality'] = 'balanced',
  forceFallback = false,
  trackMeta?: { title?: string; artist?: string; isAudio?: boolean }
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

  const run = async (): Promise<StreamInfoResult> => {
    if (isTauriRuntime()) {
      const nativeStream = await resolveNativeStreamInfo(
        videoId,
        preset,
        audioQuality,
        forceFallback,
        trackMeta
      );
      if (nativeStream?.playbackMode === 'direct' && nativeStream.streamProxyUrl) {
        return nativeStream;
      }
      return {
        playbackMode: 'embed',
        streamProxyUrl: null,
        durationSeconds: 180,
      };
    }

    let serverEmbedFallback: StreamInfoResult | null = null;
    const streamParams = new URLSearchParams({
      preset,
      quality: audioQuality,
    });
    if (forceFallback) streamParams.set('fallback', '1');
    if (trackMeta?.title) streamParams.set('title', trackMeta.title);
    if (trackMeta?.artist) streamParams.set('artist', trackMeta.artist);
    if (trackMeta?.isAudio !== undefined) streamParams.set('isAudio', String(trackMeta.isAudio));

    const serverResult = await safeFetchJson<StreamInfoResult>(
      `/api/newpipe/streams/${encodeURIComponent(videoId)}?${streamParams.toString()}`,
      { signal: AbortSignal.timeout(forceFallback ? 8500 : 7000) }
    );
    if (serverResult.ok && serverResult.data) {
      if (serverResult.data.playbackMode === 'direct' && serverResult.data.streamProxyUrl) {
        return serverResult.data;
      }
      if (serverResult.data.playbackMode === 'embed') {
        serverEmbedFallback = {
          playbackMode: 'embed',
          streamProxyUrl: null,
          durationSeconds: serverResult.data.durationSeconds || 180,
          provider: serverResult.data.provider,
        };
      }
    }

    // Skip repeatedly hitting blocked public mirrors from the browser on every song start
    if (Date.now() < clientMirrorsBlockedUntil && !forceFallback) {
      return (
        serverEmbedFallback || {
          playbackMode: 'embed',
          streamProxyUrl: null,
          durationSeconds: 180,
        }
      );
    }

    // Only hit a single public Piped mirror from the client if the server could not return a direct stream
    const pipedMirrors = (
      preset === 'piped_kavin'
        ? ['https://pipedapi.kavin.rocks']
        : ['https://api.piped.private.coffee']
    );

    const invidiousNodes = forceFallback && Date.now() >= clientMirrorsBlockedUntil
      ? ['https://invidious.nerdvpn.de']
      : [];

    const mirrorTimeoutMs = forceFallback ? 2000 : 1400;
    const raceBudgetMs = forceFallback ? 2400 : 1800;

    try {
      const directWinner = await Promise.race([
        Promise.any([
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
                if (!s.url || isRejectedClientAudioUrl(s.url)) return false;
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
                  m.includes('iamf') ||
                  m.includes('opus') ||
                  m.includes('webm') ||
                  m.includes('vorbis') ||
                  m.includes('flac')
                ) {
                  return false;
                }
                if (!resolveClientAudioBitrate(s.bitrate, s.url)) {
                  return false;
                }
                return (
                  m.startsWith('audio/') &&
                  !m.startsWith('video/') &&
                  (m.includes('mp4') || m.includes('m4a') || m.includes('mp4a'))
                );
              })
              .sort((a, b) => {
                const ab = resolveClientAudioBitrate(a.bitrate, a.url || '') || 0;
                const bb = resolveClientAudioBitrate(b.bitrate, b.url || '') || 0;
                if (audioQuality === 'saver') return ab - bb;
                if (audioQuality === 'balanced') {
                  const aOver = ab > 136_000 ? 10_000_000 : 0;
                  const bOver = bb > 136_000 ? 10_000_000 : 0;
                  return (aOver + Math.abs(ab - 80_000)) - (bOver + Math.abs(bb - 80_000));
                }
                const aOverBest = ab > 165_000 ? 10_000_000 : 0;
                const bOverBest = bb > 165_000 ? 10_000_000 : 0;
                return (aOverBest - ab) - (bOverBest - bb);
              });
            for (const cand of streams.slice(0, 1)) {
              if (cand.url && (await probeBrowserAudioStreamUrl(cand.url))) {
                clientMirrorsBlockedUntil = 0;
                return {
                  playbackMode: 'direct' as const,
                  streamProxyUrl: cand.url,
                  durationSeconds: Number(json.duration || 0) || undefined,
                  provider: mirror,
                };
              }
            }
            throw new Error('No reachable audio stream from current IP');
          }),
          ...invidiousNodes.map(async (nodeUrl) => {
            const itags = audioQuality === 'saver' ? ['139'] : audioQuality === 'balanced' ? ['139', '140'] : ['140'];
            for (const itag of itags) {
              const proxyUrl = `${nodeUrl}/latest_version?id=${encodeURIComponent(videoId)}&itag=${itag}&local=true`;
              if (await probeBrowserAudioStreamUrl(proxyUrl)) {
                clientMirrorsBlockedUntil = 0;
                return {
                  playbackMode: 'direct' as const,
                  streamProxyUrl: proxyUrl,
                  provider: nodeUrl,
                };
              }
            }
            throw new Error('Invidious local proxy unavailable');
          }),
        ]),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), raceBudgetMs)),
      ]);
      if (directWinner) return directWinner;
    } catch {
      // final fallback to embed player
    }

    clientMirrorsBlockedUntil = Date.now() + CLIENT_MIRROR_COOLDOWN_MS;
    return (
      serverEmbedFallback || {
        playbackMode: 'embed',
        streamProxyUrl: null,
        durationSeconds: 180,
      }
    );
  };

  const promise = run().then((res) => {
    if (res.playbackMode === 'direct' && res.streamProxyUrl) {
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
  track: Track,
  preferredProvider: 'lrclib' | 'musixmatch' = 'lrclib'
): Promise<{ provider: 'lrclib' | 'musixmatch'; candidate: LyricsCandidate } | null> {
  try {
    const params = new URLSearchParams({
      title: track.title,
      artist: track.artist,
      videoId: track.id,
      duration: String(Math.round(track.durationSeconds || 0)),
      provider: preferredProvider,
    });
    if (track.album) params.set('album', track.album);
    const data = await getLyrics(params);
    if (data.syncedLyrics || data.plainLyrics) {
      const resolvedProv: 'lrclib' | 'musixmatch' =
        String(data.provider || '').toLowerCase() === 'musixmatch' ? 'musixmatch' : 'lrclib';
      return {
        provider: resolvedProv,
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
export async function romanizeLyricsLines(
  lines: string[],
  trackHint?: string,
  signal?: AbortSignal
): Promise<string[] | null> {
  if (isTauriRuntime() || lines.length === 0) return null;
  try {
    const resp = await fetch('/api/lyrics/romanize', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ lines, trackHint: trackHint || '' }),
      signal: signal || AbortSignal.timeout(15000),
    });
    if (!resp.ok) return null;
    const data = (await resp.json()) as { available?: boolean; lines?: unknown };
    if (
      data.available &&
      Array.isArray(data.lines) &&
      data.lines.length === lines.length &&
      data.lines.every((l) => typeof l === 'string')
    ) {
      return data.lines as string[];
    }
    return null;
  } catch {
    return null;
  }
}

export async function getStreamAudioBlob(
  videoId: string,
  preset: string = 'auto',
  forceFallback = false,
  audioQuality: AppSettings['audioQuality'] = 'balanced'
): Promise<{ ok: boolean; buffer?: ArrayBuffer; mimeType?: string; error?: string }> {
  if (!isTauriRuntime()) {
    const targetUrl = `/api/newpipe/stream-audio/${encodeURIComponent(videoId)}?preset=${encodeURIComponent(preset)}&quality=${encodeURIComponent(audioQuality)}${forceFallback ? '&fallback=1' : ''}&download=1`;
    try {
      const resp = await fetch(targetUrl, {
        signal: AbortSignal.timeout(35000),
      });
      const contentType = resp.headers.get('content-type') || '';
      const expectedLen = Number(resp.headers.get('content-length') || 0);
      if (
        resp.ok &&
        !contentType.toLowerCase().startsWith('video/') &&
        !contentType.includes('text/html') &&
        !contentType.includes('application/json')
      ) {
        const buffer = await resp.arrayBuffer();
        const u8 = new Uint8Array(buffer);
        if (
          isValidAudioPayload(u8) &&
          (expectedLen <= 0 || u8.byteLength === expectedLen)
        ) {
          const mime = sniffAudioMime(u8, 'audio/mp4');
          if (mime === 'audio/mp4') {
            return { ok: true, buffer, mimeType: mime };
          }
        }
      }
    } catch {
      // continue to sequential single-mirror fallback below
    }
  }

  const mirrors = [
    'https://api.piped.private.coffee',
    'https://pipedapi.ducks.party',
    'https://pipedapi.kavin.rocks',
  ];

  // Try ONE mirror sequentially to avoid downloading multiple full tracks in parallel
  for (const mirror of mirrors) {
    try {
      const streamResp = await fetch(`${mirror}/streams/${encodeURIComponent(videoId)}`, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(2500),
      });
      if (!streamResp.ok) continue;
      const json = (await streamResp.json()) as {
        audioStreams?: Array<{ url?: string; mimeType?: string; bitrate?: number }>;
      };
      const audioStreams = (json.audioStreams || []).filter((s) => {
        if (!s.url || isRejectedClientAudioUrl(s.url)) return false;
        const mime = (s.mimeType || '').toLowerCase();
        if (mime.startsWith('video/') || mime.includes('video/') || mime.includes('webm') || mime.includes('opus')) {
          return false;
        }
        if (!resolveClientAudioBitrate(s.bitrate, s.url)) {
          return false;
        }
        return mime.startsWith('audio/') && (mime.includes('mp4') || mime.includes('m4a') || mime.includes('mp4a'));
      });
      audioStreams.sort((a, b) => {
        const ab = resolveClientAudioBitrate(a.bitrate, a.url || '') || 0;
        const bb = resolveClientAudioBitrate(b.bitrate, b.url || '') || 0;
        if (audioQuality === 'saver') return ab - bb;
        if (audioQuality === 'balanced') {
          return Math.abs(ab - 80_000) - Math.abs(bb - 80_000);
        }
        return bb - ab;
      });
      const candidate = audioStreams[0];
      if (!candidate?.url) continue;
      const audioResp = await fetch(candidate.url, { signal: AbortSignal.timeout(9000) });
      if (!audioResp.ok) continue;
      const ct = (audioResp.headers.get('content-type') || '').toLowerCase();
      if (
        ct.startsWith('video/') ||
        ct.includes('video/') ||
        ct.includes('webm') ||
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
        const mime = sniffAudioMime(u8, ct || 'audio/mp4');
        if (mime === 'audio/mp4') {
          return { ok: true as const, buffer, mimeType: mime };
        }
      }
    } catch {
      // try next mirror
    }
  }

  // Last-resort single Invidious attempt (strictly audio-only M4A)
  try {
    const itags = audioQuality === 'saver' ? ['139'] : audioQuality === 'balanced' ? ['139', '140'] : ['140'];
    for (const itag of itags) {
      const audioResp = await fetch(
        `https://inv.nadeko.net/latest_version?id=${encodeURIComponent(videoId)}&itag=${itag}&local=true`,
        { signal: AbortSignal.timeout(9000) }
      );
      if (audioResp.ok) {
        const ct = (audioResp.headers.get('content-type') || '').toLowerCase();
        if (!ct.startsWith('video/') && !ct.includes('video/') && !ct.includes('text/html') && !ct.includes('application/json')) {
          const expectedLen = Number(audioResp.headers.get('content-length') || 0);
          const buffer = await audioResp.arrayBuffer();
          const u8 = new Uint8Array(buffer);
          if (isValidAudioPayload(u8) && (expectedLen <= 0 || u8.byteLength === expectedLen)) {
            const mime = sniffAudioMime(u8, 'audio/mp4');
            if (mime === 'audio/mp4') {
              return { ok: true as const, buffer, mimeType: mime };
            }
          }
        }
      }
    }
  } catch {
    // ignore
  }

  return { ok: false, error: 'Audio stream unavailable in current browser environment' };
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
    const qs = new URLSearchParams({ preset });
    if (track.title) qs.set('title', track.title);
    if (track.artist) qs.set('artist', track.artist);
    const targetUrl = `/api/newpipe/suggestions/${encodeURIComponent(track.id)}?${qs.toString()}`;

    const result = await safeFetchJson<{ tracks?: Track[] }>(targetUrl, { signal });
    if (signal?.aborted) return [];
    if (result.ok && Array.isArray(result.data?.tracks) && result.data.tracks.length > 0) {
      return filterFresh(result.data.tracks);
    }
  }

  // 3. Browser direct Piped /streams/:videoId relatedStreams fallback (raced in parallel)
  const mirrors =
    preset === 'piped_kavin'
      ? ['https://pipedapi.kavin.rocks', 'https://api.piped.private.coffee', 'https://pipedapi.adminforge.de']
      : preset === 'piped_adminforge'
        ? ['https://pipedapi.adminforge.de', 'https://api.piped.private.coffee', 'https://pipedapi.kavin.rocks']
        : ['https://api.piped.private.coffee', 'https://pipedapi.adminforge.de', 'https://pipedapi.kavin.rocks'];

  if (!signal?.aborted) {
    try {
      const mirrorTracks = await Promise.any(
        mirrors.map(async (mirror) => {
          const mirrorController = new AbortController();
          const timer = setTimeout(() => mirrorController.abort(), 3200);
          const onParentAbort = () => mirrorController.abort();
          signal?.addEventListener('abort', onParentAbort, { once: true });
          try {
            const resp = await fetch(`${mirror}/streams/${encodeURIComponent(track.id)}`, {
              headers: { Accept: 'application/json' },
              signal: mirrorController.signal,
            });
            if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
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
            const localSeen = new Set<string>([track.id]);
            for (const s of json.relatedStreams || []) {
              if (s.type && s.type !== 'stream') continue;
              const m = s.url?.match(/(?:v=|\/watch\?v=)([a-zA-Z0-9_-]{11})/);
              const id = m?.[1];
              if (!id || localSeen.has(id)) continue;
              localSeen.add(id);
              const dur = Number(s.duration || 0);
              const mins = Math.floor(dur / 60);
              const secs = dur % 60;
              out.push({
                id,
                title: s.title?.trim() || 'Untitled Track',
                artist: stripTopicSuffix(s.uploaderName?.trim() || '') || 'Unknown Artist',
                durationSeconds: dur,
                durationLabel: `${mins}:${String(secs).padStart(2, '0')}`,
                thumbnail: upgradeThumbnailUrl(s.thumbnail, id),
                source: 'newpipe',
              });
            }
            if (out.length === 0) throw new Error('Empty relatedStreams');
            return out.slice(0, 25);
          } finally {
            clearTimeout(timer);
            signal?.removeEventListener('abort', onParentAbort);
          }
        })
      );
      if (!signal?.aborted && mirrorTracks.length > 0) {
        return filterFresh(mirrorTracks);
      }
    } catch {
      // all Piped mirrors unavailable; fall through to artist song search
    }
  }

  // 4. Artist search fallback if upstream relatedStreams unavailable
  const cleanArtist = stripTopicSuffix(
    (track.artist || '')
      .split('•')[0]
      .split(/[,&]/)[0]
      .replace(/\s+(feat\.|ft\.|featuring)\s+.*$/i, '')
      .trim()
  );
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



