import { Fragment, type MouseEvent } from 'react';

interface ArtistSegment {
  type: 'artist' | 'sep';
  value: string;
}

const SINGLE_BAND_PATTERNS: RegExp[] = [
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
  /^dan\s+\+\s+shay$/i,
  /^crosby,\s*stills\s*&\s*nash$/i,
  /^foster\s+the\s+people$/i,
  /^of\s+monsters\s+and\s+men$/i,
];

const PROTECTED_ARTIST_NAMES: string[] = [
  'Tyler, The Creator',
  'Earth, Wind & Fire',
  'Peter, Paul and Mary',
  'Crosby, Stills & Nash',
  'Above & Beyond',
  'Simon & Garfunkel',
  'Hall & Oates',
  'Mumford & Sons',
  'Chase & Status',
  'Tegan & Sara',
  'Brooks & Dunn',
  'Angus & Julia Stone',
  'Hootie & the Blowfish',
  'Florence + the Machine',
  'Dan + Shay',
];

export function parseArtistSegments(rawArtist: string): ArtistSegment[] {
  const input = (rawArtist || '').trim();
  if (!input) return [];

  if (SINGLE_BAND_PATTERNS.some((re) => re.test(input))) {
    return [{ type: 'artist', value: input }];
  }

  // Temporarily mask known artist names containing commas or "&" before splitting
  const placeholders: Array<{ token: string; original: string }> = [];
  let working = input;
  for (let i = 0; i < PROTECTED_ARTIST_NAMES.length; i += 1) {
    const name = PROTECTED_ARTIST_NAMES[i];
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(escaped, 'gi');
    working = working.replace(re, (match) => {
      const token = `__LUNA_ARTIST_${placeholders.length}__`;
      placeholders.push({ token, original: match });
      return token;
    });
  }

  // Split common multi-artist separators while preserving display text
  const delimiterRe =
    /(\s*\(\s*(?:feat\.?|ft\.?|featuring|with)\s+|\s*,\s*|\s+(?:&|feat\.?|ft\.?|featuring|with|x|vs\.?)\s+|\s*\/\s*|\s*\))/gi;

  const rawTokens = working.split(delimiterRe).filter((t) => t.length > 0);
  const segments: ArtistSegment[] = [];

  for (const token of rawTokens) {
    if (
      /^\s*$/.test(token) ||
      delimiterRe.test(token) ||
      /^\)$/.test(token.trim())
    ) {
      delimiterRe.lastIndex = 0;
      segments.push({ type: 'sep', value: token });
      continue;
    }
    delimiterRe.lastIndex = 0;

    let cleaned = token.trim();
    if (!cleaned) continue;

    for (const p of placeholders) {
      if (cleaned.includes(p.token)) {
        cleaned = cleaned.replace(p.token, p.original);
      }
    }

    segments.push({ type: 'artist', value: cleaned });
  }

  if (segments.length === 0) {
    return [{ type: 'artist', value: input }];
  }
  return segments;
}

export function getPrimaryArtistName(rawArtist: string): string {
  const segs = parseArtistSegments(rawArtist);
  const first = segs.find((s) => s.type === 'artist');
  return first?.value || rawArtist.trim();
}

interface ArtistLinksProps {
  artist: string;
  onOpenArtist?: (artistName: string) => void;
  beforeOpenArtist?: () => void;
  className?: string;
  linkClassName?: string;
}

export function ArtistLinks({
  artist,
  onOpenArtist,
  beforeOpenArtist,
  className = '',
  linkClassName = 'hover:text-white hover:underline cursor-pointer transition-colors',
}: ArtistLinksProps) {
  const segments = parseArtistSegments(artist);

  const handleClick = (e: MouseEvent, name: string) => {
    e.stopPropagation();
    beforeOpenArtist?.();
    onOpenArtist?.(name);
  };

  return (
    <span className={className} onClick={(e) => e.stopPropagation()}>
      {segments.map((seg, idx) =>
        seg.type === 'sep' ? (
          <Fragment key={`sep-${idx}`}>{seg.value}</Fragment>
        ) : (
          <button
            key={`artist-${idx}-${seg.value}`}
            type="button"
            onClick={(e) => handleClick(e, seg.value)}
            title={`Open artist page for ${seg.value}`}
            aria-label={`Open artist ${seg.value}`}
            className={`inline text-left ${linkClassName}`}
          >
            {seg.value}
          </button>
        )
      )}
    </span>
  );
}
