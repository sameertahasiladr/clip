import fs from 'node:fs/promises';
import { config } from '../config.js';
import { isValidProxyUrl } from './ytdlp.js';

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

export async function getYouTubeCookiesStatus(): Promise<YouTubeCookiesStatus> {
  const proxyRaw = process.env.YTDLP_PROXY?.trim() || config.ytdlpProxy;
  const hasProxy = Boolean(proxyRaw && isValidProxyUrl(proxyRaw));

  if (runtimeCookies) {
    return {
      configured: true,
      source: 'uploaded',
      cookieCount: runtimeCookies.cookieCount,
      hasAuthSession: runtimeCookies.hasAuthSession,
      updatedAt: runtimeCookies.updatedAt,
      hasProxy,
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
  };
}
