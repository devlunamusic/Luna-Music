import {
  AlertCircle,
  CheckCircle2,
  ExternalLink,
  Loader2,
  ShieldCheck,
  X,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import {
  auth,
  firebaseAppConfig,
  isFirebaseConfigured,
  signInWithGoogle,
  signInWithGoogleTokens,
  type User,
} from '../lib/firebase';
import {
  ensureUserProfile,
  setCachedCanonicalUid,
} from '../lib/userDataService';
import {
  awaitDesktopGoogleOAuth,
  cancelDesktopGoogleOAuth,
  isTauriRuntime,
  openDesktopOAuthUrl,
  startDesktopGoogleOAuth,
} from '../lib/vaultBridge';

interface AuthModalProps {
  isOpen: boolean;
  user: User | null;
  onClose: () => void;
  onUserUpdated?: () => void;
  likedCount?: number;
  playlistsCount?: number;
  searchHistoryCount?: number;
  streamHistoryCount?: number;
}

function GoogleMark() {
  return (
    <svg
      width="18"
      height="18"
      viewBox="0 0 24 24"
      aria-hidden="true"
      className="shrink-0"
    >
      <path
        fill="#4285F4"
        d="M23.745 12.27c0-.7-.06-1.4-.19-2.07H12v4.51h6.6c-.29 1.52-1.14 2.82-2.4 3.68v3.05h3.88c2.27-2.09 3.665-5.17 3.665-9.17Z"
      />
      <path
        fill="#34A853"
        d="M12 24c3.24 0 5.95-1.08 7.93-2.91l-3.88-3.05c-1.08.72-2.45 1.16-4.05 1.16-3.12 0-5.77-2.11-6.72-4.96H1.29v3.14C3.26 21.3 7.31 24 12 24Z"
      />
      <path
        fill="#FBBC05"
        d="M5.28 14.24c-.24-.72-.38-1.49-.38-2.24s.14-1.52.38-2.24V6.62H1.29C.47 8.24 0 10.06 0 12s.47 3.76 1.29 5.38l3.99-3.14Z"
      />
      <path
        fill="#EA4335"
        d="M12 4.75c1.77 0 3.35.61 4.6 1.8l3.42-3.42C17.95 1.19 15.24 0 12 0 7.31 0 3.26 2.7 1.29 6.62l3.99 3.14c.95-2.85 3.6-4.96 6.72-4.96Z"
      />
    </svg>
  );
}

function getAuthErrorCode(err: unknown): string {
  return typeof err === 'object' && err && 'code' in err
    ? String((err as { code?: unknown }).code)
    : '';
}

function formatGoogleAuthError(err: unknown): string {
  const code = getAuthErrorCode(err);
  switch (code) {
    case 'auth/popup-closed-by-user':
      return 'Google sign-in was cancelled before finishing. Click Continue with Google to try again.';
    case 'auth/cancelled-popup-request':
      return 'Another sign-in window was already open. Click Continue with Google to try again.';
    case 'auth/popup-blocked':
      return 'Your browser blocked the sign-in popup inside the embedded view. Open Luna Music in your browser to sign in cleanly.';
    case 'auth/unauthorized-domain':
      return 'This app origin is not authorized for Google Sign-In in Firebase Console → Authentication → Settings.';
    case 'auth/operation-not-allowed':
      return 'Google sign-in is not enabled in Firebase Console → Authentication → Sign-in method.';
    case 'auth/account-exists-with-different-credential':
      return 'An account with this email already exists with another sign-in provider.';
    case 'auth/too-many-requests':
      return 'Too many attempts. Please wait a moment and try again.';
    case 'auth/network-request-failed':
      return 'Network request failed while contacting Google authentication servers. Check your connection and try again.';
    default:
      return err instanceof Error ? err.message : 'Google sign-in failed. Please try again.';
  }
}

export function AuthModal({
  isOpen,
  user,
  onClose,
  onUserUpdated,
}: AuthModalProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [popupBlockedInFrame, setPopupBlockedInFrame] = useState(false);
  const [desktopOAuthSession, setDesktopOAuthSession] = useState<{
    sessionId: string;
    authUrl: string;
  } | null>(null);
  const [avatarFailed, setAvatarFailed] = useState(false);

  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const onUserUpdatedRef = useRef(onUserUpdated);
  onUserUpdatedRef.current = onUserUpdated;

  const wasOpenRef = useRef(false);
  const openedWhileSignedInRef = useRef(false);
  const signInInProgressRef = useRef(false);
  const activeOAuthSessionIdRef = useRef<string | null>(null);

  useEffect(() => {
    if (isOpen && !wasOpenRef.current) {
      openedWhileSignedInRef.current = Boolean(user);
      signInInProgressRef.current = false;
      setError(null);
      setPopupBlockedInFrame(false);
      setDesktopOAuthSession(null);
      setBusy(false);
      setAvatarFailed(false);
    }
    if (!isOpen) {
      openedWhileSignedInRef.current = false;
      signInInProgressRef.current = false;
      const pendingSessionId = activeOAuthSessionIdRef.current;
      activeOAuthSessionIdRef.current = null;
      setDesktopOAuthSession(null);
      if (pendingSessionId) {
        void cancelDesktopGoogleOAuth(pendingSessionId);
      }
    }
    wasOpenRef.current = isOpen;
  }, [isOpen, user]);

  useEffect(() => {
    if (!user && openedWhileSignedInRef.current) {
      openedWhileSignedInRef.current = false;
    }
  }, [user]);

  useEffect(() => {
    if (
      isOpen &&
      user &&
      !openedWhileSignedInRef.current &&
      !signInInProgressRef.current
    ) {
      onCloseRef.current();
    }
  }, [isOpen, user]);

  useEffect(() => {
    if (!isOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onCloseRef.current();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isOpen]);

  if (!isOpen) return null;

  // Signed-in Google Account summary dialog
  if (user && openedWhileSignedInRef.current) {
    const liveUser = auth?.currentUser || user;
    const displayName =
      liveUser.displayName || liveUser.email?.split('@')[0] || 'Luna Listener';
    const initial = displayName.trim().charAt(0).toUpperCase() || 'L';

    return (
      <div
        className="fixed inset-0 z-[70] bg-black/75 backdrop-blur-sm flex items-center justify-center p-4"
        onClick={onClose}
      >
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Google Account Security"
          onClick={(e) => e.stopPropagation()}
          className="w-full max-w-md rounded-2xl bg-[#141414] border border-white/10 shadow-2xl overflow-hidden text-white"
        >
          <div className="px-6 py-4 border-b border-white/10 flex items-center justify-between">
            <div className="flex items-center gap-2.5">
              <img src="/luna-icon.ico" alt="" className="w-5 h-5 object-contain" />
              <h2
                className="text-base font-semibold tracking-tight"
                style={{ fontFamily: 'var(--font-display)' }}
              >
                Google Account
              </h2>
            </div>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close modal"
              className="w-8 h-8 rounded-lg flex items-center justify-center text-zinc-400 hover:text-white hover:bg-white/10 cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          <div className="p-6 flex flex-col gap-4">
            <div className="p-4 rounded-xl bg-black/50 border border-white/10 flex items-center gap-3.5">
              <div className="w-11 h-11 rounded-xl bg-[#242424] border border-white/10 flex items-center justify-center overflow-hidden shrink-0">
                {liveUser.photoURL && !avatarFailed ? (
                  <img
                    src={liveUser.photoURL}
                    alt={displayName}
                    referrerPolicy="no-referrer"
                    onError={() => setAvatarFailed(true)}
                    className="w-full h-full object-cover"
                  />
                ) : (
                  <span className="text-base font-semibold text-white">{initial}</span>
                )}
              </div>
              <div className="min-w-0 flex-1">
                <p className="text-sm font-semibold text-white truncate">{displayName}</p>
                <p className="text-xs text-zinc-400 truncate mt-0.5">
                  {liveUser.email || 'Connected Google account'}
                </p>
              </div>
              <span className="inline-flex items-center gap-1 text-[11px] font-medium text-emerald-400 shrink-0">
                <CheckCircle2 className="w-3.5 h-3.5" />
                Verified
              </span>
            </div>

            <div className="p-3.5 rounded-xl bg-[#1A1A1A] border border-white/10 flex items-center gap-3">
              <div className="w-8 h-8 rounded-lg bg-white/10 flex items-center justify-center text-zinc-200 shrink-0">
                <ShieldCheck className="w-4 h-4" />
              </div>
              <div className="min-w-0">
                <p className="text-xs font-semibold text-white">Signed in with Google</p>
                <p className="text-[11px] text-zinc-400 mt-0.5 leading-relaxed">
                  Authentication and account recovery are protected by Google Sign-In.
                </p>
              </div>
            </div>

            <button
              type="button"
              onClick={onClose}
              className="h-10 rounded-xl bg-white text-black hover:bg-zinc-200 text-xs font-semibold flex items-center justify-center transition-colors cursor-pointer whitespace-nowrap shrink-0"
            >
              Done
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (user) return null;

  const finalizeSignedInUser = async (signedInUser: User) => {
    const profileRes = await ensureUserProfile(signedInUser, 'google').catch(() => null);
    if (profileRes) {
      setCachedCanonicalUid(signedInUser.uid, profileRes.canonicalUid);
    }
    await signedInUser.reload().catch(() => {});
    onUserUpdatedRef.current?.();
    signInInProgressRef.current = false;
    setBusy(false);
    onCloseRef.current();
  };

  const handleCancelDesktopOAuth = () => {
    const sid = activeOAuthSessionIdRef.current;
    activeOAuthSessionIdRef.current = null;
    setDesktopOAuthSession(null);
    signInInProgressRef.current = false;
    setBusy(false);
    if (sid) {
      void cancelDesktopGoogleOAuth(sid);
    }
  };

  const handleGoogleSignIn = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    setPopupBlockedInFrame(false);
    signInInProgressRef.current = true;
    try {
      if (!isFirebaseConfigured()) {
        throw new Error('Firebase authentication is not configured in this build.');
      }
      if (isTauriRuntime()) {
        const session = await startDesktopGoogleOAuth(
          (firebaseAppConfig || {}) as Record<string, unknown>
        );
        activeOAuthSessionIdRef.current = session.sessionId;
        setDesktopOAuthSession(session);
        const tokens = await awaitDesktopGoogleOAuth(session.sessionId);
        if (activeOAuthSessionIdRef.current !== session.sessionId) {
          return;
        }
        activeOAuthSessionIdRef.current = null;
        setDesktopOAuthSession(null);
        const cred = await signInWithGoogleTokens(tokens.idToken, tokens.accessToken);
        await finalizeSignedInUser(cred.user);
        return;
      }

      const cred = await signInWithGoogle();
      if (!cred) {
        // Browser is redirecting via signInWithRedirect
        return;
      }
      await finalizeSignedInUser(cred.user);
    } catch (err) {
      activeOAuthSessionIdRef.current = null;
      setDesktopOAuthSession(null);
      signInInProgressRef.current = false;
      const code = getAuthErrorCode(err);
      if (
        code === 'auth/popup-blocked' &&
        typeof window !== 'undefined' &&
        window.self !== window.top
      ) {
        setPopupBlockedInFrame(true);
      }
      setError(formatGoogleAuthError(err));
      setBusy(false);
    }
  };

  const browserLaunchUrl =
    typeof window !== 'undefined' ? window.location.href : '';

  return (
    <div
      className="fixed inset-0 z-[70] bg-black/75 backdrop-blur-sm flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Sign in to Luna Music"
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-md rounded-2xl bg-[#141414] border border-white/10 shadow-2xl overflow-hidden text-white"
      >
        <div className="px-6 py-4 border-b border-white/10 flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <img src="/luna-icon.ico" alt="" className="w-5 h-5 object-contain" />
            <h2
              className="text-base font-semibold tracking-tight"
              style={{ fontFamily: 'var(--font-display)' }}
            >
              Sign in to Luna Music
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close sign in modal"
            className="w-8 h-8 rounded-lg flex items-center justify-center text-zinc-400 hover:text-white hover:bg-white/10 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-6 flex flex-col gap-5">
          <div className="flex flex-col gap-1.5">
            <p className="text-sm font-medium text-white">
              Use your Google account to continue
            </p>
            <p className="text-xs text-zinc-400 leading-relaxed">
              Sign in to your existing account or create a new Luna Music account automatically with Google to sync liked songs, playlists, and listening history.
            </p>
          </div>

          {error && (
            <div className="p-3 rounded-xl bg-red-500/10 border border-red-500/25 text-xs text-red-200 flex flex-col gap-2.5">
              <div className="flex items-start gap-2.5">
                <AlertCircle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
                <span className="leading-relaxed">{error}</span>
              </div>
              {popupBlockedInFrame && browserLaunchUrl && (
                <a
                  href={browserLaunchUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center justify-center gap-1.5 h-9 px-3 rounded-lg bg-white text-black hover:bg-zinc-200 text-xs font-semibold transition-colors"
                >
                  <ExternalLink className="w-3.5 h-3.5" />
                  <span>Open in Browser Tab</span>
                </a>
              )}
            </div>
          )}

          {desktopOAuthSession ? (
            <div className="p-3.5 rounded-xl bg-[#1A1A1A] border border-white/10 flex flex-col gap-3">
              <div className="flex items-center gap-2.5">
                <Loader2 className="w-4 h-4 animate-spin text-white shrink-0" />
                <div className="min-w-0">
                  <p className="text-xs font-semibold text-white">
                    Complete Google Sign-In in your browser
                  </p>
                  <p className="text-[11px] text-zinc-400 mt-0.5">
                    Finish signing in inside the browser tab to return to Luna Music automatically.
                  </p>
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() =>
                    void openDesktopOAuthUrl(
                      desktopOAuthSession.authUrl,
                      desktopOAuthSession.sessionId,
                      false
                    )
                  }
                  className="h-8 px-3 rounded-lg bg-white text-black hover:bg-zinc-200 text-[11px] font-semibold inline-flex items-center gap-1.5 cursor-pointer"
                >
                  <ExternalLink className="w-3 h-3" />
                  <span>Open in Browser</span>
                </button>
                <button
                  type="button"
                  onClick={() =>
                    void openDesktopOAuthUrl(
                      desktopOAuthSession.authUrl,
                      desktopOAuthSession.sessionId,
                      true
                    )
                  }
                  className="h-8 px-3 rounded-lg bg-[#242424] text-zinc-200 hover:bg-[#303030] text-[11px] font-medium cursor-pointer"
                >
                  Open App Window
                </button>
                <button
                  type="button"
                  onClick={handleCancelDesktopOAuth}
                  className="h-8 px-3 rounded-lg text-zinc-400 hover:text-white hover:bg-white/10 text-[11px] font-medium cursor-pointer ml-auto"
                >
                  Cancel
                </button>
              </div>
            </div>
          ) : (
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleGoogleSignIn()}
              className="h-11 px-4 rounded-xl bg-white text-black hover:bg-zinc-200 text-xs sm:text-sm font-semibold flex items-center justify-center gap-2.5 transition-colors cursor-pointer disabled:opacity-50 whitespace-nowrap shrink-0"
            >
              {busy ? (
                <Loader2 className="w-4 h-4 animate-spin text-black" />
              ) : (
                <GoogleMark />
              )}
              <span>
                {busy
                  ? isTauriRuntime()
                    ? 'Opening browser sign-in...'
                    : 'Connecting to Google...'
                  : 'Continue with Google'}
              </span>
            </button>
          )}

          <p className="text-[11px] text-zinc-500 leading-relaxed text-center">
            New listeners get an account created automatically on first sign-in. Your library stays synced across devices.
          </p>
        </div>
      </div>
    </div>
  );
}
