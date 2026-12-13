export type ProxyServerMode = 'fallback' | 'prefer' | 'off';

export interface ProxyServerConfig {
  url: string;
  mode: ProxyServerMode;
}

const PROXY_STORAGE_KEY = 'luna_proxy_server_config_v1';

const ENV_DEFAULT_PROXY_URL = sanitizeProxyServerUrl(
  String(import.meta.env.VITE_PROXY_SERVER_URL || '')
);

function isBlockedMetadataHost(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!lower) return true;
  if (lower === '0.0.0.0' || lower === 'metadata.google.internal') {
    return true;
  }
  if (/^169\.254\./.test(lower) || /^fe80:/i.test(lower)) {
    return true;
  }
  return false;
}

export function sanitizeProxyServerUrl(raw: string): string {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return '';
  const withProto = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const parsed = new URL(withProto);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return '';
    }
    if (parsed.username || parsed.password) {
      return '';
    }
    if (isBlockedMetadataHost(parsed.hostname)) {
      return '';
    }
    parsed.search = '';
    parsed.hash = '';
    const cleanPath = parsed.pathname.replace(/\/+$/, '');
    if (cleanPath && cleanPath !== '/') {
      return `${parsed.origin}${cleanPath}`;
    }
    return parsed.origin;
  } catch {
    return '';
  }
}

export function normalizeProxyMode(mode: unknown): ProxyServerMode {
  if (mode === 'prefer' || mode === 'off' || mode === 'fallback') {
    return mode;
  }
  return 'fallback';
}

export function getConfiguredProxyServer(): ProxyServerConfig {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      const raw = window.localStorage.getItem(PROXY_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as { url?: string; mode?: unknown };
        const cleanUrl = sanitizeProxyServerUrl(parsed.url || '');
        const mode = normalizeProxyMode(parsed.mode);
        if (cleanUrl || mode !== 'fallback') {
          return {
            url: cleanUrl || ENV_DEFAULT_PROXY_URL,
            mode,
          };
        }
      }
    }
  } catch {
    // ignore storage read error
  }
  return {
    url: ENV_DEFAULT_PROXY_URL,
    mode: 'fallback',
  };
}

export function setConfiguredProxyServer(
  url?: string,
  mode?: ProxyServerMode
): ProxyServerConfig {
  const next: ProxyServerConfig = {
    url: sanitizeProxyServerUrl(url || '') || (url === '' ? '' : ENV_DEFAULT_PROXY_URL),
    mode: normalizeProxyMode(mode),
  };
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(PROXY_STORAGE_KEY, JSON.stringify(next));
    }
  } catch {
    // ignore storage write error
  }
  return next;
}

export function resolveProxyEndpointUrl(proxyBaseUrl: string, maybeRelativeUrl: string): string {
  const target = String(maybeRelativeUrl || '').trim();
  if (!target) return '';
  if (/^https?:\/\//i.test(target) || target.startsWith('blob:')) {
    return target;
  }
  const cleanBase = sanitizeProxyServerUrl(proxyBaseUrl);
  if (!cleanBase) return target;
  const suffix = target.startsWith('/') ? target : `/${target}`;
  return `${cleanBase}${suffix}`;
}
