import {
  Disc3,
  ListMusic,
  LogIn,
  Pause,
  Play,
  X,
} from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import type { User } from 'firebase/auth';
import type { StreamHistoryStat, Track, UserPlaylist } from '../types/music';
import { formatListeningTime, formatTime } from '../utils/format';
import { ArtistAvatar } from './ArtistAvatar';
import { parseArtistSegments } from './ArtistLinks';
import { ArtworkImage } from './ArtworkImage';
import { PlaylistArtwork } from './PlaylistArtwork';

interface ProfileModalProps {
  isOpen: boolean;
  onClose: () => void;
  user: User | null;
  isCloudSynced?: boolean;
  loadingStats?: boolean;
  streamStats: StreamHistoryStat[];
  recentTracks: Track[];
  userPlaylists: UserPlaylist[];
  currentTrack: Track | null;
  isPlaying: boolean;
  currentTime: number;
  duration: number;
  onPlayTrack: (track: Track, queue?: Track[]) => void;
  onTogglePlay: () => void;
  onOpenAuth: () => void;
  onSignOut: () => void;
  onUpdateDisplayName?: (newName: string) => Promise<void>;
  onNavigatePlaylists: () => void;
  monochromeArtwork?: boolean;
}

interface RankedArtist {
  artist: string;
  trackCount: number;
  totalPlays: number;
  latestPlayedAt: number;
}

export function ProfileModal({
  isOpen,
  onClose,
  user,
  isCloudSynced = false,
  loadingStats = false,
  streamStats,
  recentTracks,
  userPlaylists,
  currentTrack,
  isPlaying,
  currentTime,
  duration,
  onPlayTrack,
  onTogglePlay,
  onOpenAuth,
  onSignOut,
  onUpdateDisplayName,
  onNavigatePlaylists,
  monochromeArtwork = false,
}: ProfileModalProps) {
  const [avatarFailed, setAvatarFailed] = useState(false);

  useEffect(() => {
    setAvatarFailed(false);
  }, [user?.uid, user?.photoURL]);

  // Close modal on Escape
  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, onClose]);

  const effectiveStats: StreamHistoryStat[] = useMemo(() => {
    if (!user) return [];
    if (streamStats.length > 0) return streamStats;
    return recentTracks.map((track, idx) => ({
      track,
      playCount: 1,
      playedAt: Date.now() - idx * 60000,
    }));
  }, [recentTracks, streamStats, user]);

  const getStatListenSeconds = (s: StreamHistoryStat): number => {
    if (typeof s.listenSeconds === 'number' && Number.isFinite(s.listenSeconds) && s.listenSeconds > 0) {
      return s.listenSeconds;
    }
    return Math.max(0, (s.track.durationSeconds || 0) * Math.max(1, s.playCount || 1));
  };

  // Derived user top tracks (ranked by most time listened according to database history)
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

  // Derived user top artists (ranked by total streams from each artist in listening history)
  const topArtists: RankedArtist[] = useMemo(() => {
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
    const list: RankedArtist[] = Array.from(map.values()).map((entry) => ({
      artist: entry.artist,
      trackCount: entry.trackIds.size,
      totalPlays: entry.totalPlays,
      latestPlayedAt: entry.latestPlayedAt,
    }));
    list.sort(
      (a, b) =>
        b.totalPlays - a.totalPlays ||
        b.trackCount - a.trackCount ||
        b.latestPlayedAt - a.latestPlayedAt
    );
    return list.slice(0, 5);
  }, [effectiveStats]);

  // Total listening time across user's synced database history
  const totalSeconds = useMemo(() => {
    return effectiveStats.reduce((sum, s) => sum + getStatListenSeconds(s), 0);
  }, [effectiveStats]);

  // Recent tracks
  const recentList: StreamHistoryStat[] = useMemo(() => {
    const list = [...effectiveStats];
    list.sort((a, b) => b.playedAt - a.playedAt);
    return list.slice(0, 5);
  }, [effectiveStats]);

  const displayName = user?.displayName?.trim() || 'Guest Listener';
  const initial = displayName.charAt(0).toUpperCase() || 'G';

  // Widget Track (Current or most recently played from signed-in user's history)
  const widgetTrack: Track | null = user ? currentTrack || recentList[0]?.track || null : null;

  if (!isOpen) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="User Profile and Listening Stats"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      className="fixed inset-0 z-50 bg-black/65 backdrop-blur-sm flex items-center justify-center p-2 sm:p-3 overflow-hidden animate-in fade-in duration-150"
    >
      {/* Centered Popup Card */}
      <div className="relative w-full max-w-[760px] bg-[#141414] border border-white/10 rounded-[28px] p-4 sm:p-5 shadow-2xl flex flex-col gap-3 overflow-hidden selection:bg-white selection:text-black">
        {/* Subtle Close 'X' in top-right */}
        <button
          type="button"
          onClick={onClose}
          aria-label="Close profile popup"
          className="absolute right-4 top-4 w-7 h-7 rounded-full bg-white/5 hover:bg-white/15 text-zinc-400 hover:text-white flex items-center justify-center transition-colors cursor-pointer z-20"
        >
          <X className="w-4 h-4" />
        </button>

        {/* Top Profile Header */}
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            {/* Profile Avatar */}
            <div className="relative shrink-0">
              <div className="w-12 h-12 rounded-2xl bg-[#242424] border border-white/15 flex items-center justify-center overflow-hidden shadow-lg">
                {user?.photoURL && !avatarFailed ? (
                  <img
                    src={user.photoURL}
                    alt={displayName}
                    referrerPolicy="no-referrer"
                    onError={() => setAvatarFailed(true)}
                    className="w-full h-full object-cover grayscale"
                  />
                ) : (
                  <span
                    className="text-2xl font-bold text-white select-none"
                    style={{ fontFamily: 'var(--font-display)' }}
                  >
                    {initial}
                  </span>
                )}
              </div>
            </div>

            {/* User display name */}
            <div className="min-w-0 flex-1">
              <h2
                className="text-xl sm:text-2xl font-bold text-white tracking-tight truncate leading-tight"
                style={{ fontFamily: 'var(--font-display)' }}
              >
                {displayName}
              </h2>
            </div>
          </div>

          {/* Action buttons (Sign in) */}
          <div className="flex items-center gap-2 pr-8 shrink-0">
            {!user && (
              <button
                type="button"
                onClick={() => {
                  onClose();
                  onOpenAuth();
                }}
                className="h-8 px-3.5 rounded-full bg-white text-black hover:bg-zinc-200 text-xs font-bold flex items-center gap-1.5 transition-colors cursor-pointer"
              >
                <LogIn className="w-3.5 h-3.5" />
                <span>Sign in</span>
              </button>
            )}
          </div>
        </div>

        {!user ? (
          <div className="bg-[#181818] border border-white/5 rounded-2xl p-8 flex flex-col items-center text-center gap-3.5">
            <div className="w-12 h-12 rounded-2xl bg-[#222222] border border-white/10 flex items-center justify-center text-zinc-300">
              <LogIn className="w-5 h-5" />
            </div>
            <div>
              <h3 className="text-base font-bold text-white">Sign in to view your listening stats</h3>
              <p className="text-xs text-zinc-400 mt-1 max-w-md">
                Your top tracks, top artists, recent listening history, and pinned playlists are loaded from your cloud account when signed in.
              </p>
            </div>
            <button
              type="button"
              onClick={() => {
                onClose();
                onOpenAuth();
              }}
              className="h-9 px-5 rounded-full bg-white text-black hover:bg-zinc-200 text-xs font-bold flex items-center gap-1.5 transition-colors cursor-pointer mt-1 whitespace-nowrap"
            >
              <LogIn className="w-3.5 h-3.5" />
              <span>Continue with Google</span>
            </button>
          </div>
        ) : (
          <>
            {!isCloudSynced && (
              <div className="px-3.5 py-2 rounded-xl bg-[#1A1A1A] border border-white/10 flex items-center justify-between gap-3 text-[11px] text-zinc-300">
                <span>
                  Offline right now — showing cached stats until reconnected to database.
                </span>
              </div>
            )}

            {/* 2-Column Module Layout */}
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3 items-start">
              {/* Left Column: Top Tracks & Recent */}
              <div className="flex flex-col gap-3">
                {/* Top tracks card */}
                <div className="bg-[#181818] border border-white/5 rounded-2xl p-3.5 flex flex-col gap-2 shadow-lg">
                  <div className="flex items-baseline justify-between gap-2">
                    <div className="flex items-baseline gap-1.5">
                      <h3 className="text-sm font-bold text-white tracking-tight">Top tracks</h3>
                      <span className="text-[11px] text-zinc-400 font-medium">Most listened</span>
                    </div>
                    {totalSeconds > 0 && (
                      <span className="text-[11px] text-zinc-400 font-mono tabular-nums">
                        {formatListeningTime(totalSeconds)}
                      </span>
                    )}
                  </div>

                  {loadingStats && topTracks.length === 0 ? (
                    <div className="flex flex-col gap-1.5 py-1">
                      {Array.from({ length: 4 }).map((_, i) => (
                        <div key={i} className="h-9 rounded-xl bg-[#222222] animate-pulse" />
                      ))}
                    </div>
                  ) : topTracks.length === 0 ? (
                    <p className="text-xs text-zinc-500 py-3 text-center">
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
                        className={`group w-full flex items-center gap-2.5 p-1 rounded-xl transition-colors cursor-pointer text-left ${
                          isCurrent ? 'bg-[#262626]' : 'hover:bg-[#202020]'
                        }`}
                      >
                        <span className="w-3 text-center text-xs font-semibold text-zinc-500 tabular-nums">
                          {idx + 1}
                        </span>

                        <div className="relative w-8 h-8 rounded-md overflow-hidden shrink-0 bg-zinc-900 border border-white/5">
                          <ArtworkImage
                            src={stat.track.thumbnail}
                            trackId={stat.track.id}
                            alt={stat.track.title}
                            className="w-full h-full object-cover"
                            monochrome={monochromeArtwork}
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

            {/* Recent card */}
            <div className="bg-[#181818] border border-white/5 rounded-2xl p-3.5 flex flex-col gap-2 shadow-lg">
              <div>
                <h3 className="text-sm font-bold text-white tracking-tight">Recent</h3>
              </div>

              {loadingStats && recentList.length === 0 ? (
                <div className="flex flex-col gap-1.5 py-1">
                  {Array.from({ length: 4 }).map((_, i) => (
                    <div key={i} className="h-9 rounded-xl bg-[#222222] animate-pulse" />
                  ))}
                </div>
              ) : recentList.length === 0 ? (
                <p className="text-xs text-zinc-500 py-3 text-center">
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
                        className={`group w-full flex items-center gap-2.5 p-1 rounded-xl transition-colors cursor-pointer text-left ${
                          isCurrent ? 'bg-[#262626]' : 'hover:bg-[#202020]'
                        }`}
                      >
                        <div className="relative w-8 h-8 rounded-md overflow-hidden shrink-0 bg-zinc-900 border border-white/5">
                          <ArtworkImage
                            src={stat.track.thumbnail}
                            trackId={stat.track.id}
                            alt={stat.track.title}
                            className="w-full h-full object-cover"
                            monochrome={monochromeArtwork}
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

          {/* Right Column: Top Artists, Pinned Playlists, Now Playing Widget */}
          <div className="flex flex-col gap-3">
            {/* Top artists card with floating overlapping collage */}
            <div className="relative bg-[#181818] border border-white/5 rounded-2xl p-3.5 flex flex-col gap-2 shadow-lg overflow-hidden min-h-[185px]">
              <div className="flex items-baseline gap-1.5 z-10">
                <h3 className="text-sm font-bold text-white tracking-tight">Top artists</h3>
                <span className="text-[11px] text-zinc-400 font-medium">Most streamed</span>
              </div>

              {topArtists.length > 0 && (
                <div
                  className="absolute right-2 top-2 pointer-events-none select-none opacity-85 z-0"
                  aria-hidden="true"
                >
                  <div className="relative w-36 h-36">
                    {topArtists[0] && (
                      <div className="absolute top-1 right-9 w-14 h-14 rounded-full ring-2 ring-[#181818] overflow-hidden shadow-2xl">
                        <ArtistAvatar artist={topArtists[0].artist} className="w-full h-full object-cover" monochrome={monochromeArtwork} />
                      </div>
                    )}
                    {topArtists[1] && (
                      <div className="absolute top-4 right-0 w-12 h-12 rounded-full ring-2 ring-[#181818] overflow-hidden shadow-2xl">
                        <ArtistAvatar artist={topArtists[1].artist} className="w-full h-full object-cover" monochrome={monochromeArtwork} />
                      </div>
                    )}
                    {topArtists[2] && (
                      <div className="absolute top-14 right-12 w-12 h-12 rounded-full ring-2 ring-[#181818] overflow-hidden shadow-2xl">
                        <ArtistAvatar artist={topArtists[2].artist} className="w-full h-full object-cover" monochrome={monochromeArtwork} />
                      </div>
                    )}
                    {topArtists[3] && (
                      <div className="absolute top-14 right-1 w-11 h-11 rounded-full ring-2 ring-[#181818] overflow-hidden shadow-2xl">
                        <ArtistAvatar artist={topArtists[3].artist} className="w-full h-full object-cover" monochrome={monochromeArtwork} />
                      </div>
                    )}
                  </div>
                </div>
              )}

              {loadingStats && topArtists.length === 0 ? (
                <div className="flex flex-col gap-1.5 py-2">
                  {Array.from({ length: 4 }).map((_, i) => (
                    <div key={i} className="h-7 w-36 rounded-full bg-[#222222] animate-pulse" />
                  ))}
                </div>
              ) : topArtists.length === 0 ? (
                <p className="text-xs text-zinc-500 py-6 text-center">
                  No top artists yet
                </p>
              ) : (
                <div className="flex flex-col gap-1 z-10 max-w-[62%] sm:max-w-[70%]">
                  {topArtists.map((item, idx) => (
                    <div
                      key={`${item.artist}-${idx}`}
                      className="bg-[#242424]/90 hover:bg-[#2E2E2E] border border-white/5 px-2.5 py-1 rounded-full flex items-center gap-2 transition-colors select-none max-w-fit"
                      title={`${item.artist} (${item.totalPlays} ${item.totalPlays === 1 ? 'stream' : 'streams'})`}
                    >
                      <span className="text-xs font-semibold text-zinc-400 w-2.5 text-center tabular-nums">
                        {idx + 1}
                      </span>
                      <div className="w-5 h-5 rounded-full overflow-hidden shrink-0 bg-zinc-800">
                        <ArtistAvatar artist={item.artist} className="w-full h-full object-cover" monochrome={monochromeArtwork} />
                      </div>
                      <span className="text-xs font-medium text-white truncate max-w-[110px]">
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

            {/* Pinned playlists card */}
            <div className="bg-[#181818] border border-white/5 rounded-2xl p-3.5 flex flex-col gap-2 shadow-lg">
              <div>
                <h3 className="text-sm font-bold text-white tracking-tight">Pinned playlists</h3>
              </div>

              {userPlaylists.length > 0 ? (
                <div className="grid grid-cols-2 gap-2">
                  {userPlaylists.slice(0, 2).map((pl) => (
                    <button
                      key={pl.id}
                      type="button"
                      onClick={() => {
                        onClose();
                        onNavigatePlaylists();
                      }}
                      className="p-2 rounded-xl bg-[#222222] hover:bg-[#2A2A2A] border border-white/5 flex items-center gap-2 text-left transition-colors cursor-pointer"
                    >
                      <div className="w-8 h-8 rounded-lg overflow-hidden bg-zinc-800 shrink-0">
                        <PlaylistArtwork
                          tracks={pl.tracks}
                          fallbackSrc={pl.coverImage}
                          alt={pl.name}
                          className="w-full h-full"
                          monochrome={monochromeArtwork}
                          iconClassName="w-4 h-4 text-zinc-500"
                        />
                      </div>
                      <div className="min-w-0 flex-1">
                        <p className="text-xs font-medium text-white truncate">{pl.name}</p>
                        <p className="text-[10px] text-zinc-400">{pl.tracks.length} songs</p>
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
                      <p className="text-xs font-medium text-white truncate">No pinned playlists</p>
                      <p className="text-[10px] text-zinc-400 truncate">Pin up to four public playlists</p>
                    </div>
                  </div>

                  <button
                    type="button"
                    onClick={() => {
                      onClose();
                      onNavigatePlaylists();
                    }}
                    className="px-3 py-1 rounded-md bg-[#D2E7C4] hover:bg-[#c2deb2] text-black text-xs font-semibold transition-colors cursor-pointer shrink-0"
                  >
                    Pin playlists
                  </button>
                </div>
              )}
            </div>

            {/* Now playing / Last played Widget card */}
            <div className="bg-[#181818] border border-white/5 rounded-2xl p-3 flex items-center gap-3 shadow-lg">
              {widgetTrack ? (
                <>
                  <div className="relative w-12 h-12 rounded-xl overflow-hidden shrink-0 bg-zinc-900 border border-white/5">
                    <ArtworkImage
                      src={widgetTrack.thumbnail}
                      trackId={widgetTrack.id}
                      alt={widgetTrack.title}
                      className="w-full h-full object-cover"
                      monochrome={monochromeArtwork}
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
                    className="w-8 h-8 rounded-full bg-white hover:bg-zinc-200 text-black flex items-center justify-center shrink-0 transition-colors cursor-pointer shadow-md"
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
          </>
        )}

      </div>
    </div>
  );
}
