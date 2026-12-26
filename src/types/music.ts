export type PageId = 'home' | 'library' | 'liked' | 'downloads' | 'playlists' | 'settings' | 'profile' | 'artist';

export interface Track {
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

export interface StreamHistoryStat {
  track: Track;
  playCount: number;
  playedAt: number;
  listenSeconds?: number;
}

export interface PlaylistSummary {
  id: string;
  title: string;
  subtitle: string;
  thumbnail: string;
  trackCount?: number;
}

export interface PlaylistRow {
  id: string;
  title: string;
  items: PlaylistSummary[];
}

export interface ArtistSummary {
  id: string;
  name: string;
  thumbnail: string;
  subscriberText?: string;
}

export interface ArtistDetails {
  id: string;
  name: string;
  thumbnail: string;
  bannerUrl?: string;
  description?: string;
  subscriberText?: string;
  topTracks: Track[];
  albums: PlaylistSummary[];
  playlists: PlaylistSummary[];
  relatedArtists: ArtistSummary[];
  source?: string;
}

export type LyricsProviderId = 'lrclib' | 'musixmatch';
export type LyricsFontId = 'outfit' | 'jakarta' | 'inter' | 'serif' | 'mono';
export type LyricsFontSizeId = 'small' | 'medium' | 'large' | 'xlarge';

export interface LyricsCandidate {
  id: number;
  trackName: string;
  artistName: string;
  albumName?: string;
  duration?: number;
  syncedLyrics: string | null;
  plainLyrics: string | null;
}

export interface LyricsResponse {
  provider: string;
  trackName: string;
  artistName: string;
  syncedLyrics: string | null;
  plainLyrics: string | null;
  candidates: LyricsCandidate[];
}

export type CacheStatus = 'none' | 'encrypting' | 'audio_encrypted' | 'metadata_encrypted' | 'error';

export interface LikedTrackEntry {
  track: Track;
  likedAt: number;
  cacheStatus: CacheStatus;
  encryptedBytes: number;
  mimeType?: string;
  cacheNote?: string;
  hasAudio?: boolean;
  hasArtwork?: boolean;
  hasArtistImage?: boolean;
  hasLyrics?: boolean;
  cachingAudio?: boolean;
  cachingArtwork?: boolean;
  cachingArtistImage?: boolean;
  cachingLyrics?: boolean;
}

export function isTrackAudioCached(entry?: LikedTrackEntry | null): boolean {
  if (!entry) return false;
  return entry.hasAudio ?? entry.cacheStatus === 'audio_encrypted';
}

export function isTrackFullyDownloaded(entry?: LikedTrackEntry | null): boolean {
  if (!entry) return false;
  return Boolean(isTrackAudioCached(entry) && entry.hasArtwork && entry.hasLyrics);
}

export interface UserPlaylist {
  id: string;
  name: string;
  description: string;
  coverImage: string;
  createdAt: number;
  tracks: Track[];
  sourceType?: 'created' | 'youtube_import';
  sourcePlaylistId?: string;
}

export interface SubscribedArtist {
  id: string;
  name: string;
  thumbnail?: string;
  subscriberText?: string;
  subscribedAt: number;
}


export interface VaultStats {
  runtime: string;
  cipher: string;
  key_storage: string;
  vault_path: string;
  cached_tracks: number;
  cached_artwork?: number;
  cached_lyrics?: number;
  audio_bytes?: number;
  cache_bytes?: number;
  total_encrypted_bytes: number;
}

export type CrossfadeCurve = 'equal_power' | 'smooth' | 'linear';

export interface AppSettings {
  offlineMode: boolean;
  audioQuality: 'best' | 'balanced' | 'saver';
  downloadQuality?: 'best' | 'balanced' | 'saver';
  autoMix?: boolean;
  crossfadeSeconds?: number;
  crossfadeCurve?: CrossfadeCurve;
  audioNormalization?: boolean;
  instancePreset: 'auto' | 'piped_kavin' | 'piped_adminforge' | 'piped_private';
  monochromeArtwork: boolean;
  proxyServerUrl?: string;
  downloadLimitGb?: 2 | 5 | 20 | null;
  maxCacheLimitGb?: 1 | 3 | 10 | null;
  showCachedInLibrary?: boolean;
  miniplayer?: boolean;
  fullplayer?: boolean;
  simplifyMiniplayer?: boolean;
  theme?: 'dark' | 'light';
  lyricsProvider?: LyricsProviderId;
  autoScrollLyrics?: boolean;
  lyricsFont?: LyricsFontId;
  lyricsFontSize?: LyricsFontSizeId;
}

export interface ApiStatus {
  newpipeConfigured: boolean;
  apiKeyConfigured: boolean;
  zeroServerStorage: boolean;
  presets: string[];
}
