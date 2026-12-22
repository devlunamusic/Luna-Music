// Instant, offline-capable English-letter pronunciation (romanization) helper
// for Korean, Japanese (Hiragana/Katakana), Hindi (Devanagari), Sinhala, Tamil,
// Cyrillic, and Greek lyrics, plus lightweight per-track caching.

const NON_LATIN_RE =
  /[\u0370-\u03FF\u0400-\u04FF\u0590-\u05FF\u0600-\u06FF\u0900-\u097F\u0980-\u09FF\u0A80-\u0AFF\u0B80-\u0BFF\u0C00-\u0C7F\u0C80-\u0CFF\u0D00-\u0D7F\u0D80-\u0DFF\u0E00-\u0E7F\u1100-\u11FF\u3040-\u309F\u30A0-\u30FF\u3130-\u318F\u4E00-\u9FFF\uAC00-\uD7AF]/;

const CJK_IDEOGRAPH_RE = /[\u4E00-\u9FFF]/;

export function hasNonLatinScript(lines: string[]): boolean {
  for (let i = 0; i < lines.length; i++) {
    if (NON_LATIN_RE.test(lines[i])) return true;
  }
  return false;
}

export function hasCjkIdeographs(lines: string[]): boolean {
  for (let i = 0; i < lines.length; i++) {
    if (CJK_IDEOGRAPH_RE.test(lines[i])) return true;
  }
  return false;
}

// ---------- Korean (Hangul) ----------
const HANGUL_INITIALS = [
  'g', 'kk', 'n', 'd', 'tt', 'r', 'm', 'b', 'pp', 's', 'ss', '', 'j', 'jj', 'ch', 'k', 't', 'p', 'h',
];
const HANGUL_MEDIALS = [
  'a', 'ae', 'ya', 'yae', 'eo', 'e', 'yeo', 'ye', 'o', 'wa', 'wae', 'oe', 'yo', 'u', 'wo', 'we', 'wi', 'yu', 'eu', 'ui', 'i',
];
const HANGUL_FINALS = [
  '', 'k', 'k', 'k', 'n', 'n', 'n', 't', 'l', 'k', 'm', 'p', 'l', 'l', 'p', 'l', 'm', 'p', 'p', 't', 't', 'ng', 't', 't', 'k', 't', 'p', 't',
];
// Liaison onset when followed by silent ㅇ (initial index 11)
const HANGUL_LIAISON_ONSET = [
  '', 'g', 'kk', 'gs', 'n', 'nj', 'nh', 'd', 'r', 'g', 'm', 'b', 's', 't', 'p', 'h', 'm', 'b', 'ps', 's', 'ss', 'ng', 'j', 'ch', 'k', 't', 'p', 'h',
];

function romanizeHangulRun(run: string): string {
  const parts: Array<{ cho: number; jung: number; jong: number }> = [];
  for (const ch of run) {
    const code = ch.charCodeAt(0);
    if (code >= 0xac00 && code <= 0xd7a3) {
      const s = code - 0xac00;
      const cho = Math.floor(s / 588);
      const jung = Math.floor((s % 588) / 28);
      const jong = s % 28;
      parts.push({ cho, jung, jong });
    }
  }
  let out = '';
  for (let i = 0; i < parts.length; i++) {
    const cur = parts[i];
    const next = parts[i + 1];
    let cho = cur.cho;
    let jong = cur.jong;

    // Simple natural sound assimilation from previous final
    if (i > 0) {
      const prevJong = parts[i - 1].jong;
      if (prevJong !== 0 && cho === 11) {
        // Handled by liaison on previous syllable
        out += HANGUL_MEDIALS[cur.jung];
        if (jong !== 0 && !(next && next.cho === 11)) {
          out += HANGUL_FINALS[jong];
        } else if (jong !== 0 && next && next.cho === 11) {
          out += HANGUL_LIAISON_ONSET[jong];
        }
        continue;
      }
    }

    let choRom = HANGUL_INITIALS[cho];
    let jongRom = HANGUL_FINALS[jong];

    if (next) {
      if (jong !== 0 && next.cho === 11) {
        jongRom = HANGUL_LIAISON_ONSET[jong];
      } else if ((jong === 17 || jong === 26 || jong === 18) && (next.cho === 2 || next.cho === 6)) {
        // ㅂ/ㅍ before ㄴ/ㅁ → m
        jongRom = 'm';
      } else if ((jong === 1 || jong === 2 || jong === 24) && (next.cho === 2 || next.cho === 6)) {
        // ㄱ/ㄲ/ㅋ before ㄴ/ㅁ → ng
        jongRom = 'ng';
      } else if ((jong === 7 || jong === 19 || jong === 20 || jong === 22 || jong === 23 || jong === 25) && (next.cho === 2 || next.cho === 6)) {
        // ㄷ/ㅅ/ㅈ/ㅊ/ㅌ before ㄴ/ㅁ → n
        jongRom = 'n';
      } else if (jong === 8 && next.cho === 2) {
        // ㄹ + ㄴ → ll
        jongRom = 'l';
      } else if (jong === 4 && next.cho === 5) {
        // ㄴ + ㄹ → ll
        jongRom = 'l';
      }
    }
    if (i > 0 && parts[i - 1].jong === 8 && cho === 2) {
      choRom = 'l';
    }
    if (i > 0 && parts[i - 1].jong === 4 && cho === 5) {
      choRom = 'l';
    }

    out += choRom + HANGUL_MEDIALS[cur.jung] + jongRom;
  }
  return out;
}

// ---------- Japanese (Hiragana & Katakana) ----------
const KANA_DIGRAPHS: Record<string, string> = {
  きゃ: 'kya', きゅ: 'kyu', きょ: 'kyo',
  しゃ: 'sha', しゅ: 'shu', しょ: 'sho',
  ちゃ: 'cha', ちゅ: 'chu', ちょ: 'cho',
  にゃ: 'nya', にゅ: 'nyu', にょ: 'nyo',
  ひゃ: 'hya', ひゅ: 'hyu', ひょ: 'hyo',
  みゃ: 'mya', みゅ: 'myu', みょ: 'myo',
  りゃ: 'rya', りゅ: 'ryu', りょ: 'ryo',
  ぎゃ: 'gya', ぎゅ: 'gyu', ぎょ: 'gyo',
  じゃ: 'ja', じゅ: 'ju', じょ: 'jo',
  びゃ: 'bya', びゅ: 'byu', びょ: 'byo',
  ぴゃ: 'pya', ぴゅ: 'pyu', ぴょ: 'pyo',
  ふぁ: 'fa', ふぃ: 'fi', ふぇ: 'fe', ふぉ: 'fo',
  てぃ: 'ti', でぃ: 'di', うぃ: 'wi', うぇ: 'we', うぉ: 'wo',
  しぇ: 'she', じぇ: 'je', ちぇ: 'che',
};

const KANA_SINGLE: Record<string, string> = {
  あ: 'a', い: 'i', う: 'u', え: 'e', お: 'o',
  か: 'ka', き: 'ki', く: 'ku', け: 'ke', こ: 'ko',
  さ: 'sa', し: 'shi', す: 'su', せ: 'se', そ: 'so',
  た: 'ta', ち: 'chi', つ: 'tsu', て: 'te', と: 'to',
  な: 'na', に: 'ni', ぬ: 'nu', ね: 'ne', の: 'no',
  は: 'ha', ひ: 'hi', ふ: 'fu', へ: 'he', ほ: 'ho',
  ま: 'ma', み: 'mi', む: 'mu', め: 'me', も: 'mo',
  や: 'ya', ゆ: 'yu', よ: 'yo',
  ら: 'ra', り: 'ri', る: 'ru', れ: 're', ろ: 'ro',
  わ: 'wa', ゐ: 'wi', ゑ: 'we', を: 'o', ん: 'n',
  が: 'ga', ぎ: 'gi', ぐ: 'gu', げ: 'ge', ご: 'go',
  ざ: 'za', じ: 'ji', ず: 'zu', ぜ: 'ze', ぞ: 'zo',
  だ: 'da', ぢ: 'ji', づ: 'zu', で: 'de', ど: 'do',
  ば: 'ba', び: 'bi', ぶ: 'bu', べ: 'be', ぼ: 'bo',
  ぱ: 'pa', ぴ: 'pi', ぷ: 'pu', ぺ: 'pe', ぽ: 'po',
  ゔ: 'vu',
  ぁ: 'a', ぃ: 'i', ぅ: 'u', ぇ: 'e', ぉ: 'o',
  ゃ: 'ya', ゅ: 'yu', ょ: 'yo',
};

function toHiragana(ch: string): string {
  const c = ch.charCodeAt(0);
  if (c >= 0x30a1 && c <= 0x30f6) {
    return String.fromCharCode(c - 0x60);
  }
  return ch;
}

function romanizeKanaRun(run: string): string {
  const chars = Array.from(run).map(toHiragana);
  let out = '';
  let doubleNext = false;
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    if (ch === 'っ') {
      doubleNext = true;
      continue;
    }
    if (ch === 'ー') {
      const m = out.match(/[aeiou]$/);
      if (m) out += m[0];
      continue;
    }
    const pair = i + 1 < chars.length ? ch + chars[i + 1] : '';
    let syl = '';
    if (pair && KANA_DIGRAPHS[pair]) {
      syl = KANA_DIGRAPHS[pair];
      i++;
    } else if (KANA_SINGLE[ch]) {
      syl = KANA_SINGLE[ch];
    } else {
      syl = ch;
    }
    if (doubleNext && syl.length > 0 && /^[bcdfghjklmnpqrstvwxyz]/.test(syl)) {
      out += syl.startsWith('ch') ? 't' : syl[0];
    }
    doubleNext = false;
    out += syl;
  }
  return out;
}

// ---------- Hindi (Devanagari) ----------
const DEVA_VOWELS: Record<string, string> = {
  अ: 'a', आ: 'aa', इ: 'i', ई: 'ee', उ: 'u', ऊ: 'oo', ऋ: 'ri',
  ए: 'e', ऐ: 'ai', ओ: 'o', औ: 'au', ऑ: 'o',
};
const DEVA_MATRAS: Record<string, string> = {
  '\u093E': 'a', '\u093F': 'i', '\u0940': 'ee', '\u0941': 'u', '\u0942': 'oo',
  '\u0943': 'ri', '\u0945': 'e', '\u0947': 'e', '\u0948': 'ai',
  '\u0949': 'o', '\u094B': 'o', '\u094C': 'au',
};
const DEVA_CONSONANTS: Record<string, string> = {
  क: 'k', ख: 'kh', ग: 'g', घ: 'gh', ङ: 'ng',
  च: 'ch', छ: 'chh', ज: 'j', झ: 'jh', ञ: 'ny',
  ट: 't', ठ: 'th', ड: 'd', ढ: 'dh', ण: 'n',
  त: 't', थ: 'th', द: 'd', ध: 'dh', न: 'n',
  प: 'p', फ: 'ph', ब: 'b', भ: 'bh', म: 'm',
  य: 'y', र: 'r', ल: 'l', ळ: 'l', व: 'v',
  श: 'sh', ष: 'sh', स: 's', ह: 'h',
  क़: 'q', ख़: 'kh', ग़: 'gh', ज़: 'z', ड़: 'r', ढ़: 'rh', फ़: 'f',
};
const DEVA_NUKTA_MAP: Record<string, string> = {
  क: 'q', ख: 'kh', ग: 'gh', ज: 'z', ड: 'r', ढ: 'rh', फ: 'f',
};

function romanizeDevanagariWord(word: string): string {
  const chars = Array.from(word);
  const units: Array<{ text: string; isConsonant: boolean; hasInherentA: boolean }> = [];
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    if (DEVA_VOWELS[ch]) {
      units.push({ text: DEVA_VOWELS[ch], isConsonant: false, hasInherentA: false });
      continue;
    }
    if (DEVA_CONSONANTS[ch]) {
      let base = DEVA_CONSONANTS[ch];
      if (chars[i + 1] === '\u093C') {
        base = DEVA_NUKTA_MAP[ch] || base;
        i++;
      }
      const next = chars[i + 1];
      if (next === '\u094D') {
        units.push({ text: base, isConsonant: true, hasInherentA: false });
        i++;
      } else if (next && DEVA_MATRAS[next]) {
        units.push({ text: base + DEVA_MATRAS[next], isConsonant: true, hasInherentA: false });
        i++;
      } else {
        units.push({ text: base, isConsonant: true, hasInherentA: true });
      }
      continue;
    }
    if (ch === '\u0902' || ch === '\u0901') {
      units.push({ text: 'n', isConsonant: false, hasInherentA: false });
    } else if (ch === '\u0903') {
      units.push({ text: 'h', isConsonant: false, hasInherentA: false });
    } else if (ch !== '\u093C' && ch !== '\u094D' && ch !== '\u200D' && ch !== '\u200C') {
      units.push({ text: ch, isConsonant: false, hasInherentA: false });
    }
  }
  let out = '';
  for (let i = 0; i < units.length; i++) {
    const u = units[i];
    out += u.text;
    if (u.hasInherentA) {
      // Natural Hindi word-final schwa deletion when word has > 1 syllable
      const isLast = i === units.length - 1;
      const isBeforeFinalVowel =
        i < units.length - 1 && units[i + 1].isConsonant && !units[i + 1].hasInherentA;
      if (isLast && units.length > 1) continue;
      if (isBeforeFinalVowel && units.length >= 3 && i > 0 && !units[i - 1].hasInherentA) {
        continue;
      }
      out += 'a';
    }
  }
  return out;
}

// ---------- Sinhala ----------
const SINHALA_VOWELS: Record<string, string> = {
  අ: 'a', ආ: 'aa', ඇ: 'ae', ඈ: 'aee', ඉ: 'i', ඊ: 'ii', උ: 'u', ඌ: 'uu',
  ඍ: 'ri', එ: 'e', ඒ: 'ee', ඓ: 'ai', ඔ: 'o', ඕ: 'oo', ඖ: 'au',
};
const SINHALA_MATRAS: Record<string, string> = {
  '\u0DCF': 'aa', '\u0DD0': 'ae', '\u0DD1': 'aee', '\u0DD2': 'i', '\u0DD3': 'ii',
  '\u0DD4': 'u', '\u0DD6': 'uu', '\u0DD8': 'ri', '\u0DD9': 'e', '\u0DDA': 'ee',
  '\u0DDB': 'ai', '\u0DDC': 'o', '\u0DDD': 'oo', '\u0DDE': 'au',
};
const SINHALA_CONSONANTS: Record<string, string> = {
  ක: 'k', ඛ: 'kh', ග: 'g', ඝ: 'gh', ඞ: 'ng', ඟ: 'ng',
  ච: 'ch', ඡ: 'chh', ජ: 'j', ඣ: 'jh', ඤ: 'ny', ඥ: 'gn', ඦ: 'nj',
  ට: 't', ඨ: 'th', ඩ: 'd', ඪ: 'dh', ණ: 'n', ඳ: 'nd', ඬ: 'nd',
  ත: 'th', ථ: 'th', ද: 'd', ධ: 'dh', න: 'n',
  ප: 'p', ඵ: 'ph', බ: 'b', භ: 'bh', ම: 'm', ඹ: 'mb',
  ය: 'y', ර: 'r', ල: 'l', ව: 'v',
  ශ: 'sh', ෂ: 'sh', ස: 's', හ: 'h', ළ: 'l', ෆ: 'f',
};

function romanizeSinhalaWord(word: string): string {
  const chars = Array.from(word);
  let out = '';
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    if (SINHALA_VOWELS[ch]) {
      out += SINHALA_VOWELS[ch];
      continue;
    }
    if (SINHALA_CONSONANTS[ch]) {
      let base = SINHALA_CONSONANTS[ch];
      // Handle yansaya (්‍ය) and rakaransaya (්‍ර) joined via ZWJ
      if (chars[i + 1] === '\u0DCA' && chars[i + 2] === '\u200D' && (chars[i + 3] === 'ය' || chars[i + 3] === 'ර')) {
        base += chars[i + 3] === 'ය' ? 'y' : 'r';
        i += 3;
      }
      const next = chars[i + 1];
      if (next === '\u0DCA') {
        out += base;
        i++;
      } else if (next && SINHALA_MATRAS[next]) {
        out += base + SINHALA_MATRAS[next];
        i++;
      } else {
        out += base + 'a';
      }
      continue;
    }
    if (ch === '\u0D82') {
      out += 'ng';
    } else if (ch === '\u0D83') {
      out += 'h';
    } else if (ch !== '\u200D' && ch !== '\u200C' && ch !== '\u0DCA') {
      out += ch;
    }
  }
  return out;
}

// ---------- Tamil ----------
const TAMIL_VOWELS: Record<string, string> = {
  அ: 'a', ஆ: 'aa', இ: 'i', ஈ: 'ee', உ: 'u', ஊ: 'oo', எ: 'e', ஏ: 'ee', ஐ: 'ai', ஒ: 'o', ஓ: 'oo', ஔ: 'au',
};
const TAMIL_MATRAS: Record<string, string> = {
  '\u0BBE': 'aa', '\u0BBF': 'i', '\u0BC0': 'ee', '\u0BC1': 'u', '\u0BC2': 'oo',
  '\u0BC6': 'e', '\u0BC7': 'ee', '\u0BC8': 'ai', '\u0BCA': 'o', '\u0BCB': 'oo', '\u0BCC': 'au',
};
const TAMIL_CONSONANTS: Record<string, string> = {
  க: 'k', ங: 'ng', ச: 'ch', ஞ: 'ny', ட: 't', ண: 'n', த: 'th', ந: 'n', ப: 'p', ம: 'm',
  ய: 'y', ர: 'r', ல: 'l', வ: 'v', ழ: 'zh', ள: 'l', ற: 'r', ன: 'n', ஜ: 'j', ஷ: 'sh', ஸ: 's', ஹ: 'h',
};

function romanizeTamilWord(word: string): string {
  const chars = Array.from(word);
  let out = '';
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    if (TAMIL_VOWELS[ch]) {
      out += TAMIL_VOWELS[ch];
      continue;
    }
    if (TAMIL_CONSONANTS[ch]) {
      const base = TAMIL_CONSONANTS[ch];
      const next = chars[i + 1];
      if (next === '\u0BCD') {
        out += base;
        i++;
      } else if (next && TAMIL_MATRAS[next]) {
        out += base + TAMIL_MATRAS[next];
        i++;
      } else {
        out += base + 'a';
      }
      continue;
    }
    if (ch !== '\u0BCD') out += ch;
  }
  return out;
}

// ---------- Cyrillic & Greek ----------
const CYRILLIC_MAP: Record<string, string> = {
  а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'yo', ж: 'zh', з: 'z',
  и: 'i', й: 'y', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r',
  с: 's', т: 't', у: 'u', ф: 'f', х: 'kh', ц: 'ts', ч: 'ch', ш: 'sh', щ: 'shch',
  ъ: '', ы: 'y', ь: '', э: 'e', ю: 'yu', я: 'ya', і: 'i', ї: 'yi', є: 'ye', ґ: 'g',
};
const GREEK_MAP: Record<string, string> = {
  α: 'a', β: 'v', γ: 'g', δ: 'd', ε: 'e', ζ: 'z', η: 'i', θ: 'th', ι: 'i',
  κ: 'k', λ: 'l', μ: 'm', ν: 'n', ξ: 'x', ο: 'o', π: 'p', ρ: 'r', σ: 's', ς: 's',
  τ: 't', υ: 'y', φ: 'f', χ: 'ch', ψ: 'ps', ω: 'o',
  ά: 'a', έ: 'e', ή: 'i', ί: 'i', ό: 'o', ύ: 'y', ώ: 'o',
};

export function romanizeLineLocally(line: string): string {
  if (!line || !NON_LATIN_RE.test(line)) return line;

  return line.replace(
    /[\uAC00-\uD7AF]+|[\u3040-\u309F\u30A0-\u30FF\u30FC]+|[\u0900-\u097F\u200C\u200D]+|[\u0D80-\u0DFF\u200C\u200D]+|[\u0B80-\u0BFF]+|[\u0400-\u04FF]+|[\u0370-\u03FF]+/g,
    (seg) => {
      const code = seg.charCodeAt(0);
      if (code >= 0xac00 && code <= 0xd7af) return romanizeHangulRun(seg);
      if ((code >= 0x3040 && code <= 0x30ff) || code === 0x30fc) return romanizeKanaRun(seg);
      if (code >= 0x0900 && code <= 0x097f) return romanizeDevanagariWord(seg);
      if (code >= 0x0d80 && code <= 0x0dff) return romanizeSinhalaWord(seg);
      if (code >= 0x0b80 && code <= 0x0bff) return romanizeTamilWord(seg);
      if (code >= 0x0400 && code <= 0x04ff) {
        return Array.from(seg)
          .map((c) => {
            const lower = c.toLowerCase();
            const rep = CYRILLIC_MAP[lower];
            if (rep === undefined) return c;
            return c !== lower && rep ? rep[0].toUpperCase() + rep.slice(1) : rep;
          })
          .join('');
      }
      if (code >= 0x0370 && code <= 0x03ff) {
        return Array.from(seg)
          .map((c) => {
            const lower = c.toLowerCase();
            const rep = GREEK_MAP[lower];
            if (rep === undefined) return c;
            return c !== lower && rep ? rep[0].toUpperCase() + rep.slice(1) : rep;
          })
          .join('');
      }
      return seg;
    }
  );
}

// ---------- Local Cache (zero repeated data usage) ----------
const ROMANIZE_CACHE_KEY = 'luna_romanized_lyrics_v1';
const ROMANIZE_PREF_KEY = 'luna_lyrics_romanize_enabled_v1';
const MAX_CACHE_ENTRIES = 60;

interface RomanizeCacheEntry {
  sig: string;
  lines: string[];
  updatedAt: number;
}

export function hashLyricLines(lines: string[]): string {
  const joined = lines.join('\n');
  let h = 2166136261;
  for (let i = 0; i < joined.length; i++) {
    h ^= joined.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `${lines.length}:${(h >>> 0).toString(36)}`;
}

export function loadRomanizePreference(): boolean {
  try {
    return localStorage.getItem(ROMANIZE_PREF_KEY) === '1';
  } catch {
    return false;
  }
}

export function saveRomanizePreference(enabled: boolean): void {
  try {
    localStorage.setItem(ROMANIZE_PREF_KEY, enabled ? '1' : '0');
  } catch {
    // ignore storage quota errors
  }
}

export function getCachedRomanizedLines(trackId: string, sourceLines: string[]): string[] | null {
  if (!trackId || sourceLines.length === 0) return null;
  try {
    const raw = localStorage.getItem(ROMANIZE_CACHE_KEY);
    if (!raw) return null;
    const store = JSON.parse(raw) as Record<string, RomanizeCacheEntry>;
    const entry = store[trackId];
    if (!entry || !Array.isArray(entry.lines)) return null;
    if (entry.sig !== hashLyricLines(sourceLines) || entry.lines.length !== sourceLines.length) {
      return null;
    }
    return entry.lines;
  } catch {
    return null;
  }
}

export function saveCachedRomanizedLines(
  trackId: string,
  sourceLines: string[],
  romanizedLines: string[]
): void {
  if (!trackId || sourceLines.length === 0 || romanizedLines.length !== sourceLines.length) return;
  try {
    const raw = localStorage.getItem(ROMANIZE_CACHE_KEY);
    const store: Record<string, RomanizeCacheEntry> = raw ? JSON.parse(raw) : {};
    store[trackId] = {
      sig: hashLyricLines(sourceLines),
      lines: romanizedLines,
      updatedAt: Date.now(),
    };
    const keys = Object.keys(store);
    if (keys.length > MAX_CACHE_ENTRIES) {
      keys
        .sort((a, b) => (store[a].updatedAt || 0) - (store[b].updatedAt || 0))
        .slice(0, keys.length - MAX_CACHE_ENTRIES)
        .forEach((k) => delete store[k]);
    }
    localStorage.setItem(ROMANIZE_CACHE_KEY, JSON.stringify(store));
  } catch {
    // ignore storage quota errors
  }
}
