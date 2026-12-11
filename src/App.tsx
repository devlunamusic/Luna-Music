import { listen } from '@tauri-apps/api/event';
import { AlertCircle, ChevronLeft, ChevronRight, Minus, Square, X } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { evictArtistAvatarCache } from './components/ArtistAvatar';
import { ArtworkImage } from './components/ArtworkImage';
import { AuthModal } from './components/AuthModal';
import { FullPlayer } from './components/FullPlayer';
import { PlayerBar } from './components/PlayerBar';
import { SearchOverlay } from './components/SearchOverlay';
import { SidebarSlider } from './components/SidebarSlider';
import { HomePage } from './components/pages/HomePage';
import { ArtistPage } from './components/pages/ArtistPage';
import { DownloadsPage } from './components/pages/DownloadsPage';
import { LibraryPage } from './components/pages/LibraryPage';
import { LikedPage } from './components/pages/LikedPage';
import { PlaylistsPage } from './components/pages/PlaylistsPage';
import { ProfileModal } from './components/ProfileModal';
import { SettingsPage, type SettingsSectionId } from './components/pages/SettingsPage';
import { UpdateBanner } from './components/UpdateBanner';
import { useAudioPlayer } from './hooks/useAudioPlayer';
import {
  auth,
  db,
  disableNetwork,
  enableNetwork,
  isFirestoreOfflineError,
  onAuthStateChanged,
  signOut,
  testConnection,
  type User,
} from './lib/firebase';
import {
  addTrackToPlaylistInCloud,
  clearAllStreamHistoryInCloud,
  clearSearchHistoryInCloud,
  createPlaylistInCloud,
  deletePlaylistInCloud,
  ensureUserProfile,
  FirestoreOfflineError,
  loadProfileStatsFromCloud,
  loadSubscribedArtistsFromCloud,
  loadUserAccountData,
  recordSearchHistoryInCloud,
  recordStreamHistoryInCloud,
  removeLikedTrackFromCloud,
  removeSearchHistoryItemInCloud,
  removeStreamHistoryItemInCloud,
  removeTrackFromPlaylistInCloud,
  sanitizeFirestoreId,
  saveLikedTrackToCloud,
  saveSubscribedArtistToCloud,
  removeSubscribedArtistFromCloud,
  subscribeLikedTracksFromCloud,
  syncLocalUserDataToCloud,
} from './lib/userDataService';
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
  openSystemUrlNative,
  openYoutubeBrowserNative,
  openYoutubeSigninNative,
  purgeAllEncryptedCache,
  removeEncryptedAudio,
  removeTrackArtistImageOnly,
  removeTrackAudioOnly,
  removeTrackArtworkOnly,
  removeTrackCacheAssets,
  removeTrackLyricsOnly,
  saveCachedTrackLyrics,
  saveEncryptedState,
  saveTrackMetadataToCache,
  setYoutubeCookieSourceNative,
  syncYoutubeWebviewCookiesNative,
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
  type YoutubeCookieSource,
} from './types/music';

const DEFAULT_SETTINGS: AppSettings = {
  offlineMode: false,
  audioQuality: 'best',
  downloadQuality: 'best',
  skipSilence: true,
  autoMix: false,
  audioNormalization: true,
  instancePreset: 'auto',
  monochromeArtwork: false,
  downloadLimitGb: 2,
  maxCacheLimitGb: 1,
  showCachedInLibrary: true,
  theme: 'dark',
  miniplayer: true,
  fullplayer: true,
};

const PLAYLIST_COVERS = [
  '/src/assets/images/cover_luna_midnight_1796386417472.jpg',
  '/src/assets/images/cover_luna_solar_1796386416997.jpg',
  '/src/assets/images/cover_luna_synth_1796386417774.jpg',
];

function getVaultScope(uid?: string | null): string {
  if (!uid) return 'guest';
  const cleaned = uid.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 40);
  return cleaned || 'guest';
}

const PREV_TOP_TRACK_IDS_KEY = 'luna_prev_top_track_ids_v1';
const LAST_ACTIVE_SCOPE_KEY = 'luna_last_active_scope';

interface PendingLikeRecord {
  track: Track;
  likedAt: number;
}

function trySanitizeTrackId(id: string): string {
  try {
    return sanitizeFirestoreId(id);
  } catch {
    return id;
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

function readPendingLikes(scope: string): Record<string, PendingLikeRecord> {
  try {
    const raw = localStorage.getItem(`luna_pending_likes_${scope}`);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, PendingLikeRecord>;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function writePendingLikes(scope: string, map: Record<string, PendingLikeRecord>): void {
  try {
    const keys = Object.keys(map);
    if (keys.length === 0) {
      localStorage.removeItem(`luna_pending_likes_${scope}`);
    } else {
      localStorage.setItem(`luna_pending_likes_${scope}`, JSON.stringify(map));
    }
  } catch {
    // ignore storage errors
  }
}

function readPendingUnlikes(scope: string): string[] {
  try {
    const raw = localStorage.getItem(`luna_pending_unlikes_${scope}`);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string' && Boolean(id)) : [];
  } catch {
    return [];
  }
}

function writePendingUnlikes(scope: string, ids: string[]): void {
  try {
    if (ids.length === 0) {
      localStorage.removeItem(`luna_pending_unlikes_${scope}`);
    } else {
      localStorage.setItem(`luna_pending_unlikes_${scope}`, JSON.stringify(Array.from(new Set(ids))));
    }
  } catch {
    // ignore storage errors
  }
}

function recordPendingLike(scope: string, track: Track, likedAt: number): void {
  const likes = readPendingLikes(scope);
  likes[track.id] = { track, likedAt };
  writePendingLikes(scope, likes);

  const safeId = trySanitizeTrackId(track.id);
  const unlikes = readPendingUnlikes(scope).filter((id) => id !== track.id && id !== safeId);
  writePendingUnlikes(scope, unlikes);
}

function clearPendingLike(scope: string, trackId: string): void {
  const likes = readPendingLikes(scope);
  const safeId = trySanitizeTrackId(trackId);
  if (!(trackId in likes) && !(safeId in likes)) return;
  delete likes[trackId];
  delete likes[safeId];
  writePendingLikes(scope, likes);
}

function recordPendingUnlike(scope: string, trackId: string): void {
  clearPendingLike(scope, trackId);
  const unlikes = readPendingUnlikes(scope);
  if (!unlikes.includes(trackId)) {
    unlikes.push(trackId);
    writePendingUnlikes(scope, unlikes);
  }
}

function clearPendingUnlike(scope: string, trackId: string): void {
  const safeId = trySanitizeTrackId(trackId);
  const next = readPendingUnlikes(scope).filter((id) => id !== trackId && id !== safeId);
  writePendingUnlikes(scope, next);
}

function readKnownCloudLikedIds(scope: string): Set<string> | null {
  try {
    const raw = localStorage.getItem(`luna_cloud_known_liked_${scope}`);
    if (raw === null) return null;
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    return new Set(parsed.filter((id): id is string => typeof id === 'string'));
  } catch {
    return null;
  }
}

function writeKnownCloudLikedIds(scope: string, ids: Iterable<string>): void {
  try {
    localStorage.setItem(
      `luna_cloud_known_liked_${scope}`,
      JSON.stringify(Array.from(new Set(ids)))
    );
  } catch {
    // ignore storage errors
  }
}

function addKnownCloudLikedId(scope: string, trackId: string): void {
  const existing = readKnownCloudLikedIds(scope) ?? new Set<string>();
  existing.add(trySanitizeTrackId(trackId));
  writeKnownCloudLikedIds(scope, existing);
}

function removeKnownCloudLikedId(scope: string, trackId: string): void {
  const existing = readKnownCloudLikedIds(scope);
  if (!existing) return;
  existing.delete(trackId);
  existing.delete(trySanitizeTrackId(trackId));
  writeKnownCloudLikedIds(scope, existing);
}

function reconcileLikedWithPending(cloudLiked: LikedTrackEntry[], scope: string): LikedTrackEntry[] {
  const pendingLikes = readPendingLikes(scope);
  const pendingUnlikesList = readPendingUnlikes(scope);
  const pendingUnlikeSet = new Set<string>();
  for (const id of pendingUnlikesList) {
    pendingUnlikeSet.add(id);
    pendingUnlikeSet.add(trySanitizeTrackId(id));
  }

  const merged = new Map<string, LikedTrackEntry>();
  for (const entry of cloudLiked) {
    if (!entry?.track?.id) continue;
    const safeId = trySanitizeTrackId(entry.track.id);
    if (pendingUnlikeSet.has(entry.track.id) || pendingUnlikeSet.has(safeId)) continue;
    merged.set(safeId, normalizeLikedEntry(entry));
  }

  for (const pending of Object.values(pendingLikes)) {
    if (!pending?.track?.id) continue;
    const safeId = trySanitizeTrackId(pending.track.id);
    if (pendingUnlikeSet.has(pending.track.id) || pendingUnlikeSet.has(safeId)) continue;
    if (!merged.has(safeId)) {
      merged.set(safeId, normalizeLikedEntry({
        track: pending.track,
        likedAt: pending.likedAt,
        cacheStatus: 'none',
        encryptedBytes: 0,
      }));
    }
  }

  return Array.from(merged.values()).sort((a, b) => b.likedAt - a.likedAt);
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
    localStorage.setItem(LAST_ACTIVE_SCOPE_KEY, scope);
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
  const [authModalOpen, setAuthModalOpen] = useState(false);
  const [profileOpen, setProfileOpen] = useState(false);
  const mainScrollRef = useRef<HTMLElement | null>(null);

  const [currentUser, setCurrentUser] = useState<User | null>(null);
  const [authReady, setAuthReady] = useState(false);
  const [loadedScope, setLoadedScope] = useState<string | null>(null);

  const [browserOnline, setBrowserOnline] = useState(
    typeof navigator !== 'undefined' ? navigator.onLine : true
  );
  const [settings, setSettings] = useState<AppSettings>(DEFAULT_SETTINGS);
  const settingsRef = useRef<AppSettings>(settings);
  settingsRef.current = settings;
  const [vaultReady, setVaultReady] = useState(false);

  const [homeTracks, setHomeTracks] = useState<Track[]>([]);
  const [homePlaylistRows, setHomePlaylistRows] = useState<PlaylistRow[]>([]);
  const [homePlaylists, setHomePlaylists] = useState<PlaylistSummary[]>([]);
  const [homeLoading, setHomeLoading] = useState(true);
  const [homeLoadingMore, setHomeLoadingMore] = useState(false);
  const [homeHasMore, setHomeHasMore] = useState(true);
  const [homeError, setHomeError] = useState<string | null>(null);
  const hasHomeContentRef = useRef(false);
  hasHomeContentRef.current =
    homeTracks.length > 0 && (homePlaylistRows.length > 0 || homePlaylists.length > 0);
  const [profileStatsLoading, setProfileStatsLoading] = useState(false);
  const lastProfileRefreshAtRef = useRef(0);
  const lastArtistsRefreshAtRef = useRef(0);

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
        try {
          map.set(sanitizeFirestoreId(a.id), a);
        } catch {
          // ignore non-standard id
        }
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
  const [recentSearches, setRecentSearches] = useState<Track[]>([]);
  const [localHistoryReadyScope, setLocalHistoryReadyScope] = useState<string | null>(null);
  const personalizedSignatureRef = useRef<string | null>(null);
  const homeTracksRef = useRef<Track[]>(homeTracks);
  homeTracksRef.current = homeTracks;
  const forYouTracks = useMemo(() => recentTracks.slice(0, 10), [recentTracks]);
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
  const [ytSigninPending, setYtSigninPending] = useState(false);
  const [ytSigninBusy, setYtSigninBusy] = useState(false);
  const ytSigninPendingRef = useRef(false);
  ytSigninPendingRef.current = ytSigninPending;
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

  const currentUserRef = useRef<User | null>(currentUser);
  currentUserRef.current = currentUser;

  const effectiveOffline = !browserOnline || settings.offlineMode;
  const storageScope = getVaultScope(currentUser?.uid);
  const cloudUid = !effectiveOffline && currentUser ? currentUser.uid : null;

  const trackPlayCallbackRef = useRef<(track: Track) => void>(() => {});
  const handlePlayerTrackStart = useCallback((track: Track) => {
    trackPlayCallbackRef.current(track);
  }, []);

  const player = useAudioPlayer(settings, effectiveOffline, handlePlayerTrackStart);
  const playerTrackRef = useRef<Track | null>(player.currentTrack);
  playerTrackRef.current = player.currentTrack;
  const playerTimeRef = useRef<number>(player.currentTime);
  playerTimeRef.current = player.currentTime;
  const playerPlayingRef = useRef<boolean>(player.isPlaying);
  playerPlayingRef.current = player.isPlaying;
  const playerQueueRef = useRef<Track[]>(player.queue);
  playerQueueRef.current = player.queue;
  const playerClearErrorRef = useRef(player.clearError);
  playerClearErrorRef.current = player.clearError;
  const retryTrackAfterSigninRef = useRef<(track: Track, queue?: Track[]) => void>(() => {});
  const storageScopeRef = useRef<string>(storageScope);
  storageScopeRef.current = storageScope;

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

  const permissionNoticeShownRef = useRef(false);
  const markPendingCloudSync = useCallback((scope: string) => {
    try {
      localStorage.setItem(`pending_cloud_sync_${scope}`, '1');
    } catch {
      // ignore storage errors
    }
  }, []);

  const reportCloudError = useCallback((err: unknown) => {
    if (err instanceof FirestoreOfflineError || isFirestoreOfflineError(err)) {
      return;
    }
    const msg = err instanceof Error ? err.message : String(err);
    console.error('Cloud sync failed:', err);
    if (
      !permissionNoticeShownRef.current &&
      /missing or insufficient permissions|permission-denied/i.test(msg)
    ) {
      permissionNoticeShownRef.current = true;
      setNotice(
        'Cloud database sync blocked by Firestore permissions in dev-lunamusic. Publish updated Firestore Rules to sync liked songs, playlists & listening stats.'
      );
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
      };
      return [updated, ...prev.filter((s) => s.track.id !== track.id)].slice(0, 200);
    });
    if (cloudUid) {
      void recordStreamHistoryInCloud(cloudUid, track).catch(reportCloudError);
    } else if (currentUserRef.current) {
      markPendingCloudSync(storageScopeRef.current);
    }
  };

  useEffect(() => {
    const unsub = onAuthStateChanged(auth, (user) => {
      const nextScope = getVaultScope(user?.uid);
      try {
        localStorage.setItem(LAST_ACTIVE_SCOPE_KEY, nextScope);
      } catch {
        // ignore
      }
      setCurrentUser(user);
      setAuthReady(true);
    });
    return unsub;
  }, []);

  useEffect(() => {
    if (!vaultReady) return;
    if (effectiveOffline) {
      void disableNetwork(db).catch(() => {});
      return;
    }
    void enableNetwork(db)
      .then(() => testConnection())
      .catch(() => {});
  }, [effectiveOffline, vaultReady]);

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
            echoOnStop: _legacyEcho,
            fadeOutOnStop: _legacyFade,
            echoStyle: _legacyStyle,
            ...cleanSavedSettings
          } = savedSettings as AppSettings & {
            liquidGlassStyle?: unknown;
            echoOnStop?: unknown;
            fadeOutOnStop?: unknown;
            echoStyle?: unknown;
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
    if (!authReady || !vaultReady) return;
    let active = true;
    setLoadedScope(null);
    setSelectedPlaylistId(null);

    (async () => {
      try {
        const [savedLiked, savedPlaylists, savedArtists, savedRecent, savedStats, savedSearches] = await Promise.all([
          currentUser ? loadEncryptedState<LikedTrackEntry[]>(`liked_tracks_${storageScope}`) : Promise.resolve(null),
          currentUser ? loadEncryptedState<UserPlaylist[]>(`user_playlists_${storageScope}`) : Promise.resolve(null),
          currentUser ? loadEncryptedState<SubscribedArtist[]>(`subscribed_artists_${storageScope}`) : Promise.resolve(null),
          loadEncryptedState<Track[]>(`recent_tracks_${storageScope}`),
          loadEncryptedState<StreamHistoryStat[]>(`stream_stats_${storageScope}`),
          loadEncryptedState<Track[]>(`recent_searches_${storageScope}`),
        ]);
        if (!active) return;

        const localLiked: LikedTrackEntry[] =
          currentUser && Array.isArray(savedLiked)
            ? savedLiked.map((entry) => ({
                ...entry,
                cacheStatus: 'none' as const,
                encryptedBytes: 0,
                hasAudio: false,
                hasArtwork: false,
                hasArtistImage: false,
                hasLyrics: false,
                cachingAudio: false,
                cachingArtwork: false,
                cachingArtistImage: false,
                cachingLyrics: false,
              }))
            : [];
        const localPlaylists =
          currentUser && Array.isArray(savedPlaylists)
            ? savedPlaylists.filter((pl) => !(pl.id === 'luna-late-night' && pl.tracks.length === 0))
            : [];
        const localArtists = currentUser && Array.isArray(savedArtists) ? savedArtists : [];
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

        // Restore last listened track immediately from local IndexedDB before waiting on Firestore network sync
        if (!userInteractedPlaybackRef.current) {
          const snap = readLastPlaybackSnapshot(storageScope);
          const candidateTrack =
            localRecent[0] || (snap?.track ? snap.track : null);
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

        if (!effectiveOffline && currentUser) {
          const provider = currentUser.providerData.some((p) => p.providerId === 'google.com')
            ? 'google'
            : 'password';
          try {
            await enableNetwork(db).catch(() => {});
            try {
              await ensureUserProfile(currentUser, provider);
            } catch (profileErr) {
              reportCloudError(profileErr);
            }
            if (!active) return;

            let cloud = await loadUserAccountData(currentUser.uid);
            if (!active) return;

            const pendingLikesAtStart = readPendingLikes(storageScope);
            const pendingUnlikesAtStart = readPendingUnlikes(storageScope);
            const knownCloudIds = readKnownCloudLikedIds(storageScope);
            const cloudLikedIds = new Set(cloud.likedEntries.map((e) => trySanitizeTrackId(e.track.id)));

            // Include any pending likes or unsynced local liked entries
            const localLikedToMergeMap = new Map<string, LikedTrackEntry>();
            for (const entry of localLiked) {
              const safeId = trySanitizeTrackId(entry.track.id);
              const isUnsyncedLocal =
                knownCloudIds === null ||
                (!knownCloudIds.has(entry.track.id) && !knownCloudIds.has(safeId));
              if (!cloudLikedIds.has(safeId) && isUnsyncedLocal) {
                localLikedToMergeMap.set(safeId, entry);
              }
            }
            for (const pending of Object.values(pendingLikesAtStart)) {
              const safeId = trySanitizeTrackId(pending.track.id);
              localLikedToMergeMap.set(safeId, {
                track: pending.track,
                likedAt: pending.likedAt,
                cacheStatus: 'none',
                encryptedBytes: 0,
              });
            }
            const candidateLocalLiked = Array.from(localLikedToMergeMap.values());

            let shouldMergeLocal = false;
            try {
              shouldMergeLocal =
                localStorage.getItem(`pending_cloud_sync_${storageScope}`) === '1' ||
                localStorage.getItem(`cloud_synced_once_${storageScope}`) !== '1' ||
                candidateLocalLiked.length > 0 ||
                pendingUnlikesAtStart.length > 0;
            } catch {
              shouldMergeLocal = candidateLocalLiked.length > 0 || pendingUnlikesAtStart.length > 0;
            }

            if (
              shouldMergeLocal &&
              (candidateLocalLiked.length > 0 ||
                pendingUnlikesAtStart.length > 0 ||
                localPlaylists.length > 0 ||
                localArtists.length > 0 ||
                localStats.length > 0 ||
                localSearches.length > 0)
            ) {
              cloud = await syncLocalUserDataToCloud(
                currentUser.uid,
                {
                  likedEntries: candidateLocalLiked,
                  pendingUnlikeTrackIds: pendingUnlikesAtStart,
                  playlists: localPlaylists,
                  subscribedArtists: localArtists,
                  streamStats: localStats,
                  recentSearches: localSearches,
                },
                cloud
              );
              if (!active) return;
              for (const syncedEntry of candidateLocalLiked) {
                clearPendingLike(storageScope, syncedEntry.track.id);
              }
              for (const unlikedId of pendingUnlikesAtStart) {
                clearPendingUnlike(storageScope, unlikedId);
              }
            }

            writeKnownCloudLikedIds(
              storageScope,
              cloud.likedEntries.map((e) => trySanitizeTrackId(e.track.id))
            );

            try {
              localStorage.setItem(`cloud_synced_once_${storageScope}`, '1');
              localStorage.removeItem(`pending_cloud_sync_${storageScope}`);
            } catch {
              // ignore storage errors
            }

            // Reconcile against any heart toggles made while network sync was in-flight
            const enrichedLiked = reconcileLikedWithPending(cloud.likedEntries, storageScope);
            setLikedEntries(enrichedLiked);
            setUserPlaylists(cloud.playlists);
            setSubscribedArtists(cloud.subscribedArtists || []);
            setRecentTracks(cloud.streamHistory);
            setStreamStats(cloud.streamStats);
            setRecentSearches(cloud.recentSearches);
            likedEntriesRef.current = enrichedLiked;
            recentTracksRef.current = cloud.streamHistory;
            streamStatsRef.current = cloud.streamStats;

            const cloudHasHistory =
              cloud.streamHistory.length > 0 ||
              cloud.streamStats.length > 0 ||
              enrichedLiked.length > 0;
            const cloudTopChanged =
              (Boolean(cloud.streamHistory[0]?.id) &&
                cloud.streamHistory[0]?.id !== localRecent[0]?.id) ||
              (Boolean(cloud.streamStats[0]?.track.id) &&
                cloud.streamStats[0]?.track.id !== localStats[0]?.track.id);
            if (
              !effectiveOffline &&
              cloudHasHistory &&
              (!personalizedSignatureRef.current || cloudTopChanged)
            ) {
              const cloudSeeds = pickHistorySeedTracks(
                cloud.streamHistory,
                cloud.streamStats,
                enrichedLiked
              );
              if (cloudSeeds.length > 0) {
                void getPersonalizedTopTracks(
                  cloudSeeds,
                  settingsRef.current.instancePreset,
                  settingsRef.current.proxyServerUrl
                )
                  .then((suggested) => {
                    if (!active || suggested.length === 0) return;
                    personalizedSignatureRef.current = cloudSeeds.map((s) => s.id).join(',');
                    const seenIds = new Set(suggested.map((t) => t.id));
                    const merged =
                      suggested.length >= 15
                        ? suggested
                        : [
                            ...suggested,
                            ...homeTracksRef.current.filter((t) => !seenIds.has(t.id)),
                          ];
                    setHomeTracks(rotateFreshTopTracks(merged));
                  })
                  .catch(() => {});
              }
            }

            if (cloud.streamHistory.length > 0 && !userInteractedPlaybackRef.current) {
              const cloudTop = cloud.streamHistory[0];
              const snap = readLastPlaybackSnapshot(storageScope);
              const resumeSec =
                snap && snap.trackId === cloudTop.id ? snap.positionSeconds : 0;
              if (!playerTrackRef.current || restoredScopeRef.current !== storageScope) {
                player.restoreTrack(cloudTop, resumeSec, cloud.streamHistory);
                restoredScopeRef.current = storageScope;
                earlyRestoredScopeRef.current = storageScope;
                writeLastPlaybackSnapshot(storageScope, cloudTop, resumeSec);
              } else if (playerTrackRef.current.id === cloudTop.id) {
                player.addToQueue(cloud.streamHistory);
              }
            }
          } catch (err) {
            if (!active) return;
            reportCloudError(err);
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
  }, [
    authReady,
    currentUser,
    effectiveOffline,
    refreshVaultStats,
    reportCloudError,
    storageScope,
    vaultReady,
  ]);

  useEffect(() => {
    if (!vaultReady) return;
    void saveEncryptedState('app_settings_v2', settings);
    void setYoutubeCookieSourceNative(settings.youtubeCookieSource || 'auto');
  }, [settings, vaultReady]);

  useEffect(() => {
    if (!isTauriRuntime()) return;
    let active = true;
    let unlisten: (() => void) | undefined;

    void listen<{
      connected?: boolean;
      cookie_count?: number;
    }>('youtube-auth-updated', (event) => {
      if (!active) return;
      const p = event.payload;
      if (!p?.connected || !ytSigninPendingRef.current) return;

      setYtSigninPending(false);
      playerClearErrorRef.current();
      if (settingsRef.current.youtubeCookieSource === 'none') {
        setSettings((prev) => ({ ...prev, youtubeCookieSource: 'in_app' }));
      }

      const count = Number(p.cookie_count || 0);
      const current = playerTrackRef.current;
      if (current && !playerPlayingRef.current) {
        setNotice(`YouTube session saved (${count} cookies). Retrying playback...`);
        retryTrackAfterSigninRef.current(current, playerQueueRef.current);
      } else {
        setNotice(`YouTube session saved (${count} cookies).`);
      }
    }).then((fn) => {
      if (active) {
        unlisten = fn;
      } else {
        fn();
      }
    });

    return () => {
      active = false;
      unlisten?.();
    };
  }, []);

  useEffect(() => {
    if (!vaultReady || !downloadsLoadedRef.current) return;
    const sanitized = downloadedEntries.map((e) => ({
      ...e,
      cachingAudio: false,
      cachingArtwork: false,
      cachingArtistImage: false,
      cachingLyrics: false,
      cacheStatus: e.cacheStatus === 'encrypting' ? (e.hasAudio ? 'audio_encrypted' : 'metadata_encrypted') : e.cacheStatus,
    }));
    void saveEncryptedState('download_entries_v1', sanitized);
  }, [downloadedEntries, vaultReady]);

  useEffect(() => {
    if (!currentUser || loadedScope !== storageScope) return;
    void saveEncryptedState(`liked_tracks_${storageScope}`, likedEntries);
  }, [currentUser, likedEntries, loadedScope, storageScope]);

  useEffect(() => {
    if (!currentUser || loadedScope !== storageScope) return;
    void saveEncryptedState(`user_playlists_${storageScope}`, userPlaylists);
  }, [currentUser, loadedScope, storageScope, userPlaylists]);

  useEffect(() => {
    if (!currentUser || loadedScope !== storageScope) return;
    void saveEncryptedState(`subscribed_artists_${storageScope}`, subscribedArtists);
  }, [currentUser, loadedScope, storageScope, subscribedArtists]);

  useEffect(() => {
    if (loadedScope !== storageScope) return;
    void saveEncryptedState(`recent_tracks_${storageScope}`, recentTracks);
  }, [loadedScope, recentTracks, storageScope]);

  useEffect(() => {
    if (loadedScope !== storageScope) return;
    void saveEncryptedState(`stream_stats_${storageScope}`, streamStats);
  }, [loadedScope, storageScope, streamStats]);

  useEffect(() => {
    if (loadedScope !== storageScope) return;
    void saveEncryptedState(`recent_searches_${storageScope}`, recentSearches);
  }, [loadedScope, recentSearches, storageScope]);

  // Instant 0ms restore of last listened track from localStorage snapshot on mount
  useEffect(() => {
    if (userInteractedPlaybackRef.current || playerTrackRef.current) return;
    let initialScope = 'guest';
    try {
      initialScope = localStorage.getItem(LAST_ACTIVE_SCOPE_KEY) || 'guest';
    } catch {
      initialScope = 'guest';
    }
    const snap = readLastPlaybackSnapshot(initialScope);
    if (snap?.track) {
      earlyRestoredScopeRef.current = initialScope;
      player.restoreTrack(snap.track, snap.positionSeconds, [snap.track]);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Restore last listened track in the miniplayer when scope settles (fallback if not already restored)
  useEffect(() => {
    if (authReady && earlyRestoredScopeRef.current !== storageScope && !userInteractedPlaybackRef.current) {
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
  }, [authReady, loadedScope, player, recentTracks, storageScope]);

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
    const showSpinner = forceSpinner || !hasHomeContentRef.current;
    if (showSpinner) {
      setHomeLoading(true);
    }
    setHomeError(null);
    void getApiStatus(settings.proxyServerUrl)
      .then((status) => setApiStatus(status))
      .catch(() => {});

    try {
      const historySeeds = currentUserRef.current
        ? pickHistorySeedTracks(
            recentTracksRef.current,
            streamStatsRef.current,
            likedEntriesRef.current
          )
        : [];
      const [homeOutcome, personalizedOutcome] = await Promise.allSettled([
        getHomeFeed(1, settings.instancePreset, settings.proxyServerUrl, forceSpinner),
        historySeeds.length > 0
          ? getPersonalizedTopTracks(
              historySeeds,
              settings.instancePreset,
              settings.proxyServerUrl
            )
          : Promise.resolve([] as Track[]),
      ]);

      let data =
        homeOutcome.status === 'fulfilled'
          ? homeOutcome.value
          : { tracks: [], playlists: [], playlistRows: [], hasMore: false, source: 'unavailable' };

      // If initial attempt returned only tracks without playlist collections, retry once with refresh
      if (
        (data.tracks || []).length > 0 &&
        (data.playlistRows || []).length === 0 &&
        (data.playlists || []).length === 0
      ) {
        const retryData = await getHomeFeed(1, settings.instancePreset, settings.proxyServerUrl, true);
        if (
          (retryData.playlistRows || []).length > 0 ||
          (retryData.playlists || []).length > 0 ||
          (retryData.tracks || []).length > 0
        ) {
          data = retryData;
        }
      }

      const nextChartTracks = data.tracks || [];
      const personalizedTracks =
        personalizedOutcome.status === 'fulfilled' ? personalizedOutcome.value : [];
      const nextRows = data.playlistRows || [];
      const nextPlaylists = data.playlists || [];
      const hasCollections = nextRows.length > 0 || nextPlaylists.length > 0;
      const hasLiveContent =
        personalizedTracks.length > 0 || nextChartTracks.length > 0 || hasCollections;

      if (hasLiveContent) {
        if (personalizedTracks.length > 0) {
          personalizedSignatureRef.current = historySeeds.map((s) => s.id).join(',');
          const seenIds = new Set(personalizedTracks.map((t) => t.id));
          const mergedTracks =
            personalizedTracks.length >= 15
              ? personalizedTracks
              : [
                  ...personalizedTracks,
                  ...nextChartTracks.filter((t) => !seenIds.has(t.id)),
                ];
          setHomeTracks(rotateFreshTopTracks(mergedTracks));
        } else if (nextChartTracks.length > 0) {
          personalizedSignatureRef.current = null;
          setHomeTracks(rotateFreshTopTracks(nextChartTracks));
        }
        if (hasCollections) {
          setHomePlaylistRows(nextRows);
          setHomePlaylists(nextPlaylists);
          setHomeHasMore(Boolean(data.hasMore));
        }
      } else if (!hasHomeContentRef.current) {
        setHomeTracks([]);
        setHomePlaylistRows([]);
        setHomePlaylists([]);
        setHomeHasMore(false);
        if (data.source === 'unavailable') {
          setHomeError('Unable to reach live music charts. Check your connection and retry.');
        }
      }
    } catch (err) {
      if (!hasHomeContentRef.current) {
        setHomeError(err instanceof Error ? err.message : 'Unable to load live music charts');
      }
    } finally {
      setHomeLoading(false);
    }
  }, [settings.instancePreset, settings.proxyServerUrl]);

  const fetchMoreHomeFeed = useCallback(async () => {
    if (homeLoadingMore || !homeHasMore || effectiveOffline) return;
    setHomeLoadingMore(true);
    try {
      const data = await getHomeFeed(2, settings.instancePreset, settings.proxyServerUrl);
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
  }, [effectiveOffline, homeHasMore, homeLoadingMore, settings.instancePreset, settings.proxyServerUrl]);

  useEffect(() => {
    if (effectiveOffline) {
      setHomeLoading(false);
      return;
    }
    if (localHistoryReadyScope !== storageScope) return;
    void fetchHomeFeed(true);
  }, [effectiveOffline, fetchHomeFeed, localHistoryReadyScope, storageScope]);

  useEffect(() => {
    if (!profileOpen || !cloudUid || effectiveOffline) return;
    const now = Date.now();
    const shouldRefresh = streamStats.length === 0 || now - lastProfileRefreshAtRef.current >= 15000;
    if (!shouldRefresh) return;

    let active = true;
    lastProfileRefreshAtRef.current = now;
    setProfileStatsLoading(true);
    void loadProfileStatsFromCloud(cloudUid)
      .then((cloud) => {
        if (!active) return;
        setUserPlaylists(cloud.playlists);
        setRecentTracks(cloud.streamHistory);
        setStreamStats(cloud.streamStats);
      })
      .catch((err) => {
        if (!active) return;
        reportCloudError(err);
      })
      .finally(() => {
        if (active) {
          setProfileStatsLoading(false);
        }
      });

    return () => {
      active = false;
    };
  }, [cloudUid, effectiveOffline, profileOpen, reportCloudError, streamStats.length]);

  useEffect(() => {
    if (
      activePage !== 'library' ||
      !cloudUid ||
      effectiveOffline ||
      loadedScope !== storageScope
    ) {
      return;
    }
    try {
      if (localStorage.getItem(`pending_cloud_sync_${storageScope}`) === '1') {
        return;
      }
    } catch {
      // ignore storage errors
    }
    const now = Date.now();
    if (now - lastArtistsRefreshAtRef.current < 15000) return;
    lastArtistsRefreshAtRef.current = now;

    let active = true;
    void loadSubscribedArtistsFromCloud(cloudUid)
      .then((cloudArtists) => {
        if (!active) return;
        setSubscribedArtists(cloudArtists);
      })
      .catch((err) => {
        if (!active) return;
        reportCloudError(err);
      });

    return () => {
      active = false;
    };
  }, [activePage, cloudUid, effectiveOffline, loadedScope, reportCloudError, storageScope]);

  const flushPendingLikedSync = useCallback(
    async (uid: string, scope: string) => {
      const pendingUnlikes = readPendingUnlikes(scope);
      const pendingLikes = Object.values(readPendingLikes(scope));
      if (pendingUnlikes.length === 0 && pendingLikes.length === 0) return;

      for (const unlikeId of pendingUnlikes) {
        try {
          await removeLikedTrackFromCloud(uid, unlikeId);
          clearPendingUnlike(scope, unlikeId);
          removeKnownCloudLikedId(scope, unlikeId);
        } catch (err) {
          if (err instanceof FirestoreOfflineError || isFirestoreOfflineError(err)) {
            markPendingCloudSync(scope);
            return;
          }
          reportCloudError(err);
        }
      }

      for (const item of pendingLikes) {
        try {
          await saveLikedTrackToCloud(uid, item.track, item.likedAt);
          clearPendingLike(scope, item.track.id);
          addKnownCloudLikedId(scope, item.track.id);
        } catch (err) {
          if (err instanceof FirestoreOfflineError || isFirestoreOfflineError(err)) {
            markPendingCloudSync(scope);
            return;
          }
          reportCloudError(err);
        }
      }
    },
    [markPendingCloudSync, reportCloudError]
  );

  useEffect(() => {
    if (!cloudUid || effectiveOffline || loadedScope !== storageScope) return;
    let active = true;

    void flushPendingLikedSync(cloudUid, storageScope);

    const unsubscribe = subscribeLikedTracksFromCloud(
      cloudUid,
      (cloudLiked) => {
        if (!active) return;
        writeKnownCloudLikedIds(
          storageScope,
          cloudLiked.map((e) => trySanitizeTrackId(e.track.id))
        );
        const nextLiked = reconcileLikedWithPending(cloudLiked, storageScope);
        likedEntriesRef.current = nextLiked;
        setLikedEntries(nextLiked);
      },
      (err) => {
        if (!active) return;
        reportCloudError(err);
      }
    );

    return () => {
      active = false;
      unsubscribe();
    };
  }, [cloudUid, effectiveOffline, flushPendingLikedSync, loadedScope, reportCloudError, storageScope]);

  useEffect(() => {
    if (activePage !== 'liked' || !cloudUid || effectiveOffline || loadedScope !== storageScope) {
      return;
    }
    void flushPendingLikedSync(cloudUid, storageScope);
  }, [activePage, cloudUid, effectiveOffline, flushPendingLikedSync, loadedScope, storageScope]);

  const likedMap = useMemo(() => {
    const map = new Map<string, LikedTrackEntry>();
    if (!currentUser) return map;
    for (const entry of likedEntries) {
      map.set(entry.track.id, entry);
    }
    return map;
  }, [currentUser, likedEntries]);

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
          settings.proxyServerUrl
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
      settings.proxyServerUrl,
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
        success = await cacheTrackArtistImage(track, settings.proxyServerUrl);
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
    [refreshVaultStats, settings.proxyServerUrl]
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
        const existing = await loadCachedTrackLyrics(track.id, 'lrclib');
        if (existing) {
          success = true;
        } else {
          const fetched = await prefetchLyricsForTrack(track, settings.proxyServerUrl);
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
    [refreshVaultStats, settings.proxyServerUrl, upsertDownloadEntry]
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

      const tasks: Promise<boolean>[] = [];
      if (!hasAudio) tasks.push(cacheAudioOnlyToVault(track, showFailureNotice));
      if (!hasArtwork) tasks.push(cacheArtworkOnlyToVault(track));
      if (!hasArtistImage && canHaveArtistImage) tasks.push(cacheArtistImageOnlyToVault(track));
      if (!hasLyrics) tasks.push(cacheLyricsOnlyToVault(track));
      if (tasks.length === 0) return;

      await Promise.all(tasks);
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

  const requireLogin = useCallback(
    (actionLabel: string) => {
      if (currentUser) return true;
      setNotice(`Sign in to ${actionLabel}.`);
      setAuthModalOpen(true);
      return false;
    },
    [currentUser]
  );

  const handleToggleLike = useCallback(
    (track: Track) => {
      if (!requireLogin('like songs')) return;
      const activeScope = storageScopeRef.current;
      const exists = likedMap.has(track.id);
      if (exists) {
        setLikedEntries((prev) => {
          const next = prev.filter((e) => e.track.id !== track.id);
          likedEntriesRef.current = next;
          return next;
        });
        recordPendingUnlike(activeScope, track.id);
        if (cloudUid) {
          void removeLikedTrackFromCloud(cloudUid, track.id)
            .then(() => {
              clearPendingUnlike(activeScope, track.id);
              removeKnownCloudLikedId(activeScope, track.id);
            })
            .catch((err) => {
              markPendingCloudSync(activeScope);
              reportCloudError(err);
            });
        } else if (currentUser) {
          markPendingCloudSync(activeScope);
        }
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
      recordPendingLike(activeScope, track, likedAt);

      if (cloudUid) {
        void saveLikedTrackToCloud(cloudUid, track, likedAt)
          .then(() => {
            clearPendingLike(activeScope, track.id);
            addKnownCloudLikedId(activeScope, track.id);
          })
          .catch((err) => {
            markPendingCloudSync(activeScope);
            reportCloudError(err);
          });
      } else if (currentUser) {
        markPendingCloudSync(activeScope);
      }
    },
    [
      cloudUid,
      currentUser,
      likedMap,
      markPendingCloudSync,
      reportCloudError,
      requireLogin,
    ]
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
        const workers = Array.from({ length: Math.min(3, incomplete.length) }, async () => {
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
    if (effectiveOffline) {
      bulkDownloadRunIdRef.current += 1;
      setBulkDownloading(false);
    }
  }, [effectiveOffline]);

  useEffect(() => {
    bulkDownloadRunIdRef.current += 1;
    setBulkDownloading(false);
    setDownloadsPaused(false);
  }, [storageScope]);

  const handlePlayTrack = useCallback(
    (track: Track, queue?: Track[], options?: { suggestQueue?: boolean }) => {
      userInteractedPlaybackRef.current = true;

      queueSuggestAbortRef.current?.abort();
      queueSuggestAbortRef.current = null;
      const suggestSeq = ++queueSuggestSeqRef.current;

      const shouldSuggest = Boolean(options?.suggestQueue) || !queue || queue.length <= 1;
      const initialQueue = options?.suggestQueue ? [track] : queue;
      player.playTrack(track, initialQueue);

      if (shouldSuggest && !effectiveOffline) {
        const controller = new AbortController();
        queueSuggestAbortRef.current = controller;
        setQueueSuggestLoading(true);
        void getSuggestedQueueForTrack(
          track,
          settings.instancePreset,
          settings.proxyServerUrl,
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
              setQueueSuggestLoading(false);
            }
          });
      } else {
        setQueueSuggestLoading(false);
      }
    },
    [effectiveOffline, player, settings.instancePreset, settings.proxyServerUrl]
  );
  retryTrackAfterSigninRef.current = handlePlayTrack;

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

  const handleAddRecentSearch = useCallback(
    (track: Track) => {
      setRecentSearches((prev) => [track, ...prev.filter((t) => t.id !== track.id)].slice(0, 20));
      if (cloudUid) {
        void recordSearchHistoryInCloud(cloudUid, track).catch(reportCloudError);
      } else if (currentUser) {
        markPendingCloudSync(storageScope);
      }
    },
    [cloudUid, currentUser, markPendingCloudSync, reportCloudError, storageScope]
  );

  const handleRemoveRecentSearch = useCallback(
    (trackId: string) => {
      setRecentSearches((prev) => prev.filter((t) => t.id !== trackId));
      if (cloudUid) {
        void removeSearchHistoryItemInCloud(cloudUid, trackId).catch(reportCloudError);
      }
    },
    [cloudUid, reportCloudError]
  );

  const handleClearRecentSearches = useCallback(() => {
    setRecentSearches([]);
    if (cloudUid) {
      void clearSearchHistoryInCloud(cloudUid).catch(reportCloudError);
    }
  }, [cloudUid, reportCloudError]);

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
      if (cloudUid) {
        void removeStreamHistoryItemInCloud(cloudUid, trackId).catch(reportCloudError);
      }
    },
    [cloudUid, reportCloudError, storageScope]
  );

  const handleClearAllRecent = useCallback(() => {
    setRecentTracks([]);
    setStreamStats([]);
    try {
      localStorage.removeItem(`luna_last_playback_pos_${storageScope}`);
    } catch {
      // ignore
    }
    if (cloudUid) {
      void clearAllStreamHistoryInCloud(cloudUid).catch(reportCloudError);
    }
  }, [cloudUid, reportCloudError, storageScope]);

  const handleCreatePlaylist = useCallback(
    (name: string, description: string) => {
      if (!requireLogin('create playlists')) return;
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
      if (cloudUid) {
        void createPlaylistInCloud(cloudUid, newPlaylist).catch(reportCloudError);
      } else if (currentUser) {
        markPendingCloudSync(storageScope);
      }
    },
    [cloudUid, currentUser, markPendingCloudSync, reportCloudError, requireLogin, storageScope, userPlaylists.length]
  );

  const handleImportYouTubePlaylist = useCallback(
    async (
      urlOrId: string,
      customName?: string
    ): Promise<{ ok: boolean; message: string; playlistId?: string }> => {
      if (!currentUser) {
        setNotice('Sign in to import and create playlists.');
        setAuthModalOpen(true);
        return {
          ok: false,
          message: 'Sign in required to create or import playlists.',
        };
      }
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
        const details = await getPlaylistDetails(ytPlaylistId, settings.proxyServerUrl, true);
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
        if (cloudUid) {
          void createPlaylistInCloud(cloudUid, newPlaylist).catch(reportCloudError);
        } else if (currentUser) {
          markPendingCloudSync(storageScope);
        }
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
    [cloudUid, currentUser, effectiveOffline, markPendingCloudSync, reportCloudError, settings.proxyServerUrl, storageScope, userPlaylists.length]
  );

  const handleDeletePlaylist = useCallback(
    (id: string) => {
      if (!requireLogin('manage playlists')) return;
      setUserPlaylists((prev) => prev.filter((p) => p.id !== id));
      if (cloudUid) {
        void deletePlaylistInCloud(cloudUid, id).catch(reportCloudError);
      }
    },
    [cloudUid, reportCloudError, requireLogin]
  );

  const handleAddToPlaylist = useCallback(
    (playlistId: string, track: Track) => {
      if (!requireLogin('add tracks to playlists')) return;
      const target = userPlaylists.find((pl) => pl.id === playlistId);
      if (!target || target.tracks.some((t) => t.id === track.id)) return;
      const newCount = target.tracks.length + 1;

      setUserPlaylists((prev) =>
        prev.map((pl) => {
          if (pl.id !== playlistId) return pl;
          if (pl.tracks.some((t) => t.id === track.id)) return pl;
          return { ...pl, tracks: [...pl.tracks, track] };
        })
      );
      if (cloudUid) {
        void addTrackToPlaylistInCloud(cloudUid, playlistId, track, newCount).catch(
          reportCloudError
        );
      } else if (currentUser) {
        markPendingCloudSync(storageScope);
      }
    },
    [cloudUid, currentUser, markPendingCloudSync, reportCloudError, requireLogin, storageScope, userPlaylists]
  );

  const handleRemoveTrackFromPlaylist = useCallback(
    (playlistId: string, trackId: string) => {
      if (!requireLogin('edit playlists')) return;
      const target = userPlaylists.find((pl) => pl.id === playlistId);
      const nextCount = target
        ? Math.max(0, target.tracks.filter((t) => t.id !== trackId).length)
        : 0;

      setUserPlaylists((prev) =>
        prev.map((pl) =>
          pl.id === playlistId
            ? { ...pl, tracks: pl.tracks.filter((t) => t.id !== trackId) }
            : pl
        )
      );
      if (cloudUid) {
        void removeTrackFromPlaylistInCloud(cloudUid, playlistId, trackId, nextCount).catch(
          reportCloudError
        );
      }
    },
    [cloudUid, reportCloudError, requireLogin, userPlaylists]
  );

  const handleOpenArtist = useCallback(
    async (artist: { id?: string; name: string }) => {
      const cleanName = stripTopicSuffix(artist.name);
      if (!cleanName && !artist.id) return;

      if (effectiveOffline) {
        setNotice('Go online to view artist pages.');
        return;
      }

      setSearchOpen(false);
      setProfileOpen(false);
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
          { id: artist.id, name: cleanName, preset: settings.instancePreset },
          settings.proxyServerUrl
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
    [effectiveOffline, navIndex, settings.instancePreset, settings.proxyServerUrl]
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
      const data = await getPlaylistDetails(summary.id, settings.proxyServerUrl);
      setRemotePlaylist({ summary, tracks: data.tracks || [], loading: false });
    } catch {
      setRemotePlaylist({ summary, tracks: [], loading: false });
    }
  }, [navIndex, settings.proxyServerUrl]);

  const handleSaveRemotePlaylistLocally = useCallback(
    (summary: PlaylistSummary, tracks: Track[]) => {
      if (!requireLogin('save playlists')) return;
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
      if (cloudUid) {
        void createPlaylistInCloud(cloudUid, newPlaylist).catch(reportCloudError);
      } else if (currentUser) {
        markPendingCloudSync(storageScope);
      }
      setNotice(`Saved "${summary.title}" to playlists.`);
    },
    [cloudUid, currentUser, markPendingCloudSync, reportCloudError, requireLogin, storageScope, userPlaylists.length]
  );

  const handlePurgeCache = useCallback(async () => {
    await purgeAllEncryptedCache();
    try {
      localStorage.removeItem(`luna_last_playback_pos_${storageScope}`);
    } catch {
      // ignore
    }
    downloadedEntriesRef.current = [];
    setDownloadedEntries([]);
    if (!cloudUid) {
      setLikedEntries([]);
      setRecentTracks([]);
      setRecentSearches([]);
    }
    await refreshVaultStats();
  }, [cloudUid, refreshVaultStats, storageScope]);

  const handleRemoveDownloads = useCallback(async () => {
    const currentDownloads = downloadedEntriesRef.current;
    downloadedEntriesRef.current = [];
    setDownloadedEntries([]);
    await saveEncryptedState('download_entries_v1', []).catch(() => {});

    for (const entry of currentDownloads) {
      await removeTrackCacheAssets(entry.track).catch(() => {});
    }
    const cached = await listCachedAudioTracks();
    for (const trackId of cached.keys()) {
      await removeEncryptedAudio(trackId).catch(() => {});
    }
    await refreshVaultStats();
  }, [refreshVaultStats]);

  const handleSignOut = useCallback(async () => {
    await signOut(auth);
    await refreshVaultStats();
  }, [refreshVaultStats]);

  const handleUpdateDisplayName = useCallback(
    async (newName: string) => {
      if (!currentUser) return;
      try {
        const { updateProfile } = await import('./lib/firebase');
        await updateProfile(currentUser, { displayName: newName });
        setCurrentUser((prev) => (prev ? ({ ...prev, displayName: newName } as User) : null));
        const provider = currentUser.providerData.some((p) => p.providerId === 'google.com')
          ? 'google'
          : 'password';
        await ensureUserProfile(currentUser, provider, newName).catch(() => {});
      } catch (err) {
        console.warn('Failed updating display name:', err);
      }
    },
    [currentUser]
  );

  const handleToggleSubscribeArtist = useCallback(
    async (artistTarget: { id?: string; name: string; thumbnail?: string; subscriberText?: string }) => {
      if (!requireLogin('subscribe to artists')) return;
      const cleanName = stripTopicSuffix(artistTarget.name).trim() || artistTarget.name.trim() || 'Artist';
      const rawIdentifier = (artistTarget.id || cleanName).trim();
      let artistId = 'artist';
      try {
        artistId = sanitizeFirestoreId(rawIdentifier);
      } catch {
        artistId = `artist_${Date.now()}`;
      }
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
        if (cloudUid) {
          try {
            await removeSubscribedArtistFromCloud(cloudUid, existing.id || artistId);
            lastArtistsRefreshAtRef.current = Date.now();
          } catch (err) {
            if (err instanceof FirestoreOfflineError || isFirestoreOfflineError(err)) {
              markPendingCloudSync(storageScope);
            } else {
              reportCloudError(err);
            }
          }
        } else if (currentUser) {
          markPendingCloudSync(storageScope);
        }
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
        if (cloudUid) {
          try {
            await saveSubscribedArtistToCloud(cloudUid, newArtist, newArtist.subscribedAt);
            lastArtistsRefreshAtRef.current = Date.now();
          } catch (err) {
            if (err instanceof FirestoreOfflineError || isFirestoreOfflineError(err)) {
              markPendingCloudSync(storageScope);
            } else {
              reportCloudError(err);
            }
          }
        } else if (currentUser) {
          markPendingCloudSync(storageScope);
        }
        setNotice(`Subscribed to ${cleanName}. Saved to your Library.`);
      }
    },
    [cloudUid, currentUser, markPendingCloudSync, reportCloudError, requireLogin, storageScope, subscribedArtistMap]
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

  const handleCloseAuthModal = useCallback(() => {
    setAuthModalOpen(false);
  }, []);

  const handleOpenYoutubeBrowserBanner = useCallback(async () => {
    const res = await openYoutubeBrowserNative();
    if (res.ok) {
      setNotice(
        'Opened YouTube sign-in in your browser. Once signed in, click "Use Edge Cookies" or "Use Chrome Cookies" below to stream.'
      );
    } else {
      setNotice(res.error || 'Could not open browser. Please visit https://www.youtube.com directly.');
    }
  }, []);

  const handleApplyCookieSourceAndRetry = useCallback(
    async (source: YoutubeCookieSource) => {
      setSettings((prev) => ({ ...prev, youtubeCookieSource: source }));
      if (isTauriRuntime()) {
        await setYoutubeCookieSourceNative(source);
      }
      const current = player.currentTrack;
      player.clearError();
      setNotice(`Switched cookie source to ${source.toUpperCase()}. Retrying playback...`);
      if (current) {
        handlePlayTrack(current, player.queue);
      }
    },
    [handlePlayTrack, player]
  );

  const handleOpenYoutubeSigninBanner = useCallback(async () => {
    if (!isTauriRuntime() || ytSigninBusy) return;
    setYtSigninBusy(true);
    try {
      const res = await openYoutubeSigninNative();
      if (res.ok) {
        setYtSigninPending(true);
        setNotice(
          'Finish signing in to YouTube in the popup window, then click Save Session or close the popup.'
        );
      } else {
        setNotice(res.error || 'Could not open the YouTube sign-in window.');
      }
    } finally {
      setYtSigninBusy(false);
    }
  }, [ytSigninBusy]);

  const handleSaveYoutubeSessionBanner = useCallback(async () => {
    if (!isTauriRuntime() || ytSigninBusy) return;
    setYtSigninBusy(true);
    try {
      const status = await syncYoutubeWebviewCookiesNative();
      if (status?.connected) {
        setYtSigninPending(false);
        player.clearError();
        if (settings.youtubeCookieSource === 'none') {
          setSettings((prev) => ({ ...prev, youtubeCookieSource: 'in_app' }));
        }
        if (player.currentTrack && !player.isPlaying) {
          setNotice(`YouTube session saved (${status.cookieCount} cookies). Retrying playback...`);
          handlePlayTrack(player.currentTrack, player.queue);
        } else {
          setNotice(`YouTube session saved (${status.cookieCount} cookies).`);
        }
      } else {
        setNotice(
          'No signed-in YouTube cookies found yet. Finish signing in inside the popup window, then click Save Session.'
        );
      }
    } finally {
      setYtSigninBusy(false);
    }
  }, [handlePlayTrack, player, settings.youtubeCookieSource, ytSigninBusy]);

  const handleOpenNetworkSettings = useCallback(() => {
    navigateToPage('settings');
  }, [navigateToPage]);

  useEffect(() => {
    if (settings.fullplayer === false && nowPlayingOpen) {
      setNowPlayingOpen(false);
    }
  }, [settings.fullplayer, nowPlayingOpen]);

  const desktopRuntime = isTauriRuntime();
  const activeAlert = player.playbackError || notice;
  const showYoutubeSigninAction =
    Boolean(activeAlert) &&
    (ytSigninPending ||
      /bot|sign in to confirm|confirm you.?re not a bot|embed|restricted|403|unable to stream|stream track|age[- ]?restricted|login required/i.test(
        activeAlert || ''
      ));

  return (
    <div
      data-theme={settings.theme || 'dark'}
      className="fixed inset-0 w-full h-full bg-[var(--luna-canvas)] text-white flex p-2 gap-2 overflow-hidden transition-colors duration-200"
    >
      {/* Hidden YouTube Audio Bridge */}
      <div
        aria-hidden="true"
        className="fixed -left-[9999px] -top-[9999px] w-48 h-48 opacity-0 pointer-events-none -z-50 overflow-hidden"
      >
        <div ref={player.ytContainerRef} />
      </div>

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
        proxyServerUrl={settings.proxyServerUrl}
        isLoggedIn={Boolean(currentUser)}
        onOpenAuth={() => setAuthModalOpen(true)}
      />

      {/* Account Login / Registration Modal */}
      <AuthModal
        isOpen={authModalOpen}
        user={currentUser}
        likedCount={likedEntries.length}
        playlistsCount={userPlaylists.length}
        searchHistoryCount={recentSearches.length}
        streamHistoryCount={recentTracks.length}
        onClose={handleCloseAuthModal}
      />

      {/* Listening Stats & User Profile Popup Modal matching reference screenshot */}
      <ProfileModal
        isOpen={profileOpen}
        onClose={() => setProfileOpen(false)}
        user={currentUser}
        isCloudSynced={Boolean(cloudUid)}
        loadingStats={profileStatsLoading}
        streamStats={currentUser ? streamStats : []}
        recentTracks={currentUser ? recentTracks : []}
        userPlaylists={currentUser ? userPlaylists : []}
        currentTrack={player.currentTrack}
        isPlaying={player.isPlaying}
        currentTime={player.currentTime}
        duration={player.duration}
        onPlayTrack={handlePlayTrack}
        onTogglePlay={player.togglePlay}
        onOpenAuth={() => setAuthModalOpen(true)}
        onSignOut={handleSignOut}
        onUpdateDisplayName={handleUpdateDisplayName}
        onNavigatePlaylists={() => {
          setProfileOpen(false);
          navigateToPage('playlists');
        }}
        monochromeArtwork={settings.monochromeArtwork}
      />

      {/* Left Pure-Black Navigation Column */}
      <SidebarSlider
        activePage={activePage}
        searchOpen={searchOpen}
        onSelectPage={navigateToPage}
        onOpenSearch={() => setSearchOpen((prev) => !prev)}
        user={currentUser}
        onOpenAuth={() => setAuthModalOpen(true)}
        profileOpen={profileOpen}
        onToggleProfile={() => setProfileOpen((prev) => !prev)}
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
                  {showYoutubeSigninAction && (
                    <>
                      {desktopRuntime ? (
                        <>
                          <button
                            type="button"
                            onClick={() => void handleOpenYoutubeBrowserBanner()}
                            className="px-2.5 py-1 rounded-md bg-white text-black font-semibold hover:bg-zinc-200 transition-colors cursor-pointer"
                          >
                            Sign in on Browser
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleApplyCookieSourceAndRetry('edge')}
                            title="Authenticate using your existing Microsoft Edge YouTube login"
                            className="px-2 py-1 rounded-md bg-white/10 hover:bg-white/20 text-zinc-200 transition-colors cursor-pointer"
                          >
                            Use Edge Cookies
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleApplyCookieSourceAndRetry('chrome')}
                            title="Authenticate using your existing Google Chrome YouTube login"
                            className="px-2 py-1 rounded-md bg-white/10 hover:bg-white/20 text-zinc-200 transition-colors cursor-pointer"
                          >
                            Use Chrome Cookies
                          </button>
                          {ytSigninPending ? (
                            <button
                              type="button"
                              disabled={ytSigninBusy}
                              onClick={() => void handleSaveYoutubeSessionBanner()}
                              className="px-2 py-1 rounded-md bg-white/20 text-white font-medium hover:bg-white/30 disabled:opacity-50 transition-colors cursor-pointer"
                            >
                              {ytSigninBusy ? 'Saving...' : 'Save In-App Session'}
                            </button>
                          ) : (
                            <button
                              type="button"
                              disabled={ytSigninBusy}
                              onClick={() => void handleOpenYoutubeSigninBanner()}
                              className="px-2 py-1 rounded-md bg-white/5 hover:bg-white/10 text-zinc-300 transition-colors cursor-pointer text-[11px]"
                            >
                              In-App Window
                            </button>
                          )}
                        </>
                      ) : (
                        <>
                          <button
                            type="button"
                            onClick={() => void handleOpenYoutubeBrowserBanner()}
                            className="px-2.5 py-1 rounded-md bg-white text-black font-semibold hover:bg-zinc-200 transition-colors cursor-pointer"
                          >
                            Sign in on Browser
                          </button>
                          <button
                            type="button"
                            onClick={handleOpenNetworkSettings}
                            className="px-2.5 py-1 rounded-md bg-white/10 text-zinc-200 hover:bg-white/20 transition-colors cursor-pointer"
                          >
                            Network Settings
                          </button>
                        </>
                      )}
                      {player.currentTrack && !player.isPlaying && !ytSigninPending && (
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
                    </>
                  )}
                  <button
                    type="button"
                    onClick={() => {
                      player.clearError();
                      setNotice(null);
                      setYtSigninPending(false);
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
              {activePage === 'home' && (
                <HomePage
                  tracks={homeTracks}
                  playlistRows={homePlaylistRows}
                  playlists={homePlaylists}
                  isLoggedIn={Boolean(currentUser)}
                  forYouTracks={forYouTracks}
                  loading={homeLoading}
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
                  onOpenAuth={() => setAuthModalOpen(true)}
                  monochromeArtwork={settings.monochromeArtwork}
                />
              )}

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
                    isLoggedIn={Boolean(currentUser)}
                    onOpenAuth={() => setAuthModalOpen(true)}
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
                    isLoggedIn={Boolean(currentUser)}
                    onOpenAuth={() => setAuthModalOpen(true)}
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
                    isLoggedIn={Boolean(currentUser)}
                    onOpenAuth={() => setAuthModalOpen(true)}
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
                    onPlayTrack={handlePlayTrack}
                    onTogglePlay={player.togglePlay}
                    likedMap={likedMap}
                    onToggleLike={handleToggleLike}
                    onAddToPlaylist={handleAddToPlaylist}
                    monochromeArtwork={settings.monochromeArtwork}
                    isLoggedIn={Boolean(currentUser)}
                    isCloudSynced={Boolean(cloudUid)}
                    onOpenAuth={() => setAuthModalOpen(true)}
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
                    isLoggedIn={Boolean(currentUser)}
                    onOpenAuth={() => setAuthModalOpen(true)}
                    monochromeArtwork={settings.monochromeArtwork}
                    isSubscribed={Boolean(
                      (artistPageState.id &&
                        (subscribedArtistMap.has(artistPageState.id) ||
                          (() => {
                            try {
                              return subscribedArtistMap.has(sanitizeFirestoreId(artistPageState.id));
                            } catch {
                              return false;
                            }
                          })())) ||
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
                    user={currentUser}
                    isCloudSynced={Boolean(cloudUid)}
                    likedCount={likedEntries.length}
                    downloadedCount={
                      downloadedEntries.filter((e) => isTrackFullyDownloaded(e)).length
                    }
                    playlistsCount={userPlaylists.length}
                    onOpenAuth={() => setAuthModalOpen(true)}
                    onSignOut={handleSignOut}
                    appVersion={appVersion}
                    updateChecking={updateChecking}
                    availableUpdateVersion={availableUpdate?.version ?? null}
                    updateInstalling={updateInstalling}
                    updateProgress={updateProgress?.percent ?? null}
                    updateStatusText={updateStatusText}
                    onCheckForUpdates={() => void handleCheckForUpdates(false)}
                    onInstallUpdate={() => void handleInstallUpdate()}
                  />
                )}
            </main>
          </div>

          {/* Optional Right Queue Panel */}
          {queueOpen && (
            <aside className="w-[290px] rounded-xl bg-[var(--luna-surface)] p-4 flex flex-col gap-3 shrink-0 overflow-hidden transition-colors duration-200">
              <div className="flex items-center justify-between">
                <h2 className="text-sm font-semibold text-white">Queue</h2>
                <button
                  type="button"
                  onClick={() => setQueueOpen(false)}
                  aria-label="Close queue"
                  className="text-[#9E9E9E] hover:text-white cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
              <div className="flex-1 overflow-y-auto overflow-x-hidden overscroll-none no-scrollbar flex flex-col gap-1">
                {player.queue.length === 0 ? (
                  <p className="text-xs text-[#9E9E9E] py-6 text-center">Queue is empty</p>
                ) : (
                  player.queue.map((t) => {
                    const isCurrent = t.id === player.currentTrack?.id;
                    return (
                      <button
                        key={t.id}
                        type="button"
                        onClick={() => handlePlayTrack(t, player.queue)}
                        className={`flex items-center gap-2.5 p-2 rounded-lg text-left cursor-pointer ${
                          isCurrent ? 'bg-[#222222]' : 'hover:bg-[#1C1C1C]'
                        }`}
                      >
                        <ArtworkImage
                          src={t.thumbnail}
                          trackId={t.id}
                          alt={t.title}
                          className="w-9 h-9 rounded"
                          monochrome={settings.monochromeArtwork}
                        />
                        <div className="min-w-0 flex-1">
                          <p className="text-xs font-medium text-white truncate">{t.title}</p>
                          <p className="text-[11px] text-[#9E9E9E] truncate">{t.artist}</p>
                        </div>
                      </button>
                    );
                  })
                )}
                {queueSuggestLoading && (
                  <p className="text-[11px] text-[#9E9E9E] px-2 py-2">
                    Loading suggested Up Next tracks…
                  </p>
                )}
              </div>
            </aside>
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
            isLiked={Boolean(player.currentTrack && likedMap.has(player.currentTrack.id))}
            downloadEntry={player.currentTrack ? downloadedMap.get(player.currentTrack.id) ?? null : null}
            monochromeArtwork={settings.monochromeArtwork}
            allowFullplayer={settings.fullplayer ?? true}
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
