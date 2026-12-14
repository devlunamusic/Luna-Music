import { initializeApp, type FirebaseError } from 'firebase/app';
import {
  getAuth,
  GoogleAuthProvider,
  signInWithPopup,
  signInWithCredential,
  signOut,
  updateProfile,
  deleteUser,
  onAuthStateChanged,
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
import firebaseConfig from '../../firebase-applet-config.json';

const app = initializeApp(firebaseConfig);
const databaseId =
  firebaseConfig.firestoreDatabaseId && firebaseConfig.firestoreDatabaseId !== '(default)'
    ? firebaseConfig.firestoreDatabaseId
    : undefined;

function createFirestoreDb(): Firestore {
  try {
    return initializeFirestore(
      app,
      {
        experimentalForceLongPolling: true,
        ignoreUndefinedProperties: true,
      },
      databaseId
    );
  } catch {
    return databaseId ? getFirestore(app, databaseId) : getFirestore(app);
  }
}

export let db: Firestore = createFirestoreDb();
setLogLevel('silent');
export const auth = getAuth(app);

export const googleProvider = new GoogleAuthProvider();
googleProvider.addScope('email');
googleProvider.addScope('profile');
googleProvider.setCustomParameters({ prompt: 'select_account' });

export async function signInWithGoogle(): Promise<UserCredential> {
  return signInWithPopup(auth, googleProvider);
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
  if (recoveryInFlight) return recoveryInFlight;
  const now = Date.now();
  if (now - lastRecoveryAt < 1500) {
    return db;
  }
  lastRecoveryAt = now;
  recoveryInFlight = (async () => {
    try {
      await terminate(db).catch(() => {});
    } catch {
      // ignore termination failure
    }
    db = createFirestoreDb();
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
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo:
        auth.currentUser?.providerData?.map((provider) => ({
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
  if (connectionTested) return;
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
