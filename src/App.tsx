import { AlertCircle, ChevronLeft, ChevronRight, Minus, Square, X } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { evictArtistAvatarCache } from './components/ArtistAvatar';
import { FullPlayer } from './components/FullPlayer';
import { PlayerBar } from './components/PlayerBar';
import { QueueDrawer } from './components/QueueDrawer';
import { SearchOverlay } from './components/SearchOverlay';
import { SidebarSlider } from './components/SidebarSlider';
import { WelcomeNameModal } from './components/WelcomeNameModal';
import { HomePage } from './components/pages/HomePage';
import { ArtistPage } from './components/pages/ArtistPage';
import { DownloadsPage } from './components/pages/DownloadsPage';
import { LibraryPage } from './components/pages/LibraryPage';
import { LikedPage } from './components/pages/LikedPage';
import { PlaylistsPage } from './components/pages/PlaylistsPage';
import { SettingsPage, type SettingsSectionId } from './components/pages/SettingsPage';
import { UpdateBanner } from './components/UpdateBanner';
import { useAudioPlayer } from './hooks/useAudioPlayer';
import {
  cacheTrackArtistImage,
  cacheTrackArtwork,
  downloadAndCacheTrackAudio,
  getCachedAssetsForTracks,
  getTrackArtworkCandidates,
  getVaultStats,
  isTauriRuntime,
  listCachedAudioTracks,
  loadCachedTrackLyrics,
  loadEncryptedState,
  purgeAllEncryptedCache,
  removeTrackArtistImageOnly,
  removeTrackAudioOnly,
  removeTrackArtworkOnly,
  removeTrackCacheAssets,
  removeTrackLyricsOnly,
  saveCachedTrackLyrics,
  saveEncryptedState,
  saveTrackMetadataToCache,
  setEffectiveOfflineState,
  verifyVaultRoundtrip,
  type CachedAudioEntryInfo,
  type TrackAssetCacheFlags,
} from './lib/vaultBridge';
import {
  closeAppWindow,
  minimizeAppWindow,
  toggleMaximizeAppWindow,
} from './lib/windowControls';
import {
  checkForAppUpdate,
  downloadAndInstallAppUpdate,
  getCurrentAppVersion,
  type AppUpdateInfo,
  type UpdateDownloadProgress,
} from './lib/updater';

import {
  getApiStatus,
  getArtistDetails,
  getHomeFeed,
  getPersonalizedTopTracks,
  getPlaylistDetails,
  getSuggestedQueueForTrack,
  parseYouTubePlaylistId,
  prefetchLyricsForTrack,
} from './lib/apiClient';
import { cleanArtistLookupName, stripTopicSuffix, upgradeThumbnailUrl } from './utils/format';
import {
  getTransitionKey,
  loadPlaylistMixStore,
  loadTrackMixMetaStore,
  resolveMixTransition,
  savePlaylistMixStore,
  saveTrackMixMetaStore,
  type PlaylistMixConfig,
  type PlaylistMixStore,
  type TrackMixMeta,
  type TrackMixMetaStore,
} from './utils/mixEngine';
import {
  isTrackAudioCached,
  isTrackFullyDownloaded,
  type ApiStatus,
  type AppSettings,
  type ArtistDetails,
  type LikedTrackEntry,
  type PageId,
  type PlaylistRow,
  type PlaylistSummary,
  type StreamHistoryStat,
  type SubscribedArtist,
  type Track,
  type UserPlaylist,
  type VaultStats,
} from './types/music';

const DEFAULT_SETTINGS: AppSettings = {
  offlineMode: false,
  audioQuality: 'balanced',
  downloadQuality: 'balanced',
  autoMix: false,
  crossfadeSeconds: 4,
  crossfadeCurve: 'equal_power',
  audioNormalization: true,
  instancePreset: 'auto',
  monochromeArtwork: false,
  downloadLimitGb: 2,
  maxCacheLimitGb: 1,
  showCachedInLibrary: true,
  miniplayer: true,
  fullplayer: true,
  simplifyMiniplayer: false,
  theme: 'dark',
  lyricsProvider: 'lrclib',
  autoScrollLyrics: true,
  lyricsFont: 'outfit',
  lyricsFontSize: 'medium',
};

const PLAYLIST_COVERS = [
  '/src/assets/images/cover_luna_midnight_1796386417472.jpg',
  '/src/assets/images/cover_luna_solar_1796386416997.jpg',
  '/src/assets/images/cover_luna_synth_1796386417774.jpg',
];

const LOCAL_STORAGE_SCOPE = 'guest';
const DISPLAY_NAME_STORAGE_KEY = 'luna_display_name_v1';
const HOME_FEED_CACHE_KEY = 'luna_home_feed_cache_v1';
const HOME_FEED_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const PREV_TOP_TRACK_IDS_KEY = 'luna_prev_top_track_ids_v1';

function readSavedDisplayName(): string | null {
  try {
    const raw = localStorage.getItem(DISPLAY_NAME_STORAGE_KEY);
    if (!raw) return null;
    const trimmed = raw.trim().slice(0, 60);
    return trimmed || null;
  } catch {
    return null;
  }
}

function normalizeLocalId(raw: string): string {
  const cleaned = raw.trim().replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 120);
  return cleaned || 'item';
}

interface CachedHomeFeedSnapshot {
  tracks: Track[];
  playlistRows: PlaylistRow[];
  playlists: PlaylistSummary[];
  hasMore: boolean;
  updatedAt: number;
}

function readHomeFeedCache(): CachedHomeFeedSnapshot | null {
  try {
    const raw = localStorage.getItem(HOME_FEED_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<CachedHomeFeedSnapshot>;
    if (!parsed || typeof parsed !== 'object') return null;
    const updatedAt = Number(parsed.updatedAt || 0);
    if (!updatedAt || Date.now() - updatedAt > HOME_FEED_CACHE_TTL_MS) return null;
    const tracks = Array.isArray(parsed.tracks) ? parsed.tracks : [];
    const playlistRows = Array.isArray(parsed.playlistRows) ? parsed.playlistRows : [];
    const playlists = Array.isArray(parsed.playlists) ? parsed.playlists : [];
    if (tracks.length === 0 && playlistRows.length === 0 && playlists.length === 0) {
      return null;
    }
    return {
      tracks,
      playlistRows,
      playlists,
      hasMore: Boolean(parsed.hasMore),
      updatedAt,
    };
  } catch {
    return null;
  }
}

function writeHomeFeedCache(snapshot: Omit<CachedHomeFeedSnapshot, 'updatedAt'>): void {
  try {
    if (
      snapshot.tracks.length === 0 &&
      snapshot.playlistRows.length === 0 &&
      snapshot.playlists.length === 0
    ) {
      return;
    }
    localStorage.setItem(
      HOME_FEED_CACHE_KEY,
      JSON.stringify({
        tracks: snapshot.tracks.slice(0, 48),
        playlistRows: snapshot.playlistRows.slice(0, 8),
        playlists: snapshot.playlists.slice(0, 48),
        hasMore: snapshot.hasMore,
        updatedAt: Date.now(),
      })
    );
  } catch {
    // ignore storage errors
  }
}

function normalizeLikedEntry(entry: LikedTrackEntry): LikedTrackEntry {
  return {
    ...entry,
    cacheStatus: 'none',
    encryptedBytes: 0,
    hasAudio: false,
    hasArtwork: false,
    hasArtistImage: false,
    hasLyrics: false,
    cachingAudio: false,
    cachingArtwork: false,
    cachingArtistImage: false,
    cachingLyrics: false,
  };
}

interface LastPlaybackSnapshot {
  trackId: string;
  track?: Track;
  positionSeconds: number;
  updatedAt?: number;
}

function readLastPlaybackSnapshot(scope: string): LastPlaybackSnapshot | null {
  try {
    const raw = localStorage.getItem(`luna_last_playback_pos_${scope}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<LastPlaybackSnapshot>;
    if (!parsed || typeof parsed.trackId !== 'string') return null;
    const pos =
      typeof parsed.positionSeconds === 'number' && Number.isFinite(parsed.positionSeconds)
        ? Math.max(0, parsed.positionSeconds)
        : 0;
    const track =
      parsed.track &&
      typeof parsed.track.id === 'string' &&
      typeof parsed.track.title === 'string'
        ? {
            ...parsed.track,
            thumbnail: upgradeThumbnailUrl(parsed.track.thumbnail, parsed.track.id),
          }
        : undefined;
    return {
      trackId: parsed.trackId,
      ...(track ? { track } : {}),
      positionSeconds: pos,
      updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : undefined,
    };
  } catch {
    return null;
  }
}

function writeLastPlaybackSnapshot(scope: string, track: Track, positionSeconds: number): void {
  try {
    localStorage.setItem(
      `luna_last_playback_pos_${scope}`,
      JSON.stringify({
        trackId: track.id,
        track,
        positionSeconds: Math.max(0, Math.floor(positionSeconds)),
        updatedAt: Date.now(),
      })
    );
  } catch {
    // ignore storage quota errors
  }
}

function rotateFreshTopTracks(tracks: Track[]): Track[] {
  if (tracks.length <= 1) return tracks;
  let prevIds = new Set<string>();
  try {
    const raw = localStorage.getItem(PREV_TOP_TRACK_IDS_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        prevIds = new Set(parsed.filter((id): id is string => typeof id === 'string'));
      }
    }
  } catch {
    // ignore
  }

  const shuffled = [...tracks];
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }

  const freshFirst = shuffled.filter((t) => !prevIds.has(t.id));
  const repeatedAfter = shuffled.filter((t) => prevIds.has(t.id));
  const ordered = [...freshFirst, ...repeatedAfter];

  try {
    localStorage.setItem(
      PREV_TOP_TRACK_IDS_KEY,
      JSON.stringify(ordered.slice(0, 15).map((t) => t.id))
    );
  } catch {
    // ignore storage quota errors
  }

  return ordered;
}

function mergeForYouHomeTracks(personalized: Track[], chart: Track[]): Track[] {
  const rotatedPersonalized = rotateFreshTopTracks(personalized);
  if (rotatedPersonalized.length >= 15 || chart.length === 0) {
    if (rotatedPersonalized.length === 0) {
      return rotateFreshTopTracks(chart);
    }
    if (chart.length === 0) return rotatedPersonalized;
  }
  const seen = new Set(rotatedPersonalized.map((t) => t.id));
  const remainingChart = rotateFreshTopTracks(chart.filter((t) => !seen.has(t.id)));
  return [...rotatedPersonalized, ...remainingChart];
}

function pickHistorySeedTracks(
  recent: Track[],
  stats: StreamHistoryStat[],
  liked: LikedTrackEntry[]
): Track[] {
  const now = Date.now();
  const likedSet = new Set(liked.map((e) => e.track.id));
  const statsById = new Map<string, StreamHistoryStat>();
  for (const s of stats) {
    if (s.track?.id) statsById.set(s.track.id, s);
  }

  const scoredMap = new Map<string, { track: Track; score: number }>();
  const upsert = (track: Track, bonus: number) => {
    if (!track?.id || !track.title) return;
    const prev = scoredMap.get(track.id);
    if (prev) {
      prev.score += bonus;
      return;
    }
    const st = statsById.get(track.id);
    let baseScore = bonus;
    if (st) {
      baseScore += Math.min(st.playCount || 1, 20) * 2;
      const ageMs = Math.max(0, now - (st.playedAt || 0));
      if (ageMs < 24 * 60 * 60 * 1000) baseScore += 20;
      else if (ageMs < 7 * 24 * 60 * 60 * 1000) baseScore += 10;
    }
    if (likedSet.has(track.id)) baseScore += 8;
    // Slight jitter rotates seeds across app opens while honoring recent/frequent listening behavior
    baseScore += Math.random() * 14;
    scoredMap.set(track.id, { track, score: baseScore });
  };

  recent.slice(0, 25).forEach((t, idx) => {
    const recencyWeight = idx < 15 ? (15 - idx) * 3 : 2;
    upsert(t, recencyWeight);
  });

  stats
    .slice()
    .sort((a, b) => (b.playCount || 0) - (a.playCount || 0))
    .slice(0, 20)
    .forEach((s) => upsert(s.track, 6));

  if (scoredMap.size === 0) {
    liked.slice(0, 10).forEach((e) => upsert(e.track, 5));
  }

  const ranked = Array.from(scoredMap.values()).sort((a, b) => b.score - a.score);
  const picked: Track[] = [];
  const seenArtists = new Set<string>();

  for (const entry of ranked) {
    const artistKey = stripTopicSuffix(entry.track.artist).toLowerCase().trim();
    if (artistKey && seenArtists.has(artistKey)) continue;
    if (artistKey) seenArtists.add(artistKey);
    picked.push(entry.track);
    if (picked.length >= 3) break;
  }

  if (picked.length < 3) {
    for (const entry of ranked) {
      if (picked.some((p) => p.id === entry.track.id)) continue;
      picked.push(entry.track);
      if (picked.length >= 3) break;
    }
  }

  return picked;
}

function buildJumpBackInTracks(recent: Track[], stats: StreamHistoryStat[]): Track[] {
  const now = Date.now();
  const scored = new Map<string, { track: Track; score: number; order: number }>();
  let seq = 0;

  const upsert = (track: Track | undefined, points: number) => {
    if (!track?.id || !track.title) return;
    const cleanTrack: Track = {
      ...track,
      thumbnail: upgradeThumbnailUrl(track.thumbnail, track.id),
    };
    const existing = scored.get(cleanTrack.id);
    if (existing) {
      existing.score += points;
      return;
    }
    scored.set(cleanTrack.id, { track: cleanTrack, score: points, order: seq++ });
  };

  recent.slice(0, 25).forEach((t, idx) => {
    const recencyPts = idx < 10 ? (10 - idx) * 6 : Math.max(1, 25 - idx) * 1.2;
    upsert(t, recencyPts);
  });

  stats.forEach((s) => {
    if (!s?.track?.id) return;
    const playPts = Math.min(s.playCount || 1, 25) * 3;
    const timePts = Math.min((s.listenSeconds || 0) / 60, 30) * 1.2;
    const ageMs = Math.max(0, now - (s.playedAt || 0));
    const freshPts =
      ageMs < 24 * 60 * 60 * 1000
        ? 18
        : ageMs < 3 * 24 * 60 * 60 * 1000
          ? 12
          : ageMs < 7 * 24 * 60 * 60 * 1000
            ? 6
            : 0;
    upsert(s.track, playPts + timePts + freshPts);
  });

  return Array.from(scored.values())
    .sort((a, b) => b.score - a.score || a.order - b.order)
    .slice(0, 12)
    .map((entry) => entry.track);
}

function buildHistoryFingerprint(recent: Track[], stats: StreamHistoryStat[]): string {
  const recentSig = recent
    .slice(0, 5)
    .map((t) => t.id)
    .join(',');
  const topStatSig = stats
    .slice()
    .sort((a, b) => (b.playCount || 0) - (a.playCount || 0))
    .slice(0, 3)
    .map((s) => `${s.track.id}:${s.playCount || 1}`)
    .join(',');
  return `${recentSig}|${topStatSig}`;
}

function buildCachedTrackEntries(
  cachedMap: Map<string, CachedAudioEntryInfo>,
  assetMap?: Map<string, TrackAssetCacheFlags>
): LikedTrackEntry[] {
  const entries: LikedTrackEntry[] = [];
  for (const [trackId, info] of cachedMap.entries()) {
    const track: Track = info.track
      ? {
          ...info.track,
          id: info.track.id || trackId,
          thumbnail: upgradeThumbnailUrl(info.track.thumbnail, trackId),
        }
      : {
          id: trackId,
          title: trackId,
          artist: 'Downloaded Offline Track',
          durationSeconds: 0,
          durationLabel: '--:--',
          thumbnail: upgradeThumbnailUrl('', trackId),
          source: 'ytmusic',
        };
    const assets = assetMap?.get(trackId);
    entries.push({
      track,
      likedAt: info.cachedAt || 0,
      cacheStatus: 'audio_encrypted',
      encryptedBytes: info.encryptedBytes,
      mimeType: info.mimeType || 'audio/mp4',
      hasAudio: true,
      hasArtwork: Boolean(assets?.hasArtwork),
      hasArtistImage: Boolean(assets?.hasArtistImage),
      hasLyrics: Boolean(assets?.hasLyrics),
    });
  }
  entries.sort((a, b) => b.likedAt - a.likedAt);
  return entries;
}

function reconcileDownloadEntries(
  stored: LikedTrackEntry[],
  cachedMap: Map<string, CachedAudioEntryInfo>,
  assetMap: Map<string, TrackAssetCacheFlags>,
  preserveActive = false
): LikedTrackEntry[] {
  const seenIds = new Set<string>();
  const merged: LikedTrackEntry[] = [];

  for (const entry of stored) {
    if (!entry?.track?.id || seenIds.has(entry.track.id)) continue;
    seenIds.add(entry.track.id);
    const cached = cachedMap.get(entry.track.id);
    const assets = assetMap.get(entry.track.id);
    const hasAudio = Boolean(cached || assets?.hasAudio);
    const hasArtwork = Boolean(assets?.hasArtwork);
    const hasArtistImage = Boolean(assets?.hasArtistImage);
    const hasLyrics = Boolean(assets?.hasLyrics);
    const cachingAudio = preserveActive ? Boolean(entry.cachingAudio) : false;
    const cachingArtwork = preserveActive ? Boolean(entry.cachingArtwork) : false;
    const cachingArtistImage = preserveActive ? Boolean(entry.cachingArtistImage) : false;
    const cachingLyrics = preserveActive ? Boolean(entry.cachingLyrics) : false;

    if (cached && !cached.track) {
      void saveTrackMetadataToCache(entry.track).catch(() => {});
    }

    merged.push({
      ...entry,
      track: {
        ...entry.track,
        thumbnail: upgradeThumbnailUrl(entry.track.thumbnail, entry.track.id),
      },
      cacheStatus: cachingAudio
        ? ('encrypting' as const)
        : hasAudio
          ? ('audio_encrypted' as const)
          : ('metadata_encrypted' as const),
      encryptedBytes: cached?.encryptedBytes ?? (hasAudio ? entry.encryptedBytes : 0),
      mimeType: cached?.mimeType ?? entry.mimeType,
      hasAudio,
      hasArtwork,
      hasArtistImage,
      hasLyrics,
      cachingAudio,
      cachingArtwork,
      cachingArtistImage,
      cachingLyrics,
      cacheNote: hasAudio && hasArtwork && hasLyrics ? undefined : entry.cacheNote,
    });
  }

  const extraFromVault = buildCachedTrackEntries(
    new Map(Array.from(cachedMap.entries()).filter(([id]) => !seenIds.has(id))),
    assetMap
  );
  return [...merged, ...extraFromVault];
}

export default function App() {
  const [activePage, setActivePage] = useState<PageId>('home');
  const [navHistory, setNavHistory] = useState<PageId[]>(['home']);
  const [navIndex, setNavIndex] = useState(0);
  const [searchOpen, setSearchOpen] = useState(false);
  const [queueOpen, setQueueOpen] = useState(false);
  const [nowPlayingOpen, setNowPlayingOpen] = useState(false);
  const mainScrollRef = useRef<HTMLElement | null>(null);

  const [displayName, setDisplayName] = useState<string>(() => readSavedDisplayName() || '');
  const [namePromptOpen, setNamePromptOpen] = useState<boolean>(() => !readSavedDisplayName());
  const [loadedScope, setLoadedScope] = useState<string | null>(null);

  const [browserOnline, setBrowserOnline] = useState(
    typeof navigator !== 'undefined' ? navigator.onLine : true
  );
  const [settings, setSettings] = useState<AppSettings>(DEFAULT_SETTINGS);
  const settingsRef = useRef<AppSettings>(settings);
  settingsRef.current = settings;
  const [vaultReady, setVaultReady] = useState(false);

  const [initialHomeCache] = useState<CachedHomeFeedSnapshot | null>(() => readHomeFeedCache());
  const [homeTracks, setHomeTracks] = useState<Track[]>(() => initialHomeCache?.tracks ?? []);
  const [homePlaylistRows, setHomePlaylistRows] = useState<PlaylistRow[]>(
    () => initialHomeCache?.playlistRows ?? []
  );
  const [homePlaylists, setHomePlaylists] = useState<PlaylistSummary[]>(
    () => initialHomeCache?.playlists ?? []
  );
  const [homeLoading, setHomeLoading] = useState(
    () =>
      !(
        initialHomeCache &&
        initialHomeCache.tracks.length > 0 &&
        (initialHomeCache.playlistRows.length > 0 || initialHomeCache.playlists.length > 0)
      )
  );
  const [initialHomeFeedSettled, setInitialHomeFeedSettled] = useState(false);
  const [homeLoadingMore, setHomeLoadingMore] = useState(false);
  const [homeHasMore, setHomeHasMore] = useState(() => initialHomeCache?.hasMore ?? true);
  const [homeError, setHomeError] = useState<string | null>(null);
  const homePlaylistRowsRef = useRef<PlaylistRow[]>(homePlaylistRows);
  homePlaylistRowsRef.current = homePlaylistRows;
  const homePlaylistsRef = useRef<PlaylistSummary[]>(homePlaylists);
  homePlaylistsRef.current = homePlaylists;
  const homeHasMoreRef = useRef<boolean>(homeHasMore);
  homeHasMoreRef.current = homeHasMore;
  const hasHomeContentRef = useRef(false);
  hasHomeContentRef.current =
    homeTracks.length > 0 && (homePlaylistRows.length > 0 || homePlaylists.length > 0);

  const [likedEntries, setLikedEntries] = useState<LikedTrackEntry[]>([]);
  const likedEntriesRef = useRef<LikedTrackEntry[]>([]);
  likedEntriesRef.current = likedEntries;
  const [downloadedEntries, setDownloadedEntries] = useState<LikedTrackEntry[]>([]);
  const downloadedEntriesRef = useRef<LikedTrackEntry[]>([]);
  downloadedEntriesRef.current = downloadedEntries;
  const downloadsLoadedRef = useRef(false);
  const [userPlaylists, setUserPlaylists] = useState<UserPlaylist[]>([]);
  const [subscribedArtists, setSubscribedArtists] = useState<SubscribedArtist[]>([]);
  const subscribedArtistMap = useMemo(() => {
    const map = new Map<string, SubscribedArtist>();
    for (const a of subscribedArtists) {
      if (a.id) {
        map.set(a.id, a);
        map.set(normalizeLocalId(a.id), a);
      }
      if (a.name) {
        const normalizedName = stripTopicSuffix(a.name).toLowerCase().trim();
        if (normalizedName) map.set(normalizedName, a);
      }
    }
    return map;
  }, [subscribedArtists]);
  const [recentTracks, setRecentTracks] = useState<Track[]>(() => {
    try {
      // Try quick synchronous read from localStorage encrypted cache vault key if available
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && k.startsWith('recent_tracks_')) {
          const raw = localStorage.getItem(k);
          if (raw) {
            const parsed = JSON.parse(raw);
            const items = Array.isArray(parsed?.data) ? parsed.data : (Array.isArray(parsed) ? parsed : []);
            if (items.length > 0) return items.slice(0, 50);
          }
        }
      }
    } catch {
      // ignore
    }
    return [];
  });
  const recentTracksRef = useRef<Track[]>(recentTracks);
  recentTracksRef.current = recentTracks;
  const [streamStats, setStreamStats] = useState<StreamHistoryStat[]>([]);
  const streamStatsRef = useRef<StreamHistoryStat[]>(streamStats);
  streamStatsRef.current = streamStats;
  const listenSessionRef = useRef<{
    track: Track | null;
    lastTime: number;
    accumulatedSec: number;
  }>({ track: null, lastTime: 0, accumulatedSec: 0 });
  const [recentSearches, setRecentSearches] = useState<Track[]>([]);
  const [localHistoryReadyScope, setLocalHistoryReadyScope] = useState<string | null>(null);
  const personalizedSignatureRef = useRef<string | null>(null);
  const personalizedForScopeRef = useRef<string | null>(null);
  const homeFeedSeqRef = useRef(0);
  const chartHomeTracksRef = useRef<Track[]>(initialHomeCache?.tracks ?? []);
  const personalizedHomeTracksRef = useRef<Track[]>([]);
  const homeTracksRef = useRef<Track[]>(homeTracks);
  homeTracksRef.current = homeTracks;
  const [selectedPlaylistId, setSelectedPlaylistId] = useState<string | null>(null);
  const [remotePlaylist, setRemotePlaylist] = useState<{
    summary: PlaylistSummary;
    tracks: Track[];
    loading: boolean;
  } | null>(null);
  const [artistPageState, setArtistPageState] = useState<{
    id?: string;
    name: string;
    details: ArtistDetails | null;
    loading: boolean;
    error: string | null;
  } | null>(null);
  const artistFetchSeqRef = useRef(0);

  const [vaultStats, setVaultStats] = useState<VaultStats | null>(null);
  const vaultStatsRef = useRef<VaultStats | null>(null);
  vaultStatsRef.current = vaultStats;
  const [apiStatus, setApiStatus] = useState<ApiStatus | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [requestedSettingsSection] = useState<
    { id: SettingsSectionId; label?: string } | undefined
  >(undefined);
  const forYouTracks = useMemo(
    () => buildJumpBackInTracks(recentTracks, streamStats),
    [recentTracks, streamStats]
  );
  const [queueSuggestLoading, setQueueSuggestLoading] = useState(false);
  const queueSuggestSeqRef = useRef(0);
  const queueSuggestAbortRef = useRef<AbortController | null>(null);
  const restoredScopeRef = useRef<string | null>(null);
  const earlyRestoredScopeRef = useRef<string | null>(null);
  const userInteractedPlaybackRef = useRef(false);
  const lastSavedPosAtRef = useRef(0);

  const [appVersion, setAppVersion] = useState('1.0.0');
  const [availableUpdate, setAvailableUpdate] = useState<AppUpdateInfo | null>(null);
  const [updateBannerDismissed, setUpdateBannerDismissed] = useState(false);
  const [updateChecking, setUpdateChecking] = useState(false);
  const [updateInstalling, setUpdateInstalling] = useState(false);
  const [updateProgress, setUpdateProgress] = useState<UpdateDownloadProgress | null>(null);
  const [updateError, setUpdateError] = useState<string | null>(null);
  const [updateStatusText, setUpdateStatusText] = useState<string | null>(null);

  const effectiveOffline = !browserOnline || settings.offlineMode;
  const storageScope = LOCAL_STORAGE_SCOPE;

  const trackPlayCallbackRef = useRef<(track: Track) => void>(() => {});
  const handlePlayerTrackStart = useCallback((track: Track) => {
    trackPlayCallbackRef.current(track);
  }, []);

  const [playlistMixStore, setPlaylistMixStore] = useState<PlaylistMixStore>(() =>
    loadPlaylistMixStore()
  );
  const [trackMixMeta, setTrackMixMeta] = useState<TrackMixMetaStore>(() =>
    loadTrackMixMetaStore()
  );
  const playlistMixStoreRef = useRef<PlaylistMixStore>(playlistMixStore);
  playlistMixStoreRef.current = playlistMixStore;
  const trackMixMetaRef = useRef<TrackMixMetaStore>(trackMixMeta);
  trackMixMetaRef.current = trackMixMeta;
  const activeMixPlaylistIdRef = useRef<string | null>(null);
  const lastAutoMixPresetRef = useRef<string | null>(null);

  const handleUpdatePlaylistMix = useCallback((playlistId: string, next: PlaylistMixConfig) => {
    setPlaylistMixStore((prev) => {
      const updated = { ...prev, [playlistId]: next };
      savePlaylistMixStore(updated);
      return updated;
    });
  }, []);

  const handleUpdateTrackMixMeta = useCallback((trackId: string, meta: TrackMixMeta | null) => {
    setTrackMixMeta((prev) => {
      const updated = { ...prev };
      if (!meta) delete updated[trackId];
      else updated[trackId] = meta;
      saveTrackMixMetaStore(updated);
      return updated;
    });
  }, []);

  const mixHooks = useMemo(
    () => ({
      isPlaylistMixActive: () => {
        const plId = activeMixPlaylistIdRef.current;
        return Boolean(plId && playlistMixStoreRef.current[plId]?.enabled);
      },
      resolveTransition: (fromTrack: Track, toTrack: Track) => {
        const fromMeta = trackMixMetaRef.current[fromTrack.id];
        const toMeta = trackMixMetaRef.current[toTrack.id];
        const plId = activeMixPlaylistIdRef.current;
        const cfg = plId ? playlistMixStoreRef.current[plId] : undefined;
        const seedKey = `${fromTrack.id}->${toTrack.id}`;
        const autoOpts = { seedKey, previousPreset: lastAutoMixPresetRef.current };
        if (cfg?.enabled) {
          const tx = cfg.transitions[getTransitionKey(fromTrack.id, toTrack.id)];
          return resolveMixTransition(tx, fromMeta, toMeta, autoOpts);
        }
        return resolveMixTransition(null, fromMeta, toMeta, autoOpts);
      },
      onTransitionStarted: (preset: string) => {
        lastAutoMixPresetRef.current = preset;
      },
      onTrackMixMetaAnalyzed: (trackId: string, meta: TrackMixMeta) => {
        const existing = trackMixMetaRef.current[trackId];
        if (existing?.source === 'manual') return;
        handleUpdateTrackMixMeta(trackId, meta);
      },
    }),
    [handleUpdateTrackMixMeta]
  );

  const player = useAudioPlayer(settings, effectiveOffline, handlePlayerTrackStart, mixHooks);
  const playerTrackRef = useRef<Track | null>(player.currentTrack);
  playerTrackRef.current = player.currentTrack;
  const playerTimeRef = useRef<number>(player.currentTime);
  playerTimeRef.current = player.currentTime;
  const playerPlayingRef = useRef<boolean>(player.isPlaying);
  playerPlayingRef.current = player.isPlaying;
  const playerClearErrorRef = useRef(player.clearError);
  playerClearErrorRef.current = player.clearError;
  const storageScopeRef = useRef<string>(storageScope);
  storageScopeRef.current = storageScope;
  const loadedScopeRef = useRef<string | null>(loadedScope);
  loadedScopeRef.current = loadedScope;

  const handleCheckForUpdates = useCallback(async (silent = false) => {
    setUpdateChecking(true);
    setUpdateError(null);
    if (!silent) {
      setUpdateStatusText('Checking for updates…');
    }
    try {
      const outcome = await checkForAppUpdate();
      if (!outcome.supported) {
        if (!silent) {
          setUpdateStatusText(
            outcome.error || 'Auto-updates run in signed Windows desktop releases.'
          );
        }
        return;
      }
      if (outcome.update) {
        setAvailableUpdate((prev) => {
          if (prev && prev.handle !== outcome.update?.handle) {
            void prev.handle.close().catch(() => {});
          }
          return outcome.update;
        });
        setUpdateBannerDismissed(false);
        setUpdateStatusText(`Update v${outcome.update.version} is available`);
      } else {
        if (!outcome.error) {
          setAvailableUpdate((prev) => {
            if (prev) void prev.handle.close().catch(() => {});
            return null;
          });
        }
        if (!silent) {
          setUpdateStatusText(outcome.error || 'You are on the latest version.');
        }
      }
    } finally {
      setUpdateChecking(false);
    }
  }, []);

  const handleInstallUpdate = useCallback(async () => {
    if (!availableUpdate || updateInstalling) return;
    setUpdateInstalling(true);
    setUpdateError(null);
    setUpdateProgress({ downloadedBytes: 0, percent: 0 });
    try {
      await downloadAndInstallAppUpdate(availableUpdate.handle, (p) => {
        setUpdateProgress(p);
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setUpdateError(msg || 'Failed installing update.');
      setUpdateInstalling(false);
    }
  }, [availableUpdate, updateInstalling]);

  useEffect(() => {
    void getCurrentAppVersion().then((ver) => setAppVersion(ver));
    if (!isTauriRuntime() || effectiveOffline) return;
    const timer = window.setTimeout(() => {
      void handleCheckForUpdates(true);
    }, 3500);
    return () => window.clearTimeout(timer);
  }, [effectiveOffline, handleCheckForUpdates]);

  const vaultRefreshInFlightRef = useRef<Promise<void> | null>(null);
  const vaultRefreshPendingRef = useRef(false);

  const refreshVaultStats = useCallback(async () => {
    if (vaultRefreshInFlightRef.current) {
      vaultRefreshPendingRef.current = true;
      return vaultRefreshInFlightRef.current;
    }

    const run = (async () => {
      do {
        vaultRefreshPendingRef.current = false;
        try {
          const [stats, cachedMap] = await Promise.all([
            getVaultStats(),
            listCachedAudioTracks(),
          ]);
          setVaultStats(stats);

          const tracksMap = new Map<string, Track>();
          for (const entry of downloadedEntriesRef.current) {
            if (entry?.track?.id) {
              tracksMap.set(entry.track.id, entry.track);
            }
          }
          for (const [trackId, info] of cachedMap.entries()) {
            if (!tracksMap.has(trackId)) {
              tracksMap.set(
                trackId,
                info.track
                  ? { ...info.track, id: info.track.id || trackId }
                  : {
                      id: trackId,
                      title: trackId,
                      artist: 'Downloaded Offline Track',
                      durationSeconds: 0,
                      durationLabel: '--:--',
                      thumbnail: upgradeThumbnailUrl('', trackId),
                      source: 'ytmusic',
                    }
              );
            }
          }

          const assetMap = await getCachedAssetsForTracks(Array.from(tracksMap.values()));
          if (!downloadsLoadedRef.current) return;
          setDownloadedEntries((prev) =>
            reconcileDownloadEntries(prev, cachedMap, assetMap, true)
          );
        } catch {
          // ignore
        }
      } while (vaultRefreshPendingRef.current);
    })();

    vaultRefreshInFlightRef.current = run;
    try {
      await run;
    } finally {
      vaultRefreshInFlightRef.current = null;
    }
  }, []);

  trackPlayCallbackRef.current = (track: Track) => {
    const playedAt = Date.now();
    setRecentTracks((prev) => [track, ...prev.filter((t) => t.id !== track.id)].slice(0, 50));
    setStreamStats((prev) => {
      const existing = prev.find((s) => s.track.id === track.id);
      const updated: StreamHistoryStat = {
        track,
        playCount: (existing?.playCount || 0) + 1,
        playedAt,
        listenSeconds: existing?.listenSeconds || 0,
      };
      return [updated, ...prev.filter((s) => s.track.id !== track.id)].slice(0, 200);
    });
  };

  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const [savedSettings, savedDownloads, cachedMap, stats] = await Promise.all([
          loadEncryptedState<AppSettings>('app_settings_v2'),
          loadEncryptedState<LikedTrackEntry[]>('download_entries_v1'),
          listCachedAudioTracks(),
          getVaultStats(),
        ]);
        if (!active) return;
        if (savedSettings) {
          const {
            liquidGlassStyle: _legacyGlass,
            liquidGlassMiniplayer: _legacyLiquidGlassMiniplayer,
            echoOnStop: _legacyEcho,
            fadeOutOnStop: _legacyFade,
            echoStyle: _legacyStyle,
            proxyServerUrl: _legacyProxy,
            ...cleanSavedSettings
          } = savedSettings as AppSettings & {
            liquidGlassStyle?: unknown;
            liquidGlassMiniplayer?: unknown;
            echoOnStop?: unknown;
            fadeOutOnStop?: unknown;
            echoStyle?: unknown;
            proxyServerUrl?: unknown;
          };
          setSettings({ ...DEFAULT_SETTINGS, ...cleanSavedSettings });
        }
        setVaultStats(stats);

        const baseDownloads = Array.isArray(savedDownloads) ? savedDownloads : [];
        const tracksMap = new Map<string, Track>();
        for (const e of baseDownloads) {
          if (e?.track?.id) tracksMap.set(e.track.id, e.track);
        }
        for (const [tid, info] of cachedMap.entries()) {
          if (!tracksMap.has(tid)) {
            tracksMap.set(
              tid,
              info.track || {
                id: tid,
                title: tid,
                artist: 'Downloaded Offline Track',
                durationSeconds: 0,
                durationLabel: '--:--',
                thumbnail: upgradeThumbnailUrl('', tid),
                source: 'ytmusic',
              }
            );
          }
        }
        const assetMap = await getCachedAssetsForTracks(Array.from(tracksMap.values()));
        if (!active) return;
        const reconciled = reconcileDownloadEntries(baseDownloads, cachedMap, assetMap, false);
        downloadsLoadedRef.current = true;
        downloadedEntriesRef.current = reconciled;
        setDownloadedEntries(reconciled);
      } finally {
        if (active) {
          setVaultReady(true);
        }
      }
    })();
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (!vaultReady) return;
    let active = true;
    setLoadedScope(null);
    setSelectedPlaylistId(null);

    (async () => {
      try {
        const [savedLiked, savedPlaylists, savedArtists, savedRecent, savedStats, savedSearches] = await Promise.all([
          loadEncryptedState<LikedTrackEntry[]>(`liked_tracks_${storageScope}`),
          loadEncryptedState<UserPlaylist[]>(`user_playlists_${storageScope}`),
          loadEncryptedState<SubscribedArtist[]>(`subscribed_artists_${storageScope}`),
          loadEncryptedState<Track[]>(`recent_tracks_${storageScope}`),
          loadEncryptedState<StreamHistoryStat[]>(`stream_stats_${storageScope}`),
          loadEncryptedState<Track[]>(`recent_searches_${storageScope}`),
        ]);
        if (!active) return;

        const localLiked: LikedTrackEntry[] = Array.isArray(savedLiked)
          ? savedLiked.map((entry) => normalizeLikedEntry(entry))
          : [];
        const localPlaylists = Array.isArray(savedPlaylists)
          ? savedPlaylists.filter((pl) => !(pl.id === 'luna-late-night' && pl.tracks.length === 0))
          : [];
        const localArtists = Array.isArray(savedArtists) ? savedArtists : [];
        const localRecent = Array.isArray(savedRecent) ? savedRecent : [];
        const localStats = Array.isArray(savedStats)
          ? savedStats
          : localRecent.map((track, i) => ({
              track,
              playCount: 1,
              playedAt: Date.now() - i * 60000,
            }));
        const localSearches = Array.isArray(savedSearches) ? savedSearches : [];

        setLikedEntries(localLiked);
        setUserPlaylists(localPlaylists);
        setSubscribedArtists(localArtists);
        setRecentTracks(localRecent);
        setStreamStats(localStats);
        setRecentSearches(localSearches);
        likedEntriesRef.current = localLiked;
        recentTracksRef.current = localRecent;
        streamStatsRef.current = localStats;
        setLocalHistoryReadyScope(storageScope);

        // Restore last listened track immediately from local storage
        if (!userInteractedPlaybackRef.current) {
          const snap = readLastPlaybackSnapshot(storageScope);
          const candidateTrack = localRecent[0] || (snap?.track ? snap.track : null);
          if (candidateTrack) {
            const resumeSec =
              snap && snap.trackId === candidateTrack.id ? snap.positionSeconds : 0;
            if (!playerTrackRef.current || earlyRestoredScopeRef.current !== storageScope) {
              player.restoreTrack(
                candidateTrack,
                resumeSec,
                localRecent.length > 0 ? localRecent : [candidateTrack]
              );
              earlyRestoredScopeRef.current = storageScope;
              restoredScopeRef.current = storageScope;
            } else if (
              playerTrackRef.current.id === candidateTrack.id &&
              localRecent.length > 1
            ) {
              player.addToQueue(localRecent);
              restoredScopeRef.current = storageScope;
            }
          }
        }
      } finally {
        if (active) {
          setLoadedScope(storageScope);
          void refreshVaultStats();
        }
      }
    })();

    return () => {
      active = false;
    };
  }, [refreshVaultStats, storageScope, vaultReady]);

  useEffect(() => {
    if (!vaultReady) return;
    void saveEncryptedState('app_settings_v2', settings);
  }, [settings, vaultReady]);

  useEffect(() => {
    if (!vaultReady || !downloadsLoadedRef.current) return;
    const timer = window.setTimeout(() => {
      const sanitized = downloadedEntries.map((e) => ({
        ...e,
        cachingAudio: false,
        cachingArtwork: false,
        cachingArtistImage: false,
        cachingLyrics: false,
        cacheStatus: e.cacheStatus === 'encrypting' ? (e.hasAudio ? 'audio_encrypted' : 'metadata_encrypted') : e.cacheStatus,
      }));
      void saveEncryptedState('download_entries_v1', sanitized);
    }, 800);
    return () => window.clearTimeout(timer);
  }, [downloadedEntries, vaultReady]);

  useEffect(() => {
    if (loadedScope !== storageScope) return;
    void saveEncryptedState(`liked_tracks_${storageScope}`, likedEntries);
  }, [likedEntries, loadedScope, storageScope]);

  useEffect(() => {
    if (loadedScope !== storageScope) return;
    void saveEncryptedState(`user_playlists_${storageScope}`, userPlaylists);
  }, [loadedScope, storageScope, userPlaylists]);

  useEffect(() => {
    if (loadedScope !== storageScope) return;
    void saveEncryptedState(`subscribed_artists_${storageScope}`, subscribedArtists);
  }, [loadedScope, storageScope, subscribedArtists]);

  useEffect(() => {
    if (loadedScope !== storageScope) return;
    try {
      localStorage.setItem(
        `luna_has_jbi_${storageScope}`,
        recentTracks.length > 0 || streamStats.length > 0 ? '1' : '0'
      );
    } catch {
      // ignore storage errors
    }
    const timer = window.setTimeout(() => {
      void saveEncryptedState(`recent_tracks_${storageScope}`, recentTracks);
    }, 1000);
    return () => window.clearTimeout(timer);
  }, [loadedScope, recentTracks, storageScope, streamStats.length]);

  useEffect(() => {
    if (loadedScope !== storageScope) return;
    const timer = window.setTimeout(() => {
      void saveEncryptedState(`stream_stats_${storageScope}`, streamStats);
    }, 1000);
    return () => window.clearTimeout(timer);
  }, [loadedScope, storageScope, streamStats]);

  useEffect(() => {
    if (loadedScope !== storageScope) return;
    const timer = window.setTimeout(() => {
      void saveEncryptedState(`recent_searches_${storageScope}`, recentSearches);
    }, 1000);
    return () => window.clearTimeout(timer);
  }, [loadedScope, recentSearches, storageScope]);

  // Instant 0ms restore of last listened track from localStorage snapshot on mount
  useEffect(() => {
    if (userInteractedPlaybackRef.current || playerTrackRef.current) return;
    const snap = readLastPlaybackSnapshot(storageScope);
    if (snap?.track) {
      earlyRestoredScopeRef.current = storageScope;
      player.restoreTrack(snap.track, snap.positionSeconds, [snap.track]);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Restore last listened track in the miniplayer when local storage finishes loading
  useEffect(() => {
    if (earlyRestoredScopeRef.current !== storageScope && !userInteractedPlaybackRef.current) {
      const snap = readLastPlaybackSnapshot(storageScope);
      if (snap?.track && (!playerTrackRef.current || earlyRestoredScopeRef.current !== storageScope)) {
        earlyRestoredScopeRef.current = storageScope;
        player.restoreTrack(snap.track, snap.positionSeconds, [snap.track]);
      }
    }
    if (loadedScope !== storageScope) return;
    if (restoredScopeRef.current === storageScope) return;
    restoredScopeRef.current = storageScope;

    if (recentTracks.length === 0) return;
    if (
      player.currentTrack &&
      (userInteractedPlaybackRef.current || player.isPlaying || player.playbackOrigin !== 'idle')
    ) {
      return;
    }

    const lastTrack = recentTracks[0];
    if (player.currentTrack?.id === lastTrack.id) {
      if (recentTracks.length > 1) {
        player.addToQueue(recentTracks);
      }
      return;
    }

    const snap = readLastPlaybackSnapshot(storageScope);
    const resumeSec = snap && snap.trackId === lastTrack.id ? snap.positionSeconds : 0;
    player.restoreTrack(lastTrack, resumeSec, recentTracks);
  }, [loadedScope, player, recentTracks, storageScope]);

  // Persist { trackId, track, positionSeconds } locally so reopen restores instantly
  useEffect(() => {
    if (!player.currentTrack) return;
    if (loadedScope !== storageScope && earlyRestoredScopeRef.current !== storageScope) return;
    const now = Date.now();
    if (player.isPlaying && now - lastSavedPosAtRef.current < 2000) return;
    lastSavedPosAtRef.current = now;
    writeLastPlaybackSnapshot(storageScope, player.currentTrack, player.currentTime);
  }, [loadedScope, player.currentTime, player.currentTrack, player.isPlaying, storageScope]);

  useEffect(() => {
    const flushPosition = () => {
      const t = playerTrackRef.current;
      if (!t) return;
      writeLastPlaybackSnapshot(storageScopeRef.current, t, playerTimeRef.current);
    };
    window.addEventListener('pagehide', flushPosition);
    window.addEventListener('beforeunload', flushPosition);
    return () => {
      window.removeEventListener('pagehide', flushPosition);
      window.removeEventListener('beforeunload', flushPosition);
    };
  }, []);



  useEffect(() => {
    const onOnline = () => setBrowserOnline(true);
    const onOffline = () => setBrowserOnline(false);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setSearchOpen((prev) => !prev);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  useEffect(() => {
    const childOwnsScroll =
      activePage === 'liked' ||
      activePage === 'downloads' ||
      activePage === 'playlists' ||
      activePage === 'library' ||
      activePage === 'settings';
    if (!searchOpen && !nowPlayingOpen && !childOwnsScroll) {
      mainScrollRef.current?.focus({ preventScroll: true });
    }
  }, [activePage, searchOpen, nowPlayingOpen]);

  const fetchHomeFeed = useCallback(async (forceSpinner = false) => {
    const feedSeq = ++homeFeedSeqRef.current;
    const expectedScope = storageScopeRef.current;
    const showSpinner = forceSpinner || !hasHomeContentRef.current;
    if (showSpinner) {
      setHomeLoading(true);
    }
    setHomeError(null);
    void getApiStatus()
      .then((status) => setApiStatus(status))
      .catch(() => {});

    const historySeeds = pickHistorySeedTracks(
      recentTracksRef.current,
      streamStatsRef.current,
      likedEntriesRef.current
    );
    const historyFingerprint = buildHistoryFingerprint(
      recentTracksRef.current,
      streamStatsRef.current
    );

    if (forceSpinner) {
      personalizedForScopeRef.current = null;
    }

    // Fetch personalized tracks concurrently from the user's local listening history
    let personalizedPromise: Promise<void> | null = null;
    if (
      historySeeds.length > 0 &&
      loadedScopeRef.current === expectedScope &&
      (forceSpinner ||
        personalizedForScopeRef.current !== expectedScope ||
        personalizedSignatureRef.current !== historyFingerprint)
    ) {
      personalizedForScopeRef.current = expectedScope;
      personalizedSignatureRef.current = historyFingerprint;
      personalizedPromise = getPersonalizedTopTracks(
        historySeeds,
        settingsRef.current.instancePreset
      )
        .then((suggested) => {
          if (
            homeFeedSeqRef.current !== feedSeq ||
            storageScopeRef.current !== expectedScope ||
            suggested.length === 0
          ) {
            return;
          }
          personalizedHomeTracksRef.current = suggested;
          const chartBase =
            chartHomeTracksRef.current.length > 0
              ? chartHomeTracksRef.current
              : homeTracksRef.current;
          const merged = mergeForYouHomeTracks(suggested, chartBase);
          setHomeTracks(merged);
          writeHomeFeedCache({
            tracks: merged,
            playlistRows: homePlaylistRowsRef.current,
            playlists: homePlaylistsRef.current,
            hasMore: homeHasMoreRef.current,
          });
        })
        .catch(() => {});
    }

    try {
      const data = await getHomeFeed(1, settingsRef.current.instancePreset, forceSpinner);
      if (homeFeedSeqRef.current !== feedSeq) {
        return;
      }

      const nextChartTracks = data.tracks || [];
      const nextRows = data.playlistRows || [];
      const nextPlaylists = data.playlists || [];
      const hasCollections = nextRows.length > 0 || nextPlaylists.length > 0;
      const existingPersonalized = personalizedHomeTracksRef.current;
      const hasLiveContent =
        existingPersonalized.length > 0 || nextChartTracks.length > 0 || hasCollections;

      if (hasLiveContent) {
        if (nextChartTracks.length > 0) {
          chartHomeTracksRef.current = nextChartTracks;
        }
        const merged = mergeForYouHomeTracks(
          existingPersonalized,
          nextChartTracks.length > 0 ? nextChartTracks : chartHomeTracksRef.current
        );
        if (merged.length > 0) {
          setHomeTracks(merged);
        }
        if (hasCollections) {
          setHomePlaylistRows(nextRows);
          setHomePlaylists(nextPlaylists);
          setHomeHasMore(Boolean(data.hasMore));
        }
        writeHomeFeedCache({
          tracks: merged.length > 0 ? merged : homeTracksRef.current,
          playlistRows: hasCollections ? nextRows : homePlaylistRowsRef.current,
          playlists: hasCollections ? nextPlaylists : homePlaylistsRef.current,
          hasMore: hasCollections ? Boolean(data.hasMore) : homeHasMoreRef.current,
        });
      } else if (!hasHomeContentRef.current) {
        setHomeTracks([]);
        setHomePlaylistRows([]);
        setHomePlaylists([]);
        setHomeHasMore(false);
        if (data.source === 'unavailable') {
          setHomeError('Unable to reach live music charts. Check your connection and retry.');
        }
      }
      if (personalizedPromise) {
        await Promise.race([
          personalizedPromise,
          new Promise<void>((resolve) => window.setTimeout(resolve, 4500)),
        ]);
      }
    } catch (err) {
      if (homeFeedSeqRef.current === feedSeq && !hasHomeContentRef.current) {
        setHomeError(err instanceof Error ? err.message : 'Unable to load live music charts');
      }
    } finally {
      if (homeFeedSeqRef.current === feedSeq) {
        setHomeLoading(false);
        setInitialHomeFeedSettled(true);
      }
    }
  }, []);

  const fetchMoreHomeFeed = useCallback(async () => {
    if (homeLoadingMore || !homeHasMore || effectiveOffline) return;
    setHomeLoadingMore(true);
    try {
      const data = await getHomeFeed(
        2,
        settings.instancePreset,
        false
      );
      setHomeTracks((prev) => {
        const seen = new Set(prev.map((t) => t.id));
        const extra = (data.tracks || []).filter((t) => !seen.has(t.id));
        return [...prev, ...extra];
      });
      setHomePlaylistRows((prev) => {
        const next = prev.map((r) => ({ ...r, items: [...r.items] }));
        for (const row of data.playlistRows || []) {
          const existing = next.find((r) => r.title.toLowerCase() === row.title.toLowerCase());
          if (existing) {
            const seen = new Set(existing.items.map((p) => p.id));
            for (const p of row.items) {
              if (!seen.has(p.id)) {
                seen.add(p.id);
                existing.items.push(p);
              }
            }
          } else {
            next.push(row);
          }
        }
        return next;
      });
      setHomePlaylists((prev) => {
        const seen = new Set(prev.map((p) => p.id));
        const extra = (data.playlists || []).filter((p) => !seen.has(p.id));
        return [...prev, ...extra];
      });
      setHomeHasMore(Boolean(data.hasMore));
    } finally {
      setHomeLoadingMore(false);
    }
  }, [effectiveOffline, homeHasMore, homeLoadingMore, settings.instancePreset]);

  useEffect(() => {
    if (!vaultReady) return;
    if (effectiveOffline) {
      setHomeLoading(false);
      setInitialHomeFeedSettled(true);
      return;
    }
    if (localHistoryReadyScope !== storageScope || loadedScope !== storageScope) {
      return;
    }
    void fetchHomeFeed(false);
  }, [effectiveOffline, fetchHomeFeed, loadedScope, localHistoryReadyScope, settings.instancePreset, storageScope, vaultReady]);

  // Keep For You feed aligned with listening history when returning to Home after listening to new tracks
  useEffect(() => {
    if (
      activePage !== 'home' ||
      effectiveOffline ||
      localHistoryReadyScope !== storageScope ||
      loadedScope !== storageScope
    ) {
      return;
    }
    const historySeeds = pickHistorySeedTracks(
      recentTracksRef.current,
      streamStatsRef.current,
      likedEntriesRef.current
    );
    if (historySeeds.length === 0) return;
    const historyFingerprint = buildHistoryFingerprint(
      recentTracksRef.current,
      streamStatsRef.current
    );
    if (personalizedSignatureRef.current === historyFingerprint) return;
    personalizedSignatureRef.current = historyFingerprint;
    personalizedForScopeRef.current = storageScope;
    const expectedScope = storageScope;
    void getPersonalizedTopTracks(historySeeds, settingsRef.current.instancePreset)
      .then((suggested) => {
        if (storageScopeRef.current !== expectedScope || suggested.length === 0) return;
        personalizedHomeTracksRef.current = suggested;
        const chartBase =
          chartHomeTracksRef.current.length > 0
            ? chartHomeTracksRef.current
            : homeTracksRef.current;
        const merged = mergeForYouHomeTracks(suggested, chartBase);
        setHomeTracks(merged);
        writeHomeFeedCache({
          tracks: merged,
          playlistRows: homePlaylistRowsRef.current,
          playlists: homePlaylistsRef.current,
          hasMore: homeHasMoreRef.current,
        });
      })
      .catch(() => {});
  }, [activePage, effectiveOffline, loadedScope, localHistoryReadyScope, storageScope]);

  // Flush accumulated real listening time locally on track switch, pause, or pagehide
  const flushListenSession = useCallback(
    (forceMinSec = 5) => {
      const session = listenSessionRef.current;
      const track = session.track;
      const delta = Math.floor(session.accumulatedSec);
      if (!track || delta < forceMinSec) return;
      session.accumulatedSec -= delta;

      setStreamStats((prev) => {
        const idx = prev.findIndex((s) => s.track.id === track.id);
        if (idx < 0) return prev;
        const next = [...prev];
        const cur = next[idx];
        next[idx] = {
          ...cur,
          listenSeconds: (cur.listenSeconds || 0) + delta,
        };
        return next;
      });
    },
    []
  );

  // Track active listen session transitions without running per-frame on timeupdate
  useEffect(() => {
    const curTrack = player.currentTrack;
    const session = listenSessionRef.current;
    if (!curTrack) {
      flushListenSession(2);
      session.track = null;
      session.lastTime = 0;
      session.accumulatedSec = 0;
      return;
    }
    if (session.track?.id !== curTrack.id) {
      flushListenSession(2);
      session.track = curTrack;
      session.lastTime = playerTimeRef.current || 0;
      session.accumulatedSec = 0;
    }
  }, [flushListenSession, player.currentTrack]);

  // Accumulate elapsed seconds once per second while playing, ignoring seeks
  useEffect(() => {
    const session = listenSessionRef.current;
    if (!player.isPlaying || !player.currentTrack) {
      session.lastTime = playerTimeRef.current || 0;
      flushListenSession(3);
      return;
    }
    session.lastTime = playerTimeRef.current || 0;
    const timer = window.setInterval(() => {
      const nowTime = playerTimeRef.current || 0;
      const diff = nowTime - session.lastTime;
      if (diff > 0 && diff <= 5) {
        session.accumulatedSec += diff;
      }
      session.lastTime = nowTime;
      if (session.accumulatedSec >= 30) {
        flushListenSession(30);
      }
    }, 1000);
    return () => window.clearInterval(timer);
  }, [flushListenSession, player.currentTrack, player.isPlaying]);

  useEffect(() => {
    if (activePage === 'settings') {
      flushListenSession(1);
    }
  }, [activePage, flushListenSession]);

  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') flushListenSession(2);
    };
    const onPageHide = () => flushListenSession(1);
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', onPageHide);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', onPageHide);
      flushListenSession(1);
    };
  }, [flushListenSession]);

  const likedMap = useMemo(() => {
    const map = new Map<string, LikedTrackEntry>();
    for (const entry of likedEntries) {
      map.set(entry.track.id, entry);
    }
    return map;
  }, [likedEntries]);

  const downloadedMap = useMemo(() => {
    const map = new Map<string, LikedTrackEntry>();
    for (const entry of downloadedEntries) {
      map.set(entry.track.id, entry);
    }
    return map;
  }, [downloadedEntries]);

  const activeAudioIdsRef = useRef<Set<string>>(new Set());
  const activeArtworkIdsRef = useRef<Set<string>>(new Set());
  const activeArtistImageIdsRef = useRef<Set<string>>(new Set());
  const activeLyricsIdsRef = useRef<Set<string>>(new Set());
  const [bulkDownloading, setBulkDownloading] = useState(false);
  const [downloadsPaused, setDownloadsPaused] = useState(false);
  const downloadsPausedRef = useRef(false);
  downloadsPausedRef.current = downloadsPaused;
  const bulkDownloadRunIdRef = useRef(0);

  const isAnyEntryCaching = useMemo(
    () =>
      downloadedEntries.some(
        (e) =>
          !isTrackFullyDownloaded(e) &&
          (e.cacheStatus === 'encrypting' ||
            e.cachingAudio ||
            e.cachingArtwork ||
            e.cachingArtistImage ||
            e.cachingLyrics)
      ),
    [downloadedEntries]
  );
  const isOfflineDownloadActive = (bulkDownloading || isAnyEntryCaching) && !downloadsPaused;

  const upsertDownloadEntry = useCallback(
    (
      track: Track,
      updater: (existing: LikedTrackEntry) => LikedTrackEntry
    ) => {
      setDownloadedEntries((prev) => {
        const idx = prev.findIndex((e) => e.track.id === track.id);
        if (idx >= 0) {
          const next = [...prev];
          next[idx] = updater(prev[idx]);
          return next;
        }
        const initial: LikedTrackEntry = {
          track,
          likedAt: Date.now(),
          cacheStatus: 'metadata_encrypted',
          encryptedBytes: 0,
          hasAudio: false,
          hasArtwork: false,
          hasArtistImage: false,
          hasLyrics: false,
        };
        return [updater(initial), ...prev];
      });
    },
    []
  );

  const cacheAudioOnlyToVault = useCallback(
    async (track: Track, showFailureNotice = false): Promise<boolean> => {
      if (activeAudioIdsRef.current.has(track.id)) return false;
      if (settings.downloadLimitGb) {
        const limitBytes = settings.downloadLimitGb * 1024 * 1024 * 1024;
        const usedAudioBytes = vaultStatsRef.current?.audio_bytes ?? 0;
        if (usedAudioBytes >= limitBytes) {
          setNotice(
            `Download limit (${settings.downloadLimitGb} GB) reached. Adjust Space for downloads in Settings.`
          );
          return false;
        }
      }
      activeAudioIdsRef.current.add(track.id);

      upsertDownloadEntry(track, (e) => ({
        ...e,
        cacheStatus: 'encrypting',
        cachingAudio: true,
        cacheNote: undefined,
      }));

      void saveTrackMetadataToCache(track).catch(() => {});

      let success = false;
      let errorMsg: string | undefined;
      try {
        const res = await downloadAndCacheTrackAudio(
          track.id,
          settings.instancePreset,
          settings.downloadQuality || settings.audioQuality,
          {
            title: track.title,
            artist: track.artist,
            isAudio: track.isAudio,
          }
        );
        if (res.ok && res.encryptedBytes) {
          const mimeType = res.mimeType || 'audio/mp4';
          upsertDownloadEntry(track, (e) => ({
            ...e,
            cacheStatus: 'audio_encrypted',
            hasAudio: true,
            cachingAudio: false,
            encryptedBytes: res.encryptedBytes!,
            mimeType,
            cacheNote: e.hasArtwork && e.hasLyrics ? undefined : e.cacheNote,
          }));
          void refreshVaultStats();
          success = true;
        } else {
          errorMsg = res.error;
        }
      } catch (err) {
        errorMsg = err instanceof Error ? err.message : String(err);
      } finally {
        activeAudioIdsRef.current.delete(track.id);
      }

      if (!success) {
        const noteText =
          errorMsg ||
          'Audio download restricted or unavailable; try downloading audio again.';
        upsertDownloadEntry(track, (e) => ({
          ...e,
          cacheStatus: 'metadata_encrypted',
          hasAudio: false,
          cachingAudio: false,
          cacheNote: noteText,
        }));
        if (showFailureNotice) {
          setNotice(`"${track.title}" download failed: ${noteText}`);
        }
      }
      return success;
    },
    [
      refreshVaultStats,
      settings.audioQuality,
      settings.downloadLimitGb,
      settings.downloadQuality,
      settings.instancePreset,
      upsertDownloadEntry,
    ]
  );

  const cacheArtworkOnlyToVault = useCallback(
    async (track: Track): Promise<boolean> => {
      if (activeArtworkIdsRef.current.has(track.id)) return false;
      activeArtworkIdsRef.current.add(track.id);
      upsertDownloadEntry(track, (e) => ({
        ...e,
        cachingArtwork: true,
      }));

      void saveTrackMetadataToCache(track).catch(() => {});

      let success = false;
      try {
        success = await cacheTrackArtwork(track);
      } catch {
        success = false;
      } finally {
        activeArtworkIdsRef.current.delete(track.id);
      }

      upsertDownloadEntry(track, (e) => {
        const nextArtwork = success || Boolean(e.hasArtwork);
        return {
          ...e,
          cachingArtwork: false,
          hasArtwork: nextArtwork,
          cacheNote:
            isTrackAudioCached(e) && nextArtwork && e.hasLyrics
              ? undefined
              : !success
                ? e.cacheNote || 'Artwork download failed; click Artwork in the menu to retry.'
                : e.cacheNote,
        };
      });
      if (success) {
        void refreshVaultStats();
      }
      return success;
    },
    [refreshVaultStats, upsertDownloadEntry]
  );

  const cacheArtistImageOnlyToVault = useCallback(
    async (track: Track): Promise<boolean> => {
      const cleanArtist = cleanArtistLookupName(track.artist);
      if (!cleanArtist || /^(unknown artist|various artists|artist)$/i.test(cleanArtist)) {
        return false;
      }
      const lockKey = cleanArtist.toLowerCase();
      if (activeArtistImageIdsRef.current.has(lockKey)) return false;
      activeArtistImageIdsRef.current.add(lockKey);

      setDownloadedEntries((prev) =>
        prev.map((e) =>
          e.track.id === track.id || cleanArtistLookupName(e.track.artist).toLowerCase() === lockKey
            ? { ...e, cachingArtistImage: true }
            : e
        )
      );

      let success = false;
      try {
        success = await cacheTrackArtistImage(track);
      } catch {
        success = false;
      } finally {
        activeArtistImageIdsRef.current.delete(lockKey);
      }

      setDownloadedEntries((prev) =>
        prev.map((e) =>
          e.track.id === track.id || cleanArtistLookupName(e.track.artist).toLowerCase() === lockKey
            ? {
                ...e,
                cachingArtistImage: false,
                hasArtistImage: success || Boolean(e.hasArtistImage),
              }
            : e
        )
      );
      if (success) {
        void refreshVaultStats();
      }
      return success;
    },
    [refreshVaultStats]
  );

  const cacheLyricsOnlyToVault = useCallback(
    async (track: Track): Promise<boolean> => {
      if (activeLyricsIdsRef.current.has(track.id)) return false;
      activeLyricsIdsRef.current.add(track.id);
      upsertDownloadEntry(track, (e) => ({
        ...e,
        cachingLyrics: true,
      }));

      void saveTrackMetadataToCache(track).catch(() => {});

      let success = false;
      try {
        const preferredLyricsProvider = settingsRef.current.lyricsProvider || 'lrclib';
        const existing = await loadCachedTrackLyrics(track.id, preferredLyricsProvider);
        if (existing) {
          success = true;
        } else {
          const fetched = await prefetchLyricsForTrack(track, preferredLyricsProvider);
          if (fetched) {
            await saveCachedTrackLyrics(track.id, fetched.provider, fetched.candidate);
            success = true;
          }
        }
      } catch {
        success = false;
      } finally {
        activeLyricsIdsRef.current.delete(track.id);
      }

      upsertDownloadEntry(track, (e) => {
        const nextLyrics = success || Boolean(e.hasLyrics);
        return {
          ...e,
          cachingLyrics: false,
          hasLyrics: nextLyrics,
          cacheNote:
            isTrackAudioCached(e) && e.hasArtwork && nextLyrics
              ? undefined
              : !success
                ? e.cacheNote || 'Lyrics could not be found or downloaded.'
                : e.cacheNote,
        };
      });
      if (success) {
        void refreshVaultStats();
      }
      return success;
    },
    [refreshVaultStats, upsertDownloadEntry]
  );

  const cacheTrackAudioToVault = useCallback(
    async (track: Track, showFailureNotice = true) => {
      if (effectiveOffline) {
        setNotice('Go online to download tracks, artwork, and lyrics.');
        return;
      }
      const existing = downloadedEntriesRef.current.find((e) => e.track.id === track.id);
      const hasAudio = isTrackAudioCached(existing);
      const hasArtwork = Boolean(existing?.hasArtwork);
      const hasArtistImage = Boolean(existing?.hasArtistImage);
      const hasLyrics = Boolean(existing?.hasLyrics);
      const cleanArtist = cleanArtistLookupName(track.artist);
      const canHaveArtistImage = Boolean(
        cleanArtist && !/^(unknown artist|various artists|artist)$/i.test(cleanArtist)
      );

      if (hasAudio && hasArtwork && hasLyrics && (hasArtistImage || !canHaveArtistImage)) {
        setNotice(`"${track.title}" is already saved in Downloads.`);
        return;
      }

      // Download primary audio first so metadata assets don't compete for HTTP sockets alongside active playback
      if (!hasAudio) {
        await cacheAudioOnlyToVault(track, showFailureNotice);
      }

      const metaTasks: Promise<boolean>[] = [];
      if (!hasArtwork) metaTasks.push(cacheArtworkOnlyToVault(track));
      if (!hasArtistImage && canHaveArtistImage) metaTasks.push(cacheArtistImageOnlyToVault(track));
      if (!hasLyrics) metaTasks.push(cacheLyricsOnlyToVault(track));
      if (metaTasks.length > 0) {
        await Promise.all(metaTasks);
      }
    },
    [
      cacheArtistImageOnlyToVault,
      cacheArtworkOnlyToVault,
      cacheAudioOnlyToVault,
      cacheLyricsOnlyToVault,
      effectiveOffline,
    ]
  );

  const handleDownloadTrack = useCallback(
    (track: Track) => {
      if (effectiveOffline) {
        setNotice('Go online to download tracks, artwork, and lyrics.');
        return;
      }
      const existing = downloadedEntriesRef.current.find((e) => e.track.id === track.id);
      if (isTrackFullyDownloaded(existing)) {
        setNotice(`"${track.title}" is already downloaded for offline playback.`);
        return;
      }
      setNotice(`Downloading "${track.title}" (track, artwork & lyrics) to Downloads...`);
      void cacheTrackAudioToVault(track, true);
    },
    [cacheTrackAudioToVault, effectiveOffline]
  );

  const handleRemoveDownloadTrack = useCallback(
    (track: Track) => {
      const remaining = downloadedEntriesRef.current.filter((e) => e.track.id !== track.id);
      downloadedEntriesRef.current = remaining;
      setDownloadedEntries(remaining);

      const skipArtKeys = new Set<string>();
      for (const entry of remaining) {
        for (const k of getTrackArtworkCandidates(entry.track).keys) {
          skipArtKeys.add(k);
        }
      }

      void removeTrackCacheAssets(track, skipArtKeys)
        .catch(() => {})
        .finally(() => {
          void refreshVaultStats();
        });
      setNotice(`Removed "${track.title}" (track, artwork & lyrics) from Downloads.`);
    },
    [refreshVaultStats]
  );

  const handleToggleLike = useCallback(
    (track: Track) => {
      const exists = likedMap.has(track.id);
      if (exists) {
        setLikedEntries((prev) => {
          const next = prev.filter((e) => e.track.id !== track.id);
          likedEntriesRef.current = next;
          return next;
        });
        return;
      }

      const likedAt = Date.now();
      const newEntry: LikedTrackEntry = {
        track,
        likedAt,
        cacheStatus: 'none',
        encryptedBytes: 0,
        hasAudio: false,
        hasArtwork: false,
        hasLyrics: false,
      };
      setLikedEntries((prev) => {
        const next = [newEntry, ...prev.filter((e) => e.track.id !== track.id)];
        likedEntriesRef.current = next;
        return next;
      });
    },
    [likedMap]
  );

  const handleSyncUncached = useCallback(() => {
    if (effectiveOffline) {
      setNotice('Go online to download missing tracks, artwork, and lyrics.');
      return;
    }

    if (isOfflineDownloadActive) {
      bulkDownloadRunIdRef.current += 1;
      setBulkDownloading(false);
      setDownloadsPaused(true);
      downloadsPausedRef.current = true;
      return;
    }

    setDownloadsPaused(false);
    downloadsPausedRef.current = false;

    const incomplete = downloadedEntries.filter((e) => !isTrackFullyDownloaded(e));
    if (incomplete.length === 0) {
      setBulkDownloading(false);
      return;
    }

    const runId = ++bulkDownloadRunIdRef.current;
    setBulkDownloading(true);

    void (async () => {
      try {
        let cursor = 0;
        const workers = Array.from({ length: 1 }, async () => {
          while (
            cursor < incomplete.length &&
            bulkDownloadRunIdRef.current === runId &&
            !downloadsPausedRef.current
          ) {
            const entry = incomplete[cursor++];
            if (!entry) continue;
            const latest = downloadedEntriesRef.current.find(
              (e) => e.track.id === entry.track.id
            );
            if (latest && isTrackFullyDownloaded(latest)) continue;
            await cacheTrackAudioToVault(entry.track, false);
          }
        });
        await Promise.all(workers);
      } finally {
        if (bulkDownloadRunIdRef.current === runId) {
          setBulkDownloading(false);
        }
      }
    })();
  }, [cacheTrackAudioToVault, downloadedEntries, effectiveOffline, isOfflineDownloadActive]);

  useEffect(() => {
    setEffectiveOfflineState(effectiveOffline);
    if (effectiveOffline) {
      bulkDownloadRunIdRef.current += 1;
      setBulkDownloading(false);
      setDownloadedEntries((prev) => {
        let changed = false;
        const next = prev.map((entry) => {
          if (
            entry.cachingAudio ||
            entry.cachingArtwork ||
            entry.cachingArtistImage ||
            entry.cachingLyrics ||
            entry.cacheStatus === 'encrypting'
          ) {
            changed = true;
            return {
              ...entry,
              cachingAudio: false,
              cachingArtwork: false,
              cachingArtistImage: false,
              cachingLyrics: false,
              cacheStatus:
                entry.cacheStatus === 'encrypting'
                  ? entry.hasAudio
                    ? ('audio_encrypted' as const)
                    : entry.hasArtwork
                      ? ('metadata_encrypted' as const)
                      : ('none' as const)
                  : entry.cacheStatus,
            };
          }
          return entry;
        });
        return changed ? next : prev;
      });
    }
  }, [effectiveOffline]);

  useEffect(() => {
    bulkDownloadRunIdRef.current += 1;
    setBulkDownloading(false);
    setDownloadsPaused(false);
  }, [storageScope]);

  const handlePlayTrack = useCallback(
    (
      track: Track,
      queue?: Track[],
      options?: { suggestQueue?: boolean; mixPlaylistId?: string }
    ) => {
      userInteractedPlaybackRef.current = true;
      activeMixPlaylistIdRef.current = options?.mixPlaylistId ?? null;

      queueSuggestAbortRef.current?.abort();
      queueSuggestAbortRef.current = null;
      const suggestSeq = ++queueSuggestSeqRef.current;

      const shouldSuggest = Boolean(options?.suggestQueue) || !queue || queue.length <= 1;
      const initialQueue = shouldSuggest ? [track] : queue;
      player.playTrack(track, initialQueue);

      if (shouldSuggest && !effectiveOffline) {
        const controller = new AbortController();
        queueSuggestAbortRef.current = controller;
        setQueueSuggestLoading(true);
        void getSuggestedQueueForTrack(
          track,
          settings.instancePreset,
          controller.signal
        )
          .then((suggestions) => {
            if (controller.signal.aborted || queueSuggestSeqRef.current !== suggestSeq) return;
            if (suggestions.length > 0) {
              player.addToQueue(suggestions);
            }
          })
          .catch(() => {})
          .finally(() => {
            if (queueSuggestSeqRef.current === suggestSeq) {
              queueSuggestAbortRef.current = null;
              setQueueSuggestLoading(false);
            }
          });
      } else {
        setQueueSuggestLoading(false);
      }
    },
    [effectiveOffline, player, settings.instancePreset]
  );

  // Cancel any in-flight suggestion request when going offline or unmounting
  useEffect(() => {
    if (effectiveOffline) {
      queueSuggestAbortRef.current?.abort();
      queueSuggestAbortRef.current = null;
      setQueueSuggestLoading(false);
    }
  }, [effectiveOffline]);

  useEffect(() => {
    return () => {
      queueSuggestAbortRef.current?.abort();
      queueSuggestAbortRef.current = null;
    };
  }, []);

  const handleAddTracksToQueue = useCallback(
    (tracksToAdd: Track[]) => {
      if (tracksToAdd.length === 0) return;
      if (!player.currentTrack && player.queue.length === 0) {
        handlePlayTrack(tracksToAdd[0], tracksToAdd);
        return;
      }
      player.addToQueue(tracksToAdd);
      setNotice(
        tracksToAdd.length === 1
          ? `Added "${tracksToAdd[0].title}" to queue.`
          : `Added ${tracksToAdd.length} tracks to queue.`
      );
    },
    [handlePlayTrack, player]
  );

  const handleAddRecentSearch = useCallback((track: Track) => {
    setRecentSearches((prev) => [track, ...prev.filter((t) => t.id !== track.id)].slice(0, 20));
  }, []);

  const handleRemoveRecentSearch = useCallback((trackId: string) => {
    setRecentSearches((prev) => prev.filter((t) => t.id !== trackId));
  }, []);

  const handleClearRecentSearches = useCallback(() => {
    setRecentSearches([]);
  }, []);

  const handleRemoveFromRecent = useCallback(
    (trackId: string) => {
      setRecentTracks((prev) => prev.filter((t) => t.id !== trackId));
      setStreamStats((prev) => prev.filter((s) => s.track.id !== trackId));
      try {
        const key = `luna_last_playback_pos_${storageScope}`;
        const raw = localStorage.getItem(key);
        if (raw) {
          const parsed = JSON.parse(raw) as { trackId?: string };
          if (parsed?.trackId === trackId) localStorage.removeItem(key);
        }
      } catch {
        // ignore
      }
    },
    [storageScope]
  );

  const handleClearAllRecent = useCallback(() => {
    setRecentTracks([]);
    setStreamStats([]);
    try {
      localStorage.removeItem(`luna_last_playback_pos_${storageScope}`);
    } catch {
      // ignore
    }
  }, [storageScope]);

  const handleCreatePlaylist = useCallback(
    (name: string, description: string, startMixed?: boolean) => {
      const newPlaylist: UserPlaylist = {
        id: `pl-${Date.now()}`,
        name,
        description,
        coverImage: PLAYLIST_COVERS[userPlaylists.length % PLAYLIST_COVERS.length],
        createdAt: Date.now(),
        tracks: [],
        sourceType: 'created',
      };
      setUserPlaylists((prev) => [newPlaylist, ...prev]);
      if (startMixed) {
        handleUpdatePlaylistMix(newPlaylist.id, { enabled: true, transitions: {} });
      }
    },
    [handleUpdatePlaylistMix, userPlaylists.length]
  );

  const handleImportYouTubePlaylist = useCallback(
    async (
      urlOrId: string,
      customName?: string
    ): Promise<{ ok: boolean; message: string; playlistId?: string }> => {
      const ytPlaylistId = parseYouTubePlaylistId(urlOrId);
      if (!ytPlaylistId) {
        return {
          ok: false,
          message: 'Enter a valid YouTube or YouTube Music playlist URL or ID.',
        };
      }
      if (effectiveOffline) {
        return {
          ok: false,
          message: 'Go online to import a YouTube playlist.',
        };
      }
      try {
        const details = await getPlaylistDetails(ytPlaylistId, true);
        const dedupedTracks: Track[] = [];
        const seenIds = new Set<string>();
        for (const t of details.tracks || []) {
          if (!t.id || seenIds.has(t.id)) continue;
          seenIds.add(t.id);
          dedupedTracks.push(t);
        }
        if (dedupedTracks.length === 0) {
          return {
            ok: false,
            message: 'No playable tracks were found in that YouTube playlist.',
          };
        }

        const resolvedName = customName?.trim() || details.title || 'YouTube Playlist';
        const newPlaylist: UserPlaylist = {
          id: `yt-${Date.now()}`,
          name: resolvedName,
          description: details.subtitle || 'Imported from YouTube',
          coverImage:
            details.thumbnail ||
            dedupedTracks[0]?.thumbnail ||
            PLAYLIST_COVERS[userPlaylists.length % PLAYLIST_COVERS.length],
          createdAt: Date.now(),
          tracks: dedupedTracks,
          sourceType: 'youtube_import',
          sourcePlaylistId: ytPlaylistId,
        };
        setUserPlaylists((prev) => [newPlaylist, ...prev]);
        setNotice(`Imported "${newPlaylist.name}" (${dedupedTracks.length} tracks).`);
        return {
          ok: true,
          message: `Imported "${newPlaylist.name}" (${dedupedTracks.length} tracks).`,
          playlistId: newPlaylist.id,
        };
      } catch (err) {
        return {
          ok: false,
          message:
            err instanceof Error && err.message
              ? err.message
              : 'Unable to import playlist from YouTube right now.',
        };
      }
    },
    [effectiveOffline, userPlaylists.length]
  );

  const handleDeletePlaylist = useCallback((id: string) => {
    setUserPlaylists((prev) => prev.filter((p) => p.id !== id));
  }, []);

  const handleAddToPlaylist = useCallback(
    (playlistId: string, track: Track) => {
      const target = userPlaylists.find((pl) => pl.id === playlistId);
      if (!target || target.tracks.some((t) => t.id === track.id)) return;

      setUserPlaylists((prev) =>
        prev.map((pl) => {
          if (pl.id !== playlistId) return pl;
          if (pl.tracks.some((t) => t.id === track.id)) return pl;
          return { ...pl, tracks: [...pl.tracks, track] };
        })
      );
    },
    [userPlaylists]
  );

  const handleRemoveTrackFromPlaylist = useCallback((playlistId: string, trackId: string) => {
    setUserPlaylists((prev) =>
      prev.map((pl) =>
        pl.id === playlistId
          ? { ...pl, tracks: pl.tracks.filter((t) => t.id !== trackId) }
          : pl
      )
    );
  }, []);

  const handleOpenArtist = useCallback(
    async (artist: { id?: string; name: string }) => {
      const cleanName = stripTopicSuffix(artist.name);
      if (!cleanName && !artist.id) return;

      if (effectiveOffline) {
        setNotice('Go online to view artist pages.');
        return;
      }

      setSearchOpen(false);
      setNowPlayingOpen(false);
      setRemotePlaylist(null);
      setActivePage('artist');
      mainScrollRef.current?.scrollTo({ top: 0 });
      setNavHistory((prev) => {
        const sliced = prev.slice(0, navIndex + 1);
        const updated = sliced[sliced.length - 1] === 'artist' ? sliced : [...sliced, 'artist' as PageId].slice(-20);
        setNavIndex(updated.length - 1);
        return updated;
      });

      const seq = ++artistFetchSeqRef.current;
      setArtistPageState({
        id: artist.id,
        name: cleanName || 'Artist',
        details: null,
        loading: true,
        error: null,
      });

      try {
        const details = await getArtistDetails(
          { id: artist.id, name: cleanName, preset: settings.instancePreset }
        );
        if (artistFetchSeqRef.current !== seq) return;
        setArtistPageState({
          id: details.id,
          name: details.name || cleanName,
          details,
          loading: false,
          error: null,
        });
      } catch (err) {
        if (artistFetchSeqRef.current !== seq) return;
        setArtistPageState({
          id: artist.id,
          name: cleanName || 'Artist',
          details: null,
          loading: false,
          error: err instanceof Error ? err.message : 'Unable to load artist details',
        });
      }
    },
    [effectiveOffline, navIndex, settings.instancePreset]
  );

  const handleOpenRemotePlaylist = useCallback(async (summary: PlaylistSummary) => {
    setActivePage('playlists');
    setNavHistory((prev) => {
      const sliced = prev.slice(0, navIndex + 1);
      const updated = sliced[sliced.length - 1] === 'playlists' ? sliced : [...sliced, 'playlists' as PageId].slice(-20);
      setNavIndex(updated.length - 1);
      return updated;
    });
    setRemotePlaylist({ summary, tracks: [], loading: true });
    try {
      const data = await getPlaylistDetails(summary.id);
      setRemotePlaylist({ summary, tracks: data.tracks || [], loading: false });
    } catch {
      setRemotePlaylist({ summary, tracks: [], loading: false });
    }
  }, [navIndex]);

  const handleSaveRemotePlaylistLocally = useCallback(
    (summary: PlaylistSummary, tracks: Track[]) => {
      const newPlaylist: UserPlaylist = {
        id: `pl-${Date.now()}`,
        name: summary.title,
        description: summary.subtitle,
        coverImage: summary.thumbnail || PLAYLIST_COVERS[userPlaylists.length % PLAYLIST_COVERS.length],
        createdAt: Date.now(),
        tracks,
        sourceType: 'youtube_import',
        sourcePlaylistId: summary.id,
      };
      setUserPlaylists((prev) => [newPlaylist, ...prev]);
      setNotice(`Saved "${summary.title}" to playlists.`);
    },
    [userPlaylists.length]
  );

  const handlePurgeCache = useCallback(async () => {
    await purgeAllEncryptedCache();
    downloadedEntriesRef.current = [];
    setDownloadedEntries([]);
    // Re-persist user library & settings locally so clearing cached downloads preserves personal data
    void Promise.all([
      saveEncryptedState('app_settings_v2', settingsRef.current),
      saveEncryptedState(`liked_tracks_${storageScope}`, likedEntriesRef.current),
      saveEncryptedState(`user_playlists_${storageScope}`, userPlaylists),
      saveEncryptedState(`subscribed_artists_${storageScope}`, subscribedArtists),
      saveEncryptedState(`recent_tracks_${storageScope}`, recentTracksRef.current),
      saveEncryptedState(`stream_stats_${storageScope}`, streamStatsRef.current),
      saveEncryptedState(`recent_searches_${storageScope}`, recentSearches),
    ]).catch(() => {});
    await refreshVaultStats();
  }, [recentSearches, refreshVaultStats, storageScope, subscribedArtists, userPlaylists]);

  const handleRemoveDownloads = useCallback(async () => {
    await handlePurgeCache();
  }, [handlePurgeCache]);

  const handleUpdateDisplayName = useCallback((newName: string) => {
    const trimmed = newName.trim().slice(0, 60);
    if (!trimmed) return;
    setDisplayName(trimmed);
    setNamePromptOpen(false);
    try {
      localStorage.setItem(DISPLAY_NAME_STORAGE_KEY, trimmed);
    } catch {
      // ignore storage errors
    }
  }, []);

  const handleToggleSubscribeArtist = useCallback(
    async (artistTarget: { id?: string; name: string; thumbnail?: string; subscriberText?: string }) => {
      const cleanName = stripTopicSuffix(artistTarget.name).trim() || artistTarget.name.trim() || 'Artist';
      const rawIdentifier = (artistTarget.id || cleanName).trim();
      const artistId = normalizeLocalId(rawIdentifier);
      const normalizedNameKey = cleanName.toLowerCase();
      const existing =
        subscribedArtistMap.get(artistId) ||
        (artistTarget.id ? subscribedArtistMap.get(artistTarget.id) : undefined) ||
        subscribedArtistMap.get(normalizedNameKey);

      if (existing) {
        setSubscribedArtists((prev) =>
          prev.filter(
            (a) =>
              a.id !== existing.id &&
              a.id !== artistId &&
              stripTopicSuffix(a.name).toLowerCase().trim() !== normalizedNameKey
          )
        );
        setNotice(`Unsubscribed from ${cleanName}`);
      } else {
        const cleanThumb =
          artistTarget.thumbnail &&
          !artistTarget.thumbnail.startsWith('data:') &&
          !artistTarget.thumbnail.startsWith('blob:')
            ? artistTarget.thumbnail
            : undefined;
        const newArtist: SubscribedArtist = {
          id: artistId,
          name: cleanName,
          thumbnail: cleanThumb || artistTarget.thumbnail,
          subscriberText: artistTarget.subscriberText,
          subscribedAt: Date.now(),
        };
        setSubscribedArtists((prev) => [
          newArtist,
          ...prev.filter(
            (a) =>
              a.id !== artistId &&
              stripTopicSuffix(a.name).toLowerCase().trim() !== normalizedNameKey
          ),
        ]);
        setNotice(`Subscribed to ${cleanName}. Saved to your Library.`);
      }
    },
    [subscribedArtistMap]
  );

  const navigateToPage = useCallback(
    (nextPage: PageId) => {
      setSearchOpen(false);
      if (nextPage !== 'playlists') setRemotePlaylist(null);
      setActivePage(nextPage);
      setNavHistory((prev) => {
        const sliced = prev.slice(0, navIndex + 1);
        if (sliced[sliced.length - 1] === nextPage) return sliced;
        const updated = [...sliced, nextPage].slice(-20);
        setNavIndex(updated.length - 1);
        return updated;
      });
    },
    [navIndex]
  );

  const canGoBack = navIndex > 0;
  const canGoForward = navIndex < navHistory.length - 1;



  const handleToggleOfflineMode = useCallback(() => {
    const nextOffline = !settings.offlineMode;
    setSettings((prev) => ({ ...prev, offlineMode: nextOffline }));
    if (nextOffline) {
      navigateToPage('downloads');
      setNotice('Switched to Offline mode. Viewing Downloads cache.');
    } else {
      setNotice('Switched to Online mode.');
    }
  }, [navigateToPage, settings.offlineMode]);

  const handleNavBack = useCallback(() => {
    if (!canGoBack) return;
    const nextIdx = navIndex - 1;
    const target = navHistory[nextIdx];
    setNavIndex(nextIdx);
    setActivePage(target);
    if (target !== 'playlists') setRemotePlaylist(null);
  }, [canGoBack, navHistory, navIndex]);

  const handleNavForward = useCallback(() => {
    if (!canGoForward) return;
    const nextIdx = navIndex + 1;
    const target = navHistory[nextIdx];
    setNavIndex(nextIdx);
    setActivePage(target);
    if (target !== 'playlists') setRemotePlaylist(null);
  }, [canGoForward, navHistory, navIndex]);

  useEffect(() => {
    if (settings.fullplayer === false && nowPlayingOpen) {
      setNowPlayingOpen(false);
    }
  }, [settings.fullplayer, nowPlayingOpen]);

  useEffect(() => {
    const activeTheme = settings.theme === 'light' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', activeTheme);
  }, [settings.theme]);

  const activeAlert = player.playbackError || notice;

  return (
    <div
      data-theme={settings.theme === 'light' ? 'light' : 'dark'}
      className="fixed inset-0 w-full h-full bg-[var(--luna-canvas)] text-white flex p-2 gap-2 overflow-hidden transition-colors duration-200"
    >
      {/* Floating Search Overlay */}
      <SearchOverlay
        isOpen={searchOpen}
        isOffline={effectiveOffline}
        onClose={() => setSearchOpen(false)}
        recentSearches={recentSearches}
        onAddRecentSearch={handleAddRecentSearch}
        onRemoveRecentSearch={handleRemoveRecentSearch}
        onClearRecentSearches={handleClearRecentSearches}
        onPlayTrack={handlePlayTrack}
        likedMap={likedMap}
        onToggleLike={handleToggleLike}
        userPlaylists={userPlaylists}
        onAddToPlaylist={handleAddToPlaylist}
        onOpenRemotePlaylist={handleOpenRemotePlaylist}
        onOpenArtist={(a) => void handleOpenArtist(a)}
        monochromeArtwork={settings.monochromeArtwork}
        audioQuality={settings.audioQuality}
        instancePreset={settings.instancePreset}
      />

      {/* First-Launch Display Name Prompt */}
      <WelcomeNameModal
        isOpen={namePromptOpen}
        onSaveName={handleUpdateDisplayName}
      />

      {/* Left Pure-Black Navigation Column */}
      <SidebarSlider
        activePage={activePage}
        searchOpen={searchOpen}
        onSelectPage={navigateToPage}
        onOpenSearch={() => setSearchOpen((prev) => !prev)}
      />

      {/* Right Column: Slim Top Window Strip + Floating Ash-Gray Page Viewport + Floating Miniplayer */}
      <div className="flex-1 flex flex-col gap-2 min-w-0 overflow-hidden">
        {/* Top App Strip with Back/Forward & Window Controls (Minimize / Maximize / Close) */}
        <header
          data-tauri-drag-region
          className="h-6 flex items-center justify-between px-1 shrink-0 select-none"
        >
          <div className="flex items-center gap-0.5">
            <button
              type="button"
              onClick={handleNavBack}
              disabled={!canGoBack}
              title="Back"
              aria-label="Go back"
              className="w-6 h-6 rounded flex items-center justify-center text-[#9E9E9E] hover:text-white hover:bg-[#161616] disabled:opacity-30 disabled:hover:bg-transparent cursor-pointer transition-colors"
            >
              <ChevronLeft className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={handleNavForward}
              disabled={!canGoForward}
              title="Forward"
              aria-label="Go forward"
              className="w-6 h-6 rounded flex items-center justify-center text-[#9E9E9E] hover:text-white hover:bg-[#161616] disabled:opacity-30 disabled:hover:bg-transparent cursor-pointer transition-colors"
            >
              <ChevronRight className="w-3.5 h-3.5" />
            </button>
          </div>

          <div className="flex items-center gap-0.5">
            <button
              type="button"
              onClick={() =>
                void minimizeAppWindow(() => {
                  setQueueOpen(false);
                  setSearchOpen(false);
                })
              }
              title="Minimize"
              aria-label="Minimize window"
              className="w-7 h-6 rounded flex items-center justify-center text-[#9E9E9E] hover:text-white hover:bg-[#1A1A1A] cursor-pointer transition-colors"
            >
              <Minus className="w-3 h-3" />
            </button>
            <button
              type="button"
              onClick={() => void toggleMaximizeAppWindow()}
              title="Maximize"
              aria-label="Maximize window"
              className="w-7 h-6 rounded flex items-center justify-center text-[#9E9E9E] hover:text-white hover:bg-[#1A1A1A] cursor-pointer transition-colors"
            >
              <Square className="w-2.5 h-2.5" />
            </button>
            <button
              type="button"
              onClick={() =>
                void closeAppWindow(() => {
                  setSearchOpen(false);
                  setQueueOpen(false);
                  navigateToPage('home');
                })
              }
              title="Close"
              aria-label="Close window"
              className="w-7 h-6 rounded flex items-center justify-center text-[#9E9E9E] hover:text-white hover:bg-red-600/80 cursor-pointer transition-colors"
            >
              <X className="w-3 h-3" />
            </button>
          </div>
        </header>

        <div className="flex-1 flex min-h-0 gap-2 overflow-hidden">
          <div className="flex-1 flex flex-col min-w-0 bg-[var(--luna-surface)] rounded-xl overflow-hidden relative transition-colors duration-200">
            {activeAlert && (
              <div className="px-6 py-2.5 bg-[#1A1A1A] border-b border-white/10 flex items-center justify-between gap-4 text-xs text-zinc-200 shrink-0">
                <span className="flex items-center gap-2 min-w-0">
                  <AlertCircle className="w-4 h-4 text-white shrink-0" />
                  <span className="min-w-0">{activeAlert}</span>
                </span>
                <div className="flex items-center gap-2 shrink-0 flex-wrap justify-end">
                  {player.playbackError && player.currentTrack && !player.isPlaying && (
                    <button
                      type="button"
                      onClick={() => {
                        const current = player.currentTrack;
                        if (!current) return;
                        player.clearError();
                        setNotice(null);
                        handlePlayTrack(current, player.queue);
                      }}
                      className="px-2.5 py-1 rounded-md bg-white/10 text-zinc-200 hover:bg-white/20 transition-colors cursor-pointer"
                    >
                      Retry
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => {
                      player.clearError();
                      setNotice(null);
                    }}
                    aria-label="Dismiss alert"
                    className="text-zinc-400 hover:text-white cursor-pointer"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>
              </div>
            )}

            <main
              ref={mainScrollRef}
              tabIndex={-1}
              className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden overscroll-none no-scrollbar outline-none"
            >
              {activePage === 'home' && (() => {
                const homeSyncPending =
                  !effectiveOffline &&
                  (!vaultReady || loadedScope !== storageScope || !initialHomeFeedSettled);
                const hasPersonalHistoryForHome =
                  forYouTracks.length > 0 ||
                  (loadedScope !== storageScope &&
                    (() => {
                      try {
                        return localStorage.getItem(`luna_has_jbi_${storageScope}`) === '1';
                      } catch {
                        return false;
                      }
                    })());

                return (
                <HomePage
                  tracks={homeTracks}
                  playlistRows={homePlaylistRows}
                  playlists={homePlaylists}
                  hasPersonalHistory={hasPersonalHistoryForHome}
                  forYouTracks={forYouTracks}
                  loading={homeLoading || homeSyncPending}
                  loadingMore={homeLoadingMore}
                  hasMore={homeHasMore}
                  error={homeError}
                  isOffline={effectiveOffline}
                  offlineModeEnabled={settings.offlineMode}
                  onGoOnline={() => setSettings((prev) => ({ ...prev, offlineMode: false }))}
                  onRefresh={() => void fetchHomeFeed(true)}
                  onFetchMore={() => void fetchMoreHomeFeed()}
                  currentTrackId={player.currentTrack?.id}
                  isPlaying={player.isPlaying}
                  onPlayTrack={handlePlayTrack}
                  onTogglePlay={player.togglePlay}
                  likedMap={likedMap}
                  onToggleLike={handleToggleLike}
                  userPlaylists={userPlaylists}
                  onAddToPlaylist={handleAddToPlaylist}
                  onOpenRemotePlaylist={handleOpenRemotePlaylist}
                  monochromeArtwork={settings.monochromeArtwork}
                  audioQuality={settings.audioQuality}
                  instancePreset={settings.instancePreset}
                  snowfallPaused={nowPlayingOpen || searchOpen}
                />
                );
              })()}

                {activePage === 'library' && (
                  <LibraryPage
                    likedEntries={likedEntries}
                    downloadedEntries={downloadedEntries}
                    downloadedMap={downloadedMap}
                    userPlaylists={userPlaylists}
                    recentTracks={recentTracks}
                    subscribedArtists={subscribedArtists}
                    vaultStats={vaultStats}
                    currentTrackId={player.currentTrack?.id}
                    isPlaying={player.isPlaying}
                    onPlayTrack={handlePlayTrack}
                    onTogglePlay={player.togglePlay}
                    likedMap={likedMap}
                    onToggleLike={handleToggleLike}
                    onAddToPlaylist={handleAddToPlaylist}
                    onAddToQueue={handleAddTracksToQueue}
                    onNavigate={navigateToPage}
                    onOpenSearch={() => setSearchOpen(true)}
                    onSelectPlaylist={(id) => {
                      setRemotePlaylist(null);
                      setSelectedPlaylistId(id);
                    }}
                    onOpenArtist={(a) => void handleOpenArtist(a)}
                    monochromeArtwork={settings.monochromeArtwork}
                    onRemoveFromRecent={handleRemoveFromRecent}
                    onClearAllRecent={handleClearAllRecent}
                  />
                )}

                {activePage === 'liked' && (
                  <LikedPage
                    likedEntries={likedEntries}
                    likedMap={likedMap}
                    downloadedMap={downloadedMap}
                    isOffline={effectiveOffline}
                    currentTrackId={player.currentTrack?.id}
                    isPlaying={player.isPlaying}
                    onPlayTrack={handlePlayTrack}
                    onTogglePlay={player.togglePlay}
                    onToggleLike={handleToggleLike}
                    onDownloadTrack={handleDownloadTrack}
                    onAddToQueue={handleAddTracksToQueue}
                    userPlaylists={userPlaylists}
                    onAddToPlaylist={handleAddToPlaylist}
                    onGoSearch={() => setSearchOpen(true)}
                    monochromeArtwork={settings.monochromeArtwork}
                  />
                )}

                {activePage === 'downloads' && (
                  <DownloadsPage
                    downloadedEntries={downloadedEntries}
                    isOffline={effectiveOffline}
                    offlineModeEnabled={settings.offlineMode}
                    onToggleOfflineMode={handleToggleOfflineMode}
                    currentTrackId={player.currentTrack?.id}
                    isPlaying={player.isPlaying}
                    onPlayTrack={handlePlayTrack}
                    onTogglePlay={player.togglePlay}
                    onRemoveDownload={handleRemoveDownloadTrack}
                    onRemoveAudio={(t) => {
                      upsertDownloadEntry(t, (e) => ({
                        ...e,
                        hasAudio: false,
                        cachingAudio: false,
                        encryptedBytes: 0,
                        cacheStatus: 'metadata_encrypted',
                      }));
                      void removeTrackAudioOnly(t.id)
                        .catch(() => {})
                        .finally(() => {
                          void refreshVaultStats();
                        });
                    }}
                    onRemoveArtwork={(t) => {
                      upsertDownloadEntry(t, (e) => ({
                        ...e,
                        hasArtwork: false,
                        cachingArtwork: false,
                      }));
                      const skipArtKeys = new Set<string>();
                      for (const entry of downloadedEntriesRef.current) {
                        if (entry.track.id === t.id) continue;
                        for (const k of getTrackArtworkCandidates(entry.track).keys) {
                          skipArtKeys.add(k);
                        }
                      }
                      void removeTrackArtworkOnly(t, skipArtKeys)
                        .catch(() => {})
                        .finally(() => {
                          void refreshVaultStats();
                        });
                    }}
                    onRemoveArtistImage={(t) => {
                      const lockKey = cleanArtistLookupName(t.artist).toLowerCase();
                      setDownloadedEntries((prev) =>
                        prev.map((e) =>
                          e.track.id === t.id ||
                          (lockKey && cleanArtistLookupName(e.track.artist).toLowerCase() === lockKey)
                            ? { ...e, hasArtistImage: false, cachingArtistImage: false }
                            : e
                        )
                      );
                      evictArtistAvatarCache(t.artist);
                      void removeTrackArtistImageOnly(t.artist)
                        .catch(() => {})
                        .finally(() => {
                          void refreshVaultStats();
                        });
                    }}
                    onRemoveLyrics={(t) => {
                      upsertDownloadEntry(t, (e) => ({
                        ...e,
                        hasLyrics: false,
                        cachingLyrics: false,
                      }));
                      void removeTrackLyricsOnly(t.id)
                        .catch(() => {})
                        .finally(() => {
                          void refreshVaultStats();
                        });
                    }}
                    onSyncUncached={handleSyncUncached}
                    isDownloadingOffline={isOfflineDownloadActive}
                    downloadsPaused={downloadsPaused}
                    onCacheTrack={(t) => void cacheTrackAudioToVault(t)}
                    onCacheAudio={(t) => void cacheAudioOnlyToVault(t, true)}
                    onCacheArtwork={(t) => void cacheArtworkOnlyToVault(t)}
                    onCacheArtistImage={(t) => void cacheArtistImageOnlyToVault(t)}
                    onCacheLyrics={(t) => void cacheLyricsOnlyToVault(t)}
                    onAddToQueue={handleAddTracksToQueue}
                    onGoSearch={() => setSearchOpen(true)}
                    monochromeArtwork={settings.monochromeArtwork}
                  />
                )}

                {activePage === 'playlists' && (
                  <PlaylistsPage
                    playlists={userPlaylists}
                    selectedPlaylistId={selectedPlaylistId}
                    onSelectPlaylist={setSelectedPlaylistId}
                    remotePlaylist={remotePlaylist}
                    onClearRemotePlaylist={() => setRemotePlaylist(null)}
                    onCreatePlaylist={handleCreatePlaylist}
                    onImportYouTubePlaylist={handleImportYouTubePlaylist}
                    onDeletePlaylist={handleDeletePlaylist}
                    onRemoveTrackFromPlaylist={handleRemoveTrackFromPlaylist}
                    onSaveRemotePlaylistLocally={handleSaveRemotePlaylistLocally}
                    onAddToQueue={handleAddTracksToQueue}
                    currentTrackId={player.currentTrack?.id}
                    isPlaying={player.isPlaying}
                    onPlayTrack={(track, queue, mixPlaylistId) =>
                      handlePlayTrack(track, queue, mixPlaylistId ? { mixPlaylistId } : undefined)
                    }
                    onTogglePlay={player.togglePlay}
                    likedMap={likedMap}
                    onToggleLike={handleToggleLike}
                    onAddToPlaylist={handleAddToPlaylist}
                    playlistMixStore={playlistMixStore}
                    trackMixMeta={trackMixMeta}
                    onUpdatePlaylistMix={handleUpdatePlaylistMix}
                    onUpdateTrackMixMeta={handleUpdateTrackMixMeta}
                    monochromeArtwork={settings.monochromeArtwork}
                    instancePreset={settings.instancePreset}
                    audioQuality={settings.audioQuality}
                    isOffline={effectiveOffline}
                  />
                )}

                {activePage === 'artist' && artistPageState && (
                  <ArtistPage
                    artistName={artistPageState.name}
                    details={artistPageState.details}
                    loading={artistPageState.loading}
                    error={artistPageState.error}
                    onRetry={() =>
                      void handleOpenArtist({
                        id: artistPageState.id,
                        name: artistPageState.name,
                      })
                    }
                    onBack={() => (canGoBack ? handleNavBack() : navigateToPage('home'))}
                    currentTrackId={player.currentTrack?.id}
                    isPlaying={player.isPlaying}
                    onPlayTrack={handlePlayTrack}
                    onTogglePlay={player.togglePlay}
                    likedMap={likedMap}
                    onToggleLike={handleToggleLike}
                    userPlaylists={userPlaylists}
                    onAddToPlaylist={handleAddToPlaylist}
                    onOpenRemotePlaylist={handleOpenRemotePlaylist}
                    onOpenArtist={(a) => void handleOpenArtist(a)}
                    monochromeArtwork={settings.monochromeArtwork}
                    isSubscribed={Boolean(
                      (artistPageState.id &&
                        (subscribedArtistMap.has(artistPageState.id) ||
                          subscribedArtistMap.has(normalizeLocalId(artistPageState.id)))) ||
                        subscribedArtistMap.has(stripTopicSuffix(artistPageState.name).toLowerCase().trim())
                    )}
                    onToggleSubscribe={() =>
                      void handleToggleSubscribeArtist({
                        id: artistPageState.id,
                        name: artistPageState.name,
                        thumbnail:
                          artistPageState.details?.thumbnail ||
                          artistPageState.details?.bannerUrl ||
                          artistPageState.details?.topTracks?.[0]?.thumbnail,
                        subscriberText: artistPageState.details?.subscriberText || 'Artist',
                      })
                    }
                  />
                )}

                {activePage === 'settings' && (
                  <SettingsPage
                    settings={settings}
                    onUpdateSettings={(patch) => setSettings((prev) => ({ ...prev, ...patch }))}
                    onResetSettings={() => setSettings(DEFAULT_SETTINGS)}
                    eqPreset={player.eqPreset}
                    onApplyEqPreset={player.applyEqPreset}
                    playbackRate={player.playbackRate}
                    onSetPlaybackRate={player.setPlaybackRate}
                    vaultStats={vaultStats}
                    apiStatus={apiStatus}
                    onRefreshStats={() => void refreshVaultStats()}
                    onVerifyVault={verifyVaultRoundtrip}
                    onPurgeCache={handlePurgeCache}
                    onRemoveDownloads={handleRemoveDownloads}
                    displayName={displayName}
                    onUpdateDisplayName={handleUpdateDisplayName}
                    streamStats={streamStats}
                    recentTracks={recentTracks}
                    userPlaylists={userPlaylists}
                    currentTrack={player.currentTrack}
                    isPlaying={player.isPlaying}
                    currentTime={player.currentTime}
                    duration={player.duration}
                    onPlayTrack={handlePlayTrack}
                    onTogglePlay={player.togglePlay}
                    onNavigatePlaylists={() => navigateToPage('playlists')}
                    appVersion={appVersion}
                    updateChecking={updateChecking}
                    availableUpdateVersion={availableUpdate?.version ?? null}
                    updateInstalling={updateInstalling}
                    updateProgress={updateProgress?.percent ?? null}
                    updateStatusText={updateStatusText}
                    onCheckForUpdates={() => void handleCheckForUpdates(false)}
                    onInstallUpdate={() => void handleInstallUpdate()}
                    requestedSection={requestedSettingsSection}
                  />
                )}
            </main>
          </div>

          {/* Optional Right Queue Panel */}
          {queueOpen && (
            <QueueDrawer
              queue={player.queue}
              currentTrackId={player.currentTrack?.id}
              monochromeArtwork={settings.monochromeArtwork}
              suggestLoading={queueSuggestLoading}
              onClose={() => setQueueOpen(false)}
              onPlayTrack={(t) =>
                handlePlayTrack(
                  t,
                  player.queue,
                  activeMixPlaylistIdRef.current
                    ? { mixPlaylistId: activeMixPlaylistIdRef.current }
                    : undefined
                )
              }
              onReorderQueue={player.reorderQueue}
              onRemoveFromQueue={player.removeFromQueue}
              onClearAll={() => player.clearQueue({ keepCurrent: false })}
            />
          )}
        </div>

        {/* Floating Ash-Gray Miniplayer */}
        {(settings.miniplayer ?? true) && (
          <PlayerBar
            currentTrack={player.currentTrack}
            isPlaying={player.isPlaying}
            isBuffering={player.isBuffering}
            currentTime={player.currentTime}
            duration={player.duration}
            volume={player.volume}
            playbackRate={player.playbackRate}
            eqPreset={player.eqPreset}
            eqGains={player.eqGains}
            playbackOrigin={player.playbackOrigin}
            shuffle={player.shuffle}
            repeat={player.repeat}
            sleepTimerMode={player.sleepTimerMode}
            sleepTimerRemainingSec={player.sleepTimerRemainingSec}
            isLiked={Boolean(player.currentTrack && likedMap.has(player.currentTrack.id))}
            downloadEntry={player.currentTrack ? downloadedMap.get(player.currentTrack.id) ?? null : null}
            monochromeArtwork={settings.monochromeArtwork}
            allowFullplayer={settings.fullplayer ?? true}
            simplified={Boolean(settings.simplifyMiniplayer)}
            queueOpen={queueOpen}
            nowPlayingOpen={nowPlayingOpen}
            onTogglePlay={player.togglePlay}
            onPrev={player.prevTrack}
            onNext={player.nextTrack}
            onSeek={player.seek}
            onVolume={player.setVolume}
            onSetPlaybackRate={player.setPlaybackRate}
            onApplyEqPreset={player.applyEqPreset}
            onSetEqBand={player.setEqBand}
            onSetSleepTimerMinutes={player.setSleepTimerMinutes}
            onSetSleepTimerEndOfTrack={player.setSleepTimerEndOfTrack}
            onClearSleepTimer={player.clearSleepTimer}
            onToggleShuffle={() => player.setShuffle((s) => !s)}
            onCycleRepeat={() =>
              player.setRepeat((r) => (r === 'off' ? 'all' : r === 'all' ? 'one' : 'off'))
            }
            onToggleLike={handleToggleLike}
            onDownloadTrack={handleDownloadTrack}
            onOpenSettings={() => {
              setNowPlayingOpen(false);
              navigateToPage('settings');
            }}
            onToggleQueue={() => setQueueOpen((q) => !q)}
            onToggleNowPlaying={() => {
              if (settings.fullplayer !== false) {
                setNowPlayingOpen((n) => !n);
              }
            }}
            onOpenArtist={(artistName) => void handleOpenArtist({ name: artistName })}
          />
        )}
      </div>

      {/* Desktop Auto-Update Banner */}
      <UpdateBanner
        update={updateBannerDismissed ? null : availableUpdate}
        installing={updateInstalling}
        progress={updateProgress}
        error={updateError}
        onInstall={() => void handleInstallUpdate()}
        onDismiss={() => setUpdateBannerDismissed(true)}
      />

      {/* Fullscreen Fullplayer with LRCLIB Synced Lyrics */}
      <FullPlayer
        isOpen={(settings.fullplayer ?? true) && nowPlayingOpen}
        currentTrack={player.currentTrack}
        isPlaying={player.isPlaying}
        isBuffering={player.isBuffering}
        isOffline={effectiveOffline}
        currentTime={player.currentTime}
        duration={player.duration}
        volume={player.volume}
        playbackOrigin={player.playbackOrigin}
        shuffle={player.shuffle}
        repeat={player.repeat}
        isLiked={Boolean(player.currentTrack && likedMap.has(player.currentTrack.id))}
        downloadEntry={player.currentTrack ? downloadedMap.get(player.currentTrack.id) ?? null : null}
        monochromeArtwork={settings.monochromeArtwork}
        lyricsProvider={settings.lyricsProvider ?? 'lrclib'}
        autoScrollLyrics={settings.autoScrollLyrics ?? true}
        lyricsFont={settings.lyricsFont ?? 'outfit'}
        lyricsFontSize={settings.lyricsFontSize ?? 'medium'}
        onChangeLyricsProvider={(provider) =>
          setSettings((prev) => ({ ...prev, lyricsProvider: provider }))
        }
        onClose={() => setNowPlayingOpen(false)}
        onTogglePlay={player.togglePlay}
        onPrev={player.prevTrack}
        onNext={player.nextTrack}
        onSeek={player.seek}
        onVolume={player.setVolume}
        onToggleShuffle={() => player.setShuffle((s) => !s)}
        onCycleRepeat={() =>
          player.setRepeat((r) => (r === 'off' ? 'all' : r === 'all' ? 'one' : 'off'))
        }
        onToggleLike={handleToggleLike}
        onDownloadTrack={handleDownloadTrack}
        onOpenArtist={(artistName) => void handleOpenArtist({ name: artistName })}
      />
    </div>
  );
}
