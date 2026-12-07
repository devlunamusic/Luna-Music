import { initializeApp, getApps } from 'firebase/app';
import { getAuth, GoogleAuthProvider, signInWithPopup, signOut } from 'firebase/auth';
import { getFirestore, doc, setDoc, collection, getDocs } from 'firebase/firestore';
import firebaseConfig from '../../firebase-applet-config.json';
import { Track, UserPlaylist, LikedTrackEntry } from '../types/music';

const app = getApps().length === 0 ? initializeApp(firebaseConfig) : getApps()[0];
export const db = getFirestore(app, firebaseConfig.firestoreDatabaseId || (firebaseConfig as any).firestoreDatabaseId);
export const auth = getAuth(app);
const googleProvider = new GoogleAuthProvider();

export async function loginWithGoogle() {
  try {
    const result = await signInWithPopup(auth, googleProvider);
    return result.user;
  } catch (err) {
    console.error('Firebase Google login error:', err);
    return null;
  }
}

export async function logoutFirebase() {
  try {
    await signOut(auth);
  } catch (err) {
    console.error('Firebase logout error:', err);
  }
}

// Sync Liked Songs to Firestore
export async function syncLikedTracksToCloud(uid: string, likedEntries: LikedTrackEntry[]) {
  if (!uid) return;
  try {
    for (const item of likedEntries) {
      const ref = doc(db, 'users', uid, 'liked_tracks', item.track.id);
      await setDoc(ref, {
        id: item.track.id,
        title: item.track.title,
        artist: item.track.artist,
        album: item.track.album || '',
        durationSeconds: item.track.durationSeconds || 0,
        durationLabel: item.track.durationLabel || '0:00',
        thumbnail: item.track.thumbnail || '',
        source: item.track.source || 'ytmusic',
        likedAt: item.likedAt || Date.now(),
      }, { merge: true });
    }
  } catch (err) {
    console.error('Failed syncing liked tracks to cloud:', err);
  }
}

export async function loadLikedTracksFromCloud(uid: string): Promise<LikedTrackEntry[]> {
  if (!uid) return [];
  try {
    const colRef = collection(db, 'users', uid, 'liked_tracks');
    const snap = await getDocs(colRef);
    const out: LikedTrackEntry[] = [];
    snap.forEach((d) => {
      const data = d.data();
      out.push({
        track: {
          id: data.id,
          title: data.title,
          artist: data.artist,
          album: data.album,
          durationSeconds: data.durationSeconds,
          durationLabel: data.durationLabel,
          thumbnail: data.thumbnail,
          source: data.source || 'ytmusic',
        },
        likedAt: data.likedAt || Date.now(),
        cacheStatus: 'none',
        encryptedBytes: 0,
      });
    });
    return out.sort((a, b) => b.likedAt - a.likedAt);
  } catch (err) {
    console.error('Failed loading liked tracks from cloud:', err);
    return [];
  }
}

// Sync Playlists to Firestore
export async function syncPlaylistsToCloud(uid: string, playlists: UserPlaylist[]) {
  if (!uid) return;
  try {
    for (const pl of playlists) {
      const plRef = doc(db, 'users', uid, 'playlists', pl.id);
      await setDoc(plRef, {
        id: pl.id,
        name: pl.name,
        description: pl.description || '',
        coverImage: pl.coverImage || '',
        createdAt: pl.createdAt || Date.now(),
        trackCount: pl.tracks.length,
        updatedAt: Date.now(),
      }, { merge: true });

      for (const track of pl.tracks) {
        const tRef = doc(db, 'users', uid, 'playlists', pl.id, 'tracks', track.id);
        await setDoc(tRef, {
          id: track.id,
          title: track.title,
          artist: track.artist,
          album: track.album || '',
          durationSeconds: track.durationSeconds || 0,
          durationLabel: track.durationLabel || '0:00',
          thumbnail: track.thumbnail || '',
          source: track.source || 'ytmusic',
        }, { merge: true });
      }
    }
  } catch (err) {
    console.error('Failed syncing playlists to cloud:', err);
  }
}

export async function loadPlaylistsFromCloud(uid: string): Promise<UserPlaylist[]> {
  if (!uid) return [];
  try {
    const colRef = collection(db, 'users', uid, 'playlists');
    const snap = await getDocs(colRef);
    const playlists: UserPlaylist[] = [];
    for (const d of snap.docs) {
      const data = d.data();
      const tracksSnap = await getDocs(collection(db, 'users', uid, 'playlists', d.id, 'tracks'));
      const tracks: Track[] = [];
      tracksSnap.forEach((td) => {
        const tdata = td.data();
        tracks.push({
          id: tdata.id,
          title: tdata.title,
          artist: tdata.artist,
          album: tdata.album,
          durationSeconds: tdata.durationSeconds,
          durationLabel: tdata.durationLabel,
          thumbnail: tdata.thumbnail,
          source: tdata.source || 'ytmusic',
        });
      });
      playlists.push({
        id: data.id,
        name: data.name,
        description: data.description || '',
        coverImage: data.coverImage || '',
        createdAt: data.createdAt || Date.now(),
        tracks,
      });
    }
    return playlists;
  } catch (err) {
    console.error('Failed loading playlists from cloud:', err);
    return [];
  }
}

// Sync Listening History to Firestore
export async function syncHistoryToCloud(uid: string, history: Track[]) {
  if (!uid) return;
  try {
    for (let i = 0; i < Math.min(history.length, 50); i++) {
      const track = history[i];
      const ref = doc(db, 'users', uid, 'listening_history', track.id);
      await setDoc(ref, {
        id: track.id,
        title: track.title,
        artist: track.artist,
        album: track.album || '',
        durationSeconds: track.durationSeconds || 0,
        durationLabel: track.durationLabel || '0:00',
        thumbnail: track.thumbnail || '',
        source: track.source || 'ytmusic',
        playedAt: Date.now() - i * 1000,
      }, { merge: true });
    }
  } catch (err) {
    console.error('Failed syncing history to cloud:', err);
  }
}

export async function loadHistoryFromCloud(uid: string): Promise<Track[]> {
  if (!uid) return [];
  try {
    const colRef = collection(db, 'users', uid, 'listening_history');
    const snap = await getDocs(colRef);
    const out: Track[] = [];
    snap.forEach((d) => {
      const data = d.data();
      out.push({
        id: data.id,
        title: data.title,
        artist: data.artist,
        album: data.album,
        durationSeconds: data.durationSeconds,
        durationLabel: data.durationLabel,
        thumbnail: data.thumbnail,
        source: data.source || 'ytmusic',
      });
    });
    return out;
  } catch (err) {
    console.error('Failed loading history from cloud:', err);
    return [];
  }
}
