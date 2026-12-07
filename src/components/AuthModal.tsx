import {
  AlertCircle,
  CheckCircle2,
  Eye,
  EyeOff,
  Loader2,
  LogOut,
  Mail,
  RefreshCw,
  ShieldCheck,
  User as UserIcon,
  X,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import {
  auth,
  createUserWithEmailAndPassword,
  googleProvider,
  sendEmailVerification,
  sendPasswordResetEmail,
  signInWithEmailAndPassword,
  signInWithPopup,
  signOut,
  updateProfile,
  type User,
} from '../lib/firebase';
import { ensureUserProfile } from '../lib/userDataService';

interface AuthModalProps {
  isOpen: boolean;
  user: User | null;
  likedCount: number;
  playlistsCount: number;
  searchHistoryCount: number;
  streamHistoryCount: number;
  onClose: () => void;
  onVerificationRefreshed: (user: User) => Promise<void>;
}

function GoogleMark() {
  return (
    <svg viewBox="0 0 24 24" className="w-4 h-4 shrink-0" aria-hidden="true">
      <path
        fill="#EA4335"
        d="M12 10.2v3.9h5.5c-.24 1.25-.96 2.31-2.04 3.02l3.3 2.56c1.92-1.77 3.04-4.38 3.04-7.48 0-.72-.06-1.41-.19-2.08H12Z"
      />
      <path
        fill="#34A853"
        d="M12 22c2.75 0 5.06-.91 6.75-2.47l-3.3-2.56c-.91.61-2.08.98-3.45.98-2.65 0-4.89-1.79-5.69-4.2H2.9v2.64A10 10 0 0 0 12 22Z"
      />
      <path
        fill="#4A90E2"
        d="M6.31 13.75A6.01 6.01 0 0 1 6 12c0-.61.11-1.2.31-1.75V7.61H2.9A10 10 0 0 0 2 12c0 1.61.39 3.14.9 4.39l3.41-2.64Z"
      />
      <path
        fill="#FBBC05"
        d="M12 6.05c1.5 0 2.84.52 3.9 1.53l2.92-2.92C17.05 3.01 14.74 2 12 2A10 10 0 0 0 2.9 7.61l3.41 2.64c.8-2.41 3.04-4.2 5.69-4.2Z"
      />
    </svg>
  );
}

function formatAuthError(err: unknown): string {
  const code =
    typeof err === 'object' && err && 'code' in err
      ? String((err as { code?: unknown }).code)
      : '';
  switch (code) {
    case 'auth/operation-not-allowed':
      return 'Email/Password sign-in is not enabled in your Firebase project yet. Enable it in Firebase Console → Authentication → Sign-in method, or use Google Login.';
    case 'auth/invalid-credential':
    case 'auth/wrong-password':
    case 'auth/user-not-found':
      return 'Incorrect email or password. Please check your credentials and try again.';
    case 'auth/email-already-in-use':
      return 'An account with this email already exists. Try signing in instead.';
    case 'auth/weak-password':
      return 'Password must be at least 6 characters long.';
    case 'auth/invalid-email':
      return 'Please enter a valid email address.';
    case 'auth/popup-closed-by-user':
      return 'Sign-in popup was closed before completing.';
    case 'auth/popup-blocked':
      return 'Sign-in popup was blocked. Please allow popups for this window and try again.';
    case 'auth/too-many-requests':
      return 'Too many attempts. Please wait a moment and try again.';
    case 'auth/unauthorized-domain':
      return 'This app origin is not authorized for Google Sign-In in Firebase Console → Authentication → Settings → Authorized domains. Use Email/Password sign-in or add localhost/tauri.localhost.';
    case 'auth/network-request-failed':
      return 'Network request failed while contacting authentication servers. Check your internet connection and try again.';
    case 'auth/operation-not-supported-in-this-environment':
      return 'Google Sign-In popup is not supported in this desktop webview context. Please sign in with Email & Password instead.';
    default:
      return err instanceof Error ? err.message : 'Authentication failed.';
  }
}

export function AuthModal({
  isOpen,
  user,
  likedCount,
  playlistsCount,
  searchHistoryCount,
  streamHistoryCount,
  onClose,
  onVerificationRefreshed,
}: AuthModalProps) {
  const [mode, setMode] = useState<'signin' | 'signup'>('signin');
  const [displayName, setDisplayName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);

  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!isOpen) return;
    setError(null);
    setInfo(null);
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onCloseRef.current();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isOpen]);

  if (!isOpen) return null;

  const handleGoogleLogin = async () => {
    setBusy(true);
    setError(null);
    setInfo(null);
    try {
      const cred = await signInWithPopup(auth, googleProvider);
      try {
        await ensureUserProfile(cred.user, 'google');
      } catch {
        // App.tsx handles background profile/cloud sync retries and error reporting
      }
      onClose();
    } catch (err) {
      setError(formatAuthError(err));
    } finally {
      setBusy(false);
    }
  };

  const handleEmailSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!email.trim() || !password) return;
    setBusy(true);
    setError(null);
    setInfo(null);
    try {
      if (mode === 'signup') {
        const cred = await createUserWithEmailAndPassword(auth, email.trim(), password);
        const cleanName = displayName.trim() || email.trim().split('@')[0] || 'Luna Listener';
        await updateProfile(cred.user, { displayName: cleanName });
        await sendEmailVerification(cred.user);
        setInfo(
          'Account created. Check your inbox and verify your email address to enable cloud syncing.'
        );
      } else {
        const cred = await signInWithEmailAndPassword(auth, email.trim(), password);
        if (cred.user.emailVerified) {
          try {
            await ensureUserProfile(cred.user, 'password');
          } catch {
            // App.tsx handles background profile/cloud sync retries and error reporting
          }
          onClose();
        } else {
          setInfo('Signed in. Please verify your email address to activate cloud database sync.');
        }
      }
    } catch (err) {
      setError(formatAuthError(err));
    } finally {
      setBusy(false);
    }
  };

  const handleResetPassword = async () => {
    if (!email.trim()) {
      setError('Enter your email address above first to receive a password reset link.');
      return;
    }
    setBusy(true);
    setError(null);
    setInfo(null);
    try {
      await sendPasswordResetEmail(auth, email.trim());
      setInfo(`Password reset link sent to ${email.trim()}.`);
    } catch (err) {
      setError(formatAuthError(err));
    } finally {
      setBusy(false);
    }
  };

  const handleResendVerification = async () => {
    if (!user) return;
    setBusy(true);
    setError(null);
    setInfo(null);
    try {
      await sendEmailVerification(user);
      setInfo(`Verification email re-sent to ${user.email}.`);
    } catch (err) {
      setError(formatAuthError(err));
    } finally {
      setBusy(false);
    }
  };

  const handleCheckVerification = async () => {
    if (!user) return;
    setBusy(true);
    setError(null);
    setInfo(null);
    try {
      await user.reload();
      await user.getIdToken(true);
      const refreshed = auth.currentUser;
      if (refreshed?.emailVerified) {
        await ensureUserProfile(refreshed, 'password');
        await onVerificationRefreshed(refreshed);
        setInfo('Email verified! Personal cloud sync is now active.');
      } else {
        setError('Email is still not verified yet. Please click the link sent to your inbox.');
      }
    } catch (err) {
      setError(formatAuthError(err));
    } finally {
      setBusy(false);
    }
  };

  const handleSignOut = async () => {
    setBusy(true);
    setError(null);
    try {
      await signOut(auth);
      onClose();
    } catch (err) {
      setError(formatAuthError(err));
    } finally {
      setBusy(false);
    }
  };

  const providerId = user?.providerData?.[0]?.providerId === 'google.com' ? 'Google' : 'Email & Password';

  return (
    <div
      className="fixed inset-0 z-[70] bg-black/75 backdrop-blur-sm flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={user ? 'Account Settings' : 'Sign in to Luna Music'}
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
              {user ? 'Your Luna Account' : mode === 'signin' ? 'Sign in to Luna Music' : 'Create Account'}
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close account modal"
            className="w-8 h-8 rounded-lg flex items-center justify-center text-zinc-400 hover:text-white hover:bg-white/10 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-6 flex flex-col gap-5">
          {error && (
            <div className="p-3 rounded-xl bg-red-500/10 border border-red-500/25 text-xs text-red-200 flex items-start gap-2.5">
              <AlertCircle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
              <span className="leading-relaxed">{error}</span>
            </div>
          )}

          {info && (
            <div className="p-3 rounded-xl bg-white/10 border border-white/15 text-xs text-zinc-100 flex items-start gap-2.5">
              <CheckCircle2 className="w-4 h-4 text-white shrink-0 mt-0.5" />
              <span className="leading-relaxed">{info}</span>
            </div>
          )}

          {user ? (
            <>
              <div className="flex items-center gap-4">
                {user.photoURL ? (
                  <img
                    src={user.photoURL}
                    alt={user.displayName || 'User'}
                    referrerPolicy="no-referrer"
                    className="w-14 h-14 rounded-full object-cover border border-white/15 shrink-0"
                  />
                ) : (
                  <div className="w-14 h-14 rounded-full bg-white/10 border border-white/15 flex items-center justify-center text-lg font-semibold shrink-0">
                    {(user.displayName || user.email || 'L').charAt(0).toUpperCase()}
                  </div>
                )}
                <div className="min-w-0 flex-1">
                  <p className="text-base font-semibold text-white truncate">
                    {user.displayName || user.email?.split('@')[0] || 'Luna Listener'}
                  </p>
                  <p className="text-xs text-zinc-400 truncate mt-0.5">{user.email}</p>
                  <p className="text-[11px] text-zinc-500 mt-1">Signed in with {providerId}</p>
                </div>
              </div>

              {user.emailVerified ? (
                <div className="p-3.5 rounded-xl bg-white/[0.04] border border-white/10 flex items-center gap-2.5 text-xs text-zinc-200">
                  <ShieldCheck className="w-4 h-4 text-white shrink-0" />
                  <span>
                    Personal Firebase cloud sync active for liked songs, playlists, searches &amp; stream history.
                  </span>
                </div>
              ) : (
                <div className="p-4 rounded-xl bg-white/[0.05] border border-white/15 flex flex-col gap-3">
                  <div className="flex items-start gap-2.5 text-xs text-zinc-200">
                    <Mail className="w-4 h-4 text-white shrink-0 mt-0.5" />
                    <span>
                      Verify your email address ({user.email}) to activate personal cloud syncing.
                    </span>
                  </div>
                  <div className="flex items-center gap-2 flex-wrap">
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleCheckVerification()}
                      className="h-8 px-3 rounded-lg bg-white text-black text-xs font-semibold hover:bg-zinc-200 flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                    >
                      <RefreshCw className={`w-3.5 h-3.5 ${busy ? 'animate-spin' : ''}`} />
                      <span>I Verified My Email</span>
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleResendVerification()}
                      className="h-8 px-3 rounded-lg bg-white/10 hover:bg-white/15 text-xs text-white cursor-pointer disabled:opacity-50"
                    >
                      Resend Link
                    </button>
                  </div>
                </div>
              )}

              <div className="grid grid-cols-2 gap-2.5 text-xs">
                <div className="p-3 rounded-xl bg-[#1A1A1A] border border-white/[0.06]">
                  <p className="text-zinc-400">Liked songs</p>
                  <p className="text-lg font-semibold font-mono tabular-nums mt-0.5">{likedCount}</p>
                </div>
                <div className="p-3 rounded-xl bg-[#1A1A1A] border border-white/[0.06]">
                  <p className="text-zinc-400">Your playlists</p>
                  <p className="text-lg font-semibold font-mono tabular-nums mt-0.5">{playlistsCount}</p>
                </div>
                <div className="p-3 rounded-xl bg-[#1A1A1A] border border-white/[0.06]">
                  <p className="text-zinc-400">Search history</p>
                  <p className="text-lg font-semibold font-mono tabular-nums mt-0.5">{searchHistoryCount}</p>
                </div>
                <div className="p-3 rounded-xl bg-[#1A1A1A] border border-white/[0.06]">
                  <p className="text-zinc-400">Stream history</p>
                  <p className="text-lg font-semibold font-mono tabular-nums mt-0.5">{streamHistoryCount}</p>
                </div>
              </div>

              <button
                type="button"
                disabled={busy}
                onClick={() => void handleSignOut()}
                className="h-10 px-4 rounded-xl bg-white/10 hover:bg-white/15 text-xs font-medium text-white flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50"
              >
                <LogOut className="w-4 h-4" />
                <span>Sign out</span>
              </button>
            </>
          ) : (
            <>
              <div className="grid grid-cols-2 p-1 rounded-xl bg-black/60 border border-white/10">
                <button
                  type="button"
                  onClick={() => {
                    setMode('signin');
                    setError(null);
                    setInfo(null);
                  }}
                  className={`h-8 rounded-lg text-xs font-medium cursor-pointer transition-colors ${
                    mode === 'signin' ? 'bg-white text-black' : 'text-zinc-400 hover:text-white'
                  }`}
                >
                  Sign in
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setMode('signup');
                    setError(null);
                    setInfo(null);
                  }}
                  className={`h-8 rounded-lg text-xs font-medium cursor-pointer transition-colors ${
                    mode === 'signup' ? 'bg-white text-black' : 'text-zinc-400 hover:text-white'
                  }`}
                >
                  Create account
                </button>
              </div>

              <button
                type="button"
                disabled={busy}
                onClick={() => void handleGoogleLogin()}
                className="h-10 px-4 rounded-xl bg-white text-black hover:bg-zinc-200 text-xs font-semibold flex items-center justify-center gap-2.5 transition-colors cursor-pointer disabled:opacity-50"
              >
                {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <GoogleMark />}
                <span>Continue with Google</span>
              </button>

              <div className="flex items-center gap-3 text-[11px] text-zinc-500">
                <span className="h-px flex-1 bg-white/10" />
                <span>or with email</span>
                <span className="h-px flex-1 bg-white/10" />
              </div>

              <form onSubmit={(e) => void handleEmailSubmit(e)} className="flex flex-col gap-3">
                {mode === 'signup' && (
                  <div className="flex flex-col gap-1">
                    <label className="text-xs text-zinc-400">Name</label>
                    <div className="relative">
                      <UserIcon className="w-3.5 h-3.5 text-zinc-500 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                      <input
                        type="text"
                        value={displayName}
                        onChange={(e) => setDisplayName(e.target.value)}
                        placeholder="Display name"
                        maxLength={120}
                        className="w-full h-10 pl-9 pr-3 rounded-xl bg-black border border-white/10 text-xs text-white placeholder:text-zinc-500 focus:outline-none focus:border-white/35"
                      />
                    </div>
                  </div>
                )}

                <div className="flex flex-col gap-1">
                  <label className="text-xs text-zinc-400">Email</label>
                  <div className="relative">
                    <Mail className="w-3.5 h-3.5 text-zinc-500 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                    <input
                      type="email"
                      required
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                      placeholder="you@example.com"
                      maxLength={320}
                      className="w-full h-10 pl-9 pr-3 rounded-xl bg-black border border-white/10 text-xs text-white placeholder:text-zinc-500 focus:outline-none focus:border-white/35"
                    />
                  </div>
                </div>

                <div className="flex flex-col gap-1">
                  <div className="flex items-center justify-between">
                    <label className="text-xs text-zinc-400">Password</label>
                    {mode === 'signin' && (
                      <button
                        type="button"
                        onClick={() => void handleResetPassword()}
                        className="text-[11px] text-zinc-400 hover:text-white cursor-pointer"
                      >
                        Forgot password?
                      </button>
                    )}
                  </div>
                  <div className="relative">
                    <input
                      type={showPassword ? 'text' : 'password'}
                      required
                      minLength={6}
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      placeholder="Minimum 6 characters"
                      className="w-full h-10 pl-3 pr-9 rounded-xl bg-black border border-white/10 text-xs text-white placeholder:text-zinc-500 focus:outline-none focus:border-white/35"
                    />
                    <button
                      type="button"
                      onClick={() => setShowPassword((s) => !s)}
                      aria-label={showPassword ? 'Hide password' : 'Show password'}
                      className="absolute right-2.5 top-1/2 -translate-y-1/2 text-zinc-400 hover:text-white cursor-pointer"
                    >
                      {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                    </button>
                  </div>
                </div>

                <button
                  type="submit"
                  disabled={busy}
                  className="h-10 mt-1 rounded-xl bg-white/15 hover:bg-white/25 text-xs font-semibold text-white flex items-center justify-center gap-2 transition-colors cursor-pointer disabled:opacity-50"
                >
                  {busy && <Loader2 className="w-4 h-4 animate-spin" />}
                  <span>{mode === 'signin' ? 'Sign in with Email' : 'Create Email Account'}</span>
                </button>
              </form>

              <p className="text-[11px] text-zinc-500 leading-relaxed text-center">
                Liked songs, created playlists, search history, and stream history stay personal to your signed-in account.
              </p>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
