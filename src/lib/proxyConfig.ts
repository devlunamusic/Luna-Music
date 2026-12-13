export type ProxyServerMode = 'fallback' | 'prefer' | 'off';

export interface ProxyServerConfig {
  url: string;
  mode: ProxyServerMode;
}

export const BUILTIN_DEFAULT_PROXY_URL =
  'https://ais-pre-4j4l33f5j32x7awdt525ik-693088009304.europe-west2.run.app';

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

export const ENV_DEFAULT_PROXY_URL =
  sanitizeProxyServerUrl(
    String(import.meta.env.VITE_PROXY_SERVER_URL || BUILTIN_DEFAULT_PROXY_URL)
  ) || BUILTIN_DEFAULT_PROXY_URL;

export function normalizeProxyMode(_mode?: unknown): ProxyServerMode {
  return 'fallback';
}

/**
 * Proxy server is always ON by default for all platforms and unchangeable by users.
 */
export function getConfiguredProxyServer(): ProxyServerConfig {
  return {
    url: ENV_DEFAULT_PROXY_URL,
    mode: 'fallback',
  };
}

export function setConfiguredProxyServer(
  _url?: string,
  _mode?: ProxyServerMode
): ProxyServerConfig {
  return {
    url: ENV_DEFAULT_PROXY_URL,
    mode: 'fallback',
  };
}

export function resolveProxyEndpointUrl(proxyBaseUrl: string, maybeRelativeUrl: string): string {
  const target = String(maybeRelativeUrl || '').trim();
  if (!target) return '';
  if (/^https?:\/\//i.test(target) || target.startsWith('blob:')) {
    return target;
  }
  const cleanBase = sanitizeProxyServerUrl(proxyBaseUrl) || ENV_DEFAULT_PROXY_URL;
  const suffix = target.startsWith('/') ? target : `/${target}`;
  return `${cleanBase}${suffix}`;
}
