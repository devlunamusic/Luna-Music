import {
  Check,
  CheckCircle2,
  Copy,
  Database,
  Download,
  Folder,
  Globe,
  HardDrive,
  Info,
  Loader2,
  Mail,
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
import { listen } from '@tauri-apps/api/event';
import { useEffect, useMemo, useState } from 'react';
import { EQ_PRESETS, type EqPresetId } from '../../hooks/useAudioPlayer';
import { auth, sendPasswordResetEmail, type User } from '../../lib/firebase';
import {
  clearYoutubeSigninNative,
  getYoutubeAuthStatusNative,
  isTauriRuntime,
  openYoutubeSigninNative,
  setYoutubeCookieSourceNative,
  syncYoutubeWebviewCookiesNative,
} from '../../lib/vaultBridge';
import type {
  ApiStatus,
  AppSettings,
  VaultStats,
  YoutubeAuthStatus,
  YoutubeCookieSource,
} from '../../types/music';
import { formatBytes } from '../../utils/format';

export type SettingsSectionId =
  | 'account'
  | 'playback'
  | 'appearance'
  | 'storage'
  | 'network'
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
  appVersion?: string;
  updateChecking?: boolean;
  availableUpdateVersion?: string | null;
  updateInstalling?: boolean;
  updateProgress?: number | null;
  updateStatusText?: string | null;
  onCheckForUpdates?: () => void;
  onInstallUpdate?: () => void;
  requestedSection?: { id: SettingsSectionId; seq: number } | null;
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
          'account profile email password google login sign out sync',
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
          'playback streaming audio quality bitrate download quality skip silence auto mix fade out echo out delay tail equalizer eq speed normalization sound level transitions',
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
        id: 'network',
        label: 'Network & Proxy',
        keywords:
          'network proxy custom server routing preset piped innertube stream bypass youtube cookie sign in session browser edge chrome firefox brave bot check',
        icon: Globe,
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
  network: { title: 'Network & Proxy' },
  about: { title: 'About' },
};

const PLAYBACK_SPEED_OPTIONS = [0.75, 1, 1.25, 1.5] as const;

const PRESET_OPTIONS: Array<{
  id: AppSettings['instancePreset'];
  label: string;
}> = [
  { id: 'auto', label: 'Auto' },
  { id: 'piped_private', label: 'Private' },
  { id: 'piped_kavin', label: 'Kavin' },
  { id: 'piped_adminforge', label: 'Ducks' },
];

const COOKIE_SOURCE_OPTIONS: Array<{
  id: YoutubeCookieSource;
  label: string;
}> = [
  { id: 'auto', label: 'Auto' },
  { id: 'in_app', label: 'In-App' },
  { id: 'edge', label: 'Edge' },
  { id: 'chrome', label: 'Chrome' },
  { id: 'firefox', label: 'Firefox' },
  { id: 'brave', label: 'Brave' },
  { id: 'none', label: 'Off' },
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
  onVerifyVault,
  onPurgeCache,
  onRemoveDownloads,
  user,
  isCloudSynced,
  likedCount: _likedCount,
  downloadedCount,
  playlistsCount: _playlistsCount,
  onOpenAuth,
  onSignOut,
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
  const [confirmPurge, setConfirmPurge] = useState(false);
  const [purging, setPurging] = useState(false);
  const [confirmRemoveDownloads, setConfirmRemoveDownloads] = useState(false);
  const [removingDownloads, setRemovingDownloads] = useState(false);
  const [confirmReset, setConfirmReset] = useState(false);
  const [accountNotice, setAccountNotice] = useState<string | null>(null);
  const [accountBusy, setAccountBusy] = useState(false);
  const [copiedPath, setCopiedPath] = useState(false);
  const [vaultPanelOpen, setVaultPanelOpen] = useState(false);
  const [freeStorageBytes, setFreeStorageBytes] = useState<number | null>(null);
  const [proxyDraft, setProxyDraft] = useState(settings.proxyServerUrl || '');
  const [proxyTesting, setProxyTesting] = useState(false);
  const [proxyNotice, setProxyNotice] = useState<string | null>(null);
  const [ytAuthStatus, setYtAuthStatus] = useState<YoutubeAuthStatus | null>(null);
  const [ytAuthBusy, setYtAuthBusy] = useState(false);
  const [ytAuthNotice, setYtAuthNotice] = useState<string | null>(null);
  const desktopRuntime = isTauriRuntime();

  useEffect(() => {
    setProxyDraft(settings.proxyServerUrl || '');
  }, [settings.proxyServerUrl]);

  useEffect(() => {
    if (!requestedSection) return;
    setSearchQuery('');
    setActiveSection(requestedSection.id);
  }, [requestedSection]);

  useEffect(() => {
    if (!desktopRuntime) return;
    let active = true;
    const refreshAuthStatus = () => {
      void getYoutubeAuthStatusNative().then((st) => {
        if (active && st) setYtAuthStatus(st);
      });
    };
    refreshAuthStatus();

    let unlisten: (() => void) | undefined;
    void listen<{
      connected?: boolean;
      source?: string;
      cookie_count?: number;
      has_in_app_cookies?: boolean;
    }>('youtube-auth-updated', (event) => {
      if (!active) return;
      const p = event.payload;
      if (p) {
        setYtAuthStatus({
          connected: Boolean(p.connected),
          source: (p.source as YoutubeCookieSource) || settings.youtubeCookieSource || 'auto',
          cookieCount: Number(p.cookie_count || 0),
          hasInAppCookies: Boolean(p.has_in_app_cookies),
        });
        if (p.connected) {
          setYtAuthNotice(`YouTube session saved locally (${Number(p.cookie_count || 0)} cookies).`);
        }
      } else {
        refreshAuthStatus();
      }
    }).then((fn) => {
      unlisten = fn;
    });

    window.addEventListener('focus', refreshAuthStatus);
    return () => {
      active = false;
      window.removeEventListener('focus', refreshAuthStatus);
      unlisten?.();
    };
  }, [desktopRuntime, settings.youtubeCookieSource]);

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

  const handleVerify = async () => {
    const res = await onVerifyVault();
    setVerifyResult(
      res.ok
        ? `AES-256-GCM encryption & auth tag verified (${res.latencyMs} ms)`
        : 'Vault integrity verification failed'
    );
    onRefreshStats();
  };

  const handlePurge = async () => {
    setPurging(true);
    try {
      await onPurgeCache();
      setConfirmPurge(false);
      setVerifyResult('Encrypted local vault purged.');
    } finally {
      setPurging(false);
    }
  };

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

  const handlePasswordReset = async () => {
    if (!user?.email || accountBusy) return;
    setAccountBusy(true);
    setAccountNotice(null);
    try {
      await sendPasswordResetEmail(auth, user.email);
      setAccountNotice(`Password reset link sent to ${user.email}.`);
    } catch (err) {
      setAccountNotice(
        err instanceof Error ? err.message : 'Unable to send password reset email.'
      );
    } finally {
      setAccountBusy(false);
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

  const handleSaveProxy = async (runTest: boolean) => {
    const trimmed = proxyDraft.trim().replace(/\/+$/, '');
    if (!trimmed) {
      onUpdateSettings({ proxyServerUrl: '' });
      setProxyNotice('Cleared custom proxy URL. Using built-in native endpoints.');
      return;
    }

    let parsed: URL;
    try {
      parsed = new URL(trimmed);
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        setProxyNotice('Proxy URL must begin with https:// or http://');
        return;
      }
    } catch {
      setProxyNotice('Enter a valid proxy URL (for example https://your-server.app)');
      return;
    }

    const cleanUrl = parsed.origin;
    setProxyDraft(cleanUrl);
    onUpdateSettings({ proxyServerUrl: cleanUrl });

    if (!runTest) {
      setProxyNotice(`Saved stream proxy: ${cleanUrl}`);
      return;
    }

    setProxyTesting(true);
    setProxyNotice(null);
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 6000);
    try {
      const resp = await fetch(`${cleanUrl}/api/newpipe/status`, {
        signal: controller.signal,
      });
      if (resp.ok) {
        setProxyNotice(`Connected to proxy server (${cleanUrl})`);
      } else {
        setProxyNotice(`Saved proxy, but server returned HTTP ${resp.status}`);
      }
    } catch {
      setProxyNotice('Saved proxy, but connection test timed out or was unreachable.');
    } finally {
      window.clearTimeout(timer);
      setProxyTesting(false);
    }
  };

  const handleSelectCookieSource = (src: YoutubeCookieSource) => {
    onUpdateSettings({ youtubeCookieSource: src });
    if (desktopRuntime) {
      void setYoutubeCookieSourceNative(src);
    }
  };

  const handleOpenYoutubeSignin = async () => {
    if (!desktopRuntime || ytAuthBusy) return;
    setYtAuthBusy(true);
    setYtAuthNotice(null);
    try {
      const res = await openYoutubeSigninNative();
      if (res.ok) {
        setYtAuthNotice(
          'Finish signing in to YouTube in the popup window, then close it or click Save Session.'
        );
      } else {
        setYtAuthNotice(res.error || 'Unable to open the YouTube sign-in window.');
      }
    } finally {
      setYtAuthBusy(false);
    }
  };

  const handleSyncYoutubeSession = async () => {
    if (!desktopRuntime || ytAuthBusy) return;
    setYtAuthBusy(true);
    setYtAuthNotice(null);
    try {
      const status = await syncYoutubeWebviewCookiesNative();
      if (status) {
        setYtAuthStatus(status);
        if (status.connected) {
          if (settings.youtubeCookieSource === 'none') {
            handleSelectCookieSource('in_app');
          }
          setYtAuthNotice(
            `YouTube session verified & encrypted locally (${status.cookieCount} cookies).`
          );
        } else {
          setYtAuthNotice(
            'No signed-in YouTube session found yet. Complete sign-in in the popup window first.'
          );
        }
      } else {
        setYtAuthNotice('Failed reading cookies from the YouTube sign-in window.');
      }
    } finally {
      setYtAuthBusy(false);
    }
  };

  const handleClearYoutubeSession = async () => {
    if (!desktopRuntime || ytAuthBusy) return;
    setYtAuthBusy(true);
    setYtAuthNotice(null);
    try {
      await clearYoutubeSigninNative();
      const status = await getYoutubeAuthStatusNative();
      setYtAuthStatus(
        status || {
          connected: false,
          source: settings.youtubeCookieSource || 'auto',
          cookieCount: 0,
          hasInAppCookies: false,
        }
      );
      setYtAuthNotice('Cleared local YouTube sign-in cookies.');
    } finally {
      setYtAuthBusy(false);
    }
  };

  const isGoogleUser = Boolean(
    user?.providerData?.some((p) => p.providerId === 'google.com')
  );
  const displayName = user?.displayName || user?.email?.split('@')[0] || 'Guest Listener';
  const avatarInitial = displayName.charAt(0).toUpperCase();

  const totalBytes = vaultStats?.total_encrypted_bytes ?? 0;
  const audioBytes = vaultStats?.audio_bytes ?? 0;
  const cacheBytes = vaultStats?.cache_bytes ?? Math.max(0, totalBytes - audioBytes);
  const totalBytesFormatted = formatBytes(totalBytes);
  const [totalNumberPart, totalUnitPart = ''] = totalBytesFormatted.split(' ');
  const cachedTracksCount = vaultStats?.cached_tracks ?? 0;
  const cachedArtworkCount = vaultStats?.cached_artwork ?? 0;
  const cachedLyricsCount = vaultStats?.cached_lyrics ?? 0;
  const audioSharePercent =
    totalBytes > 0 ? Math.round((audioBytes / totalBytes) * 100) : 0;
  const metaSharePercent =
    totalBytes > 0 ? Math.max(0, 100 - audioSharePercent) : 0;

  const handleCopyVaultPath = async () => {
    const path = vaultStats?.vault_path;
    if (!path || !navigator.clipboard) return;
    try {
      await navigator.clipboard.writeText(path);
      setCopiedPath(true);
      setTimeout(() => setCopiedPath(false), 1800);
    } catch {
      // ignore clipboard errors
    }
  };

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
      <div className="flex-1 min-w-0 h-full overflow-y-auto overflow-x-hidden overscroll-none no-scrollbar px-6 py-5 lg:px-7 lg:py-6">
        <div className="w-full flex flex-col gap-6">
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
                    {user.photoURL ? (
                      <img
                        src={user.photoURL}
                        alt={displayName}
                        referrerPolicy="no-referrer"
                        className="w-14 h-14 rounded-xl object-cover border border-white/10 shrink-0"
                      />
                    ) : (
                      <div className="w-14 h-14 rounded-xl bg-[#202020] border border-white/10 flex items-center justify-center text-xl font-semibold text-white shrink-0">
                        {avatarInitial}
                      </div>
                    )}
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
                        {isGoogleUser ? 'Google account' : 'Email account'}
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
                      <div className="px-1 py-4 flex items-center justify-between gap-4">
                        <div className="flex items-center gap-3.5 min-w-0">
                          <div className="w-9 h-9 rounded-lg bg-[#242424] flex items-center justify-center text-zinc-300 shrink-0">
                            <Mail className="w-4 h-4" />
                          </div>
                          <div className="min-w-0">
                            <p className="text-sm font-medium text-white">Email</p>
                            <p className="text-xs text-zinc-400 truncate mt-0.5">
                              {user.email || 'No email address'}
                            </p>
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={onOpenAuth}
                          className="h-8 px-3.5 rounded-lg bg-[#262626] hover:bg-[#303030] text-xs font-medium text-white whitespace-nowrap shrink-0 cursor-pointer transition-colors"
                        >
                          Manage
                        </button>
                      </div>

                      <div className="px-1 py-4 flex items-center justify-between gap-4">
                        <div className="flex items-center gap-3.5 min-w-0">
                          <div className="w-9 h-9 rounded-lg bg-[#242424] flex items-center justify-center text-zinc-300 shrink-0">
                            <ShieldCheck className="w-4 h-4" />
                          </div>
                          <div className="min-w-0">
                            <p className="text-sm font-medium text-white">Password</p>
                            <p className="text-xs text-zinc-400 mt-0.5">
                              {isGoogleUser
                                ? 'Managed through your Google account'
                                : 'Send a password reset link to your email'}
                            </p>
                          </div>
                        </div>
                        {!isGoogleUser && (
                          <button
                            type="button"
                            disabled={accountBusy}
                            onClick={() => void handlePasswordReset()}
                            className="h-8 px-3.5 rounded-lg bg-[#262626] hover:bg-[#303030] text-xs font-medium text-white whitespace-nowrap shrink-0 cursor-pointer transition-colors disabled:opacity-50"
                          >
                            Reset
                          </button>
                        )}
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
                          {isCloudSynced ? 'Active' : 'Verify email'}
                        </span>
                      </div>
                    </div>
                  </section>

                  <div className="pt-2 flex justify-center">
                    <button
                      type="button"
                      disabled={accountBusy}
                      onClick={() => void handleSignOutClick()}
                      className="h-9 px-5 rounded-lg bg-white/10 hover:bg-white/15 text-xs font-medium text-white transition-colors cursor-pointer disabled:opacity-50"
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
                      Sign in to like songs, create or import playlists, and sync your library
                      across sessions.
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={onOpenAuth}
                    className="h-9 px-5 rounded-lg bg-white text-black text-xs font-semibold hover:bg-zinc-200 transition-colors cursor-pointer"
                  >
                    Sign in
                  </button>
                </div>
              )}
            </div>
          )}

          {/* PLAYBACK SECTION */}
          {effectiveSection === 'playback' && (
            <section className="divide-y divide-white/[0.06]">
              {/* Preferred Audio Quality */}
              <div className="px-1 py-4 flex items-center justify-between gap-4 flex-wrap sm:flex-nowrap">
                <div>
                  <p className="text-sm font-medium text-white">Preferred Audio Quality</p>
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
                  <p className="text-sm font-medium text-white">Preferred Download Quality</p>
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
                    <p className="text-sm font-medium text-white">Equalizer Preset</p>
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
                    <p className="text-sm font-medium text-white">Playback Speed</p>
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

              {/* Skip Silence */}
              <div className="px-1 py-4 flex items-center justify-between gap-4">
                <div>
                  <p className="text-sm font-medium text-white">Skip Silence</p>
                  <p className="text-xs text-zinc-400 mt-0.5">
                    Skip silent intros and trailing silence to play the next song instantly
                  </p>
                </div>
                <ToggleSwitch
                  checked={settings.skipSilence ?? true}
                  label="Toggle Skip Silence"
                  onToggle={() =>
                    onUpdateSettings({ skipSilence: !(settings.skipSilence ?? true) })
                  }
                />
              </div>

              {/* Auto Mix */}
              <div className="px-1 py-4 flex items-center justify-between gap-4">
                <div>
                  <p className="text-sm font-medium text-white">Auto Mix</p>
                  <p className="text-xs text-zinc-400 mt-0.5">
                    Crossfade smoothly into the next song in random transitions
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



              {/* Audio Normalization */}
              <div className="px-1 py-4 flex items-center justify-between gap-4">
                <div>
                  <p className="text-sm font-medium text-white">Audio Normalization</p>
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
            </section>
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
                <div className="flex items-center justify-between px-1">
                  <h3 className="text-sm font-semibold text-white">Downloads</h3>
                  <button
                    type="button"
                    onClick={() => setVaultPanelOpen((v) => !v)}
                    title="Inspect local encrypted vault folder"
                    aria-label="Inspect local encrypted vault folder"
                    className={`p-1 rounded-md transition-colors cursor-pointer ${
                      vaultPanelOpen
                        ? 'text-white bg-white/10'
                        : 'text-zinc-400 hover:text-white'
                    }`}
                  >
                    <Folder className="w-4 h-4" />
                  </button>
                </div>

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
                <div className="flex items-center justify-between px-1">
                  <h3 className="text-sm font-semibold text-white">Cache</h3>
                  <button
                    type="button"
                    onClick={() => setVaultPanelOpen((v) => !v)}
                    title="Inspect local cache path & integrity"
                    aria-label="Inspect local cache path and integrity"
                    className={`p-1 rounded-md transition-colors cursor-pointer ${
                      vaultPanelOpen
                        ? 'text-white bg-white/10'
                        : 'text-zinc-400 hover:text-white'
                    }`}
                  >
                    <Folder className="w-4 h-4" />
                  </button>
                </div>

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

              {/* Expandable Encrypted Vault Details & Maintenance */}
              {vaultPanelOpen && (
                <section className="flex flex-col gap-1">
                  <h3 className="text-sm font-semibold text-white px-1">Encrypted Vault</h3>
                  <div className="divide-y divide-white/[0.06]">
                    <div className="px-1 py-4 flex items-center justify-between gap-4">
                      <div className="min-w-0 flex-1">
                        <p className="text-sm font-medium text-white">PC Cache Folder Path</p>
                        <p className="text-xs text-zinc-400 font-mono break-all mt-0.5">
                          {vaultStats?.vault_path || 'Local cache folder'}
                        </p>
                      </div>
                      {vaultStats?.vault_path && (
                        <button
                          type="button"
                          onClick={() => void handleCopyVaultPath()}
                          className="h-8 px-3 rounded-lg bg-[#262626] hover:bg-[#303030] text-xs font-medium text-white flex items-center gap-1.5 shrink-0 cursor-pointer transition-colors"
                        >
                          {copiedPath ? (
                            <>
                              <Check className="w-3.5 h-3.5" />
                              <span>Copied</span>
                            </>
                          ) : (
                            <>
                              <Copy className="w-3.5 h-3.5" />
                              <span>Copy</span>
                            </>
                          )}
                        </button>
                      )}
                    </div>

                    <div className="px-1 py-4 flex items-center justify-between gap-4">
                      <div className="min-w-0">
                        <p className="text-sm font-medium text-white">
                          Encryption &amp; Key Storage
                        </p>
                        <p className="text-xs text-zinc-400 mt-0.5 truncate">
                          {vaultStats?.key_storage || 'Hardware / Non-extractable Key'}
                          {' · '}
                          {cachedArtworkCount} artwork · {cachedLyricsCount} lyrics
                        </p>
                      </div>
                      <span className="text-xs font-mono text-zinc-300 whitespace-nowrap shrink-0">
                        AES-256-GCM
                      </span>
                    </div>

                    <div className="px-1 py-4 flex items-center justify-between gap-3 flex-wrap">
                      <button
                        type="button"
                        onClick={() => void handleVerify()}
                        className="h-9 px-4 rounded-lg bg-[#262626] hover:bg-[#303030] text-xs font-medium text-white flex items-center gap-2 transition-colors cursor-pointer"
                      >
                        <HardDrive className="w-3.5 h-3.5" />
                        <span>Verify Vault Integrity</span>
                      </button>

                      {!confirmPurge ? (
                        <button
                          type="button"
                          onClick={() => setConfirmPurge(true)}
                          className="h-9 px-4 rounded-lg border border-white/10 text-xs text-zinc-300 hover:text-white hover:bg-white/5 flex items-center gap-2 transition-colors cursor-pointer"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                          <span>Purge Encrypted Cache</span>
                        </button>
                      ) : (
                        <div className="flex items-center gap-2">
                          <span className="text-xs text-zinc-400">Delete all cached files?</span>
                          <button
                            type="button"
                            disabled={purging}
                            onClick={() => void handlePurge()}
                            className="h-8 px-3 rounded-lg bg-white text-black text-xs font-semibold hover:bg-zinc-200 cursor-pointer"
                          >
                            {purging ? 'Purging...' : 'Confirm Purge'}
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmPurge(false)}
                            className="h-8 px-3 rounded-lg border border-white/10 text-xs text-zinc-300 hover:text-white cursor-pointer"
                          >
                            Cancel
                          </button>
                        </div>
                      )}
                    </div>
                  </div>
                </section>
              )}

              {verifyResult && (
                <div className="px-1 py-3 border-t border-white/[0.06] text-xs text-zinc-200 flex items-center gap-2">
                  <CheckCircle2 className="w-4 h-4 text-white shrink-0" />
                  <span>{verifyResult}</span>
                </div>
              )}
            </div>
          )}

          {/* NETWORK & PROXY SECTION */}
          {effectiveSection === 'network' && (
            <section className="divide-y divide-white/[0.06]">
              <div className="px-1 py-4 flex items-center justify-between gap-4 flex-wrap sm:flex-nowrap">
                <div>
                  <p className="text-sm font-medium text-white">Stream Routing Preset</p>
                  <p className="text-xs text-zinc-400 mt-0.5">
                    Select preferred mirror priority for fallback streaming and downloads
                  </p>
                </div>
                <div className="inline-flex p-1 rounded-lg bg-[#111111] border border-white/[0.06] shrink-0">
                  {PRESET_OPTIONS.map((p) => (
                    <button
                      key={p.id}
                      type="button"
                      onClick={() => onUpdateSettings({ instancePreset: p.id })}
                      className={`px-3 py-1 text-xs rounded-md whitespace-nowrap transition-colors cursor-pointer ${
                        settings.instancePreset === p.id
                          ? 'bg-[#2A2A2A] text-white font-medium'
                          : 'text-zinc-400 hover:text-white'
                      }`}
                    >
                      {p.label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="px-1 py-4 flex flex-col gap-3">
                <div>
                  <p className="text-sm font-medium text-white">Custom Stream Proxy URL</p>
                  <p className="text-xs text-zinc-400 mt-0.5">
                    Route both homepage feeds and offline downloads through your own Luna proxy
                    instance
                  </p>
                </div>

                <div className="flex items-center gap-2 flex-wrap sm:flex-nowrap">
                  <input
                    type="url"
                    value={proxyDraft}
                    onChange={(e) => setProxyDraft(e.target.value)}
                    placeholder="https://your-luna-proxy.example.com"
                    aria-label="Custom Stream Proxy URL"
                    className="flex-1 min-w-[200px] h-9 px-3 rounded-lg bg-[#1A1A1A] border border-white/[0.08] text-xs font-mono text-white placeholder:text-zinc-500 focus:outline-none focus:border-white/25"
                  />
                  <button
                    type="button"
                    disabled={proxyTesting}
                    onClick={() => void handleSaveProxy(true)}
                    className="h-9 px-3.5 rounded-lg bg-[#262626] hover:bg-[#303030] disabled:opacity-50 text-xs font-medium text-white whitespace-nowrap shrink-0 cursor-pointer transition-colors"
                  >
                    {proxyTesting ? 'Testing…' : 'Save & Test'}
                  </button>
                  {(settings.proxyServerUrl || proxyDraft) && (
                    <button
                      type="button"
                      onClick={() => {
                        setProxyDraft('');
                        onUpdateSettings({ proxyServerUrl: '' });
                        setProxyNotice('Cleared custom proxy URL. Using native endpoints.');
                      }}
                      className="h-9 px-3 rounded-lg border border-white/10 text-xs text-zinc-300 hover:text-white whitespace-nowrap shrink-0 cursor-pointer transition-colors"
                    >
                      Reset
                    </button>
                  )}
                </div>

                {proxyNotice && (
                  <p className="text-xs text-zinc-300 flex items-center gap-2">
                    <CheckCircle2 className="w-3.5 h-3.5 text-white shrink-0" />
                    <span>{proxyNotice}</span>
                  </p>
                )}
              </div>

              <div className="px-1 py-4 flex items-center justify-between gap-4 flex-wrap">
                <div className="min-w-0">
                  <p className="text-sm font-medium text-white">YouTube Cookie Source</p>
                  <p className="text-xs text-zinc-400 mt-0.5">
                    {desktopRuntime
                      ? 'Authenticate desktop playback & downloads when a VPN or IP triggers a bot check'
                      : 'Browser cookie authentication applies in the Windows desktop app; web playback uses your Custom Proxy URL'}
                  </p>
                </div>
                <div className="inline-flex flex-wrap p-1 rounded-lg bg-[#111111] border border-white/[0.06] shrink-0">
                  {COOKIE_SOURCE_OPTIONS.map((opt) => {
                    const active = (settings.youtubeCookieSource || 'auto') === opt.id;
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => handleSelectCookieSource(opt.id)}
                        className={`px-2.5 py-1 text-xs rounded-md whitespace-nowrap transition-colors cursor-pointer ${
                          active
                            ? 'bg-[#2A2A2A] text-white font-medium'
                            : 'text-zinc-400 hover:text-white'
                        }`}
                      >
                        {opt.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="px-1 py-4 flex flex-col gap-3">
                <div className="flex items-center justify-between gap-4 flex-wrap">
                  <div className="min-w-0">
                    <p className="text-sm font-medium text-white">In-App YouTube Sign-In</p>
                    <p className="text-xs text-zinc-400 mt-0.5">
                      {desktopRuntime
                        ? ytAuthStatus?.connected
                          ? `Signed in (${ytAuthStatus.cookieCount} session cookies encrypted locally in your vault)`
                          : 'Sign in directly inside Luna Music — session cookies stay encrypted on this device and are never uploaded'
                        : 'Available in the Windows desktop app. Web browsers isolate YouTube cookies from web apps.'}
                    </p>
                  </div>

                  {desktopRuntime && (
                    <div className="flex items-center gap-2 shrink-0 flex-wrap">
                      <button
                        type="button"
                        disabled={ytAuthBusy}
                        onClick={() => void handleOpenYoutubeSignin()}
                        className="h-9 px-3.5 rounded-lg bg-[#262626] hover:bg-[#303030] disabled:opacity-50 text-xs font-medium text-white whitespace-nowrap cursor-pointer transition-colors"
                      >
                        {ytAuthStatus?.connected ? 'Re-authenticate' : 'Sign in to YouTube'}
                      </button>
                      <button
                        type="button"
                        disabled={ytAuthBusy}
                        onClick={() => void handleSyncYoutubeSession()}
                        className="h-9 px-3.5 rounded-lg border border-white/10 hover:bg-white/5 disabled:opacity-50 text-xs font-medium text-zinc-200 whitespace-nowrap cursor-pointer transition-colors"
                      >
                        Save Session
                      </button>
                      {ytAuthStatus?.connected && (
                        <button
                          type="button"
                          disabled={ytAuthBusy}
                          onClick={() => void handleClearYoutubeSession()}
                          className="h-9 px-3 rounded-lg border border-white/10 hover:bg-white/5 disabled:opacity-50 text-xs text-zinc-300 hover:text-white whitespace-nowrap cursor-pointer transition-colors"
                        >
                          Disconnect
                        </button>
                      )}
                    </div>
                  )}
                </div>

                {ytAuthNotice && (
                  <p className="text-xs text-zinc-300 flex items-center gap-2">
                    <CheckCircle2 className="w-3.5 h-3.5 text-white shrink-0" />
                    <span>{ytAuthNotice}</span>
                  </p>
                )}
              </div>
            </section>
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
