import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import fs from 'fs';
import path from 'path';
import {defineConfig} from 'vite';

export default defineConfig(() => {
  const isTauriBuild = Boolean(process.env.TAURI_ENV_PLATFORM || process.env.TAURI_PLATFORM);
  let tauriFirebaseConfigJson = '';
  if (isTauriBuild && !process.env.VITE_FIREBASE_API_KEY && !process.env.VITE_FIREBASE_CONFIG_JSON) {
    if (process.env.FIREBASE_CONFIG_JSON?.trim()) {
      tauriFirebaseConfigJson = process.env.FIREBASE_CONFIG_JSON.trim();
    } else if (process.env.FIREBASE_API_KEY?.trim() && process.env.FIREBASE_PROJECT_ID?.trim()) {
      tauriFirebaseConfigJson = JSON.stringify({
        apiKey: process.env.FIREBASE_API_KEY.trim(),
        authDomain: process.env.FIREBASE_AUTH_DOMAIN?.trim() || '',
        projectId: process.env.FIREBASE_PROJECT_ID.trim(),
        storageBucket: process.env.FIREBASE_STORAGE_BUCKET?.trim() || '',
        messagingSenderId: process.env.FIREBASE_MESSAGING_SENDER_ID?.trim() || '',
        appId: process.env.FIREBASE_APP_ID?.trim() || '',
        firestoreDatabaseId: process.env.FIREBASE_FIRESTORE_DATABASE_ID?.trim() || '',
        oAuthClientId: process.env.FIREBASE_OAUTH_CLIENT_ID?.trim() || '',
        measurementId: process.env.FIREBASE_MEASUREMENT_ID?.trim() || '',
        recaptchaSiteKey: process.env.FIREBASE_RECAPTCHA_SITE_KEY?.trim() || '',
      });
    } else {
      const localCfgPath = path.resolve(__dirname, 'firebase-applet-config.json');
      if (fs.existsSync(localCfgPath)) {
        try {
          tauriFirebaseConfigJson = fs.readFileSync(localCfgPath, 'utf8').trim();
        } catch {
          tauriFirebaseConfigJson = '';
        }
      }
    }
  }

  return {
    define: tauriFirebaseConfigJson
      ? {
          'import.meta.env.VITE_FIREBASE_CONFIG_JSON': JSON.stringify(tauriFirebaseConfigJson),
        }
      : undefined,
    plugins: [
      react(),
      tailwindcss(),
      // Copies src/assets into dist/ so root-relative URLs like
      // "/src/assets/images/..." (e.g. generate_image output) still resolve
      // in production builds. Do not remove.
      {
        name: 'copy-unbundled-src-assets',
        apply: 'build',
        closeBundle(error?: Error): void {
          if (error) {
            return;
          }
          const distDir = path.resolve(__dirname, 'dist');
          const srcAssets = path.resolve(__dirname, 'src/assets');
          const distAssets = path.resolve(distDir, 'src/assets');
          if (fs.existsSync(distDir) && fs.existsSync(srcAssets)) {
            fs.cpSync(srcAssets, distAssets, {recursive: true, force: true});
          }
        },
      },
    ],
    resolve: {
      alias: {
        '@': path.resolve(__dirname, '.'),
      },
    },
    server: {
      host: '0.0.0.0',
      port: 3000,
      allowedHosts: true as const,
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      // Do not modify—file watching is disabled to prevent flickering during agent edits.
      hmr: process.env.DISABLE_HMR !== 'true',
      // Disable file watching when DISABLE_HMR is true to save CPU during agent edits.
      watch: process.env.DISABLE_HMR === 'true' ? null : {},
    },
  };
});
