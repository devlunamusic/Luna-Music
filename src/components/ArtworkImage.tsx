import { Disc3 } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import {
  deriveArtworkCacheKey,
  getArtworkFromMemory,
  readCachedArtworkUrl,
} from '../lib/vaultBridge';
import {
  extractYouTubeIdFromThumbnail,
  unwrapImageProxyUrl,
  upgradeThumbnailUrl,
} from '../utils/format';

interface ArtworkImageProps {
  src?: string;
  alt: string;
  trackId?: string;
  cacheKey?: string;
  className?: string;
  monochrome?: boolean;
}

const YT_VIDEO_ID_RE = /^[a-zA-Z0-9_-]{11}$/;

function buildThumbnailCandidates(src?: string, trackId?: string): string[] {
  const candidates: string[] = [];
  const pushUnique = (url?: string) => {
    const clean = url?.trim();
    if (clean && !candidates.includes(clean)) {
      candidates.push(clean);
    }
  };

  if (src) {
    pushUnique(upgradeThumbnailUrl(src, trackId));
    pushUnique(unwrapImageProxyUrl(src));
  } else if (trackId && YT_VIDEO_ID_RE.test(trackId)) {
    pushUnique(upgradeThumbnailUrl(undefined, trackId));
  }

  const ytId =
    (trackId && YT_VIDEO_ID_RE.test(trackId) ? trackId : null) ||
    extractYouTubeIdFromThumbnail(src);

  if (ytId) {
    pushUnique(`https://i.ytimg.com/vi/${ytId}/sddefault.jpg`);
    pushUnique(`https://i.ytimg.com/vi/${ytId}/hqdefault.jpg`);
    pushUnique(`https://i.ytimg.com/vi/${ytId}/mqdefault.jpg`);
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
}: ArtworkImageProps) {
  const fallbackYtKey =
    !src && trackId && YT_VIDEO_ID_RE.test(trackId) ? `yt_${trackId}` : '';

  const resolvedKey = useMemo(
    () => cacheKey || deriveArtworkCacheKey(src) || fallbackYtKey,
    [cacheKey, fallbackYtKey, src]
  );
  const candidates = useMemo(() => buildThumbnailCandidates(src, trackId), [src, trackId]);
  const [candidateIndex, setCandidateIndex] = useState(0);
  const [cachedSrc, setCachedSrc] = useState<string | null>(() =>
    resolvedKey ? getArtworkFromMemory(resolvedKey) : null
  );

  useEffect(() => {
    setCandidateIndex(0);
    if (!resolvedKey) {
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
  }, [resolvedKey, src, trackId]);

  const activeRemoteSrc = candidates[candidateIndex] || '';
  const displaySrc = cachedSrc || activeRemoteSrc;

  const advanceFallback = () => {
    if (cachedSrc) return;
    setCandidateIndex((prev) => prev + 1);
  };

  if (!displaySrc) {
    return (
      <div
        className={`${className} bg-zinc-900 border border-zinc-800 flex items-center justify-center shrink-0 overflow-hidden`}
        aria-label={alt}
      >
        <Disc3 className="w-1/2 h-1/2 text-zinc-500" strokeWidth={1.5} />
      </div>
    );
  }

  return (
    <img
      src={displaySrc}
      alt={alt}
      referrerPolicy="no-referrer"
      onError={advanceFallback}
      onLoad={(e) => {
        if (
          !cachedSrc &&
          activeRemoteSrc.includes('ytimg.com/vi/') &&
          e.currentTarget.naturalWidth === 120 &&
          e.currentTarget.naturalHeight === 90
        ) {
          advanceFallback();
        }
      }}
      className={`${className} object-cover bg-zinc-900 shrink-0 ${
        monochrome ? 'grayscale contrast-125' : ''
      }`}
    />
  );
}
