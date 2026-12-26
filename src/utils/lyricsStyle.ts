import type { LyricsFontId, LyricsFontSizeId } from '../types/music';

export interface LyricsFontOption {
  id: LyricsFontId;
  label: string;
  fontFamily: string;
}

export interface LyricsFontSizeOption {
  id: LyricsFontSizeId;
  label: string;
  syncedClass: string;
  plainClass: string;
  emptyClass: string;
}

export const LYRICS_FONT_OPTIONS: readonly LyricsFontOption[] = [
  {
    id: 'outfit',
    label: 'Outfit',
    fontFamily: 'var(--font-display)',
  },
  {
    id: 'jakarta',
    label: 'Jakarta',
    fontFamily: 'var(--font-sans)',
  },
  {
    id: 'inter',
    label: 'Inter',
    fontFamily: '"Inter", ui-sans-serif, system-ui, sans-serif',
  },
  {
    id: 'serif',
    label: 'Serif',
    fontFamily: '"Lora", ui-serif, Georgia, Cambria, serif',
  },
  {
    id: 'mono',
    label: 'Mono',
    fontFamily: '"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace',
  },
] as const;

export const LYRICS_FONT_SIZE_OPTIONS: readonly LyricsFontSizeOption[] = [
  {
    id: 'small',
    label: 'Small',
    syncedClass: 'text-lg lg:text-[20px]',
    plainClass: 'text-lg lg:text-[20px]',
    emptyClass: 'text-base',
  },
  {
    id: 'medium',
    label: 'Medium',
    syncedClass: 'text-2xl lg:text-[28px]',
    plainClass: 'text-2xl lg:text-[26px]',
    emptyClass: 'text-xl',
  },
  {
    id: 'large',
    label: 'Large',
    syncedClass: 'text-[26px] lg:text-[32px]',
    plainClass: 'text-[26px] lg:text-[30px]',
    emptyClass: 'text-xl',
  },
  {
    id: 'xlarge',
    label: 'XL',
    syncedClass: 'text-[30px] lg:text-[36px]',
    plainClass: 'text-[28px] lg:text-[34px]',
    emptyClass: 'text-2xl',
  },
] as const;

export function getLyricsFontOption(id?: LyricsFontId): LyricsFontOption {
  return LYRICS_FONT_OPTIONS.find((opt) => opt.id === id) ?? LYRICS_FONT_OPTIONS[0];
}

export function getLyricsFontSizeOption(id?: LyricsFontSizeId): LyricsFontSizeOption {
  return LYRICS_FONT_SIZE_OPTIONS.find((opt) => opt.id === id) ?? LYRICS_FONT_SIZE_OPTIONS[1];
}
