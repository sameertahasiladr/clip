import fs from 'node:fs/promises';
import net from 'node:net';
import { config } from '../config.js';

export const MAX_COOKIES_TEXT_BYTES = 512 * 1024; // 512 KB

const ALLOWED_COOKIE_DOMAINS = new Set([
  'youtube.com',
  '.youtube.com',
  'google.com',
  '.google.com',
]);

const AUTH_SESSION_COOKIE_NAMES = new Set([
  'SAPISID',
  '__Secure-3PAPISID',
  '__Secure-1PAPISID',
  'SID',
  'HSID',
  'SSID',
  'LOGIN_INFO',
]);

export interface SanitizedCookiesResult {
  valid: true;
  normalizedNetscapeText: string;
  cookieCount: number;
  hasAuthSession: boolean;
}

export interface SanitizedCookiesError {
  valid: false;
  error: string;
}

export interface YouTubeCookiesStatus {
  configured: boolean;
  source: 'uploaded' | 'env' | 'none';
  cookieCount: number;
  hasAuthSession: boolean;
  updatedAt: string | null;
  hasProxy: boolean;
  proxySource: 'uploaded' | 'env' | 'none';
}

function isPrivateOrRestrictedHost(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === 'metadata.google.internal' ||
    host === 'metadata' ||
    host.endsWith('.internal')
  ) {
    return true;
  }

  const ipVersion = net.isIP(host);
  if (ipVersion === 4) {
    const octets = host.split('.').map(Number);
    if (octets.length !== 4 || octets.some((n) => Number.isNaN(n))) return true;
    const [a, b] = octets;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true; // Link-local / cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    return false;
  }

  if (ipVersion === 6) {
    const normalized = host.toLowerCase();
    if (
      normalized === '::1' ||
      normalized === '::' ||
      normalized.startsWith('fe80:') ||
      normalized.startsWith('fc') ||
      normalized.startsWith('fd') ||
      normalized.startsWith('::ffff:127.') ||
      normalized.startsWith('::ffff:10.') ||
      normalized.startsWith('::ffff:169.254.') ||
      normalized.startsWith('::ffff:192.168.')
    ) {
      return true;
    }
    return false;
  }

  return false;
}

/**
 * Validates an outbound proxy URL strictly (http, https, socks5, socks5h) and blocks
 * loopback, private LAN, and cloud metadata addresses.
 */
export function isValidPublicProxyUrl(raw: string): boolean {
  if (!raw || raw.length > 512) return false;
  try {
    const parsed = new URL(raw.trim());
    const allowedProtocol =
      parsed.protocol === 'http:' ||
      parsed.protocol === 'https:' ||
      parsed.protocol === 'socks5:' ||
      parsed.protocol === 'socks5h:';
    if (!allowedProtocol) return false;
    if (!parsed.hostname || isPrivateOrRestrictedHost(parsed.hostname)) return false;
    return true;
  } catch {
    return false;
  }
}

function isAllowedYouTubeDomain(rawDomain: string): boolean {
  const domain = rawDomain.trim().toLowerCase().replace(/^#httponly_/, '');
  if (ALLOWED_COOKIE_DOMAINS.has(domain)) return true;
  return domain.endsWith('.youtube.com') || domain.endsWith('.google.com');
}

function decodeCookiesInput(rawInput: string): string {
  const trimmed = rawInput.trim();
  if (!trimmed) return '';
  if (trimmed.includes('\t') && /(?:youtube\.com|google\.com)/i.test(trimmed)) {
    return trimmed;
  }
  const cleanedB64 = trimmed
    .replace(/-----BEGIN [^-]+-----/g, '')
    .replace(/-----END [^-]+-----/g, '')
    .replace(/\s+/g, '');
  if (/^[A-Za-z0-9+/=]+$/.test(cleanedB64) && cleanedB64.length >= 24) {
    try {
      const decoded = Buffer.from(cleanedB64, 'base64').toString('utf8');
      if (decoded.includes('\t')) {
        return decoded;
      }
    } catch {
      // Fall back to raw text parsing
    }
  }
  return trimmed;
}

/**
 * Validates and sanitizes Netscape cookies.txt text (or base64-encoded cookies.txt),
 * retaining ONLY well-formed YouTube/Google domain cookie rows and discarding any
 * unrelated website cookies or control characters.
 */
export function sanitizeYouTubeCookiesText(
  rawInput: string
): SanitizedCookiesResult | SanitizedCookiesError {
  if (typeof rawInput !== 'string' || !rawInput.trim()) {
    return { valid: false, error: 'Upload a cookies.txt file or paste Netscape YouTube cookies.' };
  }

  if (Buffer.byteLength(rawInput, 'utf8') > MAX_COOKIES_TEXT_BYTES) {
    return { valid: false, error: 'Cookies file is too large (maximum 512 KB).' };
  }

  const decoded = decodeCookiesInput(rawInput);
  if (Buffer.byteLength(decoded, 'utf8') > MAX_COOKIES_TEXT_BYTES) {
    return { valid: false, error: 'Decoded cookies file is too large (maximum 512 KB).' };
  }

  const keptLines: string[] = [];
  let hasAuthSession = false;

  for (const rawLine of decoded.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    // Netscape format allows "#HttpOnly_.youtube.com" prefix for HttpOnly cookies
    const isHttpOnly = /^#HttpOnly_/i.test(trimmed);
    if (trimmed.startsWith('#') && !isHttpOnly) continue;

    const cleanLine = trimmed.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
    const parts = cleanLine.split('\t');
    if (parts.length < 7) continue;

    const [domainField, includeSubdomains, cookiePath, secureFlag, expiry, name, ...valueRest] =
      parts;
    const value = valueRest.join('\t');

    if (!domainField || !name || !isAllowedYouTubeDomain(domainField)) {
      continue;
    }

    const normSub = includeSubdomains.toUpperCase() === 'FALSE' ? 'FALSE' : 'TRUE';
    const normPath = cookiePath.startsWith('/') ? cookiePath : '/';
    const normSecure = secureFlag.toUpperCase() === 'FALSE' ? 'FALSE' : 'TRUE';
    const normExpiry = /^\d+$/.test(expiry.trim()) ? expiry.trim() : '0';

    if (AUTH_SESSION_COOKIE_NAMES.has(name.trim())) {
      hasAuthSession = true;
    }

    keptLines.push(
      [domainField.trim(), normSub, normPath, normSecure, normExpiry, name.trim(), value].join('\t')
    );
  }

  if (keptLines.length === 0) {
    return {
      valid: false,
      error:
        'No valid YouTube or Google Netscape cookie rows were found. Export cookies.txt from youtube.com using "Get cookies.txt LOCALLY" in Netscape format.',
    };
  }

  const normalizedNetscapeText = `# Netscape HTTP Cookie File\n# Sanitized YouTube/Google cookies only\n\n${keptLines.join('\n')}\n`;

  return {
    valid: true,
    normalizedNetscapeText,
    cookieCount: keptLines.length,
    hasAuthSession,
  };
}

interface StoredRuntimeCookies {
  rawText: string;
  cookieCount: number;
  hasAuthSession: boolean;
  updatedAt: string;
}

let runtimeCookies: StoredRuntimeCookies | null = null;
let runtimeProxyUrl: string | null = null;

export function setRuntimeYouTubeCookies(rawInput: string): SanitizedCookiesResult | SanitizedCookiesError {
  const result = sanitizeYouTubeCookiesText(rawInput);
  if (!result.valid) {
    return result;
  }

  runtimeCookies = {
    rawText: result.normalizedNetscapeText,
    cookieCount: result.cookieCount,
    hasAuthSession: result.hasAuthSession,
    updatedAt: new Date().toISOString(),
  };

  return result;
}

export function clearRuntimeYouTubeCookies(): void {
  runtimeCookies = null;
}

export function getRuntimeYouTubeCookiesRaw(): string | null {
  return runtimeCookies?.rawText ?? null;
}

export function setRuntimeProxyUrl(rawProxy: string): { valid: true } | { valid: false; error: string } {
  const trimmed = typeof rawProxy === 'string' ? rawProxy.trim() : '';
  if (!trimmed) {
    return { valid: false, error: 'Enter a residential proxy URL (for example http://user:pass@host:port).' };
  }
  if (!isValidPublicProxyUrl(trimmed)) {
    return {
      valid: false,
      error:
        'Invalid proxy URL. Use a public http://, https://, socks5://, or socks5h:// proxy address (private/local hosts are not allowed).',
    };
  }
  runtimeProxyUrl = trimmed;
  return { valid: true };
}

export function clearRuntimeProxyUrl(): void {
  runtimeProxyUrl = null;
}

export function getEffectiveProxyUrl(): string | null {
  if (runtimeProxyUrl && isValidPublicProxyUrl(runtimeProxyUrl)) {
    return runtimeProxyUrl;
  }
  const envProxy = process.env.YTDLP_PROXY?.trim() || config.ytdlpProxy;
  if (envProxy && isValidPublicProxyUrl(envProxy)) {
    return envProxy;
  }
  return null;
}

export async function getYouTubeCookiesStatus(): Promise<YouTubeCookiesStatus> {
  const envProxy = process.env.YTDLP_PROXY?.trim() || config.ytdlpProxy;
  const proxySource: 'uploaded' | 'env' | 'none' = runtimeProxyUrl
    ? 'uploaded'
    : envProxy && isValidPublicProxyUrl(envProxy)
      ? 'env'
      : 'none';
  const hasProxy = proxySource !== 'none';

  if (runtimeCookies) {
    return {
      configured: true,
      source: 'uploaded',
      cookieCount: runtimeCookies.cookieCount,
      hasAuthSession: runtimeCookies.hasAuthSession,
      updatedAt: runtimeCookies.updatedAt,
      hasProxy,
      proxySource,
    };
  }

  const envPath = process.env.YTDLP_COOKIES_PATH?.trim() || config.ytdlpCookiesPath;
  if (envPath) {
    try {
      const content = await fs.readFile(envPath, 'utf8');
      const parsed = sanitizeYouTubeCookiesText(content);
      if (parsed.valid) {
        return {
          configured: true,
          source: 'env',
          cookieCount: parsed.cookieCount,
          hasAuthSession: parsed.hasAuthSession,
          updatedAt: null,
          hasProxy,
          proxySource,
        };
      }
    } catch {
      // Unreadable path; check base64 env fallback next
    }
  }

  const envB64 = process.env.YTDLP_COOKIES_B64?.trim() || config.ytdlpCookiesB64;
  if (envB64) {
    const parsed = sanitizeYouTubeCookiesText(envB64);
    if (parsed.valid) {
      return {
        configured: true,
        source: 'env',
        cookieCount: parsed.cookieCount,
        hasAuthSession: parsed.hasAuthSession,
        updatedAt: null,
        hasProxy,
        proxySource,
      };
    }
  }

  return {
    configured: false,
    source: 'none',
    cookieCount: 0,
    hasAuthSession: false,
    updatedAt: null,
    hasProxy,
    proxySource,
  };
}
