import {
  AlertCircle,
  AppWindow,
  CheckCircle2,
  ExternalLink,
  Loader2,
  X,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import {
  auth,
  firebaseConfig,
  GoogleAuthProvider,
  googleProvider,
  signInWithCredential,
  signInWithPopup,
  signInWithRedirect,
  signOut,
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
  // Optional backwards-compatibility props
  likedCount?: number;
  playlistsCount?: number;
  searchHistoryCount?: number;
  streamHistoryCount?: number;
}

function GoogleMark() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true" className="shrink-0">
      <path
        fill="#4285F4"
        d="M23.745 12.27c0-.7-.06-1.4-.19-2.07H12v4.51h6.6c-.29 1.52-1.14 2.82-2.4 3.68v3.05h3.88c2.27-2.09 3.665-5.17 3.665-9.17Z"
      />
      <path
        fill="#34A853"
        d="M12 24c3.3 0 6.08-1.09 8.11-2.96l-3.88-3.05c-1.08.72-2.46 1.15-4.23 1.15-3.25 0-6-2.19-6.98-5.14H1.02v3.14C3.04 21.15 7.21 24 12 24Z"
      />
      <path
        fill="#FBBC05"
        d="M5.02 14c-.25-.72-.39-1.49-.39-2.29s.14-1.57.39-2.29V6.28H1.02C.37 7.57 0 9.04 0 11.71s.37 4.14 1.02 5.43L5.02 14Z"
      />
      <path
        fill="#EA4335"
        d="M12 4.75c1.79 0 3.4.62 4.67 1.83l3.5-3.5C18.07 1.19 15.29 0 12 0 7.21 0 3.04 2.85 1.02 6.28l4 3.14C6 6.94 8.75 4.75 12 4.75Z"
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
    case 'auth/operation-not-allowed':
      return 'Google Sign-In is not enabled in Firebase Authentication yet. Enable Google under Authentication → Sign-in method.';
    case 'auth/popup-blocked':
      return 'Your browser blocked the Google sign-in window. Allow pop-ups for this site and click Continue with Google again.';
    case 'auth/popup-closed-by-user':
    case 'auth/cancelled-popup-request':
      return 'The Google sign-in window was closed before finishing. Click Continue with Google to open it again.';
    case 'auth/unauthorized-domain':
      return 'This domain is not authorized for Google Sign-In in Firebase Authentication → Settings → Authorized domains.';
    case 'auth/account-exists-with-different-credential':
      return 'This email is linked to another sign-in credential. Please try signing in with Google again.';
    case 'auth/network-request-failed':
      return 'Network request failed while contacting Google authentication servers. Check your connection and try again.';
    default:
      return err instanceof Error ? err.message : 'Unable to complete Google sign-in.';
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
  const [info, setInfo] = useState<string | null>(null);
  const [desktopSession, setDesktopSession] = useState<{
    sessionId: string;
    authUrl: string;
  } | null>(null);

  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const onUserUpdatedRef = useRef(onUserUpdated);
  onUserUpdatedRef.current = onUserUpdated;

  const wasOpenRef = useRef(false);
  const openedWhileSignedInRef = useRef(false);
  const popupInFlightRef = useRef(false);
  const activeSessionIdRef = useRef<string | null>(null);

  useEffect(() => {
    if (isOpen && !wasOpenRef.current) {
      const live = auth.currentUser || user;
      openedWhileSignedInRef.current = Boolean(live);
      setError(null);
      setInfo(null);
      setBusy(false);
      setDesktopSession(null);
    }
    if (!isOpen && wasOpenRef.current) {
      openedWhileSignedInRef.current = false;
      popupInFlightRef.current = false;
      const pendingSid = activeSessionIdRef.current;
      activeSessionIdRef.current = null;
      setDesktopSession(null);
      if (pendingSid) {
        void cancelDesktopGoogleOAuth(pendingSid);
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
    if (isOpen && user && !openedWhileSignedInRef.current) {
      onCloseRef.current();
    }
  }, [isOpen, user]);

  useEffect(() => {
    if (!isOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onCloseRef.current();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isOpen]);

  if (!isOpen) return null;

  // Signed-in Google Account Dialog
  if (user && openedWhileSignedInRef.current) {
    const liveUser = auth.currentUser || user;
    const displayName =
      liveUser.displayName || liveUser.email?.split('@')[0] || 'Luna Listener';
    const initial = displayName.trim().charAt(0).toUpperCase() || 'L';

    const handleSignOutClick = async () => {
      if (busy) return;
      setBusy(true);
      setError(null);
      try {
        await signOut(auth);
        onClose();
      } catch (err) {
        setError(formatGoogleAuthError(err));
      } finally {
        setBusy(false);
      }
    };

    return (
      <div
        className="fixed inset-0 z-[70] bg-black/75 backdrop-blur-sm flex items-center justify-center p-4"
        onClick={onClose}
      >
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Google Account"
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
            {error && (
              <div className="p-3 rounded-xl bg-red-500/10 border border-red-500/25 text-xs text-red-200 flex items-start gap-2.5">
                <AlertCircle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
                <span className="leading-relaxed">{error}</span>
              </div>
            )}

            <div className="p-4 rounded-xl bg-black/50 border border-white/10 flex items-center gap-3.5">
              {liveUser.photoURL ? (
                <img
                  src={liveUser.photoURL}
                  alt={displayName}
                  referrerPolicy="no-referrer"
                  className="w-11 h-11 rounded-xl object-cover border border-white/15 shrink-0"
                />
              ) : (
                <div className="w-11 h-11 rounded-xl bg-[#242424] border border-white/15 flex items-center justify-center text-base font-semibold text-white shrink-0">
                  {initial}
                </div>
              )}
              <div className="min-w-0 flex-1">
                <p className="text-sm font-semibold text-white truncate">{displayName}</p>
                <p className="text-xs text-zinc-400 truncate mt-0.5">
                  {liveUser.email || 'Google account connected'}
                </p>
              </div>
              <span className="inline-flex items-center gap-1 text-[11px] font-medium text-emerald-400 shrink-0">
                <CheckCircle2 className="w-3.5 h-3.5" />
                Connected
              </span>
            </div>

            <div className="p-3.5 rounded-xl bg-[#1A1A1A] border border-white/10 flex items-center justify-between gap-3">
              <div className="flex items-center gap-3 min-w-0">
                <div className="w-8 h-8 rounded-lg bg-white flex items-center justify-center shrink-0">
                  <GoogleMark />
                </div>
                <div className="min-w-0">
                  <p className="text-xs font-semibold text-white">Google Sign-In</p>
                  <p className="text-[11px] text-zinc-400 truncate">
                    Used to sign in and sync your Luna Music library
                  </p>
                </div>
              </div>
            </div>

            <div className="flex items-center justify-end gap-2 pt-1">
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleSignOutClick()}
                className="h-9 px-4 rounded-xl bg-white/10 hover:bg-white/15 text-xs font-medium text-white cursor-pointer disabled:opacity-50 transition-colors"
              >
                {busy ? 'Signing out...' : 'Sign out'}
              </button>
              <button
                type="button"
                onClick={onClose}
                className="h-9 px-4 rounded-xl bg-white text-black hover:bg-zinc-200 text-xs font-semibold cursor-pointer transition-colors"
              >
                Done
              </button>
            </div>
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
    onUserUpdatedRef.current?.();
    setBusy(false);
    setDesktopSession(null);
    activeSessionIdRef.current = null;
    onClose();
  };

  const handleDesktopGoogleSignIn = async () => {
    if (busy || popupInFlightRef.current) return;
    popupInFlightRef.current = true;
    setBusy(true);
    setError(null);
    setInfo('Opening Google sign-in in your browser...');

    try {
      const started = await startDesktopGoogleOAuth(firebaseConfig);
      activeSessionIdRef.current = started.sessionId;
      setDesktopSession(started);

      const tokens = await awaitDesktopGoogleOAuth(started.sessionId);
      if (activeSessionIdRef.current !== started.sessionId) {
        return;
      }
      const credential = GoogleAuthProvider.credential(tokens.idToken, tokens.accessToken);
      const userCred = await signInWithCredential(auth, credential);
      await finalizeSignedInUser(userCred.user);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/cancelled/i.test(msg)) {
        setInfo('Google sign-in cancelled. Click Continue with Google whenever you are ready.');
      } else {
        setError(formatGoogleAuthError(err));
        setInfo(null);
      }
      setBusy(false);
      setDesktopSession(null);
      activeSessionIdRef.current = null;
    } finally {
      popupInFlightRef.current = false;
    }
  };

  const handleGoogleClick = () => {
    if (busy || popupInFlightRef.current) return;

    if (isTauriRuntime()) {
      void handleDesktopGoogleSignIn();
      return;
    }

    // IMPORTANT: Call signInWithPopup synchronously with zero awaits before it
    // so the browser preserves the user-gesture activation and does not block the popup.
    popupInFlightRef.current = true;
    setBusy(true);
    setError(null);
    setInfo('Complete sign-in in the Google window...');

    signInWithPopup(auth, googleProvider)
      .then((userCred) => finalizeSignedInUser(userCred.user))
      .catch(async (err) => {
        const code = getAuthErrorCode(err);
        if (code === 'auth/popup-blocked') {
          let isTopLevel = true;
          try {
            isTopLevel = window.self === window.top;
          } catch {
            isTopLevel = false;
          }
          if (isTopLevel) {
            setInfo('Pop-up blocked — redirecting to Google Sign-In...');
            try {
              await signInWithRedirect(auth, googleProvider);
              return;
            } catch (redirectErr) {
              setError(formatGoogleAuthError(redirectErr));
              setInfo(null);
              setBusy(false);
              popupInFlightRef.current = false;
              return;
            }
          }
        }
        setError(formatGoogleAuthError(err));
        setInfo(null);
        setBusy(false);
        popupInFlightRef.current = false;
      });
  };

  const handleCancelDesktopOAuth = () => {
    const sid = activeSessionIdRef.current;
    activeSessionIdRef.current = null;
    setDesktopSession(null);
    setBusy(false);
    setInfo(null);
    if (sid) {
      void cancelDesktopGoogleOAuth(sid);
    }
  };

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
          <div className="text-center flex flex-col gap-1.5">
            <p className="text-sm font-medium text-white">
              Continue with Google to sign in or create an account
            </p>
            <p className="text-xs text-zinc-400 leading-relaxed">
              Your liked songs, playlists, subscribed artists, and listening history stay synced across your sessions.
            </p>
          </div>

          {error && (
            <div className="p-3 rounded-xl bg-red-500/10 border border-red-500/25 text-xs text-red-200 flex items-start gap-2.5">
              <AlertCircle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
              <span className="leading-relaxed">{error}</span>
            </div>
          )}

          {info && (
            <div className="p-3 rounded-xl bg-white/10 border border-white/15 text-xs text-zinc-100 flex items-start gap-2.5">
              {busy ? (
                <Loader2 className="w-4 h-4 text-white shrink-0 mt-0.5 animate-spin" />
              ) : (
                <CheckCircle2 className="w-4 h-4 text-white shrink-0 mt-0.5" />
              )}
              <span className="leading-relaxed">{info}</span>
            </div>
          )}

          <button
            type="button"
            disabled={busy}
            onClick={handleGoogleClick}
            className="h-11 rounded-xl bg-white text-black hover:bg-zinc-200 text-xs font-semibold flex items-center justify-center gap-2.5 transition-colors cursor-pointer disabled:opacity-60"
          >
            {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <GoogleMark />}
            <span>{busy ? 'Waiting for Google sign-in...' : 'Continue with Google'}</span>
          </button>

          {desktopSession && (
            <div className="p-3.5 rounded-xl bg-black/50 border border-white/10 flex flex-col gap-2.5">
              <p className="text-[11px] text-zinc-400 leading-relaxed">
                Didn&apos;t see the Google sign-in window open? Open it directly below:
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() =>
                    void openDesktopOAuthUrl(
                      desktopSession.authUrl,
                      desktopSession.sessionId,
                      true
                    )
                  }
                  className="h-8 px-3 rounded-lg bg-white/15 hover:bg-white/20 text-[11px] font-medium text-white inline-flex items-center gap-1.5 cursor-pointer transition-colors"
                >
                  <AppWindow className="w-3.5 h-3.5" />
                  <span>Open in app window</span>
                </button>
                <button
                  type="button"
                  onClick={() =>
                    void openDesktopOAuthUrl(
                      desktopSession.authUrl,
                      desktopSession.sessionId,
                      false
                    )
                  }
                  className="h-8 px-3 rounded-lg bg-white/10 hover:bg-white/15 text-[11px] font-medium text-zinc-200 inline-flex items-center gap-1.5 cursor-pointer transition-colors"
                >
                  <ExternalLink className="w-3.5 h-3.5" />
                  <span>Reopen browser</span>
                </button>
                <button
                  type="button"
                  onClick={handleCancelDesktopOAuth}
                  className="h-8 px-3 rounded-lg text-[11px] font-medium text-zinc-400 hover:text-white cursor-pointer transition-colors ml-auto"
                >
                  Cancel
                </button>
              </div>
            </div>
          )}

          <p className="text-[11px] text-zinc-500 leading-relaxed text-center">
            Only Google accounts are supported for signing in to Luna Music.
          </p>
        </div>
      </div>
    </div>
  );
}
