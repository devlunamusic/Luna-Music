import { useEffect, useRef, useState } from 'react';

interface WelcomeNameModalProps {
  isOpen: boolean;
  onSaveName: (name: string) => void;
}

export function WelcomeNameModal({ isOpen, onSaveName }: WelcomeNameModalProps) {
  const [name, setName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    const timer = window.setTimeout(() => {
      inputRef.current?.focus();
    }, 50);
    return () => window.clearTimeout(timer);
  }, [isOpen]);

  if (!isOpen) return null;

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = name.trim().slice(0, 60);
    if (!trimmed) {
      setError('Please enter a display name to continue.');
      return;
    }
    setError(null);
    onSaveName(trimmed);
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="welcome-name-title"
      className="fixed inset-0 z-[100] bg-black/85 flex items-center justify-center p-4"
    >
      <div className="w-full max-w-[420px] rounded-2xl bg-[#141414] border border-white/10 p-6 sm:p-7 shadow-2xl flex flex-col gap-5">
        <div className="flex flex-col items-center text-center gap-3">
          <div className="w-12 h-12 rounded-2xl bg-[#1F1F1F] border border-white/10 flex items-center justify-center">
            <img
              src="/luna-icon.ico"
              alt="Luna Music"
              className="w-7 h-7 object-contain"
            />
          </div>
          <div>
            <h1
              id="welcome-name-title"
              className="text-xl font-bold text-white tracking-tight"
              style={{ fontFamily: 'var(--font-display)' }}
            >
              Welcome to Luna Music
            </h1>
            <p className="text-xs text-zinc-400 mt-1.5 leading-relaxed">
              Choose a display name to get started. Your likes, playlists, history, AutoMix transitions, and listening stats are saved locally on this device.
            </p>
          </div>
        </div>

        <form onSubmit={handleSubmit} className="flex flex-col gap-3">
          <div className="flex flex-col gap-1.5">
            <label
              htmlFor="welcome-display-name"
              className="text-xs font-medium text-zinc-300"
            >
              Display name
            </label>
            <input
              ref={inputRef}
              id="welcome-display-name"
              type="text"
              value={name}
              maxLength={60}
              onChange={(e) => {
                setName(e.target.value);
                if (error) setError(null);
              }}
              placeholder="e.g. Alex"
              autoComplete="nickname"
              className="h-10 px-3.5 rounded-xl bg-[#1D1D1D] border border-white/10 text-sm text-white placeholder:text-zinc-500 focus:outline-none focus:border-white/35 transition-colors"
            />
            {error && (
              <p className="text-[11px] text-red-400">{error}</p>
            )}
          </div>

          <button
            type="submit"
            disabled={!name.trim()}
            className="h-10 mt-1 rounded-xl bg-white text-black hover:bg-zinc-200 disabled:bg-[#262626] disabled:text-zinc-500 text-xs font-semibold transition-colors cursor-pointer disabled:cursor-not-allowed"
          >
            Continue
          </button>
        </form>
      </div>
    </div>
  );
}
