import { invoke } from '@tauri-apps/api/core';
import type {
  AppSettings,
  ArtistDetails,
  LyricsCandidate,
  LyricsProviderId,
  Track,
  VaultStats,
} from '../types/music';
import { getArtistImage, getStreamAudioBlob } from './apiClient';

import {
  cleanArtistLookupName,
  stripTopicSuffix,
  unwrapImageProxyUrl,
  upgradeAvatarUrl,
  upgradeThumbnailUrl,
} from '../utils/format';

const DB_NAME = 'LunaMusicEncryptedVault';
const DB_VERSION = 1;
const STORE_KEYS = 'keys';
const STORE_VAULT = 'vault';
const MASTER_KEY_ID = 'aes256_gcm_master';
const ID_RE = /^[a-zA-Z0-9_-]{1,100}$/;

const ALL_LYRICS_PROVIDERS: LyricsProviderId[] = ['lrclib'];

const artworkDataUrlMemory = new Map<string, string>();
const artworkInFlight = new Map<string, Promise<string | null>>();

export function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

function assertValidId(id: string): string {
  if (!ID_RE.test(id)) {
    throw new Error('Invalid vault identifier');
  }
  return id;
}

function sanitizeKeyFragment(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 96);
}

function fnv1aHex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

export function deriveArtworkCacheKey(src?: string): string | null {
  if (!src) return null;
  const trimmed = src.trim();
  if (!trimmed || trimmed.startsWith('data:') || trimmed.startsWith('blob:') || trimmed.startsWith('/src/')) {
    return null;
  }
  const normalized = upgradeThumbnailUrl(trimmed) || trimmed;
  const ytMatch = normalized.match(/i\.ytimg\.com\/vi\/([a-zA-Z0-9_-]{11})\//);
  if (ytMatch?.[1]) {
    return `yt_${ytMatch[1]}`;
  }
  return `url_${fnv1aHex(normalized)}_${normalized.length}`;
}

export function deriveArtistCacheKey(cleanArtist: string): string | null {
  const norm = cleanArtist.trim().toLowerCase();
  if (!norm) return null;
  return `artist_v2_${fnv1aHex(norm)}`;
}

function openVaultDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_KEYS)) {
        db.createObjectStore(STORE_KEYS);
      }
      if (!db.objectStoreNames.contains(STORE_VAULT)) {
        db.createObjectStore(STORE_VAULT);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('Failed opening IndexedDB vault'));
  });
}

function idbGet<T>(db: IDBDatabase, store: string, key: string): Promise<T | undefined> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readonly');
    const req = tx.objectStore(store).get(key);
    req.onsuccess = () => resolve(req.result as T | undefined);
    req.onerror = () => reject(req.error);
  });
}

function idbPut(db: IDBDatabase, store: string, key: string, value: unknown): Promise<void> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readwrite');
    tx.objectStore(store).put(value, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

function idbDelete(db: IDBDatabase, store: string, key: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readwrite');
    tx.objectStore(store).delete(key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

function idbGetAllEntries(
  db: IDBDatabase,
  store: string
): Promise<Array<{ key: string; value: unknown }>> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readonly');
    const os = tx.objectStore(store);
    const out: Array<{ key: string; value: unknown }> = [];
    const req = os.openCursor();
    req.onsuccess = () => {
      const cursor = req.result;
      if (cursor) {
        out.push({ key: String(cursor.key), value: cursor.value });
        cursor.continue();
      } else {
        resolve(out);
      }
    };
    req.onerror = () => reject(req.error);
  });
}

async function getOrCreateWebCryptoKey(): Promise<CryptoKey> {
  const db = await openVaultDb();
  try {
    const existing = await idbGet<CryptoKey>(db, STORE_KEYS, MASTER_KEY_ID);
    if (existing) return existing;
    const generated = await crypto.subtle.generateKey(
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt']
    );
    await idbPut(db, STORE_KEYS, MASTER_KEY_ID, generated);
    return generated;
  } finally {
    db.close();
  }
}

interface EncryptedRecord {
  iv: Uint8Array;
  ciphertext: ArrayBuffer;
  mimeType?: string;
  updatedAt: number;
}

async function webEncryptBytes(
  aadLabel: string,
  plaintext: Uint8Array,
  mimeType?: string
): Promise<EncryptedRecord> {
  const key = await getOrCreateWebCryptoKey();
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const aad = new TextEncoder().encode(aadLabel);
  const plainCopy = new Uint8Array(plaintext);
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: aad },
    key,
    plainCopy
  );
  return { iv, ciphertext, mimeType, updatedAt: Date.now() };
}

async function webDecryptBytes(aadLabel: string, record: EncryptedRecord): Promise<Uint8Array> {
  const key = await getOrCreateWebCryptoKey();
  const aad = new TextEncoder().encode(aadLabel);
  const ivCopy = new Uint8Array(record.iv);
  const plainBuf = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: ivCopy, additionalData: aad },
    key,
    record.ciphertext
  );
  return new Uint8Array(plainBuf);
}

let effectiveOfflineState =
  typeof navigator !== 'undefined' ? navigator.onLine === false : false;
const offlineStateListeners = new Set<(offline: boolean) => void>();

export function setEffectiveOfflineState(offline: boolean): void {
  if (effectiveOfflineState === offline) return;
  effectiveOfflineState = offline;
  offlineStateListeners.forEach((listener) => {
    try {
      listener(offline);
    } catch {
      // ignore listener errors
    }
  });
}

export function isEffectiveOfflineState(): boolean {
  return effectiveOfflineState || (typeof navigator !== 'undefined' && navigator.onLine === false);
}

export function subscribeEffectiveOfflineState(
  listener: (offline: boolean) => void
): () => void {
  offlineStateListeners.add(listener);
  return () => {
    offlineStateListeners.delete(listener);
  };
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export function sniffAudioMime(bytes: Uint8Array, fallback = 'audio/mp4'): string {
  if (
    bytes.byteLength >= 12 &&
    bytes[4] === 0x66 &&
    bytes[5] === 0x74 &&
    bytes[6] === 0x79 &&
    bytes[7] === 0x70
  ) {
    return 'audio/mp4';
  }
  if (
    bytes.byteLength >= 4 &&
    bytes[0] === 0x1a &&
    bytes[1] === 0x45 &&
    bytes[2] === 0xdf &&
    bytes[3] === 0xa3
  ) {
    return 'audio/webm';
  }
  if (
    bytes.byteLength >= 4 &&
    bytes[0] === 0x4f &&
    bytes[1] === 0x67 &&
    bytes[2] === 0x67 &&
    bytes[3] === 0x53
  ) {
    return 'audio/ogg';
  }
  if (
    bytes.byteLength >= 2 &&
    bytes[0] === 0xff &&
    (bytes[1] & 0xf6) === 0xf0
  ) {
    return 'audio/aac';
  }
  if (
    (bytes.byteLength >= 3 && bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) ||
    (bytes.byteLength >= 2 && bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0)
  ) {
    return 'audio/mpeg';
  }
  if (
    bytes.byteLength >= 4 &&
    bytes[0] === 0x66 &&
    bytes[1] === 0x4c &&
    bytes[2] === 0x61 &&
    bytes[3] === 0x43
  ) {
    return 'audio/flac';
  }
  if (
    bytes.byteLength >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x41 &&
    bytes[10] === 0x56 &&
    bytes[11] === 0x45
  ) {
    return 'audio/wav';
  }
  return fallback || 'audio/mp4';
}

export function isValidAudioPayload(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 16384) return false;
  const sample = new TextDecoder().decode(bytes.subarray(0, 128)).trim().toLowerCase();
  if (
    sample.startsWith('<!doctype') ||
    sample.startsWith('<html') ||
    sample.startsWith('<?xml') ||
    sample.startsWith('{') ||
    sample.startsWith('{"error')
  ) {
    return false;
  }
  return true;
}

export function isValidM4aAudioPayload(bytes: Uint8Array): boolean {
  if (!isValidAudioPayload(bytes)) return false;
  return (
    bytes.byteLength >= 12 &&
    bytes[4] === 0x66 &&
    bytes[5] === 0x74 &&
    bytes[6] === 0x79 &&
    bytes[7] === 0x70
  );
}

export async function storeEncryptedAudio(
  trackId: string,
  audioBytes: Uint8Array,
  mimeType = 'audio/mp4'
): Promise<number> {
  const cleanId = assertValidId(trackId);
  const resolvedMime = sniffAudioMime(audioBytes, mimeType);
  if (isTauriRuntime()) {
    const b64 = bytesToBase64(audioBytes);
    return await invoke<number>('vault_store_audio', {
      trackId: cleanId,
      audioBase64: b64,
      mimeType: resolvedMime,
    });
  }

  const record = await webEncryptBytes(`track:${cleanId}`, audioBytes, resolvedMime);
  const db = await openVaultDb();
  try {
    await idbPut(db, STORE_VAULT, `track_${cleanId}`, record);
  } finally {
    db.close();
  }
  return record.iv.byteLength + record.ciphertext.byteLength;
}

export async function downloadAndCacheTrackAudio(
  trackId: string,
  preset: AppSettings['instancePreset'],
  audioQuality: AppSettings['audioQuality'],
  trackMeta?: { title?: string; artist?: string; isAudio?: boolean }
): Promise<{ ok: boolean; encryptedBytes?: number; mimeType?: string; provider?: string; error?: string }> {
  const cleanId = assertValidId(trackId);

  if (isTauriRuntime()) {
    try {
      const res = await invoke<{
        encrypted_bytes: number;
        mime_type: string;
        provider: string;
      }>('vault_download_liked_audio', {
        trackId: cleanId,
        preset,
        audioQuality,
        skipMirrors: false,
        title: trackMeta?.title || null,
        artist: trackMeta?.artist || null,
        isAudio: typeof trackMeta?.isAudio === 'boolean' ? trackMeta.isAudio : null,
      });
      return {
        ok: true,
        encryptedBytes: res.encrypted_bytes,
        mimeType: res.mime_type || 'audio/mp4',
        provider: res.provider,
      };
    } catch (nativeErr) {
      return {
        ok: false,
        error: nativeErr instanceof Error ? nativeErr.message : String(nativeErr),
      };
    }
  }

  // Web preview fallback via stream proxy
  const blobRes = await getStreamAudioBlob(cleanId, preset, false, audioQuality);
  if (!blobRes.ok || !blobRes.buffer) {
    return {
      ok: false,
      error: blobRes.error || 'Audio stream unavailable for offline download',
    };
  }
  const bytes = new Uint8Array(blobRes.buffer);
  if (!isValidAudioPayload(bytes)) {
    return {
      ok: false,
      error: 'Audio stream response was not a valid audio container',
    };
  }
  const resolvedMime = sniffAudioMime(bytes, blobRes.mimeType || 'audio/mp4');
  const encryptedBytes = await storeEncryptedAudio(cleanId, bytes, resolvedMime);
  return { ok: true, encryptedBytes, mimeType: resolvedMime, provider: 'stream_proxy' };
}

export async function readEncryptedAudio(
  trackId: string
): Promise<{ bytes: Uint8Array; mimeType: string } | null> {
  const cleanId = assertValidId(trackId);
  if (isTauriRuntime()) {
    try {
      const res = await invoke<{ base64: string; mime_type: string }>('vault_read_audio', {
        trackId: cleanId,
      });
      const bytes = base64ToBytes(res.base64);
      if (!isValidAudioPayload(bytes)) {
        return null;
      }
      const mimeType = sniffAudioMime(bytes, res.mime_type || 'audio/mp4');
      return { bytes, mimeType };
    } catch {
      return null;
    }
  }

  const db = await openVaultDb();
  try {
    const record = await idbGet<EncryptedRecord>(db, STORE_VAULT, `track_${cleanId}`);
    if (!record) return null;
    const bytes = await webDecryptBytes(`track:${cleanId}`, record);
    if (!isValidAudioPayload(bytes)) {
      return null;
    }
    const mimeType = sniffAudioMime(bytes, record.mimeType || 'audio/mp4');
    return { bytes, mimeType };
  } finally {
    db.close();
  }
}

export interface CachedAudioEntryInfo {
  encryptedBytes: number;
  mimeType: string;
  track?: Track;
  cachedAt?: number;
}

function parseCachedTrackPayload(raw: string): { track?: Track; cachedAt?: number } {
  try {
    const parsed = JSON.parse(raw) as Partial<Track> & { cachedAt?: number };
    if (!parsed || typeof parsed.id !== 'string' || typeof parsed.title !== 'string') {
      return {};
    }
    const track: Track = {
      id: parsed.id,
      title: parsed.title,
      artist: typeof parsed.artist === 'string' ? parsed.artist : 'Unknown Artist',
      ...(typeof parsed.album === 'string' && parsed.album ? { album: parsed.album } : {}),
      durationSeconds: Number(parsed.durationSeconds || 0),
      durationLabel: typeof parsed.durationLabel === 'string' ? parsed.durationLabel : '0:00',
      thumbnail: upgradeThumbnailUrl(typeof parsed.thumbnail === 'string' ? parsed.thumbnail : '', parsed.id),
      source: parsed.source === 'newpipe' ? 'newpipe' : 'ytmusic',
    };
    return {
      track,
      cachedAt: typeof parsed.cachedAt === 'number' ? parsed.cachedAt : undefined,
    };
  } catch {
    return {};
  }
}

export async function listCachedAudioTracks(): Promise<Map<string, CachedAudioEntryInfo>> {
  const map = new Map<string, CachedAudioEntryInfo>();
  if (isTauriRuntime()) {
    try {
      const list = await invoke<
        Array<{ track_id: string; encrypted_bytes: number; mime_type: string; track_json?: string | null }>
      >('vault_list_cached_tracks');
      for (const item of list) {
        const meta = item.track_json ? parseCachedTrackPayload(item.track_json) : {};
        map.set(item.track_id, {
          encryptedBytes: item.encrypted_bytes,
          mimeType: item.mime_type || 'audio/mp4',
          ...(meta.track ? { track: meta.track } : {}),
          ...(meta.cachedAt ? { cachedAt: meta.cachedAt } : {}),
        });
      }
    } catch {
      // ignore
    }
    return map;
  }

  const db = await openVaultDb();
  try {
    const entries = await idbGetAllEntries(db, STORE_VAULT);
    const metaById = new Map<string, { track?: Track; cachedAt?: number }>();
    for (const entry of entries) {
      if (entry.key.startsWith('meta_')) {
        const trackId = entry.key.slice('meta_'.length);
        const raw = entry.value as { track?: Track; cachedAt?: number } | undefined;
        if (raw?.track && typeof raw.track.id === 'string') {
          metaById.set(trackId, { track: raw.track, cachedAt: raw.cachedAt });
        }
      }
    }
    for (const entry of entries) {
      if (entry.key.startsWith('track_')) {
        const trackId = entry.key.slice('track_'.length);
        const rec = entry.value as EncryptedRecord | undefined;
        if (rec?.ciphertext) {
          const meta = metaById.get(trackId);
          map.set(trackId, {
            encryptedBytes: rec.ciphertext.byteLength + (rec.iv?.byteLength || 12),
            mimeType: rec.mimeType || 'audio/mp4',
            ...(meta?.track ? { track: meta.track } : {}),
            ...(meta?.cachedAt ? { cachedAt: meta.cachedAt } : {}),
          });
        }
      }
    }
  } finally {
    db.close();
  }
  return map;
}

export async function removeEncryptedAudio(trackId: string): Promise<void> {
  const cleanId = assertValidId(trackId);
  if (isTauriRuntime()) {
    await invoke('vault_remove_audio', { trackId: cleanId });
    return;
  }

  const db = await openVaultDb();
  try {
    await idbDelete(db, STORE_VAULT, `track_${cleanId}`);
    await idbDelete(db, STORE_VAULT, `meta_${cleanId}`);
  } finally {
    db.close();
  }
}

export async function removeTrackCacheAssets(
  track: Track,
  skipArtKeys?: Set<string>
): Promise<void> {
  const cleanId = assertValidId(track.id);
  const { keys } = getTrackArtworkCandidates(track);
  const artKeysToRemove = keys.filter((k) => !skipArtKeys?.has(k));

  for (const key of artKeysToRemove) {
    artworkDataUrlMemory.delete(key);
    artworkInFlight.delete(key);
  }

  if (isTauriRuntime()) {
    await invoke('vault_remove_track_assets', {
      trackId: cleanId,
      artKeys: artKeysToRemove,
    });
    return;
  }

  const db = await openVaultDb();
  try {
    await idbDelete(db, STORE_VAULT, `track_${cleanId}`);
    await idbDelete(db, STORE_VAULT, `meta_${cleanId}`);
    for (const key of artKeysToRemove) {
      await idbDelete(db, STORE_VAULT, `art_${key}`);
    }
    for (const prov of ALL_LYRICS_PROVIDERS) {
      await idbDelete(db, STORE_VAULT, `state_lyrics_v4_${prov}_${cleanId}`);
    }
  } finally {
    db.close();
  }
}

export async function removeTrackAudioOnly(trackId: string): Promise<void> {
  const cleanId = assertValidId(trackId);
  if (isTauriRuntime()) {
    try {
      await invoke('vault_remove_track_audio', { trackId: cleanId });
    } catch {
      await invoke('vault_remove_audio', { trackId: cleanId });
    }
    return;
  }
  const db = await openVaultDb();
  try {
    await idbDelete(db, STORE_VAULT, `track_${cleanId}`);
  } finally {
    db.close();
  }
}

export async function removeTrackArtworkOnly(
  track: Track,
  skipArtKeys?: Set<string>
): Promise<void> {
  const cleanId = assertValidId(track.id);
  const { keys } = getTrackArtworkCandidates(track);
  const artKeysToRemove = keys.filter((k) => !skipArtKeys?.has(k));

  for (const key of artKeysToRemove) {
    artworkDataUrlMemory.delete(key);
    artworkInFlight.delete(key);
  }

  if (isTauriRuntime()) {
    try {
      await invoke('vault_remove_track_artwork', {
        trackId: cleanId,
        artKeys: artKeysToRemove,
      });
    } catch {
      // ignore
    }
    return;
  }

  const db = await openVaultDb();
  try {
    for (const key of artKeysToRemove) {
      await idbDelete(db, STORE_VAULT, `art_${key}`);
    }
  } finally {
    db.close();
  }
}

export async function removeTrackArtistImageOnly(artistName: string): Promise<void> {
  const cleanArtist = cleanArtistLookupName(artistName);
  const rawKey = deriveArtistCacheKey(cleanArtist);
  if (!rawKey) return;
  const key = sanitizeKeyFragment(rawKey);
  artworkDataUrlMemory.delete(key);
  artworkInFlight.delete(key);

  if (isTauriRuntime()) {
    try {
      await invoke('vault_remove_artist_image', { cacheKey: key });
    } catch {
      // ignore
    }
    return;
  }

  const db = await openVaultDb();
  try {
    await idbDelete(db, STORE_VAULT, `artist_${key}`);
  } finally {
    db.close();
  }
}

export async function removeTrackLyricsOnly(trackId: string): Promise<void> {
  const cleanId = assertValidId(trackId);
  if (isTauriRuntime()) {
    try {
      await invoke('vault_remove_track_lyrics', { trackId: cleanId });
    } catch {
      // ignore
    }
  }
  const db = await openVaultDb();
  try {
    for (const prov of ALL_LYRICS_PROVIDERS) {
      await idbDelete(db, STORE_VAULT, `state_lyrics_v4_${prov}_${cleanId}`);
    }
  } finally {
    db.close();
  }
}

export function getArtworkFromMemory(cacheKey: string): string | null {
  return artworkDataUrlMemory.get(cacheKey) || null;
}

async function cropSourceToSquareDataUrl(
  input: Blob | string,
  onlyIfNonSquare = false
): Promise<string | null> {
  if (typeof document === 'undefined') return null;
  let objectUrl: string | null = null;
  try {
    const srcUrl =
      typeof input === 'string'
        ? input
        : ((objectUrl = URL.createObjectURL(input)), objectUrl);

    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Image decode error'));
      el.src = srcUrl;
    });

    const w = img.naturalWidth;
    const h = img.naturalHeight;
    if (w < 16 || h < 16) return null;
    if (onlyIfNonSquare && w === h) return null;

    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return null;
    ctx.drawImage(img, 0, 0, w, h);

    const imgData = ctx.getImageData(0, 0, w, h).data;
    const isDarkRow = (y: number): boolean => {
      const samples = Math.min(24, w);
      let nonBlack = 0;
      for (let i = 0; i < samples; i++) {
        const x = samples === 1 ? 0 : Math.floor((i * (w - 1)) / (samples - 1));
        const idx = (y * w + x) * 4;
        const maxCh = Math.max(imgData[idx], imgData[idx + 1], imgData[idx + 2]);
        if (maxCh > 24) {
          nonBlack += 1;
          if (nonBlack > 1) return false;
        }
      }
      return true;
    };

    const isDarkCol = (x: number, top: number, bottomExcl: number): boolean => {
      const ch = bottomExcl - top;
      if (ch <= 0) return false;
      const samples = Math.min(24, ch);
      let nonBlack = 0;
      for (let i = 0; i < samples; i++) {
        const y = samples === 1 ? top : top + Math.floor((i * (ch - 1)) / (samples - 1));
        const idx = (y * w + x) * 4;
        const maxCh = Math.max(imgData[idx], imgData[idx + 1], imgData[idx + 2]);
        if (maxCh > 24) {
          nonBlack += 1;
          if (nonBlack > 1) return false;
        }
      }
      return true;
    };

    let top = 0;
    let bottom = h;
    let left = 0;
    let right = w;

    const maxVTrim = Math.floor(h / 3);
    let scanTop = 0;
    while (scanTop < maxVTrim && isDarkRow(scanTop)) scanTop++;
    let scanBottom = h;
    while (
      scanBottom > h - maxVTrim &&
      scanBottom > scanTop + Math.floor(h / 3) &&
      isDarkRow(scanBottom - 1)
    ) {
      scanBottom--;
    }

    if (w !== h) {
      if (scanTop >= 4 || h - scanBottom >= 4) {
        top = scanTop;
        bottom = scanBottom;
      }
      const maxHTrim = Math.floor(w / 3);
      let scanLeft = 0;
      while (scanLeft < maxHTrim && isDarkCol(scanLeft, top, bottom)) scanLeft++;
      let scanRight = w;
      while (
        scanRight > w - maxHTrim &&
        scanRight > scanLeft + Math.floor(w / 3) &&
        isDarkCol(scanRight - 1, top, bottom)
      ) {
        scanRight--;
      }
      if (scanLeft >= 4 || w - scanRight >= 4) {
        left = scanLeft;
        right = scanRight;
      }
    } else {
      const bottomBar = h - scanBottom;
      const minBar = Math.max(8, Math.floor(h / 14));
      if (
        scanTop >= minBar &&
        bottomBar >= minBar &&
        Math.abs(scanTop - bottomBar) <= Math.floor(h / 10)
      ) {
        top = scanTop;
        bottom = scanBottom;
      }
    }

    const cw = right - left;
    const ch = bottom - top;
    if (cw < 16 || ch < 16) return null;
    if (cw === ch && left === 0 && top === 0 && cw === w && ch === h) {
      return null;
    }

    const side = Math.min(cw, ch);
    const cropX = left + Math.floor((cw - side) / 2);
    const cropY = top + Math.floor((ch - side) / 2);

    const outCanvas = document.createElement('canvas');
    outCanvas.width = side;
    outCanvas.height = side;
    const outCtx = outCanvas.getContext('2d');
    if (!outCtx) return null;
    outCtx.drawImage(canvas, cropX, cropY, side, side, 0, 0, side, side);
    return outCanvas.toDataURL('image/jpeg', 0.92);
  } catch {
    return null;
  } finally {
    if (objectUrl) {
      URL.revokeObjectURL(objectUrl);
    }
  }
}

export async function cacheArtworkUrl(
  cacheKeyRaw: string,
  url: string,
  forceRefresh = false
): Promise<string | null> {
  const cacheKey = sanitizeKeyFragment(cacheKeyRaw);
  const cleanUrl = unwrapImageProxyUrl(url);
  if (!cacheKey || !cleanUrl || cleanUrl.startsWith('data:') || cleanUrl.startsWith('blob:')) return null;
  if (!forceRefresh) {
    const mem = artworkDataUrlMemory.get(cacheKey);
    if (mem) return mem;
  } else {
    artworkDataUrlMemory.delete(cacheKey);
  }

  const existingPromise = artworkInFlight.get(cacheKey);
  if (existingPromise && !forceRefresh) return existingPromise;

  const isArtist = cacheKey.startsWith('artist_');
  const storePrefix = isArtist ? 'artist_' : 'art_';

  const task = (async () => {
    try {
      if (isTauriRuntime()) {
        const res = await invoke<{ base64: string; mime_type: string }>('vault_cache_artwork', {
          cacheKey,
          url: cleanUrl,
        });
        const dataUrl = `data:${res.mime_type || 'image/jpeg'};base64,${res.base64}`;
        artworkDataUrlMemory.set(cacheKey, dataUrl);
        return dataUrl;
      }

      const resp = await fetch(cleanUrl, { referrerPolicy: 'no-referrer' });
      if (!resp.ok) return null;
      const mimeType = resp.headers.get('content-type')?.split(';')[0]?.trim() || 'image/jpeg';
      if (!mimeType.startsWith('image/')) return null;
      const buf = new Uint8Array(await resp.arrayBuffer());
      if (buf.byteLength === 0) return null;

      let dataUrl: string | null = null;
      if (!isArtist) {
        dataUrl = await cropSourceToSquareDataUrl(new Blob([buf], { type: mimeType }));
      }
      if (!dataUrl) {
        const b64 = bytesToBase64(buf);
        dataUrl = `data:${mimeType};base64,${b64}`;
      }
      artworkDataUrlMemory.set(cacheKey, dataUrl);

      const db = await openVaultDb();
      try {
        await idbPut(db, STORE_VAULT, `${storePrefix}${cacheKey}`, { dataUrl, updatedAt: Date.now() });
      } finally {
        db.close();
      }
      return dataUrl;
    } catch {
      return null;
    } finally {
      artworkInFlight.delete(cacheKey);
    }
  })();

  artworkInFlight.set(cacheKey, task);
  return task;
}

export async function readCachedArtworkUrl(cacheKeyRaw: string): Promise<string | null> {
  const cacheKey = sanitizeKeyFragment(cacheKeyRaw);
  if (!cacheKey) return null;
  const mem = artworkDataUrlMemory.get(cacheKey);
  if (mem) return mem;

  if (isTauriRuntime()) {
    try {
      const res = await invoke<{ base64: string; mime_type: string } | null>('vault_read_artwork', {
        cacheKey,
      });
      if (!res?.base64) return null;
      const dataUrl = `data:${res.mime_type || 'image/jpeg'};base64,${res.base64}`;
      artworkDataUrlMemory.set(cacheKey, dataUrl);
      return dataUrl;
    } catch {
      return null;
    }
  }

  const isArtist = cacheKey.startsWith('artist_');
  const storePrefix = isArtist ? 'artist_' : 'art_';

  const db = await openVaultDb();
  try {
    let rec = await idbGet<{ dataUrl?: string }>(db, STORE_VAULT, `${storePrefix}${cacheKey}`);
    if (!rec?.dataUrl && isArtist) {
      rec = await idbGet<{ dataUrl?: string }>(db, STORE_VAULT, `art_${cacheKey}`);
    }
    if (rec?.dataUrl) {
      let finalUrl = rec.dataUrl;
      if (!isArtist) {
        const healed = await cropSourceToSquareDataUrl(rec.dataUrl, true);
        if (healed) {
          finalUrl = healed;
          await idbPut(db, STORE_VAULT, `${storePrefix}${cacheKey}`, {
            dataUrl: healed,
            updatedAt: Date.now(),
          });
        }
      }
      artworkDataUrlMemory.set(cacheKey, finalUrl);
      return finalUrl;
    }
    return null;
  } catch {
    return null;
  } finally {
    db.close();
  }
}

export async function saveCachedArtistImageUrl(
  cleanArtist: string,
  imageUrl: string,
  forceRefresh = false
): Promise<boolean> {
  const key = deriveArtistCacheKey(cleanArtist);
  if (!key || !imageUrl) return false;
  if (imageUrl.startsWith('data:')) {
    artworkDataUrlMemory.set(key, imageUrl);
    return true;
  }
  const saved = await cacheArtworkUrl(key, imageUrl, forceRefresh);
  return Boolean(saved);
}

export async function readCachedArtistImageUrl(cleanArtist: string): Promise<string | null> {
  const key = deriveArtistCacheKey(cleanArtist);
  if (!key) return null;
  return await readCachedArtworkUrl(key);
}

export async function fetchAndCacheArtistImage(
  cleanArtist: string,
  forceRefresh = false
): Promise<string | null> {
  const trimmed = cleanArtist.trim();
  const key = deriveArtistCacheKey(trimmed);
  if (!trimmed || !key) return null;

  if (!forceRefresh) {
    const mem = artworkDataUrlMemory.get(key);
    if (mem) return mem;
  } else {
    artworkDataUrlMemory.delete(key);
  }

  const existing = artworkInFlight.get(key);
  if (existing && !forceRefresh) return existing;

  if (!isTauriRuntime()) return null;

  const task = (async () => {
    try {
      const res = await invoke<{ base64: string; mime_type: string } | null>(
        'vault_fetch_artist_image',
        { artist: trimmed, cacheKey: key }
      );
      if (!res?.base64) return null;
      const dataUrl = `data:${res.mime_type || 'image/jpeg'};base64,${res.base64}`;
      artworkDataUrlMemory.set(key, dataUrl);
      return dataUrl;
    } catch {
      return null;
    } finally {
      artworkInFlight.delete(key);
    }
  })();

  artworkInFlight.set(key, task);
  return task;
}

export async function saveCachedTrackLyrics(
  trackId: string,
  provider: LyricsProviderId,
  candidate: LyricsCandidate
): Promise<void> {
  const cleanId = assertValidId(trackId);
  if (isTauriRuntime()) {
    await invoke('vault_save_lyrics', {
      trackId: cleanId,
      provider,
      payloadJson: JSON.stringify(candidate),
    });
  }
  await saveEncryptedState(`lyrics_v4_${provider}_${cleanId}`, candidate);
}

export async function loadCachedTrackLyrics(
  trackId: string,
  preferredProvider: LyricsProviderId
): Promise<{ candidate: LyricsCandidate; provider: LyricsProviderId } | null> {
  const cleanId = assertValidId(trackId);

  if (isTauriRuntime()) {
    try {
      const res = await invoke<{ provider: string; payload_json: string } | null>(
        'vault_load_lyrics',
        {
          trackId: cleanId,
          preferredProvider,
        }
      );
      if (res?.payload_json) {
        const parsed = JSON.parse(res.payload_json) as LyricsCandidate;
        if (parsed && (parsed.syncedLyrics || parsed.plainLyrics)) {
          const resolvedProvider = ALL_LYRICS_PROVIDERS.includes(
            res.provider as LyricsProviderId
          )
            ? (res.provider as LyricsProviderId)
            : preferredProvider;
          return { candidate: parsed, provider: resolvedProvider };
        }
      }
    } catch {
      // fall through to encrypted state slots
    }
  }

  const ordered: LyricsProviderId[] = [
    preferredProvider,
    ...ALL_LYRICS_PROVIDERS.filter((p) => p !== preferredProvider),
  ];

  for (const prov of ordered) {
    try {
      const cached = await loadEncryptedState<LyricsCandidate>(`lyrics_v4_${prov}_${cleanId}`);
      if (cached && (cached.syncedLyrics || cached.plainLyrics)) {
        return { candidate: cached, provider: prov };
      }
    } catch {
      // try next provider
    }
  }

  return null;
}

export async function saveTrackMetadataToCache(track: Track): Promise<void> {
  const cleanId = assertValidId(track.id);
  const cachedAt = Date.now();
  if (isTauriRuntime()) {
    await invoke('vault_save_track_meta', {
      trackId: cleanId,
      trackJson: JSON.stringify({ ...track, cachedAt }),
    });
    return;
  }

  const db = await openVaultDb();
  try {
    await idbPut(db, STORE_VAULT, `meta_${cleanId}`, { track, cachedAt });
  } finally {
    db.close();
  }
}

export async function saveEncryptedState<T>(slot: string, value: T): Promise<void> {
  const cleanSlot = assertValidId(slot);
  const jsonPayload = JSON.stringify(value);
  if (isTauriRuntime()) {
    await invoke('vault_save_state', { slot: cleanSlot, jsonPayload });
    return;
  }

  const encoded = new TextEncoder().encode(jsonPayload);
  const record = await webEncryptBytes(`state:${cleanSlot}`, encoded, 'application/json');
  const db = await openVaultDb();
  try {
    await idbPut(db, STORE_VAULT, `state_${cleanSlot}`, record);
  } finally {
    db.close();
  }
}

export async function loadEncryptedState<T>(slot: string): Promise<T | null> {
  const cleanSlot = assertValidId(slot);
  if (isTauriRuntime()) {
    const raw = await invoke<string | null>('vault_load_state', { slot: cleanSlot });
    if (!raw) return null;
    return JSON.parse(raw) as T;
  }

  const db = await openVaultDb();
  try {
    const record = await idbGet<EncryptedRecord>(db, STORE_VAULT, `state_${cleanSlot}`);
    if (!record) return null;
    const plain = await webDecryptBytes(`state:${cleanSlot}`, record);
    return JSON.parse(new TextDecoder().decode(plain)) as T;
  } catch {
    return null;
  } finally {
    db.close();
  }
}

export async function getVaultStats(): Promise<VaultStats> {
  if (isTauriRuntime()) {
    return await invoke<VaultStats>('vault_get_stats');
  }

  const db = await openVaultDb();
  try {
    const entries = await idbGetAllEntries(db, STORE_VAULT);
    let cachedTracks = 0;
    let cachedArtwork = 0;
    let cachedLyrics = 0;
    let audioBytes = 0;
    let cacheBytes = 0;
    let totalBytes = 0;
    for (const entry of entries) {
      const rec = entry.value as EncryptedRecord | { dataUrl?: string } | undefined;
      let entrySize = 0;
      if (rec && 'ciphertext' in rec && rec.ciphertext) {
        entrySize = rec.ciphertext.byteLength + (rec.iv?.byteLength || 12);
      } else if (rec && 'dataUrl' in rec && typeof rec.dataUrl === 'string') {
        entrySize = rec.dataUrl.length;
      }
      totalBytes += entrySize;
      if (entry.key.startsWith('track_')) {
        cachedTracks += 1;
        audioBytes += entrySize;
      } else {
        cacheBytes += entrySize;
        if (entry.key.startsWith('art_')) {
          cachedArtwork += 1;
        } else if (entry.key.startsWith('state_lyrics_')) {
          cachedLyrics += 1;
        }
      }
    }
    return {
      runtime: 'Browser WebCrypto Preview (Tauri Ready)',
      cipher: 'AES-256-GCM (96-bit CSPRNG IV + Track AAD)',
      key_storage: 'Non-extractable WebCrypto Key in IndexedDB',
      vault_path: 'IndexedDB://LunaMusicEncryptedVault',
      cached_tracks: cachedTracks,
      cached_artwork: cachedArtwork,
      cached_lyrics: cachedLyrics,
      audio_bytes: audioBytes,
      cache_bytes: cacheBytes,
      total_encrypted_bytes: totalBytes,
    };
  } finally {
    db.close();
  }
}

export async function purgeAllEncryptedCache(): Promise<void> {
  artworkDataUrlMemory.clear();
  if (isTauriRuntime()) {
    await invoke('vault_purge_all');
    return;
  }

  const db = await openVaultDb();
  try {
    const tx = db.transaction(STORE_VAULT, 'readwrite');
    tx.objectStore(STORE_VAULT).clear();
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

export async function verifyVaultRoundtrip(): Promise<{ ok: boolean; latencyMs: number }> {
  const start = performance.now();
  try {
    const probe = { verifiedAt: Date.now(), nonce: Math.random().toString(36).slice(2) };
    await saveEncryptedState('integrity_probe', probe);
    const loaded = await loadEncryptedState<typeof probe>('integrity_probe');
    const ok = Boolean(loaded && loaded.nonce === probe.nonce);
    return { ok, latencyMs: Math.round(performance.now() - start) };
  } catch {
    return { ok: false, latencyMs: Math.round(performance.now() - start) };
  }
}

export async function fetchYouTubePlaylistNative(
  playlistId: string,
  customProxyUrl?: string
): Promise<{
  id: string;
  title: string;
  subtitle: string;
  thumbnail: string;
  tracks: Track[];
} | null> {
  if (!isTauriRuntime()) return null;
  try {
    const res = await invoke<{
      id: string;
      title: string;
      subtitle: string;
      thumbnail: string;
      tracks: Array<{
        id: string;
        title: string;
        artist: string;
        album?: string | null;
        duration_seconds: number;
        duration_label: string;
        thumbnail: string;
        source: string;
        is_audio?: boolean | null;
      }>;
    }>('vault_fetch_youtube_playlist', {
      playlistId,
      customProxyUrl: customProxyUrl || null,
    });

    if (!res || !Array.isArray(res.tracks) || res.tracks.length === 0) {
      return null;
    }

    const tracks: Track[] = res.tracks.map((t) => ({
      id: t.id,
      title: t.title || 'Untitled Track',
      artist: stripTopicSuffix(t.artist) || 'Unknown Artist',
      ...(t.album ? { album: t.album } : {}),
      durationSeconds: Number(t.duration_seconds || 0),
      durationLabel: t.duration_label || '0:00',
      thumbnail: upgradeThumbnailUrl(t.thumbnail, t.id),
      source: t.source === 'newpipe' ? 'newpipe' : 'ytmusic',
      ...(typeof t.is_audio === 'boolean' ? { isAudio: t.is_audio } : {}),
    }));

    return {
      id: res.id || playlistId,
      title: res.title || 'YouTube Playlist',
      subtitle: res.subtitle || 'Imported from YouTube',
      thumbnail: upgradeThumbnailUrl(res.thumbnail) || tracks[0]?.thumbnail || '',
      tracks,
    };
  } catch {
    return null;
  }
}

export async function fetchQueueSuggestionsNative(
  track: Track,
  customProxyUrl?: string
): Promise<Track[]> {
  if (!isTauriRuntime()) return [];
  try {
    const res = await invoke<
      Array<{
        id: string;
        title: string;
        artist: string;
        album?: string | null;
        duration_seconds: number;
        duration_label: string;
        thumbnail: string;
        source: string;
        is_audio?: boolean | null;
      }>
    >('vault_fetch_queue_suggestions', {
      videoId: track.id,
      title: track.title || null,
      artist: track.artist || null,
      customProxyUrl: customProxyUrl || null,
    });

    if (!Array.isArray(res) || res.length === 0) return [];
    return res
      .filter((t) => t.id && t.id !== track.id)
      .map((t) => ({
        id: t.id,
        title: t.title || 'Untitled Track',
        artist: stripTopicSuffix(t.artist) || 'Unknown Artist',
        ...(t.album ? { album: t.album } : {}),
        durationSeconds: Number(t.duration_seconds || 0),
        durationLabel: t.duration_label || '0:00',
        thumbnail: upgradeThumbnailUrl(t.thumbnail, t.id),
        source: t.source === 'newpipe' ? 'newpipe' : 'ytmusic',
        ...(typeof t.is_audio === 'boolean' ? { isAudio: t.is_audio } : {}),
      }));
  } catch {
    return [];
  }
}

export async function fetchHomeFeedNative(
  batch: number = 1,
  preset: string = 'auto',
  customProxyUrl?: string,
  forceRefresh: boolean = false
): Promise<{
  tracks: Track[];
  playlists: Array<{ id: string; title: string; subtitle: string; thumbnail: string }>;
  playlistRows: Array<{
    id: string;
    title: string;
    items: Array<{ id: string; title: string; subtitle: string; thumbnail: string }>;
  }>;
  hasMore: boolean;
  source: string;
} | null> {
  if (!isTauriRuntime()) return null;
  try {
    const res = await invoke<{
      tracks: Array<{
        id: string;
        title: string;
        artist: string;
        album?: string | null;
        duration_seconds: number;
        duration_label: string;
        thumbnail: string;
        source: string;
        is_audio?: boolean | null;
      }>;
      playlists: Array<{ id: string; title: string; subtitle: string; thumbnail: string }>;
      playlist_rows: Array<{
        id: string;
        title: string;
        items: Array<{ id: string; title: string; subtitle: string; thumbnail: string }>;
      }>;
      has_more: boolean;
      source: string;
    }>('vault_fetch_home_feed', {
      batch,
      preset,
      customProxyUrl: customProxyUrl || null,
      forceRefresh,
    });

    if (!res) return null;
    const tracks: Track[] = (res.tracks || []).map((t) => ({
      id: t.id,
      title: t.title || 'Untitled Track',
      artist: stripTopicSuffix(t.artist) || 'Unknown Artist',
      ...(t.album ? { album: t.album } : {}),
      durationSeconds: Number(t.duration_seconds || 0),
      durationLabel: t.duration_label || '0:00',
      thumbnail: upgradeThumbnailUrl(t.thumbnail, t.id),
      source: t.source === 'newpipe' ? 'newpipe' : 'ytmusic',
      ...(typeof t.is_audio === 'boolean' ? { isAudio: t.is_audio } : {}),
    }));
    const playlistRows = (res.playlist_rows || []).map((row) => ({
      id: row.id,
      title: row.title,
      items: (row.items || []).map((p) => ({
        ...p,
        thumbnail: upgradeThumbnailUrl(p.thumbnail),
      })),
    }));
    const playlists = (res.playlists || []).map((p) => ({
      ...p,
      thumbnail: upgradeThumbnailUrl(p.thumbnail),
    }));

    if (tracks.length === 0 && playlistRows.length === 0 && playlists.length === 0) {
      return null;
    }

    return {
      tracks,
      playlists: playlists.length > 0 ? playlists : playlistRows.flatMap((r) => r.items),
      playlistRows,
      hasMore: Boolean(res.has_more),
      source: res.source || 'ytmusic_native',
    };
  } catch {
    return null;
  }
}

export async function fetchSearchNative(
  query: string,
  filter: string = 'all',
  customProxyUrl?: string
): Promise<{
  tracks: Track[];
  playlists: Array<{ id: string; title: string; subtitle: string; thumbnail: string }>;
  artists: Array<{ id: string; name: string; thumbnail: string; subscriberText?: string }>;
} | null> {
  if (!isTauriRuntime()) return null;
  try {
    const res = await invoke<{
      tracks: Array<{
        id: string;
        title: string;
        artist: string;
        album?: string | null;
        duration_seconds: number;
        duration_label: string;
        thumbnail: string;
        source: string;
        is_audio?: boolean | null;
      }>;
      playlists: Array<{ id: string; title: string; subtitle: string; thumbnail: string }>;
      artists: Array<{
        id: string;
        name: string;
        thumbnail: string;
        subscriber_text?: string | null;
      }>;
    }>('vault_fetch_search', {
      query,
      filter,
      customProxyUrl: customProxyUrl || null,
    });

    if (!res) return null;
    const tracks: Track[] = (res.tracks || []).map((t) => ({
      id: t.id,
      title: t.title || 'Untitled Track',
      artist: stripTopicSuffix(t.artist) || 'Unknown Artist',
      ...(t.album ? { album: t.album } : {}),
      durationSeconds: Number(t.duration_seconds || 0),
      durationLabel: t.duration_label || '0:00',
      thumbnail: upgradeThumbnailUrl(t.thumbnail, t.id),
      source: t.source === 'newpipe' ? 'newpipe' : 'ytmusic',
      ...(typeof t.is_audio === 'boolean' ? { isAudio: t.is_audio } : {}),
    }));
    const playlists = (res.playlists || []).map((p) => ({
      ...p,
      thumbnail: upgradeThumbnailUrl(p.thumbnail),
    }));
    const artists = (res.artists || []).map((a) => ({
      id: a.id,
      name: stripTopicSuffix(a.name) || a.name,
      thumbnail: upgradeThumbnailUrl(a.thumbnail),
      ...(a.subscriber_text ? { subscriberText: a.subscriber_text } : {}),
    }));

    if (tracks.length === 0 && playlists.length === 0 && artists.length === 0) {
      return null;
    }

    return { tracks, playlists, artists };
  } catch {
    return null;
  }
}

export async function fetchArtistDetailsNative(
  params: { id?: string; name?: string },
  customProxyUrl?: string
): Promise<ArtistDetails | null> {
  if (!isTauriRuntime()) return null;
  try {
    const res = await invoke<{
      id: string;
      name: string;
      thumbnail: string;
      banner_url: string;
      description: string;
      subscriber_text: string;
      top_tracks: Array<{
        id: string;
        title: string;
        artist: string;
        album?: string | null;
        duration_seconds: number;
        duration_label: string;
        thumbnail: string;
        source: string;
        is_audio?: boolean | null;
      }>;
      albums: Array<{ id: string; title: string; subtitle: string; thumbnail: string }>;
      playlists: Array<{ id: string; title: string; subtitle: string; thumbnail: string }>;
      related_artists: Array<{
        id: string;
        name: string;
        thumbnail: string;
        subscriber_text?: string | null;
      }>;
      source: string;
    }>('vault_fetch_artist_details', {
      id: params.id || null,
      name: params.name || null,
      customProxyUrl: customProxyUrl || null,
    });

    if (!res) return null;

    const topTracks: Track[] = (res.top_tracks || []).map((t) => ({
      id: t.id,
      title: t.title || 'Untitled Track',
      artist: stripTopicSuffix(t.artist) || 'Unknown Artist',
      ...(t.album ? { album: t.album } : {}),
      durationSeconds: Number(t.duration_seconds || 0),
      durationLabel: t.duration_label || '0:00',
      thumbnail: upgradeThumbnailUrl(t.thumbnail, t.id),
      source: t.source === 'newpipe' ? 'newpipe' : 'ytmusic',
      ...(typeof t.is_audio === 'boolean' ? { isAudio: t.is_audio } : {}),
    }));

    const albums = (res.albums || []).map((al) => ({
      ...al,
      thumbnail: upgradeThumbnailUrl(al.thumbnail),
    }));

    const playlists = (res.playlists || []).map((pl) => ({
      ...pl,
      thumbnail: upgradeThumbnailUrl(pl.thumbnail),
    }));

    const relatedArtists = (res.related_artists || []).map((ra) => ({
      id: ra.id,
      name: stripTopicSuffix(ra.name) || ra.name,
      thumbnail: upgradeAvatarUrl(ra.thumbnail),
      ...(ra.subscriber_text ? { subscriberText: ra.subscriber_text } : {}),
    }));

    const cleanName = stripTopicSuffix(res.name) || res.name || 'Artist';
    const thumb = upgradeAvatarUrl(res.thumbnail || '') || topTracks[0]?.thumbnail || '';
    const banner = upgradeThumbnailUrl(res.banner_url || '') || thumb;

    return {
      id: res.id || params.id || cleanName,
      name: cleanName,
      thumbnail: thumb,
      bannerUrl: banner,
      description: res.description || '',
      subscriberText: res.subscriber_text || '',
      topTracks,
      albums,
      playlists,
      relatedArtists,
      source: res.source || 'ytmusic',
    };
  } catch {
    return null;
  }
}

export interface TrackAssetCacheFlags {
  hasAudio: boolean;
  hasArtwork: boolean;
  hasArtistImage: boolean;
  hasLyrics: boolean;
}

export function getTrackArtworkCandidates(track: Track): {
  primaryUrl: string;
  keys: string[];
  primaryKey: string | null;
} {
  const primaryUrl = upgradeThumbnailUrl(track.thumbnail, track.id) || track.thumbnail || '';
  const rawKeys = [
    deriveArtworkCacheKey(track.thumbnail),
    deriveArtworkCacheKey(primaryUrl),
    /^[a-zA-Z0-9_-]{11}$/.test(track.id) ? `yt_${track.id}` : null,
  ];
  const keys: string[] = [];
  for (const raw of rawKeys) {
    if (!raw) continue;
    const clean = sanitizeKeyFragment(raw);
    if (clean && !keys.includes(clean)) {
      keys.push(clean);
    }
  }
  return {
    primaryUrl,
    keys,
    primaryKey: keys[0] || null,
  };
}

export async function cacheTrackArtwork(track: Track): Promise<boolean> {
  const { primaryUrl, keys, primaryKey } = getTrackArtworkCandidates(track);
  if (!primaryKey) return false;

  for (const key of keys) {
    if (getArtworkFromMemory(key) || (await readCachedArtworkUrl(key))) {
      return true;
    }
  }

  const urlsToTry: string[] = [];
  const ytThumbMatch = primaryUrl.match(/ytimg\.com\/vi\/([a-zA-Z0-9_-]{11})\//);
  const ytId = ytThumbMatch?.[1] || (/^[a-zA-Z0-9_-]{11}$/.test(track.id) ? track.id : '');

  // If primaryUrl is a non-ytimg HD square (e.g. googleusercontent w1080-h1080), keep it first
  if (
    primaryUrl &&
    !ytThumbMatch &&
    !primaryUrl.startsWith('data:') &&
    !primaryUrl.startsWith('blob:') &&
    !primaryUrl.startsWith('/src/')
  ) {
    urlsToTry.push(primaryUrl);
  }
  if (ytId) {
    for (const ytUrl of [
      `https://i.ytimg.com/vi/${ytId}/maxresdefault.jpg`,
      `https://i.ytimg.com/vi/${ytId}/sddefault.jpg`,
      `https://i.ytimg.com/vi/${ytId}/hqdefault.jpg`,
      `https://i.ytimg.com/vi/${ytId}/mqdefault.jpg`,
    ]) {
      if (!urlsToTry.includes(ytUrl)) {
        urlsToTry.push(ytUrl);
      }
    }
  }
  if (
    primaryUrl &&
    !primaryUrl.startsWith('data:') &&
    !primaryUrl.startsWith('blob:') &&
    !primaryUrl.startsWith('/src/') &&
    !urlsToTry.includes(primaryUrl)
  ) {
    urlsToTry.push(primaryUrl);
  }

  for (const url of urlsToTry) {
    const cached = await cacheArtworkUrl(primaryKey, url);
    if (cached) {
      return true;
    }
  }
  return false;
}

export async function cacheTrackArtistImage(
  track: Track
): Promise<boolean> {
  const cleanArtist = cleanArtistLookupName(track.artist);
  if (!cleanArtist || /^(unknown artist|various artists|artist)$/i.test(cleanArtist)) {
    return false;
  }
  const key = deriveArtistCacheKey(cleanArtist);
  if (!key) return false;

  if (getArtworkFromMemory(key) || (await readCachedArtworkUrl(key))) {
    return true;
  }

  const res = await getArtistImage(cleanArtist);
  if (!res.url || res.authoritative === false) {
    return false;
  }

  return await saveCachedArtistImageUrl(cleanArtist, res.url);
}

export async function getCachedAssetsForTracks(
  tracks: Track[]
): Promise<Map<string, TrackAssetCacheFlags>> {
  const result = new Map<string, TrackAssetCacheFlags>();
  if (tracks.length === 0) return result;

  if (!isTauriRuntime()) {
    const db = await openVaultDb();
    try {
      const entries = await idbGetAllEntries(db, STORE_VAULT);
      const audioIds = new Set<string>();
      const artKeys = new Set<string>();
      const artistKeys = new Set<string>();
      const lyricsIds = new Set<string>();

      for (const entry of entries) {
        if (entry.key.startsWith('track_')) {
          const rec = entry.value as EncryptedRecord | undefined;
          if (rec?.ciphertext) {
            audioIds.add(entry.key.slice('track_'.length));
          }
        } else if (entry.key.startsWith('art_')) {
          const rec = entry.value as { dataUrl?: string } | undefined;
          if (rec?.dataUrl) {
            artKeys.add(entry.key.slice('art_'.length));
          }
        } else if (entry.key.startsWith('artist_')) {
          const rec = entry.value as { dataUrl?: string } | undefined;
          if (rec?.dataUrl) {
            artistKeys.add(entry.key.slice('artist_'.length));
          }
        } else if (entry.key.startsWith('state_lyrics_v4_')) {
          const rec = entry.value as EncryptedRecord | undefined;
          if (rec?.ciphertext) {
            for (const prov of ALL_LYRICS_PROVIDERS) {
              const prefix = `state_lyrics_v4_${prov}_`;
              if (entry.key.startsWith(prefix)) {
                lyricsIds.add(entry.key.slice(prefix.length));
                break;
              }
            }
          }
        }
      }

      for (const track of tracks) {
        const { keys } = getTrackArtworkCandidates(track);
        const hasArtwork = keys.some(
          (k) => artKeys.has(k) || Boolean(artworkDataUrlMemory.get(k))
        );
        const cleanArtist = cleanArtistLookupName(track.artist);
        const artistKey = deriveArtistCacheKey(cleanArtist);
        const hasArtistImage = Boolean(
          artistKey && (artistKeys.has(artistKey) || artworkDataUrlMemory.get(artistKey))
        );
        result.set(track.id, {
          hasAudio: audioIds.has(track.id),
          hasArtwork,
          hasArtistImage,
          hasLyrics: lyricsIds.has(track.id),
        });
      }
      return result;
    } finally {
      db.close();
    }
  }

  const audioMap = await listCachedAudioTracks();
  const artistCheckCache = new Map<string, boolean>();
  const batchSize = 10;
  for (let i = 0; i < tracks.length; i += batchSize) {
    const slice = tracks.slice(i, i + batchSize);
    await Promise.all(
      slice.map(async (track) => {
        const hasAudio = audioMap.has(track.id);
        const { keys } = getTrackArtworkCandidates(track);
        let hasArtwork = keys.some((k) => Boolean(getArtworkFromMemory(k)));
        if (!hasArtwork) {
          for (const key of keys) {
            if (await readCachedArtworkUrl(key)) {
              hasArtwork = true;
              break;
            }
          }
        }
        const cleanArtist = cleanArtistLookupName(track.artist);
        const artistKey = deriveArtistCacheKey(cleanArtist);
        let hasArtistImage = false;
        if (artistKey) {
          if (artistCheckCache.has(artistKey)) {
            hasArtistImage = Boolean(artistCheckCache.get(artistKey));
          } else {
            hasArtistImage = Boolean(
              getArtworkFromMemory(artistKey) || (await readCachedArtworkUrl(artistKey))
            );
            artistCheckCache.set(artistKey, hasArtistImage);
          }
        }
        const hasLyrics = Boolean(await loadCachedTrackLyrics(track.id, 'lrclib'));
        result.set(track.id, { hasAudio, hasArtwork, hasArtistImage, hasLyrics });
      })
    );
  }

  return result;
}

let lastNativeStreamError: string | null = null;

export function getLastNativeStreamError(): string | null {
  return lastNativeStreamError;
}

export async function openNativeOfflineStream(
  trackId: string
): Promise<{
  playbackMode: 'direct';
  streamProxyUrl: string;
  mimeType: string;
  durationSeconds: number;
  provider: string;
} | null> {
  if (!isTauriRuntime()) return null;
  const cleanId = assertValidId(trackId);
  try {
    const res = await invoke<{
      playback_mode: string;
      stream_url: string | null;
      mime_type: string;
      duration_seconds: number;
      provider: string;
    } | null>('vault_open_offline_stream', {
      trackId: cleanId,
    });
    if (res?.playback_mode === 'direct' && res.stream_url) {
      return {
        playbackMode: 'direct',
        streamProxyUrl: res.stream_url,
        mimeType: res.mime_type || 'audio/mp4',
        durationSeconds: Number(res.duration_seconds || 0),
        provider: res.provider || 'offline_vault',
      };
    }
    return null;
  } catch {
    return null;
  }
}

export async function prewarmNativeStream(
  trackId: string,
  preset: AppSettings['instancePreset'] = 'auto',
  audioQuality: AppSettings['audioQuality'] = 'balanced',
  trackMeta?: { title?: string; artist?: string; isAudio?: boolean }
): Promise<void> {
  if (!isTauriRuntime()) return;
  try {
    const cleanId = assertValidId(trackId);
    await invoke('vault_prewarm_stream', {
      trackId: cleanId,
      preset,
      audioQuality,
      title: trackMeta?.title || null,
      artist: trackMeta?.artist || null,
      isAudio: typeof trackMeta?.isAudio === 'boolean' ? trackMeta.isAudio : null,
    });
  } catch {
    // ignore background prewarm failure
  }
}

export async function resolveNativeStreamInfo(
  trackId: string,
  preset: AppSettings['instancePreset'] = 'auto',
  audioQuality: AppSettings['audioQuality'] = 'balanced',
  forceFallback = false,
  trackMeta?: { title?: string; artist?: string; isAudio?: boolean }
): Promise<{
  playbackMode: 'direct' | 'embed';
  streamProxyUrl: string | null;
  mimeType: string;
  durationSeconds: number;
  provider: string;
} | null> {
  if (!isTauriRuntime()) return null;
  const cleanId = assertValidId(trackId);
  try {
    const res = await invoke<{
      playback_mode: string;
      stream_url: string | null;
      mime_type: string;
      duration_seconds: number;
      provider: string;
    }>('vault_resolve_stream_info', {
      trackId: cleanId,
      preset,
      audioQuality,
      customProxyUrl: null,
      forceFallback,
      title: trackMeta?.title || null,
      artist: trackMeta?.artist || null,
      isAudio: typeof trackMeta?.isAudio === 'boolean' ? trackMeta.isAudio : null,
    });
    if (res?.playback_mode === 'direct' && res.stream_url) {
      lastNativeStreamError = null;
      return {
        playbackMode: 'direct',
        streamProxyUrl: res.stream_url,
        mimeType: res.mime_type || 'audio/mp4',
        durationSeconds: Number(res.duration_seconds || 0),
        provider: res.provider || 'native_stream',
      };
    }
    lastNativeStreamError = 'Native stream resolver returned no direct URL';
    return null;
  } catch (err) {
    lastNativeStreamError = err instanceof Error ? err.message : String(err);
    return null;
  }
}

export async function fetchNativeStreamBlob(
  trackId: string,
  preset: AppSettings['instancePreset'] = 'auto',
  audioQuality: AppSettings['audioQuality'] = 'balanced',
  forceFallback = true,
  trackMeta?: { title?: string; artist?: string; isAudio?: boolean }
): Promise<{ ok: true; bytes: Uint8Array; mimeType: string } | { ok: false; error: string }> {
  if (!isTauriRuntime()) {
    return { ok: false, error: 'Native stream blob requires desktop runtime' };
  }
  const cleanId = assertValidId(trackId);
  try {
    const res = await invoke<{ base64: string; mime_type: string }>('vault_fetch_stream_blob', {
      trackId: cleanId,
      preset,
      audioQuality,
      forceFallback,
      title: trackMeta?.title || null,
      artist: trackMeta?.artist || null,
      isAudio: typeof trackMeta?.isAudio === 'boolean' ? trackMeta.isAudio : null,
    });
    const bytes = base64ToBytes(res.base64);
    if (!isValidAudioPayload(bytes)) {
      return { ok: false, error: 'Native stream download returned invalid audio bytes' };
    }
    const mimeType = sniffAudioMime(bytes, res.mime_type || 'audio/mp4');
    return { ok: true, bytes, mimeType };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function startDesktopGoogleOAuth(
  firebaseConfigObj: Record<string, unknown>
): Promise<{ sessionId: string; authUrl: string }> {
  if (!isTauriRuntime()) {
    throw new Error('Desktop Google OAuth requires Tauri runtime');
  }
  const res = await invoke<{ session_id: string; auth_url: string }>(
    'vault_start_google_oauth',
    { firebaseConfigJson: JSON.stringify(firebaseConfigObj) }
  );
  return { sessionId: res.session_id, authUrl: res.auth_url };
}

export async function awaitDesktopGoogleOAuth(
  sessionId: string
): Promise<{ idToken: string | null; accessToken: string | null }> {
  if (!isTauriRuntime()) {
    throw new Error('Desktop Google OAuth requires Tauri runtime');
  }
  const res = await invoke<{ id_token?: string | null; access_token?: string | null }>(
    'vault_await_google_oauth',
    { sessionId }
  );
  return {
    idToken: res.id_token || null,
    accessToken: res.access_token || null,
  };
}

export async function cancelDesktopGoogleOAuth(sessionId: string): Promise<void> {
  if (!isTauriRuntime() || !sessionId) return;
  try {
    await invoke('vault_cancel_google_oauth', { sessionId });
  } catch {
    // ignore cleanup failures
  }
}

export async function openDesktopOAuthUrl(
  url: string,
  sessionId?: string,
  preferInApp = false
): Promise<void> {
  if (!isTauriRuntime()) return;
  await invoke('vault_open_external_url', {
    url,
    sessionId: sessionId || null,
    preferInApp,
  });
}

