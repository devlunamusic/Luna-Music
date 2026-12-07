import { getVersion } from '@tauri-apps/api/app';
import { relaunch } from '@tauri-apps/plugin-process';
import { check, type Update } from '@tauri-apps/plugin-updater';
import { isTauriRuntime } from './vaultBridge';

export interface AppUpdateInfo {
  version: string;
  currentVersion: string;
  date?: string;
  body?: string;
  handle: Update;
}

export interface UpdateCheckOutcome {
  supported: boolean;
  update: AppUpdateInfo | null;
  error?: string;
}

export interface UpdateDownloadProgress {
  downloadedBytes: number;
  totalBytes?: number;
  percent: number | null;
}

export async function getCurrentAppVersion(): Promise<string> {
  if (!isTauriRuntime()) return '1.0.0';
  try {
    return await getVersion();
  } catch {
    return '1.0.0';
  }
}

export async function checkForAppUpdate(): Promise<UpdateCheckOutcome> {
  if (!isTauriRuntime()) {
    return { supported: false, update: null };
  }

  try {
    const found = await check({ timeout: 15000 });
    if (!found) {
      return { supported: true, update: null };
    }
    return {
      supported: true,
      update: {
        version: found.version,
        currentVersion: found.currentVersion,
        date: found.date,
        body: found.body,
        handle: found,
      },
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const notInitialized =
      /plugin:updater|plugin updater|unknown command|not allowed by acl|permissions?.*updater|pubkey/i.test(
        msg
      );
    if (notInitialized) {
      return {
        supported: false,
        update: null,
        error: 'Auto-updates require a signed GitHub release build.',
      };
    }

    const missingManifest =
      /latest\.json|valid release json|release json|404|not found|status code 404|error decoding response/i.test(
        msg
      );
    const networkFailure =
      /timed? ?out|dns|failed to send|network|connection|certificate|tls/i.test(msg);

    return {
      supported: true,
      update: null,
      error: missingManifest
        ? 'Update manifest (latest.json) was not found on GitHub Releases. Ensure the release is public and includes latest.json.'
        : networkFailure
          ? 'Unable to reach GitHub update server. Check your internet connection and try again.'
          : msg || 'Failed to check for updates.',
    };
  }
}

export async function downloadAndInstallAppUpdate(
  update: Update,
  onProgress?: (progress: UpdateDownloadProgress) => void
): Promise<void> {
  let totalBytes: number | undefined;
  let downloadedBytes = 0;

  await update.downloadAndInstall(
    (event) => {
      if (event.event === 'Started') {
        totalBytes = event.data.contentLength;
        downloadedBytes = 0;
        onProgress?.({
          downloadedBytes: 0,
          totalBytes,
          percent: totalBytes && totalBytes > 0 ? 0 : null,
        });
      } else if (event.event === 'Progress') {
        downloadedBytes += event.data.chunkLength;
        const percent =
          totalBytes && totalBytes > 0
            ? Math.min(100, Math.round((downloadedBytes / totalBytes) * 100))
            : null;
        onProgress?.({
          downloadedBytes,
          totalBytes,
          percent,
        });
      } else if (event.event === 'Finished') {
        onProgress?.({
          downloadedBytes: totalBytes ?? downloadedBytes,
          totalBytes,
          percent: 100,
        });
      }
    },
    { restartAfterInstall: true }
  );

  try {
    await relaunch();
  } catch {
    // Windows passive installer restarts the app automatically
  }
}
