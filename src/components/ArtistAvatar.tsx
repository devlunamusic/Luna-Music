import { useEffect, useState } from 'react';
import { getArtistImage } from '../lib/apiClient';
import {
  deriveArtistCacheKey,
  getArtworkFromMemory,
  readCachedArtistImageUrl,
  saveCachedArtistImageUrl,
} from '../lib/vaultBridge';
import { cleanArtistLookupName, upgradeAvatarUrl } from '../utils/format';
import { ArtworkImage } from './ArtworkImage';

interface ArtistAvatarProps {
  artist: string;
  preferredSrc?: string;
  fallbackSrc?: string;
  className?: string;
  monochrome?: boolean;
}

interface CachedArtistEntry {
  url: string;
  authoritative: boolean;
}

const artistCache = new Map<string, CachedArtistEntry>();

export function evictArtistAvatarCache(artistName: string): void {
  const clean = cleanArtistLookupName(artistName).toLowerCase();
  if (clean) {
    artistCache.delete(clean);
  }
}

export function ArtistAvatar({
  artist,
  preferredSrc,
  fallbackSrc,
  className = 'w-5 h-5 rounded-full',
  monochrome = false,
}: ArtistAvatarProps) {
  const cleanArtist = cleanArtistLookupName(artist);
  const artistCacheKey = deriveArtistCacheKey(cleanArtist) || undefined;
  const normalizedPreferred = preferredSrc ? upgradeAvatarUrl(preferredSrc) : '';
  const normalizedFallback = fallbackSrc ? upgradeAvatarUrl(fallbackSrc) : '';
  const cacheIdentity = cleanArtist.toLowerCase();

  const [avatarUrl, setAvatarUrl] = useState<string>(() => {
    if (artistCacheKey) {
      const mem = getArtworkFromMemory(artistCacheKey);
      if (mem) return mem;
    }
    const existing = cacheIdentity ? artistCache.get(cacheIdentity) : undefined;
    if (existing?.url) return existing.url;
    if (normalizedPreferred) return normalizedPreferred;
    if (typeof navigator !== 'undefined' && navigator.onLine === false && normalizedFallback) {
      return normalizedFallback;
    }
    return '';
  });

  useEffect(() => {
    if (!cleanArtist || /^(unknown artist|various artists|artist)$/i.test(cleanArtist)) {
      setAvatarUrl(normalizedFallback || '');
      return;
    }

    if (artistCacheKey) {
      const mem = getArtworkFromMemory(artistCacheKey);
      if (mem) {
        artistCache.set(cacheIdentity, { url: mem, authoritative: true });
        setAvatarUrl(mem);
        return;
      }
    }

    const existing = artistCache.get(cacheIdentity);
    if (existing?.url && existing.authoritative) {
      setAvatarUrl(existing.url);
      return;
    }

    if (normalizedPreferred) {
      artistCache.set(cacheIdentity, { url: normalizedPreferred, authoritative: true });
      setAvatarUrl(normalizedPreferred);
    } else if (existing?.url) {
      setAvatarUrl(existing.url);
    } else {
      setAvatarUrl('');
    }

    let active = true;
    void (async () => {
      const offlineImg = await readCachedArtistImageUrl(cleanArtist);
      if (!active) return;
      if (offlineImg) {
        artistCache.set(cacheIdentity, { url: offlineImg, authoritative: true });
        setAvatarUrl(offlineImg);
        return;
      }

      if (normalizedPreferred) {
        if (typeof navigator === 'undefined' || navigator.onLine !== false) {
          void saveCachedArtistImageUrl(cleanArtist, normalizedPreferred);
        }
        return;
      }

      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        if (normalizedFallback) setAvatarUrl(normalizedFallback);
        return;
      }

      try {
        const data = await getArtistImage(cleanArtist);
        if (!active) return;
        if (!data.url) {
          if (normalizedFallback) setAvatarUrl(normalizedFallback);
          else setAvatarUrl('');
          return;
        }
        const authoritative = data.authoritative !== false;
        artistCache.set(cacheIdentity, { url: data.url, authoritative });
        setAvatarUrl(data.url);
        if (authoritative) {
          void saveCachedArtistImageUrl(cleanArtist, data.url);
        }
      } catch {
        if (active) {
          setAvatarUrl(normalizedFallback || '');
        }
      }
    })();

    return () => {
      active = false;
    };
  }, [artistCacheKey, cacheIdentity, cleanArtist, normalizedFallback, normalizedPreferred]);

  return (
    <ArtworkImage
      key={artistCacheKey || cacheIdentity || 'unknown-artist'}
      src={avatarUrl || undefined}
      cacheKey={artistCacheKey}
      alt={artist}
      className={className}
      monochrome={monochrome}
      variant="avatar"
    />
  );
}
