import { useEffect, useState } from 'react';
import { getArtistImage } from '../lib/apiClient';
import {
  deriveArtistCacheKey,
  getArtworkFromMemory,
  isEffectiveOfflineState,
  readCachedArtistImageUrl,
  saveCachedArtistImageUrl,
  subscribeEffectiveOfflineState,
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

const ARTIST_CACHE_MAX = 60;
const artistCache = new Map<string, CachedArtistEntry>();

function setArtistCache(key: string, entry: CachedArtistEntry): void {
  if (!key) return;
  if (artistCache.has(key)) {
    artistCache.delete(key);
  }
  artistCache.set(key, entry);
  while (artistCache.size > ARTIST_CACHE_MAX) {
    const oldest = artistCache.keys().next().value;
    if (!oldest) break;
    artistCache.delete(oldest);
  }
}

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

  const [isOfflineMode, setIsOfflineMode] = useState<boolean>(() => isEffectiveOfflineState());

  useEffect(() => {
    setIsOfflineMode(isEffectiveOfflineState());
    return subscribeEffectiveOfflineState(setIsOfflineMode);
  }, []);

  const [avatarUrl, setAvatarUrl] = useState<string>(() => {
    if (isOfflineMode && artistCacheKey) {
      const mem = getArtworkFromMemory(artistCacheKey);
      if (mem) return mem;
    }
    const existing = cacheIdentity ? artistCache.get(cacheIdentity) : undefined;
    if (existing?.url && (isOfflineMode || !existing.url.startsWith('data:'))) {
      return existing.url;
    }
    if (normalizedPreferred) return normalizedPreferred;
    if (isOfflineMode && normalizedFallback) {
      return normalizedFallback;
    }
    return '';
  });

  useEffect(() => {
    if (!cleanArtist || /^(unknown artist|various artists|artist)$/i.test(cleanArtist)) {
      setAvatarUrl(normalizedFallback || '');
      return;
    }

    if (isOfflineMode && artistCacheKey) {
      const mem = getArtworkFromMemory(artistCacheKey);
      if (mem) {
        setAvatarUrl(mem);
        return;
      }
    }

    const existing = artistCache.get(cacheIdentity);
    const usableExisting =
      existing && (isOfflineMode || !existing.url.startsWith('data:')) ? existing : undefined;

    if (normalizedPreferred) {
      if (!usableExisting || usableExisting.url !== normalizedPreferred || !usableExisting.authoritative) {
        setArtistCache(cacheIdentity, { url: normalizedPreferred, authoritative: true });
      }
      setAvatarUrl(normalizedPreferred);
    } else if (usableExisting?.url && usableExisting.authoritative) {
      setAvatarUrl(usableExisting.url);
      return;
    } else if (usableExisting?.url) {
      setAvatarUrl(usableExisting.url);
    } else {
      setAvatarUrl('');
    }

    let active = true;
    void (async () => {
      if (isOfflineMode) {
        const offlineImg = await readCachedArtistImageUrl(cleanArtist);
        if (!active) return;
        if (offlineImg) {
          setAvatarUrl(offlineImg);
          return;
        }
        if (!normalizedPreferred && normalizedFallback) {
          setAvatarUrl(normalizedFallback);
        }
        return;
      }

      if (normalizedPreferred) {
        void saveCachedArtistImageUrl(cleanArtist, normalizedPreferred);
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
        setArtistCache(cacheIdentity, { url: data.url, authoritative });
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
  }, [artistCacheKey, cacheIdentity, cleanArtist, isOfflineMode, normalizedFallback, normalizedPreferred]);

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
