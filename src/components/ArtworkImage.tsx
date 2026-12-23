import { Disc3, User } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import {
  deriveArtworkCacheKey,
  getArtworkFromMemory,
  isEffectiveOfflineState,
  readCachedArtworkUrl,
  subscribeEffectiveOfflineState,
} from '../lib/vaultBridge';
import {
  extractYouTubeIdFromThumbnail,
  unwrapImageProxyUrl,
  upgradeAvatarUrl,
  upgradeThumbnailUrl,
} from '../utils/format';

interface ArtworkImageProps {
  src?: string;
  alt: string;
  trackId?: string;
  cacheKey?: string;
  className?: string;
  monochrome?: boolean;
  variant?: 'artwork' | 'avatar';
}

const YT_VIDEO_ID_RE = /^[a-zA-Z0-9_-]{11}$/;

function inferArtworkSize(className: string): 'small' | 'medium' | 'large' {
  if (/(?:^|\s)w-(?:6|7|8|9|10|11|12|14|16)(?:\s|$)|w-\[(?:[2-9]\d|1[0-1]\d)px\]/.test(className)) {
    return 'small';
  }
  if (/(?:^|\s)w-(?:64|72|80|96|full)(?:\s|$)|w-\[(?:[3-9]\d\d)px\]/.test(className)) {
    return 'large';
  }
  return 'medium';
}

function buildThumbnailCandidates(
  src?: string,
  trackId?: string,
  variant: 'artwork' | 'avatar' = 'artwork',
  size: 'small' | 'medium' | 'large' = 'medium'
): string[] {
  const candidates: string[] = [];
  const pushUnique = (url?: string) => {
    const clean = url?.trim();
    if (clean && !candidates.includes(clean)) {
      candidates.push(clean);
    }
  };

  if (variant === 'avatar') {
    if (src) {
      pushUnique(upgradeAvatarUrl(src));
      pushUnique(unwrapImageProxyUrl(src));
    }
    return candidates;
  }

  const unwrapped = src ? unwrapImageProxyUrl(src) : '';
  const isYtImgSrc = Boolean(
    unwrapped && (unwrapped.includes('ytimg.com/vi/') || unwrapped.includes('ytimg.com/vi_webp/'))
  );
  const ytId =
    extractYouTubeIdFromThumbnail(unwrapped) ||
    (trackId && YT_VIDEO_ID_RE.test(trackId) ? trackId : null);

  if (unwrapped && !isYtImgSrc) {
    pushUnique(upgradeThumbnailUrl(unwrapped, trackId, size));
    pushUnique(unwrapped);
  }

  if (ytId) {
    if (size === 'large') {
      pushUnique(`https://i.ytimg.com/vi/${ytId}/maxresdefault.jpg`);
      pushUnique(`https://i.ytimg.com/vi/${ytId}/sddefault.jpg`);
      pushUnique(`https://i.ytimg.com/vi/${ytId}/hqdefault.jpg`);
    } else if (size === 'medium') {
      pushUnique(`https://i.ytimg.com/vi/${ytId}/sddefault.jpg`);
      pushUnique(`https://i.ytimg.com/vi/${ytId}/hqdefault.jpg`);
    } else {
      pushUnique(`https://i.ytimg.com/vi/${ytId}/hqdefault.jpg`);
      pushUnique(`https://i.ytimg.com/vi/${ytId}/mqdefault.jpg`);
    }
  }

  if (unwrapped && isYtImgSrc) {
    pushUnique(upgradeThumbnailUrl(unwrapped, trackId, size));
    pushUnique(unwrapped);
  }

  return candidates;
}

export function ArtworkImage({
  src,
  alt,
  trackId,
  cacheKey,
  className = 'w-10 h-10',
  monochrome = false,
  variant = 'artwork',
}: ArtworkImageProps) {
  const isAvatar = variant === 'avatar';
  const sizeTier = useMemo(() => inferArtworkSize(className), [className]);
  const fallbackYtKey =
    !isAvatar && !src && trackId && YT_VIDEO_ID_RE.test(trackId) ? `yt_${trackId}` : '';

  const resolvedKey = useMemo(
    () => cacheKey || deriveArtworkCacheKey(src) || fallbackYtKey,
    [cacheKey, fallbackYtKey, src]
  );
  const candidates = useMemo(
    () => buildThumbnailCandidates(src, trackId, variant, sizeTier),
    [src, trackId, variant, sizeTier]
  );
  const [isOfflineMode, setIsOfflineMode] = useState<boolean>(() => isEffectiveOfflineState());

  useEffect(() => {
    setIsOfflineMode(isEffectiveOfflineState());
    return subscribeEffectiveOfflineState(setIsOfflineMode);
  }, []);

  const [candidateIndex, setCandidateIndex] = useState(0);
  const [cachedSrc, setCachedSrc] = useState<string | null>(() =>
    isOfflineMode && resolvedKey ? getArtworkFromMemory(resolvedKey) : null
  );

  useEffect(() => {
    setCandidateIndex(0);
    if (!isOfflineMode || !resolvedKey) {
      setCachedSrc(null);
      return;
    }
    const mem = getArtworkFromMemory(resolvedKey);
    setCachedSrc(mem);
    if (mem) return;

    let active = true;
    void readCachedArtworkUrl(resolvedKey).then((dataUrl) => {
      if (active && dataUrl) {
        setCachedSrc(dataUrl);
      }
    });
    return () => {
      active = false;
    };
  }, [isOfflineMode, resolvedKey, src, trackId]);

  const activeRemoteSrc = candidates[candidateIndex] || '';
  const displaySrc = (isOfflineMode ? cachedSrc : null) || activeRemoteSrc;
  const [letterboxZoom, setLetterboxZoom] = useState(false);

  useEffect(() => {
    setLetterboxZoom(false);
  }, [resolvedKey, displaySrc]);

  const advanceFallback = () => {
    if (cachedSrc) {
      setCachedSrc(null);
      return;
    }
    setLetterboxZoom(false);
    setCandidateIndex((prev) => prev + 1);
  };

  if (!displaySrc) {
    return (
      <div
        className={`${className} bg-zinc-900 border border-zinc-800 flex items-center justify-center shrink-0 overflow-hidden`}
        aria-label={alt}
      >
        {isAvatar ? (
          <User className="w-1/2 h-1/2 text-zinc-500" strokeWidth={1.5} />
        ) : (
          <Disc3 className="w-1/2 h-1/2 text-zinc-500" strokeWidth={1.5} />
        )}
      </div>
    );
  }

  return (
    <div className={`${className} relative overflow-hidden bg-zinc-900 shrink-0`}>
      <img
        src={displaySrc}
        alt={alt}
        loading="lazy"
        decoding="async"
        referrerPolicy="no-referrer"
        onError={advanceFallback}
        onLoad={(e) => {
          const { naturalWidth, naturalHeight } = e.currentTarget;
          if (
            cachedSrc &&
            naturalWidth > 0 &&
            naturalHeight > 0 &&
            (naturalWidth < 300 || naturalHeight < 300) &&
            candidates.length > 0 &&
            !isOfflineMode
          ) {
            setCachedSrc(null);
            return;
          }
          if (
            !cachedSrc &&
            activeRemoteSrc.includes('ytimg.com/vi/') &&
            naturalWidth === 120 &&
            naturalHeight === 90
          ) {
            advanceFallback();
            return;
          }
          const isYtThumb =
            !isAvatar &&
            (activeRemoteSrc.includes('ytimg.com/vi/') || resolvedKey.startsWith('yt_'));
          if (
            isYtThumb &&
            naturalWidth > naturalHeight &&
            naturalHeight > 0 &&
            Math.abs(naturalWidth / naturalHeight - 4 / 3) < 0.06
          ) {
            setLetterboxZoom(true);
          } else {
            setLetterboxZoom(false);
          }
        }}
        className={`w-full h-full object-cover block transition-transform duration-150 ${
          letterboxZoom ? 'scale-[1.36]' : ''
        } ${monochrome ? 'grayscale contrast-125' : ''}`}
      />
    </div>
  );
}
