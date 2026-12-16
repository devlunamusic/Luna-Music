import {
  CheckCircle2,
  Database,
  Download,
  Info,
  Loader2,
  Palette,
  Play,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldCheck,
  Trash2,
  User as UserIcon,
  X,
} from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { EQ_PRESETS, type EqPresetId } from '../../hooks/useAudioPlayer';
import type { User } from '../../lib/firebase';
import { isTauriRuntime } from '../../lib/vaultBridge';
import type {
  ApiStatus,
  AppSettings,
  CrossfadeCurve,
  VaultStats,
} from '../../types/music';
import { formatBytes } from '../../utils/format';

export type SettingsSectionId =
  | 'account'
  | 'playback'
  | 'appearance'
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
  user: User | null;
  isCloudSynced: boolean;
  likedCount: number;
  downloadedCount: number;
  playlistsCount: number;
  onOpenAuth: () => void;
  onSignOut: () => Promise<void>;
  onUpdateDisplayName?: (newName: string) => Promise<void>;
  onUserUpdated?: () => void;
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
    label: 'Account',
    items: [
      {
        id: 'account',
        label: 'Account',
        keywords:
          'account profile display name google gmail login sign out sync database library',
        icon: UserIcon,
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
          'playback streaming audio quality bitrate download quality auto mix crossfade duration seconds curve transition skip silence outro intro equalizer eq speed normalization sound level',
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
          'appearance theme dark midnight solar synth monochrome grayscale artwork cover miniplayer fullplayer visual',
        icon: Palette,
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
  account: { title: 'Account' },
  playback: { title: 'Playback' },
  appearance: { title: 'Appearance' },
  storage: { title: 'Cache & Storage' },
  about: { title: 'About' },
};

const PLAYBACK_SPEED_OPTIONS = [0.75, 1, 1.25, 1.5] as const;
const CROSSFADE_DURATION_OPTIONS = [1, 2, 4, 6, 8, 12] as const;
const CROSSFADE_CURVE_OPTIONS: Array<{ id: CrossfadeCurve; label: string }> = [
  { id: 'equal_power', label: 'Equal Power' },
  { id: 'smooth', label: 'Smooth' },
  { id: 'linear', label: 'Linear' },
];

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
          checked ? 'translate-x-5 bg-black' : 'translate-x-0 bg-zinc-400'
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
  onRemoveDownloads,
  user,
  isCloudSynced,
  likedCount: _likedCount,
  downloadedCount,
  playlistsCount: _playlistsCount,
  onOpenAuth,
  onSignOut,
  onUpdateDisplayName,
  onUserUpdated: _onUserUpdated,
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
    requestedSection?.id || 'account'
  );
  const [searchQuery, setSearchQuery] = useState('');
  const [verifyResult, setVerifyResult] = useState<string | null>(null);
  const [confirmRemoveDownloads, setConfirmRemoveDownloads] = useState(false);
  const [removingDownloads, setRemovingDownloads] = useState(false);
  const [confirmReset, setConfirmReset] = useState(false);
  const [accountNotice, setAccountNotice] = useState<string | null>(null);
  const [accountBusy, setAccountBusy] = useState(false);
  const [avatarFailed, setAvatarFailed] = useState(false);
  const [displayNameInput, setDisplayNameInput] = useState('');
  const [savingDisplayName, setSavingDisplayName] = useState(false);
  const [freeStorageBytes, setFreeStorageBytes] = useState<number | null>(null);
  const desktopRuntime = isTauriRuntime();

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
      if (onRemoveDownloads) {
        await onRemoveDownloads();
      } else {
        await onPurgeCache();
      }
      setConfirmRemoveDownloads(false);
      setVerifyResult('All downloaded songs removed from this device.');
      onRefreshStats();
    } finally {
      setRemovingDownloads(false);
    }
  };

  const handleSignOutClick = async () => {
    if (accountBusy) return;
    setAccountBusy(true);
    setAccountNotice(null);
    try {
      await onSignOut();
    } finally {
      setAccountBusy(false);
    }
  };

  const handleSaveDisplayName = async () => {
    if (!user || !onUpdateDisplayName || savingDisplayName) return;
    const trimmed = displayNameInput.trim().slice(0, 120);
    if (!trimmed) {
      setAccountNotice('Display name cannot be empty.');
      return;
    }
    if (trimmed === (user.displayName || '').trim()) {
      return;
    }
    setSavingDisplayName(true);
    setAccountNotice(null);
    try {
      await onUpdateDisplayName(trimmed);
      setAccountNotice(`Display name updated to ${trimmed}.`);
    } catch (err) {
      setAccountNotice(
        err instanceof Error ? err.message : 'Unable to update display name.'
      );
    } finally {
      setSavingDisplayName(false);
    }
  };

  const accountProviderLabel = 'Google account';
  const displayName = user?.displayName || user?.email?.split('@')[0] || 'Guest Listener';
  const avatarInitial = displayName.trim().charAt(0).toUpperCase() || 'L';

  useEffect(() => {
    setDisplayNameInput(user?.displayName || user?.email?.split('@')[0] || '');
    setAvatarFailed(false);
  }, [user?.uid, user?.displayName, user?.email, user?.photoURL]);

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

  const downloadLimitGb =
    settings.downloadLimitGb === undefined ? 2 : settings.downloadLimitGb;
  const maxCacheLimitGb =
    settings.maxCacheLimitGb === undefined ? 1 : settings.maxCacheLimitGb;
  const showCachedInLibrary = settings.showCachedInLibrary ?? true;

  const downloadLimitHint =
    downloadLimitGb === 2
      ? 'About 610 songs. Downloading pauses when full.'
      : downloadLimitGb === 5
        ? 'About 1,500 songs. Downloading pauses when full.'
        : downloadLimitGb === 20
          ? 'About 6,100 songs. Downloading pauses when full.'
          : 'No storage limit for offline downloads.';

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

          {/* ACCOUNT SECTION */}
          {effectiveSection === 'account' && (
            <div className="flex flex-col gap-6">
              {user ? (
                <>
                  {/* Profile Header */}
                  <div className="flex items-center gap-4">
                    <div className="w-14 h-14 rounded-xl bg-[#242424] border border-white/15 flex items-center justify-center text-xl font-semibold text-white overflow-hidden shrink-0">
                      {user.photoURL && !avatarFailed ? (
                        <img
                          src={user.photoURL}
                          alt={displayName}
                          referrerPolicy="no-referrer"
                          onError={() => setAvatarFailed(true)}
                          className="w-full h-full object-cover"
                        />
                      ) : (
                        avatarInitial
                      )}
                    </div>
                    <div className="min-w-0 flex-1">
                      <h2
                        className="text-lg font-semibold text-white truncate"
                        style={{ fontFamily: 'var(--font-display)' }}
                      >
                        {displayName}
                      </h2>
                      <p className="text-xs text-zinc-400 mt-0.5 truncate">
                        {user.email}
                        {' · '}
                        {accountProviderLabel}
                        {' · '}
                        {isCloudSynced ? 'Cloud sync active' : 'Offline — sync paused'}
                      </p>
                    </div>
                  </div>

                  {accountNotice && (
                    <div className="px-1 py-2 text-xs text-zinc-200 flex items-center gap-2 border-b border-white/[0.06]">
                      <CheckCircle2 className="w-4 h-4 text-white shrink-0" />
                      <span>{accountNotice}</span>
                    </div>
                  )}

                  {/* Sign-in Details */}
                  <section className="flex flex-col gap-1">
                    <h3 className="text-xs font-medium text-zinc-300 px-1">Sign-in</h3>
                    <div className="divide-y divide-white/[0.06]">
                      <div className="px-1 py-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                        <div className="flex items-center gap-3.5 min-w-0">
                          <div className="w-9 h-9 rounded-lg bg-[#242424] flex items-center justify-center text-zinc-300 shrink-0">
                            <UserIcon className="w-4 h-4" />
                          </div>
                          <div className="min-w-0">
                            <p className="text-sm font-medium text-white">Display name</p>
                            <p className="text-xs text-zinc-400 mt-0.5">
                              Shown on your profile and synced across your account
                            </p>
                          </div>
                        </div>
                        <div className="flex items-center gap-2 shrink-0">
                          <input
                            type="text"
                            value={displayNameInput}
                            maxLength={120}
                            disabled={savingDisplayName || accountBusy}
                            onChange={(e) => setDisplayNameInput(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') {
                                e.preventDefault();
                                void handleSaveDisplayName();
                              }
                            }}
                            placeholder="Your display name"
                            aria-label="Display name"
                            className="h-8 w-44 sm:w-52 px-3 rounded-lg bg-[#1A1A1A] border border-white/10 text-xs text-white placeholder:text-zinc-500 focus:outline-none focus:border-white/30 transition-colors disabled:opacity-50"
                          />
                          <button
                            type="button"
                            disabled={
                              savingDisplayName ||
                              accountBusy ||
                              !displayNameInput.trim() ||
                              displayNameInput.trim() === (user.displayName || '').trim()
                            }
                            onClick={() => void handleSaveDisplayName()}
                            className="h-8 px-3.5 rounded-lg bg-white text-black hover:bg-zinc-200 disabled:bg-[#262626] disabled:text-zinc-500 text-xs font-semibold whitespace-nowrap shrink-0 cursor-pointer transition-colors disabled:cursor-not-allowed"
                          >
                            {savingDisplayName ? 'Saving...' : 'Save'}
                          </button>
                        </div>
                      </div>

                      <div className="px-1 py-4 flex items-center justify-between gap-4">
                        <div className="flex items-center gap-3.5 min-w-0">
                          <div className="w-9 h-9 rounded-lg bg-[#242424] flex items-center justify-center text-zinc-300 shrink-0">
                            <ShieldCheck className="w-4 h-4" />
                          </div>
                          <div className="min-w-0">
                            <p className="text-sm font-medium text-white">Google Account</p>
                            <p className="text-xs text-zinc-400 truncate mt-0.5">
                              {user.email || 'Connected with Google Sign-In'}
                            </p>
                          </div>
                        </div>
                        <div className="flex items-center gap-3 shrink-0">
                          <span className="inline-flex items-center gap-1 text-xs font-medium text-emerald-400 whitespace-nowrap">
                            <CheckCircle2 className="w-3.5 h-3.5" />
                            Verified
                          </span>
                          <button
                            type="button"
                            onClick={onOpenAuth}
                            className="h-8 px-3.5 rounded-lg bg-[#262626] hover:bg-[#303030] text-xs font-medium text-white whitespace-nowrap shrink-0 cursor-pointer transition-colors"
                          >
                            Manage
                          </button>
                        </div>
                      </div>

                      <div className="px-1 py-4 flex items-center justify-between gap-4">
                        <div className="flex items-center gap-3.5 min-w-0">
                          <div className="w-9 h-9 rounded-lg bg-[#242424] flex items-center justify-center text-zinc-300 shrink-0">
                            <Database className="w-4 h-4" />
                          </div>
                          <div className="min-w-0">
                            <p className="text-sm font-medium text-white">
                              Personal Cloud Sync
                            </p>
                          </div>
                        </div>
                        <span className="text-xs text-zinc-300 whitespace-nowrap shrink-0">
                          {isCloudSynced ? 'Active' : 'Offline — reconnect to sync'}
                        </span>
                      </div>
                    </div>
                  </section>

                  <div className="pt-2 flex justify-center">
                    <button
                      type="button"
                      disabled={accountBusy}
                      onClick={() => void handleSignOutClick()}
                      className="h-9 px-5 rounded-lg bg-white/10 hover:bg-white/15 text-xs font-medium text-white transition-colors cursor-pointer disabled:opacity-50 whitespace-nowrap"
                    >
                      Sign out
                    </button>
                  </div>
                </>
              ) : (
                <div className="py-8 flex flex-col items-center text-center gap-4">
                  <div className="w-12 h-12 rounded-xl bg-[#242424] flex items-center justify-center text-zinc-300">
                    <UserIcon className="w-6 h-6" />
                  </div>
                  <div>
                    <p className="text-base font-medium text-white">Sign in to Luna Music</p>
                    <p className="text-xs text-zinc-400 mt-1 max-w-md">
                      Continue with Google to sign in or create an account, like songs, manage
                      playlists, and sync your library across devices.
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={onOpenAuth}
                    className="h-9 px-5 rounded-lg bg-white text-black text-xs font-semibold hover:bg-zinc-200 transition-colors cursor-pointer whitespace-nowrap"
                  >
                    Continue with Google
                  </button>
                </div>
              )}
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
                        Bitrate target for online streaming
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
                        Crossfade smoothly between tracks instead of hard cuts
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

                  {/* Crossfade Duration */}
                  <div
                    className={`px-1 py-4 flex items-center justify-between gap-4 flex-wrap sm:flex-nowrap transition-opacity ${
                      settings.autoMix ? 'opacity-100' : 'opacity-55'
                    }`}
                  >
                    <div>
                      <p className="text-sm font-medium text-white">
                        Crossfade Duration
                      </p>
                      <p className="text-xs text-zinc-400 mt-0.5">
                        Overlap length between outgoing and incoming songs
                      </p>
                    </div>
                    <div className="inline-flex p-1 rounded-lg bg-[#111111] border border-white/[0.06] shrink-0 flex-wrap">
                      {CROSSFADE_DURATION_OPTIONS.map((sec) => {
                        const currentSec = settings.crossfadeSeconds ?? 4;
                        const active = Math.abs(currentSec - sec) < 0.1;
                        return (
                          <button
                            key={sec}
                            type="button"
                            onClick={() =>
                              onUpdateSettings({
                                autoMix: true,
                                crossfadeSeconds: sec,
                              })
                            }
                            className={`px-2.5 py-1 text-xs font-mono tabular-nums rounded-md whitespace-nowrap transition-colors cursor-pointer ${
                              active
                                ? 'bg-[#2A2A2A] text-white font-medium'
                                : 'text-zinc-400 hover:text-white'
                            }`}
                          >
                            {sec}s
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  {/* Transition Curve */}
                  <div
                    className={`px-1 py-4 flex items-center justify-between gap-4 flex-wrap sm:flex-nowrap transition-opacity ${
                      settings.autoMix ? 'opacity-100' : 'opacity-55'
                    }`}
                  >
                    <div>
                      <p className="text-sm font-medium text-white">
                        Transition Curve
                      </p>
                      <p className="text-xs text-zinc-400 mt-0.5">
                        Volume blend shape during song transitions
                      </p>
                    </div>
                    <div className="inline-flex p-1 rounded-lg bg-[#111111] border border-white/[0.06] shrink-0 flex-wrap">
                      {CROSSFADE_CURVE_OPTIONS.map((curve) => {
                        const active =
                          (settings.crossfadeCurve || 'equal_power') === curve.id;
                        return (
                          <button
                            key={curve.id}
                            type="button"
                            onClick={() =>
                              onUpdateSettings({
                                autoMix: true,
                                crossfadeCurve: curve.id,
                              })
                            }
                            className={`px-2.5 py-1 text-xs rounded-md whitespace-nowrap transition-colors cursor-pointer ${
                              active
                                ? 'bg-[#2A2A2A] text-white font-medium'
                                : 'text-zinc-400 hover:text-white'
                            }`}
                          >
                            {curve.label}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  {/* Skip Silence */}
                  <div
                    className={`px-1 py-4 flex items-center justify-between gap-4 transition-opacity ${
                      settings.autoMix ? 'opacity-100' : 'opacity-55'
                    }`}
                  >
                    <div>
                      <p className="text-sm font-medium text-white">Skip Silence</p>
                      <p className="text-xs text-zinc-400 mt-0.5">
                        Start the next song before quiet outros end and skip silent intros in Auto Mix
                      </p>
                    </div>
                    <ToggleSwitch
                      checked={settings.skipSilence ?? false}
                      label="Toggle Skip Silence"
                      onToggle={() => {
                        const nextSkip = !(settings.skipSilence ?? false);
                        onUpdateSettings({
                          ...(nextSkip ? { autoMix: true } : {}),
                          skipSilence: nextSkip,
                        });
                      }}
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
              {/* Theme Sub-Settings */}
              <section className="flex flex-col gap-1">
                <h3 className="text-sm font-semibold text-white px-1">Theme</h3>
                <div className="divide-y divide-white/[0.06]">
                  <div className="px-1 py-4 flex items-center justify-between gap-4 flex-wrap sm:flex-nowrap">
                    <div>
                      <p className="text-sm font-medium text-white">Color Theme</p>
                      <p className="text-xs text-zinc-400 mt-0.5">
                        Choose visual color palette for the app shell and panels
                      </p>
                    </div>
                    <div className="inline-flex p-1 rounded-lg bg-[#111111] border border-white/[0.06] shrink-0">
                      {(['dark', 'midnight', 'solar', 'synth'] as const).map((t) => (
                        <button
                          key={t}
                          type="button"
                          onClick={() => onUpdateSettings({ theme: t })}
                          className={`px-3 py-1 text-xs rounded-md capitalize whitespace-nowrap transition-colors cursor-pointer ${
                            (settings.theme || 'dark') === t
                              ? 'bg-[#2A2A2A] text-white font-medium'
                              : 'text-zinc-400 hover:text-white'
                          }`}
                        >
                          {t}
                        </button>
                      ))}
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
                        Immersive Fullplayer View
                      </p>
                      <p className="text-xs text-zinc-400 mt-0.5">
                        Allow expanding tracks into fullscreen artwork &amp; synced lyrics view
                      </p>
                    </div>
                    <ToggleSwitch
                      checked={settings.fullplayer ?? true}
                      label="Toggle Fullplayer"
                      onToggle={() =>
                        onUpdateSettings({ fullplayer: !(settings.fullplayer ?? true) })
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
                  <div className="px-1 py-4 flex items-center justify-between gap-4">
                    <div className="flex items-center gap-3.5 min-w-0">
                      <div className="w-10 h-10 rounded-xl bg-[#242424] flex items-center justify-center text-zinc-300 shrink-0">
                        <Download className="w-4 h-4" />
                      </div>
                      <div className="min-w-0">
                        <p className="text-sm font-medium text-white">
                          Offline downloads &amp; mode
                        </p>
                        <p className="text-xs text-zinc-400 mt-0.5 font-mono tabular-nums">
                          {downloadedCount} {downloadedCount === 1 ? 'song' : 'songs'} downloaded
                          · play from cache offline
                        </p>
                      </div>
                    </div>
                    <div className="flex items-center gap-3 shrink-0">
                      <span className="text-xs font-medium font-mono tabular-nums text-zinc-300 whitespace-nowrap">
                        {formatBytes(audioBytes)}
                      </span>
                      <ToggleSwitch
                        checked={settings.offlineMode}
                        label="Toggle Offline Mode"
                        onToggle={() =>
                          onUpdateSettings({ offlineMode: !settings.offlineMode })
                        }
                      />
                    </div>
                  </div>

                  <div className="px-1 py-4 flex items-center justify-between gap-4 flex-wrap sm:flex-nowrap">
                    <div className="min-w-0">
                      <p className="text-sm font-medium text-white">Space for downloads</p>
                      <p className="text-xs text-zinc-400 mt-0.5">{downloadLimitHint}</p>
                    </div>
                    <div className="inline-flex p-1 rounded-xl bg-[#222222] shrink-0">
                      {(
                        [
                          { label: '2 GB', value: 2 },
                          { label: '5 GB', value: 5 },
                          { label: '20 GB', value: 20 },
                          { label: 'No limit', value: null },
                        ] as const
                      ).map((opt) => {
                        const active = downloadLimitGb === opt.value;
                        return (
                          <button
                            key={opt.label}
                            type="button"
                            onClick={() => onUpdateSettings({ downloadLimitGb: opt.value })}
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

                  <div className="px-1 py-4 flex items-center justify-between gap-4 flex-wrap sm:flex-nowrap">
                    <div className="min-w-0">
                      <p className="text-sm font-medium text-white">Remove downloads</p>
                      <p className="text-xs text-zinc-400 mt-0.5">
                        Delete all downloaded songs from this device to free up storage space.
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
                        <span className="text-xs text-zinc-400">Remove all downloads?</span>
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
                    listening, live YouTube Music streaming, synchronized lyrics, cloud-synced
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
