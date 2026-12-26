import { GoogleGenAI } from '@google/genai';
import 'dotenv/config';
import { execFile } from 'child_process';
import crypto from 'crypto';
import express from 'express';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const VIDEO_ID_RE = /^[a-zA-Z0-9_-]{11}$/;
const PLAYLIST_ID_RE = /^[a-zA-Z0-9_-]{2,128}$/;

const PIPED_ALLOWLIST: Record<string, string> = {
  auto: '',
  piped_private: 'https://api.piped.private.coffee',
  piped_kavin: 'https://pipedapi.kavin.rocks',
  piped_adminforge: 'https://pipedapi.adminforge.de',
};

export interface NormalizedTrack {
  id: string;
  title: string;
  artist: string;
  album?: string;
  durationSeconds: number;
  durationLabel: string;
  thumbnail: string;
  source: 'newpipe' | 'ytmusic';
  isAudio?: boolean;
}

export interface NormalizedPlaylist {
  id: string;
  title: string;
  subtitle: string;
  thumbnail: string;
  trackCount?: number;
}

export interface PlaylistRow {
  id: string;
  title: string;
  items: NormalizedPlaylist[];
}

export interface NormalizedArtist {
  id: string;
  name: string;
  thumbnail: string;
  subscriberText?: string;
}

function getConfiguredNewpipeBase(): string | null {
  const raw = process.env.NEWPIPE_API_URL?.trim();
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    return parsed.origin + parsed.pathname.replace(/\/+$/, '');
  } catch {
    return null;
  }
}

function buildNewpipeHeaders(): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'User-Agent': 'LunaMusic-Tauri/1.0',
  };
  const apiKey = process.env.NEWPIPE_API_KEY?.trim();
  if (apiKey) {
    headers['Authorization'] = `Bearer ${apiKey}`;
    headers['X-API-Key'] = apiKey;
  }
  return headers;
}

function parseDurationToSeconds(text: string): number {
  if (!text) return 0;
  const parts = text.split(':').map((p) => Number(p.trim()));
  if (parts.some((n) => Number.isNaN(n))) return 0;
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  return 0;
}

function formatSeconds(sec: number): string {
  if (!sec || sec <= 0) return '0:00';
  const hrs = Math.floor(sec / 3600);
  const mins = Math.floor((sec % 3600) / 60);
  const secs = Math.floor(sec % 60);
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

function extractText(node: unknown): string {
  if (!node || typeof node !== 'object') return '';
  const obj = node as Record<string, unknown>;
  if (typeof obj.simpleText === 'string') return obj.simpleText;
  if (Array.isArray(obj.runs)) {
    return obj.runs
      .map((r) => (r && typeof r === 'object' && typeof (r as Record<string, unknown>).text === 'string'
        ? String((r as Record<string, unknown>).text)
        : ''))
      .join('');
  }
  return '';
}

function stripTopicSuffix(raw?: string | null): string {
  if (!raw || typeof raw !== 'string') return '';
  return raw.replace(/\s*[-–—]\s*Topic$/i, '').trim();
}

function unwrapImageProxyUrl(rawUrl: string): string {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  let trimmed = rawUrl.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('//')) trimmed = `https:${trimmed}`;
  try {
    const parsed = new URL(trimmed);
    const proxiedHost = parsed.searchParams.get('host')?.trim();
    if (proxiedHost && /^[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/.test(proxiedHost)) {
      const rest = new URLSearchParams(parsed.searchParams);
      rest.delete('host');
      const qs = rest.toString();
      return `https://${proxiedHost}${parsed.pathname}${qs ? `?${qs}` : ''}`;
    }
  } catch {
    // ignore
  }
  return trimmed;
}

function upgradeGoogleCdnUrl(rawUrl: string, eqToken: string): string {
  try {
    const parsed = new URL(rawUrl);
    let pathname = parsed.pathname;
    if (/=[^/]+$/.test(pathname)) {
      pathname = pathname.replace(/=[^/]+$/, `=${eqToken}`);
    } else if (/\/(?:s\d+|w\d+-h\d+)[^/]*(?:\/|$)/.test(pathname)) {
      pathname = pathname.replace(/\/(?:s\d+|w\d+-h\d+)[^/]*(\/|$)/, `/${eqToken}$1`);
    } else {
      pathname = `${pathname}=${eqToken}`;
    }
    parsed.pathname = pathname;
    parsed.search = '';
    parsed.hash = '';
    return parsed.toString();
  } catch {
    const base = rawUrl.split(/[?#]/)[0].replace(/=[^/?#]+$/, '');
    return `${base}=${eqToken}`;
  }
}

function upgradeThumbnailUrl(url: string, fallbackVideoId?: string): string {
  const unwrapped = unwrapImageProxyUrl(url);
  if (!unwrapped) {
    if (fallbackVideoId && VIDEO_ID_RE.test(fallbackVideoId)) {
      return `https://i.ytimg.com/vi/${fallbackVideoId}/hqdefault.jpg`;
    }
    return '';
  }
  if (unwrapped.includes('googleusercontent.com') || unwrapped.includes('ggpht.com')) {
    return upgradeGoogleCdnUrl(unwrapped, 'w720-h720-l90-rj');
  }
  const ytMatch = unwrapped.match(/ytimg\.com\/vi(?:_webp)?\/([a-zA-Z0-9_-]{11})\//);
  const ytId = ytMatch?.[1] || (fallbackVideoId && VIDEO_ID_RE.test(fallbackVideoId) ? fallbackVideoId : '');
  if (ytId && (unwrapped.includes('ytimg.com/vi/') || unwrapped.includes('ytimg.com/vi_webp/'))) {
    if (
      unwrapped.includes('/maxresdefault') ||
      unwrapped.includes('/sddefault') ||
      unwrapped.includes('/hq720')
    ) {
      return unwrapped;
    }
    return `https://i.ytimg.com/vi/${ytId}/hqdefault.jpg`;
  }
  return unwrapped;
}

function cleanArtistAvatarUrl(rawUrl: string): string {
  const unwrapped = unwrapImageProxyUrl(rawUrl);
  if (!unwrapped) return '';
  if (unwrapped.includes('googleusercontent.com') || unwrapped.includes('ggpht.com')) {
    return upgradeGoogleCdnUrl(unwrapped, 's512-c-k-c0x00ffffff-no-rj');
  }
  return unwrapped;
}

function pickLargestThumbnail(thumbContainer: unknown, fallbackVideoId?: string): string {
  let url = '';
  if (thumbContainer && typeof thumbContainer === 'object') {
    const obj = thumbContainer as Record<string, unknown>;
    const thumbs =
      (obj.musicThumbnailRenderer as Record<string, unknown> | undefined)?.thumbnail as Record<string, unknown> | undefined
      ?? obj;
    const list = (thumbs?.thumbnails as Array<{ url?: string; width?: number }> | undefined) || [];
    if (list.length > 0) {
      const sorted = [...list].sort((a, b) => (b.width || 0) - (a.width || 0));
      const found = sorted[0]?.url;
      if (found && found.startsWith('https://')) {
        url = found;
      }
    }
  }
  return upgradeThumbnailUrl(url, fallbackVideoId);
}


function collectNodesByKey(root: unknown, targetKey: string, out: Record<string, unknown>[] = []): Record<string, unknown>[] {
  if (!root || typeof root !== 'object') return out;
  if (Array.isArray(root)) {
    for (const item of root) collectNodesByKey(item, targetKey, out);
    return out;
  }
  const rec = root as Record<string, unknown>;
  if (rec[targetKey] && typeof rec[targetKey] === 'object') {
    out.push(rec[targetKey] as Record<string, unknown>);
  }
  for (const key of Object.keys(rec)) {
    if (key !== targetKey) {
      collectNodesByKey(rec[key], targetKey, out);
    }
  }
  return out;
}

function parseResponsiveTrack(item: Record<string, unknown>): NormalizedTrack | null {
  const flexCols = (item.flexColumns as Array<Record<string, unknown>> | undefined) || [];
  const titleTextNode = (flexCols[0]?.musicResponsiveListItemFlexColumnRenderer as Record<string, unknown> | undefined)
    ?.text as Record<string, unknown> | undefined;
  const titleRuns = (titleTextNode?.runs as Array<Record<string, unknown>> | undefined) || [];
  let titleWatchEndpoint: Record<string, unknown> | undefined;
  let titleVideoId = '';
  for (const run of titleRuns) {
    const we = (run?.navigationEndpoint as Record<string, unknown> | undefined)
      ?.watchEndpoint as Record<string, unknown> | undefined;
    if (typeof we?.videoId === 'string' && VIDEO_ID_RE.test(we.videoId)) {
      titleWatchEndpoint = we;
      titleVideoId = we.videoId;
      break;
    }
  }

  const overlay = item.overlay as Record<string, unknown> | undefined;
  const playEndpoint =
    ((overlay?.musicItemThumbnailOverlayRenderer as Record<string, unknown> | undefined)
      ?.content as Record<string, unknown> | undefined)
      ?.musicPlayButtonRenderer as Record<string, unknown> | undefined;
  const playNav = playEndpoint?.playNavigationEndpoint as Record<string, unknown> | undefined;
  const itemNav = item.navigationEndpoint as Record<string, unknown> | undefined;
  const playWatchEndpoint = playNav?.watchEndpoint as Record<string, unknown> | undefined;
  const itemWatchEndpoint = itemNav?.watchEndpoint as Record<string, unknown> | undefined;
  const playlistItemVideoId = (item.playlistItemData as Record<string, unknown> | undefined)?.videoId;

  const watchEndpoint = titleWatchEndpoint ?? playWatchEndpoint ?? itemWatchEndpoint;
  const videoId =
    titleVideoId ||
    (typeof playWatchEndpoint?.videoId === 'string' && VIDEO_ID_RE.test(playWatchEndpoint.videoId)
      ? playWatchEndpoint.videoId
      : '') ||
    (typeof playlistItemVideoId === 'string' && VIDEO_ID_RE.test(playlistItemVideoId)
      ? playlistItemVideoId
      : '') ||
    (typeof itemWatchEndpoint?.videoId === 'string' && VIDEO_ID_RE.test(itemWatchEndpoint.videoId)
      ? itemWatchEndpoint.videoId
      : '');

  if (!VIDEO_ID_RE.test(videoId)) return null;

  const titleText = extractText(titleTextNode);
  const subText = extractText(
    (flexCols[1]?.musicResponsiveListItemFlexColumnRenderer as Record<string, unknown> | undefined)?.text
  );

  if (!titleText) return null;

  const subParts = subText.split('•').map((s) => s.trim()).filter(Boolean);
  let artist = 'Unknown Artist';
  let album: string | undefined;
  let durationLabel = '';
  let durationSeconds = 0;
  let explicitMediaType: 'audio' | 'video' | undefined;

  for (const part of subParts) {
    if (/^\d{1,2}:\d{2}(:\d{2})?$/.test(part)) {
      durationLabel = part;
      durationSeconds = parseDurationToSeconds(part);
    } else if (/^Song$/i.test(part)) {
      explicitMediaType = 'audio';
      continue;
    } else if (/^Video$/i.test(part)) {
      explicitMediaType = 'video';
      continue;
    } else if (/^(Single|EP)$/i.test(part)) {
      continue;
    } else if (artist === 'Unknown Artist') {
      artist = part;
    } else if (!album) {
      album = part;
    }
  }

  const fixedCols = (item.fixedColumns as Array<Record<string, unknown>> | undefined) || [];
  if (!durationLabel) {
    for (const fc of fixedCols) {
      const fixedDur = extractText(
        (fc?.musicResponsiveListItemFixedColumnRenderer as Record<string, unknown> | undefined)?.text
      ).trim();
      if (/^\d{1,2}:\d{2}(:\d{2})?$/.test(fixedDur)) {
        durationLabel = fixedDur;
        durationSeconds = parseDurationToSeconds(fixedDur);
        break;
      }
    }
  }
  if (!durationLabel && flexCols.length > 2) {
    for (let i = 2; i < flexCols.length; i++) {
      const colText = extractText(
        (flexCols[i]?.musicResponsiveListItemFlexColumnRenderer as Record<string, unknown> | undefined)?.text
      ).trim();
      for (const token of colText.split('•').map((s) => s.trim())) {
        if (/^\d{1,2}:\d{2}(:\d{2})?$/.test(token)) {
          durationLabel = token;
          durationSeconds = parseDurationToSeconds(token);
          break;
        }
      }
      if (durationLabel) break;
    }
  }

  if (artist === 'Unknown Artist') {
    const accLabel = (
      (playEndpoint?.accessibilityPlayData as Record<string, unknown> | undefined)
        ?.accessibilityData as Record<string, unknown> | undefined
    )?.label;
    if (typeof accLabel === 'string' && accLabel.startsWith('Play ')) {
      const rest = accLabel.slice(5);
      const dashIdx = rest.lastIndexOf(' - ');
      if (dashIdx > 0) {
        const extracted = rest.slice(dashIdx + 3).trim();
        if (extracted) artist = extracted;
      }
    }
  }

  const musicConfig = (
    (watchEndpoint?.watchEndpointMusicSupportedConfigs as Record<string, unknown> | undefined)
      ?.watchEndpointMusicConfig as Record<string, unknown> | undefined
  );
  const musicVideoType = typeof musicConfig?.musicVideoType === 'string' ? musicConfig.musicVideoType : '';
  let isAudio: boolean | undefined;
  if (musicVideoType === 'MUSIC_VIDEO_TYPE_ATV') {
    isAudio = true;
  } else if (musicVideoType === 'MUSIC_VIDEO_TYPE_OMV' || musicVideoType === 'MUSIC_VIDEO_TYPE_UGC') {
    isAudio = false;
  } else if (explicitMediaType === 'audio') {
    isAudio = true;
  } else if (explicitMediaType === 'video') {
    isAudio = false;
  }

  const thumbnail = pickLargestThumbnail(item.thumbnail, videoId);

  return {
    id: videoId,
    title: titleText,
    artist: stripTopicSuffix(artist) || 'Unknown Artist',
    album,
    durationSeconds,
    durationLabel: durationLabel || '0:00',
    thumbnail,
    source: 'ytmusic',
    ...(isAudio !== undefined ? { isAudio } : {}),
  };
}

function parseTwoRowPlaylist(item: Record<string, unknown>): NormalizedPlaylist | null {
  const nav = item.navigationEndpoint as Record<string, unknown> | undefined;
  const browseId = (nav?.browseEndpoint as Record<string, unknown> | undefined)?.browseId;
  const watchPlaylistId = (nav?.watchPlaylistEndpoint as Record<string, unknown> | undefined)?.playlistId;
  const rawId = typeof watchPlaylistId === 'string'
    ? watchPlaylistId
    : typeof browseId === 'string' &&
        (browseId.startsWith('VL') ||
          browseId.startsWith('PL') ||
          browseId.startsWith('RD') ||
          browseId.startsWith('OLAK5uy_') ||
          browseId.startsWith('MPREb_'))
      ? browseId
      : '';

  if (!rawId || !PLAYLIST_ID_RE.test(rawId)) return null;

  const title = extractText(item.title);
  const subtitle = extractText(item.subtitle);
  const thumbnail = pickLargestThumbnail(item.thumbnailRenderer);
  if (!title || !thumbnail) return null;

  return {
    id: rawId,
    title,
    subtitle: subtitle || 'YouTube Music Collection',
    thumbnail,
  };
}

function extractContinuationToken(payload: Record<string, unknown>): string | null {
  try {
    const raw = JSON.stringify(payload);
    const match = raw.match(/"continuation":"([^"]+)"/);
    return match?.[1] ? decodeURIComponent(match[1]) : null;
  } catch {
    return null;
  }
}

function extractNamedPlaylistRows(pages: Record<string, unknown>[]): PlaylistRow[] {
  const rowMap = new Map<string, { title: string; seenIds: Set<string>; items: NormalizedPlaylist[] }>();

  for (const page of pages) {
    const shelves = collectNodesByKey(page, 'musicCarouselShelfRenderer');
    for (const shelf of shelves) {
      const header = (shelf.header as Record<string, unknown> | undefined)
        ?.musicCarouselShelfBasicHeaderRenderer as Record<string, unknown> | undefined;
      const shelfTitle = extractText(header?.title).trim();
      if (!shelfTitle) continue;
      const normalizedShelfTitle = shelfTitle.toLowerCase().replace(/\s+/g, ' ');
      if (
        normalizedShelfTitle.includes('curated playlist') ||
        normalizedShelfTitle.includes('community playlist')
      ) {
        continue;
      }

      const contents = (shelf.contents as Array<Record<string, unknown>> | undefined) || [];
      // Skip "Moods & genres" navigation button shelves (not playlist collections)
      const hasOnlyNavButtons =
        contents.length > 0 && contents.every((c) => Boolean(c.musicNavigationButtonRenderer));
      if (hasOnlyNavButtons) continue;

      const twoRows = contents
        .map((c) => c.musicTwoRowItemRenderer as Record<string, unknown> | undefined)
        .filter((node): node is Record<string, unknown> => Boolean(node));

      if (twoRows.length === 0) continue;

      const parsedItems: NormalizedPlaylist[] = [];
      for (const node of twoRows) {
        const pl = parseTwoRowPlaylist(node);
        if (pl) parsedItems.push(pl);
      }

      if (parsedItems.length === 0) continue;

      const key = shelfTitle.toLowerCase();
      let bucket = rowMap.get(key);
      if (!bucket) {
        bucket = { title: shelfTitle, seenIds: new Set<string>(), items: [] };
        rowMap.set(key, bucket);
      }
      for (const pl of parsedItems) {
        if (!bucket.seenIds.has(pl.id)) {
          bucket.seenIds.add(pl.id);
          bucket.items.push(pl);
        }
      }
    }
  }

  return Array.from(rowMap.entries()).map(([key, bucket]) => ({
    id: `row-${key.replace(/[^a-z0-9]+/g, '-')}`,
    title: bucket.title,
    items: bucket.items,
  }));
}

async function fetchYtMusicBrowse(
  browseId: string,
  visitorData?: string,
  extraBody?: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const client: Record<string, unknown> = {
    clientName: 'WEB_REMIX',
    clientVersion: '1.20241120.01.00',
    hl: 'en',
    gl: 'US',
  };
  if (visitorData) client.visitorData = visitorData;

  const resp = await fetch('https://music.youtube.com/youtubei/v1/browse?prettyPrint=false', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Accept-Language': 'en-US,en;q=0.9',
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
      Origin: 'https://music.youtube.com',
      Referer: 'https://music.youtube.com/',
      'X-Origin': 'https://music.youtube.com',
    },
    body: JSON.stringify({
      context: { client },
      browseId,
      ...(extraBody || {}),
    }),
    signal: AbortSignal.timeout(6500),
  });
  if (!resp.ok) throw new Error(`YTMusic browse HTTP ${resp.status}`);
  return (await resp.json()) as Record<string, unknown>;
}

async function fetchYtMusicContinuation(
  continuation: string,
  visitorData?: string
): Promise<Record<string, unknown>> {
  const client: Record<string, unknown> = {
    clientName: 'WEB_REMIX',
    clientVersion: '1.20241120.01.00',
    hl: 'en',
    gl: 'US',
  };
  if (visitorData) client.visitorData = visitorData;

  const url = `https://music.youtube.com/youtubei/v1/browse?prettyPrint=false&continuation=${encodeURIComponent(continuation)}&ctoken=${encodeURIComponent(continuation)}&type=next`;
  const resp = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
      Origin: 'https://music.youtube.com',
      Referer: 'https://music.youtube.com/',
      'X-Origin': 'https://music.youtube.com',
    },
    body: JSON.stringify({
      context: { client },
    }),
    signal: AbortSignal.timeout(6500),
  });
  if (!resp.ok) throw new Error(`YTMusic continuation HTTP ${resp.status}`);
  return (await resp.json()) as Record<string, unknown>;
}

async function executeYtMusicSearch(
  query: string,
  filter: string
): Promise<{ tracks: NormalizedTrack[]; playlists: NormalizedPlaylist[]; artists: NormalizedArtist[] }> {
  const paramsMap: Record<string, string> = {
    songs: 'EgWKAQIIAWoKEAMQBBAJEAoQBQ%3D%3D',
    albums: 'EgWKAQIYAWoKEAMQBBAJEAoQBQ%3D%3D',
    playlists: 'EgWKAQIoAWoKEAMQBBAJEAoQBQ%3D%3D',
    artists: 'EgWKAQIgAWoKEAMQBBAJEAoQBQ%3D%3D',
  };
  const body: Record<string, unknown> = {
    context: {
      client: {
        clientName: 'WEB_REMIX',
        clientVersion: '1.20241120.01.00',
        hl: 'en',
        gl: 'US',
      },
    },
    query,
  };
  if (paramsMap[filter]) {
    body.params = decodeURIComponent(paramsMap[filter]);
  }

  const resp = await fetch('https://music.youtube.com/youtubei/v1/search?prettyPrint=false', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
      Origin: 'https://music.youtube.com',
      Referer: 'https://music.youtube.com/',
      'X-Origin': 'https://music.youtube.com',
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(6500),
  });
  if (!resp.ok) throw new Error(`YTMusic search HTTP ${resp.status}`);
  const data = (await resp.json()) as Record<string, unknown>;

  const rawItems = collectNodesByKey(data, 'musicResponsiveListItemRenderer');
  const rawTopCards = collectNodesByKey(data, 'musicCardShelfRenderer');
  const seenTracks = new Set<string>();
  const tracks: NormalizedTrack[] = [];
  const playlists: NormalizedPlaylist[] = [];
  const seenPlaylists = new Set<string>();
  const artists: NormalizedArtist[] = [];
  const seenArtists = new Set<string>();

  for (const card of rawTopCards) {
    const titleObj = card.title as Record<string, unknown> | undefined;
    const titleRuns = (titleObj?.runs as Array<Record<string, unknown>> | undefined) || [];
    const navEp =
      (titleRuns[0]?.navigationEndpoint as Record<string, unknown> | undefined) ??
      (card.onTap as Record<string, unknown> | undefined);
    const browseEp = navEp?.browseEndpoint as Record<string, unknown> | undefined;
    const browseId = browseEp?.browseId;
    const pageType = (
      (browseEp?.browseEndpointContextSupportedConfigs as Record<string, unknown> | undefined)
        ?.browseEndpointContextMusicConfig as Record<string, unknown> | undefined
    )?.pageType;
    const rawSub = extractText(card.subtitle as Record<string, unknown> | undefined).trim();
    const isProfileSub = /^Profile\b/i.test(rawSub);
    const isArtistCard =
      !isProfileSub &&
      typeof browseId === 'string' &&
      (pageType === 'MUSIC_PAGE_TYPE_ARTIST' ||
        (pageType !== 'MUSIC_PAGE_TYPE_USER_CHANNEL' &&
          /^UC[a-zA-Z0-9_-]{10,}$/.test(browseId) &&
          /^Artist\b/i.test(rawSub)));

    if (isArtistCard && !seenArtists.has(browseId)) {
      const name = stripTopicSuffix(extractText(titleObj));
      const subscriberText = rawSub
        .replace(/^Artist\s*[•·-]\s*/i, '')
        .replace(/^Artist$/i, '')
        .trim();
      const thumb = cleanArtistAvatarUrl(pickLargestThumbnail(card.thumbnail));
      if (name) {
        seenArtists.add(browseId);
        artists.push({
          id: browseId,
          name,
          thumbnail: thumb,
          ...(subscriberText ? { subscriberText } : {}),
        });
      }
    }
  }

  for (const item of rawItems) {
    const nav = item.navigationEndpoint as Record<string, unknown> | undefined;
    const browseEp = nav?.browseEndpoint as Record<string, unknown> | undefined;
    const browseId = browseEp?.browseId;
    const pageType = (
      (browseEp?.browseEndpointContextSupportedConfigs as Record<string, unknown> | undefined)
        ?.browseEndpointContextMusicConfig as Record<string, unknown> | undefined
    )?.pageType;

    const flexCols = (item.flexColumns as Array<Record<string, unknown>> | undefined) || [];
    const rawSub = extractText(
      (flexCols[1]?.musicResponsiveListItemFlexColumnRenderer as Record<string, unknown> | undefined)?.text
    ).trim();
    const isProfileOrUserChannel =
      pageType === 'MUSIC_PAGE_TYPE_USER_CHANNEL' || /^Profile\b/i.test(rawSub);

    if (
      typeof browseId === 'string' &&
      /^UC[a-zA-Z0-9_-]{10,}$/.test(browseId) &&
      isProfileOrUserChannel
    ) {
      continue;
    }

    if (
      typeof browseId === 'string' &&
      (pageType === 'MUSIC_PAGE_TYPE_ARTIST' ||
        (/^UC[a-zA-Z0-9_-]{10,}$/.test(browseId) &&
          (/^(?:Artist|Monthly)\b/i.test(rawSub) || rawSub.toLowerCase().includes('monthly audience'))))
    ) {
      const name = stripTopicSuffix(
        extractText((flexCols[0]?.musicResponsiveListItemFlexColumnRenderer as Record<string, unknown> | undefined)?.text)
      );
      const subscriberText = rawSub
        .replace(/^Artist\s*[•·-]\s*/i, '')
        .replace(/^Artist$/i, '')
        .trim();
      const thumb = cleanArtistAvatarUrl(pickLargestThumbnail(item.thumbnail));
      if (name && !seenArtists.has(browseId)) {
        seenArtists.add(browseId);
        artists.push({
          id: browseId,
          name,
          thumbnail: thumb,
          ...(subscriberText ? { subscriberText } : {}),
        });
      }
      continue;
    }

    if (typeof browseId === 'string' && (browseId.startsWith('VL') || browseId.startsWith('PL') || browseId.startsWith('MPREb_'))) {
      const title = extractText((flexCols[0]?.musicResponsiveListItemFlexColumnRenderer as Record<string, unknown> | undefined)?.text);
      const subtitle = rawSub;
      const thumb = pickLargestThumbnail(item.thumbnail);
      if (title && !seenPlaylists.has(browseId) && PLAYLIST_ID_RE.test(browseId)) {
        seenPlaylists.add(browseId);
        playlists.push({ id: browseId, title, subtitle: subtitle || 'Playlist', thumbnail: thumb });
      }
      continue;
    }

    const track = parseResponsiveTrack(item);
    if (track && !seenTracks.has(track.id)) {
      seenTracks.add(track.id);
      if (filter === 'songs') {
        track.isAudio = true;
      }
      tracks.push(track);
    }
  }

  return { tracks, playlists, artists };
}

function prioritizeAudioTracks(tracks: NormalizedTrack[]): NormalizedTrack[] {
  const audioTracks: NormalizedTrack[] = [];
  const neutralTracks: NormalizedTrack[] = [];
  const videoTracks: NormalizedTrack[] = [];
  const seen = new Set<string>();

  for (const t of tracks) {
    if (seen.has(t.id)) continue;
    seen.add(t.id);
    if (t.isAudio === true) {
      audioTracks.push(t);
    } else if (t.isAudio === false) {
      videoTracks.push(t);
    } else {
      neutralTracks.push(t);
    }
  }

  return [...audioTracks, ...neutralTracks, ...videoTracks];
}

function stripVideoTitleTags(raw: string): string {
  return raw
    .replace(
      /\s*[\(\[]\s*(?:official\s*(?:music\s*)?video|music\s*video|official\s*lyric\s*video|lyric\s*video|official\s*visualizer|visualizer|official\s*audio|audio|lyrics|4k|hd)\s*[\)\]]/gi,
      ' '
    )
    .replace(/\s*\|\s*(?:official\s*(?:music\s*)?video|music\s*video|official\s*video)\s*/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function hasVideoTitleMarker(raw: string): boolean {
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

function normalizeAudioMatchTokens(raw: string): string[] {
  const stop = new Set([
    'the',
    'and',
    'feat',
    'ft',
    'with',
    'from',
    'official',
    'audio',
    'video',
    'song',
  ]);
  return stripVideoTitleTags(raw)
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((tok) => tok.length >= 2 && !stop.has(tok));
}

const OFFICIAL_AUDIO_ID_CACHE = new Map<string, string>();

async function resolveOfficialAudioId(
  videoId: string,
  title?: string,
  artist?: string,
  isAudio?: boolean
): Promise<string> {
  if (!VIDEO_ID_RE.test(videoId)) return videoId;
  const rawTitle = (title || '').trim();
  const titleIsVideo = Boolean(rawTitle) && hasVideoTitleMarker(rawTitle);
  if (isAudio === true && !titleIsVideo) return videoId;
  if (!rawTitle) return videoId;

  const cached = OFFICIAL_AUDIO_ID_CACHE.get(videoId);
  if (cached) return cached;

  const cleanTitle = stripVideoTitleTags(rawTitle);
  const cleanArtist = stripTopicSuffix((artist || '').trim())
    .replace(/\b(?:feat\.?|ft\.?|x)\b.*$/i, '')
    .trim();
  const query = cleanArtist ? `${cleanTitle} ${cleanArtist}` : cleanTitle;
  const titleTokens = normalizeAudioMatchTokens(cleanTitle);
  const artistTokens = normalizeAudioMatchTokens(cleanArtist);
  if (!query || titleTokens.length === 0) return videoId;

  try {
    const searchRes = await Promise.race([
      executeYtMusicSearch(query, 'songs'),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 4000)),
    ]);
    if (searchRes && searchRes.tracks.length > 0) {
      let bestId: string | null = null;
      let bestScore = 0;
      for (const cand of searchRes.tracks) {
        if (!cand.id || !VIDEO_ID_RE.test(cand.id)) continue;
        if (cand.isAudio === false || hasVideoTitleMarker(cand.title)) continue;
        const candTitleTokens = normalizeAudioMatchTokens(cand.title);
        const titleHits = titleTokens.filter((t) => candTitleTokens.includes(t)).length;
        if (titleHits === 0 || titleHits * 2 < titleTokens.length) continue;
        const candArtistTokens = normalizeAudioMatchTokens(cand.artist);
        const artistHits = artistTokens.filter((a) => candArtistTokens.includes(a)).length;
        if (artistTokens.length > 0 && artistHits === 0) continue;
        let score = titleHits * 10 + artistHits * 6;
        if (cand.isAudio === true) score += 20;
        if (candTitleTokens.length === titleTokens.length && titleHits === titleTokens.length) {
          score += 12;
        }
        if (score > bestScore) {
          bestScore = score;
          bestId = cand.id;
        }
      }
      if (bestId) {
        if (OFFICIAL_AUDIO_ID_CACHE.size >= 500) {
          const firstKey = OFFICIAL_AUDIO_ID_CACHE.keys().next().value;
          if (firstKey) OFFICIAL_AUDIO_ID_CACHE.delete(firstKey);
        }
        OFFICIAL_AUDIO_ID_CACHE.set(videoId, bestId);
        return bestId;
      }
    }
  } catch {
    // ignore transient lookup failure and return original ID
  }

  return videoId;
}

function filterRelevantArtists(
  artists: NormalizedArtist[],
  query: string,
  topTracks: NormalizedTrack[]
): NormalizedArtist[] {
  const cleanText = (s: string) =>
    stripTopicSuffix(s)
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s]/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim();

  const qNorm = cleanText(query);
  if (!qNorm) return [];

  const stopWords = new Set([
    'the',
    'a',
    'an',
    'and',
    'of',
    'in',
    'on',
    'for',
    'with',
    'feat',
    'ft',
    'featuring',
    'official',
    'music',
    'video',
    'audio',
    'song',
    'songs',
    'lyrics',
    'remix',
  ]);
  const qTokens = qNorm.split(/\s+/).filter((w) => w.length >= 2 && !stopWords.has(w));

  const primaryTrackArtistNames = new Set<string>();
  const firstTrack = topTracks[0];
  if (firstTrack?.artist) {
    for (const part of firstTrack.artist.split(/\s*(?:,|&|\bfeat\.?\b|\bft\.?\b|\bx\b|•)\s*/i)) {
      const n = cleanText(part);
      if (n && n !== 'unknown artist') primaryTrackArtistNames.add(n);
    }
  }

  const parseFollowerCount = (sub?: string): number => {
    if (!sub) return 0;
    const m = sub.match(/([\d.,]+)\s*([KMB])?\s*(?:monthly audience|subscribers)/i);
    if (!m) return 0;
    const num = Number(m[1].replace(/,/g, ''));
    if (!Number.isFinite(num)) return 0;
    const unit = (m[2] || '').toUpperCase();
    const mult = unit === 'B' ? 1e9 : unit === 'M' ? 1e6 : unit === 'K' ? 1e3 : 1;
    return Math.round(num * mult);
  };

  const firstTrackTitleNorm = firstTrack?.title ? cleanText(firstTrack.title) : '';

  const scored: Array<{ artist: NormalizedArtist; score: number; followers: number }> = [];
  for (const a of artists) {
    if ((a.subscriberText || '').toLowerCase().startsWith('profile')) continue;
    const aNorm = cleanText(a.name);
    if (!aNorm) continue;

    const followers = parseFollowerCount(a.subscriberText);
    const hasMonthlyAudience = (a.subscriberText || '').toLowerCase().includes('monthly audience');

    // Drop tiny spam channels named after the top song or cover bands with < 5K subscribers
    if (followers > 0 && followers < 5000 && !hasMonthlyAudience) {
      if (firstTrackTitleNorm && aNorm === firstTrackTitleNorm) continue;
      if (/\b(?:cover|tribute|karaoke|instrumental)\b/i.test(a.name) && !/\b(?:cover|tribute|karaoke|instrumental)\b/i.test(query)) {
        continue;
      }
    }

    let score = 0;
    if (aNorm === qNorm) {
      score = 100;
    } else if (qNorm.length >= 3 && aNorm.startsWith(qNorm)) {
      score = 90;
    } else if (qNorm.length >= 3 && aNorm.includes(qNorm)) {
      score = 80;
    } else if (aNorm.length >= 4 && qNorm.includes(aNorm)) {
      score = 75;
    } else {
      const aTokens = aNorm.split(/\s+/).filter((w) => w.length >= 2 && !stopWords.has(w));
      if (
        aTokens.length > 0 &&
        aTokens.every((at) =>
          qTokens.some((qt) => at === qt || (qt.length >= 3 && at.startsWith(qt)))
        )
      ) {
        score = 70;
      } else if (primaryTrackArtistNames.has(aNorm)) {
        score = 60;
      }
    }

    if (score > 0) {
      if (hasMonthlyAudience) score += 25;
      else if (followers >= 100_000) score += 15;
      scored.push({ artist: a, score, followers });
    }
  }

  const hasMajorArtist = scored.some((s) => s.followers >= 50_000);
  const filtered = hasMajorArtist
    ? scored.filter((s) => s.followers === 0 || s.followers >= 5000)
    : scored;

  filtered.sort((x, y) => y.score - x.score || y.followers - x.followers);
  return filtered.map((s) => s.artist).slice(0, 4);
}

async function fetchYtMusicSearch(
  query: string,
  filter: string
): Promise<{ tracks: NormalizedTrack[]; playlists: NormalizedPlaylist[]; artists: NormalizedArtist[] }> {
  if (filter === 'all') {
    const [songsOutcome, artistsOutcome, generalOutcome] = await Promise.allSettled([
      executeYtMusicSearch(query, 'songs'),
      executeYtMusicSearch(query, 'artists'),
      executeYtMusicSearch(query, 'all'),
    ]);

    const songTracks = songsOutcome.status === 'fulfilled' ? songsOutcome.value.tracks : [];
    const generalTracks = generalOutcome.status === 'fulfilled' ? generalOutcome.value.tracks : [];
    const playlists = generalOutcome.status === 'fulfilled' ? generalOutcome.value.playlists : [];

    const seenArtists = new Set<string>();
    const rawArtists: NormalizedArtist[] = [];
    const addArtistList = (list: NormalizedArtist[]) => {
      for (const a of list) {
        if (!seenArtists.has(a.id)) {
          seenArtists.add(a.id);
          rawArtists.push(a);
        }
      }
    };
    if (generalOutcome.status === 'fulfilled') addArtistList(generalOutcome.value.artists);
    if (artistsOutcome.status === 'fulfilled') addArtistList(artistsOutcome.value.artists);

    if (songTracks.length === 0 && generalTracks.length === 0 && playlists.length === 0 && rawArtists.length === 0) {
      if (generalOutcome.status === 'rejected') throw generalOutcome.reason;
      if (songsOutcome.status === 'rejected') throw songsOutcome.reason;
    }

    // Prioritize official audio tracks first while keeping video versions visible (resolved to audio on play)
    const tracks = prioritizeAudioTracks([...songTracks, ...generalTracks]);
    const artists = filterRelevantArtists(rawArtists, query, tracks);
    return { tracks, playlists, artists };
  }

  const single = await executeYtMusicSearch(query, filter);
  const finalTracks =
    filter === 'videos' ? single.tracks : prioritizeAudioTracks(single.tracks);
  const artists =
    filter === 'artists'
      ? filterRelevantArtists(single.artists, query, finalTracks)
      : single.artists.slice(0, 4);
  return {
    tracks: finalTracks,
    playlists: single.playlists,
    artists,
  };
}

function isAllowedUpstreamAudioUrl(
  candidateUrl: string,
  configuredBase: string | null,
  extraAllowedOrigin?: string | null
): boolean {
  try {
    const parsed = new URL(candidateUrl);
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    if (
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '0.0.0.0' ||
      host.startsWith('10.') ||
      host.startsWith('192.168.') ||
      host.startsWith('169.254.') ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(host)
    ) {
      return false;
    }
    if (host.endsWith('.googlevideo.com')) return true;
    if (configuredBase) {
      const baseHost = new URL(configuredBase).hostname.toLowerCase();
      if (host === baseHost) return true;
    }
    if (extraAllowedOrigin) {
      const extraHost = new URL(extraAllowedOrigin).hostname.toLowerCase();
      if (host === extraHost) return true;
    }
    return false;
  } catch {
    return false;
  }
}

interface ResolvedStreamCandidate {
  url: string;
  mimeType: string;
  bitrate: number;
  userAgent?: string;
}

interface ProbedInitialSlice {
  buf: Buffer;
  total: number | null;
  contentType: string;
}

interface ResolvedStreamInfo {
  videoId: string;
  title: string;
  uploader: string;
  durationSeconds: number;
  thumbnail: string;
  audioUrl: string | null;
  mimeType: string;
  bitrate: number;
  playbackMode: 'direct' | 'embed';
  provider: string;
  candidates?: ResolvedStreamCandidate[];
  initialSlice?: ProbedInitialSlice;
}

const RESOLVED_STREAM_CACHE = new Map<string, { info: ResolvedStreamInfo; expiresAt: number }>();
const RESOLVED_STREAM_IN_FLIGHT = new Map<string, Promise<ResolvedStreamInfo>>();
const INNERTUBE_VISITOR_DATA_CACHE = new Map<string, { vd: string; expiresAt: number }>();
let serverInnertubeApiKeyCache: { key: string; expiresAt: number } | null = null;
let serverInnertubeBotBlockedUntil = 0;
let lastWorkingInnertubeClientName: string | null = null;

async function resolveInnertubeApiKey(videoId?: string): Promise<string> {
  const fromEnv = process.env.INNERTUBE_API_KEY?.trim();
  if (fromEnv) return fromEnv;

  const now = Date.now();
  if (serverInnertubeApiKeyCache && serverInnertubeApiKeyCache.expiresAt > now) {
    return serverInnertubeApiKeyCache.key;
  }

  const probeUrls = [
    ...(videoId && VIDEO_ID_RE.test(videoId)
      ? [`https://www.youtube.com/embed/${videoId}`]
      : []),
    'https://music.youtube.com/',
    'https://www.youtube.com/',
  ];

  for (const url of probeUrls) {
    try {
      const resp = await fetch(url, {
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
          'Accept-Language': 'en-US,en;q=0.9',
        },
        signal: AbortSignal.timeout(4000),
      });
      if (!resp.ok) continue;
      const html = await resp.text();
      const m = html.match(/"INNERTUBE_API_KEY"\s*:\s*"([^"]+)"/);
      const key = m?.[1]?.trim() || '';
      if (key) {
        serverInnertubeApiKeyCache = { key, expiresAt: now + 6 * 60 * 60 * 1000 };
        return key;
      }
    } catch {
      // try next probe URL
    }
  }
  return '';
}

const REJECTED_AUDIO_ITAGS = new Set<number>([
  18, 22, 37, 38, 43, 44, 45, 46, 59, 78, 82, 83, 84, 85, 91, 92, 93, 94, 95, 96,
  133, 134, 135, 136, 137, 138, 141, 160, 171, 242, 243, 244, 245, 246, 247, 248,
  250, 251, 256, 258, 271, 278, 298, 299, 302, 303, 308, 313, 315, 325, 327, 328,
  330, 331, 332, 333, 334, 335, 336, 337, 394, 395, 396, 397, 398, 399, 400, 401, 402,
]);

function extractItagFromUrl(rawUrl: string): number | null {
  const m = rawUrl.match(/[?&]itag=(\d+)/i);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) ? n : null;
}

function isRejectedAudioCandidateUrl(url: string, explicitItag?: number): boolean {
  const lower = url.toLowerCase();
  if (lower.includes('sabr=1') || lower.includes('mime=video')) return true;
  const itag = typeof explicitItag === 'number' && Number.isFinite(explicitItag)
    ? explicitItag
    : extractItagFromUrl(url);
  if (itag !== null && REJECTED_AUDIO_ITAGS.has(itag)) return true;
  return false;
}

function resolveAudioBitrateValue(rawBitrate: unknown, url: string, explicitItag?: number): number | null {
  const parsed = Number(rawBitrate || 0);
  if (Number.isFinite(parsed) && parsed > 0) {
    return parsed <= 200_000 ? parsed : null;
  }
  const itag = typeof explicitItag === 'number' && Number.isFinite(explicitItag)
    ? explicitItag
    : extractItagFromUrl(url);
  if (itag === 139) return 48_000;
  if (itag === 140) return 128_000;
  return null;
}

interface ServerRemoteByteCacheEntry {
  total: number | null;
  mimeType: string;
  segments: Array<{ start: number; data: Buffer }>;
  lastUpstreamMs: number;
  lastUpstreamEnd: number;
  burstUntilByte: number;
  expiresAt: number;
}

const SERVER_REMOTE_BYTE_CACHE = new Map<string, ServerRemoteByteCacheEntry>();
const SERVER_REMOTE_MAX_TRACKS = 3;
const SERVER_REMOTE_MAX_TRACK_BYTES = 10 * 1024 * 1024;
const SERVER_REMOTE_MAX_GLOBAL_BYTES = 20 * 1024 * 1024;
const SERVER_REMOTE_TTL_MS = 12 * 60 * 1000;
const SERVER_AUDIO_BUFFER_CACHE = new Map<
  string,
  { buffer: Buffer; mimeType: string; expiresAt: number }
>();
const SERVER_AUDIO_BUFFER_MAX_ENTRIES = 2;
const SERVER_AUDIO_BUFFER_MAX_BYTES = 36 * 1024 * 1024;

function entrySegmentsBytes(entry: ServerRemoteByteCacheEntry): number {
  return entry.segments.reduce((acc, s) => acc + s.data.byteLength, 0);
}

function pruneServerRemoteByteCache(keepVideoId?: string) {
  const now = Date.now();
  for (const [k, v] of SERVER_REMOTE_BYTE_CACHE.entries()) {
    if (v.expiresAt <= now) {
      SERVER_REMOTE_BYTE_CACHE.delete(k);
    }
  }
  while (SERVER_REMOTE_BYTE_CACHE.size > SERVER_REMOTE_MAX_TRACKS) {
    let victim: string | null = null;
    for (const k of SERVER_REMOTE_BYTE_CACHE.keys()) {
      if (k !== keepVideoId) {
        victim = k;
        break;
      }
    }
    if (!victim) break;
    SERVER_REMOTE_BYTE_CACHE.delete(victim);
  }
  let globalBytes = 0;
  for (const v of SERVER_REMOTE_BYTE_CACHE.values()) {
    globalBytes += entrySegmentsBytes(v);
  }
  while (globalBytes > SERVER_REMOTE_MAX_GLOBAL_BYTES) {
    let victimKey: string | null = null;
    for (const k of SERVER_REMOTE_BYTE_CACHE.keys()) {
      if (k !== keepVideoId) {
        victimKey = k;
        break;
      }
    }
    if (!victimKey) {
      const keepEntry = keepVideoId ? SERVER_REMOTE_BYTE_CACHE.get(keepVideoId) : undefined;
      if (keepEntry && keepEntry.segments.length > 1) {
        const dropped = keepEntry.segments.shift();
        if (dropped) {
          globalBytes -= dropped.data.byteLength;
          continue;
        }
      }
      break;
    }
    const v = SERVER_REMOTE_BYTE_CACHE.get(victimKey);
    SERVER_REMOTE_BYTE_CACHE.delete(victimKey);
    if (v) globalBytes -= entrySegmentsBytes(v);
  }
}

function getOrCreateRemoteByteEntry(videoId: string): ServerRemoteByteCacheEntry {
  pruneServerRemoteByteCache(videoId);
  const now = Date.now();
  const existing = SERVER_REMOTE_BYTE_CACHE.get(videoId);
  if (existing && existing.expiresAt > now) {
    SERVER_REMOTE_BYTE_CACHE.delete(videoId);
    SERVER_REMOTE_BYTE_CACHE.set(videoId, existing);
    return existing;
  }
  if (SERVER_REMOTE_BYTE_CACHE.size >= SERVER_REMOTE_MAX_TRACKS) {
    const oldest = SERVER_REMOTE_BYTE_CACHE.keys().next().value;
    if (oldest) SERVER_REMOTE_BYTE_CACHE.delete(oldest);
  }
  const created: ServerRemoteByteCacheEntry = {
    total: null,
    mimeType: 'audio/mp4',
    segments: [],
    lastUpstreamMs: 0,
    lastUpstreamEnd: 0,
    burstUntilByte: 262_144,
    expiresAt: now + SERVER_REMOTE_TTL_MS,
  };
  SERVER_REMOTE_BYTE_CACHE.set(videoId, created);
  return created;
}

function getCachedServerRemoteRange(
  videoId: string,
  start: number,
  maxWindowBytes: number
): { total: number | null; slice: Buffer; mimeType: string } | null {
  const entry = SERVER_REMOTE_BYTE_CACHE.get(videoId);
  if (!entry || entry.expiresAt <= Date.now()) return null;
  for (const seg of entry.segments) {
    const segEnd = seg.start + seg.data.byteLength;
    if (start >= seg.start && start < segEnd) {
      const rel = start - seg.start;
      const take = Math.min(maxWindowBytes, seg.data.byteLength - rel);
      if (take > 0) {
        return {
          total: entry.total,
          slice: seg.data.subarray(rel, rel + take),
          mimeType: entry.mimeType,
        };
      }
    }
  }
  return null;
}

function cacheServerRemoteChunk(
  videoId: string,
  total: number | null,
  mimeType: string,
  start: number,
  chunk: Buffer
) {
  if (chunk.byteLength === 0 || chunk.byteLength > SERVER_REMOTE_MAX_TRACK_BYTES) return;
  const entry = getOrCreateRemoteByteEntry(videoId);
  if (total && total > 0) entry.total = total;
  if (mimeType) entry.mimeType = mimeType;
  entry.expiresAt = Date.now() + SERVER_REMOTE_TTL_MS;

  entry.segments.push({ start, data: Buffer.from(chunk) });
  entry.segments.sort((a, b) => a.start - b.start);

  const merged: Array<{ start: number; data: Buffer }> = [];
  for (const seg of entry.segments) {
    const last = merged[merged.length - 1];
    if (last && seg.start <= last.start + last.data.byteLength) {
      const overlap = last.start + last.data.byteLength - seg.start;
      if (overlap < seg.data.byteLength) {
        last.data = Buffer.concat([last.data, seg.data.subarray(overlap)]);
      }
    } else {
      merged.push(seg);
    }
  }
  entry.segments = merged;

  while (entry.segments.length > 1 && entrySegmentsBytes(entry) > SERVER_REMOTE_MAX_TRACK_BYTES) {
    const firstDist = Math.abs(entry.segments[0].start - start);
    const lastDist = Math.abs(entry.segments[entry.segments.length - 1].start - start);
    if (firstDist >= lastDist) {
      entry.segments.shift();
    } else {
      entry.segments.pop();
    }
  }

  if (
    entry.total &&
    entry.total > 0 &&
    entry.total <= SERVER_AUDIO_BUFFER_MAX_BYTES &&
    entry.segments.length === 1 &&
    entry.segments[0].start === 0 &&
    entry.segments[0].data.byteLength === entry.total
  ) {
    const fullBuf = entry.segments[0].data;
    SERVER_REMOTE_BYTE_CACHE.delete(videoId);
    if (!hasMp4VideoTrackBuffer(fullBuf)) {
      cacheServerAudioBuffer(videoId, fullBuf, entry.mimeType);
    }
    return;
  }

  pruneServerRemoteByteCache(videoId);
}

async function paceServerStreamUpstream(
  videoId: string,
  start: number,
  total: number | null,
  windowBytes: number,
  signal?: AbortSignal
): Promise<void> {
  const INITIAL_FAST_BUFFER_BYTES = 262_144;
  const SEEK_BURST_BYTES = 262_144;
  const BASE_WINDOW_BYTES = 131_072;
  const BASE_STEADY_INTERVAL_MS = 4_200;
  const steadyIntervalMs = Math.max(
    500,
    Math.min(4_800, Math.round((windowBytes * BASE_STEADY_INTERVAL_MS) / BASE_WINDOW_BYTES))
  );
  const entry = getOrCreateRemoteByteEntry(videoId);
  const effectiveTotal = total ?? entry.total;
  const isInitial = start < INITIAL_FAST_BUFFER_BYTES;
  const isTailProbe =
    effectiveTotal !== null &&
    effectiveTotal > 131_072 &&
    start >= effectiveTotal - 131_072;
  const now = Date.now();
  const isSeekJump =
    entry.lastUpstreamEnd > 0 &&
    (start < entry.lastUpstreamEnd - 8_192 || start > entry.lastUpstreamEnd + 32_768);

  if (isSeekJump) {
    entry.burstUntilByte = start + SEEK_BURST_BYTES;
    entry.lastUpstreamMs = now;
  }

  let waitMs = 0;
  if (
    isInitial ||
    isTailProbe ||
    isSeekJump ||
    start < entry.burstUntilByte ||
    entry.lastUpstreamMs === 0
  ) {
    entry.lastUpstreamMs = now;
  } else {
    const nextAllowed = entry.lastUpstreamMs + steadyIntervalMs;
    if (nextAllowed > now) {
      waitMs = Math.min(steadyIntervalMs, nextAllowed - now);
      entry.lastUpstreamMs = now + waitMs;
    } else {
      entry.lastUpstreamMs = now;
    }
  }
  entry.lastUpstreamEnd = start + windowBytes;

  if (waitMs > 0 && !signal?.aborted) {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, waitMs);
      if (signal) {
        signal.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            resolve();
          },
          { once: true }
        );
      }
    });
  }
}

function cacheServerAudioBuffer(videoId: string, buffer: Buffer, mimeType: string) {
  if (buffer.byteLength === 0 || buffer.byteLength > SERVER_AUDIO_BUFFER_MAX_BYTES) return;
  const now = Date.now();
  for (const [k, v] of SERVER_AUDIO_BUFFER_CACHE.entries()) {
    if (v.expiresAt <= now) {
      SERVER_AUDIO_BUFFER_CACHE.delete(k);
    }
  }
  if (SERVER_AUDIO_BUFFER_CACHE.has(videoId)) {
    SERVER_AUDIO_BUFFER_CACHE.delete(videoId);
  }
  let totalBytes = 0;
  for (const v of SERVER_AUDIO_BUFFER_CACHE.values()) {
    totalBytes += v.buffer.byteLength;
  }
  while (
    SERVER_AUDIO_BUFFER_CACHE.size >= SERVER_AUDIO_BUFFER_MAX_ENTRIES ||
    totalBytes + buffer.byteLength > SERVER_AUDIO_BUFFER_MAX_BYTES
  ) {
    const oldestKey = SERVER_AUDIO_BUFFER_CACHE.keys().next().value;
    if (!oldestKey) break;
    const evicted = SERVER_AUDIO_BUFFER_CACHE.get(oldestKey);
    SERVER_AUDIO_BUFFER_CACHE.delete(oldestKey);
    if (evicted) totalBytes -= evicted.buffer.byteLength;
  }
  SERVER_AUDIO_BUFFER_CACHE.set(videoId, {
    buffer,
    mimeType,
    expiresAt: now + 15 * 60 * 1000,
  });
}

function getCachedServerAudioBuffer(videoId: string): { buffer: Buffer; mimeType: string } | null {
  const entry = SERVER_AUDIO_BUFFER_CACHE.get(videoId);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    SERVER_AUDIO_BUFFER_CACHE.delete(videoId);
    return null;
  }
  return { buffer: entry.buffer, mimeType: entry.mimeType };
}

function sniffAudioBufferMime(buf: Buffer, fallback = 'audio/mp4'): string {
  if (buf.length >= 12 && buf[4] === 0x66 && buf[5] === 0x74 && buf[6] === 0x79 && buf[7] === 0x70) {
    return 'audio/mp4';
  }
  if (buf.length >= 4 && buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) {
    return 'audio/webm';
  }
  if (buf.length >= 4 && buf[0] === 0x4f && buf[1] === 0x67 && buf[2] === 0x67 && buf[3] === 0x53) {
    return 'audio/ogg';
  }
  return fallback;
}

function resolveYtdlpCommand(): { cmd: string; prefixArgs: string[] } | null {
  const localScript = path.resolve(__dirname, 'yt-dlp');
  if (fs.existsSync(localScript)) {
    const pythonCmd = fs.existsSync('/usr/bin/python3') ? '/usr/bin/python3' : 'python3';
    return { cmd: pythonCmd, prefixArgs: [localScript] };
  }
  const localExe = path.resolve(__dirname, 'yt-dlp.exe');
  if (fs.existsSync(localExe)) {
    return { cmd: localExe, prefixArgs: [] };
  }
  const pathEnv = process.env.PATH || '';
  const names = process.platform === 'win32' ? ['yt-dlp.exe', 'yt-dlp'] : ['yt-dlp'];
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    for (const name of names) {
      const candidate = path.join(dir, name);
      try {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          return { cmd: candidate, prefixArgs: [] };
        }
      } catch {
        // skip unreadable PATH entry
      }
    }
  }
  return null;
}

const YTDLP_IN_FLIGHT = new Map<string, Promise<ResolvedStreamInfo | null>>();
const MAX_CONCURRENT_YTDLP = 3;
let activeYtdlpCount = 0;
const ytdlpWaitQueue: Array<() => void> = [];

async function runYtdlpExclusive<T>(task: () => Promise<T>): Promise<T> {
  if (activeYtdlpCount >= MAX_CONCURRENT_YTDLP) {
    await new Promise<void>((resolve) => {
      ytdlpWaitQueue.push(resolve);
    });
  }
  activeYtdlpCount += 1;
  try {
    return await task();
  } finally {
    activeYtdlpCount = Math.max(0, activeYtdlpCount - 1);
    const next = ytdlpWaitQueue.shift();
    if (next) next();
  }
}

function isStrictM4aAudioMime(rawMime: string): boolean {
  const mime = rawMime.toLowerCase();
  if (!mime || mime.startsWith('video/') || mime.includes('video/')) return false;
  if (!mime.startsWith('audio/')) return false;
  if (
    mime.includes('ec-3') ||
    mime.includes('eac3') ||
    mime.includes('ac-3') ||
    mime.includes('ac3') ||
    mime.includes('dtse') ||
    mime.includes('dts') ||
    mime.includes('mlpa') ||
    mime.includes('ac-4') ||
    mime.includes('iamf') ||
    mime.includes('opus') ||
    mime.includes('vorbis') ||
    mime.includes('flac') ||
    mime.includes('webm')
  ) {
    return false;
  }
  return mime.includes('mp4') || mime.includes('m4a') || mime.includes('mp4a');
}

function hasMp4VideoTrackBuffer(buf: Buffer): boolean {
  if (buf.byteLength < 24 || buf.subarray(4, 8).toString('ascii') !== 'ftyp') {
    return false;
  }
  const scanRange = (slice: Buffer): boolean => {
    for (let i = 0; i <= slice.byteLength - 16; i += 1) {
      if (
        slice[i] === 0x68 && // h
        slice[i + 1] === 0x64 && // d
        slice[i + 2] === 0x6c && // l
        slice[i + 3] === 0x72 && // r
        slice[i + 4] === 0x00 &&
        slice[i + 8] === 0x00 &&
        slice[i + 9] === 0x00 &&
        slice[i + 10] === 0x00 &&
        slice[i + 11] === 0x00 &&
        slice[i + 12] === 0x76 && // v
        slice[i + 13] === 0x69 && // i
        slice[i + 14] === 0x64 && // d
        slice[i + 15] === 0x65 // e
      ) {
        return true;
      }
    }
    return false;
  };
  const limit = Math.min(buf.byteLength, 2 * 1024 * 1024);
  if (scanRange(buf.subarray(0, limit))) return true;
  if (buf.byteLength > limit) {
    return scanRange(buf.subarray(Math.max(0, buf.byteLength - 2 * 1024 * 1024)));
  }
  return false;
}

async function resolveViaServerYtdlp(
  videoId: string,
  preferBufferedAudio = false,
  quality: StreamQualityMode = 'balanced'
): Promise<ResolvedStreamInfo | null> {
  if (!VIDEO_ID_RE.test(videoId)) return null;
  const runner = resolveYtdlpCommand();
  if (!runner) return null;

  const existingBuf = getCachedServerAudioBuffer(videoId);
  if (existingBuf && existingBuf.mimeType === 'audio/mp4') {
    return {
      videoId,
      title: 'Track',
      uploader: 'YouTube Music',
      durationSeconds: 0,
      thumbnail: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
      audioUrl: `buffer://${videoId}`,
      mimeType: 'audio/mp4',
      bitrate: 128000,
      playbackMode: 'direct',
      provider: 'yt-dlp_buffer',
    };
  }

  const dedupKey = `${videoId}:${quality}:${preferBufferedAudio ? 'buf' : 'url'}`;
  const inFlight = YTDLP_IN_FLIGHT.get(dedupKey);
  if (inFlight) return inFlight;

  const task = runYtdlpExclusive<ResolvedStreamInfo | null>(async () => {
    const cachedAfterWait = getCachedServerAudioBuffer(videoId);
    if (cachedAfterWait && cachedAfterWait.mimeType === 'audio/mp4') {
      return {
        videoId,
        title: 'Track',
        uploader: 'YouTube Music',
        durationSeconds: 0,
        thumbnail: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
        audioUrl: `buffer://${videoId}`,
        mimeType: 'audio/mp4',
        bitrate: 128000,
        playbackMode: 'direct',
        provider: 'yt-dlp_buffer',
      };
    }
    return resolveViaServerYtdlpInner(runner, videoId, preferBufferedAudio, quality);
  }).finally(() => {
    YTDLP_IN_FLIGHT.delete(dedupKey);
  });

  YTDLP_IN_FLIGHT.set(dedupKey, task);
  return task;
}

async function resolveViaServerYtdlpInner(
  runner: { cmd: string; prefixArgs: string[] },
  videoId: string,
  preferBufferedAudio: boolean,
  quality: StreamQualityMode
): Promise<ResolvedStreamInfo | null> {
  const watchUrl = `https://www.youtube.com/watch?v=${videoId}`;
  const fastJsArgs = process.execPath
    ? ['--js-runtimes', `node:${process.execPath}`, '--remote-components', 'ejs:github']
    : [];
  const formatSelector =
    quality === 'saver'
      ? '139/bestaudio[vcodec=none][ext=m4a][acodec^=mp4a][protocol^=http][abr<=?80]/worstaudio[vcodec=none][ext=m4a][protocol^=http]'
      : quality === 'balanced'
        ? '139/140/bestaudio[vcodec=none][ext=m4a][acodec^=mp4a][protocol^=http][abr<=?145]/worstaudio[vcodec=none][ext=m4a][protocol^=http][abr<=?165]/bestaudio[vcodec=none][ext=m4a][protocol^=http]'
        : '140/139/bestaudio[vcodec=none][ext=m4a][acodec^=mp4a][protocol^=http][abr<=?170]/bestaudio[vcodec=none][ext=m4a][protocol^=http]';

  const isBotBlocked = (err: unknown): boolean => {
    if (!err || typeof err !== 'object') return false;
    const rec = err as { stderr?: unknown; message?: unknown };
    const text = `${String(rec.stderr || '')} ${String(rec.message || '')}`.toLowerCase();
    return (
      text.includes('confirm you') ||
      text.includes('not a bot') ||
      text.includes('sign in to') ||
      text.includes('login_required')
    );
  };

  if (!preferBufferedAudio) {
    // Fast non-blocking URL check using Node JS runtime / multi-client extraction (no file download)
    try {
      const clientArgs = fastJsArgs.length > 0 ? [] : ['--extractor-args', 'youtube:player_client=tv_simply,web_embedded,mweb,android_vr'];
      const { stdout } = await execFileAsync(
        runner.cmd,
        [
          ...runner.prefixArgs,
          '--no-playlist',
          '--no-warnings',
          '-4',
          '--socket-timeout',
          '5',
          ...fastJsArgs,
          ...clientArgs,
          '-f',
          formatSelector,
          '--dump-single-json',
          watchUrl,
        ],
        { timeout: 8500, maxBuffer: 8 * 1024 * 1024 }
      );
      const parsed = JSON.parse(stdout) as {
        title?: string;
        uploader?: string;
        channel?: string;
        duration?: number;
        thumbnail?: string;
        url?: string;
        ext?: string;
        abr?: number;
        vcodec?: string;
        acodec?: string;
        http_headers?: Record<string, string>;
        requested_formats?: Array<{ url?: string; ext?: string; abr?: number; vcodec?: string; acodec?: string }>;
      };
      const isStrictM4aFmt = (f?: { vcodec?: string; acodec?: string; ext?: string; url?: string }): boolean => {
        if (!f?.url) return false;
        if (f.vcodec && f.vcodec !== 'none') return false;
        if (f.acodec === 'none') return false;
        if (f.url.toLowerCase().includes('mime=video')) return false;
        const ext = (f.ext || '').toLowerCase();
        const acodec = (f.acodec || '').toLowerCase();
        return ext === 'm4a' || acodec.startsWith('mp4a');
      };
      const audioFmt = parsed.requested_formats?.find((f) => isStrictM4aFmt(f));
      const targetUrl = isStrictM4aFmt(parsed) ? parsed.url : audioFmt?.url;
      const ua = parsed.http_headers?.['User-Agent'];
      const probedSlice =
        targetUrl && isAllowedUpstreamAudioUrl(targetUrl, null)
          ? await probeUpstreamAudioCandidate(targetUrl, ua, false, 2500)
          : null;
      if (targetUrl && probedSlice) {
        return {
          videoId,
          title: parsed.title || 'Track',
          uploader: parsed.uploader || parsed.channel || 'YouTube Music',
          durationSeconds: Number(parsed.duration || 0),
          thumbnail: parsed.thumbnail || `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
          audioUrl: targetUrl,
          mimeType: 'audio/mp4',
          bitrate: Math.round((parsed.abr || audioFmt?.abr || 128) * 1000),
          playbackMode: 'direct',
          provider: 'yt-dlp_url',
          candidates: [{ url: targetUrl, mimeType: 'audio/mp4', bitrate: 128000, userAgent: ua }],
          initialSlice: probedSlice,
        };
      }
    } catch {
      // fall through cleanly without hanging
    }
    return null;
  }

  const tmpDir = path.join(os.tmpdir(), `luna-ytdlp-${videoId}-${Date.now()}-${crypto.randomInt(0, 1_000_000)}`);
  let fallbackMeta: {
    title?: string;
    uploader?: string;
    durationSeconds?: number;
    thumbnail?: string;
    bitrate?: number;
  } = {};

  try {
    fs.mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
    const downloadAttempts: string[][] = [
      ...(fastJsArgs.length > 0 ? [[]] : []),
      ['--extractor-args', 'youtube:player_client=tv_simply,web_embedded,mweb,android_vr'],
    ];

    const outTpl = path.join(tmpDir, `${videoId}.%(ext)s`);

    for (const extraArgs of downloadAttempts) {
      try {
        await execFileAsync(
          runner.cmd,
          [
            ...runner.prefixArgs,
            '--no-playlist',
            '--no-mtime',
            '--no-part',
            '--no-warnings',
            '--write-info-json',
            '-4',
            '--socket-timeout',
            '8',
            '--max-filesize',
            '16M',
            ...fastJsArgs,
            ...extraArgs,
            '-f',
            formatSelector,
            '-o',
            outTpl,
            watchUrl,
          ],
          { timeout: 24000, maxBuffer: 4 * 1024 * 1024 }
        );

        const infoJsonPath = path.join(tmpDir, `${videoId}.info.json`);
        if (fs.existsSync(infoJsonPath)) {
          try {
            const infoMeta = JSON.parse(fs.readFileSync(infoJsonPath, 'utf8')) as {
              title?: string;
              uploader?: string;
              channel?: string;
              duration?: number;
              thumbnail?: string;
              abr?: number;
            };
            fallbackMeta = {
              title: infoMeta.title || fallbackMeta.title,
              uploader: infoMeta.uploader || infoMeta.channel || fallbackMeta.uploader,
              durationSeconds: Number(infoMeta.duration || fallbackMeta.durationSeconds || 0),
              thumbnail: infoMeta.thumbnail || fallbackMeta.thumbnail,
              bitrate: Math.round((infoMeta.abr || 128) * 1000),
            };
          } catch {
            // ignore metadata parse error
          }
        }

        const files = fs
          .readdirSync(tmpDir)
          .filter((name) => name.toLowerCase().endsWith('.m4a'));
        for (const fileName of files) {
          const fullPath = path.join(tmpDir, fileName);
          const stat = fs.statSync(fullPath);
          if (stat.isFile() && stat.size >= 16384 && stat.size <= 55 * 1024 * 1024) {
            const buffer = fs.readFileSync(fullPath);
            if (hasMp4VideoTrackBuffer(buffer)) continue;
            const mimeType = sniffAudioBufferMime(buffer, 'audio/mp4');
            if (mimeType !== 'audio/mp4') continue;
            cacheServerAudioBuffer(videoId, buffer, 'audio/mp4');
            return {
              videoId,
              title: fallbackMeta.title || 'Track',
              uploader: fallbackMeta.uploader || 'YouTube Music',
              durationSeconds: fallbackMeta.durationSeconds || 0,
              thumbnail: fallbackMeta.thumbnail || `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
              audioUrl: `buffer://${videoId}`,
              mimeType: 'audio/mp4',
              bitrate: fallbackMeta.bitrate || 128000,
              playbackMode: 'direct',
              provider: 'yt-dlp_buffer',
            };
          }
        }
      } catch (err) {
        if (isBotBlocked(err)) break;
      }
    }
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup failure
    }
  }

  return null;
}

type StreamQualityMode = 'best' | 'balanced' | 'saver';

function normalizeStreamQuality(raw: unknown): StreamQualityMode {
  if (raw === 'best' || raw === 'balanced' || raw === 'saver') return raw;
  return 'balanced';
}

function compareStreamBitrateByQuality(
  aBitrate: number,
  bBitrate: number,
  quality: StreamQualityMode,
  aBonus = 0,
  bBonus = 0
): number {
  const a = aBitrate || 0;
  const b = bBitrate || 0;
  if (quality === 'saver') {
    const aScore = a > 0 ? a : Number.MAX_SAFE_INTEGER;
    const bScore = b > 0 ? b : Number.MAX_SAFE_INTEGER;
    if (aScore !== bScore) return aScore - bScore;
    return bBonus - aBonus;
  }
  if (quality === 'balanced') {
    const target = 80_000;
    const cap = 132_000;
    const aOver = a > cap ? 1 : 0;
    const bOver = b > cap ? 1 : 0;
    if (aOver !== bOver) return aOver - bOver;
    const aDist = a > 0 ? Math.abs(a - target) : Number.MAX_SAFE_INTEGER;
    const bDist = b > 0 ? Math.abs(b - target) : Number.MAX_SAFE_INTEGER;
    if (aDist !== bDist) return aDist - bDist;
    return bBonus - aBonus;
  }
  // 'best' strictly prefers streams <= 165 kbps to avoid bloated 256-320+ kbps payloads
  const bestCap = 165_000;
  const aOverBest = a > bestCap ? 1 : 0;
  const bOverBest = b > bestCap ? 1 : 0;
  if (aOverBest !== bOverBest) return aOverBest - bOverBest;
  return (b + bBonus) - (a + aBonus);
}

async function resolveNewpipeStream(
  videoId: string,
  preset = 'auto',
  forceFallback = false,
  rawQuality: unknown = 'balanced'
): Promise<ResolvedStreamInfo> {
  const quality = normalizeStreamQuality(rawQuality);
  const cacheKey = `${videoId}:${preset}:${quality}`;
  if (!forceFallback) {
    const cached = RESOLVED_STREAM_CACHE.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.info;
    }
  }

  const inFlightKey = `${cacheKey}:${forceFallback ? 'fb' : 'std'}`;
  const existingFlight = RESOLVED_STREAM_IN_FLIGHT.get(inFlightKey);
  if (existingFlight) {
    return existingFlight;
  }

  const task = (async () => {
    const info = await resolveNewpipeStreamUncached(videoId, preset, forceFallback, quality);
    if (RESOLVED_STREAM_CACHE.size >= 150) {
      const firstKey = RESOLVED_STREAM_CACHE.keys().next().value;
      if (firstKey) RESOLVED_STREAM_CACHE.delete(firstKey);
    }
    const ttlMs = info.audioUrl ? 10 * 60 * 1000 : 25_000;
    RESOLVED_STREAM_CACHE.set(cacheKey, { info, expiresAt: Date.now() + ttlMs });
    return info;
  })();

  RESOLVED_STREAM_IN_FLIGHT.set(inFlightKey, task);
  try {
    return await task;
  } finally {
    RESOLVED_STREAM_IN_FLIGHT.delete(inFlightKey);
  }
}

function withAbortSignal(timeoutMs: number, externalSignal?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!externalSignal) return timeoutSignal;
  if (typeof AbortSignal.any === 'function') {
    return AbortSignal.any([timeoutSignal, externalSignal]);
  }
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (externalSignal.aborted) {
    controller.abort();
  } else {
    externalSignal.addEventListener('abort', abort, { once: true });
    timeoutSignal.addEventListener('abort', abort, { once: true });
  }
  return controller.signal;
}

async function probeUpstreamAudioCandidate(
  url: string,
  userAgent?: string,
  attachWebOrigin = false,
  timeoutMs = 2500,
  externalSignal?: AbortSignal
): Promise<ProbedInitialSlice | null> {
  try {
    if (externalSignal?.aborted) return null;
    const headers: Record<string, string> = {
      Accept: '*/*',
      Range: 'bytes=0-16383',
      'User-Agent': userAgent || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36',
    };
    if (attachWebOrigin) {
      headers['Origin'] = 'https://www.youtube.com';
      headers['Referer'] = 'https://www.youtube.com/';
    }
    const resp = await fetch(url, {
      headers,
      signal: withAbortSignal(timeoutMs, externalSignal),
    });
    if (!resp.ok && resp.status !== 206) {
      await resp.body?.cancel().catch(() => {});
      return null;
    }
    const ct = (resp.headers.get('content-type') || '').toLowerCase();
    if (
      ct.startsWith('video/') ||
      ct.includes('video/') ||
      ct.includes('webm') ||
      ct.includes('ogg') ||
      ct.includes('flac') ||
      ct.includes('mpeg') ||
      ct.includes('text/html') ||
      ct.includes('application/json') ||
      ct.includes('text/plain')
    ) {
      await resp.body?.cancel().catch(() => {});
      return null;
    }
    const contentRangeHdr = resp.headers.get('content-range');
    let total: number | null = null;
    if (resp.status === 206 && contentRangeHdr) {
      const m = contentRangeHdr.trim().match(/^bytes\s+0-\d+\/(\d+)$/i);
      if (m) {
        const parsedTotal = Number(m[1]);
        if (Number.isFinite(parsedTotal) && parsedTotal > 0) total = parsedTotal;
      }
    } else if (resp.status === 200) {
      const cl = Number(resp.headers.get('content-length') || 0);
      if (Number.isFinite(cl) && cl > 0) total = cl;
    }
    const buf = await readResponseBytesCapped(resp, 16_384);
    if (buf.byteLength < 128) return null;
    // Strictly require MP4/M4A container (ftyp) with no video track
    if (buf.subarray(4, 8).toString('ascii') !== 'ftyp' || hasMp4VideoTrackBuffer(buf)) {
      return null;
    }
    return {
      buf,
      total,
      contentType: 'audio/mp4',
    };
  } catch {
    return null;
  }
}

async function readResponseBytesCapped(resp: Response, maxBytes: number): Promise<Buffer> {
  if (!resp.body) {
    const ab = await resp.arrayBuffer();
    return Buffer.from(ab.byteLength > maxBytes ? ab.slice(0, maxBytes) : ab);
  }
  const reader = resp.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      const remaining = maxBytes - total;
      if (value.byteLength > remaining) {
        chunks.push(Buffer.from(value.subarray(0, remaining)));
        total += remaining;
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(Buffer.from(value));
      total += value.byteLength;
    }
  } catch {
    await reader.cancel().catch(() => {});
  }
  return chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total);
}

async function resolveNewpipeStreamUncached(
  videoId: string,
  preset = 'auto',
  forceFallback = false,
  quality: StreamQualityMode = 'balanced'
): Promise<ResolvedStreamInfo> {
  const configuredBase = getConfiguredNewpipeBase();
  const newpipeApiKey = process.env.NEWPIPE_API_KEY?.trim() || '';
  const keyQuery = newpipeApiKey ? `?api_key=${encodeURIComponent(newpipeApiKey)}` : '';
  const candidates: Array<{ name: string; url: string; withKey: boolean }> = [];

  if (configuredBase) {
    candidates.push({ name: 'configured_newpipe', url: configuredBase, withKey: true });
  }
  if (preset && PIPED_ALLOWLIST[preset]) {
    candidates.push({ name: preset, url: PIPED_ALLOWLIST[preset], withKey: false });
  }

  const fallbackEmbedResult: ResolvedStreamInfo = {
    videoId,
    title: 'Track',
    uploader: 'YouTube Music',
    durationSeconds: 0,
    thumbnail: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
    audioUrl: null,
    mimeType: 'audio/mp4',
    bitrate: 0,
    playbackMode: 'embed',
    provider: 'youtube_embed',
  };

  const raceController = new AbortController();
  const raceSignal = raceController.signal;

  const makeCandidateTask = (node: { name: string; url: string; withKey: boolean }) => async () => {
    const endpoint = `${node.url}/streams/${videoId}${node.withKey ? keyQuery : ''}`;
    const resp = await fetch(endpoint, {
      headers: node.withKey ? buildNewpipeHeaders() : { Accept: 'application/json' },
      signal: withAbortSignal(forceFallback ? 2600 : 1100, raceSignal),
    });
    if (!resp.ok) throw new Error('Candidate failed');
    const json = (await resp.json()) as {
      title?: string;
      uploader?: string;
      duration?: number;
      thumbnailUrl?: string;
      audioStreams?: Array<{
        url?: string;
        mimeType?: string;
        bitrate?: number;
        audioTrackType?: string;
      }>;
    };
    const streams = (json.audioStreams || [])
      .filter((s) => {
        if (typeof s.url !== 'string' || isRejectedAudioCandidateUrl(s.url)) return false;
        const br = resolveAudioBitrateValue(s.bitrate, s.url);
        if (!br) return false;
        return (
          isStrictM4aAudioMime(s.mimeType || '') &&
          isAllowedUpstreamAudioUrl(s.url, configuredBase, node.url)
        );
      })
      .sort((a, b) => compareStreamBitrateByQuality(resolveAudioBitrateValue(a.bitrate, a.url || '') || 0, resolveAudioBitrateValue(b.bitrate, b.url || '') || 0, quality));

    const best = streams[0];
    const probedSlice = best?.url
      ? await probeUpstreamAudioCandidate(best.url, undefined, false, 1000, raceSignal)
      : null;
    if (best?.url && probedSlice) {
      return {
        videoId,
        title: json.title || 'Unknown Track',
        uploader: json.uploader || 'Unknown Artist',
        durationSeconds: json.duration || 0,
        thumbnail: json.thumbnailUrl || `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
        audioUrl: best.url,
        mimeType: 'audio/mp4',
        bitrate: best.bitrate || 128000,
        playbackMode: 'direct' as const,
        provider: node.name,
        candidates: streams.slice(0, 4).map((s) => ({
          url: s.url!,
          mimeType: 'audio/mp4',
          bitrate: s.bitrate || 128000,
        })),
        initialSlice: probedSlice,
      };
    }
    throw new Error('Candidate streams unplayable');
  };

  const innertubeApiKey = await resolveInnertubeApiKey(videoId);

  const innertubeClients = [
    {
      name: 'innertube_android_vr',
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
      },
    },
    {
      name: 'innertube_android_vr_160',
      id: '28',
      version: '1.60.19',
      ua: 'com.google.android.apps.youtube.vr.oculus/1.60.19 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip',
      client: {
        clientName: 'ANDROID_VR',
        clientVersion: '1.60.19',
        deviceMake: 'Oculus',
        deviceModel: 'Quest 3',
        osName: 'Android',
        osVersion: '12L',
        androidSdkVersion: 32,
      },
    },
    {
      name: 'innertube_android_vr_143',
      id: '28',
      version: '1.43.32',
      ua: 'com.google.android.apps.youtube.vr.oculus/1.43.32 (Linux; U; Android 12; eureka-user Build/SQ3A.220605.009.A1) gzip',
      client: {
        clientName: 'ANDROID_VR',
        clientVersion: '1.43.32',
        deviceMake: 'Oculus',
        deviceModel: 'Quest 3',
        osName: 'Android',
        osVersion: '12',
        androidSdkVersion: 32,
      },
    },
    {
      name: 'innertube_visionos',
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
      },
    },
    {
      name: 'innertube_ios',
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
      },
    },
    {
      name: 'innertube_android',
      id: '3',
      version: '20.10.38',
      ua: 'com.google.android.youtube/20.10.38 (Linux; U; Android 14)',
      client: {
        clientName: 'ANDROID',
        clientVersion: '20.10.38',
        deviceMake: 'Google',
        deviceModel: 'Pixel 8',
        osName: 'Android',
        osVersion: '14',
        androidSdkVersion: 34,
      },
    },
  ];

  // Order Innertube clients so the last working client is tried first
  const orderedInnertubeClients = lastWorkingInnertubeClientName
    ? [
        ...innertubeClients.filter((c) => c.name === lastWorkingInnertubeClientName),
        ...innertubeClients.filter((c) => c.name !== lastWorkingInnertubeClientName),
      ]
    : innertubeClients;

  const publicPipedNodes = [
    'https://api.piped.private.coffee',
    'https://pipedapi.kavin.rocks',
    'https://pipedapi.ducks.party',
  ].filter((u) => !candidates.some((c) => c.url === u));

  const publicInvidiousNodes = [
    'https://inv.nadeko.net',
    'https://invidious.nerdvpn.de',
    'https://yewtu.be',
  ];

  let innertubeBotErrs = 0;
  const innertubeEligible = forceFallback || Date.now() >= serverInnertubeBotBlockedUntil;
  const makeInnertubeTask = (ic: (typeof innertubeClients)[number]) => async () => {
    const useMusicHost = Boolean((ic as { useMusicHost?: boolean }).useMusicHost);
    if (!useMusicHost && !innertubeApiKey) {
      throw new Error('Innertube API key unavailable');
    }
    const apiOrigin = useMusicHost ? 'https://music.youtube.com' : 'https://youtubei.googleapis.com';
    const keyQuery = useMusicHost ? 'prettyPrint=false' : `key=${encodeURIComponent(innertubeApiKey)}&prettyPrint=false`;

    let clientVisitorData = '';
    const cachedVd = INNERTUBE_VISITOR_DATA_CACHE.get(ic.name);
    if (cachedVd && cachedVd.expiresAt > Date.now()) {
      clientVisitorData = cachedVd.vd;
    }

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'User-Agent': ic.ua,
      'X-Goog-Api-Format-Version': '2',
      'X-YouTube-Client-Name': ic.id,
      'X-YouTube-Client-Version': ic.version,
    };
    if (useMusicHost) {
      headers['Origin'] = 'https://music.youtube.com';
      headers['Referer'] = 'https://music.youtube.com/';
      headers['X-Origin'] = 'https://music.youtube.com';
    }
    if (clientVisitorData) headers['X-Goog-Visitor-Id'] = clientVisitorData;

    const resp = await fetch(`${apiOrigin}/youtubei/v1/player?${keyQuery}`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        context: {
          client: {
            ...ic.client,
            hl: 'en',
            gl: 'US',
            ...(clientVisitorData ? { visitorData: clientVisitorData } : {}),
          },
        },
        videoId,
        contentCheckOk: true,
        racyCheckOk: true,
      }),
      signal: withAbortSignal(forceFallback ? 2200 : 1200, raceSignal),
    });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const pj = (await resp.json()) as {
      playabilityStatus?: { status?: string; reason?: string };
      videoDetails?: { title?: string; author?: string; lengthSeconds?: string };
      streamingData?: {
        adaptiveFormats?: Array<{
          url?: string;
          mimeType?: string;
          bitrate?: number;
          averageBitrate?: number;
          itag?: number;
          width?: number;
          height?: number;
          fps?: number;
          qualityLabel?: string;
          audioTrack?: { audioIsDefault?: boolean; displayName?: string };
        }>;
      };
    };
    if (pj.playabilityStatus?.status === 'LOGIN_REQUIRED') {
      innertubeBotErrs++;
      if (innertubeBotErrs >= orderedInnertubeClients.length) {
        serverInnertubeBotBlockedUntil = Date.now() + 45_000;
      }
      throw new Error(pj.playabilityStatus.reason || 'LOGIN_REQUIRED');
    }
    const audio = (pj.streamingData?.adaptiveFormats || [])
      .filter((f) => {
        if (typeof f.url !== 'string' || isRejectedAudioCandidateUrl(f.url, f.itag)) return false;
        if (f.width || f.height || f.fps || f.qualityLabel) return false;
        const br = resolveAudioBitrateValue(f.averageBitrate || f.bitrate, f.url, f.itag);
        if (!br) return false;
        return isStrictM4aAudioMime(f.mimeType || '') && isAllowedUpstreamAudioUrl(f.url, configuredBase);
      })
      .sort((a, b) => {
        const rankTrack = (at?: { audioIsDefault?: boolean; displayName?: string }): number => {
          if (!at) return 0;
          const disp = (at.displayName || '').toLowerCase();
          const isDescriptive = disp.includes('descriptive') || disp.includes('description');
          const isDubbed = disp.includes('dubbed') || disp.includes('auto-dubbed');
          const isOriginal = disp.includes('original');
          if (at.audioIsDefault && !isDescriptive && !isDubbed) return 0;
          if (isOriginal && !isDescriptive && !isDubbed) return 1;
          if (!isDescriptive && !isDubbed) return 2;
          if (isDubbed && !isDescriptive) return 3;
          return 4;
        };
        const rankDiff = rankTrack(a.audioTrack) - rankTrack(b.audioTrack);
        if (rankDiff !== 0) return rankDiff;
        const abr = resolveAudioBitrateValue(a.averageBitrate || a.bitrate, a.url || '', a.itag) || 0;
        const bbr = resolveAudioBitrateValue(b.averageBitrate || b.bitrate, b.url || '', b.itag) || 0;
        return compareStreamBitrateByQuality(abr, bbr, quality);
      });

    for (const cand of audio.slice(0, 2)) {
      if (raceSignal.aborted) throw new Error('Aborted');
      const probedSlice = cand.url
        ? await probeUpstreamAudioCandidate(cand.url, ic.ua, false, 1100, raceSignal)
        : null;
      if (cand.url && probedSlice) {
        return {
          videoId,
          title: pj.videoDetails?.title || 'Unknown Track',
          uploader: pj.videoDetails?.author || 'Unknown Artist',
          durationSeconds: Number(pj.videoDetails?.lengthSeconds || 0),
          thumbnail: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
          audioUrl: cand.url,
          mimeType: 'audio/mp4',
          bitrate: cand.bitrate || 128000,
          playbackMode: 'direct' as const,
          provider: ic.name,
          candidates: audio.slice(0, 4).map((f) => ({
            url: f.url!,
            mimeType: 'audio/mp4',
            bitrate: f.bitrate || 128000,
            userAgent: ic.ua,
          })),
          initialSlice: probedSlice,
        };
      }
    }
    throw new Error('Audio stream blocked (403/timeout)');
  };

  const makePipedTask = (nodeUrl: string) => async () => {
    const resp = await fetch(`${nodeUrl}/streams/${videoId}`, {
      headers: { Accept: 'application/json' },
      signal: withAbortSignal(forceFallback ? 2600 : 1800, raceSignal),
    });
    if (!resp.ok) throw new Error('Piped HTTP error');
    const json = (await resp.json()) as {
      title?: string;
      uploader?: string;
      duration?: number;
      thumbnailUrl?: string;
      audioStreams?: Array<{ url?: string; mimeType?: string; bitrate?: number }>;
    };
    const streams_json = (json.audioStreams || [])
      .filter((s) => {
        if (typeof s.url !== 'string' || isRejectedAudioCandidateUrl(s.url)) return false;
        const br = resolveAudioBitrateValue(s.bitrate, s.url);
        if (!br) return false;
        return (
          isStrictM4aAudioMime(s.mimeType || '') &&
          isAllowedUpstreamAudioUrl(s.url, configuredBase, nodeUrl)
        );
      })
      .sort((a, b) => compareStreamBitrateByQuality(resolveAudioBitrateValue(a.bitrate, a.url || '') || 0, resolveAudioBitrateValue(b.bitrate, b.url || '') || 0, quality));
    for (const cand of streams_json.slice(0, 2)) {
      if (raceSignal.aborted) throw new Error('Aborted');
      const probedSlice = cand.url
        ? await probeUpstreamAudioCandidate(cand.url, undefined, false, 1000, raceSignal)
        : null;
      if (cand.url && probedSlice) {
        return {
          videoId,
          title: json.title || 'Unknown Track',
          uploader: json.uploader || 'Unknown Artist',
          durationSeconds: json.duration || 0,
          thumbnail: json.thumbnailUrl || `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
          audioUrl: cand.url,
          mimeType: 'audio/mp4',
          bitrate: cand.bitrate || 128000,
          playbackMode: 'direct' as const,
          provider: nodeUrl,
          candidates: streams_json.slice(0, 4).map((s) => ({
            url: s.url!,
            mimeType: 'audio/mp4',
            bitrate: s.bitrate || 128000,
          })),
          initialSlice: probedSlice,
        };
      }
    }
    throw new Error('Piped streams unusable');
  };

  const makeInvidiousTask = (nodeUrl: string) => async () => {
    let title = 'Unknown Track';
    let uploader = 'Unknown Artist';
    let durationSeconds = 0;
    const streams: Array<{ url: string; type: string; bitrate: number }> = [];

    try {
      const resp = await fetch(`${nodeUrl}/api/v1/videos/${videoId}`, {
        headers: { Accept: 'application/json' },
        signal: withAbortSignal(forceFallback ? 2600 : 1800, raceSignal),
      });
      if (resp.ok) {
        const json = (await resp.json()) as {
          title?: string;
          author?: string;
          lengthSeconds?: number;
          adaptiveFormats?: Array<{ url?: string; type?: string; bitrate?: string | number; itag?: string | number }>;
        };
        if (json.title) title = json.title;
        if (json.author) uploader = json.author;
        durationSeconds = Number(json.lengthSeconds || 0);
        const rawFormats = (json.adaptiveFormats || [])
          .filter((f) => {
            const itagNum = typeof f.itag === 'number' ? f.itag : Number(f.itag || NaN);
            const cleanItag = Number.isFinite(itagNum) ? itagNum : undefined;
            if (typeof f.url !== 'string' || isRejectedAudioCandidateUrl(f.url, cleanItag)) return false;
            const br = resolveAudioBitrateValue(f.bitrate, f.url, cleanItag);
            if (!br) return false;
            return (
              isStrictM4aAudioMime(f.type || '') &&
              isAllowedUpstreamAudioUrl(f.url, configuredBase, nodeUrl)
            );
          })
          .sort((a, b) => {
            const ai = typeof a.itag === 'number' ? a.itag : Number(a.itag || NaN);
            const bi = typeof b.itag === 'number' ? b.itag : Number(b.itag || NaN);
            const abr = resolveAudioBitrateValue(a.bitrate, a.url || '', Number.isFinite(ai) ? ai : undefined) || 0;
            const bbr = resolveAudioBitrateValue(b.bitrate, b.url || '', Number.isFinite(bi) ? bi : undefined) || 0;
            return compareStreamBitrateByQuality(abr, bbr, quality);
          });
        for (const rf of rawFormats.slice(0, 2)) {
          if (rf.url) {
            const ri = typeof rf.itag === 'number' ? rf.itag : Number(rf.itag || NaN);
            streams.push({
              url: rf.url,
              type: 'audio/mp4',
              bitrate: resolveAudioBitrateValue(rf.bitrate, rf.url, Number.isFinite(ri) ? ri : undefined) || 128000,
            });
          }
        }
      }
    } catch {
      // probe local proxy candidate below
    }

    if (streams.length > 0 || forceFallback) {
      const invItags = quality === 'saver' ? ['139'] : quality === 'balanced' ? ['139', '140'] : ['140'];
      for (const invItag of invItags) {
        streams.push({
          url: `${nodeUrl}/latest_version?id=${videoId}&itag=${invItag}&local=true`,
          type: 'audio/mp4',
          bitrate: invItag === '139' ? 48000 : 128000,
        });
      }
    }

    for (const cand of streams) {
      if (raceSignal.aborted) throw new Error('Aborted');
      const probedSlice = isAllowedUpstreamAudioUrl(cand.url, configuredBase, nodeUrl)
        ? await probeUpstreamAudioCandidate(cand.url, undefined, false, 1000, raceSignal)
        : null;
      if (probedSlice) {
        return {
          videoId,
          title,
          uploader,
          durationSeconds,
          thumbnail: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
          audioUrl: cand.url,
          mimeType: 'audio/mp4',
          bitrate: cand.bitrate || 128000,
          playbackMode: 'direct' as const,
          provider: nodeUrl,
          candidates: streams.map((s) => ({
            url: s.url,
            mimeType: 'audio/mp4',
            bitrate: s.bitrate || 128000,
          })),
          initialSlice: probedSlice,
        };
      }
    }
    throw new Error('Invidious streams unusable');
  };

  const ytdlpTask = async (): Promise<ResolvedStreamInfo> => {
    // Always try URL-only progressive streaming first; never download full file during stream lookup
    const res = await resolveViaServerYtdlp(videoId, false, quality);
    if (res?.audioUrl) return res;
    throw new Error('yt-dlp stream unavailable');
  };

  const recordWinner = (w: ResolvedStreamInfo): ResolvedStreamInfo => {
    raceController.abort();
    if (w.provider?.startsWith('innertube_')) {
      lastWorkingInnertubeClientName = w.provider;
    }
    return w;
  };

  const runTier = async (tasks: Array<() => Promise<ResolvedStreamInfo>>, timeoutMs: number): Promise<ResolvedStreamInfo | null> => {
    if (tasks.length === 0) return null;
    try {
      const winner = await Promise.race([
        Promise.any(tasks.map((fn) => fn())),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), timeoutMs)),
      ]);
      if (winner?.audioUrl) return recordWinner(winner);
    } catch {
      // tier exhausted cleanly
    }
    return null;
  };

  // Tier 1: configured node + top 1 Innertube client when a working one is known (else top 2)
  const tier1ItCount = !forceFallback && lastWorkingInnertubeClientName ? 1 : 2;
  const tier1It = innertubeEligible ? orderedInnertubeClients.slice(0, tier1ItCount) : [];
  const tier1Tasks: Array<() => Promise<ResolvedStreamInfo>> = [
    ...candidates.map((c) => makeCandidateTask(c)),
    ...tier1It.map((ic) => makeInnertubeTask(ic)),
  ];
  const tier1Winner = await runTier(tier1Tasks, forceFallback ? 1600 : 1200);
  if (tier1Winner) return tier1Winner;

  // Tier 2: next 2 Innertube clients + 1 Piped node (up to 2 on forceFallback)
  const tier2It = innertubeEligible ? orderedInnertubeClients.slice(tier1ItCount, tier1ItCount + 2) : [];
  const tier2Piped = publicPipedNodes.slice(0, forceFallback ? 2 : 1);
  const tier2Tasks: Array<() => Promise<ResolvedStreamInfo>> = [
    ...tier2It.map((ic) => makeInnertubeTask(ic)),
    ...tier2Piped.map((u) => makePipedTask(u)),
  ];
  const tier2Winner = await runTier(tier2Tasks, forceFallback ? 2200 : 1600);
  if (tier2Winner) return tier2Winner;

  // Tier 3: 1 Invidious node + URL-only yt-dlp lookup on fallback
  const tier3Inv = publicInvidiousNodes.slice(0, forceFallback ? 2 : 1);
  const tier3Tasks: Array<() => Promise<ResolvedStreamInfo>> = [
    ...tier3Inv.map((u) => makeInvidiousTask(u)),
    ...(forceFallback ? [ytdlpTask] : []),
  ];
  const tier3Winner = await runTier(tier3Tasks, forceFallback ? 2800 : 1500);
  if (tier3Winner) return tier3Winner;

  raceController.abort();
  return fallbackEmbedResult;
}

async function createApp() {
  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');
  app.use(express.json());

  app.use('/api', (req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Private-Network', 'true');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader(
      'Access-Control-Allow-Headers',
      'Content-Type, Authorization, Range, Access-Control-Request-Private-Network'
    );
    res.setHeader('Access-Control-Expose-Headers', 'Content-Range, Content-Length, Accept-Ranges');
    if (req.method === 'OPTIONS') {
      return res.status(204).end();
    }
    next();
  });

  const HOME_FEED_TTL_MS = 5 * 60 * 1000;
  interface HomeFeedPayload {
    tracks: NormalizedTrack[];
    playlists: NormalizedPlaylist[];
    playlistRows: PlaylistRow[];
    source: string;
    hasMore: boolean;
  }
  const homeFeedCache = new Map<string, { data: HomeFeedPayload; expiresAt: number }>();
  const homeFeedInFlight = new Map<string, Promise<HomeFeedPayload>>();

  const shuffleInPlace = <T,>(arr: T[]): T[] => {
    for (let i = arr.length - 1; i > 0; i--) {
      const j = crypto.randomInt(0, i + 1);
      [arr[i], arr[j]] = [arr[j], arr[i]];
    }
    return arr;
  };

  const loadServerFirebaseConfig = (): Record<string, string> | null => {
    const allowedKeys = [
      'projectId',
      'appId',
      'apiKey',
      'authDomain',
      'firestoreDatabaseId',
      'storageBucket',
      'messagingSenderId',
      'measurementId',
      'oAuthClientId',
      'recaptchaSiteKey',
    ] as const;

    const pickFields = (raw: Record<string, unknown>): Record<string, string> => {
      const out: Record<string, string> = {};
      for (const k of allowedKeys) {
        const v = raw[k];
        if (typeof v === 'string' && v.trim()) {
          out[k] = v.trim();
        }
      }
      return out;
    };

    let merged: Record<string, string> = {};
    const jsonEnv = process.env.FIREBASE_CONFIG_JSON?.trim();
    if (jsonEnv) {
      try {
        const parsed = JSON.parse(jsonEnv) as Record<string, unknown>;
        merged = { ...merged, ...pickFields(parsed) };
      } catch {
        // ignore invalid FIREBASE_CONFIG_JSON
      }
    }

    const envFieldMap: Record<(typeof allowedKeys)[number], string | undefined> = {
      apiKey: process.env.FIREBASE_API_KEY?.trim() || process.env.VITE_FIREBASE_API_KEY?.trim(),
      authDomain: process.env.FIREBASE_AUTH_DOMAIN?.trim() || process.env.VITE_FIREBASE_AUTH_DOMAIN?.trim(),
      projectId: process.env.FIREBASE_PROJECT_ID?.trim() || process.env.VITE_FIREBASE_PROJECT_ID?.trim(),
      storageBucket: process.env.FIREBASE_STORAGE_BUCKET?.trim() || process.env.VITE_FIREBASE_STORAGE_BUCKET?.trim(),
      messagingSenderId:
        process.env.FIREBASE_MESSAGING_SENDER_ID?.trim() || process.env.VITE_FIREBASE_MESSAGING_SENDER_ID?.trim(),
      appId: process.env.FIREBASE_APP_ID?.trim() || process.env.VITE_FIREBASE_APP_ID?.trim(),
      firestoreDatabaseId:
        process.env.FIREBASE_FIRESTORE_DATABASE_ID?.trim() ||
        process.env.VITE_FIREBASE_FIRESTORE_DATABASE_ID?.trim(),
      oAuthClientId:
        process.env.FIREBASE_OAUTH_CLIENT_ID?.trim() || process.env.VITE_FIREBASE_OAUTH_CLIENT_ID?.trim(),
      measurementId:
        process.env.FIREBASE_MEASUREMENT_ID?.trim() || process.env.VITE_FIREBASE_MEASUREMENT_ID?.trim(),
      recaptchaSiteKey:
        process.env.FIREBASE_RECAPTCHA_SITE_KEY?.trim() ||
        process.env.VITE_FIREBASE_RECAPTCHA_SITE_KEY?.trim(),
    };
    for (const k of allowedKeys) {
      if (envFieldMap[k]) {
        merged[k] = envFieldMap[k]!;
      }
    }

    if (!merged.apiKey || !merged.projectId || !merged.appId) {
      const configPath = path.resolve(__dirname, 'firebase-applet-config.json');
      if (fs.existsSync(configPath)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8')) as Record<string, unknown>;
          merged = { ...pickFields(parsed), ...merged };
        } catch {
          // ignore invalid local config file
        }
      }
    }

    if (!merged.apiKey || !merged.projectId || !merged.appId) {
      return null;
    }
    return merged;
  };

  app.get('/api/firebase-config', (req, res) => {
    res.removeHeader('Access-Control-Allow-Origin');
    res.setHeader('Cache-Control', 'no-store, max-age=0');
    const originHeader = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
    const hostHeader =
      (typeof req.headers['x-forwarded-host'] === 'string' ? req.headers['x-forwarded-host'] : req.headers.host) ||
      '';
    if (originHeader && hostHeader) {
      try {
        const parsedOrigin = new URL(originHeader);
        if (parsedOrigin.host !== hostHeader.split(',')[0].trim()) {
          return res.status(403).json({ error: 'Cross-origin access denied' });
        }
      } catch {
        return res.status(403).json({ error: 'Invalid origin' });
      }
    }
    const cfg = loadServerFirebaseConfig();
    if (!cfg) {
      return res.status(404).json({ error: 'Firebase configuration not found' });
    }
    res.json(cfg);
  });

  app.get('/api/newpipe/status', (_req, res) => {
    const configuredBase = getConfiguredNewpipeBase();
    res.json({
      newpipeConfigured: Boolean(configuredBase),
      apiKeyConfigured: Boolean(process.env.NEWPIPE_API_KEY?.trim()),
      zeroServerStorage: true,
      presets: Object.keys(PIPED_ALLOWLIST),
    });
  });

  app.get('/api/newpipe/home', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const batch = Number(req.query.batch || 1);
      const homeKey = `batch:${batch}`;
      const forceRefresh = req.query.refresh === '1' || req.query.refresh === 'true';
      const now = Date.now();

      if (!forceRefresh) {
        const cached = homeFeedCache.get(homeKey);
        if (cached && cached.expiresAt > now) {
          return res.json({
            ...cached.data,
            tracks: shuffleInPlace([...cached.data.tracks]),
          });
        }
      }

      const existingPromise = !forceRefresh ? homeFeedInFlight.get(homeKey) : undefined;
      if (existingPromise) {
        const payload = await existingPromise;
        return res.json(payload);
      }

      const buildPromise = (async (): Promise<HomeFeedPayload> => {
        const configuredBase = getConfiguredNewpipeBase();
        const emptyObj = (): Record<string, unknown> => ({});
        const pages: Record<string, unknown>[] = [];
        const tracks: NormalizedTrack[] = [];
        const seenTracks = new Set<string>();
        const playlistRows: PlaylistRow[] = [];

      if (batch <= 1) {
        // Fetch US Top Music Charts, Charts/Trending, Moods/Genres
        const [initialChartPage, moodsGenresPage, chartsPage, viralPage] = await Promise.all([
          fetchYtMusicBrowse('VLPL4fGSI1pDJn61unMfmrUSz68RT8IFFnks').catch(emptyObj),
          fetchYtMusicBrowse('FEmusic_moods_and_genres').catch(emptyObj),
          fetchYtMusicBrowse('FEmusic_charts').catch(emptyObj),
          fetchYtMusicBrowse('VLOLAK5uy_kNWGJvgWVqlt5LsFDL9Sdluly4M8TvGkM').catch(emptyObj),
        ]);

        let usTopPlaylistPage = initialChartPage;
        const chartNodes = collectNodesByKey(usTopPlaylistPage, 'musicResponsiveListItemRenderer');
        if (chartNodes.length === 0) {
          usTopPlaylistPage =
            collectNodesByKey(chartsPage, 'musicResponsiveListItemRenderer').length > 0
              ? chartsPage
              : viralPage;
        }
        pages.push(chartsPage, viralPage);

        // Extract category buttons from Moods & Genres for US English playlist collections
        const navButtons = collectNodesByKey(moodsGenresPage, 'musicNavigationButtonRenderer');
        const normalizeCat = (s: string) => s.trim().toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
        const findCategory = (name: string) => {
          const target = normalizeCat(name);
          const match =
            navButtons.find((b) => normalizeCat(extractText(b.buttonText)) === target) ||
            navButtons.find((b) => normalizeCat(extractText(b.buttonText)).includes(target));
          const ep = (match?.clickCommand as Record<string, unknown> | undefined)
            ?.browseEndpoint as Record<string, unknown> | undefined;
          return typeof ep?.params === 'string' ? ep.params : null;
        };

        const danceParams = findCategory('Dance & electronic') || findCategory('Dance');
        const thirdCategory =
          (findCategory('Hip-hop') && { title: 'Hip-Hop Hits', params: findCategory('Hip-hop')! }) ||
          (findCategory('Feel good') && { title: 'Feel Good', params: findCategory('Feel good')! }) ||
          (findCategory('Workout') && { title: 'Workout', params: findCategory('Workout')! }) ||
          (findCategory('Party') && { title: 'Party Mix', params: findCategory('Party')! }) ||
          null;

        const [dancePage, thirdPage] = await Promise.all([
          danceParams
            ? fetchYtMusicBrowse('FEmusic_moods_and_genres_category', undefined, { params: danceParams }).catch(emptyObj)
            : Promise.resolve(emptyObj()),
          thirdCategory
            ? fetchYtMusicBrowse('FEmusic_moods_and_genres_category', undefined, { params: thirdCategory.params }).catch(emptyObj)
            : Promise.resolve(emptyObj()),
        ]);

        const usedRowTitles = new Set<string>();
        const usedRowIds = new Set<string>();

        // Row 1: Dance & Electronic
        const danceRows = extractNamedPlaylistRows([dancePage]);
        const danceRow =
          danceRows.find((r) => r.title.toLowerCase().includes('dance') || r.title.toLowerCase().includes('electronic')) ||
          danceRows[0];
        if (danceRow && danceRow.items.length > 0) {
          playlistRows.push({
            id: 'row-dance-electronic',
            title: 'Dance & Electronic',
            items: danceRow.items,
          });
          usedRowTitles.add(danceRow.title.toLowerCase());
          usedRowIds.add('row-dance-electronic');
        }

        // Row 2: Hip-Hop Hits / Feel Good
        const thirdRows = extractNamedPlaylistRows([thirdPage]);
        const thirdRow =
          thirdRows.find((r) => r.title.toLowerCase().includes('featured')) ||
          thirdRows[0];
        if (thirdRow && thirdRow.items.length > 0) {
          playlistRows.push({
            id: 'row-genre-highlights',
            title: thirdCategory?.title || thirdRow.title,
            items: thirdRow.items,
          });
          usedRowTitles.add(thirdRow.title.toLowerCase());
          usedRowIds.add('row-genre-highlights');
        }

        // Backfill any missing curated slots up to 2 rows via targeted YTMusic playlist searches
        if (playlistRows.length < 2) {
          const backfillSlots = [
            { id: 'row-dance-electronic', title: 'Dance & Electronic', q: 'Dance Electronic Hits playlist' },
            { id: 'row-genre-highlights', title: 'Hip-Hop Hits', q: 'Hip Hop Hits playlist' },
          ].filter((slot) => !usedRowIds.has(slot.id));

          const searchResults = await Promise.allSettled(
            backfillSlots.map((fq) => executeYtMusicSearch(fq.q, 'playlists'))
          );
          backfillSlots.forEach((fq, idx) => {
            if (playlistRows.length >= 2) return;
            const res = searchResults[idx];
            if (res.status === 'fulfilled' && res.value.playlists.length > 0) {
              playlistRows.push({
                id: fq.id,
                title: fq.title,
                items: res.value.playlists.slice(0, 20),
              });
              usedRowTitles.add(fq.title.toLowerCase());
              usedRowIds.add(fq.id);
            }
          });
        }

        // Additional shelf backfill if any slot is still missing
        if (playlistRows.length < 2) {
          const allOtherRows = [
            ...danceRows,
            ...thirdRows,
            ...extractNamedPlaylistRows([chartsPage, viralPage, usTopPlaylistPage]),
          ];
          for (const cand of allOtherRows) {
            if (playlistRows.length >= 2) break;
            const normTitle = cand.title.toLowerCase();
            if (!usedRowTitles.has(normTitle) && cand.items.length > 0) {
              usedRowTitles.add(normTitle);
              playlistRows.push(cand);
            }
          }
        }

        pages.push(usTopPlaylistPage, dancePage, thirdPage);
      } else {
        const usTrendingPage = await fetchYtMusicBrowse('VLOLAK5uy_kNWGJvgWVqlt5LsFDL9Sdluly4M8TvGkM').catch(emptyObj);
        pages.push(usTrendingPage);
      }

      const collectAudioTracksFromPages = (sourcePages: Record<string, unknown>[], strictAudioOnly: boolean) => {
        const nodes = sourcePages.flatMap((p) =>
          collectNodesByKey(p, 'musicResponsiveListItemRenderer')
        );
        for (const node of nodes) {
          const parsed = parseResponsiveTrack(node);
          if (
            parsed &&
            parsed.durationSeconds > 0 &&
            (strictAudioOnly ? parsed.isAudio === true : parsed.isAudio !== false) &&
            !hasVideoTitleMarker(parsed.title) &&
            !seenTracks.has(parsed.id)
          ) {
            seenTracks.add(parsed.id);
            tracks.push({
              ...parsed,
              isAudio: parsed.isAudio ?? true,
            });
          }
        }
      };

      collectAudioTracksFromPages(pages, true);

      // If official ATV tracks are sparse, browse chart & featured playlists from this batch for more ATV tracks
      if (batch <= 1 && tracks.length < 24) {
        const candidatePlaylistIds: string[] = [];
        const seenBrowseIds = new Set<string>([
          'VLPL4fGSI1pDJn61unMfmrUSz68RT8IFFnks',
          'VLOLAK5uy_kNWGJvgWVqlt5LsFDL9Sdluly4M8TvGkM',
        ]);
        const addBrowseCandidate = (rawId: string | undefined) => {
          if (!rawId || !PLAYLIST_ID_RE.test(rawId) || seenBrowseIds.has(rawId)) return;
          seenBrowseIds.add(rawId);
          candidatePlaylistIds.push(rawId);
        };

        try {
          const chartMatches = JSON.stringify(pages[0] || {}).matchAll(/"browseId":"(VL[^"]+)"/g);
          for (const m of chartMatches) {
            addBrowseCandidate(m[1]);
            if (candidatePlaylistIds.length >= 2) break;
          }
        } catch {
          // ignore
        }
        for (const row of playlistRows) {
          for (const pl of row.items.slice(0, 2)) {
            if (pl.id.startsWith('VL')) {
              addBrowseCandidate(pl.id);
              if (candidatePlaylistIds.length >= 4) break;
            }
          }
          if (candidatePlaylistIds.length >= 4) break;
        }

        if (candidatePlaylistIds.length > 0) {
          const extraPages = await Promise.all(
            candidatePlaylistIds.slice(0, 4).map((id) => fetchYtMusicBrowse(id).catch(emptyObj))
          );
          collectAudioTracksFromPages(extraPages, true);
          pages.push(...extraPages);
        }
      }

      // Include untagged song rows (e.g. chart items without explicit OMV video markers) if still below 20
      if (tracks.length < 20) {
        collectAudioTracksFromPages(pages, false);
      }

      // Safety top-up strictly from official audio songs if Home browse returned few audio-only tracks
      if (tracks.length < 20) {
        try {
          const searchFallback = await executeYtMusicSearch('Top Hits Songs', 'songs');
          for (const t of searchFallback.tracks) {
            if (
              !seenTracks.has(t.id) &&
              t.durationSeconds > 0 &&
              t.isAudio !== false &&
              !hasVideoTitleMarker(t.title)
            ) {
              seenTracks.add(t.id);
              tracks.push({
                ...t,
                isAudio: true,
              });
            }
          }
        } catch {
          // continue to Piped fallback
        }
      }

      // Music-only Piped fallback if tracks are below 15 or playlists are missing
      if (tracks.length < 15 || (batch <= 1 && playlistRows.length === 0)) {
        const musicMirrors = [
          ...(configuredBase ? [configuredBase] : []),
          'https://api.piped.private.coffee',
          'https://pipedapi.adminforge.de',
          'https://pipedapi.kavin.rocks',
        ];
        const newpipeApiKey = process.env.NEWPIPE_API_KEY?.trim() || '';
        const keyQuery = newpipeApiKey ? `&api_key=${encodeURIComponent(newpipeApiKey)}` : '';

        if (tracks.length < 15) {
          const mirrorQueries = [
            'Top Hits Music',
            'Trending Music Hits',
            'Global Top Songs',
            'Popular Music Hits',
          ];
          const pickedQuery = mirrorQueries[crypto.randomInt(0, mirrorQueries.length)];

          try {
            const mirrorTracks = await Promise.any(
              musicMirrors.map(async (mirror) => {
                const npResp = await fetch(
                  `${mirror}/search?q=${encodeURIComponent(pickedQuery)}&filter=music_songs${keyQuery}`,
                  {
                    headers: mirror === configuredBase ? buildNewpipeHeaders() : { Accept: 'application/json' },
                    signal: AbortSignal.timeout(4500),
                  }
                );
                if (!npResp.ok) throw new Error(`Mirror HTTP ${npResp.status}`);
                const json = (await npResp.json()) as {
                  items?: Array<{
                    url?: string;
                    title?: string;
                    uploaderName?: string;
                    duration?: number;
                    thumbnail?: string;
                    type?: string;
                  }>;
                };
                const list: NormalizedTrack[] = [];
                const localSeen = new Set<string>();
                for (const item of json.items || []) {
                  if (item.type && item.type !== 'stream') continue;
                  const match = item.url?.match(/(?:v=|\/watch\?v=)([a-zA-Z0-9_-]{11})/);
                  const id = match?.[1];
                  const dur = Number(item.duration || 0);
                  if (id && VIDEO_ID_RE.test(id) && dur > 0 && !localSeen.has(id)) {
                    localSeen.add(id);
                    list.push({
                      id,
                      title: item.title?.trim() || 'Untitled Track',
                      artist: item.uploaderName?.trim() || 'Unknown Artist',
                      durationSeconds: dur,
                      durationLabel: formatSeconds(dur),
                      thumbnail: upgradeThumbnailUrl(item.thumbnail || '', id),
                      source: 'newpipe',
                      isAudio: true,
                    });
                  }
                }
                if (list.length === 0) throw new Error('Empty mirror results');
                return list;
              })
            );
            for (const t of mirrorTracks) {
              if (!seenTracks.has(t.id)) {
                seenTracks.add(t.id);
                tracks.push(t);
              }
            }
          } catch {
            // all mirrors unavailable
          }
        }

        if (batch <= 1 && playlistRows.length === 0) {
          try {
            const mirrorPlaylists = await Promise.any(
              musicMirrors.map(async (mirror) => {
                const plResp = await fetch(
                  `${mirror}/search?q=${encodeURIComponent('Top Pop Hits')}&filter=music_playlists${keyQuery}`,
                  {
                    headers: mirror === configuredBase ? buildNewpipeHeaders() : { Accept: 'application/json' },
                    signal: AbortSignal.timeout(4500),
                  }
                );
                if (!plResp.ok) throw new Error(`Mirror HTTP ${plResp.status}`);
                const plJson = (await plResp.json()) as {
                  items?: Array<{
                    url?: string;
                    name?: string;
                    title?: string;
                    uploaderName?: string;
                    thumbnail?: string;
                    videos?: number;
                  }>;
                };
                const list: NormalizedPlaylist[] = [];
                const seenPl = new Set<string>();
                for (const item of plJson.items || []) {
                  const listMatch = item.url?.match(/[?&]list=([a-zA-Z0-9_-]+)/);
                  const id = listMatch?.[1];
                  const title = (item.name || item.title || '').trim();
                  if (!id || !title || !PLAYLIST_ID_RE.test(id) || seenPl.has(id)) continue;
                  seenPl.add(id);
                  list.push({
                    id: id.startsWith('VL') ? id : `VL${id}`,
                    title,
                    subtitle: item.uploaderName?.trim() || (item.videos ? `${item.videos} tracks` : 'Curated Playlist'),
                    thumbnail: upgradeThumbnailUrl(item.thumbnail || ''),
                  });
                }
                if (list.length === 0) throw new Error('Empty mirror playlists');
                return list;
              })
            );
            if (mirrorPlaylists.length > 0) {
              playlistRows.push({
                id: 'row-pop-hits',
                title: 'Pop Hits',
                items: mirrorPlaylists.slice(0, 20),
              });
            }
          } catch {
            // no mirror playlists available
          }
        }
      }

      // Last-resort chart track top-up so the 15-slot For You grid never shows partial rows
      // (all tracks resolve strictly to official audio streams prior to playback)
      if (tracks.length < 15) {
        const fallbackNodes = pages.flatMap((p) =>
          collectNodesByKey(p, 'musicResponsiveListItemRenderer')
        );
        for (const node of fallbackNodes) {
          if (tracks.length >= 25) break;
          const parsed = parseResponsiveTrack(node);
          if (
            parsed &&
            parsed.durationSeconds > 0 &&
            !hasVideoTitleMarker(parsed.title) &&
            !seenTracks.has(parsed.id)
          ) {
            seenTracks.add(parsed.id);
            tracks.push(parsed);
          }
        }
      }

      const seenPlaylists = new Set<string>();
      const playlists: NormalizedPlaylist[] = [];
      for (const row of playlistRows) {
        for (const pl of row.items) {
          if (!seenPlaylists.has(pl.id)) {
            seenPlaylists.add(pl.id);
            playlists.push(pl);
          }
        }
      }

      shuffleInPlace(tracks);

      const payload: HomeFeedPayload = {
        tracks: tracks.slice(0, 48),
        playlists: playlists.slice(0, 96),
        playlistRows: playlistRows.slice(0, 2),
        source: tracks.some((t) => t.source === 'ytmusic') ? 'ytmusic' : 'newpipe',
        hasMore: false,
      };
      const isCompleteHome =
        batch > 1 ? payload.tracks.length > 0 : payload.tracks.length > 0 && payload.playlistRows.length > 0;
      if (isCompleteHome) {
        const nowTs = Date.now();
        for (const [k, v] of homeFeedCache.entries()) {
          if (v.expiresAt <= nowTs) homeFeedCache.delete(k);
        }
        while (homeFeedCache.size >= 6) {
          const oldest = homeFeedCache.keys().next().value;
          if (!oldest) break;
          homeFeedCache.delete(oldest);
        }
        homeFeedCache.set(homeKey, {
          data: payload,
          expiresAt: nowTs + HOME_FEED_TTL_MS,
        });
      }
      return payload;
      })();

      homeFeedInFlight.set(homeKey, buildPromise);
      try {
        const payload = await buildPromise;
        res.json(payload);
      } finally {
        if (homeFeedInFlight.get(homeKey) === buildPromise) {
          homeFeedInFlight.delete(homeKey);
        }
      }
    } catch (err) {
      res.status(502).json({
        error: err instanceof Error ? err.message : 'Unable to load live music feed',
      });
    }
  });

  app.get('/api/newpipe/search', async (req, res) => {
    const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    const filter = typeof req.query.filter === 'string' ? req.query.filter.trim() : 'all';
    if (!q || q.length > 160) {
      return res.status(400).json({ error: 'Search query must be between 1 and 160 characters.' });
    }

    try {
      const configuredBase = getConfiguredNewpipeBase();
      if (configuredBase) {
        try {
          const npFilter = filter === 'playlists' ? 'music_playlists' : 'music_songs';
          const newpipeApiKey = process.env.NEWPIPE_API_KEY?.trim() || '';
          const keyQuery = newpipeApiKey ? `&api_key=${encodeURIComponent(newpipeApiKey)}` : '';
          const [npResp, npArtistsResp] = await Promise.all([
            fetch(`${configuredBase}/search?q=${encodeURIComponent(q)}&filter=${npFilter}${keyQuery}`, {
              headers: buildNewpipeHeaders(),
              signal: AbortSignal.timeout(5500),
            }),
            filter === 'all' || filter === 'artists'
              ? fetch(`${configuredBase}/search?q=${encodeURIComponent(q)}&filter=channels${keyQuery}`, {
                  headers: buildNewpipeHeaders(),
                  signal: AbortSignal.timeout(4500),
                }).catch(() => null)
              : Promise.resolve(null),
          ]);

          const artists: NormalizedArtist[] = [];
          if (npArtistsResp?.ok) {
            const aj = (await npArtistsResp.json()) as {
              items?: Array<{
                url?: string;
                name?: string;
                thumbnail?: string;
                avatarUrl?: string;
                subscribers?: number;
              }>;
            };
            for (const ch of aj.items || []) {
              const chMatch = ch.url?.match(/\/channel\/(UC[a-zA-Z0-9_-]{10,})/);
              const chId = chMatch?.[1];
              if (chId && ch.name) {
                const subText =
                  typeof ch.subscribers === 'number' && ch.subscribers > 0
                    ? `${new Intl.NumberFormat('en', { notation: 'compact' }).format(ch.subscribers)} subscribers`
                    : undefined;
                artists.push({
                  id: chId,
                  name: ch.name,
                  thumbnail: upgradeThumbnailUrl(ch.avatarUrl || ch.thumbnail || ''),
                  ...(subText ? { subscriberText: subText } : {}),
                });
              }
            }
          }

          if (npResp.ok) {
            const json = (await npResp.json()) as {
              items?: Array<{
                url?: string;
                title?: string;
                name?: string;
                uploaderName?: string;
                duration?: number;
                thumbnail?: string;
                type?: string;
              }>;
            };
            const tracks: NormalizedTrack[] = [];
            const playlists: NormalizedPlaylist[] = [];
            for (const item of json.items || []) {
              const match = item.url?.match(/(?:v=|\/watch\?v=)([a-zA-Z0-9_-]{11})/);
              const id = match?.[1];
              if (id && VIDEO_ID_RE.test(id)) {
                const isVideoItem = item.type === 'video' && npFilter !== 'music_songs';
                tracks.push({
                  id,
                  title: item.title || item.name || 'Untitled',
                  artist: item.uploaderName || 'Unknown Artist',
                  durationSeconds: item.duration || 0,
                  durationLabel: formatSeconds(item.duration || 0),
                  thumbnail: upgradeThumbnailUrl(item.thumbnail || '', id),
                  source: 'newpipe',
                  isAudio: !isVideoItem,
                });
              }
            }
            if (tracks.length > 0 || playlists.length > 0 || artists.length > 0) {
              const finalTracks =
                filter === 'videos' ? tracks : prioritizeAudioTracks(tracks);
              return res.json({
                tracks: finalTracks,
                playlists,
                artists: filterRelevantArtists(artists, q, finalTracks),
                source: 'newpipe',
              });
            }
          }
        } catch {
          // fallback to direct YouTube Music search
        }
      }

      const result = await fetchYtMusicSearch(q, filter);
      res.json({ ...result, source: 'ytmusic' });
    } catch (err) {
      res.status(502).json({
        error: err instanceof Error ? err.message : 'Search request failed',
      });
    }
  });

  app.get('/api/newpipe/playlist/:playlistId', async (req, res) => {
    const playlistId = req.params.playlistId?.trim() || '';
    if (!PLAYLIST_ID_RE.test(playlistId)) {
      return res.status(400).json({ error: 'Invalid playlist ID' });
    }
    const cleanListId = playlistId.startsWith('VL') ? playlistId.slice(2) : playlistId;
    const browseId =
      playlistId.startsWith('VL') || playlistId.startsWith('MPREb_')
        ? playlistId
        : `VL${playlistId}`;

    const extractAnyText = (node: unknown): string => {
      if (typeof node === 'string') return node;
      if (!node || typeof node !== 'object') return '';
      const rec = node as Record<string, unknown>;
      if (typeof rec.content === 'string') return rec.content;
      return extractText(rec);
    };

    const pickLargestImageFromSources = (container: unknown, fallbackVideoId?: string): string => {
      if (container && typeof container === 'object') {
        const rec = container as Record<string, unknown>;
        const sources = Array.isArray(rec.sources)
          ? (rec.sources as Array<{ url?: string; width?: number }>)
          : undefined;
        if (sources && sources.length > 0) {
          const sorted = [...sources].sort((a, b) => (b.width || 0) - (a.width || 0));
          const found = sorted.find((s) => typeof s.url === 'string' && s.url.startsWith('https://'))?.url;
          if (found) return upgradeThumbnailUrl(found, fallbackVideoId);
        }
      }
      return pickLargestThumbnail(container, fallbackVideoId);
    };

    const parsePlaylistVideoRenderer = (item: Record<string, unknown>): NormalizedTrack | null => {
      const videoId = typeof item.videoId === 'string' ? item.videoId : '';
      if (!VIDEO_ID_RE.test(videoId)) return null;
      const title = extractAnyText(item.title).trim();
      if (!title) return null;
      const artist =
        extractAnyText(item.shortBylineText).trim() ||
        extractAnyText(item.longBylineText).trim() ||
        'Unknown Artist';
      const durText = extractAnyText(item.lengthText).trim();
      const durSec =
        Number(item.lengthSeconds || 0) || (durText ? parseDurationToSeconds(durText) : 0);
      const thumbnail = pickLargestThumbnail(item.thumbnail, videoId);
      return {
        id: videoId,
        title,
        artist,
        durationSeconds: durSec,
        durationLabel: durText || formatSeconds(durSec),
        thumbnail,
        source: 'ytmusic',
      };
    };

    const parseLockupViewModelTrack = (lvm: Record<string, unknown>): NormalizedTrack | null => {
      const contentType = typeof lvm.contentType === 'string' ? lvm.contentType : '';
      if (
        contentType &&
        contentType !== 'LOCKUP_CONTENT_TYPE_VIDEO' &&
        contentType !== 'LOCKUP_CONTENT_TYPE_GENERIC_VIDEO'
      ) {
        return null;
      }

      const rendererCtx = lvm.rendererContext as Record<string, unknown> | undefined;
      const cmdCtx = rendererCtx?.commandContext as Record<string, unknown> | undefined;
      const onTap = cmdCtx?.onTap as Record<string, unknown> | undefined;
      const innertubeCmd = onTap?.innertubeCommand as Record<string, unknown> | undefined;
      const watchEndpoint = innertubeCmd?.watchEndpoint as Record<string, unknown> | undefined;
      const videoId =
        (typeof lvm.contentId === 'string' && VIDEO_ID_RE.test(lvm.contentId) ? lvm.contentId : '') ||
        (typeof watchEndpoint?.videoId === 'string' && VIDEO_ID_RE.test(watchEndpoint.videoId)
          ? watchEndpoint.videoId
          : '');
      if (!videoId) return null;

      const metaContainer = lvm.metadata as Record<string, unknown> | undefined;
      const lockupMeta = metaContainer?.lockupMetadataViewModel as Record<string, unknown> | undefined;
      const title = extractAnyText(lockupMeta?.title).trim();
      if (!title) return null;

      let artist = 'Unknown Artist';
      const contentMeta = (lockupMeta?.metadata as Record<string, unknown> | undefined)
        ?.contentMetadataViewModel as Record<string, unknown> | undefined;
      const rows = (contentMeta?.metadataRows as Array<Record<string, unknown>> | undefined) || [];
      for (const row of rows) {
        const parts = (row.metadataParts as Array<Record<string, unknown>> | undefined) || [];
        for (const part of parts) {
          const candidate = extractAnyText(part.text).trim();
          if (
            candidate &&
            !/\bviews?\b/i.test(candidate) &&
            !/\bago\b/i.test(candidate) &&
            !/^\d{1,2}:\d{2}(:\d{2})?$/.test(candidate) &&
            !/^[\d.,]+[KMB]?\s*$/i.test(candidate)
          ) {
            artist = candidate;
            break;
          }
        }
        if (artist !== 'Unknown Artist') break;
      }

      let durText = '';
      const contentImage = lvm.contentImage as Record<string, unknown> | undefined;
      const tvm = contentImage?.thumbnailViewModel as Record<string, unknown> | undefined;
      const overlays = (tvm?.overlays as Array<Record<string, unknown>> | undefined) || [];
      for (const ov of overlays) {
        const bottom = ov.thumbnailBottomOverlayViewModel as Record<string, unknown> | undefined;
        const badges = (bottom?.badges as Array<Record<string, unknown>> | undefined) || [];
        for (const badge of badges) {
          const text = (badge.thumbnailBadgeViewModel as Record<string, unknown> | undefined)?.text;
          if (typeof text === 'string' && /^\d{1,2}:\d{2}(:\d{2})?$/.test(text.trim())) {
            durText = text.trim();
            break;
          }
        }
        if (durText) break;
      }

      const durSec = durText ? parseDurationToSeconds(durText) : 0;
      const thumbnail = pickLargestImageFromSources(tvm?.image, videoId);

      return {
        id: videoId,
        title,
        artist,
        durationSeconds: durSec,
        durationLabel: durText || formatSeconds(durSec),
        thumbnail,
        source: 'ytmusic',
      };
    };

    const collectWebHeaderAndTracks = (
      ytData: Record<string, unknown>,
      state: {
        title: string;
        subtitle: string;
        thumbnail: string;
        seen: Set<string>;
        tracks: NormalizedTrack[];
      }
    ) => {
      const plHeaders = collectNodesByKey(ytData, 'playlistHeaderRenderer');
      for (const h of plHeaders) {
        if (!state.title) state.title = extractAnyText(h.title).trim();
        if (!state.subtitle) {
          state.subtitle =
            extractAnyText(h.ownerText).trim() || extractAnyText(h.descriptionText).trim();
        }
        if (!state.thumbnail) {
          state.thumbnail = pickLargestThumbnail(
            (h.playlistHeaderBanner as Record<string, unknown> | undefined)
              ?.heroPlaylistThumbnailRenderer || h.thumbnail
          );
        }
      }

      const pageHeaders = collectNodesByKey(ytData, 'pageHeaderRenderer');
      for (const h of pageHeaders) {
        if (!state.title && typeof h.pageTitle === 'string') {
          state.title = h.pageTitle.trim();
        }
        const vm = (h.content as Record<string, unknown> | undefined)?.pageHeaderViewModel as
          | Record<string, unknown>
          | undefined;
        if (vm) {
          if (!state.title) {
            const dynTitle = (vm.title as Record<string, unknown> | undefined)
              ?.dynamicTextViewModel as Record<string, unknown> | undefined;
            state.title = extractAnyText(dynTitle?.text).trim();
          }
          if (!state.subtitle) {
            const metaVm = (vm.metadata as Record<string, unknown> | undefined)
              ?.contentMetadataViewModel as Record<string, unknown> | undefined;
            const rows = (metaVm?.metadataRows as Array<Record<string, unknown>> | undefined) || [];
            for (const row of rows) {
              const parts = (row.metadataParts as Array<Record<string, unknown>> | undefined) || [];
              for (const part of parts) {
                const avatarText = extractAnyText(
                  ((part.avatarStack as Record<string, unknown> | undefined)
                    ?.avatarStackViewModel as Record<string, unknown> | undefined)?.text
                ).trim();
                const plainText = extractAnyText(part.text).trim();
                const picked = avatarText || plainText;
                if (picked) {
                  state.subtitle = picked.replace(/^by\s+/i, '').trim();
                  break;
                }
              }
              if (state.subtitle) break;
            }
          }
          if (!state.thumbnail) {
            const heroImg = (vm.heroImage as Record<string, unknown> | undefined)
              ?.contentPreviewImageViewModel as Record<string, unknown> | undefined;
            state.thumbnail = pickLargestImageFromSources(heroImg?.image);
          }
        }
      }

      for (const item of collectNodesByKey(ytData, 'playlistVideoRenderer')) {
        const parsed = parsePlaylistVideoRenderer(item);
        if (parsed && !state.seen.has(parsed.id)) {
          state.seen.add(parsed.id);
          state.tracks.push(parsed);
        }
      }

      for (const lvm of collectNodesByKey(ytData, 'lockupViewModel')) {
        const parsed = parseLockupViewModelTrack(lvm);
        if (parsed && !state.seen.has(parsed.id)) {
          state.seen.add(parsed.id);
          state.tracks.push(parsed);
        }
      }
    };

    try {
      const state = {
        seen: new Set<string>(),
        tracks: [] as NormalizedTrack[],
        title: '',
        subtitle: '',
        thumbnail: '',
      };

      // 1. Try YouTube Music browse first (+ up to 3 continuations for large playlists)
      const ytmData = await fetchYtMusicBrowse(browseId).catch(() => null);
      if (ytmData) {
        const headers = [
          ...collectNodesByKey(ytmData, 'musicResponsiveHeaderRenderer'),
          ...collectNodesByKey(ytmData, 'musicDetailHeaderRenderer'),
          ...collectNodesByKey(ytmData, 'musicEditablePlaylistDetailHeaderRenderer'),
        ];
        for (const h of headers) {
          if (!state.title) state.title = extractAnyText(h.title).trim();
          if (!state.subtitle) {
            state.subtitle =
              extractAnyText(h.subtitle).trim() ||
              extractAnyText(h.description).trim() ||
              extractAnyText(h.straplineTextOne).trim();
          }
          if (!state.thumbnail) {
            state.thumbnail = pickLargestThumbnail(h.thumbnail || h.foregroundThumbnail);
          }
        }

        let currentYtmPage: Record<string, unknown> | null = ytmData;
        for (let pageIdx = 0; pageIdx < 4 && currentYtmPage; pageIdx++) {
          const rawItems = collectNodesByKey(currentYtmPage, 'musicResponsiveListItemRenderer');
          for (const item of rawItems) {
            const parsed = parseResponsiveTrack(item);
            if (parsed && !state.seen.has(parsed.id)) {
              state.seen.add(parsed.id);
              state.tracks.push(parsed);
            }
          }
          const nextCont = extractContinuationToken(currentYtmPage);
          if (!nextCont || state.tracks.length === 0 || state.tracks.length >= 400) break;
          currentYtmPage = await fetchYtMusicContinuation(nextCont).catch(() => null);
        }
      }

      // 2. Standard YouTube WEB browse (handles non-music playlists, user playlists, lockupViewModel)
      if (state.tracks.length === 0) {
        const postYtWebBrowse = async (payload: Record<string, unknown>) => {
          const resp = await fetch('https://www.youtube.com/youtubei/v1/browse?prettyPrint=false', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Accept-Language': 'en-US,en;q=0.9',
              'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
              Origin: 'https://www.youtube.com',
              Referer: 'https://www.youtube.com/',
              'X-Origin': 'https://www.youtube.com',
            },
            body: JSON.stringify({
              context: {
                client: {
                  clientName: 'WEB',
                  clientVersion: '2.20241120.01.00',
                  hl: 'en',
                  gl: 'US',
                },
              },
              ...payload,
            }),
            signal: AbortSignal.timeout(9000),
          }).catch(() => null);
          if (!resp?.ok) return null;
          return (await resp.json()) as Record<string, unknown>;
        };

        let ytPage = await postYtWebBrowse({
          browseId: browseId.startsWith('VL') ? browseId : `VL${cleanListId}`,
        });
        for (let pageIdx = 0; pageIdx < 4 && ytPage; pageIdx++) {
          const beforeCount: number = state.tracks.length;
          collectWebHeaderAndTracks(ytPage, state);
          if (state.tracks.length === beforeCount && pageIdx > 0) break;
          const contItems = collectNodesByKey(ytPage, 'continuationCommand');
          const nextToken =
            typeof contItems[0]?.token === 'string'
              ? contItems[0].token
              : extractContinuationToken(ytPage);
          if (!nextToken || state.tracks.length === 0 || state.tracks.length >= 400) break;
          ytPage = await postYtWebBrowse({ continuation: nextToken });
        }
      }

      // 3. YouTube WEB /youtubei/v1/next (essential for Mixes & Radios starting with RD...)
      if (state.tracks.length === 0) {
        const nextResp = await fetch('https://www.youtube.com/youtubei/v1/next?prettyPrint=false', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Accept-Language': 'en-US,en;q=0.9',
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
            Origin: 'https://www.youtube.com',
            Referer: 'https://www.youtube.com/',
            'X-Origin': 'https://www.youtube.com',
          },
          body: JSON.stringify({
            context: {
              client: {
                clientName: 'WEB',
                clientVersion: '2.20241120.01.00',
                hl: 'en',
                gl: 'US',
              },
            },
            playlistId: cleanListId,
          }),
          signal: AbortSignal.timeout(9000),
        }).catch(() => null);

        if (nextResp?.ok) {
          const nextData = (await nextResp.json()) as Record<string, unknown>;
          const panelPlaylists = collectNodesByKey(nextData, 'playlistPanelRenderer');
          for (const pl of panelPlaylists) {
            if (!state.title) state.title = extractAnyText(pl.titleText || pl.title).trim();
            if (!state.subtitle) state.subtitle = extractAnyText(pl.ownerName).trim();
          }
          for (const item of collectNodesByKey(nextData, 'playlistPanelVideoRenderer')) {
            const parsed = parsePlaylistVideoRenderer(item);
            if (parsed && !state.seen.has(parsed.id)) {
              state.seen.add(parsed.id);
              state.tracks.push(parsed);
            }
          }
        }
      }

      // 4. YouTube webpage ytInitialData HTML fallback
      if (state.tracks.length === 0) {
        try {
          const htmlResp = await fetch(
            `https://www.youtube.com/playlist?list=${encodeURIComponent(cleanListId)}&hl=en`,
            {
              headers: {
                'Accept-Language': 'en-US,en;q=0.9',
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
              },
              signal: AbortSignal.timeout(9000),
            }
          );
          if (htmlResp.ok) {
            const html = await htmlResp.text();
            const match = html.match(/var\s+ytInitialData\s*=\s*(\{[\s\S]*?\});\s*<\/script>/);
            if (match?.[1]) {
              const initialData = JSON.parse(match[1]) as Record<string, unknown>;
              collectWebHeaderAndTracks(initialData, state);
            }
          }
        } catch {
          // ignore HTML parse failure
        }
      }

      // 5. Invidious public API fallback
      if (state.tracks.length === 0) {
        for (const invBase of ['https://inv.nadeko.net', 'https://yewtu.be']) {
          try {
            const invResp = await fetch(
              `${invBase}/api/v1/playlists/${encodeURIComponent(cleanListId)}`,
              {
                headers: { Accept: 'application/json', 'User-Agent': 'LunaMusic/1.0' },
                signal: AbortSignal.timeout(6500),
              }
            );
            if (!invResp.ok) continue;
            const ct = invResp.headers.get('content-type') || '';
            if (!ct.includes('application/json')) continue;
            const json = (await invResp.json()) as {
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
            if (!state.title && json.title) state.title = json.title.trim();
            if (!state.subtitle && json.author) state.subtitle = json.author.trim();
            if (!state.thumbnail && json.playlistThumbnail?.startsWith('https://')) {
              state.thumbnail = upgradeThumbnailUrl(json.playlistThumbnail);
            }
            for (const v of json.videos || []) {
              const id = v.videoId?.trim() || '';
              if (!VIDEO_ID_RE.test(id) || state.seen.has(id)) continue;
              state.seen.add(id);
              const dur = Number(v.lengthSeconds || 0);
              const thumbCandidate =
                (v.videoThumbnails || []).find((t) => t.url?.startsWith('https://'))?.url || '';
              state.tracks.push({
                id,
                title: v.title?.trim() || 'Untitled Track',
                artist: v.author?.trim() || 'Unknown Artist',
                durationSeconds: dur,
                durationLabel: formatSeconds(dur),
                thumbnail: upgradeThumbnailUrl(thumbCandidate, id),
                source: 'ytmusic',
              });
            }
            if (state.tracks.length > 0) break;
          } catch {
            // try next Invidious instance
          }
        }
      }

      // 6. Fallback to public Piped mirrors if still empty
      if (state.tracks.length === 0) {
        for (const base of [
          PIPED_ALLOWLIST.piped_private,
          PIPED_ALLOWLIST.piped_adminforge,
          PIPED_ALLOWLIST.piped_kavin,
        ]) {
          try {
            const pipedResp = await fetch(`${base}/playlists/${encodeURIComponent(cleanListId)}`, {
              headers: { Accept: 'application/json', 'User-Agent': 'LunaMusic/1.0' },
              signal: AbortSignal.timeout(5500),
            });
            if (!pipedResp.ok) continue;
            const json = (await pipedResp.json()) as {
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
            if (!state.title && json.name) state.title = json.name.trim();
            if (!state.subtitle && json.uploader) state.subtitle = json.uploader.trim();
            if (!state.thumbnail && json.thumbnailUrl) {
              state.thumbnail = upgradeThumbnailUrl(json.thumbnailUrl);
            }
            for (const s of json.relatedStreams || []) {
              const m = s.url?.match(/(?:v=|\/watch\?v=)([a-zA-Z0-9_-]{11})/);
              const id = m?.[1];
              if (!id || !VIDEO_ID_RE.test(id) || state.seen.has(id)) continue;
              state.seen.add(id);
              const dur = Number(s.duration || 0);
              state.tracks.push({
                id,
                title: s.title || 'Untitled Track',
                artist: s.uploaderName || 'Unknown Artist',
                durationSeconds: dur,
                durationLabel: formatSeconds(dur),
                thumbnail: upgradeThumbnailUrl(s.thumbnail || '', id),
                source: 'newpipe',
              });
            }
            if (state.tracks.length > 0) break;
          } catch {
            // try next mirror
          }
        }
      }

      if (!state.thumbnail && state.tracks[0]?.thumbnail) {
        state.thumbnail = state.tracks[0].thumbnail;
      }

      res.json({
        id: cleanListId,
        title: state.title || 'YouTube Playlist',
        subtitle: state.subtitle || 'Imported from YouTube',
        thumbnail: state.thumbnail,
        tracks: state.tracks,
      });
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'Playlist load failed' });
    }
  });

  app.get('/api/newpipe/suggestions/:videoId', async (req, res) => {
    const videoId = req.params.videoId?.trim() || '';
    if (!VIDEO_ID_RE.test(videoId)) {
      return res.status(400).json({ error: 'Invalid video ID' });
    }
    const preset = typeof req.query.preset === 'string' ? req.query.preset : 'auto';
    const hintTitle = typeof req.query.title === 'string' ? req.query.title.trim() : '';
    const hintArtist = typeof req.query.artist === 'string' ? req.query.artist.trim() : '';

    const seen = new Set<string>([videoId]);
    const tracks: NormalizedTrack[] = [];
    let resolvedSource = 'ytmusic_radio';

    const pushUnique = (candidate: NormalizedTrack | null) => {
      if (!candidate || !VIDEO_ID_RE.test(candidate.id) || seen.has(candidate.id)) return;
      seen.add(candidate.id);
      tracks.push(candidate);
    };

    const extractAnyText = (node: unknown): string => {
      if (typeof node === 'string') return node;
      if (!node || typeof node !== 'object') return '';
      const rec = node as Record<string, unknown>;
      if (typeof rec.content === 'string') return rec.content;
      return extractText(rec);
    };

    const cleanArtistText = (raw: string): string => {
      const firstPart = raw.split('•')[0]?.trim() || raw.trim();
      return firstPart || 'Unknown Artist';
    };

    const parsePanelItem = (item: Record<string, unknown>): NormalizedTrack | null => {
      const id = typeof item.videoId === 'string' ? item.videoId.trim() : '';
      if (!VIDEO_ID_RE.test(id)) return null;
      const title = extractAnyText(item.title).trim();
      if (!title) return null;
      const rawArtist =
        extractAnyText(item.shortBylineText).trim() ||
        extractAnyText(item.longBylineText).trim() ||
        'Unknown Artist';
      const durText = extractAnyText(item.lengthText).trim();
      const durSec =
        Number(item.lengthSeconds || 0) || (durText ? parseDurationToSeconds(durText) : 0);
      const navEp = item.navigationEndpoint as Record<string, unknown> | undefined;
      const watchEp = navEp?.watchEndpoint as Record<string, unknown> | undefined;
      const mConfig = (
        watchEp?.watchEndpointMusicSupportedConfigs as Record<string, unknown> | undefined
      )?.watchEndpointMusicConfig as Record<string, unknown> | undefined;
      const mvt = typeof mConfig?.musicVideoType === 'string' ? mConfig.musicVideoType : '';
      const isAudio =
        mvt === 'MUSIC_VIDEO_TYPE_ATV'
          ? true
          : mvt === 'MUSIC_VIDEO_TYPE_OMV' || mvt === 'MUSIC_VIDEO_TYPE_UGC'
            ? false
            : undefined;
      return {
        id,
        title,
        artist: cleanArtistText(rawArtist),
        durationSeconds: durSec,
        durationLabel: durText || formatSeconds(durSec),
        thumbnail: pickLargestThumbnail(item.thumbnail, id),
        source: 'ytmusic',
        ...(isAudio !== undefined ? { isAudio } : {}),
      };
    };

    try {
      const configuredBase = getConfiguredNewpipeBase();
      const newpipeApiKey = process.env.NEWPIPE_API_KEY?.trim() || '';
      const newpipeHeaders = buildNewpipeHeaders();

      // 1. Configured NewPipe API /streams/:videoId (relatedStreams) & radio playlist with NEWPIPE_API_KEY
      if (configuredBase) {
        const keyQuery = newpipeApiKey ? `?api_key=${encodeURIComponent(newpipeApiKey)}` : '';
        try {
          const npResp = await fetch(`${configuredBase}/streams/${encodeURIComponent(videoId)}${keyQuery}`, {
            headers: newpipeHeaders,
            signal: AbortSignal.timeout(5500),
          });
          if (npResp.ok) {
            const json = (await npResp.json()) as {
              relatedStreams?: Array<{
                url?: string;
                title?: string;
                uploaderName?: string;
                duration?: number;
                thumbnail?: string;
                type?: string;
              }>;
            };
            for (const s of json.relatedStreams || []) {
              if (s.type && s.type !== 'stream') continue;
              const match = s.url?.match(/(?:v=|\/watch\?v=)([a-zA-Z0-9_-]{11})/);
              const id = match?.[1];
              if (!id) continue;
              const dur = Number(s.duration || 0);
              pushUnique({
                id,
                title: s.title?.trim() || 'Untitled Track',
                artist: s.uploaderName?.trim() || 'Unknown Artist',
                durationSeconds: dur,
                durationLabel: formatSeconds(dur),
                thumbnail: upgradeThumbnailUrl(s.thumbnail || '', id),
                source: 'newpipe',
              });
            }
            if (tracks.length > 0) {
              resolvedSource = 'newpipe_api';
            }
          }
        } catch {
          // continue to YouTube Music Up Next
        }
      }

      // 2. YouTube Music WEB_REMIX /youtubei/v1/next (Up Next / Radio mix: RDAMVM + videoId)
      if (tracks.length < 10) {
        try {
          const ytmResp = await fetch('https://music.youtube.com/youtubei/v1/next?prettyPrint=false', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Accept-Language': 'en-US,en;q=0.9',
              'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
              Origin: 'https://music.youtube.com',
              Referer: 'https://music.youtube.com/',
              'X-Origin': 'https://music.youtube.com',
            },
            body: JSON.stringify({
              context: {
                client: {
                  clientName: 'WEB_REMIX',
                  clientVersion: '1.20241120.01.00',
                  hl: 'en',
                  gl: 'US',
                },
              },
              videoId,
              playlistId: `RDAMVM${videoId}`,
              isAudioOnly: true,
            }),
            signal: AbortSignal.timeout(7000),
          });
          if (ytmResp.ok) {
            const ytmData = (await ytmResp.json()) as Record<string, unknown>;
            for (const item of collectNodesByKey(ytmData, 'playlistPanelVideoRenderer')) {
              pushUnique(parsePanelItem(item));
            }
          }
        } catch {
          // fall through to standard YouTube /next
        }
      }

      // 3. Standard YouTube WEB /youtubei/v1/next (handles RD + videoId radio & Up Next panel)
      if (tracks.length === 0) {
        try {
          const webResp = await fetch('https://www.youtube.com/youtubei/v1/next?prettyPrint=false', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Accept-Language': 'en-US,en;q=0.9',
              'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
              Origin: 'https://www.youtube.com',
              Referer: 'https://www.youtube.com/',
              'X-Origin': 'https://www.youtube.com',
            },
            body: JSON.stringify({
              context: {
                client: {
                  clientName: 'WEB',
                  clientVersion: '2.20241120.01.00',
                  hl: 'en',
                  gl: 'US',
                },
              },
              videoId,
              playlistId: `RD${videoId}`,
            }),
            signal: AbortSignal.timeout(7000),
          });
          if (webResp.ok) {
            const webData = (await webResp.json()) as Record<string, unknown>;
            for (const item of collectNodesByKey(webData, 'playlistPanelVideoRenderer')) {
              pushUnique(parsePanelItem(item));
            }
            for (const item of collectNodesByKey(webData, 'compactVideoRenderer')) {
              pushUnique(parsePanelItem(item));
            }
            if (tracks.length > 0) resolvedSource = 'youtube_next';
          }
        } catch {
          // continue to Piped mirrors
        }
      }

      // 4. Piped mirrors /streams/:videoId raced concurrently (with optional NEWPIPE_API_KEY)
      if (tracks.length === 0) {
        const orderedMirrors = [
          ...(preset && PIPED_ALLOWLIST[preset] ? [PIPED_ALLOWLIST[preset]] : []),
          PIPED_ALLOWLIST.piped_private,
          PIPED_ALLOWLIST.piped_adminforge,
          PIPED_ALLOWLIST.piped_kavin,
        ].filter((u, idx, arr) => Boolean(u) && arr.indexOf(u) === idx);

        const keyQuery = newpipeApiKey ? `?api_key=${encodeURIComponent(newpipeApiKey)}` : '';
        try {
          const mirrorTracks = await Promise.any(
            orderedMirrors.map(async (base) => {
              const pResp = await fetch(`${base}/streams/${encodeURIComponent(videoId)}${keyQuery}`, {
                headers: newpipeHeaders,
                signal: AbortSignal.timeout(3500),
              });
              if (!pResp.ok) throw new Error(`HTTP ${pResp.status}`);
              const json = (await pResp.json()) as {
                relatedStreams?: Array<{
                  url?: string;
                  title?: string;
                  uploaderName?: string;
                  duration?: number;
                  thumbnail?: string;
                  type?: string;
                }>;
              };
              const list: NormalizedTrack[] = [];
              for (const s of json.relatedStreams || []) {
                if (s.type && s.type !== 'stream') continue;
                const match = s.url?.match(/(?:v=|\/watch\?v=)([a-zA-Z0-9_-]{11})/);
                const id = match?.[1];
                if (!id || id === videoId) continue;
                const dur = Number(s.duration || 0);
                list.push({
                  id,
                  title: s.title?.trim() || 'Untitled Track',
                  artist: s.uploaderName?.trim() || 'Unknown Artist',
                  durationSeconds: dur,
                  durationLabel: formatSeconds(dur),
                  thumbnail: upgradeThumbnailUrl(s.thumbnail || '', id),
                  source: 'newpipe',
                });
              }
              if (list.length === 0) throw new Error('Empty relatedStreams');
              return list;
            })
          );
          for (const t of mirrorTracks) pushUnique(t);
          if (tracks.length > 0) resolvedSource = 'piped_related';
        } catch {
          // no Piped relatedStreams available
        }
      }

      // 5. Top up only if total suggestions are below 10
      if (tracks.length < 10 && (hintArtist || hintTitle)) {
        try {
          const cleanHintArtist = stripTopicSuffix(
            hintArtist
              .split('•')[0]
              .split(/[,&]/)[0]
              .replace(/\s+(feat\.|ft\.|featuring)\s+.*$/i, '')
              .trim()
          );
          const q =
            cleanHintArtist && !/^(unknown artist|various artists|artist)$/i.test(cleanHintArtist)
              ? cleanHintArtist
              : hintTitle;
          if (q) {
            const searchRes = await fetchYtMusicSearch(q, 'songs');
            for (const t of searchRes.tracks) {
              pushUnique({
                ...t,
                isAudio: t.isAudio ?? true,
              });
            }
          }
          if (tracks.length > 0 && resolvedSource === 'ytmusic_radio') {
            resolvedSource = 'ytmusic_radio_audio';
          }
        } catch {
          // ignore
        }
      }

      res.json({
        videoId,
        tracks: tracks.slice(0, 25),
        source: resolvedSource,
      });
    } catch (err) {
      res.status(502).json({
        error: err instanceof Error ? err.message : 'Queue suggestion lookup failed',
      });
    }
  });

  let musixmatchTokenCache: { token: string; expiresAt: number } | null = null;
  const MUSIXMATCH_HEADERS = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
    Accept: 'application/json',
  };

  async function getMusixmatchUserToken(): Promise<string | null> {
    if (musixmatchTokenCache && musixmatchTokenCache.expiresAt > Date.now()) {
      return musixmatchTokenCache.token;
    }
    try {
      const tokenUrl =
        'https://apic-desktop.musixmatch.com/ws/1.1/token.get?user_language=en&app_id=web-desktop-app-v1.0';
      const resp = await fetch(tokenUrl, {
        headers: MUSIXMATCH_HEADERS,
        signal: AbortSignal.timeout(4500),
      });
      if (!resp.ok) return null;
      const data = (await resp.json()) as {
        message?: { header?: { status_code?: number }; body?: { user_token?: string } };
      };
      const status = data?.message?.header?.status_code;
      const token = data?.message?.body?.user_token;
      if (status === 200 && token && !token.includes('UpgradeOnly')) {
        musixmatchTokenCache = {
          token,
          expiresAt: Date.now() + 25 * 60 * 1000,
        };
        return token;
      }
    } catch {
      // ignore token error
    }
    return null;
  }

  async function fetchMusixmatchLyrics(
    title: string,
    artist: string,
    durationSec: number
  ): Promise<{
    trackName: string;
    artistName: string;
    syncedLyrics: string | null;
    plainLyrics: string | null;
  } | null> {
    const token = await getMusixmatchUserToken();
    if (!token) return null;
    const params = new URLSearchParams({
      format: 'json',
      namespace: 'lyrics_richsynched',
      subtitle_format: 'lrc',
      app_id: 'web-desktop-app-v1.0',
      usertoken: token,
      q_track: title,
    });
    if (artist) params.set('q_artist', artist);
    if (durationSec > 5) params.set('q_duration', String(Math.round(durationSec)));

    try {
      const resp = await fetch(
        `https://apic-desktop.musixmatch.com/ws/1.1/macro.subtitles.get?${params.toString()}`,
        {
          headers: MUSIXMATCH_HEADERS,
          signal: AbortSignal.timeout(6000),
        }
      );
      if (!resp.ok) return null;
      const json = (await resp.json()) as {
        message?: {
          header?: { status_code?: number };
          body?: {
            macro_calls?: {
              'matcher.track.get'?: {
                message?: { body?: { track?: { track_name?: string; artist_name?: string } } };
              };
              'track.subtitles.get'?: {
                message?: {
                  body?: {
                    subtitle_list?: Array<{ subtitle?: { subtitle_body?: string } }>;
                  };
                };
              };
              'track.lyrics.get'?: {
                message?: { body?: { lyrics?: { lyrics_body?: string } } };
              };
            };
          };
        };
      };
      if (json?.message?.header?.status_code === 401) {
        musixmatchTokenCache = null;
        return null;
      }
      const calls = json?.message?.body?.macro_calls;
      const trackInfo = calls?.['matcher.track.get']?.message?.body?.track;
      const syncedRaw =
        calls?.['track.subtitles.get']?.message?.body?.subtitle_list?.[0]?.subtitle?.subtitle_body?.trim() ||
        '';
      const plainRaw =
        calls?.['track.lyrics.get']?.message?.body?.lyrics?.lyrics_body
          ?.replace(/\*{5,}[\s\S]*$/m, '')
          .trim() || '';

      if (!syncedRaw && !plainRaw) return null;
      return {
        trackName: trackInfo?.track_name || title,
        artistName: trackInfo?.artist_name || artist,
        syncedLyrics: syncedRaw || null,
        plainLyrics: plainRaw || null,
      };
    } catch {
      return null;
    }
  }

  app.get('/api/lyrics', async (req, res) => {
    const rawTitle = typeof req.query.title === 'string' ? req.query.title.trim() : '';
    const rawArtist = typeof req.query.artist === 'string' ? req.query.artist.trim() : '';
    const rawAlbum = typeof req.query.album === 'string' ? req.query.album.trim() : '';
    const rawProvider =
      typeof req.query.provider === 'string' ? req.query.provider.trim().toLowerCase() : 'lrclib';
    const preferredProvider = rawProvider === 'musixmatch' ? 'musixmatch' : 'lrclib';
    const durationNum = Number(req.query.duration || 0);

    if (!rawTitle || rawTitle.length > 200) {
      return res.status(400).json({ error: 'Track title must be between 1 and 200 characters.' });
    }

    const cleanTitle =
      rawTitle
        .replace(
          /\s*[\(\[]\s*(official\s*(music\s*)?video|official\s*audio|lyric\s*video|lyrics|audio|hd|4k|visualizer|remastered[^)\]]*)\s*[\)\]]/gi,
          ''
        )
        .replace(/\s+(feat\.|ft\.|featuring)\s+[^-–—]+$/i, '')
        .trim() || rawTitle;

    const cleanArtist = /^(unknown artist|youtube music|artist|various artists)$/i.test(rawArtist)
      ? ''
      : rawArtist.split(/[,&]/)[0].trim();

    interface LyricCandidateOut {
      id: number;
      trackName: string;
      artistName: string;
      albumName?: string;
      duration?: number;
      syncedLyrics: string | null;
      plainLyrics: string | null;
    }

    try {
      if (preferredProvider === 'musixmatch') {
        const mxm = await fetchMusixmatchLyrics(cleanTitle, cleanArtist, durationNum);
        if (mxm && (mxm.syncedLyrics || mxm.plainLyrics)) {
          const candidate: LyricCandidateOut = {
            id: 1,
            trackName: mxm.trackName,
            artistName: mxm.artistName || rawArtist,
            syncedLyrics: mxm.syncedLyrics,
            plainLyrics: mxm.plainLyrics,
          };
          return res.json({
            provider: 'Musixmatch',
            trackName: candidate.trackName,
            artistName: candidate.artistName,
            syncedLyrics: candidate.syncedLyrics,
            plainLyrics: candidate.plainLyrics,
            candidates: [candidate],
          });
        }
      }

      const candidates: LyricCandidateOut[] = [];
      let nextId = 1;

      const pushOut = (item: Omit<LyricCandidateOut, 'id'> & { id?: number }) => {
        if (!item.syncedLyrics && !item.plainLyrics) return;
        candidates.push({
          id: typeof item.id === 'number' ? item.id : nextId++,
          trackName: item.trackName || cleanTitle,
          artistName: item.artistName || rawArtist,
          albumName: item.albumName,
          duration: item.duration,
          syncedLyrics: item.syncedLyrics || null,
          plainLyrics: item.plainLyrics || null,
        });
      };

      const seenIds = new Set<number>();
      const pushLrc = (item: {
        id?: number;
        trackName?: string;
        artistName?: string;
        albumName?: string;
        duration?: number;
        syncedLyrics?: string | null;
        plainLyrics?: string | null;
      }) => {
        if (!item || typeof item.id !== 'number' || seenIds.has(item.id)) return;
        if (!item.syncedLyrics && !item.plainLyrics) return;
        seenIds.add(item.id);
        pushOut({
          id: item.id,
          trackName: item.trackName || cleanTitle,
          artistName: item.artistName || rawArtist,
          albumName: item.albumName,
          duration: item.duration,
          syncedLyrics: item.syncedLyrics || null,
          plainLyrics: item.plainLyrics || null,
        });
      };

      if (cleanArtist && durationNum > 5) {
        const getParams = new URLSearchParams({
          track_name: cleanTitle,
          artist_name: cleanArtist,
          duration: String(Math.round(durationNum)),
        });
        if (rawAlbum) getParams.set('album_name', rawAlbum);

        const getResp = await fetch(`https://lrclib.net/api/get?${getParams.toString()}`, {
          headers: { 'User-Agent': 'LunaMusic/1.0 (https://lrclib.net)' },
          signal: AbortSignal.timeout(5000),
        }).catch(() => null);

        if (getResp?.ok) {
          pushLrc((await getResp.json()) as LyricCandidateOut);
        }
      }

      const searchParams = new URLSearchParams({ track_name: cleanTitle });
      if (cleanArtist) searchParams.set('artist_name', cleanArtist);

      const searchResp = await fetch(`https://lrclib.net/api/search?${searchParams.toString()}`, {
        headers: { 'User-Agent': 'LunaMusic/1.0 (https://lrclib.net)' },
        signal: AbortSignal.timeout(6000),
      }).catch(() => null);

      if (searchResp?.ok) {
        const list = (await searchResp.json()) as LyricCandidateOut[];
        if (Array.isArray(list)) {
          for (const item of list.slice(0, 8)) pushLrc(item);
        }
      }

      if (candidates.length === 0) {
        const q = [cleanTitle, cleanArtist].filter(Boolean).join(' ');
        const broadResp = await fetch(`https://lrclib.net/api/search?q=${encodeURIComponent(q)}`, {
          headers: { 'User-Agent': 'LunaMusic/1.0 (https://lrclib.net)' },
          signal: AbortSignal.timeout(6000),
        }).catch(() => null);
        if (broadResp?.ok) {
          const list = (await broadResp.json()) as LyricCandidateOut[];
          if (Array.isArray(list)) {
            for (const item of list.slice(0, 8)) pushLrc(item);
          }
        }
      }

      candidates.sort((a, b) => {
        const aSynced = a.syncedLyrics ? 1 : 0;
        const bSynced = b.syncedLyrics ? 1 : 0;
        if (aSynced !== bSynced) return bSynced - aSynced;
        if (durationNum > 0 && a.duration && b.duration) {
          return Math.abs(a.duration - durationNum) - Math.abs(b.duration - durationNum);
        }
        return 0;
      });

      const best = candidates[0] || null;

      res.json({
        provider: 'LRCLIB',
        trackName: best?.trackName || cleanTitle,
        artistName: best?.artistName || rawArtist,
        syncedLyrics: best?.syncedLyrics || null,
        plainLyrics: best?.plainLyrics || null,
        candidates,
      });
    } catch (err) {
      res.status(502).json({
        error: err instanceof Error ? err.message : 'Unable to reach lyrics provider',
      });
    }
  });

  const ROMANIZE_CACHE = new Map<string, string[]>();
  const geminiApiKey = process.env.GEMINI_API_KEY?.trim() || '';
  const geminiClient = geminiApiKey
    ? new GoogleGenAI({
        apiKey: geminiApiKey,
        httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
      })
    : null;

  app.post('/api/lyrics/romanize', async (req, res) => {
    const body = req.body as { lines?: unknown; trackHint?: unknown } | null;
    const rawLines = Array.isArray(body?.lines) ? body.lines : null;
    if (!rawLines || rawLines.length === 0 || rawLines.length > 260) {
      return res.status(400).json({ available: false, error: 'Invalid lyric lines payload.' });
    }
    const lines = rawLines.map((item) => (typeof item === 'string' ? item.slice(0, 300) : ''));
    const trackHint = typeof body?.trackHint === 'string' ? body.trackHint.slice(0, 140) : '';

    const cacheKey = crypto
      .createHash('sha256')
      .update(lines.join('\n'))
      .digest('hex');

    const cached = ROMANIZE_CACHE.get(cacheKey);
    if (cached && cached.length === lines.length) {
      return res.json({ available: true, lines: cached, cached: true });
    }

    if (!geminiClient) {
      return res.json({ available: false, reason: 'unavailable' });
    }

    try {
      const interaction = await geminiClient.interactions.create({
        model: 'gemini-helium',
        store: false,
        system_instruction:
          'You romanize song lyrics into natural, easy-to-sing English-letter pronunciation (transliteration, NOT translation). ' +
          'Support Korean (Revised Romanization with natural liaison/sound assimilation like 합니다 -> hamnida), ' +
          'Japanese (Hepburn romaji reading kanji accurately in context), ' +
          'Hindi/Devanagari (natural Hinglish pronunciation with schwa deletion like भारत -> bharat, तुम -> tum), ' +
          'Sinhala (natural sing-along Singlish spelling like ඔයා -> oya, ආදරේ -> adare, හිත -> hitha), ' +
          'and any other non-Latin script. Leave already-English/Latin lines and empty lines unchanged. ' +
          'Return a JSON object with a "lines" array having the exact same length and order as the input.',
        input: JSON.stringify({ track: trackHint, lines }),
        response_format: {
          type: 'text',
          mime_type: 'application/json',
          schema: {
            type: 'object',
            properties: {
              lines: {
                type: 'array',
                items: { type: 'string' },
              },
            },
            required: ['lines'],
          },
        },
      });

      const outText = interaction.output_text;
      if (!outText) {
        return res.json({ available: false });
      }
      const parsed = JSON.parse(outText) as { lines?: unknown };
      if (!Array.isArray(parsed.lines) || parsed.lines.length !== lines.length) {
        return res.json({ available: false });
      }
      const sanitized = parsed.lines.map((entry, idx) =>
        typeof entry === 'string' && lines[idx].trim().length > 0 ? entry : lines[idx]
      );
      if (ROMANIZE_CACHE.size >= 120) {
        const oldest = ROMANIZE_CACHE.keys().next().value;
        if (oldest) ROMANIZE_CACHE.delete(oldest);
      }
      ROMANIZE_CACHE.set(cacheKey, sanitized);
      return res.json({ available: true, lines: sanitized, cached: false });
    } catch {
      return res.json({ available: false });
    }
  });

  const artistAvatarCache = new Map<string, string>();
  const setArtistAvatarCache = (key: string, url: string) => {
    if (artistAvatarCache.has(key)) {
      artistAvatarCache.delete(key);
    } else {
      while (artistAvatarCache.size >= 150) {
        const oldest = artistAvatarCache.keys().next().value;
        if (!oldest) break;
        artistAvatarCache.delete(oldest);
      }
    }
    artistAvatarCache.set(key, url);
  };
  let ytmArtistSearchBlockedUntil = 0;
  const YTM_ARTIST_SEARCH_COOLDOWN_MS = 5 * 60 * 1000;

  const SINGLE_ARTIST_NAME_PATTERNS: RegExp[] = [
    /^tyler,\s*the\s+creator$/i,
    /^above\s+&\s+beyond$/i,
    /^simon\s+&\s+garfunkel$/i,
    /^hall\s+&\s+oates$/i,
    /^mumford\s+&\s+sons$/i,
    /^earth,\s*wind\s*&\s*fire$/i,
    /^chase\s+&\s+status$/i,
    /^tegan\s+&\s+sara$/i,
    /^brooks\s+&\s+dunn$/i,
    /^angus\s+&\s+julia\s+stone$/i,
    /^hootie\s+&\s+the\s+blowfish$/i,
    /^peter,\s*paul\s+and\s+mary$/i,
    /^florence\s+\+\s+the\s+machine$/i,
    /^dan\s+\+\s+shay$/i,
    /^crosby,\s*stills\s*&\s*nash$/i,
  ];

  function normalizeArtistMatchKey(raw?: string | null): string {
    const stripped = stripTopicSuffix(raw);
    if (!stripped) return '';
    return stripped
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/\s+/g, ' ')
      .trim();
  }

  function extractPrimaryLookupArtist(raw: string): string {
    const stripped = stripTopicSuffix(raw);
    if (!stripped) return '';
    if (SINGLE_ARTIST_NAME_PATTERNS.some((re) => re.test(stripped))) {
      return stripped;
    }
    const lower = stripped.toLowerCase();
    const protectedLead = [
      'tyler, the creator',
      'earth, wind & fire',
      'peter, paul and mary',
      'crosby, stills & nash',
      'above & beyond',
      'simon & garfunkel',
      'hall & oates',
      'mumford & sons',
      'chase & status',
      'tegan & sara',
      'brooks & dunn',
      'angus & julia stone',
      'hootie & the blowfish',
      'florence + the machine',
      'dan + shay',
    ].find(
      (name) =>
        lower === name ||
        lower.startsWith(`${name},`) ||
        lower.startsWith(`${name} `) ||
        lower.startsWith(`${name}(`)
    );
    if (protectedLead) {
      return stripped.slice(0, protectedLead.length).trim();
    }
    return (
      stripped
        .split(/\s*,\s*|\s*&\s*|\s+(?:feat\.?|ft\.?|featuring|with|x|vs\.?)\s+|\s*\/\s*|\s*\(\s*(?:feat\.?|ft\.?|featuring|with)\s+/i)[0]
        .trim() || stripped
    );
  }

  type PipedChannelCandidate = {
    url?: string;
    name?: string;
    thumbnail?: string;
    avatarUrl?: string;
    subscribers?: number;
    description?: string;
    verified?: boolean;
  };

  function pickBestPipedChannel(
    items: PipedChannelCandidate[],
    targetName: string,
    opts?: { requireImage?: boolean }
  ): PipedChannelCandidate | undefined {
    if (!items.length) return undefined;
    const targetKey = normalizeArtistMatchKey(targetName);
    const compactTarget = targetKey.replace(/[^a-z0-9]/g, '');

    const ranked = items
      .map((it) => {
        const rawName = (it.name || '').trim();
        const isTopic = /\s*[-–—]\s*Topic$/i.test(rawName);
        const isVevo = /vevo$/i.test(rawName);
        const key = normalizeArtistMatchKey(rawName);
        const compactKey = key.replace(/[^a-z0-9]/g, '');
        const subs = typeof it.subscribers === 'number' && it.subscribers > 0 ? it.subscribers : 0;
        const hasImg = Boolean((it.avatarUrl || it.thumbnail || '').startsWith('http'));
        if (opts?.requireImage && !hasImg) return { it, score: -1 };
        if (!key) return { it, score: -1 };

        let score = 0;
        if (targetKey && key === targetKey) {
          score += 1000;
        } else if (compactTarget && compactKey === compactTarget) {
          score += 880;
        } else if (compactTarget && compactKey === `${compactTarget}vevo`) {
          score += 700;
        } else if (compactTarget && compactKey === `${compactTarget}official`) {
          score += 650;
        } else if (targetKey && key.startsWith(`${targetKey} `)) {
          score += 180;
        } else if (targetKey && key.includes(targetKey)) {
          score += 80;
        } else {
          return { it, score: -1 };
        }

        if (it.verified) score += 260;
        if (isTopic) score -= 220;
        if (isVevo) score -= 120;
        if (subs > 0) score += Math.min(350, Math.log10(subs) * 45);
        if (hasImg) score += 40;
        return { it, score };
      })
      .filter((entry) => entry.score >= 500)
      .sort((a, b) => b.score - a.score);

    return ranked[0]?.it;
  }

  function pickBestYtmArtist(
    artists: NormalizedArtist[],
    targetName: string,
    targetChannelId?: string
  ): NormalizedArtist | undefined {
    if (!artists.length) return undefined;
    if (targetChannelId) {
      const byId = artists.find((a) => a.id === targetChannelId && Boolean(a.thumbnail));
      if (byId) return byId;
    }
    const targetKey = normalizeArtistMatchKey(targetName);
    const compactTarget = targetKey.replace(/[^a-z0-9]/g, '');
    const ranked = artists
      .map((a, idx) => {
        const isProfile = (a.subscriberText || '').toLowerCase().startsWith('profile');
        const key = normalizeArtistMatchKey(a.name);
        const compactKey = key.replace(/[^a-z0-9]/g, '');
        if (!key) return { a, score: -1, idx };
        let score = -1;
        if (targetKey && key === targetKey) score = 1000;
        else if (compactTarget && compactKey === compactTarget) score = 900;
        else if (targetKey && key.startsWith(`${targetKey} `)) score = 450;
        else if (targetKey && targetKey.length >= 3 && key.includes(targetKey)) score = 250;
        else if (!targetKey) score = 100;
        if (score < 0) return { a, score: -1, idx };
        if (isProfile) score -= 400;
        if (a.thumbnail) score += 80;
        return { a, score, idx };
      })
      .filter((entry) => entry.score >= 200 || !targetKey)
      .sort((x, y) => y.score - x.score || x.idx - y.idx);
    return ranked[0]?.a;
  }

  async function searchYtmArtistsSafe(query: string): Promise<NormalizedArtist[]> {
    if (Date.now() < ytmArtistSearchBlockedUntil) {
      return [];
    }
    try {
      const ytm = await executeYtMusicSearch(query, 'artists');
      return ytm.artists;
    } catch (err) {
      const msg = err instanceof Error ? err.message : '';
      if (msg.includes('403') || msg.includes('429')) {
        ytmArtistSearchBlockedUntil = Date.now() + YTM_ARTIST_SEARCH_COOLDOWN_MS;
      }
      return [];
    }
  }

  app.get('/api/artist-image', async (req, res) => {
    const rawArtist = typeof req.query.artist === 'string' ? req.query.artist.trim() : '';
    if (!rawArtist || /^(unknown artist|various artists|artist)$/i.test(rawArtist)) {
      return res.json({ url: '' });
    }

    const cleanArtist = extractPrimaryLookupArtist(rawArtist) || rawArtist;

    const cacheKey = cleanArtist.toLowerCase();
    if (artistAvatarCache.has(cacheKey)) {
      return res.json({
        url: artistAvatarCache.get(cacheKey),
        cached: true,
        source: 'cache',
        authoritative: true,
      });
    }

    const configuredBase = getConfiguredNewpipeBase();
    const newpipeApiKey = process.env.NEWPIPE_API_KEY?.trim() || '';
    const newpipeHeaders = buildNewpipeHeaders();

    const newpipeNodes = [
      ...(configuredBase ? [{ url: configuredBase, withKey: true }] : []),
      { url: 'https://api.piped.private.coffee', withKey: true },
      { url: 'https://pipedapi.adminforge.de', withKey: true },
      { url: 'https://pipedapi.kavin.rocks', withKey: true },
    ];

    // 1. Try YouTube Music official artist search first (with 403 cooldown)
    const ytmArtists = await searchYtmArtistsSafe(cleanArtist);
    const ytmBest = pickBestYtmArtist(ytmArtists, cleanArtist);
    if (ytmBest?.thumbnail) {
      const finalUrl = cleanArtistAvatarUrl(ytmBest.thumbnail);
      if (finalUrl) {
        setArtistAvatarCache(cacheKey, finalUrl);
        return res.json({ url: finalUrl, source: 'ytmusic_artist', authoritative: true });
      }
    }

    // 2. Try NewPipe / Piped channels search with scored exact/verified/subscriber matching
    for (const node of newpipeNodes) {
      try {
        const keyQuery = newpipeApiKey ? `&api_key=${encodeURIComponent(newpipeApiKey)}` : '';
        const searchUrl = `${node.url}/search?q=${encodeURIComponent(cleanArtist)}&filter=channels${keyQuery}`;
        const resp = await fetch(searchUrl, {
          headers: node.withKey ? newpipeHeaders : { Accept: 'application/json' },
          signal: AbortSignal.timeout(4500),
        });
        if (resp.ok) {
          const json = (await resp.json()) as {
            items?: PipedChannelCandidate[];
          };
          const best = pickBestPipedChannel(json.items || [], cleanArtist, { requireImage: true });
          const rawUrl = best?.avatarUrl || best?.thumbnail;
          if (rawUrl && typeof rawUrl === 'string' && rawUrl.startsWith('http')) {
            const finalUrl = cleanArtistAvatarUrl(rawUrl);
            setArtistAvatarCache(cacheKey, finalUrl);
            return res.json({ url: finalUrl, source: 'newpipe', provider: node.url, authoritative: true });
          }
        }
      } catch {
        // try next node
      }
    }

    // 3. Try NewPipe / Piped music search (only accepting uploaderAvatar when uploaderName matches the artist)
    const targetMatchKey = normalizeArtistMatchKey(cleanArtist);
    for (const node of newpipeNodes) {
      try {
        const keyQuery = newpipeApiKey ? `&api_key=${encodeURIComponent(newpipeApiKey)}` : '';
        const searchUrl = `${node.url}/search?q=${encodeURIComponent(cleanArtist)}&filter=music_songs${keyQuery}`;
        const resp = await fetch(searchUrl, {
          headers: node.withKey ? newpipeHeaders : { Accept: 'application/json' },
          signal: AbortSignal.timeout(4500),
        });
        if (resp.ok) {
          const json = (await resp.json()) as {
            items?: Array<{
              uploaderAvatar?: string;
              uploaderName?: string;
            }>;
          };
          const match = (json.items || []).find((it) => {
            if (!it.uploaderAvatar || typeof it.uploaderAvatar !== 'string' || !it.uploaderAvatar.startsWith('http')) {
              return false;
            }
            const uploaderKey = normalizeArtistMatchKey(it.uploaderName);
            return Boolean(targetMatchKey && uploaderKey && uploaderKey === targetMatchKey);
          });
          if (match?.uploaderAvatar) {
            const finalUrl = cleanArtistAvatarUrl(match.uploaderAvatar);
            return res.json({
              url: finalUrl,
              source: 'newpipe_song_avatar',
              provider: node.url,
              authoritative: false,
            });
          }
        }
      } catch {
        // try next node
      }
    }

    res.json({ url: '' });
  });

  app.get('/api/newpipe/artist', async (req, res) => {
    const rawId = typeof req.query.id === 'string' ? req.query.id.trim() : '';
    const rawName = typeof req.query.name === 'string' ? req.query.name.trim() : '';
    const preset = typeof req.query.preset === 'string' ? req.query.preset.trim() : 'auto';

    if (!rawId && !rawName) {
      return res.status(400).json({ error: 'Artist id or name is required.' });
    }

    const cleanName = extractPrimaryLookupArtist(rawName) || stripTopicSuffix(rawName);

    const configuredBase = getConfiguredNewpipeBase();
    const newpipeApiKey = process.env.NEWPIPE_API_KEY?.trim() || '';
    const newpipeHeaders = buildNewpipeHeaders();
    const keyQuery = newpipeApiKey ? `?api_key=${encodeURIComponent(newpipeApiKey)}` : '';
    const keyAmp = newpipeApiKey ? `&api_key=${encodeURIComponent(newpipeApiKey)}` : '';

    const orderedNodes = [
      ...(configuredBase ? [{ name: 'configured_newpipe', url: configuredBase, withKey: true }] : []),
      ...(preset && PIPED_ALLOWLIST[preset]
        ? [{ name: preset, url: PIPED_ALLOWLIST[preset], withKey: true }]
        : []),
      { name: 'piped_private', url: PIPED_ALLOWLIST.piped_private, withKey: true },
      { name: 'piped_adminforge', url: PIPED_ALLOWLIST.piped_adminforge, withKey: true },
      { name: 'piped_kavin', url: PIPED_ALLOWLIST.piped_kavin, withKey: true },
    ].filter((n, idx, arr) => Boolean(n.url) && arr.findIndex((x) => x.url === n.url) === idx);

    try {
      let channelId = /^UC[a-zA-Z0-9_-]{10,}$/.test(rawId) ? rawId : '';
      let resolvedName = cleanName || (channelId ? '' : rawId);
      let thumbnail = '';
      let bannerUrl = '';
      let description = '';
      let subscriberText = '';
      let sourceLabel = 'ytmusic';

      const lookupOfficialPipedChannel = async (nameToLookup: string) => {
        for (const node of orderedNodes.slice(0, 3)) {
          try {
            const resp = await fetch(
              `${node.url}/search?q=${encodeURIComponent(nameToLookup)}&filter=channels${keyAmp}`,
              {
                headers: node.withKey ? newpipeHeaders : { Accept: 'application/json' },
                signal: AbortSignal.timeout(4500),
              }
            );
            if (!resp.ok) continue;
            const json = (await resp.json()) as { items?: PipedChannelCandidate[] };
            const exact = pickBestPipedChannel(json.items || [], nameToLookup);
            const match = exact?.url?.match(/\/channel\/(UC[a-zA-Z0-9_-]{10,})/);
            if (match?.[1]) {
              return {
                id: match[1],
                name: stripTopicSuffix(exact?.name) || nameToLookup,
                thumbnail: exact?.avatarUrl || exact?.thumbnail || '',
                subscribers: exact?.subscribers,
                description: exact?.description || '',
                source: node.name,
              };
            }
          } catch {
            // try next node
          }
        }
        return null;
      };

      // 1. If no channelId provided, resolve via YouTube Music artists search (with 403 cooldown) + scored NewPipe channels search
      if (!channelId && cleanName) {
        const [ytmArtistSearch, newpipeChannelLookup] = await Promise.allSettled([
          searchYtmArtistsSafe(cleanName),
          lookupOfficialPipedChannel(cleanName),
        ]);

        const ytmArtists = ytmArtistSearch.status === 'fulfilled' ? ytmArtistSearch.value : [];
        const ytmBest = pickBestYtmArtist(ytmArtists, cleanName);
        const npBest = newpipeChannelLookup.status === 'fulfilled' ? newpipeChannelLookup.value : null;

        if (ytmBest) {
          channelId = ytmBest.id;
          resolvedName = stripTopicSuffix(ytmBest.name) || resolvedName;
          thumbnail = ytmBest.thumbnail ? cleanArtistAvatarUrl(ytmBest.thumbnail) : thumbnail;
          subscriberText = ytmBest.subscriberText || subscriberText;
        }
        if (npBest) {
          if (!channelId) channelId = npBest.id;
          if (!resolvedName || resolvedName === cleanName) resolvedName = stripTopicSuffix(npBest.name) || resolvedName;
          if (!thumbnail && npBest.thumbnail) thumbnail = cleanArtistAvatarUrl(npBest.thumbnail);
          if (!description && npBest.description) description = npBest.description;
          if (!subscriberText && typeof npBest.subscribers === 'number' && npBest.subscribers > 0) {
            subscriberText = `${new Intl.NumberFormat('en', { notation: 'compact' }).format(npBest.subscribers)} subscribers`;
          }
          if (npBest.source === 'configured_newpipe') sourceLabel = 'newpipe';
        }
      }

      const topTracks: NormalizedTrack[] = [];
      const trackById = new Map<string, NormalizedTrack>();
      const albums: PlaylistSummaryList = [];
      const playlists: PlaylistSummaryList = [];
      const seenPlaylistIds = new Set<string>();
      const relatedArtists: NormalizedArtist[] = [];
      const seenRelatedIds = new Set<string>();

      type PlaylistSummaryList = NormalizedPlaylist[];

      const pushTrack = (t: NormalizedTrack | null) => {
        if (!t || !VIDEO_ID_RE.test(t.id)) return;
        const existing = trackById.get(t.id);
        if (existing) {
          if ((!existing.durationSeconds || existing.durationSeconds <= 0) && t.durationSeconds > 0) {
            existing.durationSeconds = t.durationSeconds;
            existing.durationLabel = t.durationLabel || formatSeconds(t.durationSeconds);
          }
          if (!existing.album && t.album) {
            existing.album = t.album;
          }
          return;
        }
        trackById.set(t.id, t);
        topTracks.push(t);
      };

      // 2. Fetch NewPipe /channel/:id AND YouTube Music browse/:id in parallel
      const [npChannelData, ytmBrowseData] = await Promise.allSettled([
        channelId
          ? (async () => {
              for (const node of orderedNodes.slice(0, 3)) {
                try {
                  const resp = await fetch(`${node.url}/channel/${encodeURIComponent(channelId)}${keyQuery}`, {
                    headers: node.withKey ? newpipeHeaders : { Accept: 'application/json' },
                    signal: AbortSignal.timeout(5500),
                  });
                  if (!resp.ok) continue;
                  const json = (await resp.json()) as {
                    id?: string;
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
                  if (json && (json.name || (json.relatedStreams && json.relatedStreams.length > 0))) {
                    return { data: json, source: node.name };
                  }
                } catch {
                  // try next node
                }
              }
              return null;
            })()
          : Promise.resolve(null),
        channelId ? fetchYtMusicBrowse(channelId).catch(() => null) : Promise.resolve(null),
      ]);

      const extractYtmArtistPage = (ytmPage: Record<string, unknown>, activeChannelId: string): string => {
        const immersiveHeaders = [
          ...collectNodesByKey(ytmPage, 'musicImmersiveHeaderRenderer'),
          ...collectNodesByKey(ytmPage, 'musicVisualHeaderRenderer'),
          ...collectNodesByKey(ytmPage, 'c4TabbedHeaderRenderer'),
        ];
        for (const h of immersiveHeaders) {
          const rawTitle = stripTopicSuffix(extractText(h.title));
          if (rawTitle) {
            resolvedName = rawTitle;
          }
          const desc = extractText(h.description).trim();
          if (desc && !description) description = desc;
          const banner = pickLargestThumbnail(h.thumbnail || h.banner || h.foregroundThumbnail || h.avatar);
          const explicitAvatarPick = pickLargestThumbnail(h.avatar || h.foregroundThumbnail);
          const fallbackAvatarPick = explicitAvatarPick || pickLargestThumbnail(h.thumbnail || h.banner);
          if (banner) {
            bannerUrl = bannerUrl || banner;
          }
          if (explicitAvatarPick) {
            thumbnail = cleanArtistAvatarUrl(explicitAvatarPick);
          } else if (fallbackAvatarPick && !thumbnail) {
            thumbnail = cleanArtistAvatarUrl(fallbackAvatarPick);
          }
          const subBtn = (h.subscriptionButton as Record<string, unknown> | undefined)
            ?.subscribeButtonRenderer as Record<string, unknown> | undefined;
          const subTxt =
            extractText(subBtn?.longSubscriberCountText).trim() ||
            extractText(subBtn?.subscriberCountText).trim() ||
            extractText(h.subscriberCountText).trim();
          if (subTxt && !subscriberText) subscriberText = subTxt;
        }

        const shelves = collectNodesByKey(ytmPage, 'musicShelfRenderer');
        let pageSongsBrowseId = '';
        for (const shelf of shelves) {
          const shelfTitle = extractText(shelf.title).trim().toLowerCase();
          const contents = (shelf.contents as Array<Record<string, unknown>> | undefined) || [];
          for (const item of contents) {
            const listRenderer = item.musicResponsiveListItemRenderer as Record<string, unknown> | undefined;
            if (listRenderer) {
              const parsed = parseResponsiveTrack(listRenderer);
              if (parsed) {
                if (parsed.artist === 'Unknown Artist' && resolvedName) {
                  parsed.artist = stripTopicSuffix(resolvedName) || parsed.artist;
                }
                if (parsed.isAudio === undefined) parsed.isAudio = true;
                pushTrack(parsed);
              }
            }
          }
          if (!pageSongsBrowseId && (shelfTitle.includes('song') || shelfTitle === 'top songs' || !shelfTitle)) {
            const ep = (shelf.bottomEndpoint as Record<string, unknown> | undefined)
              ?.browseEndpoint as Record<string, unknown> | undefined;
            if (typeof ep?.browseId === 'string') {
              pageSongsBrowseId = ep.browseId;
            }
          }
        }

        const carousels = collectNodesByKey(ytmPage, 'musicCarouselShelfRenderer');
        for (const shelf of carousels) {
          const header = (shelf.header as Record<string, unknown> | undefined)
            ?.musicCarouselShelfBasicHeaderRenderer as Record<string, unknown> | undefined;
          const shelfTitle = extractText(header?.title).trim().toLowerCase();
          const contents = (shelf.contents as Array<Record<string, unknown>> | undefined) || [];

          for (const c of contents) {
            const twoRow = c.musicTwoRowItemRenderer as Record<string, unknown> | undefined;
            if (!twoRow) continue;
            const nav = twoRow.navigationEndpoint as Record<string, unknown> | undefined;
            const browseEp = nav?.browseEndpoint as Record<string, unknown> | undefined;
            const browseId = typeof browseEp?.browseId === 'string' ? browseEp.browseId : '';

            if (browseId.startsWith('UC') && /^UC[a-zA-Z0-9_-]{10,}$/.test(browseId)) {
              if (browseId !== activeChannelId && !seenRelatedIds.has(browseId)) {
                const name = stripTopicSuffix(extractText(twoRow.title));
                const thumb = cleanArtistAvatarUrl(pickLargestThumbnail(twoRow.thumbnailRenderer));
                const sub = extractText(twoRow.subtitle).trim();
                if (name) {
                  seenRelatedIds.add(browseId);
                  relatedArtists.push({
                    id: browseId,
                    name,
                    thumbnail: thumb,
                    ...(sub ? { subscriberText: sub } : {}),
                  });
                }
              }
              continue;
            }

            const pl = parseTwoRowPlaylist(twoRow);
            if (pl && !seenPlaylistIds.has(pl.id)) {
              seenPlaylistIds.add(pl.id);
              const isAlbum =
                pl.id.startsWith('MPREb_') ||
                pl.id.startsWith('OLAK5uy_') ||
                shelfTitle.includes('album') ||
                shelfTitle.includes('single');
              if (isAlbum) {
                albums.push(pl);
              } else {
                playlists.push(pl);
              }
            }
          }
        }

        return pageSongsBrowseId;
      };

      // Extract & merge NewPipe /channel/:id text/streams first (defer avatarUrl/bannerUrl until after YTMusic artist portrait extraction)
      const npCh = npChannelData.status === 'fulfilled' ? npChannelData.value : null;
      if (npCh?.data) {
        if (npCh.source === 'configured_newpipe') sourceLabel = 'newpipe';
        if (npCh.data.name && (!resolvedName || resolvedName === cleanName)) {
          resolvedName = stripTopicSuffix(npCh.data.name) || npCh.data.name;
        }
        if (npCh.data.description && !description) {
          description = npCh.data.description;
        }
        if (!subscriberText && typeof npCh.data.subscriberCount === 'number' && npCh.data.subscriberCount > 0) {
          subscriberText = `${new Intl.NumberFormat('en', { notation: 'compact' }).format(npCh.data.subscriberCount)} subscribers`;
        }
        for (const s of npCh.data.relatedStreams || []) {
          if (s.type && s.type !== 'stream') continue;
          const m = s.url?.match(/(?:v=|\/watch\?v=)([a-zA-Z0-9_-]{11})/);
          const id = m?.[1];
          if (!id || !VIDEO_ID_RE.test(id)) continue;
          const dur = Number(s.duration || 0);
          pushTrack({
            id,
            title: s.title?.trim() || 'Untitled Track',
            artist: stripTopicSuffix(s.uploaderName) || stripTopicSuffix(resolvedName) || 'Artist',
            durationSeconds: dur,
            durationLabel: formatSeconds(dur),
            thumbnail: upgradeThumbnailUrl(s.thumbnail || '', id),
            source: 'newpipe',
          });
        }
      }

      // Extract from YouTube Music artist browse payload (canonical artist portrait & carousels)
      let songsBrowseId = '';
      const ytmPage = ytmBrowseData.status === 'fulfilled' ? ytmBrowseData.value : null;
      if (ytmPage) {
        songsBrowseId = extractYtmArtistPage(ytmPage, channelId);
      }

      // Topic-channel recovery: if caller passed a Topic/non-YTMusic UC channel ID lacking carousels,
      // resolve official artist channel via YTMusic search or scored Piped channel search and refresh its header & shelves.
      const isTopicChannel = /\s*[-–—]\s*Topic$/i.test(npCh?.data?.name || '');
      if (
        resolvedName &&
        (isTopicChannel || (albums.length === 0 && playlists.length === 0 && relatedArtists.length === 0))
      ) {
        try {
          const ytmArtists = await searchYtmArtistsSafe(resolvedName);
          const ytmBest = pickBestYtmArtist(ytmArtists, resolvedName);
          let recoveredId = ytmBest?.id && ytmBest.id !== channelId ? ytmBest.id : '';
          let recoveredName = ytmBest?.name ? stripTopicSuffix(ytmBest.name) : '';
          let recoveredThumb = ytmBest?.thumbnail ? cleanArtistAvatarUrl(ytmBest.thumbnail) : '';
          let recoveredSub = ytmBest?.subscriberText || '';

          if (!recoveredId) {
            const npRecovered = await lookupOfficialPipedChannel(resolvedName);
            if (npRecovered && npRecovered.id !== channelId) {
              recoveredId = npRecovered.id;
              recoveredName = stripTopicSuffix(npRecovered.name) || recoveredName;
              recoveredThumb = npRecovered.thumbnail ? cleanArtistAvatarUrl(npRecovered.thumbnail) : recoveredThumb;
              if (typeof npRecovered.subscribers === 'number' && npRecovered.subscribers > 0) {
                recoveredSub = `${new Intl.NumberFormat('en', { notation: 'compact' }).format(npRecovered.subscribers)} subscribers`;
              }
            }
          }

          if (recoveredId) {
            channelId = recoveredId;
            if (recoveredName) resolvedName = recoveredName;
            if (recoveredThumb) {
              thumbnail = recoveredThumb;
              bannerUrl = '';
            }
            if (recoveredSub) subscriberText = recoveredSub;
            const officialPage = await fetchYtMusicBrowse(channelId).catch(() => null);
            if (officialPage) {
              const officialSongsBrowseId = extractYtmArtistPage(officialPage, channelId);
              if (!songsBrowseId && officialSongsBrowseId) {
                songsBrowseId = officialSongsBrowseId;
              }
            }
          }
        } catch {
          // ignore
        }
      }

      // Fall back to Piped channel avatarUrl/bannerUrl ONLY when YouTube Music provided none
      if (npCh?.data) {
        if (!thumbnail && npCh.data.avatarUrl) {
          thumbnail = cleanArtistAvatarUrl(npCh.data.avatarUrl);
        }
        if (!bannerUrl && npCh.data.bannerUrl) {
          bannerUrl = upgradeThumbnailUrl(npCh.data.bannerUrl);
        }
      }

      // Expand full Top Songs shelf if artist has a "See all" songs browse endpoint
      // or if top overview songs omitted track durations
      const hasMissingDurations = topTracks.some((t) => !t.durationSeconds || t.durationSeconds <= 0);
      if (songsBrowseId && (topTracks.length < 20 || hasMissingDurations)) {
        const songsPage = await fetchYtMusicBrowse(songsBrowseId).catch(() => null);
        if (songsPage) {
          for (const lr of collectNodesByKey(songsPage, 'musicResponsiveListItemRenderer')) {
            const parsed = parseResponsiveTrack(lr);
            if (parsed) {
              if (parsed.artist === 'Unknown Artist' && resolvedName) {
                parsed.artist = stripTopicSuffix(resolvedName) || parsed.artist;
              }
              if (parsed.isAudio === undefined) parsed.isAudio = true;
              pushTrack(parsed);
            }
          }
        }
      }

      // 3. Fallback search for artist tracks if still sparse (e.g. only artist name passed and channel unavailable)
      if (topTracks.length < 10 && resolvedName) {
        try {
          const songSearch = await fetchYtMusicSearch(resolvedName, 'songs');
          for (const t of songSearch.tracks) {
            pushTrack(t);
          }
          if (albums.length === 0 && playlists.length === 0 && songSearch.playlists.length > 0) {
            for (const pl of songSearch.playlists) {
              if (!seenPlaylistIds.has(pl.id)) {
                seenPlaylistIds.add(pl.id);
                playlists.push(pl);
              }
            }
          }
        } catch {
          // ignore
        }
      }

      // 3b. Hydrate any remaining tracks that still lack durationSeconds via YouTube Music /next & NewPipe /streams
      const tracksMissingDuration = topTracks.filter((t) => !t.durationSeconds || t.durationSeconds <= 0);
      if (tracksMissingDuration.length > 0) {
        await Promise.allSettled(
          tracksMissingDuration.slice(0, 12).map(async (track) => {
            try {
              const nextResp = await fetch('https://music.youtube.com/youtubei/v1/next?prettyPrint=false', {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json',
                  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
                  Origin: 'https://music.youtube.com',
                  Referer: 'https://music.youtube.com/',
                  'X-Origin': 'https://music.youtube.com',
                },
                body: JSON.stringify({
                  context: {
                    client: {
                      clientName: 'WEB_REMIX',
                      clientVersion: '1.20241120.01.00',
                      hl: 'en',
                      gl: 'US',
                    },
                  },
                  videoId: track.id,
                }),
                signal: AbortSignal.timeout(3500),
              });
              if (nextResp.ok) {
                const nextJson = (await nextResp.json()) as Record<string, unknown>;
                const panels = collectNodesByKey(nextJson, 'playlistPanelVideoRenderer');
                const matched = panels.find((p) => p.videoId === track.id) || panels[0];
                if (matched) {
                  const durText = extractText(matched.lengthText).trim();
                  const sec = parseDurationToSeconds(durText);
                  if (sec > 0) {
                    track.durationSeconds = sec;
                    track.durationLabel = durText || formatSeconds(sec);
                    return;
                  }
                }
              }
            } catch {
              // fallback to NewPipe stream metadata
            }

            for (const node of orderedNodes.slice(0, 2)) {
              try {
                const stResp = await fetch(
                  `${node.url}/streams/${encodeURIComponent(track.id)}${keyQuery}`,
                  {
                    headers: node.withKey ? newpipeHeaders : { Accept: 'application/json' },
                    signal: AbortSignal.timeout(3000),
                  }
                );
                if (!stResp.ok) continue;
                const stJson = (await stResp.json()) as { duration?: number };
                const dur = Number(stJson.duration || 0);
                if (dur > 0) {
                  track.durationSeconds = dur;
                  track.durationLabel = formatSeconds(dur);
                  return;
                }
              } catch {
                // try next node
              }
            }
          })
        );
      }

      const finalArtistName =
        (resolvedName || cleanName || 'Artist').replace(/\s*-\s*Topic$/i, '').trim() ||
        cleanName ||
        'Artist';

      const portraitKey = extractPrimaryLookupArtist(finalArtistName).toLowerCase();
      const hasAuthoritativeAvatar = Boolean(thumbnail);

      if (hasAuthoritativeAvatar && portraitKey) {
        setArtistAvatarCache(portraitKey, cleanArtistAvatarUrl(thumbnail));
      }
      if (!thumbnail && topTracks[0]?.thumbnail) {
        thumbnail = topTracks[0].thumbnail;
      }

      res.json({
        id: channelId || cleanName,
        name: finalArtistName,
        thumbnail,
        bannerUrl: bannerUrl || thumbnail,
        description,
        subscriberText,
        topTracks: prioritizeAudioTracks(topTracks).slice(0, 30),
        albums: albums.slice(0, 20),
        playlists: playlists.slice(0, 20),
        relatedArtists: relatedArtists.slice(0, 12),
        source: sourceLabel,
      });
    } catch (err) {
      res.status(502).json({
        error: err instanceof Error ? err.message : 'Unable to fetch artist details',
      });
    }
  });

  app.get('/api/newpipe/resolve-audio/:videoId', async (req, res) => {
    const videoId = req.params.videoId?.trim() || '';
    if (!VIDEO_ID_RE.test(videoId)) {
      return res.status(400).json({ error: 'Invalid video ID' });
    }
    const title = typeof req.query.title === 'string' ? req.query.title : undefined;
    const artist = typeof req.query.artist === 'string' ? req.query.artist : undefined;
    const isAudioRaw = typeof req.query.isAudio === 'string' ? req.query.isAudio : undefined;
    const isAudio = isAudioRaw === 'true' || isAudioRaw === '1' ? true : isAudioRaw === 'false' || isAudioRaw === '0' ? false : undefined;
    const resolvedId = await resolveOfficialAudioId(videoId, title, artist, isAudio);
    res.json({ videoId, resolvedId, converted: resolvedId !== videoId });
  });

  app.get('/api/newpipe/streams/:videoId', async (req, res) => {
    const rawVideoId = req.params.videoId?.trim() || '';
    const preset = typeof req.query.preset === 'string' ? req.query.preset : 'auto';
    const quality = normalizeStreamQuality(req.query.quality);
    const forceFallback = req.query.fallback === '1' || req.query.fallback === 'true';
    const title = typeof req.query.title === 'string' ? req.query.title : undefined;
    const artist = typeof req.query.artist === 'string' ? req.query.artist : undefined;
    const isAudioRaw = typeof req.query.isAudio === 'string' ? req.query.isAudio : undefined;
    const isAudio = isAudioRaw === 'true' || isAudioRaw === '1' ? true : isAudioRaw === 'false' || isAudioRaw === '0' ? false : undefined;
    if (!VIDEO_ID_RE.test(rawVideoId)) {
      return res.status(400).json({ error: 'Invalid video ID' });
    }
    const videoId = await resolveOfficialAudioId(rawVideoId, title, artist, isAudio);
    const info = await resolveNewpipeStream(videoId, preset, forceFallback, quality);
    res.json({
      videoId: info.videoId,
      title: info.title,
      uploader: info.uploader,
      durationSeconds: info.durationSeconds,
      thumbnail: info.thumbnail,
      mimeType: info.mimeType,
      bitrate: info.bitrate,
      playbackMode: info.playbackMode,
      provider: info.provider,
      streamProxyUrl: info.audioUrl
        ? `/api/newpipe/stream-audio/${videoId}?preset=${encodeURIComponent(preset)}&quality=${encodeURIComponent(quality)}${forceFallback ? '&fallback=1' : ''}`
        : null,
    });
  });

  app.get('/api/newpipe/prewarm/:videoId', (req, res) => {
    const videoId = req.params.videoId?.trim() || '';
    const preset = typeof req.query.preset === 'string' ? req.query.preset : 'auto';
    const quality = normalizeStreamQuality(req.query.quality);
    if (!VIDEO_ID_RE.test(videoId)) {
      return res.status(400).json({ error: 'Invalid video ID' });
    }
    void resolveNewpipeStream(videoId, preset, false, quality).catch(() => {});
    return res.status(204).end();
  });

  app.get('/api/newpipe/stream-audio/:videoId', async (req, res) => {
    const rawVideoId = req.params.videoId?.trim() || '';
    const preset = typeof req.query.preset === 'string' ? req.query.preset : 'auto';
    const quality = normalizeStreamQuality(req.query.quality);
    const forceFallback = req.query.fallback === '1' || req.query.fallback === 'true';
    const isDownloadMode = req.query.download === '1';
    const title = typeof req.query.title === 'string' ? req.query.title : undefined;
    const artist = typeof req.query.artist === 'string' ? req.query.artist : undefined;
    const isAudioRaw = typeof req.query.isAudio === 'string' ? req.query.isAudio : undefined;
    const isAudio = isAudioRaw === 'true' || isAudioRaw === '1' ? true : isAudioRaw === 'false' || isAudioRaw === '0' ? false : undefined;
    if (!VIDEO_ID_RE.test(rawVideoId)) {
      return res.status(400).json({ error: 'Invalid video ID' });
    }
    const videoId = await resolveOfficialAudioId(rawVideoId, title, artist, isAudio);
    req.socket?.setNoDelay(true);

    const serveBufferedAudio = (buf: Buffer, mimeType: string) => {
      const total = buf.byteLength;
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Private-Network', 'true');
      res.setHeader('Access-Control-Expose-Headers', 'Content-Length, Content-Range, Accept-Ranges');
      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('Content-Type', mimeType);

      const rangeHdr = typeof req.headers.range === 'string' ? req.headers.range.trim() : '';
      const rangeMatch = rangeHdr.match(/^bytes=(\d+)-(\d*)$/i);
      const BUF_WINDOW_BYTES = 131_072; // 128 KB progressive slice to prevent upfront burst downloads
      if (rangeMatch) {
        const start = Number(rangeMatch[1]);
        const rawEnd = rangeMatch[2] ? Math.min(Number(rangeMatch[2]), total - 1) : total - 1;
        const end =
          !isDownloadMode && rawEnd - start + 1 > BUF_WINDOW_BYTES
            ? Math.min(start + BUF_WINDOW_BYTES - 1, total - 1)
            : rawEnd;
        if (!Number.isFinite(start) || !Number.isFinite(end) || start >= total || end < start) {
          res.status(416);
          res.setHeader('Content-Range', `bytes */${total}`);
          return res.end();
        }
        const slice = buf.subarray(start, end + 1);
        res.status(206);
        res.setHeader('Content-Length', String(slice.byteLength));
        res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`);
        return res.end(slice);
      }

      if (!isDownloadMode && total > BUF_WINDOW_BYTES) {
        const end = BUF_WINDOW_BYTES - 1;
        const slice = buf.subarray(0, end + 1);
        res.status(206);
        res.setHeader('Content-Length', String(slice.byteLength));
        res.setHeader('Content-Range', `bytes 0-${end}/${total}`);
        return res.end(slice);
      }

      res.status(200);
      res.setHeader('Content-Length', String(total));
      return res.end(buf);
    };

    const cachedBufEarly = getCachedServerAudioBuffer(videoId);
    if (cachedBufEarly) {
      return serveBufferedAudio(cachedBufEarly.buffer, cachedBufEarly.mimeType);
    }

    let info = await resolveNewpipeStream(videoId, preset, forceFallback, quality);
    if (!info.audioUrl) {
      if (!isDownloadMode) {
        const ytdlpUrl = await resolveViaServerYtdlp(videoId, false, quality);
        if (ytdlpUrl?.audioUrl && !ytdlpUrl.audioUrl.startsWith('buffer://')) {
          info = ytdlpUrl;
        }
      }
      if (!info.audioUrl) {
        const ytdlpFallback = await resolveViaServerYtdlp(videoId, true, quality);
        if (ytdlpFallback?.audioUrl?.startsWith('buffer://')) {
          const bufEntry = getCachedServerAudioBuffer(videoId);
          if (bufEntry) return serveBufferedAudio(bufEntry.buffer, bufEntry.mimeType);
        }
        return res.status(424).json({
          code: 'STREAM_REQUIRES_NEWPIPE_INSTANCE',
          message: 'Direct raw audio extraction was blocked by upstream YouTube from this server IP.',
        });
      }
    }

    if (info.audioUrl.startsWith('buffer://')) {
      let cachedBuf = getCachedServerAudioBuffer(videoId);
      if (!cachedBuf) {
        await resolveViaServerYtdlp(videoId, true, quality);
        cachedBuf = getCachedServerAudioBuffer(videoId);
      }
      if (cachedBuf) {
        return serveBufferedAudio(cachedBuf.buffer, cachedBuf.mimeType);
      }
      return res.status(502).json({ error: 'Buffered audio stream unavailable' });
    }

    let candidatesToTry: ResolvedStreamCandidate[] =
      info.candidates && info.candidates.length > 0
        ? info.candidates
        : [{ url: info.audioUrl, mimeType: info.mimeType, bitrate: info.bitrate }];

    try {
      let clientClosed = false;
      const reqAbortController = new AbortController();
      res.on('close', () => {
        if (!res.writableEnded) {
          clientClosed = true;
          reqAbortController.abort();
        }
      });

      const writeChunkWithBackpressure = async (chunk: Buffer): Promise<boolean> => {
        if (clientClosed || res.writableEnded) return false;
        const ok = res.write(chunk);
        if (!ok && !clientClosed && !res.writableEnded) {
          await new Promise<void>((resolve) => {
            const onDrain = () => {
              res.off('close', onClose);
              resolve();
            };
            const onClose = () => {
              res.off('drain', onDrain);
              resolve();
            };
            res.once('drain', onDrain);
            res.once('close', onClose);
          });
        }
        return !clientClosed && !res.writableEnded;
      };

      const parseTotalFromContentRange = (headerVal: string | null): { start: number; end: number; total: number } | null => {
        if (!headerVal) return null;
        const m = headerVal.trim().match(/^bytes\s+(\d+)-(\d+)\/(\d+)$/i);
        if (!m) return null;
        const start = Number(m[1]);
        const end = Number(m[2]);
        const total = Number(m[3]);
        if (!Number.isFinite(start) || !Number.isFinite(end) || !Number.isFinite(total) || total <= 0 || end < start) {
          return null;
        }
        return { start, end, total };
      };

      const fetchCandidateChunk = async (
        candidate: ResolvedStreamCandidate,
        start: number,
        end: number,
        timeoutMs = 8500
      ): Promise<{ status: number; contentLengthHeader: string | null; contentType: string; buf: Buffer; rangeMeta: { start: number; end: number; total: number } | null } | null> => {
        const resp = await fetch(candidate.url, {
          headers: {
            'User-Agent': candidate.userAgent || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
            Range: `bytes=${start}-${end}`,
          },
          signal: AbortSignal.any([reqAbortController.signal, AbortSignal.timeout(timeoutMs)]),
        });
        if (!resp.ok && resp.status !== 206) {
          await resp.body?.cancel().catch(() => {});
          return null;
        }
        const rawCt = resp.headers.get('content-type') || '';
        const ct = rawCt.toLowerCase();
        if (ct.includes('text/html') || ct.includes('application/json') || ct.includes('text/plain')) {
          await resp.body?.cancel().catch(() => {});
          return null;
        }
        if (resp.status === 200 && start > 0) {
          await resp.body?.cancel().catch(() => {});
          return null;
        }
        const rangeMeta =
          resp.status === 206 ? parseTotalFromContentRange(resp.headers.get('content-range')) : null;
        const maxBytes =
          resp.status === 206
            ? Math.max(1, end - start + 1)
            : isDownloadMode
              ? 16 * 1024 * 1024
              : 10 * 1024 * 1024;
        const buf = await readResponseBytesCapped(resp, maxBytes);
        if (buf.byteLength === 0) return null;
        return {
          status: resp.status,
          contentLengthHeader: resp.status === 200 ? String(buf.byteLength) : resp.headers.get('content-length'),
          contentType: rawCt || candidate.mimeType || 'audio/mp4',
          buf,
          rangeMeta,
        };
      };

      const streamBoundedChunks = async (
        reqStart: number,
        reqEnd: number | null,
        isPartialResponse: boolean
      ) => {
        const PROBE_BYTES = 131_072;
        const CHUNK_BYTES = isDownloadMode ? 262_144 : 131_072;
        const STREAM_WINDOW_BYTES = 131_072;
        const firstEnd = reqEnd !== null ? Math.min(reqStart + PROBE_BYTES - 1, reqEnd) : reqStart + PROBE_BYTES - 1;

        let activeIdx = -1;
        let firstChunk: {
          status: number;
          contentLengthHeader: string | null;
          contentType: string;
          buf: Buffer;
          rangeMeta: { start: number; end: number; total: number } | null;
        } | null = null;

        // 0. Zero-network RAM segment cache check
        const cachedSeg = getCachedServerRemoteRange(
          videoId,
          reqStart,
          isDownloadMode ? 524_288 : STREAM_WINDOW_BYTES
        );
        if (cachedSeg && cachedSeg.slice.byteLength > 0 && cachedSeg.total) {
          activeIdx = 0;
          const cap = reqEnd !== null ? Math.min(reqEnd - reqStart + 1, cachedSeg.slice.byteLength) : cachedSeg.slice.byteLength;
          const sliced = cachedSeg.slice.subarray(0, cap);
          firstChunk = {
            status: 206,
            contentLengthHeader: String(cachedSeg.total),
            contentType: cachedSeg.mimeType || 'audio/mp4',
            buf: sliced,
            rangeMeta: {
              start: reqStart,
              end: reqStart + sliced.byteLength - 1,
              total: cachedSeg.total,
            },
          };
        }

        // 1. Zero-wait fast path: reuse the initial 16 KB slice captured during probing
        if (!firstChunk && reqStart === 0 && info.initialSlice && info.initialSlice.buf.byteLength > 0 && info.initialSlice.total) {
          const matchedIdx = candidatesToTry.findIndex((c) => c.url === info.audioUrl);
          activeIdx = matchedIdx >= 0 ? matchedIdx : 0;
          const cap = reqEnd !== null ? Math.min(reqEnd + 1, info.initialSlice.buf.byteLength) : info.initialSlice.buf.byteLength;
          const sliced = info.initialSlice.buf.subarray(0, cap);
          cacheServerRemoteChunk(
            videoId,
            info.initialSlice.total,
            info.initialSlice.contentType || 'audio/mp4',
            0,
            sliced
          );
          firstChunk = {
            status: 206,
            contentLengthHeader: String(info.initialSlice.total),
            contentType: info.initialSlice.contentType || candidatesToTry[activeIdx].mimeType || 'audio/mp4',
            buf: sliced,
            rangeMeta: {
              start: 0,
              end: sliced.byteLength - 1,
              total: info.initialSlice.total,
            },
          };
        }

        if (!firstChunk) {
          if (!isDownloadMode) {
            const pacerSignal = AbortSignal.any([reqAbortController.signal, AbortSignal.timeout(3000)]);
            await paceServerStreamUpstream(
              videoId,
              reqStart,
              null,
              firstEnd - reqStart + 1,
              pacerSignal
            );
            if (clientClosed || res.writableEnded) return true;
          }
          for (let i = 0; i < candidatesToTry.length; i++) {
            try {
              const resProbe = await fetchCandidateChunk(candidatesToTry[i], reqStart, firstEnd, 7500);
              if (resProbe) {
                activeIdx = i;
                firstChunk = resProbe;
                if (!isDownloadMode && resProbe.rangeMeta) {
                  cacheServerRemoteChunk(
                    videoId,
                    resProbe.rangeMeta.total,
                    resProbe.contentType,
                    reqStart,
                    resProbe.buf
                  );
                }
                break;
              }
            } catch {
              // try next candidate
            }
          }
        }

        if (!firstChunk || activeIdx < 0) {
          return false;
        }

        const matchedCandidate = candidatesToTry[activeIdx];
        const contentType = firstChunk.contentType || matchedCandidate.mimeType || 'audio/mp4';

        if (firstChunk.rangeMeta && firstChunk.rangeMeta.start === reqStart) {
          const total = firstChunk.rangeMeta.total;
          const rawEnd = reqEnd !== null ? Math.min(reqEnd, total - 1) : total - 1;
          const finalEnd =
            !isDownloadMode && rawEnd - reqStart + 1 > STREAM_WINDOW_BYTES
              ? Math.min(reqStart + STREAM_WINDOW_BYTES - 1, total - 1)
              : rawEnd;
          if (reqStart >= total || finalEnd < reqStart) {
            res.status(416);
            res.setHeader('Content-Range', `bytes */${total}`);
            res.end();
            return true;
          }

          const sendPartial = isPartialResponse || finalEnd < total - 1;
          res.status(sendPartial ? 206 : 200);
          res.setHeader('Access-Control-Allow-Origin', '*');
          res.setHeader('Access-Control-Allow-Private-Network', 'true');
          res.setHeader('Access-Control-Expose-Headers', 'Content-Length, Content-Range, Accept-Ranges');
          res.setHeader('Content-Type', contentType);
          res.setHeader('Accept-Ranges', 'bytes');
          const totalToSend = finalEnd - reqStart + 1;
          res.setHeader('Content-Length', String(totalToSend));
          if (sendPartial) {
            res.setHeader('Content-Range', `bytes ${reqStart}-${finalEnd}/${total}`);
          }
          res.flushHeaders?.();

          const initialSlice =
            firstChunk.buf.byteLength > totalToSend
              ? firstChunk.buf.subarray(0, totalToSend)
              : firstChunk.buf;
          const wroteFirst = await writeChunkWithBackpressure(initialSlice);
          if (!wroteFirst) {
            if (!res.writableEnded) res.end();
            return true;
          }

          const shouldRamCache =
            reqStart === 0 &&
            finalEnd === total - 1 &&
            total <= 55 * 1024 * 1024;
          const ramParts: Buffer[] | null = shouldRamCache ? [initialSlice] : null;

          const startOffset = reqStart + initialSlice.byteLength;
          if (startOffset <= finalEnd && !clientClosed) {
            const windows: Array<{ s: number; e: number }> = [];
            for (let off = startOffset; off <= finalEnd; off += CHUNK_BYTES) {
              windows.push({ s: off, e: Math.min(off + CHUNK_BYTES - 1, finalEnd) });
            }

            const CONCURRENCY = isDownloadMode ? 2 : 1;
            const fetchedByIdx = new Map<number, Buffer | null>();
            let nextDispatch = 0;
            let nextFlush = 0;
            let aborted = false;

            const fetchOneWindow = async (s: number, e: number): Promise<Buffer | null> => {
              const segHit = getCachedServerRemoteRange(videoId, s, e - s + 1);
              if (segHit && segHit.slice.byteLength === e - s + 1) {
                return segHit.slice;
              }
              const order = [
                candidatesToTry[activeIdx],
                candidatesToTry[activeIdx],
                ...candidatesToTry.filter((_, idx) => idx !== activeIdx),
              ];
              for (const cand of order) {
                if (clientClosed || aborted) return null;
                try {
                  const fetched = await fetchCandidateChunk(cand, s, e, 4500);
                  if (fetched && fetched.buf.byteLength > 0) {
                    const expectedLen = e - s + 1;
                    const outBuf =
                      fetched.buf.byteLength > expectedLen
                        ? fetched.buf.subarray(0, expectedLen)
                        : fetched.buf;
                    if (!isDownloadMode) {
                      cacheServerRemoteChunk(
                        videoId,
                        fetched.rangeMeta?.total ?? total,
                        fetched.contentType || contentType,
                        s,
                        outBuf
                      );
                    }
                    return outBuf;
                  }
                } catch {
                  // retry / failover
                }
              }
              return null;
            };

            const pumpQueue = async () => {
              const inFlight = new Set<Promise<void>>();
              while ((nextDispatch < windows.length || inFlight.size > 0) && !clientClosed && !aborted) {
                while (inFlight.size < CONCURRENCY && nextDispatch < windows.length && !clientClosed && !aborted) {
                  const idx = nextDispatch++;
                  const win = windows[idx];
                  const p = fetchOneWindow(win.s, win.e)
                    .then((buf) => {
                      fetchedByIdx.set(idx, buf);
                    })
                    .finally(() => {
                      inFlight.delete(p);
                    });
                  inFlight.add(p);
                }

                while (fetchedByIdx.has(nextFlush)) {
                  const chunkBuf = fetchedByIdx.get(nextFlush) ?? null;
                  fetchedByIdx.delete(nextFlush);
                  nextFlush++;
                  if (!chunkBuf || chunkBuf.byteLength === 0) {
                    aborted = true;
                    break;
                  }
                  if (ramParts) ramParts.push(chunkBuf);
                  const wrote = await writeChunkWithBackpressure(chunkBuf);
                  if (!wrote) {
                    aborted = true;
                    break;
                  }
                }

                if (inFlight.size > 0 && !fetchedByIdx.has(nextFlush) && !clientClosed && !aborted) {
                  await Promise.race(inFlight);
                }
              }

              while (fetchedByIdx.has(nextFlush) && !clientClosed && !aborted) {
                const chunkBuf = fetchedByIdx.get(nextFlush) ?? null;
                fetchedByIdx.delete(nextFlush);
                nextFlush++;
                if (!chunkBuf || chunkBuf.byteLength === 0) break;
                if (ramParts) ramParts.push(chunkBuf);
                const wrote = await writeChunkWithBackpressure(chunkBuf);
                if (!wrote) break;
              }
            };

            await pumpQueue();

            if (ramParts && !aborted && !clientClosed && nextFlush === windows.length) {
              const combined = Buffer.concat(ramParts);
              if (combined.byteLength === total) {
                cacheServerAudioBuffer(videoId, combined, contentType);
              }
            }
          }

          if (!res.writableEnded) res.end();
          return true;
        }

        // Upstream ignored Range and returned 200 OK full body from byte 0
        if (reqStart === 0) {
          if (
            firstChunk.buf.byteLength >= 16384 &&
            firstChunk.buf.subarray(4, 8).toString('ascii') === 'ftyp' &&
            !hasMp4VideoTrackBuffer(firstChunk.buf)
          ) {
            cacheServerAudioBuffer(videoId, firstChunk.buf, contentType);
          }
          res.status(isPartialResponse ? 200 : firstChunk.status);
          res.setHeader('Access-Control-Allow-Origin', '*');
          res.setHeader('Access-Control-Allow-Private-Network', 'true');
          res.setHeader('Access-Control-Expose-Headers', 'Content-Length, Content-Range, Accept-Ranges');
          res.setHeader('Content-Type', contentType);
          res.setHeader('Accept-Ranges', 'bytes');
          res.setHeader('Content-Length', String(firstChunk.buf.byteLength));
          res.flushHeaders?.();
          await writeChunkWithBackpressure(firstChunk.buf);
          if (!res.writableEnded) res.end();
          return true;
        }

        return false;
      };

      // If client sent explicit Range (e.g. browser <audio> sending Range: bytes=0- or seek Range)
      if (typeof req.headers.range === 'string') {
        const rangeMatch = req.headers.range.trim().match(/^bytes=(\d+)-(\d*)$/i);
        if (rangeMatch) {
          const reqStart = Number(rangeMatch[1]);
          const reqEnd = rangeMatch[2] ? Number(rangeMatch[2]) : null;
          if (Number.isFinite(reqStart) && (reqEnd === null || (Number.isFinite(reqEnd) && reqEnd >= reqStart))) {
            // Instant 0ms reply for small initial probes (e.g. bytes=0-1, bytes=0-16383)
            if (
              reqStart === 0 &&
              reqEnd !== null &&
              info.initialSlice &&
              info.initialSlice.total &&
              reqEnd < info.initialSlice.buf.byteLength
            ) {
              const total = info.initialSlice.total;
              const end = Math.min(reqEnd, total - 1);
              const slice = info.initialSlice.buf.subarray(0, end + 1);
              res.status(206);
              res.setHeader('Access-Control-Allow-Origin', '*');
              res.setHeader('Access-Control-Allow-Private-Network', 'true');
              res.setHeader('Access-Control-Expose-Headers', 'Content-Length, Content-Range, Accept-Ranges');
              res.setHeader('Content-Type', info.initialSlice.contentType || info.mimeType || 'audio/mp4');
              res.setHeader('Accept-Ranges', 'bytes');
              res.setHeader('Content-Length', String(slice.byteLength));
              res.setHeader('Content-Range', `bytes 0-${end}/${total}`);
              return res.end(slice);
            }

            // Route bounded / open-ended playback ranges through 128KB windows + seek-burst pacing + RAM cache
            const directProbeLimit = isDownloadMode ? 524_288 : 131_072;
            if (reqEnd !== null && reqEnd - reqStart <= directProbeLimit) {
              const cachedProbe = getCachedServerRemoteRange(videoId, reqStart, reqEnd - reqStart + 1);
              if (cachedProbe && cachedProbe.total && cachedProbe.slice.byteLength === reqEnd - reqStart + 1) {
                res.status(206);
                res.setHeader('Access-Control-Allow-Origin', '*');
                res.setHeader('Access-Control-Allow-Private-Network', 'true');
                res.setHeader('Access-Control-Expose-Headers', 'Content-Length, Content-Range, Accept-Ranges');
                res.setHeader('Content-Type', cachedProbe.mimeType);
                res.setHeader('Accept-Ranges', 'bytes');
                res.setHeader('Content-Range', `bytes ${reqStart}-${reqEnd}/${cachedProbe.total}`);
                res.setHeader('Content-Length', String(cachedProbe.slice.byteLength));
                return res.end(cachedProbe.slice);
              }
              if (!isDownloadMode) {
                const pacerSignal = AbortSignal.any([reqAbortController.signal, AbortSignal.timeout(3000)]);
                await paceServerStreamUpstream(videoId, reqStart, null, reqEnd - reqStart + 1, pacerSignal);
                if (clientClosed || res.writableEnded) return;
              }
              for (const candidate of candidatesToTry) {
                try {
                  const fetched = await fetchCandidateChunk(candidate, reqStart, reqEnd, 8500);
                  if (fetched) {
                    if (fetched.rangeMeta) {
                      cacheServerRemoteChunk(
                        videoId,
                        fetched.rangeMeta.total,
                        fetched.contentType,
                        reqStart,
                        fetched.buf
                      );
                    }
                    res.status(fetched.status);
                    res.setHeader('Access-Control-Allow-Origin', '*');
                    res.setHeader('Access-Control-Allow-Private-Network', 'true');
                    res.setHeader('Access-Control-Expose-Headers', 'Content-Length, Content-Range, Accept-Ranges');
                    res.setHeader('Content-Type', fetched.contentType);
                    res.setHeader('Accept-Ranges', 'bytes');
                    if (fetched.rangeMeta) {
                      res.setHeader(
                        'Content-Range',
                        `bytes ${fetched.rangeMeta.start}-${fetched.rangeMeta.end}/${fetched.rangeMeta.total}`
                      );
                      res.setHeader('Content-Length', String(fetched.buf.byteLength));
                    } else if (fetched.contentLengthHeader) {
                      res.setHeader('Content-Length', fetched.contentLengthHeader);
                    }
                    return res.end(fetched.buf);
                  }
                } catch {
                  // try next candidate
                }
              }
            } else {
              const served = await streamBoundedChunks(reqStart, reqEnd, true);
              if (served) return;
            }
          }
        }

        // Prefer URL-only yt-dlp streaming before falling back to full buffered download
        if (!isDownloadMode && info.provider !== 'yt-dlp_url') {
          const ytdlpUrl = await resolveViaServerYtdlp(videoId, false, quality);
          if (ytdlpUrl?.audioUrl && !ytdlpUrl.audioUrl.startsWith('buffer://')) {
            info = ytdlpUrl;
            candidatesToTry =
              ytdlpUrl.candidates && ytdlpUrl.candidates.length > 0
                ? ytdlpUrl.candidates
                : [{ url: ytdlpUrl.audioUrl, mimeType: ytdlpUrl.mimeType, bitrate: ytdlpUrl.bitrate }];
            const fbRangeMatch = req.headers.range.trim().match(/^bytes=(\d+)-(\d*)$/i);
            const fbStart = fbRangeMatch ? Number(fbRangeMatch[1]) : 0;
            const fbEnd = fbRangeMatch && fbRangeMatch[2] ? Number(fbRangeMatch[2]) : null;
            if (Number.isFinite(fbStart) && (fbEnd === null || (Number.isFinite(fbEnd) && fbEnd >= fbStart))) {
              const servedUrl = await streamBoundedChunks(fbStart, fbEnd, true);
              if (servedUrl) return;
            }
          }
        }
        const ytdlpFallback = await resolveViaServerYtdlp(videoId, true, quality);
        if (ytdlpFallback?.audioUrl?.startsWith('buffer://')) {
          const bufEntry = getCachedServerAudioBuffer(videoId);
          if (bufEntry) return serveBufferedAudio(bufEntry.buffer, bufEntry.mimeType);
        }
        return res.status(502).json({ error: 'Upstream audio stream unavailable' });
      }

      // Full-track download without Range header: stream in parallel 512 KB chunks and cache into RAM
      const servedFull = await streamBoundedChunks(0, null, false);
      if (servedFull) return;

      if (!isDownloadMode && info.provider !== 'yt-dlp_url') {
        const ytdlpUrl = await resolveViaServerYtdlp(videoId, false, quality);
        if (ytdlpUrl?.audioUrl && !ytdlpUrl.audioUrl.startsWith('buffer://')) {
          info = ytdlpUrl;
          candidatesToTry =
            ytdlpUrl.candidates && ytdlpUrl.candidates.length > 0
              ? ytdlpUrl.candidates
              : [{ url: ytdlpUrl.audioUrl, mimeType: ytdlpUrl.mimeType, bitrate: ytdlpUrl.bitrate }];
          const servedUrl = await streamBoundedChunks(0, null, false);
          if (servedUrl) return;
        }
      }
      const ytdlpFallback = await resolveViaServerYtdlp(videoId, true, quality);
      if (ytdlpFallback?.audioUrl?.startsWith('buffer://')) {
        const bufEntry = getCachedServerAudioBuffer(videoId);
        if (bufEntry) return serveBufferedAudio(bufEntry.buffer, bufEntry.mimeType);
      }
      return res.status(502).json({ error: 'Upstream audio stream unavailable' });
    } catch (err) {
      if (!res.headersSent) {
        res.status(502).json({ error: err instanceof Error ? err.message : 'Audio stream proxy failed' });
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  });

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      const indexFile = path.join(distDir, 'index.html');
      if (fs.existsSync(indexFile)) {
        res.sendFile(indexFile);
      } else {
        res.status(404).send('Build output not found');
      }
    });
  }

  const port = Number(process.env.PORT) || 3000;
  app.listen(port, '0.0.0.0', () => {
    console.log(`Luna Music server listening on http://0.0.0.0:${port}`);
  });
}

createApp();
