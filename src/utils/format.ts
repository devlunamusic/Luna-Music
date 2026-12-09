export function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let idx = 0;
  let val = bytes;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  return `${val.toFixed(idx === 0 ? 0 : 1)} ${units[idx]}`;
}

export function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
  const total = Math.floor(seconds);
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

export function formatListeningTime(totalSeconds: number): string {
  if (!Number.isFinite(totalSeconds) || totalSeconds <= 0) return '0 Min';
  const hours = Math.floor(totalSeconds / 3600);
  const mins = Math.floor((totalSeconds % 3600) / 60);
  if (hours > 0) {
    return `${hours}H ${mins} Min`;
  }
  return `${Math.max(1, mins)} Min`;
}

export function formatRelativeTime(timestamp: number): string {
  if (!timestamp || timestamp <= 0) return '';
  const diffMs = Date.now() - timestamp;
  if (diffMs < 0) return 'Just now';
  const diffSec = Math.floor(diffMs / 1000);
  if (diffSec < 60) return 'Just now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHours = Math.floor(diffMin / 60);
  if (diffHours < 24) return `${diffHours} hours`;
  const diffDays = Math.floor(diffHours / 24);
  if (diffDays === 1) return 'Yesterday';
  if (diffDays < 7) return `${diffDays} days`;
  if (diffDays < 30) {
    const weeks = Math.floor(diffDays / 7);
    return `${weeks} ${weeks === 1 ? 'week' : 'weeks'}`;
  }
  const months = Math.floor(diffDays / 30);
  return `${months} ${months === 1 ? 'month' : 'months'}`;
}

/**
 * Unwraps Piped image proxy URLs such as:
 *   https://proxy.piped.private.coffee/<path>?host=yt3.googleusercontent.com
 * into the underlying CDN URL (https://yt3.googleusercontent.com/<path>) so
 * resizing parameters and direct browser/native fetches do not break.
 */
export function unwrapImageProxyUrl(rawUrl?: string): string {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  let url = rawUrl.trim();
  if (!url) return '';
  if (url.startsWith('//')) {
    url = `https:${url}`;
  }

  try {
    const parsed = new URL(url);
    const proxiedHost = parsed.searchParams.get('host')?.trim();
    if (proxiedHost && /^[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/.test(proxiedHost)) {
      const rest = new URLSearchParams(parsed.searchParams);
      rest.delete('host');
      const qs = rest.toString();
      return `https://${proxiedHost}${parsed.pathname}${qs ? `?${qs}` : ''}`;
    }
  } catch {
    // non-absolute or relative path — return as-is
  }

  return url;
}

export function extractYouTubeIdFromThumbnail(rawUrl?: string): string | null {
  if (!rawUrl) return null;
  const unwrapped = unwrapImageProxyUrl(rawUrl);
  const match = unwrapped.match(/ytimg\.com\/vi(?:_webp)?\/([a-zA-Z0-9_-]{11})\//);
  return match?.[1] || null;
}

export function upgradeThumbnailUrl(url?: string, fallbackVideoId?: string): string {
  const unwrapped = unwrapImageProxyUrl(url);
  if (!unwrapped) {
    if (fallbackVideoId && /^[a-zA-Z0-9_-]{11}$/.test(fallbackVideoId)) {
      return `https://i.ytimg.com/vi/${fallbackVideoId}/hqdefault.jpg`;
    }
    return '';
  }

  if (unwrapped.includes('googleusercontent.com') || unwrapped.includes('ggpht.com')) {
    const clean = unwrapped.replace(/=[^/?#]+$/, '');
    return `${clean}=w1080-h1080-l90-rj`;
  }

  if (unwrapped.includes('ytimg.com/vi_webp/')) {
    const id = extractYouTubeIdFromThumbnail(unwrapped);
    if (id) return `https://i.ytimg.com/vi/${id}/hqdefault.jpg`;
  }

  if (unwrapped.includes('ytimg.com/vi/')) {
    return unwrapped.replace(/\/(mqdefault|default)\.jpg/g, '/hqdefault.jpg');
  }

  return unwrapped;
}

export function upgradeAvatarUrl(url?: string): string {
  const unwrapped = unwrapImageProxyUrl(url);
  if (!unwrapped) return '';
  if (unwrapped.includes('googleusercontent.com') || unwrapped.includes('ggpht.com')) {
    const clean = unwrapped.replace(/=[^/?#]+$/, '');
    return `${clean}=s800-c-k-c0x00ffffff-no-rj`;
  }
  return unwrapped;
}

export function stripTopicSuffix(raw?: string | null): string {
  if (!raw || typeof raw !== 'string') return '';
  return raw.replace(/\s*[-–—]\s*Topic$/i, '').trim();
}

const SINGLE_ARTIST_NAME_PATTERNS: RegExp[] = [
  /^tyler,\s*the\s+creator$/i,
  /^above\s+&\s+beyond$/i,
  /^simon\s+&\s+garfunkel$/i,
  /^hall\s+&\s+oates$/i,
  /^mumford\s+&\s+sons$/i,
  /^earth,\s*wind\s*&\s*fire$/i,
  /^chase\s+&\s+status$/i,
  /^tegan\s+&\s+sara$/i,
  /^brooks\s+&\s+dunn$/i,
  /^angus\s+&\s+julia\s+stone$/i,
  /^hootie\s+&\s+the\s+blowfish$/i,
  /^peter,\s*paul\s+and\s+mary$/i,
  /^florence\s+\+\s+the\s+machine$/i,
];

export function cleanArtistLookupName(raw?: string | null): string {
  const stripped = stripTopicSuffix(raw);
  if (!stripped) return '';
  if (SINGLE_ARTIST_NAME_PATTERNS.some((re) => re.test(stripped))) {
    return stripped;
  }
  return (
    stripped
      .split(/[,&]/)[0]
      .replace(/\s+(feat\.|ft\.|featuring)\s+.*$/i, '')
      .trim() || stripped
  );
}
