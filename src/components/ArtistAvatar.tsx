import { useEffect, useState } from 'react';
import { getArtistImage } from '../lib/apiClient';
import {
  deriveArtistCacheKey,
  getArtworkFromMemory,
  readCachedArtistImageUrl,
  saveCachedArtistImageUrl,
} from '../lib/vaultBridge';
import { cleanArtistLookupName } from '../utils/format';
import { ArtworkImage } from './ArtworkImage';

interface ArtistAvatarProps {
  artist: string;
  className?: string;
  monochrome?: boolean;
}

const artistCache = new Map<string, string>();

export function ArtistAvatar({
  artist,
  className = 'w-5 h-5 rounded-full',
  monochrome = false,
}: ArtistAvatarProps) {
  const cleanArtist = cleanArtistLookupName(artist);

  const artistCacheKey = deriveArtistCacheKey(cleanArtist) || undefined;
  const [avatarUrl, setAvatarUrl] = useState<string>(() => {
    if (artistCacheKey) {
      const mem = getArtworkFromMemory(artistCacheKey);
      if (mem) return mem;
    }
    return artistCache.get(cleanArtist) || '';
  });

  useEffect(() => {
    if (!cleanArtist || /^(unknown artist|various artists|artist)$/i.test(cleanArtist)) {
      setAvatarUrl('');
      return;
    }

    if (artistCacheKey) {
      const mem = getArtworkFromMemory(artistCacheKey);
      if (mem) {
        setAvatarUrl(mem);
        return;
      }
    }

    if (artistCache.has(cleanArtist)) {
      setAvatarUrl(artistCache.get(cleanArtist)!);
      return;
    }

    // Clear previous track's artist image immediately while resolving the new artist
    setAvatarUrl('');

    let active = true;
    void (async () => {
      const offlineImg = await readCachedArtistImageUrl(cleanArtist);
      if (!active) return;
      if (offlineImg) {
        artistCache.set(cleanArtist, offlineImg);
        setAvatarUrl(offlineImg);
        return;
      }
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        return;
      }
      try {
        const data = await getArtistImage(cleanArtist);
        if (!active) return;
        if (!data.url) {
          setAvatarUrl('');
          return;
        }
        artistCache.set(cleanArtist, data.url);
        setAvatarUrl(data.url);
        void saveCachedArtistImageUrl(cleanArtist, data.url);
      } catch {
        if (active) setAvatarUrl('');
      }
    })();

    return () => {
      active = false;
    };
  }, [artistCacheKey, cleanArtist]);

  return (
    <ArtworkImage
      key={artistCacheKey || cleanArtist || 'unknown-artist'}
      src={avatarUrl || undefined}
      cacheKey={artistCacheKey}
      alt={artist}
      className={className}
      monochrome={monochrome}
      variant="avatar"
    />
  );
}
