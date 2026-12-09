import {
  ArrowLeft,
  Check,
  Heart,
  MoreVertical,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Shuffle,
  User as UserIcon,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import type {
  ArtistDetails,
  LikedTrackEntry,
  PlaylistSummary,
  Track,
  UserPlaylist,
} from '../../types/music';
import { deriveArtistCacheKey } from '../../lib/vaultBridge';
import { cleanArtistLookupName, stripTopicSuffix } from '../../utils/format';
import { ArtistAvatar } from '../ArtistAvatar';
import { ArtworkImage } from '../ArtworkImage';

interface ArtistPageProps {
  artistName: string;
  details: ArtistDetails | null;
  loading: boolean;
  error: string | null;
  onRetry: () => void;
  onBack: () => void;
  currentTrackId?: string;
  isPlaying: boolean;
  onPlayTrack: (track: Track, queue?: Track[]) => void;
  onTogglePlay: () => void;
  likedMap: Map<string, LikedTrackEntry>;
  onToggleLike: (track: Track) => void;
  userPlaylists: UserPlaylist[];
  onAddToPlaylist: (playlistId: string, track: Track) => void;
  onOpenRemotePlaylist: (playlist: PlaylistSummary) => void;
  onOpenArtist: (artist: { id?: string; name: string }) => void;
  isLoggedIn: boolean;
  onOpenAuth: () => void;
  monochromeArtwork: boolean;
  isSubscribed?: boolean;
  onToggleSubscribe?: () => void;
}


export function ArtistPage({
  artistName,
  details,
  loading,
  error,
  onRetry,
  onBack,
  currentTrackId,
  isPlaying,
  onPlayTrack,
  onTogglePlay,
  likedMap,
  onToggleLike,
  userPlaylists,
  onAddToPlaylist,
  onOpenRemotePlaylist,
  onOpenArtist,
  isLoggedIn,
  onOpenAuth,
  monochromeArtwork,
  isSubscribed = false,
  onToggleSubscribe,
}: ArtistPageProps) {

  const [showAllSongs, setShowAllSongs] = useState(false);
  const [openMenuId, setOpenMenuId] = useState<string | null>(null);
  const [addedFeedback, setAddedFeedback] = useState<string | null>(null);
  const [bioExpanded, setBioExpanded] = useState(false);

  useEffect(() => {
    setShowAllSongs(false);
    setOpenMenuId(null);
    setBioExpanded(false);
  }, [artistName, details?.id]);

  useEffect(() => {
    if (!openMenuId) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (!target?.closest('[data-artist-menu]')) {
        setOpenMenuId(null);
      }
    };
    window.addEventListener('mousedown', onDown);
    return () => window.removeEventListener('mousedown', onDown);
  }, [openMenuId]);

  const topTracks = details?.topTracks || [];
  const albums = details?.albums || [];
  const playlists = details?.playlists || [];
  const relatedArtists = details?.relatedArtists || [];
  const visibleTracks = showAllSongs ? topTracks : topTracks.slice(0, 10);

  const isArtistPlaying =
    isPlaying && topTracks.some((t) => t.id === currentTrackId);

  const handlePlayAll = () => {
    if (topTracks.length === 0) return;
    if (isArtistPlaying) {
      onTogglePlay();
    } else {
      onPlayTrack(topTracks[0], topTracks);
    }
  };

  const handleShuffle = () => {
    if (topTracks.length === 0) return;
    const shuffled = [...topTracks];
    for (let i = shuffled.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
    }
    onPlayTrack(shuffled[0], shuffled);
  };

  const rawDisplayTitle = details?.name || artistName;
  const displayTitle = stripTopicSuffix(rawDisplayTitle) || rawDisplayTitle;
  const heroArt = details?.bannerUrl || details?.thumbnail;

  return (
    <div className="w-full min-h-full flex flex-col pb-8">
      {/* Artist Hero Banner */}
      <div className="relative overflow-hidden px-6 lg:px-8 pt-6 lg:pt-8 pb-6 bg-gradient-to-b from-[#242424]/70 to-[#121212]">
        {heroArt && (
          <div aria-hidden="true" className="absolute inset-0 pointer-events-none overflow-hidden">
            <img
              src={heroArt}
              alt=""
              referrerPolicy="no-referrer"
              className={`w-full h-full object-cover opacity-25 blur-3xl scale-110 ${
                monochromeArtwork ? 'grayscale' : ''
              }`}
            />
            <div className="absolute inset-0 bg-gradient-to-b from-black/30 via-[#121212]/70 to-[#121212]" />
          </div>
        )}

        <div className="relative z-10 flex flex-col gap-5 sm:gap-6">
          <button
            type="button"
            onClick={onBack}
            className="w-fit flex items-center gap-1.5 text-xs text-zinc-300 hover:text-white cursor-pointer transition-colors"
          >
            <ArrowLeft className="w-4 h-4" />
            <span>Back</span>
          </button>

          {loading ? (
            <div className="flex flex-col sm:flex-row sm:items-start gap-5">
              <div className="w-32 h-32 sm:w-40 sm:h-40 rounded-full bg-[#222222] animate-pulse shrink-0" />
              <div className="flex flex-col gap-2.5 flex-1 pt-1">
                <div className="h-9 w-64 max-w-full rounded bg-[#222222] animate-pulse" />
                <div className="h-4 w-36 rounded bg-[#222222] animate-pulse" />
              </div>
            </div>
          ) : (
            <div className="flex flex-col sm:flex-row sm:items-start gap-5">
              <div className="w-32 h-32 sm:w-40 sm:h-40 rounded-full overflow-hidden bg-[#1D1D1D] border border-white/10 shadow-2xl shrink-0">
                {details?.thumbnail ? (
                  <ArtworkImage
                    src={details.thumbnail}
                    cacheKey={deriveArtistCacheKey(cleanArtistLookupName(displayTitle)) || undefined}
                    alt={displayTitle}
                    className="w-full h-full object-cover"
                    monochrome={monochromeArtwork}
                    variant="avatar"
                  />
                ) : (
                  <ArtistAvatar
                    artist={displayTitle}
                    className="w-full h-full object-cover"
                    monochrome={monochromeArtwork}
                  />
                )}
              </div>

              <div className="min-w-0 flex-1 flex flex-col gap-1.5 pt-1">
                <h1
                  className="text-3xl sm:text-4xl lg:text-5xl font-bold text-white tracking-tight truncate"
                  style={{ fontFamily: 'var(--font-display)' }}
                >
                  {displayTitle}
                </h1>
                {details?.subscriberText && (
                  <p className="text-xs text-zinc-300 font-medium mt-0.5">
                    {details.subscriberText}
                  </p>
                )}

                {details?.description && (
                  <div className="mt-1 max-w-2xl">
                    <p
                      className={`text-xs text-zinc-400 leading-relaxed ${
                        bioExpanded ? '' : 'line-clamp-2'
                      }`}
                    >
                      {details.description}
                    </p>
                    {details.description.length > 140 && (
                      <button
                        type="button"
                        onClick={() => setBioExpanded((v) => !v)}
                        className="text-[11px] text-zinc-300 hover:text-white mt-0.5 cursor-pointer"
                      >
                        {bioExpanded ? 'Show less' : 'Read more'}
                      </button>
                    )}
                  </div>
                )}

                <div className="flex items-center gap-2.5 mt-3 flex-wrap">
                  {topTracks.length > 0 && (
                    <button
                      type="button"
                      onClick={handlePlayAll}
                      className="h-9 px-5 rounded-full bg-white text-black hover:bg-zinc-200 text-xs font-semibold flex items-center gap-2 cursor-pointer transition-colors"
                    >
                      {isArtistPlaying ? (
                        <Pause className="w-3.5 h-3.5" fill="currentColor" />
                      ) : (
                        <Play className="w-3.5 h-3.5" fill="currentColor" />
                      )}
                      <span>{isArtistPlaying ? 'Pause' : 'Play'}</span>
                    </button>
                  )}

                  {onToggleSubscribe && (
                    <button
                      type="button"
                      onClick={onToggleSubscribe}
                      title={
                        isSubscribed
                          ? 'Subscribed to artist • Added to Library'
                          : 'Subscribe to artist • Add to Library'
                      }
                      aria-label={
                        isSubscribed
                          ? `Subscribed to ${displayTitle}`
                          : `Subscribe to ${displayTitle}`
                      }
                      className={`h-9 px-4 rounded-full text-xs font-medium flex items-center gap-1.5 cursor-pointer transition-all ${
                        isSubscribed
                          ? 'bg-white/15 text-white hover:bg-white/20 border border-white/20'
                          : 'bg-[#242424] hover:bg-[#303030] text-white hover:text-white border border-transparent'
                      }`}
                    >
                      {isSubscribed ? (
                        <>
                          <Check className="w-3.5 h-3.5 text-emerald-400" />
                          <span>Subscribed</span>
                        </>
                      ) : (
                        <>
                          <Plus className="w-3.5 h-3.5" />
                          <span>Subscribe</span>
                        </>
                      )}
                    </button>
                  )}

                  {topTracks.length > 0 && (
                    <button
                      type="button"
                      onClick={handleShuffle}
                      className="h-9 px-4 rounded-full bg-[#242424] hover:bg-[#303030] text-white text-xs font-medium flex items-center gap-2 cursor-pointer transition-colors"
                    >
                      <Shuffle className="w-3.5 h-3.5" />
                      <span>Shuffle</span>
                    </button>
                  )}
                </div>

              </div>
            </div>
          )}
        </div>
      </div>

      {/* Main Content */}
      <div className="px-6 lg:px-8 flex flex-col gap-7 mt-2">
        {loading ? (
          <div className="flex flex-col gap-2">
            {Array.from({ length: 6 }).map((_, idx) => (
              <div key={idx} className="h-14 rounded-lg bg-[#1A1A1A] animate-pulse" />
            ))}
          </div>
        ) : error ? (
          <div className="p-5 rounded-xl bg-[#181818] border border-white/10 flex items-center justify-between gap-4">
            <div>
              <p className="text-sm font-medium text-white">Unable to load artist page</p>
              <p className="text-xs text-zinc-400 mt-1">{error}</p>
            </div>
            <button
              type="button"
              onClick={onRetry}
              className="h-9 px-4 rounded-lg bg-white text-black text-xs font-semibold hover:bg-zinc-200 flex items-center gap-1.5 cursor-pointer shrink-0"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              <span>Retry</span>
            </button>
          </div>
        ) : (
          <>
            {/* Top Songs */}
            <section className="flex flex-col gap-2.5">
              <div className="flex items-center justify-between">
                <h2
                  className="text-base font-semibold text-white"
                  style={{ fontFamily: 'var(--font-display)' }}
                >
                  Songs
                </h2>
                {topTracks.length > 10 && (
                  <button
                    type="button"
                    onClick={() => setShowAllSongs((s) => !s)}
                    className="text-xs text-[#9E9E9E] hover:text-white cursor-pointer"
                  >
                    {showAllSongs ? 'Show less' : `Show all (${topTracks.length})`}
                  </button>
                )}
              </div>

              {visibleTracks.length === 0 ? (
                <p className="text-xs text-[#9E9E9E] py-4">No songs returned for this artist.</p>
              ) : (
                <div className="flex flex-col gap-1">
                  {visibleTracks.map((track) => {
                    const isCurrent = track.id === currentTrackId;
                    const isLiked = likedMap.has(track.id);
                    const menuOpen = openMenuId === track.id;

                    return (
                      <div
                        key={track.id}
                        data-artist-menu
                        className={`group relative flex items-center gap-3 px-2.5 py-2 rounded-lg transition-colors ${
                          isCurrent ? 'bg-[#222222]' : 'hover:bg-[#1C1C1C]'
                        }`}
                      >
                        <button
                          type="button"
                          onClick={() => (isCurrent ? onTogglePlay() : onPlayTrack(track, topTracks))}
                          className="flex items-center gap-3 min-w-0 flex-1 text-left cursor-pointer"
                        >
                          <div className="relative w-10 h-10 rounded-md overflow-hidden shrink-0">
                            <ArtworkImage
                              src={track.thumbnail}
                              trackId={track.id}
                              alt={track.title}
                              className="w-10 h-10"
                              monochrome={monochromeArtwork}
                            />
                            <span
                              className={`absolute inset-0 bg-black/55 flex items-center justify-center transition-opacity ${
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
                            <p className="text-[13px] font-medium text-white truncate">{track.title}</p>
                            <p className="text-xs text-[#9E9E9E] truncate mt-0.5">
                              {(() => {
                                const cleanTrackArtist = stripTopicSuffix(track.artist) || track.artist;
                                return track.album ? `${cleanTrackArtist} • ${track.album}` : cleanTrackArtist;
                              })()}
                            </p>
                          </div>
                        </button>

                        <div className="flex items-center gap-1.5 shrink-0">
                          <button
                            type="button"
                            onClick={() => onToggleLike(track)}
                            aria-label={isLiked ? 'Remove from Liked' : 'Like song'}
                            className={`w-7 h-7 rounded flex items-center justify-center cursor-pointer transition-colors ${
                              isLiked
                                ? 'text-white'
                                : 'text-[#9E9E9E] opacity-0 group-hover:opacity-100 hover:text-white'
                            }`}
                          >
                            <Heart className="w-3.5 h-3.5" fill={isLiked ? 'currentColor' : 'none'} />
                          </button>

                          {track.durationLabel && track.durationLabel !== '0:00' && (
                            <span className="font-mono text-xs text-[#9E9E9E] tabular-nums w-10 text-right">
                              {track.durationLabel}
                            </span>
                          )}

                          <button
                            type="button"
                            onClick={() => setOpenMenuId(menuOpen ? null : track.id)}
                            aria-label={`Track options for ${track.title}`}
                            className="w-7 h-7 rounded flex items-center justify-center text-[#9E9E9E] hover:text-white cursor-pointer"
                          >
                            <MoreVertical className="w-4 h-4" />
                          </button>
                        </div>

                        {menuOpen && (
                          <div className="absolute right-2 top-11 z-30 w-52 bg-[#1A1A1A] border border-zinc-800 rounded-md shadow-2xl p-1.5">
                            <button
                              type="button"
                              onClick={() => {
                                onToggleLike(track);
                                setOpenMenuId(null);
                              }}
                              className="w-full text-left px-2.5 py-2 rounded text-xs text-white hover:bg-[#262626] flex items-center gap-2 cursor-pointer"
                            >
                              <Heart className="w-3.5 h-3.5" fill={isLiked ? 'currentColor' : 'none'} />
                              <span>{isLiked ? 'Remove from Liked songs' : 'Add to Liked songs'}</span>
                            </button>

                            <p className="px-2.5 pt-2 pb-1 text-[11px] text-zinc-500 border-t border-zinc-800 mt-1">
                              Add to Playlist
                            </p>
                            {!isLoggedIn ? (
                              <button
                                type="button"
                                onClick={() => {
                                  setOpenMenuId(null);
                                  onOpenAuth();
                                }}
                                className="w-full text-left px-2.5 py-1.5 rounded text-xs text-white hover:bg-[#262626] cursor-pointer"
                              >
                                Sign in to use playlists
                              </button>
                            ) : userPlaylists.length === 0 ? (
                              <p className="px-2.5 py-1.5 text-xs text-zinc-400">No playlists yet</p>
                            ) : (
                              userPlaylists.map((pl) => {
                                const already = pl.tracks.some((t) => t.id === track.id);
                                const feedbackKey = `${track.id}:${pl.id}`;
                                return (
                                  <button
                                    key={pl.id}
                                    type="button"
                                    onClick={() => {
                                      onAddToPlaylist(pl.id, track);
                                      setAddedFeedback(feedbackKey);
                                      window.setTimeout(() => {
                                        setAddedFeedback(null);
                                        setOpenMenuId(null);
                                      }, 400);
                                    }}
                                    className="w-full text-left px-2.5 py-1.5 rounded text-xs text-zinc-200 hover:bg-[#262626] flex items-center justify-between cursor-pointer"
                                  >
                                    <span className="truncate flex items-center gap-1.5">
                                      <Plus className="w-3 h-3 text-zinc-400" />
                                      {pl.name}
                                    </span>
                                    {(already || addedFeedback === feedbackKey) && (
                                      <Check className="w-3.5 h-3.5 text-white shrink-0" />
                                    )}
                                  </button>
                                );
                              })
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </section>

            {/* Albums & Singles */}
            {albums.length > 0 && (
              <section className="flex flex-col gap-2">
                <h2
                  className="text-base font-semibold text-white"
                  style={{ fontFamily: 'var(--font-display)' }}
                >
                  Albums &amp; Singles
                </h2>
                <div className="flex gap-2 overflow-x-auto overscroll-x-contain no-scrollbar pb-1">
                  {albums.map((al) => (
                    <button
                      key={al.id}
                      type="button"
                      onClick={() => onOpenRemotePlaylist(al)}
                      className="group w-[176px] shrink-0 text-left p-1.5 rounded-lg hover:bg-[#1E1E1E] transition-colors cursor-pointer flex flex-col gap-1.5"
                    >
                      <ArtworkImage
                        src={al.thumbnail}
                        alt={al.title}
                        className="w-[164px] h-[164px] rounded-lg"
                        monochrome={monochromeArtwork}
                      />
                      <div className="min-w-0 px-0.5">
                        <p className="text-[13px] font-medium text-white truncate">{al.title}</p>
                        <p className="text-[11px] text-[#9E9E9E] truncate mt-0.5">{al.subtitle}</p>
                      </div>
                    </button>
                  ))}
                </div>
              </section>
            )}

            {/* Featured Playlists */}
            {playlists.length > 0 && (
              <section className="flex flex-col gap-2">
                <h2
                  className="text-base font-semibold text-white"
                  style={{ fontFamily: 'var(--font-display)' }}
                >
                  Featured On
                </h2>
                <div className="flex gap-2 overflow-x-auto overscroll-x-contain no-scrollbar pb-1">
                  {playlists.map((pl) => (
                    <button
                      key={pl.id}
                      type="button"
                      onClick={() => onOpenRemotePlaylist(pl)}
                      className="group w-[176px] shrink-0 text-left p-1.5 rounded-lg hover:bg-[#1E1E1E] transition-colors cursor-pointer flex flex-col gap-1.5"
                    >
                      <ArtworkImage
                        src={pl.thumbnail}
                        alt={pl.title}
                        className="w-[164px] h-[164px] rounded-lg"
                        monochrome={monochromeArtwork}
                      />
                      <div className="min-w-0 px-0.5">
                        <p className="text-[13px] font-medium text-white truncate">{pl.title}</p>
                        <p className="text-[11px] text-[#9E9E9E] truncate mt-0.5">{pl.subtitle}</p>
                      </div>
                    </button>
                  ))}
                </div>
              </section>
            )}

            {/* Similar Artists */}
            {relatedArtists.length > 0 && (
              <section className="flex flex-col gap-2.5">
                <h2
                  className="text-base font-semibold text-white"
                  style={{ fontFamily: 'var(--font-display)' }}
                >
                  Fans Might Also Like
                </h2>
                <div className="flex gap-3 overflow-x-auto overscroll-x-contain no-scrollbar pb-1">
                  {relatedArtists.map((ra) => {
                    const cleanRaName = stripTopicSuffix(ra.name) || ra.name;
                    return (
                    <button
                      key={ra.id}
                      type="button"
                      onClick={() => onOpenArtist({ id: ra.id, name: cleanRaName })}
                      className="group w-[140px] shrink-0 p-2 rounded-xl hover:bg-[#1E1E1E] transition-colors cursor-pointer flex flex-col items-center text-center gap-2"
                    >
                      <div className="w-[112px] h-[112px] rounded-full overflow-hidden bg-[#1D1D1D] border border-white/5">
                        {ra.thumbnail ? (
                          <ArtworkImage
                            src={ra.thumbnail}
                            alt={cleanRaName}
                            className="w-full h-full object-cover"
                            monochrome={monochromeArtwork}
                            variant="avatar"
                          />
                        ) : (
                          <ArtistAvatar
                            artist={cleanRaName}
                            className="w-full h-full object-cover"
                            monochrome={monochromeArtwork}
                          />
                        )}
                      </div>
                      <div className="w-full min-w-0">
                        <p className="text-[13px] font-medium text-white truncate">{cleanRaName}</p>
                        {ra.subscriberText && (
                          <p className="text-[11px] text-[#9E9E9E] truncate mt-0.5">
                            {ra.subscriberText}
                          </p>
                        )}
                      </div>
                    </button>
                    );
                  })}
                </div>
              </section>
            )}
          </>
        )}
      </div>
    </div>
  );
}
