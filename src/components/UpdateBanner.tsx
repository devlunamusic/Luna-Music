import { Download, Loader2, RefreshCw, X } from 'lucide-react';
import type { AppUpdateInfo, UpdateDownloadProgress } from '../lib/updater';

interface UpdateBannerProps {
  update: AppUpdateInfo | null;
  installing: boolean;
  progress: UpdateDownloadProgress | null;
  error: string | null;
  onInstall: () => void;
  onDismiss: () => void;
}

export function UpdateBanner({
  update,
  installing,
  progress,
  error,
  onInstall,
  onDismiss,
}: UpdateBannerProps) {
  if (!update) return null;

  const pct = progress?.percent;

  return (
    <div
      role="status"
      aria-live="polite"
      className="fixed bottom-24 right-4 z-[70] w-[330px] max-w-[calc(100vw-2rem)] rounded-2xl bg-[#161616]/95 backdrop-blur-md border border-white/12 p-4 shadow-2xl flex flex-col gap-3"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="flex items-center gap-2.5 min-w-0">
          <div className="w-8 h-8 rounded-lg bg-white/10 border border-white/10 flex items-center justify-center shrink-0">
            {installing ? (
              <Loader2 className="w-4 h-4 text-white animate-spin" />
            ) : (
              <Download className="w-4 h-4 text-white" />
            )}
          </div>
          <div className="min-w-0">
            <p className="text-xs font-semibold text-white truncate">
              Update Ready · v{update.version}
            </p>
            <p className="text-[11px] text-zinc-400 truncate mt-0.5">
              Current: v{update.currentVersion}
            </p>
          </div>
        </div>

        {!installing && (
          <button
            type="button"
            onClick={onDismiss}
            aria-label="Dismiss update notification"
            className="w-6 h-6 rounded-full text-zinc-400 hover:text-white hover:bg-white/10 flex items-center justify-center transition-colors cursor-pointer shrink-0"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        )}
      </div>

      {update.body && !installing && (
        <p className="text-[11px] text-zinc-300/90 line-clamp-2 leading-relaxed">
          {update.body}
        </p>
      )}

      {installing && (
        <div className="flex flex-col gap-1.5">
          <div className="h-1.5 w-full rounded-full bg-zinc-800 overflow-hidden">
            <div
              className="h-full bg-white rounded-full transition-all duration-200"
              style={{ width: `${pct ?? 35}%` }}
            />
          </div>
          <p className="text-[11px] text-zinc-400 font-mono tabular-nums">
            {pct !== null ? `Downloading update… ${pct}%` : 'Downloading update…'}
          </p>
        </div>
      )}

      {error && (
        <p className="text-[11px] text-red-300 leading-snug">{error}</p>
      )}

      <div className="flex items-center gap-2">
        <button
          type="button"
          disabled={installing}
          onClick={onInstall}
          className="flex-1 h-8 px-3 rounded-lg bg-white text-black hover:bg-zinc-200 disabled:opacity-50 text-xs font-semibold flex items-center justify-center gap-1.5 transition-colors cursor-pointer"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${installing ? 'animate-spin' : ''}`} />
          <span>{installing ? 'Installing…' : 'Update & Restart'}</span>
        </button>

        {!installing && (
          <button
            type="button"
            onClick={onDismiss}
            className="h-8 px-3 rounded-lg bg-[#242424] hover:bg-[#303030] text-xs font-medium text-zinc-300 hover:text-white transition-colors cursor-pointer"
          >
            Later
          </button>
        )}
      </div>
    </div>
  );
}
