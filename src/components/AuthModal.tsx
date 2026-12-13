import {
  AlertCircle,
  CheckCircle2,
  Eye,
  EyeOff,
  KeyRound,
  Loader2,
  Mail,
  ShieldCheck,
  User as UserIcon,
  X,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import {
  auth,
  createUserWithEmailAndPassword,
  deleteUser,
  sendEmailVerification,
  sendPasswordResetEmail,
  signInWithEmailAndPassword,
  signOut,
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
  onUserUpdated?: () => void;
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
      return 'Too many requests sent. Please wait a few moments before requesting another verification email.';
    case 'auth/quota-exceeded':
      return 'Firebase email quota reached (100 emails/day limit on free Spark plan). Check Firebase Console → Authentication.';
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
  onUserUpdated,
}: AuthModalProps) {
  const [mode, setMode] = useState<'signin' | 'signup'>('signin');
  const [displayName, setDisplayName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [emailAlreadyInUse, setEmailAlreadyInUse] = useState(false);
  const [unverifiedExistingUser, setUnverifiedExistingUser] = useState<User | null>(null);
  const [verificationStep, setVerificationStep] = useState(false);
  const [verificationSent, setVerificationSent] = useState(false);
  const [emailVerifiedNow, setEmailVerifiedNow] = useState(false);

  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const onUserUpdatedRef = useRef(onUserUpdated);
  onUserUpdatedRef.current = onUserUpdated;

  const wasOpenRef = useRef(false);
  const openedWhileSignedInRef = useRef(false);
  const signupInProgressRef = useRef(false);
  const pendingRegistrationRef = useRef<{ cleanName: string; cleanEmail: string } | null>(null);

  useEffect(() => {
    if (isOpen && !wasOpenRef.current) {
      openedWhileSignedInRef.current = Boolean(user && (user.emailVerified || emailVerifiedNow));
      signupInProgressRef.current = false;
      const unverified = Boolean(user && !user.emailVerified && !emailVerifiedNow);
      setVerificationStep(unverified);
      setVerificationSent(false);
      setEmailVerifiedNow(false);
      setUnverifiedExistingUser(null);
      setError(null);
      setInfo(null);
      setBusy(false);
    }
    if (!isOpen) {
      openedWhileSignedInRef.current = false;
      signupInProgressRef.current = false;
      setVerificationStep(false);
      setVerificationSent(false);
      setEmailVerifiedNow(false);
      setUnverifiedExistingUser(null);
      pendingRegistrationRef.current = null;
    }
    wasOpenRef.current = isOpen;
  }, [isOpen, user, emailVerifiedNow]);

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
      !verificationStep &&
      !signupInProgressRef.current &&
      (user.emailVerified || emailVerifiedNow)
    ) {
      onCloseRef.current();
    }
  }, [isOpen, user, verificationStep, emailVerifiedNow]);

  useEffect(() => {
    if (!isOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        const liveUser = auth.currentUser || user;
        const isVerified = Boolean(liveUser?.emailVerified || emailVerifiedNow);
        if (liveUser && !isVerified) {
          // Unverified users cannot bypass verification: sign out to return to guest mode
          void signOut(auth).catch(() => {});
        }
        onCloseRef.current();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isOpen, user, emailVerifiedNow]);

  useEffect(() => {
    if (!isOpen || emailVerifiedNow) return;
    const liveUser = auth.currentUser || user;
    if (!liveUser || liveUser.emailVerified) return;

    const checkVerification = () => {
      const activeUser = auth.currentUser;
      if (!activeUser || activeUser.emailVerified) return;
      void activeUser
        .reload()
        .then(() => {
          if (auth.currentUser?.emailVerified) {
            void handleFinalizeAccount(auth.currentUser);
          }
        })
        .catch(() => {});
    };

    window.addEventListener('focus', checkVerification);
    const intervalTimer = setInterval(checkVerification, 3000);
    return () => {
      window.removeEventListener('focus', checkVerification);
      clearInterval(intervalTimer);
    };
  }, [isOpen, user, emailVerifiedNow]);

  if (!isOpen) return null;

  const handleFinalizeAccount = async (targetUser: User) => {
    setBusy(true);
    try {
      const reg = pendingRegistrationRef.current;
      const cleanName =
        reg?.cleanName ||
        targetUser.displayName ||
        displayName.trim() ||
        targetUser.email?.split('@')[0] ||
        'Luna Listener';
      await updateProfile(targetUser, { displayName: cleanName }).catch(() => {});
      const profileRes = await ensureUserProfile(targetUser, 'password', cleanName).catch(() => null);
      if (profileRes) {
        setCachedCanonicalUid(targetUser.uid, profileRes.canonicalUid);
      }
      setEmailVerifiedNow(true);
      pendingRegistrationRef.current = null;
      onUserUpdatedRef.current?.();
      setInfo('Email verified! Your Luna Music account has been created.');
    } catch (err) {
      setError(formatAuthError(err));
    } finally {
      setBusy(false);
    }
  };

  const handleSendVerification = async (targetUser: User) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    setInfo(null);
    try {
      await sendEmailVerification(targetUser);
      setVerificationSent(true);
      setInfo(
        `Verification email sent to ${targetUser.email || 'your email'}. Check your inbox and spam folder, then confirm the link.`
      );
    } catch (err) {
      setError(formatAuthError(err));
    } finally {
      setBusy(false);
    }
  };

  const handleCheckVerification = async (targetUser: User) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    setInfo(null);
    try {
      await targetUser.reload();
      const refreshed = auth.currentUser || targetUser;
      if (refreshed.emailVerified) {
        await handleFinalizeAccount(refreshed);
      } else {
        setInfo(
          'Email not yet verified. Check your inbox and spam folder for an email from noreply@dev-lunamusic.firebaseapp.com, click the verification link, and try again.'
        );
      }
    } catch (err) {
      setError(formatAuthError(err));
    } finally {
      setBusy(false);
    }
  };

  // Post-signup / Unverified Email Verification step
  const liveUser = auth.currentUser || user;
  const isVerified = Boolean(liveUser?.emailVerified || emailVerifiedNow);
  const isUnverified = Boolean(liveUser && !isVerified);

  if (liveUser && (verificationStep || isUnverified)) {
    const handleDismiss = async () => {
      if (!isVerified) {
        setBusy(true);
        try {
          const userToDelete = auth.currentUser;
          if (userToDelete && !userToDelete.emailVerified) {
            // Delete the unverified user so no incomplete account remains
            await deleteUser(userToDelete).catch(() => {});
          } else {
            await signOut(auth).catch(() => {});
          }
        } catch {
          // ignore
        } finally {
          pendingRegistrationRef.current = null;
          setBusy(false);
          setVerificationStep(false);
          setVerificationSent(false);
          onClose();
        }
      } else {
        setVerificationStep(false);
        onClose();
      }
    };

    return (
      <div
        className="fixed inset-0 z-[70] bg-black/75 backdrop-blur-sm flex items-center justify-center p-4"
        onClick={() => {
          if (isVerified) {
            setVerificationStep(false);
            onClose();
          }
        }}
      >
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Verify your email"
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
                {isVerified ? 'Email verified' : 'Verify your email'}
              </h2>
            </div>
            <button
              type="button"
              onClick={() => void handleDismiss()}
              aria-label={isVerified ? 'Close modal' : 'Sign out and close'}
              title={isVerified ? 'Close' : 'Sign out'}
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

            <div className="p-4 rounded-xl bg-black/50 border border-white/10 flex items-center gap-3">
              <div className="w-10 h-10 rounded-xl bg-white/10 flex items-center justify-center text-white shrink-0">
                {isVerified ? (
                  <CheckCircle2 className="w-5 h-5 text-emerald-400" />
                ) : (
                  <Mail className="w-5 h-5 text-zinc-200" />
                )}
              </div>
              <div className="min-w-0 flex-1">
                <p className="text-xs font-semibold text-white">
                  {isVerified ? 'Email verified' : 'Verification required'}
                </p>
                <p className="text-[11px] text-zinc-400 truncate mt-0.5">
                  {liveUser.email || email}
                </p>
              </div>
            </div>

            {!isVerified ? (
              <div className="flex flex-col gap-2.5">
                <p className="text-xs text-zinc-300 leading-relaxed">
                  All accounts must be verified before using Luna Music. Click below to send your verification email link.
                </p>

                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleSendVerification(liveUser)}
                  className="h-10 rounded-xl bg-white text-black hover:bg-zinc-200 text-xs font-semibold flex items-center justify-center gap-2 transition-colors cursor-pointer disabled:opacity-50"
                >
                  {busy && <Loader2 className="w-4 h-4 animate-spin" />}
                  <Mail className="w-3.5 h-3.5" />
                  <span>{verificationSent ? 'Resend verification email' : 'Verify email'}</span>
                </button>

                {verificationSent && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleCheckVerification(liveUser)}
                    className="h-10 rounded-xl bg-white/10 hover:bg-white/15 border border-white/10 text-xs font-medium text-white flex items-center justify-center gap-2 transition-colors cursor-pointer disabled:opacity-50"
                  >
                    <ShieldCheck className="w-3.5 h-3.5" />
                    <span>I&apos;ve verified</span>
                  </button>
                )}

                <div className="pt-2 flex flex-col gap-2 border-t border-white/[0.06]">
                  <p className="text-[11px] text-zinc-500 leading-relaxed">
                    Check your spam or junk folder if the email doesn&apos;t arrive within 1–2 minutes (sent from noreply@dev-lunamusic.firebaseapp.com).
                  </p>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleDismiss()}
                    className="h-9 rounded-xl text-xs font-medium text-red-400/90 hover:text-red-300 hover:bg-red-500/10 transition-colors cursor-pointer disabled:opacity-50"
                  >
                    Cancel registration & delete unverified account
                  </button>
                </div>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => {
                  setVerificationStep(false);
                  onClose();
                }}
                className="h-10 rounded-xl bg-white text-black hover:bg-zinc-200 text-xs font-semibold flex items-center justify-center gap-2 transition-colors cursor-pointer"
              >
                <span>Continue to Luna Music</span>
              </button>
            )}
          </div>
        </div>
      </div>
    );
  }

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

            <div className="p-3.5 rounded-xl bg-black/50 border border-white/10 flex items-center justify-between gap-3">
              <div className="min-w-0">
                <p className="text-[11px] text-zinc-400">Account email</p>
                <p className="text-xs font-medium text-white mt-0.5 truncate">
                  {liveUser.email || 'No email attached'}
                </p>
              </div>
              {liveUser.email && (
                liveUser.emailVerified || emailVerifiedNow ? (
                  <span className="inline-flex items-center gap-1 text-[11px] font-medium text-emerald-400 shrink-0">
                    <CheckCircle2 className="w-3.5 h-3.5" />
                    Verified
                  </span>
                ) : (
                  <div className="flex items-center gap-1.5 shrink-0">
                    {verificationSent && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void handleCheckVerification(liveUser)}
                        className="h-8 px-2.5 rounded-lg bg-white/10 hover:bg-white/15 text-[11px] font-medium text-white cursor-pointer disabled:opacity-50 transition-colors"
                      >
                        Check
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleSendVerification(liveUser)}
                      className="h-8 px-3 rounded-lg bg-white text-black hover:bg-zinc-200 text-xs font-semibold cursor-pointer disabled:opacity-50 transition-colors"
                    >
                      {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : 'Verify email'}
                    </button>
                  </div>
                )
              )}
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
        signupInProgressRef.current = true;
        const cleanName = displayName.trim() || cleanEmail.split('@')[0] || 'Luna Listener';
        pendingRegistrationRef.current = { cleanName, cleanEmail };
        setUnverifiedExistingUser(null);

        // Step 1: Create user in Firebase Auth
        let cred;
        try {
          cred = await createUserWithEmailAndPassword(auth, cleanEmail, password);
        } catch (createErr) {
          signupInProgressRef.current = false;
          throw createErr;
        }

        // Step 2: Immediately dispatch verification email
        try {
          await sendEmailVerification(cred.user);
          setVerificationSent(true);
          setInfo(
            `Verification email sent to ${cleanEmail}. Check your inbox and spam folder, then confirm the link to complete your account.`
          );
        } catch (sendErr) {
          // If sending verification email failed, delete user immediately so no account is left behind!
          await deleteUser(cred.user).catch(() => {});
          signupInProgressRef.current = false;
          pendingRegistrationRef.current = null;
          throw new Error(
            `Could not send verification email (${formatAuthError(sendErr)}). Account was not created.`
          );
        }

        // Do NOT call ensureUserProfile yet! The account is only created after the email is verified!
        signupInProgressRef.current = false;
        setVerificationStep(true);
        setBusy(false);
      } else {
        const cred = await signInWithEmailAndPassword(auth, cleanEmail, password);
        await cred.user.reload().catch(() => {});
        if (!cred.user.emailVerified) {
          setVerificationStep(true);
          setVerificationSent(false);
          setBusy(false);
          setError(null);
          setInfo('Please verify your email address before using Luna Music.');
          return;
        }
        const profileRes = await ensureUserProfile(cred.user, 'password').catch(() => null);
        if (profileRes) {
          setCachedCanonicalUid(cred.user.uid, profileRes.canonicalUid);
        }
        setBusy(false);
        onClose();
      }
    } catch (err) {
      signupInProgressRef.current = false;
      const code = getAuthErrorCode(err);
      if (mode === 'signup' && code === 'auth/email-already-in-use') {
        try {
          const checkCred = await signInWithEmailAndPassword(auth, cleanEmail, password);
          if (!checkCred.user.emailVerified) {
            setUnverifiedExistingUser(checkCred.user);
            setError(
              `${cleanEmail} was previously registered but has not been verified yet.`
            );
            setBusy(false);
            return;
          } else {
            setEmailAlreadyInUse(true);
            setError(`${cleanEmail} already has an active account. Please switch to Sign in with your password.`);
            setBusy(false);
            return;
          }
        } catch {
          setEmailAlreadyInUse(true);
          setError(`${cleanEmail} already has an account. Please switch to Sign in with your password.`);
        }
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

              {unverifiedExistingUser && (
                <div className="pl-6 flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={async () => {
                      setBusy(true);
                      try {
                        await deleteUser(unverifiedExistingUser);
                        setUnverifiedExistingUser(null);
                        setError(null);
                        setInfo('Previous unverified registration deleted. You can now click Create Account to start fresh.');
                      } catch (e) {
                        setError(formatAuthError(e));
                      } finally {
                        setBusy(false);
                      }
                    }}
                    className="h-7 px-2.5 rounded-lg bg-red-500/20 hover:bg-red-500/30 text-[11px] font-medium text-red-200 cursor-pointer transition-colors"
                  >
                    Delete unverified registration & retry
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => {
                      setVerificationStep(true);
                      void handleSendVerification(unverifiedExistingUser);
                    }}
                    className="h-7 px-2.5 rounded-lg bg-white/15 hover:bg-white/25 text-[11px] font-medium text-white cursor-pointer transition-colors"
                  >
                    Resend verification email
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
