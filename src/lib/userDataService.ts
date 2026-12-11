import type { User } from 'firebase/auth';
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocFromServer,
  getDocs,
  increment,
  limit,
  onSnapshot,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  writeBatch,
  type DocumentData,
  type Query,
  type QueryDocumentSnapshot,
  type QuerySnapshot,
  type Unsubscribe,
} from 'firebase/firestore';
import type {
  LikedTrackEntry,
  StreamHistoryStat,
  SubscribedArtist,
  Track,
  UserPlaylist,
} from '../types/music';
import { db, handleFirestoreError, isFirestoreOfflineError, OperationType } from './firebase';

export class FirestoreOfflineError extends Error {
  constructor() {
    super('Firestore client is offline');
    this.name = 'FirestoreOfflineError';
  }
}

const MAX_ID_LEN = 128;
const ID_PATTERN = /^[a-zA-Z0-9_-]+$/;
const MAX_EMAIL_LEN = 320;
const MAX_DISPLAY_NAME_LEN = 120;
const MAX_URL_LEN = 1000;
const MAX_TITLE_LEN = 200;
const MAX_ARTIST_LEN = 200;
const MAX_ALBUM_LEN = 200;
const MAX_DURATION_LABEL_LEN = 20;
const MAX_PLAYLIST_NAME_LEN = 120;
const MAX_PLAYLIST_DESC_LEN = 300;
const MAX_QUERY_LEN = 200;

export function sanitizeFirestoreId(raw: string): string {
  const cleaned = raw.trim().replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, MAX_ID_LEN);
  if (!cleaned || !ID_PATTERN.test(cleaned)) {
    throw new Error(`Invalid Firestore identifier: ${raw}`);
  }
  return cleaned;
}

const sanitizeId = sanitizeFirestoreId;

function clampString(val: string | undefined | null, maxLen: number, fallback = ''): string {
  const s = (val ?? fallback).trim();
  return s.slice(0, maxLen);
}

function sanitizeImageUrl(val: string | undefined | null): string {
  const raw = (val ?? '').trim();
  if (!raw || raw.startsWith('data:') || raw.startsWith('blob:')) return '';
  if (raw.length > MAX_URL_LEN) return '';
  return raw;
}

function normalizeSource(source: string | undefined): 'newpipe' | 'ytmusic' {
  return source === 'newpipe' ? 'newpipe' : 'ytmusic';
}

function normalizeDurationSeconds(sec: number | undefined): number {
  if (typeof sec !== 'number' || !Number.isFinite(sec)) return 0;
  return Math.max(0, Math.min(86400, Math.round(sec)));
}

function sanitizeTrackFields(track: Track) {
  const trackId = sanitizeId(track.id);
  const title = clampString(track.title, MAX_TITLE_LEN, 'Untitled Track') || 'Untitled Track';
  const artist = clampString(track.artist, MAX_ARTIST_LEN, 'Unknown Artist') || 'Unknown Artist';
  const durationSeconds = normalizeDurationSeconds(track.durationSeconds);
  const durationLabel = clampString(track.durationLabel, MAX_DURATION_LABEL_LEN, '0:00') || '0:00';
  const thumbnail = sanitizeImageUrl(track.thumbnail);
  const source = normalizeSource(track.source);
  const album = clampString(track.album, MAX_ALBUM_LEN);

  return {
    trackId,
    title,
    artist,
    ...(album ? { album } : {}),
    durationSeconds,
    durationLabel,
    thumbnail,
    source,
  };
}

function parseLikedTrackDoc(d: QueryDocumentSnapshot<DocumentData>): LikedTrackEntry {
  const data = d.data();
  return {
    track: {
      id: String(data.trackId || d.id),
      title: String(data.title || 'Untitled Track'),
      artist: String(data.artist || 'Unknown Artist'),
      album: typeof data.album === 'string' ? data.album : undefined,
      durationSeconds: Number(data.durationSeconds || 0),
      durationLabel: String(data.durationLabel || '0:00'),
      thumbnail: String(data.thumbnail || ''),
      source: normalizeSource(data.source),
    },
    likedAt: Number(data.likedAt || Date.now()),
    cacheStatus: 'none',
    encryptedBytes: 0,
  };
}

export async function ensureUserProfile(
  user: User,
  provider: 'google' | 'password',
  overrideDisplayName?: string
): Promise<void> {
  const uid = sanitizeId(user.uid);
  const path = `users/${uid}`;
  const ref = doc(db, 'users', uid);

  const email = clampString(user.email, MAX_EMAIL_LEN) || `${uid}@users.lunamusic.local`;
  const fallbackName = email.split('@')[0] || 'Luna Listener';
  const displayName =
    clampString(overrideDisplayName || user.displayName, MAX_DISPLAY_NAME_LEN, fallbackName) ||
    fallbackName;
  const photoURL = sanitizeImageUrl(user.photoURL);

  try {
    const snap = await getDoc(ref);
    if (!snap.exists()) {
      await setDoc(ref, {
        uid,
        email,
        displayName,
        ...(photoURL ? { photoURL } : {}),
        authProvider: provider,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      const existing = snap.data();
      const changed =
        existing.displayName !== displayName ||
        (photoURL || '') !== (existing.photoURL || '') ||
        existing.authProvider !== provider;
      if (changed) {
        await updateDoc(ref, {
          displayName,
          ...(photoURL ? { photoURL } : {}),
          authProvider: provider,
          updatedAt: serverTimestamp(),
        });
      }
    }
  } catch (error) {
    if (isFirestoreOfflineError(error)) {
      throw new FirestoreOfflineError();
    }
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export interface CloudUserData {
  likedEntries: LikedTrackEntry[];
  playlists: UserPlaylist[];
  recentSearches: Track[];
  streamHistory: Track[];
  streamStats: StreamHistoryStat[];
  subscribedArtists: SubscribedArtist[];
}

export async function loadUserAccountData(uidRaw: string): Promise<CloudUserData> {
  const uid = sanitizeId(uidRaw);

  const likedPath = `users/${uid}/likedTracks`;
  const playlistsPath = `users/${uid}/playlists`;
  const searchPath = `users/${uid}/searchHistory`;
  const streamPath = `users/${uid}/streamHistory`;
  const artistsPath = `users/${uid}/subscribedArtists`;

  const runListQuery = async (
    qPath: string,
    qRef: Query<DocumentData>
  ): Promise<QuerySnapshot<DocumentData>> => {
    try {
      return await getDocs(qRef);
    } catch (error) {
      if (isFirestoreOfflineError(error)) throw new FirestoreOfflineError();
      handleFirestoreError(error, OperationType.LIST, qPath);
    }
  };

  const [likedSnap, playlistsSnap, searchSnap, streamSnap, artistsSnap] = await Promise.all([
    runListQuery(likedPath, query(collection(db, likedPath), orderBy('likedAt', 'desc'), limit(250))),
    runListQuery(playlistsPath, query(collection(db, playlistsPath), orderBy('createdAtMs', 'desc'), limit(50))),
    runListQuery(searchPath, query(collection(db, searchPath), orderBy('searchedAt', 'desc'), limit(30))),
    runListQuery(streamPath, query(collection(db, streamPath), orderBy('playedAt', 'desc'), limit(200))),
    runListQuery(artistsPath, query(collection(db, artistsPath), orderBy('subscribedAt', 'desc'), limit(150))),
  ]);

  const likedEntries: LikedTrackEntry[] = likedSnap.docs.map(parseLikedTrackDoc);

  const playlists: UserPlaylist[] = await Promise.all(
    playlistsSnap.docs.map(async (plDoc) => {
      const data = plDoc.data();
      const playlistId = String(data.playlistId || plDoc.id);
      const tracksPath = `users/${uid}/playlists/${playlistId}/tracks`;
      let tracksSnap;
      try {
        tracksSnap = await getDocs(
          query(collection(db, tracksPath), orderBy('addedAt', 'asc'), limit(250))
        );
      } catch (error) {
        if (isFirestoreOfflineError(error)) throw new FirestoreOfflineError();
        handleFirestoreError(error, OperationType.LIST, tracksPath);
      }
      const tracks: Track[] = tracksSnap.docs.map((td) => {
        const t = td.data();
        return {
          id: String(t.trackId || td.id),
          title: String(t.title || 'Untitled Track'),
          artist: String(t.artist || 'Unknown Artist'),
          album: typeof t.album === 'string' ? t.album : undefined,
          durationSeconds: Number(t.durationSeconds || 0),
          durationLabel: String(t.durationLabel || '0:00'),
          thumbnail: String(t.thumbnail || ''),
          source: normalizeSource(t.source),
        };
      });

      const sourceType =
        data.sourceType === 'youtube_import'
          ? 'youtube_import'
          : data.sourceType === 'created'
            ? 'created'
            : undefined;

      return {
        id: playlistId,
        name: String(data.name || 'Untitled Playlist'),
        description: String(data.description || ''),
        coverImage: String(data.coverImage || ''),
        createdAt: Number(data.createdAtMs || Date.now()),
        tracks,
        ...(sourceType ? { sourceType } : {}),
        ...(typeof data.sourcePlaylistId === 'string' && data.sourcePlaylistId
          ? { sourcePlaylistId: data.sourcePlaylistId }
          : {}),
      };
    })
  );

  const recentSearches: Track[] = searchSnap.docs.map((d) => {
    const data = d.data();
    return {
      id: String(data.trackId || d.id),
      title: String(data.title || 'Untitled Track'),
      artist: String(data.artist || 'Unknown Artist'),
      album: typeof data.album === 'string' ? data.album : undefined,
      durationSeconds: Number(data.durationSeconds || 0),
      durationLabel: String(data.durationLabel || '0:00'),
      thumbnail: String(data.thumbnail || ''),
      source: normalizeSource(data.source),
    };
  });

  const streamStats: StreamHistoryStat[] = streamSnap.docs.map((d) => {
    const data = d.data();
    return {
      track: {
        id: String(data.trackId || d.id),
        title: String(data.title || 'Untitled Track'),
        artist: String(data.artist || 'Unknown Artist'),
        album: typeof data.album === 'string' ? data.album : undefined,
        durationSeconds: Number(data.durationSeconds || 0),
        durationLabel: String(data.durationLabel || '0:00'),
        thumbnail: String(data.thumbnail || ''),
        source: normalizeSource(data.source),
      },
      playCount: Math.max(1, Number(data.playCount || 1)),
      playedAt: Number(data.playedAt || Date.now()),
    };
  });

  const streamHistory: Track[] = streamStats.map((s) => s.track);

  const subscribedArtists: SubscribedArtist[] = (artistsSnap?.docs || []).map((d) => {
    const data = d.data();
    return {
      id: String(data.artistId || d.id),
      name: String(data.name || 'Artist'),
      thumbnail: typeof data.thumbnail === 'string' ? data.thumbnail : undefined,
      subscriberText: typeof data.subscriberText === 'string' ? data.subscriberText : undefined,
      subscribedAt: Number(data.subscribedAt || Date.now()),
    };
  });

  return {
    likedEntries,
    playlists,
    recentSearches,
    streamHistory,
    streamStats,
    subscribedArtists,
  };
}

export async function loadSubscribedArtistsFromCloud(
  uidRaw: string
): Promise<SubscribedArtist[]> {
  const uid = sanitizeId(uidRaw);
  const artistsPath = `users/${uid}/subscribedArtists`;
  let artistsSnap;
  try {
    artistsSnap = await getDocs(
      query(collection(db, artistsPath), orderBy('subscribedAt', 'desc'), limit(150))
    );
  } catch (error) {
    if (isFirestoreOfflineError(error)) throw new FirestoreOfflineError();
    handleFirestoreError(error, OperationType.LIST, artistsPath);
  }

  return artistsSnap.docs.map((d) => {
    const data = d.data();
    return {
      id: String(data.artistId || d.id),
      name: String(data.name || 'Artist'),
      thumbnail: typeof data.thumbnail === 'string' ? data.thumbnail : undefined,
      subscriberText: typeof data.subscriberText === 'string' ? data.subscriberText : undefined,
      subscribedAt: Number(data.subscribedAt || Date.now()),
    };
  });
}

export async function loadProfileStatsFromCloud(uidRaw: string): Promise<{
  playlists: UserPlaylist[];
  streamHistory: Track[];
  streamStats: StreamHistoryStat[];
}> {
  const uid = sanitizeId(uidRaw);
  const basePath = `users/${uid}`;

  let playlistsSnap;
  let streamSnap;

  try {
    [playlistsSnap, streamSnap] = await Promise.all([
      getDocs(query(collection(db, `${basePath}/playlists`), orderBy('createdAtMs', 'desc'), limit(50))),
      getDocs(query(collection(db, `${basePath}/streamHistory`), orderBy('playedAt', 'desc'), limit(200))),
    ]);
  } catch (error) {
    if (isFirestoreOfflineError(error)) {
      throw new FirestoreOfflineError();
    }
    handleFirestoreError(error, OperationType.LIST, basePath);
  }

  const playlists: UserPlaylist[] = await Promise.all(
    playlistsSnap.docs.map(async (plDoc) => {
      const data = plDoc.data();
      let tracksSnap;
      try {
        tracksSnap = await getDocs(
          query(collection(db, `${basePath}/playlists/${plDoc.id}/tracks`), orderBy('addedAt', 'asc'), limit(250))
        );
      } catch (error) {
        if (isFirestoreOfflineError(error)) {
          throw new FirestoreOfflineError();
        }
        handleFirestoreError(error, OperationType.LIST, `${basePath}/playlists/${plDoc.id}/tracks`);
      }

      const tracks: Track[] = tracksSnap.docs.map((td) => {
        const t = td.data();
        return {
          id: String(t.trackId || td.id),
          title: String(t.title || 'Untitled Track'),
          artist: String(t.artist || 'Unknown Artist'),
          album: typeof t.album === 'string' ? t.album : undefined,
          durationSeconds: Number(t.durationSeconds || 0),
          durationLabel: String(t.durationLabel || '0:00'),
          thumbnail: String(t.thumbnail || ''),
          source: normalizeSource(t.source),
        };
      });

      const sourceType =
        data.sourceType === 'youtube_import'
          ? 'youtube_import'
          : data.sourceType === 'created'
            ? 'created'
            : undefined;

      return {
        id: String(data.playlistId || plDoc.id),
        name: String(data.name || 'Untitled Playlist'),
        description: String(data.description || ''),
        coverImage: String(data.coverImage || ''),
        createdAt: Number(data.createdAtMs || Date.now()),
        tracks,
        ...(sourceType ? { sourceType } : {}),
        ...(typeof data.sourcePlaylistId === 'string' && data.sourcePlaylistId
          ? { sourcePlaylistId: data.sourcePlaylistId }
          : {}),
      };
    })
  );

  const streamStats: StreamHistoryStat[] = streamSnap.docs.map((d) => {
    const data = d.data();
    return {
      track: {
        id: String(data.trackId || d.id),
        title: String(data.title || 'Untitled Track'),
        artist: String(data.artist || 'Unknown Artist'),
        album: typeof data.album === 'string' ? data.album : undefined,
        durationSeconds: Number(data.durationSeconds || 0),
        durationLabel: String(data.durationLabel || '0:00'),
        thumbnail: String(data.thumbnail || ''),
        source: normalizeSource(data.source),
      },
      playCount: Math.max(1, Number(data.playCount || 1)),
      playedAt: Number(data.playedAt || Date.now()),
    };
  });

  const streamHistory: Track[] = streamStats.map((s) => s.track);

  return {
    playlists,
    streamHistory,
    streamStats,
  };
}

export async function loadLikedTracksFromCloud(
  uidRaw: string
): Promise<LikedTrackEntry[]> {
  const uid = sanitizeId(uidRaw);
  const likedPath = `users/${uid}/likedTracks`;
  try {
    const snap = await getDocs(
      query(collection(db, likedPath), orderBy('likedAt', 'desc'), limit(250))
    );
    return snap.docs.map(parseLikedTrackDoc);
  } catch (error) {
    if (isFirestoreOfflineError(error)) throw new FirestoreOfflineError();
    handleFirestoreError(error, OperationType.LIST, likedPath);
  }
}

export function subscribeLikedTracksFromCloud(
  uidRaw: string,
  onData: (entries: LikedTrackEntry[]) => void,
  onError?: (error: unknown) => void
): Unsubscribe {
  const uid = sanitizeId(uidRaw);
  const likedPath = `users/${uid}/likedTracks`;
  try {
    const q = query(collection(db, likedPath), orderBy('likedAt', 'desc'), limit(250));
    return onSnapshot(
      q,
      (snap) => {
        onData(snap.docs.map(parseLikedTrackDoc));
      },
      (error) => {
        if (isFirestoreOfflineError(error)) return;
        try {
          handleFirestoreError(error, OperationType.LIST, likedPath);
        } catch (wrapped) {
          onError?.(wrapped);
        }
      }
    );
  } catch (err) {
    onError?.(err);
    return () => {};
  }
}

export async function saveLikedTrackToCloud(
  uidRaw: string,
  track: Track,
  likedAt: number
): Promise<void> {
  const uid = sanitizeId(uidRaw);
  const fields = sanitizeTrackFields(track);
  const safeLikedAt =
    typeof likedAt === 'number' && Number.isFinite(likedAt)
      ? Math.max(0, Math.round(likedAt))
      : Date.now();
  const path = `users/${uid}/likedTracks/${fields.trackId}`;
  const ref = doc(db, 'users', uid, 'likedTracks', fields.trackId);

  const createPayload = {
    uid,
    ...fields,
    likedAt: safeLikedAt,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  };
  const updatePayload = {
    title: fields.title,
    artist: fields.artist,
    ...(fields.album ? { album: fields.album } : {}),
    durationSeconds: fields.durationSeconds,
    durationLabel: fields.durationLabel,
    thumbnail: fields.thumbnail,
    source: fields.source,
    likedAt: safeLikedAt,
    updatedAt: serverTimestamp(),
  };

  try {
    let exists = false;
    try {
      const snap = await getDoc(ref);
      exists = snap.exists();
    } catch (readErr) {
      if (isFirestoreOfflineError(readErr)) throw new FirestoreOfflineError();
      const serverSnap = await getDocFromServer(ref);
      exists = serverSnap.exists();
    }

    if (!exists) {
      try {
        await setDoc(ref, createPayload);
      } catch (setErr) {
        if (isFirestoreOfflineError(setErr)) throw new FirestoreOfflineError();
        // Recover if doc exists on server despite cache miss
        const serverSnap = await getDocFromServer(ref).catch(() => null);
        if (serverSnap?.exists()) {
          await updateDoc(ref, updatePayload);
        } else {
          throw setErr;
        }
      }
    } else {
      try {
        await updateDoc(ref, updatePayload);
      } catch (updErr) {
        if (isFirestoreOfflineError(updErr)) throw new FirestoreOfflineError();
        const code =
          typeof updErr === 'object' && updErr && 'code' in updErr
            ? String((updErr as { code?: unknown }).code)
            : '';
        if (code === 'not-found') {
          await setDoc(ref, createPayload);
        } else {
          throw updErr;
        }
      }
    }
  } catch (error) {
    if (error instanceof FirestoreOfflineError || isFirestoreOfflineError(error)) {
      throw new FirestoreOfflineError();
    }
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function removeLikedTrackFromCloud(
  uidRaw: string,
  trackIdRaw: string
): Promise<void> {
  const uid = sanitizeId(uidRaw);
  const trackId = sanitizeId(trackIdRaw);
  const path = `users/${uid}/likedTracks/${trackId}`;
  try {
    await deleteDoc(doc(db, 'users', uid, 'likedTracks', trackId));
  } catch (error) {
    if (isFirestoreOfflineError(error)) throw new FirestoreOfflineError();
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

export async function createPlaylistInCloud(
  uidRaw: string,
  playlist: UserPlaylist
): Promise<void> {
  const uid = sanitizeId(uidRaw);
  const playlistId = sanitizeId(playlist.id);
  const name = clampString(playlist.name, MAX_PLAYLIST_NAME_LEN, 'Untitled Playlist') || 'Untitled Playlist';
  const description = clampString(playlist.description, MAX_PLAYLIST_DESC_LEN, '');
  const coverImage = clampString(playlist.coverImage, MAX_URL_LEN, '');
  const sourceType =
    playlist.sourceType === 'youtube_import'
      ? 'youtube_import'
      : playlist.sourceType === 'created'
        ? 'created'
        : undefined;
  const sourcePlaylistId = clampString(playlist.sourcePlaylistId, MAX_ID_LEN);
  const path = `users/${uid}/playlists/${playlistId}`;
  const plRef = doc(db, 'users', uid, 'playlists', playlistId);

  const dedupedTracks: ReturnType<typeof sanitizeTrackFields>[] = [];
  const seenTrackIds = new Set<string>();
  for (const t of playlist.tracks) {
    try {
      const fields = sanitizeTrackFields(t);
      if (!seenTrackIds.has(fields.trackId)) {
        seenTrackIds.add(fields.trackId);
        dedupedTracks.push(fields);
      }
    } catch {
      // skip invalid track identifier
    }
  }

  try {
    const existingPl = await getDoc(plRef);
    const existingTrackIds = new Set<string>();

    if (!existingPl.exists()) {
      await setDoc(plRef, {
        uid,
        playlistId,
        name,
        description,
        coverImage,
        trackCount: Math.max(0, Math.min(10000, dedupedTracks.length)),
        createdAtMs: Math.max(0, Math.round(playlist.createdAt)),
        ...(sourceType ? { sourceType } : {}),
        ...(sourcePlaylistId ? { sourcePlaylistId } : {}),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      const existingTracksSnap = await getDocs(
        query(collection(db, `${path}/tracks`), limit(250))
      );
      for (const td of existingTracksSnap.docs) {
        existingTrackIds.add(td.id);
      }
      await updateDoc(plRef, {
        name,
        description,
        coverImage,
        trackCount: Math.max(
          0,
          Math.min(10000, new Set([...existingTrackIds, ...dedupedTracks.map((t) => t.trackId)]).size)
        ),
        ...(sourceType ? { sourceType } : {}),
        ...(sourcePlaylistId ? { sourcePlaylistId } : {}),
        updatedAt: serverTimestamp(),
      });
    }

    const newTracks = dedupedTracks.filter((t) => !existingTrackIds.has(t.trackId));
    const CHUNK = 250;
    const baseTime = Date.now();
    for (let offset = 0; offset < newTracks.length; offset += CHUNK) {
      const slice = newTracks.slice(offset, offset + CHUNK);
      const batch = writeBatch(db);
      for (let j = 0; j < slice.length; j++) {
        const tFields = slice[j];
        batch.set(
          doc(db, 'users', uid, 'playlists', playlistId, 'tracks', tFields.trackId),
          {
            uid,
            playlistId,
            ...tFields,
            addedAt: baseTime + offset + j,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          }
        );
      }
      await batch.commit();
    }
  } catch (error) {
    if (isFirestoreOfflineError(error)) throw new FirestoreOfflineError();
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function deletePlaylistInCloud(
  uidRaw: string,
  playlistIdRaw: string
): Promise<void> {
  const uid = sanitizeId(uidRaw);
  const playlistId = sanitizeId(playlistIdRaw);
  const tracksPath = `users/${uid}/playlists/${playlistId}/tracks`;
  const playlistPath = `users/${uid}/playlists/${playlistId}`;

  try {
    const tracksSnap = await getDocs(query(collection(db, tracksPath), limit(400)));
    if (!tracksSnap.empty) {
      const batch = writeBatch(db);
      for (const td of tracksSnap.docs) {
        batch.delete(td.ref);
      }
      await batch.commit();
    }
    await deleteDoc(doc(db, 'users', uid, 'playlists', playlistId));
  } catch (error) {
    if (isFirestoreOfflineError(error)) throw new FirestoreOfflineError();
    handleFirestoreError(error, OperationType.DELETE, playlistPath);
  }
}

export async function addTrackToPlaylistInCloud(
  uidRaw: string,
  playlistIdRaw: string,
  track: Track,
  newTrackCount: number
): Promise<void> {
  const uid = sanitizeId(uidRaw);
  const playlistId = sanitizeId(playlistIdRaw);
  const tFields = sanitizeTrackFields(track);
  const trackPath = `users/${uid}/playlists/${playlistId}/tracks/${tFields.trackId}`;
  const trackRef = doc(db, 'users', uid, 'playlists', playlistId, 'tracks', tFields.trackId);

  try {
    const snap = await getDoc(trackRef);
    if (!snap.exists()) {
      await setDoc(trackRef, {
        uid,
        playlistId,
        ...tFields,
        addedAt: Date.now(),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      await updateDoc(trackRef, {
        title: tFields.title,
        artist: tFields.artist,
        ...(tFields.album ? { album: tFields.album } : {}),
        durationSeconds: tFields.durationSeconds,
        durationLabel: tFields.durationLabel,
        thumbnail: tFields.thumbnail,
        source: tFields.source,
        addedAt: Date.now(),
        updatedAt: serverTimestamp(),
      });
    }
    await updateDoc(doc(db, 'users', uid, 'playlists', playlistId), {
      trackCount: Math.max(0, Math.min(10000, newTrackCount)),
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    if (isFirestoreOfflineError(error)) throw new FirestoreOfflineError();
    handleFirestoreError(error, OperationType.WRITE, trackPath);
  }
}

export async function removeTrackFromPlaylistInCloud(
  uidRaw: string,
  playlistIdRaw: string,
  trackIdRaw: string,
  newTrackCount: number
): Promise<void> {
  const uid = sanitizeId(uidRaw);
  const playlistId = sanitizeId(playlistIdRaw);
  const trackId = sanitizeId(trackIdRaw);
  const trackPath = `users/${uid}/playlists/${playlistId}/tracks/${trackId}`;

  try {
    await deleteDoc(doc(db, 'users', uid, 'playlists', playlistId, 'tracks', trackId));
    await updateDoc(doc(db, 'users', uid, 'playlists', playlistId), {
      trackCount: Math.max(0, Math.min(10000, newTrackCount)),
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    if (isFirestoreOfflineError(error)) throw new FirestoreOfflineError();
    handleFirestoreError(error, OperationType.DELETE, trackPath);
  }
}

export async function recordSearchHistoryInCloud(
  uidRaw: string,
  track: Track,
  queryText?: string
): Promise<void> {
  const uid = sanitizeId(uidRaw);
  const fields = sanitizeTrackFields(track);
  const cleanQuery = clampString(queryText, MAX_QUERY_LEN);
  const path = `users/${uid}/searchHistory/${fields.trackId}`;
  const ref = doc(db, 'users', uid, 'searchHistory', fields.trackId);

  try {
    const snap = await getDoc(ref);
    if (!snap.exists()) {
      await setDoc(ref, {
        uid,
        ...fields,
        ...(cleanQuery ? { queryText: cleanQuery } : {}),
        searchedAt: Date.now(),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      await updateDoc(ref, {
        title: fields.title,
        artist: fields.artist,
        ...(fields.album ? { album: fields.album } : {}),
        thumbnail: fields.thumbnail,
        ...(cleanQuery ? { queryText: cleanQuery } : {}),
        searchedAt: Date.now(),
        updatedAt: serverTimestamp(),
      });
    }
  } catch (error) {
    if (isFirestoreOfflineError(error)) throw new FirestoreOfflineError();
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function removeStreamHistoryItemInCloud(
  uidRaw: string,
  trackIdRaw: string
): Promise<void> {
  const uid = sanitizeId(uidRaw);
  const trackId = sanitizeId(trackIdRaw);
  const path = `users/${uid}/streamHistory/${trackId}`;
  const ref = doc(db, 'users', uid, 'streamHistory', trackId);

  try {
    await deleteDoc(ref);
  } catch (error) {
    if (isFirestoreOfflineError(error)) throw new FirestoreOfflineError();
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

export async function clearAllStreamHistoryInCloud(uidRaw: string): Promise<void> {
  const uid = sanitizeId(uidRaw);
  const path = `users/${uid}/streamHistory`;

  try {
    const snap = await getDocs(query(collection(db, path), limit(250)));
    if (!snap.empty) {
      const batch = writeBatch(db);
      for (const d of snap.docs) {
        batch.delete(d.ref);
      }
      await batch.commit();
    }
  } catch (error) {
    if (isFirestoreOfflineError(error)) throw new FirestoreOfflineError();
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}


export async function removeSearchHistoryItemInCloud(
  uidRaw: string,
  trackIdRaw: string
): Promise<void> {
  const uid = sanitizeId(uidRaw);
  const trackId = sanitizeId(trackIdRaw);
  const path = `users/${uid}/searchHistory/${trackId}`;
  try {
    await deleteDoc(doc(db, 'users', uid, 'searchHistory', trackId));
  } catch (error) {
    if (isFirestoreOfflineError(error)) throw new FirestoreOfflineError();
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

export async function clearSearchHistoryInCloud(uidRaw: string): Promise<void> {
  const uid = sanitizeId(uidRaw);
  const path = `users/${uid}/searchHistory`;
  try {
    const snap = await getDocs(query(collection(db, path), limit(250)));
    if (!snap.empty) {
      const batch = writeBatch(db);
      for (const d of snap.docs) {
        batch.delete(d.ref);
      }
      await batch.commit();
    }
  } catch (error) {
    if (isFirestoreOfflineError(error)) throw new FirestoreOfflineError();
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

export async function recordStreamHistoryInCloud(
  uidRaw: string,
  track: Track
): Promise<void> {
  const uid = sanitizeId(uidRaw);
  const fields = sanitizeTrackFields(track);
  const path = `users/${uid}/streamHistory/${fields.trackId}`;
  const ref = doc(db, 'users', uid, 'streamHistory', fields.trackId);

  try {
    const snap = await getDoc(ref);
    if (!snap.exists()) {
      await setDoc(ref, {
        uid,
        ...fields,
        playCount: 1,
        playedAt: Date.now(),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      await updateDoc(ref, {
        title: fields.title,
        artist: fields.artist,
        ...(fields.album ? { album: fields.album } : {}),
        thumbnail: fields.thumbnail,
        playCount: increment(1),
        playedAt: Date.now(),
        updatedAt: serverTimestamp(),
      });
    }
  } catch (error) {
    if (isFirestoreOfflineError(error)) throw new FirestoreOfflineError();
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function saveSubscribedArtistToCloud(
  uidRaw: string,
  artist: { id?: string; name: string; thumbnail?: string; subscriberText?: string },
  subscribedAt = Date.now()
): Promise<void> {
  const uid = sanitizeId(uidRaw);
  const artistId = sanitizeId(artist.id || artist.name);
  const path = `users/${uid}/subscribedArtists/${artistId}`;
  const ref = doc(db, 'users', uid, 'subscribedArtists', artistId);

  const name = clampString(artist.name, MAX_ARTIST_LEN, 'Artist') || 'Artist';
  const thumbnail = sanitizeImageUrl(artist.thumbnail);
  const subscriberText = clampString(artist.subscriberText, 120);
  const safeSubscribedAt =
    typeof subscribedAt === 'number' && Number.isFinite(subscribedAt)
      ? Math.max(0, Math.round(subscribedAt))
      : Date.now();

  try {
    const snap = await getDoc(ref);
    if (!snap.exists()) {
      await setDoc(ref, {
        uid,
        artistId,
        name,
        ...(thumbnail ? { thumbnail } : {}),
        ...(subscriberText ? { subscriberText } : {}),
        subscribedAt: safeSubscribedAt,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      await updateDoc(ref, {
        name,
        ...(thumbnail ? { thumbnail } : {}),
        ...(subscriberText ? { subscriberText } : {}),
        subscribedAt: safeSubscribedAt,
        updatedAt: serverTimestamp(),
      });
    }
  } catch (error) {
    if (isFirestoreOfflineError(error)) throw new FirestoreOfflineError();
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function removeSubscribedArtistFromCloud(
  uidRaw: string,
  artistIdRaw: string
): Promise<void> {
  const uid = sanitizeId(uidRaw);
  const artistId = sanitizeId(artistIdRaw);
  const path = `users/${uid}/subscribedArtists/${artistId}`;
  const ref = doc(db, 'users', uid, 'subscribedArtists', artistId);

  try {
    await deleteDoc(ref);
  } catch (error) {
    if (isFirestoreOfflineError(error)) throw new FirestoreOfflineError();
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

export async function syncLocalUserDataToCloud(
  uidRaw: string,
  local: {
    likedEntries: LikedTrackEntry[];
    pendingUnlikeTrackIds?: string[];
    playlists: UserPlaylist[];
    streamStats: StreamHistoryStat[];
    recentSearches: Track[];
    subscribedArtists?: SubscribedArtist[];
  },
  cloud: CloudUserData
): Promise<CloudUserData> {
  const uid = sanitizeId(uidRaw);

  const cloudLikedMap = new Map(cloud.likedEntries.map((e) => [e.track.id, e]));
  const pendingUnlikeSet = new Set<string>();
  for (const rawId of local.pendingUnlikeTrackIds || []) {
    if (!rawId) continue;
    pendingUnlikeSet.add(rawId);
    try {
      pendingUnlikeSet.add(sanitizeId(rawId));
    } catch {
      // ignore invalid id
    }
  }

  for (const unlikeId of local.pendingUnlikeTrackIds || []) {
    if (!unlikeId) continue;
    let safeUnlikeId = unlikeId;
    try {
      safeUnlikeId = sanitizeId(unlikeId);
    } catch {
      continue;
    }
    if (cloudLikedMap.has(unlikeId) || cloudLikedMap.has(safeUnlikeId)) {
      await removeLikedTrackFromCloud(uid, safeUnlikeId);
      cloudLikedMap.delete(unlikeId);
      cloudLikedMap.delete(safeUnlikeId);
    }
  }

  for (const entry of local.likedEntries) {
    if (!entry?.track?.id) continue;
    let safeTrackId = entry.track.id;
    try {
      safeTrackId = sanitizeId(entry.track.id);
    } catch {
      continue;
    }
    if (pendingUnlikeSet.has(entry.track.id) || pendingUnlikeSet.has(safeTrackId)) {
      continue;
    }
    if (!cloudLikedMap.has(entry.track.id) && !cloudLikedMap.has(safeTrackId)) {
      const safeLikedAt = entry.likedAt || Date.now();
      await saveLikedTrackToCloud(uid, entry.track, safeLikedAt);
      cloudLikedMap.set(safeTrackId, {
        ...entry,
        track: { ...entry.track, id: safeTrackId },
        likedAt: safeLikedAt,
      });
    }
  }

  const cloudPlaylistMap = new Map(cloud.playlists.map((pl) => [pl.id, pl]));
  for (const pl of local.playlists) {
    const existingPl = cloudPlaylistMap.get(pl.id);
    if (!existingPl) {
      await createPlaylistInCloud(uid, pl);
      cloudPlaylistMap.set(pl.id, pl);
    } else {
      const existingTrackIds = new Set(existingPl.tracks.map((t) => t.id));
      const missingTracks = pl.tracks.filter((t) => !existingTrackIds.has(t.id));
      if (missingTracks.length > 0) {
        const mergedTracks = [...existingPl.tracks, ...missingTracks];
        for (let i = 0; i < missingTracks.length; i++) {
          await addTrackToPlaylistInCloud(
            uid,
            pl.id,
            missingTracks[i],
            existingPl.tracks.length + i + 1
          );
        }
        cloudPlaylistMap.set(pl.id, { ...existingPl, tracks: mergedTracks });
      }
    }
  }

  const cloudStatMap = new Map(cloud.streamStats.map((s) => [s.track.id, s]));
  for (const stat of local.streamStats) {
    const existingStat = cloudStatMap.get(stat.track.id);
    const localCount = Math.max(1, Math.min(1000000, Math.round(stat.playCount || 1)));
    const localPlayedAt = Math.max(0, Math.round(stat.playedAt || Date.now()));
    if (!existingStat || localCount > existingStat.playCount || localPlayedAt > existingStat.playedAt) {
      const fields = sanitizeTrackFields(stat.track);
      const path = `users/${uid}/streamHistory/${fields.trackId}`;
      const ref = doc(db, 'users', uid, 'streamHistory', fields.trackId);
      const mergedCount = Math.max(localCount, existingStat?.playCount || 0);
      const mergedPlayedAt = Math.max(localPlayedAt, existingStat?.playedAt || 0);
      try {
        const snap = await getDoc(ref);
        if (!snap.exists()) {
          await setDoc(ref, {
            uid,
            ...fields,
            playCount: mergedCount,
            playedAt: mergedPlayedAt,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        } else {
          await updateDoc(ref, {
            title: fields.title,
            artist: fields.artist,
            ...(fields.album ? { album: fields.album } : {}),
            thumbnail: fields.thumbnail,
            playCount: mergedCount,
            playedAt: mergedPlayedAt,
            updatedAt: serverTimestamp(),
          });
        }
      } catch (error) {
        if (isFirestoreOfflineError(error)) throw new FirestoreOfflineError();
        handleFirestoreError(error, OperationType.WRITE, path);
      }
      cloudStatMap.set(stat.track.id, {
        track: stat.track,
        playCount: mergedCount,
        playedAt: mergedPlayedAt,
      });
    }
  }

  const cloudSearchIds = new Set(cloud.recentSearches.map((t) => t.id));
  const mergedSearches = [...cloud.recentSearches];
  for (const track of local.recentSearches) {
    if (!cloudSearchIds.has(track.id)) {
      await recordSearchHistoryInCloud(uid, track);
      cloudSearchIds.add(track.id);
      mergedSearches.push(track);
    }
  }

  const cloudArtistMap = new Map((cloud.subscribedArtists || []).map((a) => [a.id, a]));
  for (const artist of local.subscribedArtists || []) {
    if (!cloudArtistMap.has(artist.id)) {
      await saveSubscribedArtistToCloud(uid, artist, artist.subscribedAt || Date.now());
      cloudArtistMap.set(artist.id, artist);
    }
  }

  const mergedLiked = Array.from(cloudLikedMap.values()).sort((a, b) => b.likedAt - a.likedAt);
  const mergedPlaylists = Array.from(cloudPlaylistMap.values()).sort((a, b) => b.createdAt - a.createdAt);
  const mergedStats = Array.from(cloudStatMap.values()).sort((a, b) => b.playedAt - a.playedAt);
  const mergedArtists = Array.from(cloudArtistMap.values()).sort((a, b) => b.subscribedAt - a.subscribedAt);

  return {
    likedEntries: mergedLiked,
    playlists: mergedPlaylists,
    recentSearches: mergedSearches.slice(0, 30),
    streamHistory: mergedStats.map((s) => s.track),
    streamStats: mergedStats,
    subscribedArtists: mergedArtists,
  };
}
