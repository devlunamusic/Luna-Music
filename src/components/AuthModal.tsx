import {
  AlertCircle,
  CheckCircle2,
  Eye,
  EyeOff,
  KeyRound,
  Loader2,
  Mail,
  User as UserIcon,
  X,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import {
  auth,
  createUserWithEmailAndPassword,
  sendPasswordResetEmail,
  signInWithEmailAndPassword,
  updateProfile,
  type User,
} from '../lib/firebase';
import {
  ensureUserProfile,
  getCachedCanonicalUid,
  setCachedCanonicalUid,
} from '../lib/userDataService';

interface AuthModalProps {
  isOpen: boolean;
  user: User | null;
  onClose: () => void;
  // Optional backwards-compatibility props
  likedCount?: number;
  playlistsCount?: number;
  searchHistoryCount?: number;
  streamHistoryCount?: number;
}

function getAuthErrorCode(err: unknown): string {
  return typeof err === 'object' && err && 'code' in err
    ? String((err as { code?: unknown }).code)
    : '';
}

function formatAuthError(err: unknown): string {
  const code = getAuthErrorCode(err);
  switch (code) {
    case 'auth/operation-not-allowed':
      return 'Email/Password sign-in is not enabled in your Firebase project yet. Please enable Email/Password in Firebase Console → Authentication → Sign-in method.';
    case 'auth/invalid-credential':
    case 'auth/wrong-password':
    case 'auth/user-not-found':
      return 'Incorrect email or password. Please check your credentials and try again.';
    case 'auth/email-already-in-use':
      return 'An account with this email already exists. Switch to Sign in with your password.';
    case 'auth/weak-password':
      return 'Password must be at least 6 characters long.';
    case 'auth/invalid-email':
      return 'Please enter a valid email address.';
    case 'auth/too-many-requests':
      return 'Too many attempts. Please wait a moment and try again.';
    case 'auth/network-request-failed':
      return 'Network request failed while contacting authentication servers. Check your internet connection and try again.';
    default:
      return err instanceof Error ? err.message : 'Authentication failed.';
  }
}

export function AuthModal({
  isOpen,
  user,
  onClose,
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

  const wasOpenRef = useRef(false);
  const openedWhileSignedInRef = useRef(false);

  useEffect(() => {
    if (isOpen && !wasOpenRef.current) {
      openedWhileSignedInRef.current = Boolean(user);
      setError(null);
      setInfo(null);
      setBusy(false);
    }
    if (!isOpen) {
      openedWhileSignedInRef.current = false;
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
      if (e.key === 'Escape') onCloseRef.current();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isOpen]);

  if (!isOpen) return null;

  // Signed-in "Manage Sign-In Methods" mode
  if (user && openedWhileSignedInRef.current) {
    const liveUser = auth.currentUser || user;

    const handleSendReset = async () => {
      if (busy || !liveUser.email) return;
      setBusy(true);
      setError(null);
      setInfo(null);
      try {
        await sendPasswordResetEmail(auth, liveUser.email);
        setInfo(`Password reset link sent to ${liveUser.email}.`);
      } catch (err) {
        setError(formatAuthError(err));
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
          aria-label="Manage Account Security"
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
                Account Security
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

            {info && (
              <div className="p-3 rounded-xl bg-white/10 border border-white/15 text-xs text-zinc-100 flex items-start gap-2.5">
                <CheckCircle2 className="w-4 h-4 text-white shrink-0 mt-0.5" />
                <span className="leading-relaxed">{info}</span>
              </div>
            )}

            <div className="p-3.5 rounded-xl bg-black/50 border border-white/10">
              <p className="text-[11px] text-zinc-400">Account email</p>
              <p className="text-xs font-medium text-white mt-0.5 truncate">
                {liveUser.email || 'No email attached'}
              </p>
            </div>

            <div className="p-3.5 rounded-xl bg-[#1A1A1A] border border-white/10 flex items-center justify-between gap-3">
              <div className="flex items-center gap-3 min-w-0">
                <div className="w-8 h-8 rounded-lg bg-white/10 flex items-center justify-center text-zinc-200 shrink-0">
                  <KeyRound className="w-4 h-4" />
                </div>
                <div className="min-w-0">
                  <p className="text-xs font-semibold text-white">Password</p>
                  <p className="text-[11px] text-zinc-400 truncate">
                    Send a password reset link to your email
                  </p>
                </div>
              </div>
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleSendReset()}
                className="h-8 px-3 rounded-lg bg-white/10 hover:bg-white/15 text-xs font-medium text-white cursor-pointer disabled:opacity-50 transition-colors"
              >
                {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : 'Send reset'}
              </button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (user) return null;

  const [emailAlreadyInUse, setEmailAlreadyInUse] = useState(false);

  const handleEmailSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanEmail = email.trim();
    if (!cleanEmail || !password) return;
    setBusy(true);
    setError(null);
    setInfo(null);
    setEmailAlreadyInUse(false);

    try {
      if (mode === 'signup') {
        const cred = await createUserWithEmailAndPassword(auth, cleanEmail, password);
        const cleanName = displayName.trim() || cleanEmail.split('@')[0] || 'Luna Listener';
        await updateProfile(cred.user, { displayName: cleanName }).catch(() => {});
        const profileRes = await ensureUserProfile(cred.user, 'password', cleanName).catch(
          () => null
        );
        if (profileRes) {
          setCachedCanonicalUid(cred.user.uid, profileRes.canonicalUid);
        }
        setBusy(false);
        onClose();
      } else {
        const cred = await signInWithEmailAndPassword(auth, cleanEmail, password);
        const profileRes = await ensureUserProfile(cred.user, 'password').catch(() => null);
        if (profileRes) {
          setCachedCanonicalUid(cred.user.uid, profileRes.canonicalUid);
        }
        await cred.user.reload().catch(() => {});
        setBusy(false);
        onClose();
      }
    } catch (err) {
      const code = getAuthErrorCode(err);
      if (mode === 'signup' && code === 'auth/email-already-in-use') {
        setEmailAlreadyInUse(true);
        setError(`${cleanEmail} already has an account. Please switch to Sign in with your password.`);
      } else {
        setEmailAlreadyInUse(false);
        setError(formatAuthError(err));
      }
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
              {mode === 'signin' ? 'Sign in to Luna Music' : 'Create Account'}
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
          {error && (
            <div className="p-3 rounded-xl bg-red-500/10 border border-red-500/25 text-xs text-red-200 flex flex-col gap-2.5">
              <div className="flex items-start gap-2.5">
                <AlertCircle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
                <span className="leading-relaxed">{error}</span>
              </div>

              {emailAlreadyInUse && (
                <div className="pl-6">
                  <button
                    type="button"
                    onClick={() => {
                      setMode('signin');
                      setError(null);
                      setEmailAlreadyInUse(false);
                    }}
                    className="h-7 px-3 rounded-lg bg-white/15 hover:bg-white/25 text-[11px] font-medium text-white cursor-pointer transition-colors"
                  >
                    Switch to Sign in
                  </button>
                </div>
              )}
            </div>
          )}

          {info && (
            <div className="p-3 rounded-xl bg-white/10 border border-white/15 text-xs text-zinc-100 flex items-start gap-2.5">
              <CheckCircle2 className="w-4 h-4 text-white shrink-0 mt-0.5" />
              <span className="leading-relaxed">{info}</span>
            </div>
          )}

          <div className="grid grid-cols-2 p-1 rounded-xl bg-black/60 border border-white/10">
            <button
              type="button"
              onClick={() => {
                setMode('signin');
                setError(null);
                setInfo(null);
                setEmailAlreadyInUse(false);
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
                setEmailAlreadyInUse(false);
              }}
              className={`h-8 rounded-lg text-xs font-medium cursor-pointer transition-colors ${
                mode === 'signup' ? 'bg-white text-black' : 'text-zinc-400 hover:text-white'
              }`}
            >
              Create account
            </button>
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
              className="h-10 mt-2 rounded-xl bg-white text-black hover:bg-zinc-200 text-xs font-semibold flex items-center justify-center gap-2 transition-colors cursor-pointer disabled:opacity-50"
            >
              {busy && <Loader2 className="w-4 h-4 animate-spin" />}
              <span>{mode === 'signin' ? 'Sign in' : 'Create account'}</span>
            </button>
          </form>

          <p className="text-[11px] text-zinc-500 leading-relaxed text-center">
            Your personal library, liked songs, playlists, and listening history sync securely to your Luna Music account.
          </p>
        </div>
      </div>
    </div>
  );
}
