import {
  AlertCircle,
  CheckCircle2,
  Eye,
  EyeOff,
  KeyRound,
  Link2,
  Loader2,
  Mail,
  User as UserIcon,
  X,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import {
  auth,
  createUserWithEmailAndPassword,
  deleteUser,
  EmailAuthProvider,
  fetchSignInMethodsForEmail,
  GoogleAuthProvider,
  googleProvider,
  linkWithCredential,
  linkWithPopup,
  reauthenticateWithPopup,
  sendEmailVerification,
  sendPasswordResetEmail,
  signInWithEmailAndPassword,
  signInWithPopup,
  unlink,
  updateProfile,
  type AuthCredential,
  type FirebaseError,
  type User,
} from '../lib/firebase';
import {
  ensureUserProfile,
  getCachedCanonicalUid,
  markPasswordProviderState,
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

interface PendingGoogleLink {
  credential: AuthCredential | null;
  email: string;
}

interface EmailConflictAction {
  email: string;
  type: 'signup-exists' | 'google-only-signin';
  hasGoogleHint: boolean;
}

interface RestorePasswordPrompt {
  email: string;
  displayName: string;
  canonicalUid: string;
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

function getAuthErrorCode(err: unknown): string {
  return typeof err === 'object' && err && 'code' in err
    ? String((err as { code?: unknown }).code)
    : '';
}

function formatAuthError(err: unknown): string {
  const code = getAuthErrorCode(err);
  switch (code) {
    case 'auth/operation-not-allowed':
      return 'Email/Password sign-in is not enabled in your Firebase project yet. Enable it in Firebase Console → Authentication → Sign-in method, or use Google Login.';
    case 'auth/invalid-credential':
    case 'auth/wrong-password':
    case 'auth/user-not-found':
      return 'Incorrect email or password. Please check your credentials and try again.';
    case 'auth/email-already-in-use':
      return 'An account with this email already exists. Sign in with your password or continue with Google to use the same account.';
    case 'auth/account-exists-with-different-credential':
      return 'This email already has an account using another sign-in method. Sign in with your password below to link Google to the same account.';
    case 'auth/credential-already-in-use':
      return 'This Google account is already connected to a different Luna Music account.';
    case 'auth/provider-already-linked':
      return 'This sign-in method is already connected to your account.';
    case 'auth/requires-recent-login':
      return 'For security, please verify your account again before changing sign-in methods.';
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
  onClose,
}: AuthModalProps) {
  const [mode, setMode] = useState<'signin' | 'signup'>('signin');
  const [displayName, setDisplayName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [newPassword, setNewPassword] = useState('');
  const [showNewPassword, setShowNewPassword] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [pendingGoogleLink, setPendingGoogleLink] = useState<PendingGoogleLink | null>(null);
  const [emailConflictAction, setEmailConflictAction] = useState<EmailConflictAction | null>(null);
  const [restorePasswordPrompt, setRestorePasswordPrompt] =
    useState<RestorePasswordPrompt | null>(null);
  const [restorePassword, setRestorePassword] = useState('');
  const [showRestorePassword, setShowRestorePassword] = useState(false);
  const [, setProviderTick] = useState(0);

  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const wasOpenRef = useRef(false);
  const openedWhileSignedInRef = useRef(false);
  const linkingInProgressRef = useRef(false);

  useEffect(() => {
    if (isOpen && !wasOpenRef.current) {
      openedWhileSignedInRef.current = Boolean(user);
      linkingInProgressRef.current = false;
      setError(null);
      setInfo(null);
      setPendingGoogleLink(null);
      setEmailConflictAction(null);
      setRestorePasswordPrompt(null);
      setRestorePassword('');
      setShowRestorePassword(false);
      setNewPassword('');
      setShowNewPassword(false);
      setBusy(false);
    }
    if (!isOpen) {
      linkingInProgressRef.current = false;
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
    if (isOpen && user && !openedWhileSignedInRef.current && !linkingInProgressRef.current) {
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
    const hasGoogle = liveUser.providerData.some((p) => p.providerId === 'google.com');
    const hasPassword = liveUser.providerData.some((p) => p.providerId === 'password');

    const handleLinkGoogleAccount = async () => {
      if (busy) return;
      setBusy(true);
      setError(null);
      setInfo(null);
      try {
        await linkWithPopup(liveUser, googleProvider);
        await liveUser.reload().catch(() => {});
        setProviderTick((t) => t + 1);
        void ensureUserProfile(liveUser, 'google').catch(() => {});
        setInfo('Google account linked. You can now sign in with either Google or Email & Password.');
      } catch (err) {
        const code = getAuthErrorCode(err);
        if (code === 'auth/provider-already-linked') {
          await liveUser.reload().catch(() => {});
          setProviderTick((t) => t + 1);
          setInfo('Google sign-in is already connected to this account.');
        } else {
          setError(formatAuthError(err));
        }
      } finally {
        setBusy(false);
      }
    };

    const handleAddPasswordToAccount = async (e: React.FormEvent) => {
      e.preventDefault();
      if (busy || !liveUser.email || newPassword.length < 6) return;
      setBusy(true);
      setError(null);
      setInfo(null);
      const cred = EmailAuthProvider.credential(liveUser.email, newPassword);
      try {
        await linkWithCredential(liveUser, cred);
        await liveUser.reload().catch(() => {});
        setNewPassword('');
        setProviderTick((t) => t + 1);
        const profileRes = await ensureUserProfile(
          liveUser,
          hasGoogle ? 'google' : 'password'
        ).catch(() => null);
        await markPasswordProviderState(
          liveUser,
          profileRes?.canonicalUid || getCachedCanonicalUid(liveUser.uid) || liveUser.uid,
          true
        ).catch(() => {});
        setInfo('Password added! Both Google and Email & Password now sign into this same account.');
      } catch (err) {
        const code = getAuthErrorCode(err);
        if (code === 'auth/requires-recent-login' && hasGoogle) {
          try {
            await reauthenticateWithPopup(liveUser, googleProvider);
            await linkWithCredential(liveUser, cred);
            await liveUser.reload().catch(() => {});
            setNewPassword('');
            setProviderTick((t) => t + 1);
            await markPasswordProviderState(
              liveUser,
              getCachedCanonicalUid(liveUser.uid) || liveUser.uid,
              true
            ).catch(() => {});
            setInfo('Password added! Both Google and Email & Password now sign into this same account.');
          } catch (reauthErr) {
            setError(formatAuthError(reauthErr));
          }
        } else {
          setError(formatAuthError(err));
        }
      } finally {
        setBusy(false);
      }
    };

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

    const handleUnlinkProvider = async (providerId: 'google.com' | 'password') => {
      if (busy || !(hasGoogle && hasPassword)) return;
      setBusy(true);
      setError(null);
      setInfo(null);
      try {
        await unlink(liveUser, providerId);
        await liveUser.reload().catch(() => {});
        setProviderTick((t) => t + 1);
        const remaining = providerId === 'google.com' ? 'password' : 'google';
        const profileRes = await ensureUserProfile(liveUser, remaining).catch(() => null);
        if (providerId === 'password') {
          await markPasswordProviderState(
            liveUser,
            profileRes?.canonicalUid || getCachedCanonicalUid(liveUser.uid) || liveUser.uid,
            false
          ).catch(() => {});
        }
        setInfo(
          providerId === 'google.com'
            ? 'Google sign-in unlinked. Email & Password remains active.'
            : 'Email password unlinked. Google sign-in remains active.'
        );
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
          aria-label="Manage Sign-In Methods"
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
                Manage Sign-In Methods
              </h2>
            </div>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close sign in methods modal"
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

            <div className="p-3 rounded-xl bg-black/50 border border-white/10">
              <p className="text-[11px] text-zinc-400">Account email</p>
              <p className="text-xs font-medium text-white mt-0.5 truncate">
                {liveUser.email || 'No email attached'}
              </p>
              <p className="text-[11px] text-zinc-500 mt-1.5 leading-relaxed">
                Each email uses a single Luna Music account. Connect both Google and Email &amp; Password below so either method signs into this same library.
              </p>
            </div>

            {/* Google Provider Row */}
            <div className="p-3.5 rounded-xl bg-[#1A1A1A] border border-white/10 flex items-center justify-between gap-3">
              <div className="flex items-center gap-3 min-w-0">
                <div className="w-8 h-8 rounded-lg bg-white flex items-center justify-center shrink-0">
                  <GoogleMark />
                </div>
                <div className="min-w-0">
                  <p className="text-xs font-semibold text-white">Google</p>
                  <p className="text-[11px] text-zinc-400 truncate">
                    {hasGoogle ? 'Connected' : 'Not connected yet'}
                  </p>
                </div>
              </div>
              {hasGoogle ? (
                hasPassword ? (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleUnlinkProvider('google.com')}
                    className="h-8 px-3 rounded-lg bg-white/10 hover:bg-white/15 text-[11px] font-medium text-zinc-200 cursor-pointer disabled:opacity-50"
                  >
                    Unlink
                  </button>
                ) : (
                  <span className="text-[11px] font-medium text-emerald-300">Connected</span>
                )
              ) : (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleLinkGoogleAccount()}
                  className="h-8 px-3 rounded-lg bg-white text-black hover:bg-zinc-200 text-xs font-semibold flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                >
                  {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Link2 className="w-3.5 h-3.5" />}
                  <span>Link Google</span>
                </button>
              )}
            </div>

            {/* Email & Password Provider Row */}
            <div className="p-3.5 rounded-xl bg-[#1A1A1A] border border-white/10 flex flex-col gap-3">
              <div className="flex items-center justify-between gap-3">
                <div className="flex items-center gap-3 min-w-0">
                  <div className="w-8 h-8 rounded-lg bg-white/10 flex items-center justify-center text-zinc-200 shrink-0">
                    <KeyRound className="w-4 h-4" />
                  </div>
                  <div className="min-w-0">
                    <p className="text-xs font-semibold text-white">Email &amp; Password</p>
                    <p className="text-[11px] text-zinc-400 truncate">
                      {hasPassword ? 'Connected' : 'No password set on this account'}
                    </p>
                  </div>
                </div>
                {hasPassword && (
                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleSendReset()}
                      className="h-8 px-3 rounded-lg bg-white/10 hover:bg-white/15 text-[11px] font-medium text-white cursor-pointer disabled:opacity-50"
                    >
                      Reset
                    </button>
                    {hasGoogle && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void handleUnlinkProvider('password')}
                        className="h-8 px-3 rounded-lg bg-white/10 hover:bg-white/15 text-[11px] font-medium text-zinc-200 cursor-pointer disabled:opacity-50"
                      >
                        Unlink
                      </button>
                    )}
                  </div>
                )}
              </div>

              {!hasPassword && liveUser.email && (
                <form onSubmit={(e) => void handleAddPasswordToAccount(e)} className="flex items-center gap-2">
                  <div className="relative flex-1">
                    <input
                      type={showNewPassword ? 'text' : 'password'}
                      required
                      minLength={6}
                      value={newPassword}
                      onChange={(e) => setNewPassword(e.target.value)}
                      placeholder="Create a password (min 6 chars)"
                      className="w-full h-9 pl-3 pr-8 rounded-lg bg-black border border-white/10 text-xs text-white placeholder:text-zinc-500 focus:outline-none focus:border-white/35"
                    />
                    <button
                      type="button"
                      onClick={() => setShowNewPassword((s) => !s)}
                      aria-label={showNewPassword ? 'Hide password' : 'Show password'}
                      className="absolute right-2 top-1/2 -translate-y-1/2 text-zinc-400 hover:text-white cursor-pointer"
                    >
                      {showNewPassword ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                    </button>
                  </div>
                  <button
                    type="submit"
                    disabled={busy || newPassword.length < 6}
                    className="h-9 px-3.5 rounded-lg bg-white text-black hover:bg-zinc-200 text-xs font-semibold shrink-0 cursor-pointer disabled:opacity-50"
                  >
                    Add Password
                  </button>
                </form>
              )}
            </div>
          </div>
        </div>
      </div>
    );
  }

  const handleConfirmRestorePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy || !restorePasswordPrompt || restorePassword.length < 6) return;
    const liveUser = auth.currentUser || user;
    if (!liveUser) return;
    const targetEmail = liveUser.email || restorePasswordPrompt.email;
    if (!targetEmail) return;

    setBusy(true);
    setError(null);
    const cred = EmailAuthProvider.credential(targetEmail, restorePassword);
    try {
      try {
        await linkWithCredential(liveUser, cred);
      } catch (err) {
        const code = getAuthErrorCode(err);
        if (code === 'auth/requires-recent-login') {
          await reauthenticateWithPopup(liveUser, googleProvider);
          await linkWithCredential(liveUser, cred);
        } else if (code !== 'auth/provider-already-linked') {
          throw err;
        }
      }
      await liveUser.reload().catch(() => {});
      await markPasswordProviderState(
        liveUser,
        restorePasswordPrompt.canonicalUid,
        true
      ).catch(() => {});
      setRestorePassword('');
      setRestorePasswordPrompt(null);
      linkingInProgressRef.current = false;
      setBusy(false);
      onClose();
    } catch (err) {
      setError(formatAuthError(err));
      setBusy(false);
    }
  };

  const handleSkipRestorePassword = () => {
    const liveUser = auth.currentUser || user;
    if (liveUser && restorePasswordPrompt) {
      void markPasswordProviderState(
        liveUser,
        restorePasswordPrompt.canonicalUid,
        false
      ).catch(() => {});
    }
    setRestorePassword('');
    setRestorePasswordPrompt(null);
    linkingInProgressRef.current = false;
    onClose();
  };

  if (user && restorePasswordPrompt) {
    return (
      <div
        className="fixed inset-0 z-[70] bg-black/75 backdrop-blur-sm flex items-center justify-center p-4"
        onClick={handleSkipRestorePassword}
      >
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Keep Email & Password sign-in"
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
                Unified Account Connected
              </h2>
            </div>
            <button
              type="button"
              onClick={handleSkipRestorePassword}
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

            <div className="p-3.5 rounded-xl bg-white/10 border border-white/15 text-xs text-zinc-100 flex items-start gap-2.5">
              <CheckCircle2 className="w-4 h-4 text-white shrink-0 mt-0.5" />
              <div className="leading-relaxed">
                <p className="font-semibold text-white">
                  Signed into {restorePasswordPrompt.displayName}
                </p>
                <p className="text-zinc-300 mt-1">
                  Your Luna Music library and profile ({restorePasswordPrompt.email}) are preserved. Because this email wasn&apos;t verified yet, Google temporarily replaced your password login—enter a password below to keep both Google and Email &amp; Password active.
                </p>
              </div>
            </div>

            <form
              onSubmit={(e) => void handleConfirmRestorePassword(e)}
              className="flex flex-col gap-3"
            >
              <div className="flex flex-col gap-1">
                <label className="text-xs text-zinc-400">Password for {restorePasswordPrompt.email}</label>
                <div className="relative">
                  <input
                    type={showRestorePassword ? 'text' : 'password'}
                    required
                    minLength={6}
                    value={restorePassword}
                    onChange={(e) => setRestorePassword(e.target.value)}
                    placeholder="Enter password (min 6 chars)"
                    className="w-full h-10 pl-3 pr-9 rounded-xl bg-black border border-white/10 text-xs text-white placeholder:text-zinc-500 focus:outline-none focus:border-white/35"
                  />
                  <button
                    type="button"
                    onClick={() => setShowRestorePassword((s) => !s)}
                    aria-label={showRestorePassword ? 'Hide password' : 'Show password'}
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 text-zinc-400 hover:text-white cursor-pointer"
                  >
                    {showRestorePassword ? (
                      <EyeOff className="w-4 h-4" />
                    ) : (
                      <Eye className="w-4 h-4" />
                    )}
                  </button>
                </div>
              </div>

              <div className="flex flex-col gap-2 pt-1">
                <button
                  type="submit"
                  disabled={busy || restorePassword.length < 6}
                  className="h-10 rounded-xl bg-white text-black hover:bg-zinc-200 text-xs font-semibold flex items-center justify-center gap-2 transition-colors cursor-pointer disabled:opacity-50"
                >
                  {busy && <Loader2 className="w-4 h-4 animate-spin" />}
                  <span>Save Password &amp; Continue</span>
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={handleSkipRestorePassword}
                  className="h-9 rounded-xl bg-white/10 hover:bg-white/15 text-xs font-medium text-zinc-200 cursor-pointer disabled:opacity-50"
                >
                  Continue with Google only
                </button>
              </div>
            </form>
          </div>
        </div>
      </div>
    );
  }

  if (user) return null;

  const handleGoogleLogin = async () => {
    setBusy(true);
    setError(null);
    setInfo(null);
    setEmailConflictAction(null);
    linkingInProgressRef.current = true;
    try {
      const cred = await signInWithPopup(auth, googleProvider);
      const profileRes = await ensureUserProfile(cred.user, 'google').catch(() => null);
      if (profileRes) {
        setCachedCanonicalUid(cred.user.uid, profileRes.canonicalUid);
      }
      await cred.user.reload().catch(() => {});

      if (profileRes?.passwordUnlinkedByGoogle) {
        setRestorePasswordPrompt({
          email: cred.user.email || '',
          displayName: profileRes.displayName,
          canonicalUid: profileRes.canonicalUid,
        });
        setBusy(false);
        return;
      }

      linkingInProgressRef.current = false;
      setBusy(false);
      onClose();
    } catch (err) {
      linkingInProgressRef.current = false;
      const code = getAuthErrorCode(err);
      if (code === 'auth/account-exists-with-different-credential') {
        const pendingCred =
          err && typeof err === 'object'
            ? GoogleAuthProvider.credentialFromError(err as FirebaseError)
            : null;
        const customEmail = (err as { customData?: { email?: unknown } })?.customData?.email;
        const targetEmail =
          typeof customEmail === 'string' && customEmail.trim()
            ? customEmail.trim()
            : email.trim();
        setPendingGoogleLink({
          credential: pendingCred,
          email: targetEmail,
        });
        setMode('signin');
        if (targetEmail) setEmail(targetEmail);
        setPassword('');
        setInfo(
          `An account for ${targetEmail || 'this email'} already exists with Email & Password. Enter your password below to sign in and link Google to the same account.`
        );
      } else {
        setError(formatAuthError(err));
      }
      setBusy(false);
    }
  };

  const handleGoogleSignInAndLinkPassword = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    setInfo(null);
    linkingInProgressRef.current = true;
    try {
      const res = await signInWithPopup(auth, googleProvider);
      const signedEmail = res.user.email?.trim().toLowerCase() || '';
      const enteredEmail = email.trim().toLowerCase();
      const alreadyHasPassword = res.user.providerData.some((p) => p.providerId === 'password');
      let linkedEnteredPassword = false;

      if (
        enteredEmail &&
        signedEmail === enteredEmail &&
        !alreadyHasPassword &&
        password.length >= 6
      ) {
        try {
          await linkWithCredential(
            res.user,
            EmailAuthProvider.credential(res.user.email || email.trim(), password)
          );
          await res.user.reload().catch(() => {});
          linkedEnteredPassword = true;
        } catch (linkErr) {
          const linkCode = getAuthErrorCode(linkErr);
          if (linkCode === 'auth/provider-already-linked') {
            linkedEnteredPassword = true;
          } else {
            console.warn('Could not link email/password after Google sign-in:', linkErr);
          }
        }
      }

      if (displayName.trim() && !res.user.displayName) {
        await updateProfile(res.user, { displayName: displayName.trim() }).catch(() => {});
      }

      const profileRes = await ensureUserProfile(
        res.user,
        'google',
        displayName.trim() || undefined
      ).catch(() => null);
      if (profileRes) {
        setCachedCanonicalUid(res.user.uid, profileRes.canonicalUid);
        if (linkedEnteredPassword) {
          await markPasswordProviderState(res.user, profileRes.canonicalUid, true).catch(() => {});
        } else if (profileRes.passwordUnlinkedByGoogle) {
          setRestorePasswordPrompt({
            email: res.user.email || '',
            displayName: profileRes.displayName,
            canonicalUid: profileRes.canonicalUid,
          });
          setBusy(false);
          return;
        }
      }
      await res.user.reload().catch(() => {});

      linkingInProgressRef.current = false;
      setBusy(false);
      onClose();
    } catch (err) {
      linkingInProgressRef.current = false;
      setError(formatAuthError(err));
      setBusy(false);
    }
  };

  const handleEmailSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanEmail = email.trim();
    if (!cleanEmail || !password) return;
    setBusy(true);
    setError(null);
    setInfo(null);
    setEmailConflictAction(null);
    linkingInProgressRef.current = true;

    try {
      if (mode === 'signup') {
        const cred = await createUserWithEmailAndPassword(auth, cleanEmail, password);
        const cleanName = displayName.trim() || cleanEmail.split('@')[0] || 'Luna Listener';
        await updateProfile(cred.user, { displayName: cleanName }).catch(() => {});
        const profileRes = await ensureUserProfile(cred.user, 'password', cleanName).catch(
          () => null
        );
        if (profileRes?.emailAlreadyRegistered) {
          await deleteUser(cred.user).catch(() => {});
          linkingInProgressRef.current = false;
          setBusy(false);
          setEmailConflictAction({
            email: cleanEmail,
            type: 'signup-exists',
            hasGoogleHint: true,
          });
          setError(
            `${cleanEmail} already has a Luna Music account. Continue with Google below to connect this password to that same account, or switch to Sign in.`
          );
          return;
        }
        if (profileRes) {
          setCachedCanonicalUid(cred.user.uid, profileRes.canonicalUid);
        }
        void sendEmailVerification(cred.user).catch(() => {});
        linkingInProgressRef.current = false;
        setBusy(false);
        onClose();
      } else {
        const cred = await signInWithEmailAndPassword(auth, cleanEmail, password);
        if (
          pendingGoogleLink &&
          (!pendingGoogleLink.email ||
            pendingGoogleLink.email.toLowerCase() === cleanEmail.toLowerCase())
        ) {
          try {
            if (pendingGoogleLink.credential) {
              await linkWithCredential(cred.user, pendingGoogleLink.credential);
            } else {
              await linkWithPopup(cred.user, googleProvider);
            }
            await cred.user.reload().catch(() => {});
          } catch (linkErr) {
            const linkCode = getAuthErrorCode(linkErr);
            if (
              linkCode !== 'auth/provider-already-linked' &&
              linkCode !== 'auth/credential-already-in-use'
            ) {
              try {
                await linkWithPopup(cred.user, googleProvider);
                await cred.user.reload().catch(() => {});
              } catch (popupErr) {
                console.warn('Could not link pending Google credential:', popupErr);
              }
            }
          }
        }
        const provider = cred.user.providerData.some((p) => p.providerId === 'google.com')
          ? 'google'
          : 'password';
        const profileRes = await ensureUserProfile(cred.user, provider).catch(() => null);
        if (profileRes) {
          setCachedCanonicalUid(cred.user.uid, profileRes.canonicalUid);
        }
        await cred.user.reload().catch(() => {});
        setPendingGoogleLink(null);
        linkingInProgressRef.current = false;
        setBusy(false);
        onClose();
      }
    } catch (err) {
      linkingInProgressRef.current = false;
      const code = getAuthErrorCode(err);

      if (mode === 'signup' && code === 'auth/email-already-in-use') {
        const methods = await fetchSignInMethodsForEmail(auth, cleanEmail).catch(
          (): string[] => []
        );
        const hasGoogleHint = methods.includes('google.com');
        setEmailConflictAction({
          email: cleanEmail,
          type: 'signup-exists',
          hasGoogleHint,
        });
        setError(
          hasGoogleHint && !methods.includes('password')
            ? `${cleanEmail} is already registered with Google. Continue with Google below to link this password to that same account, or switch to Sign in.`
            : `${cleanEmail} already has an account. One email shares a single Luna Music account — sign in with your password or continue with Google.`
        );
      } else if (
        mode === 'signin' &&
        (code === 'auth/invalid-credential' ||
          code === 'auth/wrong-password' ||
          code === 'auth/user-not-found')
      ) {
        const methods = await fetchSignInMethodsForEmail(auth, cleanEmail).catch(
          (): string[] => []
        );
        if (methods.includes('google.com') && !methods.includes('password')) {
          setEmailConflictAction({
            email: cleanEmail,
            type: 'google-only-signin',
            hasGoogleHint: true,
          });
          setError(
            `${cleanEmail} currently uses Google sign-in and has no password yet. Continue with Google below to sign in (or link this password).`
          );
        } else {
          setEmailConflictAction({
            email: cleanEmail,
            type: 'google-only-signin',
            hasGoogleHint: false,
          });
          setError(formatAuthError(err));
        }
      } else {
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

              {emailConflictAction && (
                <div className="flex flex-wrap items-center gap-2 pl-6">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleGoogleSignInAndLinkPassword()}
                    className="h-7 px-3 rounded-lg bg-white text-black hover:bg-zinc-200 text-[11px] font-semibold flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                  >
                    <GoogleMark />
                    <span>
                      {password.length >= 6 &&
                      (emailConflictAction.type === 'signup-exists' ||
                        emailConflictAction.hasGoogleHint)
                        ? 'Continue with Google & Link Password'
                        : 'Continue with Google'}
                    </span>
                  </button>
                  {emailConflictAction.type === 'signup-exists' && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => {
                        setMode('signin');
                        setError(null);
                        setEmailConflictAction(null);
                      }}
                      className="h-7 px-3 rounded-lg bg-white/10 hover:bg-white/20 text-[11px] font-medium text-white cursor-pointer disabled:opacity-50"
                    >
                      Switch to Sign in
                    </button>
                  )}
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
                setEmailConflictAction(null);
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
                setPendingGoogleLink(null);
                setEmailConflictAction(null);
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
              <span>
                {pendingGoogleLink && mode === 'signin'
                  ? 'Sign in & Link Google'
                  : mode === 'signin'
                    ? 'Sign in with Email'
                    : 'Create Email Account'}
              </span>
            </button>
          </form>

          <p className="text-[11px] text-zinc-500 leading-relaxed text-center">
            One email connects both Google and Email sign-in to the same library, playlists, and listening history.
          </p>
        </div>
      </div>
    </div>
  );
}
