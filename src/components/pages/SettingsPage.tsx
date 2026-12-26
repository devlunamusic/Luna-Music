import {
  BarChart3,
  CheckCircle2,
  Database,
  Disc3,
  Download,
  Info,
  ListMusic,
  Loader2,
  Maximize2,
  Palette,
  PanelBottom,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { EQ_PRESETS, type EqPresetId } from '../../hooks/useAudioPlayer';
import type {
  ApiStatus,
  AppSettings,
  StreamHistoryStat,
  Track,
  UserPlaylist,
  VaultStats,
} from '../../types/music';
import { formatBytes, formatListeningTime, formatTime } from '../../utils/format';
import {
  LYRICS_FONT_OPTIONS,
  LYRICS_FONT_SIZE_OPTIONS,
} from '../../utils/lyricsStyle';
import { ArtistAvatar } from '../ArtistAvatar';
import { parseArtistSegments } from '../ArtistLinks';
import { ArtworkImage } from '../ArtworkImage';
import { PlaylistArtwork } from '../PlaylistArtwork';

export type SettingsSectionId =
  | 'stats'
  | 'playback'
  | 'appearance'
  | 'fullplayer'
  | 'miniplayer'
  | 'storage'
  | 'about';

interface SettingsPageProps {
  settings: AppSettings;
  onUpdateSettings: (patch: Partial<AppSettings>) => void;
  onResetSettings?: () => void;
  eqPreset?: EqPresetId;
  onApplyEqPreset?: (preset: Exclude<EqPresetId, 'custom'>) => void;
  playbackRate?: number;
  onSetPlaybackRate?: (rate: number) => void;
  vaultStats: VaultStats | null;
  apiStatus: ApiStatus | null;
  onRefreshStats: () => void;
  onVerifyVault: () => Promise<{ ok: boolean; latencyMs: number }>;
  onPurgeCache: () => Promise<void>;
  onRemoveDownloads?: () => Promise<void>;
  displayName: string;
  onUpdateDisplayName: (newName: string) => void;
  streamStats: StreamHistoryStat[];
  recentTracks: Track[];
  userPlaylists: UserPlaylist[];
  currentTrack: Track | null;
  isPlaying: boolean;
  currentTime: number;
  duration: number;
  onPlayTrack: (track: Track, queue?: Track[]) => void;
  onTogglePlay: () => void;
  onNavigatePlaylists: () => void;
  appVersion?: string;
  updateChecking?: boolean;
  availableUpdateVersion?: string | null;
  updateInstalling?: boolean;
  updateProgress?: number | null;
  updateStatusText?: string | null;
  onCheckForUpdates?: () => void;
  onInstallUpdate?: () => void;
  requestedSection?: { id: SettingsSectionId; label?: string };
}

interface NavGroup {
  label: string;
  items: Array<{
    id: SettingsSectionId;
    label: string;
    keywords: string;
    icon: React.ComponentType<{ className?: string }>;
  }>;
}

const NAV_GROUPS: NavGroup[] = [
  {
    label: 'Profile',
    items: [
      {
        id: 'stats',
        label: 'Listening Stats',
        keywords:
          'listening stats profile display name name top tracks top artists recent playlists time local',
        icon: BarChart3,
      },
    ],
  },
  {
    label: 'Player',
    items: [
      {
        id: 'playback',
        label: 'Playback',
        keywords:
          'playback streaming audio quality bitrate download quality auto mix transition queue equalizer eq speed normalization sound level',
        icon: Play,
      },
    ],
  },
  {
    label: 'Interface',
    items: [
      {
        id: 'appearance',
        label: 'Appearance',
        keywords:
          'appearance theme light dark mode monochrome grayscale artwork cover visual',
        icon: Palette,
      },
      {
        id: 'fullplayer',
        label: 'Fullplayer',
        keywords:
          'fullplayer fullscreen lyrics provider lrclib musixmatch alignment center left right justify auto scroll font family typography size text small medium large xl serif mono outfit inter jakarta view',
        icon: Maximize2,
      },
      {
        id: 'miniplayer',
        label: 'Miniplayer',
        keywords:
          'miniplayer floating bottom bar simplify minimal compact player controls toggle',
        icon: PanelBottom,
      },
    ],
  },
  {
    label: 'Application',
    items: [
      {
        id: 'storage',
        label: 'Cache & Storage',
        keywords:
          'cache storage vault aes encrypt download limit folder path verify purge',
        icon: Database,
      },
      {
        id: 'about',
        label: 'About',
        keywords:
          'about luna music runtime cipher engine version update updates reset defaults',
        icon: Info,
      },
    ],
  },
];

const SECTION_META: Record<SettingsSectionId, { title: string }> = {
  stats: { title: 'Listening Stats' },
  playback: { title: 'Playback' },
  appearance: { title: 'Appearance' },
  fullplayer: { title: 'Fullplayer' },
  miniplayer: { title: 'Miniplayer' },
  storage: { title: 'Cache & Storage' },
  about: { title: 'About' },
};

type LyricsAlignmentOption = 'center' | 'left' | 'right' | 'justify';
const LYRICS_ALIGN_KEY = 'luna_lyrics_align_v1';
const LYRICS_ALIGN_OPTIONS: Array<{ id: LyricsAlignmentOption; label: string }> = [
  { id: 'center', label: 'Center' },
  { id: 'left', label: 'Left' },
  { id: 'right', label: 'Right' },
  { id: 'justify', label: 'Justify' },
];

function readLyricsAlignmentPref(): LyricsAlignmentOption {
  try {
    const saved = localStorage.getItem(LYRICS_ALIGN_KEY);
    if (saved === 'center' || saved === 'left' || saved === 'right' || saved === 'justify') {
      return saved;
    }
  } catch {
    // ignore storage errors
  }
  return 'center';
}

function LyricsAlignmentControl() {
  const [alignment, setAlignment] = useState<LyricsAlignmentOption>(() =>
    readLyricsAlignmentPref()
  );

  useEffect(() => {
    const onAlignChange = (e: Event) => {
      const detail = (e as CustomEvent<string>).detail;
      if (detail === 'center' || detail === 'left' || detail === 'right' || detail === 'justify') {
        setAlignment(detail);
      }
    };
    window.addEventListener('luna:lyrics-align-change', onAlignChange);
    return () => window.removeEventListener('luna:lyrics-align-change', onAlignChange);
  }, []);

  const handleSelect = (next: LyricsAlignmentOption) => {
    setAlignment(next);
    try {
      localStorage.setItem(LYRICS_ALIGN_KEY, next);
    } catch {
      // ignore storage errors
    }
    window.dispatchEvent(new CustomEvent('luna:lyrics-align-change', { detail: next }));
  };

  return (
    <div className="inline-flex items-center p-1 rounded-xl bg-[#1F1F1F] border border-white/[0.06] gap-0.5">
      {LYRICS_ALIGN_OPTIONS.map((opt) => {
        const active = alignment === opt.id;
        return (
          <button
            key={opt.id}
            type="button"
            onClick={() => handleSelect(opt.id)}
            className={`px-3 py-1.5 rounded-lg text-xs font-medium transition-colors cursor-pointer ${
              active
                ? 'bg-white text-black'
                : 'text-zinc-400 hover:text-white hover:bg-white/5'
            }`}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}

const PLAYBACK_SPEED_OPTIONS = [0.75, 1, 1.25, 1.5] as const;

function ToggleSwitch({
  checked,
  label,
  onToggle,
}: {
  checked: boolean;
  label: string;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      onClick={onToggle}
      className={`w-11 h-6 rounded-full p-0.5 transition-colors duration-150 shrink-0 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/60 ${
        checked ? 'bg-[var(--luna-accent)]' : 'bg-[#2C2C2C]'
      }`}
    >
      <span
        className={`block w-5 h-5 rounded-full transition-transform duration-150 ${
          checked ? 'translate-x-5 bg-black luna-toggle-thumb-on' : 'translate-x-0 bg-zinc-400'
        }`}
      />
    </button>
  );
}

export function SettingsPage({
  settings,
  onUpdateSettings,
  onResetSettings,
  eqPreset = 'flat',
  onApplyEqPreset,
  playbackRate = 1,
  onSetPlaybackRate,
  vaultStats,
  apiStatus: _apiStatus,
  onRefreshStats,
  onVerifyVault: _onVerifyVault,
  onPurgeCache,
  onRemoveDownloads: _onRemoveDownloads,
  displayName,
  onUpdateDisplayName,
  streamStats,
  recentTracks,
  userPlaylists,
  currentTrack,
  isPlaying,
  currentTime,
  duration,
  onPlayTrack,
  onTogglePlay,
  onNavigatePlaylists,
  appVersion = '1.0.0',
  updateChecking = false,
  availableUpdateVersion = null,
  updateInstalling = false,
  updateProgress = null,
  updateStatusText = null,
  onCheckForUpdates,
  onInstallUpdate,
  requestedSection,
}: SettingsPageProps) {
  const [activeSection, setActiveSection] = useState<SettingsSectionId>(
    requestedSection?.id || 'stats'
  );
  const [searchQuery, setSearchQuery] = useState('');
  const [verifyResult, setVerifyResult] = useState<string | null>(null);
  const [confirmRemoveDownloads, setConfirmRemoveDownloads] = useState(false);
  const [removingDownloads, setRemovingDownloads] = useState(false);
  const [confirmReset, setConfirmReset] = useState(false);
  const [nameNotice, setNameNotice] = useState<string | null>(null);
  const [displayNameInput, setDisplayNameInput] = useState(displayName);
  const [editingName, setEditingName] = useState(false);
  const [freeStorageBytes, setFreeStorageBytes] = useState<number | null>(null);

  useEffect(() => {
    if (!requestedSection) return;
    setSearchQuery('');
    setActiveSection(requestedSection.id);
  }, [requestedSection]);

  const normalizedQuery = searchQuery.trim().toLowerCase();

  const filteredNavGroups = useMemo(() => {
    if (!normalizedQuery) return NAV_GROUPS;
    return NAV_GROUPS.map((group) => ({
      ...group,
      items: group.items.filter(
        (item) =>
          item.label.toLowerCase().includes(normalizedQuery) ||
          item.keywords.includes(normalizedQuery) ||
          group.label.toLowerCase().includes(normalizedQuery)
      ),
    })).filter((group) => group.items.length > 0);
  }, [normalizedQuery]);

  const effectiveSection: SettingsSectionId = useMemo(() => {
    if (!normalizedQuery) return activeSection;
    const flat = filteredNavGroups.flatMap((g) => g.items);
    if (flat.some((item) => item.id === activeSection)) return activeSection;
    return flat[0]?.id ?? activeSection;
  }, [activeSection, filteredNavGroups, normalizedQuery]);

  const handleRemoveDownloads = async () => {
    setRemovingDownloads(true);
    try {
      await onPurgeCache();
      setConfirmRemoveDownloads(false);
      setVerifyResult('All cached data and downloads removed from this device.');
      onRefreshStats();
    } finally {
      setRemovingDownloads(false);
    }
  };

  const handleSaveDisplayName = () => {
    const trimmed = displayNameInput.trim().slice(0, 60);
    if (!trimmed) {
      setNameNotice('Display name cannot be empty.');
      return;
    }
    onUpdateDisplayName(trimmed);
    setEditingName(false);
    setNameNotice(`Display name updated to ${trimmed}.`);
    window.setTimeout(() => setNameNotice(null), 2600);
  };

  useEffect(() => {
    setDisplayNameInput(displayName);
  }, [displayName]);

  const effectiveDisplayName = displayName.trim() || 'Listener';
  const profileInitial = effectiveDisplayName.charAt(0).toUpperCase() || 'L';

  const effectiveStats: StreamHistoryStat[] = useMemo(() => {
    if (streamStats.length > 0) return streamStats;
    return recentTracks.map((track, idx) => ({
      track,
      playCount: 1,
      playedAt: Date.now() - idx * 60000,
    }));
  }, [recentTracks, streamStats]);

  const getStatListenSeconds = (s: StreamHistoryStat): number => {
    if (typeof s.listenSeconds === 'number' && Number.isFinite(s.listenSeconds) && s.listenSeconds > 0) {
      return s.listenSeconds;
    }
    return Math.max(0, (s.track.durationSeconds || 0) * Math.max(1, s.playCount || 1));
  };

  const topTracks: StreamHistoryStat[] = useMemo(() => {
    const list = [...effectiveStats];
    list.sort(
      (a, b) =>
        getStatListenSeconds(b) - getStatListenSeconds(a) ||
        b.playCount - a.playCount ||
        b.playedAt - a.playedAt
    );
    return list.slice(0, 5);
  }, [effectiveStats]);

  const topArtists = useMemo(() => {
    const map = new Map<
      string,
      { artist: string; trackIds: Set<string>; totalPlays: number; latestPlayedAt: number }
    >();
    for (const stat of effectiveStats) {
      const segments = parseArtistSegments(stat.track.artist);
      const seenArtistsInTrack = new Set<string>();
      for (const seg of segments) {
        if (seg.type !== 'artist') continue;
        const clean = seg.value.trim();
        if (!clean || /^(unknown artist|various artists|artist)$/i.test(clean)) continue;
        const key = clean.toLowerCase();
        if (seenArtistsInTrack.has(key)) continue;
        seenArtistsInTrack.add(key);

        const entry = map.get(key) || {
          artist: clean,
          trackIds: new Set<string>(),
          totalPlays: 0,
          latestPlayedAt: 0,
        };
        entry.trackIds.add(stat.track.id);
        entry.totalPlays += stat.playCount;
        if (stat.playedAt > entry.latestPlayedAt) {
          entry.latestPlayedAt = stat.playedAt;
        }
        map.set(key, entry);
      }
    }
    return Array.from(map.values())
      .map((entry) => ({
        artist: entry.artist,
        trackCount: entry.trackIds.size,
        totalPlays: entry.totalPlays,
        latestPlayedAt: entry.latestPlayedAt,
      }))
      .sort(
        (a, b) =>
          b.totalPlays - a.totalPlays ||
          b.trackCount - a.trackCount ||
          b.latestPlayedAt - a.latestPlayedAt
      )
      .slice(0, 5);
  }, [effectiveStats]);

  const totalListenSeconds = useMemo(
    () => effectiveStats.reduce((sum, s) => sum + getStatListenSeconds(s), 0),
    [effectiveStats]
  );

  const recentList: StreamHistoryStat[] = useMemo(() => {
    const list = [...effectiveStats];
    list.sort((a, b) => b.playedAt - a.playedAt);
    return list.slice(0, 5);
  }, [effectiveStats]);

  const widgetTrack: Track | null = currentTrack || recentList[0]?.track || null;

  const totalBytes = vaultStats?.total_encrypted_bytes ?? 0;
  const audioBytes = vaultStats?.audio_bytes ?? 0;
  const cacheBytes = vaultStats?.cache_bytes ?? Math.max(0, totalBytes - audioBytes);
  const totalBytesFormatted = formatBytes(totalBytes);
  const [totalNumberPart, totalUnitPart = ''] = totalBytesFormatted.split(' ');
  const cachedTracksCount = vaultStats?.cached_tracks ?? 0;
  const audioSharePercent =
    totalBytes > 0 ? Math.round((audioBytes / totalBytes) * 100) : 0;
  const metaSharePercent =
    totalBytes > 0 ? Math.max(0, 100 - audioSharePercent) : 0;

  const meta = SECTION_META[effectiveSection];

  useEffect(() => {
    if (
      effectiveSection !== 'storage' ||
      typeof navigator === 'undefined' ||
      !navigator.storage?.estimate
    ) {
      return;
    }
    let active = true;
    navigator.storage
      .estimate()
      .then((est) => {
        if (!active) return;
        if (
          typeof est.quota === 'number' &&
          typeof est.usage === 'number' &&
          est.quota > est.usage
        ) {
          setFreeStorageBytes(est.quota - est.usage);
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [effectiveSection, totalBytes]);

  const maxCacheLimitGb =
    settings.maxCacheLimitGb === undefined ? 1 : settings.maxCacheLimitGb;
  const showCachedInLibrary = settings.showCachedInLibrary ?? true;

  const cacheLimitHint =
    maxCacheLimitGb === 1
      ? 'Up to 1 GB reserved for artwork, lyrics, and recent artwork buffers.'
      : maxCacheLimitGb === 3
        ? 'Up to 3 GB reserved for artwork and lyrics cache.'
        : maxCacheLimitGb === 10
          ? 'Up to 10 GB reserved for artwork and lyrics cache.'
          : 'No storage cap on temporary artwork and lyrics cache.';

  return (
    <div className="h-full flex flex-col md:flex-row overflow-hidden bg-[var(--luna-surface)] transition-colors duration-200">
      {/* Left Settings Sidebar */}
      <aside className="w-full md:w-[232px] lg:w-[248px] bg-[var(--luna-canvas)]/65 border-b md:border-b-0 md:border-r border-white/[0.06] flex flex-col shrink-0">
        <div className="p-3 pb-2">
          <div className="relative">
            <Search className="w-3.5 h-3.5 text-zinc-500 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search settings..."
              aria-label="Search settings"
              className="w-full h-9 pl-8 pr-8 rounded-lg bg-[#1A1A1A] border border-white/[0.06] text-xs text-white placeholder:text-zinc-500 focus:outline-none focus:border-white/25 transition-colors"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                aria-label="Clear settings search"
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-zinc-500 hover:text-white cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        </div>

        <nav
          aria-label="Settings categories"
          className="flex-1 overflow-x-auto md:overflow-x-hidden md:overflow-y-auto no-scrollbar px-3 py-2 flex md:flex-col gap-3 md:gap-4"
        >
          {filteredNavGroups.length === 0 ? (
            <p className="px-2.5 py-2 text-xs text-zinc-500">
              No settings match &ldquo;{searchQuery}&rdquo;.
            </p>
          ) : (
            filteredNavGroups.map((group) => (
              <div key={group.label} className="flex md:flex-col gap-1 shrink-0">
                <span className="hidden md:block px-2.5 pb-1 text-[11px] font-medium text-zinc-500">
                  {group.label}
                </span>
                {group.items.map((item) => {
                  const Icon = item.icon;
                  const active = effectiveSection === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => setActiveSection(item.id)}
                      className={`h-9 px-2.5 rounded-lg flex items-center gap-2.5 text-xs font-medium whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
                        active
                          ? 'bg-[var(--luna-surface-elevated)] text-white'
                          : 'text-zinc-400 hover:text-white hover:bg-white/[0.04]'
                      }`}
                    >
                      <Icon className="w-4 h-4 shrink-0" />
                      <span>{item.label}</span>
                    </button>
                  );
                })}
              </div>
            ))
          )}
        </nav>
      </aside>

      {/* Right Scrollable Settings Panel */}
      <div className="relative flex-1 min-w-0 h-full overflow-y-auto overflow-x-hidden overscroll-none no-scrollbar">
        {/* Top-of-page White-to-Black Ambient Gradient matching HomePage */}
        <div
          aria-hidden="true"
          className={`pointer-events-none absolute inset-x-0 top-0 h-80 ${
            settings.monochromeArtwork
              ? 'bg-gradient-to-b from-[#232323] via-[#171717]/80 to-transparent'
              : 'bg-gradient-to-b from-white/25 via-white/[0.08] to-transparent'
          }`}
        />

        <div className="relative z-10 w-full flex flex-col gap-6 px-6 py-5 lg:px-7 lg:py-6">
          <div className="flex items-center justify-between gap-4">
            <h1
              className="text-2xl font-semibold text-white tracking-tight"
              style={{ fontFamily: 'var(--font-display)' }}
            >
              {meta.title}
            </h1>
          </div>

          {/* LISTENING STATS SECTION (replaces Account) */}
          {effectiveSection === 'stats' && (
            <div className="flex flex-col gap-5">
              {/* Local Profile Header + Inline Display Name Editor */}
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-2 border-b border-white/[0.06]">
                <div className="flex items-center gap-3.5 min-w-0">
                  <div className="w-12 h-12 rounded-2xl bg-[#1E1E1E] border border-white/10 flex items-center justify-center shrink-0">
                    <span
                      className="text-2xl font-bold text-white select-none"
                      style={{ fontFamily: 'var(--font-display)' }}
                    >
                      {profileInitial}
                    </span>
                  </div>
                  <div className="min-w-0">
                    <h2
                      className="text-xl font-bold text-white tracking-tight truncate leading-tight"
                      style={{ fontFamily: 'var(--font-display)' }}
                    >
                      {effectiveDisplayName}
                    </h2>
                    <p className="text-xs text-zinc-400 mt-0.5 truncate">
                      Saved locally on this device
                      {totalListenSeconds > 0
                        ? ` · ${formatListeningTime(totalListenSeconds)} listened`
                        : ''}
                    </p>
                  </div>
                </div>

                {editingName ? (
                  <div className="flex items-center gap-2 shrink-0">
                    <input
                      type="text"
                      value={displayNameInput}
                      maxLength={60}
                      autoFocus
                      onChange={(e) => setDisplayNameInput(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          handleSaveDisplayName();
                        } else if (e.key === 'Escape') {
                          setDisplayNameInput(displayName);
                          setEditingName(false);
                        }
                      }}
                      placeholder="Your display name"
                      aria-label="Display name"
                      className="h-8 w-44 sm:w-48 px-3 rounded-lg bg-[#1A1A1A] border border-white/15 text-xs text-white placeholder:text-zinc-500 focus:outline-none focus:border-white/35 transition-colors"
                    />
                    <button
                      type="button"
                      disabled={!displayNameInput.trim()}
                      onClick={handleSaveDisplayName}
                      className="h-8 px-3 rounded-lg bg-white text-black hover:bg-zinc-200 disabled:bg-[#262626] disabled:text-zinc-500 text-xs font-semibold whitespace-nowrap shrink-0 cursor-pointer transition-colors"
                    >
                      Save
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setDisplayNameInput(displayName);
                        setEditingName(false);
                      }}
                      className="h-8 px-2.5 rounded-lg bg-white/10 hover:bg-white/15 text-xs text-zinc-300 hover:text-white cursor-pointer transition-colors"
                    >
                      Cancel
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => {
                      setDisplayNameInput(displayName);
                      setEditingName(true);
                    }}
                    className="h-8 px-3.5 rounded-lg bg-[#242424] hover:bg-[#303030] text-xs font-medium text-white whitespace-nowrap shrink-0 cursor-pointer transition-colors w-fit"
                  >
                    Edit name
                  </button>
                )}
              </div>

              {nameNotice && (
                <div className="px-1 py-1 text-xs text-zinc-200 flex items-center gap-2">
                  <CheckCircle2 className="w-4 h-4 text-white shrink-0" />
                  <span>{nameNotice}</span>
                </div>
              )}

              {/* 2-Column Listening Stats Grid */}
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-3.5 items-start">
                {/* Left Column: Top Tracks & Recent */}
                <div className="flex flex-col gap-3.5">
                  <div className="bg-[#181818] border border-white/[0.06] rounded-2xl p-4 flex flex-col gap-2.5">
                    <div className="flex items-baseline justify-between gap-2">
                      <div className="flex items-baseline gap-1.5">
                        <h3 className="text-sm font-bold text-white tracking-tight">Top tracks</h3>
                        <span className="text-[11px] text-zinc-400 font-medium">Most listened</span>
                      </div>
                      {totalListenSeconds > 0 && (
                        <span className="text-[11px] text-zinc-400 font-mono tabular-nums">
                          {formatListeningTime(totalListenSeconds)}
                        </span>
                      )}
                    </div>

                    {topTracks.length === 0 ? (
                      <p className="text-xs text-zinc-500 py-4 text-center">
                        Play tracks to build your top tracks list
                      </p>
                    ) : (
                      <div className="flex flex-col gap-0.5">
                        {topTracks.map((stat, idx) => {
                          const isCurrent = stat.track.id === currentTrack?.id;
                          const listenedSec = getStatListenSeconds(stat);
                          return (
                            <button
                              key={`${stat.track.id}-${idx}`}
                              type="button"
                              onClick={() => onPlayTrack(stat.track, topTracks.map((s) => s.track))}
                              title={`${stat.track.title} (${formatListeningTime(listenedSec)} · ${stat.playCount} ${stat.playCount === 1 ? 'play' : 'plays'})`}
                              className={`group w-full flex items-center gap-2.5 p-1.5 rounded-xl transition-colors cursor-pointer text-left ${
                                isCurrent ? 'bg-[#262626]' : 'hover:bg-[#202020]'
                              }`}
                            >
                              <span className="w-3.5 text-center text-xs font-semibold text-zinc-500 tabular-nums">
                                {idx + 1}
                              </span>
                              <div className="relative w-8 h-8 rounded-md overflow-hidden shrink-0 bg-zinc-900 border border-white/5">
                                <ArtworkImage
                                  src={stat.track.thumbnail}
                                  trackId={stat.track.id}
                                  alt={stat.track.title}
                                  className="w-full h-full object-cover"
                                  monochrome={settings.monochromeArtwork}
                                />
                                <span
                                  className={`absolute inset-0 bg-black/50 flex items-center justify-center transition-opacity ${
                                    isCurrent ? 'opacity-100' : 'opacity-0 group-hover:opacity-100'
                                  }`}
                                >
                                  {isCurrent && isPlaying ? (
                                    <Pause className="w-3.5 h-3.5 text-white" fill="currentColor" />
                                  ) : (
                                    <Play className="w-3.5 h-3.5 text-white ml-0.5" fill="currentColor" />
                                  )}
                                </span>
                              </div>
                              <div className="min-w-0 flex-1">
                                <p className="text-xs font-medium text-white truncate leading-tight">
                                  {stat.track.title}
                                </p>
                                <p className="text-[11px] text-zinc-400 truncate mt-0.5 leading-tight">
                                  {stat.track.artist}
                                </p>
                              </div>
                              {listenedSec > 0 && (
                                <span className="text-[10px] text-zinc-500 font-mono tabular-nums shrink-0 pr-1">
                                  {formatListeningTime(listenedSec)}
                                </span>
                              )}
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>

                  <div className="bg-[#181818] border border-white/[0.06] rounded-2xl p-4 flex flex-col gap-2.5">
                    <h3 className="text-sm font-bold text-white tracking-tight">Recent</h3>
                    {recentList.length === 0 ? (
                      <p className="text-xs text-zinc-500 py-4 text-center">
                        No recent listening history
                      </p>
                    ) : (
                      <div className="flex flex-col gap-0.5">
                        {recentList.map((stat, idx) => {
                          const isCurrent = stat.track.id === currentTrack?.id;
                          return (
                            <button
                              key={`recent-${stat.track.id}-${idx}`}
                              type="button"
                              onClick={() => onPlayTrack(stat.track, recentList.map((s) => s.track))}
                              className={`group w-full flex items-center gap-2.5 p-1.5 rounded-xl transition-colors cursor-pointer text-left ${
                                isCurrent ? 'bg-[#262626]' : 'hover:bg-[#202020]'
                              }`}
                            >
                              <div className="relative w-8 h-8 rounded-md overflow-hidden shrink-0 bg-zinc-900 border border-white/5">
                                <ArtworkImage
                                  src={stat.track.thumbnail}
                                  trackId={stat.track.id}
                                  alt={stat.track.title}
                                  className="w-full h-full object-cover"
                                  monochrome={settings.monochromeArtwork}
                                />
                                <span
                                  className={`absolute inset-0 bg-black/50 flex items-center justify-center transition-opacity ${
                                    isCurrent ? 'opacity-100' : 'opacity-0 group-hover:opacity-100'
                                  }`}
                                >
                                  {isCurrent && isPlaying ? (
                                    <Pause className="w-3.5 h-3.5 text-white" fill="currentColor" />
                                  ) : (
                                    <Play className="w-3.5 h-3.5 text-white ml-0.5" fill="currentColor" />
                                  )}
                                </span>
                              </div>
                              <div className="min-w-0 flex-1">
                                <p className="text-xs font-medium text-white truncate leading-tight">
                                  {stat.track.title}
                                </p>
                                <p className="text-[11px] text-zinc-400 truncate mt-0.5 leading-tight">
                                  {stat.track.artist}
                                </p>
                              </div>
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>
                </div>

                {/* Right Column: Top Artists, Pinned Playlists, Now Playing */}
                <div className="flex flex-col gap-3.5">
                  <div className="relative bg-[#181818] border border-white/[0.06] rounded-2xl p-4 flex flex-col gap-2.5 overflow-hidden min-h-[195px]">
                    <div className="flex items-baseline gap-1.5 z-10">
                      <h3 className="text-sm font-bold text-white tracking-tight">Top artists</h3>
                      <span className="text-[11px] text-zinc-400 font-medium">Most streamed</span>
                    </div>

                    {topArtists.length > 0 && (
                      <div
                        className="absolute right-3 top-2.5 pointer-events-none select-none opacity-85 z-0"
                        aria-hidden="true"
                      >
                        <div className="relative w-36 h-36">
                          {topArtists[0] && (
                            <div className="absolute top-1 right-9 w-14 h-14 rounded-full ring-2 ring-[#181818] overflow-hidden shadow-2xl">
                              <ArtistAvatar
                                artist={topArtists[0].artist}
                                className="w-full h-full object-cover"
                                monochrome={settings.monochromeArtwork}
                              />
                            </div>
                          )}
                          {topArtists[1] && (
                            <div className="absolute top-4 right-0 w-12 h-12 rounded-full ring-2 ring-[#181818] overflow-hidden shadow-2xl">
                              <ArtistAvatar
                                artist={topArtists[1].artist}
                                className="w-full h-full object-cover"
                                monochrome={settings.monochromeArtwork}
                              />
                            </div>
                          )}
                          {topArtists[2] && (
                            <div className="absolute top-14 right-12 w-12 h-12 rounded-full ring-2 ring-[#181818] overflow-hidden shadow-2xl">
                              <ArtistAvatar
                                artist={topArtists[2].artist}
                                className="w-full h-full object-cover"
                                monochrome={settings.monochromeArtwork}
                              />
                            </div>
                          )}
                          {topArtists[3] && (
                            <div className="absolute top-14 right-1 w-11 h-11 rounded-full ring-2 ring-[#181818] overflow-hidden shadow-2xl">
                              <ArtistAvatar
                                artist={topArtists[3].artist}
                                className="w-full h-full object-cover"
                                monochrome={settings.monochromeArtwork}
                              />
                            </div>
                          )}
                        </div>
                      </div>
                    )}

                    {topArtists.length === 0 ? (
                      <p className="text-xs text-zinc-500 py-8 text-center">No top artists yet</p>
                    ) : (
                      <div className="flex flex-col gap-1 z-10 max-w-[65%]">
                        {topArtists.map((item, idx) => (
                          <div
                            key={`${item.artist}-${idx}`}
                            className="bg-[#242424]/90 border border-white/5 px-2.5 py-1 rounded-full flex items-center gap-2 select-none max-w-fit"
                            title={`${item.artist} (${item.totalPlays} ${item.totalPlays === 1 ? 'stream' : 'streams'})`}
                          >
                            <span className="text-xs font-semibold text-zinc-400 w-2.5 text-center tabular-nums">
                              {idx + 1}
                            </span>
                            <div className="w-5 h-5 rounded-full overflow-hidden shrink-0 bg-zinc-800">
                              <ArtistAvatar
                                artist={item.artist}
                                className="w-full h-full object-cover"
                                monochrome={settings.monochromeArtwork}
                              />
                            </div>
                            <span className="text-xs font-medium text-white truncate max-w-[120px]">
                              {item.artist}
                            </span>
                            <span className="text-[10px] font-mono tabular-nums text-zinc-400 shrink-0">
                              {item.totalPlays}
                            </span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>

                  <div className="bg-[#181818] border border-white/[0.06] rounded-2xl p-4 flex flex-col gap-2.5">
                    <h3 className="text-sm font-bold text-white tracking-tight">Pinned playlists</h3>
                    {userPlaylists.length > 0 ? (
                      <div className="grid grid-cols-2 gap-2">
                        {userPlaylists.slice(0, 4).map((pl) => (
                          <button
                            key={pl.id}
                            type="button"
                            onClick={onNavigatePlaylists}
                            className="p-2 rounded-xl bg-[#222222] hover:bg-[#2A2A2A] border border-white/5 flex items-center gap-2 text-left transition-colors cursor-pointer"
                          >
                            <div className="w-8 h-8 rounded-lg overflow-hidden bg-zinc-800 shrink-0">
                              <PlaylistArtwork
                                tracks={pl.tracks}
                                fallbackSrc={pl.coverImage}
                                alt={pl.name}
                                className="w-full h-full"
                                monochrome={settings.monochromeArtwork}
                                iconClassName="w-4 h-4 text-zinc-500"
                              />
                            </div>
                            <div className="min-w-0 flex-1">
                              <p className="text-xs font-medium text-white truncate">{pl.name}</p>
                              <p className="text-[10px] text-zinc-400">
                                {pl.tracks.length} {pl.tracks.length === 1 ? 'song' : 'songs'}
                              </p>
                            </div>
                          </button>
                        ))}
                      </div>
                    ) : (
                      <div className="p-2.5 rounded-xl bg-[#202020] border border-white/5 flex items-center justify-between gap-2.5">
                        <div className="flex items-center gap-2.5 min-w-0">
                          <div className="w-8 h-8 rounded-lg bg-[#282828] flex items-center justify-center text-zinc-400 shrink-0">
                            <ListMusic className="w-4 h-4" />
                          </div>
                          <div className="min-w-0">
                            <p className="text-xs font-medium text-white truncate">No playlists yet</p>
                            <p className="text-[10px] text-zinc-400 truncate">
                              Create or import playlists locally
                            </p>
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={onNavigatePlaylists}
                          className="px-3 py-1 rounded-md bg-white hover:bg-zinc-200 text-black text-xs font-semibold transition-colors cursor-pointer shrink-0"
                        >
                          Open playlists
                        </button>
                      </div>
                    )}
                  </div>

                  <div className="bg-[#181818] border border-white/[0.06] rounded-2xl p-3.5 flex items-center gap-3">
                    {widgetTrack ? (
                      <>
                        <div className="relative w-12 h-12 rounded-xl overflow-hidden shrink-0 bg-zinc-900 border border-white/5">
                          <ArtworkImage
                            src={widgetTrack.thumbnail}
                            trackId={widgetTrack.id}
                            alt={widgetTrack.title}
                            className="w-full h-full object-cover"
                            monochrome={settings.monochromeArtwork}
                          />
                        </div>
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center justify-between gap-1.5">
                            <p className="text-xs font-semibold text-white truncate">
                              {widgetTrack.title}
                            </p>
                            <span className="text-[10px] text-zinc-400 font-medium shrink-0">
                              {isPlaying && currentTrack?.id === widgetTrack.id ? 'Playing' : 'Paused'}
                            </span>
                          </div>
                          <p className="text-[11px] text-zinc-400 truncate mt-0.5">
                            {widgetTrack.artist}
                          </p>
                          <div className="flex items-center gap-1.5 mt-1.5">
                            <span className="text-[10px] text-zinc-500 font-mono tabular-nums">
                              {currentTrack?.id === widgetTrack.id ? formatTime(currentTime) : '0:00'}
                            </span>
                            <div className="flex-1 h-1 bg-zinc-800 rounded-full overflow-hidden">
                              <div
                                className="h-full bg-zinc-400 rounded-full"
                                style={{
                                  width: `${
                                    currentTrack?.id === widgetTrack.id && (duration || widgetTrack.durationSeconds) > 0
                                      ? Math.min(100, (currentTime / (duration || widgetTrack.durationSeconds)) * 100)
                                      : 0
                                  }%`,
                                }}
                              />
                            </div>
                            <span className="text-[10px] text-zinc-500 font-mono tabular-nums">
                              {currentTrack?.id === widgetTrack.id && duration > 0
                                ? formatTime(duration)
                                : widgetTrack.durationLabel || '0:00'}
                            </span>
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={() => {
                            if (currentTrack?.id === widgetTrack.id) {
                              onTogglePlay();
                            } else {
                              onPlayTrack(widgetTrack);
                            }
                          }}
                          aria-label={isPlaying && currentTrack?.id === widgetTrack.id ? 'Pause' : 'Play'}
                          className="w-8 h-8 rounded-full bg-white hover:bg-zinc-200 text-black flex items-center justify-center shrink-0 transition-colors cursor-pointer"
                        >
                          {isPlaying && currentTrack?.id === widgetTrack.id ? (
                            <Pause className="w-3.5 h-3.5 fill-black" />
                          ) : (
                            <Play className="w-3.5 h-3.5 fill-black ml-0.5" />
                          )}
                        </button>
                      </>
                    ) : (
                      <div className="flex items-center gap-3 w-full py-1">
                        <div className="w-12 h-12 rounded-xl bg-zinc-900 border border-white/5 flex items-center justify-center shrink-0 text-zinc-500">
                          <Disc3 className="w-5 h-5" />
                        </div>
                        <div className="min-w-0 flex-1">
                          <p className="text-xs font-semibold text-zinc-300">Nothing playing</p>
                          <p className="text-[11px] text-zinc-500 mt-0.5">
                            Start listening to see your active track here
                          </p>
                        </div>
                      </div>
                    )}
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* PLAYBACK SECTION */}
          {effectiveSection === 'playback' && (
            <div className="flex flex-col gap-6">
              {/* Playback Quality Sub-Settings */}
              <section className="flex flex-col gap-1">
                <h3 className="text-sm font-semibold text-white px-1">
                  Playback Quality
                </h3>
                <div className="divide-y divide-white/[0.06]">
                  {/* Preferred Audio Quality */}
                  <div className="px-1 py-4 flex items-center justify-between gap-4 flex-wrap sm:flex-nowrap">
                    <div>
                      <p className="text-sm font-medium text-white">
                        Preferred Audio Quality
                      </p>
                      <p className="text-xs text-zinc-400 mt-0.5">
                        Saver: lowest (~48–64 kbps) · Balanced: ~64–96 kbps · Best: up to 160 kbps
                      </p>
                    </div>
                    <div className="inline-flex p-1 rounded-lg bg-[#111111] border border-white/[0.06] shrink-0">
                      {(['best', 'balanced', 'saver'] as const).map((q) => (
                        <button
                          key={q}
                          type="button"
                          onClick={() => onUpdateSettings({ audioQuality: q })}
                          className={`px-3 py-1 text-xs rounded-md capitalize whitespace-nowrap transition-colors cursor-pointer ${
                            settings.audioQuality === q
                              ? 'bg-[#2A2A2A] text-white font-medium'
                              : 'text-zinc-400 hover:text-white'
                          }`}
                        >
                          {q}
                        </button>
                      ))}
                    </div>
                  </div>

                  {/* Preferred Download Quality */}
                  <div className="px-1 py-4 flex items-center justify-between gap-4 flex-wrap sm:flex-nowrap">
                    <div>
                      <p className="text-sm font-medium text-white">
                        Preferred Download Quality
                      </p>
                      <p className="text-xs text-zinc-400 mt-0.5">
                        Bitrate target when saving and downloading songs for offline playback
                      </p>
                    </div>
                    <div className="inline-flex p-1 rounded-lg bg-[#111111] border border-white/[0.06] shrink-0">
                      {(['best', 'balanced', 'saver'] as const).map((q) => (
                        <button
                          key={q}
                          type="button"
                          onClick={() => onUpdateSettings({ downloadQuality: q })}
                          className={`px-3 py-1 text-xs rounded-md capitalize whitespace-nowrap transition-colors cursor-pointer ${
                            (settings.downloadQuality || settings.audioQuality) === q
                              ? 'bg-[#2A2A2A] text-white font-medium'
                              : 'text-zinc-400 hover:text-white'
                          }`}
                        >
                          {q}
                        </button>
                      ))}
                    </div>
                  </div>

                  {/* Equalizer Preset */}
                  {onApplyEqPreset && (
                    <div className="px-1 py-4 flex items-center justify-between gap-4 flex-wrap sm:flex-nowrap">
                      <div>
                        <p className="text-sm font-medium text-white">
                          Equalizer Preset
                        </p>
                        <p className="text-xs text-zinc-400 mt-0.5">
                          5-band EQ profile synced with the miniplayer controls
                        </p>
                      </div>
                      <div className="inline-flex p-1 rounded-lg bg-[#111111] border border-white/[0.06] shrink-0 flex-wrap">
                        {(
                          Object.keys(EQ_PRESETS) as Array<Exclude<EqPresetId, 'custom'>>
                        ).map((id) => (
                          <button
                            key={id}
                            type="button"
                            onClick={() => onApplyEqPreset(id)}
                            className={`px-2.5 py-1 text-xs rounded-md whitespace-nowrap transition-colors cursor-pointer ${
                              eqPreset === id
                                ? 'bg-[#2A2A2A] text-white font-medium'
                                : 'text-zinc-400 hover:text-white'
                            }`}
                          >
                            {EQ_PRESETS[id].label}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}

                  {/* Playback Speed */}
                  {onSetPlaybackRate && (
                    <div className="px-1 py-4 flex items-center justify-between gap-4 flex-wrap sm:flex-nowrap">
                      <div>
                        <p className="text-sm font-medium text-white">
                          Playback Speed
                        </p>
                        <p className="text-xs text-zinc-400 mt-0.5">
                          Default tempo multiplier for active playback
                        </p>
                      </div>
                      <div className="inline-flex p-1 rounded-lg bg-[#111111] border border-white/[0.06] shrink-0">
                        {PLAYBACK_SPEED_OPTIONS.map((rate) => (
                          <button
                            key={rate}
                            type="button"
                            onClick={() => onSetPlaybackRate(rate)}
                            className={`px-3 py-1 text-xs font-mono tabular-nums rounded-md whitespace-nowrap transition-colors cursor-pointer ${
                              Math.abs(playbackRate - rate) < 0.01
                                ? 'bg-[#2A2A2A] text-white font-medium'
                                : 'text-zinc-400 hover:text-white'
                            }`}
                          >
                            {rate}x
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              </section>

              {/* Auto Mix Sub-Settings */}
              <section className="flex flex-col gap-1">
                <h3 className="text-sm font-semibold text-white px-1">Auto Mix</h3>
                <div className="divide-y divide-white/[0.06]">
                  {/* Enable Auto Mix */}
                  <div className="px-1 py-4 flex items-center justify-between gap-4">
                    <div>
                      <p className="text-sm font-medium text-white">
                        Enable Auto Mix
                      </p>
                      <p className="text-xs text-zinc-400 mt-0.5">
                        Seamlessly blends songs together with varied DJ-style transitions, beatmatching, and automatic overlap timing
                      </p>
                    </div>
                    <ToggleSwitch
                      checked={settings.autoMix ?? false}
                      label="Toggle Auto Mix"
                      onToggle={() =>
                        onUpdateSettings({ autoMix: !(settings.autoMix ?? false) })
                      }
                    />
                  </div>
                </div>
              </section>

              {/* Audio Settings Sub-Settings */}
              <section className="flex flex-col gap-1">
                <h3 className="text-sm font-semibold text-white px-1">
                  Audio Settings
                </h3>
                <div className="divide-y divide-white/[0.06]">
                  {/* Audio Normalization */}
                  <div className="px-1 py-4 flex items-center justify-between gap-4">
                    <div>
                      <p className="text-sm font-medium text-white">
                        Audio Normalization
                      </p>
                      <p className="text-xs text-zinc-400 mt-0.5">
                        Will normalize sound level for all songs
                      </p>
                    </div>
                    <ToggleSwitch
                      checked={settings.audioNormalization ?? true}
                      label="Toggle Audio Normalization"
                      onToggle={() =>
                        onUpdateSettings({
                          audioNormalization: !(settings.audioNormalization ?? true),
                        })
                      }
                    />
                  </div>
                </div>
              </section>
            </div>
          )}

          {/* APPEARANCE SECTION */}
          {effectiveSection === 'appearance' && (
            <div className="flex flex-col gap-6">
              {/* Theme */}
              <section className="flex flex-col gap-1">
                <h3 className="text-sm font-semibold text-white px-1">
                  Theme
                </h3>
                <div className="divide-y divide-white/[0.06]">
                  <div className="px-1 py-4 flex items-center justify-between gap-4 flex-wrap">
                    <div>
                      <p className="text-sm font-medium text-white">App Theme</p>
                      <p className="text-xs text-zinc-400 mt-0.5">
                        Switch between dark and light interface surfaces
                      </p>
                    </div>
                    <div className="inline-flex items-center p-1 rounded-xl bg-[#1F1F1F] border border-white/[0.06] gap-0.5">
                      {(
                        [
                          { id: 'dark', label: 'Dark' },
                          { id: 'light', label: 'Light' },
                        ] as const
                      ).map((opt) => {
                        const active = (settings.theme ?? 'dark') === opt.id;
                        return (
                          <button
                            key={opt.id}
                            type="button"
                            onClick={() => onUpdateSettings({ theme: opt.id })}
                            className={`px-3.5 py-1.5 rounded-lg text-xs font-medium transition-colors cursor-pointer ${
                              active
                                ? 'bg-white text-black'
                                : 'text-zinc-400 hover:text-white hover:bg-white/5'
                            }`}
                          >
                            {opt.label}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                </div>
              </section>

              {/* Artwork Styling */}
              <section className="flex flex-col gap-1">
                <h3 className="text-sm font-semibold text-white px-1">
                  Artwork
                </h3>
                <div className="divide-y divide-white/[0.06]">
                  <div className="px-1 py-4 flex items-center justify-between gap-4">
                    <div>
                      <p className="text-sm font-medium text-white">Monochrome Artwork</p>
                      <p className="text-xs text-zinc-400 mt-0.5">
                        Display album and track covers in clean grayscale across the interface
                      </p>
                    </div>
                    <ToggleSwitch
                      checked={settings.monochromeArtwork}
                      label="Toggle Monochrome Artwork"
                      onToggle={() =>
                        onUpdateSettings({
                          monochromeArtwork: !settings.monochromeArtwork,
                        })
                      }
                    />
                  </div>
                </div>
              </section>
            </div>
          )}

          {/* FULLPLAYER SECTION */}
          {effectiveSection === 'fullplayer' && (
            <div className="flex flex-col gap-6">
              <section className="flex flex-col gap-1">
                <h3 className="text-sm font-semibold text-white px-1">Lyrics</h3>
                <div className="divide-y divide-white/[0.06]">
                  <div className="px-1 py-4 flex items-center justify-between gap-4 flex-wrap">
                    <div>
                      <p className="text-sm font-medium text-white">Lyrics Provider</p>
                      <p className="text-xs text-zinc-400 mt-0.5">
                        Choose the primary source for synced and plain lyrics
                      </p>
                    </div>
                    <div className="inline-flex items-center p-1 rounded-xl bg-[#1F1F1F] border border-white/[0.06] gap-0.5">
                      {(
                        [
                          { id: 'lrclib', label: 'LRCLIB' },
                          { id: 'musixmatch', label: 'Musixmatch' },
                        ] as const
                      ).map((opt) => {
                        const active = (settings.lyricsProvider ?? 'lrclib') === opt.id;
                        return (
                          <button
                            key={opt.id}
                            type="button"
                            onClick={() => onUpdateSettings({ lyricsProvider: opt.id })}
                            className={`px-3.5 py-1.5 rounded-lg text-xs font-medium transition-colors cursor-pointer ${
                              active
                                ? 'bg-white text-black'
                                : 'text-zinc-400 hover:text-white hover:bg-white/5'
                            }`}
                          >
                            {opt.label}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div className="px-1 py-4 flex items-center justify-between gap-4 flex-wrap">
                    <div>
                      <p className="text-sm font-medium text-white">Lyrics Alignment</p>
                      <p className="text-xs text-zinc-400 mt-0.5">
                        Choose how synced and plain lyrics align inside the Fullplayer view
                      </p>
                    </div>
                    <LyricsAlignmentControl />
                  </div>

                  <div className="px-1 py-4 flex items-center justify-between gap-4 flex-wrap">
                    <div>
                      <p className="text-sm font-medium text-white">Lyrics Font</p>
                      <p className="text-xs text-zinc-400 mt-0.5">
                        Choose the typeface used for lyrics in the Fullplayer view
                      </p>
                    </div>
                    <div className="inline-flex flex-wrap items-center p-1 rounded-xl bg-[#1F1F1F] border border-white/[0.06] gap-0.5">
                      {LYRICS_FONT_OPTIONS.map((opt) => {
                        const active = (settings.lyricsFont ?? 'outfit') === opt.id;
                        return (
                          <button
                            key={opt.id}
                            type="button"
                            onClick={() => onUpdateSettings({ lyricsFont: opt.id })}
                            style={{ fontFamily: opt.fontFamily }}
                            className={`px-3 py-1.5 rounded-lg text-xs font-medium transition-colors cursor-pointer ${
                              active
                                ? 'bg-white text-black'
                                : 'text-zinc-400 hover:text-white hover:bg-white/5'
                            }`}
                          >
                            {opt.label}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div className="px-1 py-4 flex items-center justify-between gap-4 flex-wrap">
                    <div>
                      <p className="text-sm font-medium text-white">Lyrics Font Size</p>
                      <p className="text-xs text-zinc-400 mt-0.5">
                        Adjust the size of synced and plain lyrics lines
                      </p>
                    </div>
                    <div className="inline-flex items-center p-1 rounded-xl bg-[#1F1F1F] border border-white/[0.06] gap-0.5">
                      {LYRICS_FONT_SIZE_OPTIONS.map((opt) => {
                        const active = (settings.lyricsFontSize ?? 'medium') === opt.id;
                        return (
                          <button
                            key={opt.id}
                            type="button"
                            onClick={() => onUpdateSettings({ lyricsFontSize: opt.id })}
                            className={`px-3 py-1.5 rounded-lg text-xs font-medium transition-colors cursor-pointer ${
                              active
                                ? 'bg-white text-black'
                                : 'text-zinc-400 hover:text-white hover:bg-white/5'
                            }`}
                          >
                            {opt.label}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div className="px-1 py-4 flex items-center justify-between gap-4">
                    <div>
                      <p className="text-sm font-medium text-white">Auto-Scroll Lyrics</p>
                      <p className="text-xs text-zinc-400 mt-0.5">
                        Automatically scroll and center the currently playing lyric line
                      </p>
                    </div>
                    <ToggleSwitch
                      checked={settings.autoScrollLyrics ?? true}
                      label="Toggle Auto-Scroll Lyrics"
                      onToggle={() =>
                        onUpdateSettings({
                          autoScrollLyrics: !(settings.autoScrollLyrics ?? true),
                        })
                      }
                    />
                  </div>
                </div>
              </section>
            </div>
          )}

          {/* MINIPLAYER SECTION */}
          {effectiveSection === 'miniplayer' && (
            <div className="flex flex-col gap-6">
              {/* Player Layout Surfaces */}
              <section className="flex flex-col gap-1">
                <h3 className="text-sm font-semibold text-white px-1">Player Controls</h3>
                <div className="divide-y divide-white/[0.06]">
                  <div className="px-1 py-4 flex items-center justify-between gap-4">
                    <div>
                      <p className="text-sm font-medium text-white">Floating Miniplayer</p>
                      <p className="text-xs text-zinc-400 mt-0.5">
                        Keep the bottom playback bar visible across pages
                      </p>
                    </div>
                    <ToggleSwitch
                      checked={settings.miniplayer ?? true}
                      label="Toggle Miniplayer"
                      onToggle={() =>
                        onUpdateSettings({ miniplayer: !(settings.miniplayer ?? true) })
                      }
                    />
                  </div>

                  <div className="px-1 py-4 flex items-center justify-between gap-4">
                    <div>
                      <p className="text-sm font-medium text-white">
                        Simplify Miniplayer
                      </p>
                      <p className="text-xs text-zinc-400 mt-0.5">
                        Show a cleaner, minimal bar with only essential playback controls
                      </p>
                    </div>
                    <ToggleSwitch
                      checked={settings.simplifyMiniplayer ?? false}
                      label="Toggle Simplify Miniplayer"
                      onToggle={() =>
                        onUpdateSettings({
                          simplifyMiniplayer: !(settings.simplifyMiniplayer ?? false),
                        })
                      }
                    />
                  </div>
                </div>
              </section>
            </div>
          )}

          {/* CACHE & STORAGE SECTION */}
          {effectiveSection === 'storage' && (
            <div className="flex flex-col gap-6">
              {/* Storage Breakdown Readout */}
              <div className="flex flex-col gap-3">
                <div className="flex items-baseline justify-between gap-4">
                  <div className="flex items-baseline gap-1.5 font-mono tabular-nums">
                    <span className="text-3xl font-bold text-white tracking-tight">
                      {totalNumberPart}
                    </span>
                    <span className="text-sm font-medium text-zinc-400">{totalUnitPart}</span>
                  </div>
                  <span className="text-xs text-zinc-400 font-mono tabular-nums">
                    {freeStorageBytes !== null
                      ? `${formatBytes(freeStorageBytes)} free`
                      : `${cachedTracksCount} ${cachedTracksCount === 1 ? 'song' : 'songs'} cached`}
                  </span>
                </div>

                <div className="h-2 w-full rounded-full bg-[#242424] overflow-hidden flex">
                  {audioSharePercent > 0 && (
                    <div
                      className="h-full bg-white transition-all duration-300"
                      style={{ width: `${audioSharePercent}%` }}
                    />
                  )}
                  {metaSharePercent > 0 && (
                    <div
                      className="h-full bg-[#525252] transition-all duration-300"
                      style={{ width: `${metaSharePercent}%` }}
                    />
                  )}
                </div>

                <div className="flex items-center gap-5 text-xs text-zinc-400 font-mono tabular-nums flex-wrap">
                  <span className="inline-flex items-center gap-2">
                    <span className="w-2 h-2 rounded-full bg-white shrink-0" />
                    <span>Your music {formatBytes(audioBytes)}</span>
                  </span>
                  <span className="inline-flex items-center gap-2">
                    <span className="w-2 h-2 rounded-full bg-[#525252] shrink-0" />
                    <span>Cache {formatBytes(cacheBytes)}</span>
                  </span>
                </div>
              </div>

              {/* Downloads Group */}
              <section className="flex flex-col gap-1">
                <h3 className="text-sm font-semibold text-white px-1">Downloads</h3>

                <div className="divide-y divide-white/[0.06]">
                  <div className="px-1 py-4 flex items-center justify-between gap-4 flex-wrap sm:flex-nowrap">
                    <div className="min-w-0">
                      <p className="text-sm font-medium text-white">Remove downloads</p>
                      <p className="text-xs text-zinc-400 mt-0.5">
                        Destroy the entire cache folder data on this device, including downloaded songs, artwork, lyrics, and temporary cache.
                      </p>
                    </div>
                    {!confirmRemoveDownloads ? (
                      <button
                        type="button"
                        onClick={() => setConfirmRemoveDownloads(true)}
                        className="h-8 px-3.5 rounded-lg border border-white/10 hover:border-white/20 hover:bg-white/5 text-xs font-medium text-zinc-300 hover:text-white flex items-center gap-2 whitespace-nowrap shrink-0 transition-colors cursor-pointer"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                        <span>Remove downloads</span>
                      </button>
                    ) : (
                      <div className="flex items-center gap-2 shrink-0">
                        <span className="text-xs text-zinc-400">Clear entire cache folder?</span>
                        <button
                          type="button"
                          disabled={removingDownloads}
                          onClick={() => void handleRemoveDownloads()}
                          className="h-8 px-3 rounded-lg bg-red-600 hover:bg-red-500 text-white text-xs font-semibold cursor-pointer transition-colors disabled:opacity-50"
                        >
                          {removingDownloads ? 'Removing...' : 'Confirm'}
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmRemoveDownloads(false)}
                          className="h-8 px-3 rounded-lg border border-white/10 text-xs text-zinc-300 hover:text-white cursor-pointer"
                        >
                          Cancel
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              </section>

              {/* Cache Group */}
              <section className="flex flex-col gap-1">
                <h3 className="text-sm font-semibold text-white px-1">Cache</h3>

                <div className="divide-y divide-white/[0.06]">
                  <div className="px-1 py-4 flex items-center justify-between gap-4">
                    <div className="min-w-0">
                      <p className="text-sm font-medium text-white">
                        Songs, lyrics and artwork
                      </p>
                      <p className="text-xs text-zinc-400 mt-0.5">
                        Saved while you listen. Luna gets them again when needed.
                      </p>
                    </div>
                    <span className="text-xs font-medium font-mono tabular-nums text-zinc-300 whitespace-nowrap shrink-0">
                      {formatBytes(cacheBytes)}
                    </span>
                  </div>

                  <div className="px-1 py-4 flex items-center justify-between gap-4 flex-wrap sm:flex-nowrap">
                    <div className="min-w-0">
                      <p className="text-sm font-medium text-white">Max cache limit</p>
                      <p className="text-xs text-zinc-400 mt-0.5">{cacheLimitHint}</p>
                    </div>
                    <div className="inline-flex p-1 rounded-xl bg-[#222222] shrink-0">
                      {(
                        [
                          { label: '1 GB', value: 1 },
                          { label: '3 GB', value: 3 },
                          { label: '10 GB', value: 10 },
                          { label: 'No limit', value: null },
                        ] as const
                      ).map((opt) => {
                        const active = maxCacheLimitGb === opt.value;
                        return (
                          <button
                            key={opt.label}
                            type="button"
                            onClick={() => onUpdateSettings({ maxCacheLimitGb: opt.value })}
                            className={`px-3 py-1.5 rounded-lg text-xs whitespace-nowrap transition-colors cursor-pointer ${
                              active
                                ? 'bg-[#383838] text-white font-medium'
                                : 'text-zinc-300 hover:text-white'
                            }`}
                          >
                            {opt.label}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div className="px-1 py-4 flex items-center justify-between gap-4">
                    <div className="min-w-0">
                      <p className="text-sm font-medium text-white">
                        Show cached songs in library
                      </p>
                      <p className="text-xs text-zinc-400 mt-0.5">
                        When off, they appear only in offline mode.
                      </p>
                    </div>
                    <ToggleSwitch
                      checked={showCachedInLibrary}
                      label="Toggle show cached songs in library"
                      onToggle={() =>
                        onUpdateSettings({ showCachedInLibrary: !showCachedInLibrary })
                      }
                    />
                  </div>
                </div>
              </section>

              {verifyResult && (
                <div className="px-1 py-3 border-t border-white/[0.06] text-xs text-zinc-200 flex items-center gap-2">
                  <CheckCircle2 className="w-4 h-4 text-white shrink-0" />
                  <span>{verifyResult}</span>
                </div>
              )}
            </div>
          )}



          {/* ABOUT SECTION */}
          {effectiveSection === 'about' && (
            <div className="flex flex-col gap-6">
              <div className="px-1 py-2 flex items-start gap-4">
                <div className="w-12 h-12 rounded-xl bg-[#242424] border border-white/[0.06] flex items-center justify-center shrink-0">
                  <img
                    src="/luna-icon.ico"
                    alt="Luna Music"
                    className="w-7 h-7 object-contain"
                  />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex items-baseline justify-between gap-3">
                    <h2
                      className="text-base font-semibold text-white"
                      style={{ fontFamily: 'var(--font-display)' }}
                    >
                      Luna Music
                    </h2>
                    <span className="text-xs font-mono tabular-nums text-zinc-400 shrink-0">
                      v{appVersion}
                    </span>
                  </div>
                  <p className="text-xs text-zinc-400 leading-relaxed mt-2">
                    Luna Music is a dark desktop music player built for distraction-free
                    listening, live YouTube Music streaming, synchronized lyrics, local
                    playlists, and encrypted offline playback.
                  </p>
                </div>
              </div>

              <section className="divide-y divide-white/[0.06]">
                <div className="px-1 py-4 flex items-center justify-between gap-4">
                  <p className="text-sm font-medium text-white">Version</p>
                  <p className="text-xs font-mono tabular-nums text-zinc-300">{appVersion}</p>
                </div>

                <div className="px-1 py-4 flex items-center justify-between gap-4">
                  <div className="min-w-0">
                    <p className="text-sm font-medium text-white">App Updates</p>
                    <p className="text-xs text-zinc-400 mt-0.5 leading-relaxed">
                      {updateInstalling
                        ? updateProgress !== null
                          ? `Downloading update… ${updateProgress}%`
                          : 'Downloading update…'
                        : availableUpdateVersion
                          ? `Version v${availableUpdateVersion} is available`
                          : updateStatusText || 'Automatically checks GitHub Releases on launch'}
                    </p>
                  </div>

                  <div className="flex items-center gap-2 shrink-0">
                    {availableUpdateVersion && onInstallUpdate ? (
                      <button
                        type="button"
                        disabled={updateInstalling}
                        onClick={onInstallUpdate}
                        className="h-8 px-3.5 rounded-lg bg-white text-black hover:bg-zinc-200 disabled:opacity-50 text-xs font-semibold flex items-center gap-1.5 transition-colors cursor-pointer"
                      >
                        {updateInstalling ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <Download className="w-3.5 h-3.5" />
                        )}
                        <span>{updateInstalling ? 'Installing…' : 'Update & Restart'}</span>
                      </button>
                    ) : (
                      onCheckForUpdates && (
                        <button
                          type="button"
                          disabled={updateChecking || updateInstalling}
                          onClick={onCheckForUpdates}
                          className="h-8 px-3.5 rounded-lg bg-[#262626] hover:bg-[#303030] disabled:opacity-50 text-xs font-medium text-white flex items-center gap-1.5 transition-colors cursor-pointer"
                        >
                          <RefreshCw
                            className={`w-3.5 h-3.5 ${updateChecking ? 'animate-spin' : ''}`}
                          />
                          <span>{updateChecking ? 'Checking…' : 'Check for updates'}</span>
                        </button>
                      )
                    )}
                  </div>
                </div>

                <div className="px-1 py-4 flex items-center justify-between gap-4">
                  <p className="text-sm font-medium text-white">Runtime Engine</p>
                  <p className="text-xs text-zinc-300">Luna Music</p>
                </div>

                <div className="px-1 py-4 flex items-center justify-between gap-4">
                  <p className="text-sm font-medium text-white">Streaming Backend</p>
                  <p className="text-xs text-zinc-300">YouTube Music</p>
                </div>

                {onResetSettings && (
                  <div className="px-1 py-4 flex items-center justify-between gap-4 flex-wrap">
                    <div className="min-w-0">
                      <p className="text-sm font-medium text-white">Reset Preferences</p>
                      <p className="text-xs text-zinc-400 mt-0.5">
                        Restore playback, appearance, and storage settings to defaults
                      </p>
                    </div>
                    {!confirmReset ? (
                      <button
                        type="button"
                        onClick={() => setConfirmReset(true)}
                        className="h-8 px-3.5 rounded-lg border border-white/10 hover:border-white/20 hover:bg-white/5 text-xs font-medium text-zinc-300 hover:text-white flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer transition-colors"
                      >
                        <RotateCcw className="w-3.5 h-3.5" />
                        <span>Reset Settings</span>
                      </button>
                    ) : (
                      <div className="flex items-center gap-2 shrink-0">
                        <span className="text-xs text-zinc-400">Reset all settings?</span>
                        <button
                          type="button"
                          onClick={() => {
                            onResetSettings();
                            setConfirmReset(false);
                          }}
                          className="h-8 px-3 rounded-lg bg-white text-black text-xs font-semibold hover:bg-zinc-200 cursor-pointer"
                        >
                          Confirm
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmReset(false)}
                          className="h-8 px-3 rounded-lg border border-white/10 text-xs text-zinc-300 hover:text-white cursor-pointer"
                        >
                          Cancel
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </section>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
