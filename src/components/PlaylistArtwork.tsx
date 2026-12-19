import { ListMusic } from 'lucide-react';
import type { Track } from '../types/music';
import { ArtworkImage } from './ArtworkImage';

interface PlaylistArtworkProps {
  tracks: Track[];
  fallbackSrc?: string;
  alt: string;
  className?: string;
  monochrome?: boolean;
  iconClassName?: string;
}

/**
 * Renders a 2x2 collage from the playlist's first 4 tracks with artwork.
 * Falls back cleanly to a single cover image when fewer than 4 tracks have artwork.
 */
export function PlaylistArtwork({
  tracks,
  fallbackSrc,
  alt,
  className = '',
  monochrome = false,
  iconClassName = 'w-1/2 h-1/2 text-white/75',
}: PlaylistArtworkProps) {
  const uniqueThumbs: Array<{ trackId: string; src: string; title: string }> = [];
  const seen = new Set<string>();

  for (const t of tracks) {
    const src = t.thumbnail?.trim();
    if (!src || seen.has(src)) continue;
    seen.add(src);
    uniqueThumbs.push({ trackId: t.id, src, title: t.title });
    if (uniqueThumbs.length === 4) break;
  }

  // If fewer than 4 unique thumbnails exist, fill from the first 4 tracks that have any thumbnail
  const collageItems =
    uniqueThumbs.length >= 4
      ? uniqueThumbs
      : tracks
          .filter((t) => Boolean(t.thumbnail?.trim()))
          .slice(0, 4)
          .map((t) => ({ trackId: t.id, src: t.thumbnail.trim(), title: t.title }));

  if (collageItems.length >= 4) {
    return (
      <div
        className={`grid grid-cols-2 grid-rows-2 overflow-hidden bg-[#1A1A1A] ${className}`}
        aria-label={alt}
      >
        {collageItems.slice(0, 4).map((item, idx) => (
          <ArtworkImage
            key={`${item.trackId}-${idx}`}
            src={item.src}
            trackId={item.trackId}
            alt={item.title}
            className="w-full h-full object-cover"
            monochrome={monochrome}
          />
        ))}
      </div>
    );
  }

  const singleTrack = collageItems[0];
  if (singleTrack) {
    return (
      <ArtworkImage
        src={singleTrack.src}
        trackId={singleTrack.trackId}
        alt={alt}
        className={`object-cover ${className}`}
        monochrome={monochrome}
      />
    );
  }

  if (fallbackSrc) {
    return (
      <ArtworkImage
        src={fallbackSrc}
        alt={alt}
        className={`object-cover ${className}`}
        monochrome={monochrome}
      />
    );
  }

  return (
    <div
      className={`flex items-center justify-center bg-gradient-to-br from-white/15 via-white/10 to-white/5 ${className}`}
    >
      <ListMusic className={iconClassName} />
    </div>
  );
}
