import { getApps, initializeApp, type FirebaseApp, type FirebaseError } from 'firebase/app';
import {
  getAuth,
  GoogleAuthProvider,
  getRedirectResult,
  signInWithPopup,
  signInWithRedirect,
  signInWithCredential,
  signOut,
  updateProfile,
  deleteUser,
  onAuthStateChanged,
  type Auth,
  type AuthCredential,
  type User,
  type UserCredential,
} from 'firebase/auth';
import {
  disableNetwork,
  doc,
  enableNetwork,
  getDocFromServer,
  getFirestore,
  initializeFirestore,
  setLogLevel,
  terminate,
  type Firestore,
} from 'firebase/firestore';

export interface FirebaseClientConfig {
  projectId: string;
  appId: string;
  apiKey: string;
  authDomain?: string;
  firestoreDatabaseId?: string;
  storageBucket?: string;
  messagingSenderId?: string;
  measurementId?: string;
  oAuthClientId?: string;
  recaptchaSiteKey?: string;
}

function normalizeFirebaseConfig(raw: unknown): FirebaseClientConfig | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const apiKey = typeof obj.apiKey === 'string' ? obj.apiKey.trim() : '';
  const projectId = typeof obj.projectId === 'string' ? obj.projectId.trim() : '';
  const appId = typeof obj.appId === 'string' ? obj.appId.trim() : '';
  if (!apiKey || !projectId || !appId) return null;

  const str = (key: string): string | undefined => {
    const val = obj[key];
    return typeof val === 'string' && val.trim() ? val.trim() : undefined;
  };

  return {
    apiKey,
    projectId,
    appId,
    authDomain: str('authDomain'),
    firestoreDatabaseId: str('firestoreDatabaseId'),
    storageBucket: str('storageBucket'),
    messagingSenderId: str('messagingSenderId'),
    measurementId: str('measurementId'),
    oAuthClientId: str('oAuthClientId'),
    recaptchaSiteKey: str('recaptchaSiteKey'),
  };
}

function readFirebaseConfigFromEnv(): FirebaseClientConfig | null {
  const env = (import.meta.env || {}) as Record<string, unknown>;
  const jsonRaw = typeof env.VITE_FIREBASE_CONFIG_JSON === 'string' ? env.VITE_FIREBASE_CONFIG_JSON.trim() : '';
  if (jsonRaw) {
    try {
      const parsed = normalizeFirebaseConfig(JSON.parse(jsonRaw));
      if (parsed) return parsed;
    } catch {
      // fall through to individual VITE_FIREBASE_* variables
    }
  }

  return normalizeFirebaseConfig({
    apiKey: env.VITE_FIREBASE_API_KEY,
    authDomain: env.VITE_FIREBASE_AUTH_DOMAIN,
    projectId: env.VITE_FIREBASE_PROJECT_ID,
    storageBucket: env.VITE_FIREBASE_STORAGE_BUCKET,
    messagingSenderId: env.VITE_FIREBASE_MESSAGING_SENDER_ID,
    appId: env.VITE_FIREBASE_APP_ID,
    firestoreDatabaseId: env.VITE_FIREBASE_FIRESTORE_DATABASE_ID,
    oAuthClientId: env.VITE_FIREBASE_OAUTH_CLIENT_ID,
    measurementId: env.VITE_FIREBASE_MEASUREMENT_ID,
    recaptchaSiteKey: env.VITE_FIREBASE_RECAPTCHA_SITE_KEY,
  });
}

async function resolveFirebaseClientConfig(): Promise<FirebaseClientConfig | null> {
  const fromEnv = readFirebaseConfigFromEnv();
  if (fromEnv) return fromEnv;

  const isTauri =
    typeof window !== 'undefined' &&
    ('__TAURI_INTERNALS__' in window || '__TAURI__' in window);
  if (isTauri || typeof fetch === 'undefined') {
    return null;
  }

  try {
    const resp = await fetch('/api/firebase-config', {
      cache: 'no-store',
      headers: { Accept: 'application/json' },
    });
    if (!resp.ok) return null;
    const data = (await resp.json()) as unknown;
    return normalizeFirebaseConfig(data);
  } catch {
    return null;
  }
}

let app: FirebaseApp | null = null;
let databaseId: string | undefined;
let initPromise: Promise<boolean> | null = null;

function createFirestoreDb(firebaseApp: FirebaseApp, dbId?: string): Firestore {
  try {
    return initializeFirestore(
      firebaseApp,
      {
        experimentalForceLongPolling: true,
        ignoreUndefinedProperties: true,
      },
      dbId
    );
  } catch {
    return dbId ? getFirestore(firebaseApp, dbId) : getFirestore(firebaseApp);
  }
}

export let db: Firestore = null as unknown as Firestore;
export let auth: Auth = null as unknown as Auth;
export let firebaseAppConfig: FirebaseClientConfig | null = null;

export function isFirebaseConfigured(): boolean {
  return Boolean(app && auth && db && firebaseAppConfig?.apiKey);
}

export async function initFirebase(): Promise<boolean> {
  if (isFirebaseConfigured()) return true;
  if (initPromise) return initPromise;

  initPromise = (async () => {
    const config = await resolveFirebaseClientConfig();
    if (!config) {
      return false;
    }

    firebaseAppConfig = config;
    app = getApps().length > 0 ? getApps()[0] : initializeApp(config);
    databaseId =
      config.firestoreDatabaseId && config.firestoreDatabaseId !== '(default)'
        ? config.firestoreDatabaseId
        : undefined;

    db = createFirestoreDb(app, databaseId);
    setLogLevel('silent');
    auth = getAuth(app);
    return true;
  })();

  const ok = await initPromise;
  if (!ok) {
    initPromise = null;
  }
  return ok;
}

export const googleProvider = new GoogleAuthProvider();
googleProvider.addScope('email');
googleProvider.addScope('profile');
googleProvider.setCustomParameters({ prompt: 'select_account' });

export function onAuthChange(cb: (user: User | null) => void): () => void {
  if (!auth) {
    queueMicrotask(() => cb(null));
    return () => {};
  }
  return onAuthStateChanged(auth, cb);
}

export async function setFirestoreNetworkEnabled(enabled: boolean): Promise<void> {
  if (!db) return;
  if (enabled) {
    await enableNetwork(db);
  } else {
    await disableNetwork(db);
  }
}

export async function signOutFirebase(): Promise<void> {
  if (!auth) return;
  await signOut(auth);
}

export async function signInWithGoogle(): Promise<UserCredential | null> {
  if (!auth) {
    throw new Error('Firebase authentication is not configured in this build.');
  }
  try {
    return await signInWithPopup(auth, googleProvider);
  } catch (err) {
    const code =
      typeof err === 'object' && err && 'code' in err
        ? String((err as { code?: unknown }).code)
        : '';
    if (
      (code === 'auth/popup-blocked' ||
        code === 'auth/operation-not-supported-in-this-environment') &&
      typeof window !== 'undefined' &&
      window.self === window.top
    ) {
      await signInWithRedirect(auth, googleProvider);
      return null;
    }
    throw err;
  }
}

export async function signInWithGoogleTokens(
  idToken?: string | null,
  accessToken?: string | null
): Promise<UserCredential> {
  if (!auth) {
    throw new Error('Firebase authentication is not configured in this build.');
  }
  const credential = GoogleAuthProvider.credential(idToken || undefined, accessToken || undefined);
  return signInWithCredential(auth, credential);
}

export async function completeGoogleRedirectSignIn(): Promise<UserCredential | null> {
  if (!auth) return null;
  try {
    return await getRedirectResult(auth);
  } catch {
    return null;
  }
}

export function isFirestoreInternalAssertionError(error: unknown): boolean {
  const msg = (
    error instanceof Error
      ? `${error.name} ${error.message}`
      : typeof error === 'object' && error !== null
        ? JSON.stringify(error)
        : String(error || '')
  ).toLowerCase();
  return (
    msg.includes('internal assertion failed') ||
    msg.includes('unexpected state (id: b815)') ||
    msg.includes('unexpected state (id: ca9)') ||
    msg.includes('client has already been terminated')
  );
}

let recoveryInFlight: Promise<Firestore> | null = null;
let lastRecoveryAt = 0;

export async function recoverFirestoreClient(): Promise<Firestore> {
  if (!app || !db) return db;
  if (recoveryInFlight) return recoveryInFlight;
  const now = Date.now();
  if (now - lastRecoveryAt < 1500) {
    return db;
  }
  lastRecoveryAt = now;
  const activeApp = app;
  recoveryInFlight = (async () => {
    try {
      await terminate(db).catch(() => {});
    } catch {
      // ignore termination failure
    }
    db = createFirestoreDb(activeApp, databaseId);
    connectionTested = false;
    return db;
  })();
  try {
    return await recoveryInFlight;
  } finally {
    recoveryInFlight = null;
  }
}

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): never {
  if (isFirestoreInternalAssertionError(error)) {
    void recoverFirestoreClient();
  }
  const currentUser = auth?.currentUser;
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: currentUser?.uid,
      email: currentUser?.email,
      emailVerified: currentUser?.emailVerified,
      isAnonymous: currentUser?.isAnonymous,
      tenantId: currentUser?.tenantId,
      providerInfo:
        currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

export function isFirestoreOfflineError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const errObj = error as { code?: unknown; message?: unknown };
  const code = typeof errObj.code === 'string' ? errObj.code.toLowerCase() : '';
  const msg = typeof errObj.message === 'string' ? errObj.message.toLowerCase() : '';
  if (code === 'permission-denied' || msg.includes('missing or insufficient permissions')) {
    return false;
  }
  return (
    code === 'unavailable' ||
    msg.includes('client is offline') ||
    msg.includes('could not reach cloud firestore backend') ||
    msg.includes('network error') ||
    msg.includes('failed to fetch')
  );
}

let connectionTested = false;
export async function testConnection(): Promise<void> {
  if (!db || connectionTested) return;
  if (typeof navigator !== 'undefined' && !navigator.onLine) return;
  connectionTested = true;
  try {
    const timeoutPromise = new Promise<never>((_, reject) => {
      setTimeout(() => reject(new Error('connection timeout')), 2500);
    });
    await Promise.race([getDocFromServer(doc(db, 'test', 'connection')), timeoutPromise]);
  } catch (error) {
    if (isFirestoreInternalAssertionError(error)) {
      connectionTested = false;
      void recoverFirestoreClient();
      return;
    }
    if (isFirestoreOfflineError(error)) {
      console.warn('Firestore backend unreachable; operating in local encrypted vault mode.');
    }
  }
}

export {
  GoogleAuthProvider,
  signInWithPopup,
  signInWithCredential,
  signOut,
  updateProfile,
  deleteUser,
  onAuthStateChanged,
  enableNetwork,
  disableNetwork,
};
export type { AuthCredential, FirebaseError, User, UserCredential };
