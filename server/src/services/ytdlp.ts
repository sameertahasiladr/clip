import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { config } from '../config.js';
import { logger } from '../logger.js';
import type { TranscriptSegment } from '../types.js';
import {
  getEffectiveProxyUrl,
  getRuntimeYouTubeCookiesRaw,
  isValidPublicProxyUrl,
} from './cookieStore.js';

const execFileAsync = promisify(execFile);

export interface VideoMetadata {
  id: string;
  title: string;
  duration: number;
}

function assertPathInside(baseDir: string, targetPath: string): string {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(targetPath);
  if (resolvedTarget !== resolvedBase && !resolvedTarget.startsWith(resolvedBase + path.sep)) {
    throw new Error('Attempted filesystem access outside the job working directory.');
  }
  return resolvedTarget;
}

export function isValidProxyUrl(raw: string): boolean {
  return isValidPublicProxyUrl(raw);
}

function redactProxyFromLog(message: string): string {
  return message
    .replace(/(--proxy\s+)(\S+)/g, '$1[REDACTED]')
    .replace(/((?:https?|socks5h?):\/\/)([^@\s]+@)/gi, '$1[REDACTED]@');
}

/**
 * Resolves a Netscape cookies.txt path for yt-dlp from either YTDLP_COOKIES_PATH
 * or base64-encoded YTDLP_COOKIES_B64 (decoded safely inside the per-job temp folder).
 */
export async function resolveCookiesFile(jobDir?: string): Promise<string | null> {
  const runtimeRaw = getRuntimeYouTubeCookiesRaw();
  if (runtimeRaw && jobDir) {
    try {
      const cookieFile = assertPathInside(jobDir, path.join(jobDir, 'cookies.txt'));
      await fs.writeFile(cookieFile, runtimeRaw, { encoding: 'utf8', mode: 0o600 });
      return cookieFile;
    } catch {
      logger.warn('Failed to write runtime YouTube cookies into temporary job directory');
    }
  }

  const cookiesPath = process.env.YTDLP_COOKIES_PATH?.trim() || config.ytdlpCookiesPath;
  if (cookiesPath) {
    try {
      await fs.access(cookiesPath);
      return cookiesPath;
    } catch {
      logger.warn('YTDLP_COOKIES_PATH is set but file is not readable');
    }
  }

  const rawOrB64 = process.env.YTDLP_COOKIES_B64?.trim() || config.ytdlpCookiesB64;
  if (rawOrB64 && jobDir) {
    try {
      const looksRaw = rawOrB64.includes('\t') && rawOrB64.includes('youtube.com');
      const cleanedB64 = rawOrB64
        .replace(/-----BEGIN [^-]+-----/g, '')
        .replace(/-----END [^-]+-----/g, '')
        .replace(/\s+/g, '');
      const decoded = looksRaw ? rawOrB64 : Buffer.from(cleanedB64, 'base64').toString('utf8');
      if (decoded.trim().length > 0) {
        const cookieFile = assertPathInside(jobDir, path.join(jobDir, 'cookies.txt'));
        await fs.writeFile(cookieFile, decoded, { encoding: 'utf8', mode: 0o600 });
        return cookieFile;
      }
    } catch {
      logger.warn('Failed to decode YTDLP_COOKIES_B64 into temporary cookies file');
    }
  }

  return null;
}

export interface YtDlpCommand {
  bin: string;
  prefixArgs: string[];
  supportsJsRuntimes?: boolean;
  supportsRemoteComponents?: boolean;
  supportsImpersonateChrome?: boolean;
}

const ALLOWED_COOKIE_BROWSERS = new Set([
  'chrome',
  'chromium',
  'edge',
  'firefox',
  'brave',
  'opera',
  'vivaldi',
  'safari',
]);

export function isValidCookiesBrowser(raw: string): boolean {
  return ALLOWED_COOKIE_BROWSERS.has(raw.trim().toLowerCase());
}

let cachedYtDlpCmd: YtDlpCommand | null = null;

/**
 * Resolves a working yt-dlp executable across Linux, macOS, and Windows
 * (supports yt-dlp in PATH as well as python/py/python3 -m yt_dlp) and probes
 * whether it supports --js-runtimes / --remote-components (EJS solver for YouTube 1080p/4K)
 * and --impersonate chrome (curl_cffi TLS fingerprinting).
 */
export async function resolveYtDlpCommand(): Promise<YtDlpCommand | null> {
  if (cachedYtDlpCmd) return cachedYtDlpCmd;

  const candidates: YtDlpCommand[] = [
    { bin: 'yt-dlp', prefixArgs: [] },
    { bin: 'python', prefixArgs: ['-m', 'yt_dlp'] },
    { bin: 'py', prefixArgs: ['-m', 'yt_dlp'] },
    { bin: 'python3', prefixArgs: ['-m', 'yt_dlp'] },
  ];

  for (const cmd of candidates) {
    try {
      const { stdout: versionOut } = await execFileAsync(cmd.bin, [...cmd.prefixArgs, '--version'], {
        timeout: 25_000,
      });
      let supportsJsRuntimes = false;
      let supportsRemoteComponents = false;
      let supportsImpersonateChrome = false;
      try {
        const { stdout: helpOut } = await execFileAsync(cmd.bin, [...cmd.prefixArgs, '--help'], {
          maxBuffer: 4 * 1024 * 1024,
          timeout: 25_000,
        });
        supportsJsRuntimes = helpOut.includes('--js-runtimes');
        supportsRemoteComponents = helpOut.includes('--remote-components');
        if (helpOut.includes('--list-impersonate-targets')) {
          try {
            const { stdout: targetsOut } = await execFileAsync(
              cmd.bin,
              [...cmd.prefixArgs, '--list-impersonate-targets'],
              { maxBuffer: 2 * 1024 * 1024, timeout: 15_000 }
            );
            supportsImpersonateChrome = /\bchrome\b/i.test(targetsOut) && !/unavailable/i.test(
              targetsOut.split('\n').find((line) => /\bchrome\b/i.test(line)) ?? ''
            );
          } catch {
            supportsImpersonateChrome = false;
          }
        }
      } catch {
        // Older yt-dlp without --js-runtimes/--remote-components
      }
      cachedYtDlpCmd = {
        ...cmd,
        supportsJsRuntimes,
        supportsRemoteComponents,
        supportsImpersonateChrome,
      };
      logger.info('Resolved yt-dlp executable', {
        bin: cmd.bin,
        version: versionOut.trim(),
        supportsJsRuntimes,
        supportsRemoteComponents,
        supportsImpersonateChrome,
      });
      return cachedYtDlpCmd;
    } catch {
      // Try next executable candidate
    }
  }

  logger.warn('Could not resolve a working yt-dlp executable on this host');
  return null;
}

async function execYtDlp(
  args: string[],
  options: { maxBuffer: number; timeout: number }
): Promise<{ stdout: string; stderr: string }> {
  const cmd = await resolveYtDlpCommand();
  if (!cmd) {
    throw new Error('yt-dlp is not installed on this system.');
  }
  return execFileAsync(cmd.bin, [...cmd.prefixArgs, ...args], options);
}

async function detectDenoBinary(): Promise<string | null> {
  const candidates = ['/usr/local/bin/deno', 'deno'];
  for (const bin of candidates) {
    try {
      await execFileAsync(bin, ['--version'], { timeout: 5_000 });
      return bin;
    } catch {
      // Try next candidate
    }
  }
  return null;
}

let cachedDenoBin: string | null | undefined;

async function resolveDenoBinary(): Promise<string | null> {
  if (cachedDenoBin !== undefined) return cachedDenoBin;
  cachedDenoBin = await detectDenoBinary();
  return cachedDenoBin;
}

let cachedBgutilServerHome: string | null | undefined;

async function resolveBgutilServerHome(): Promise<string | null> {
  if (cachedBgutilServerHome !== undefined) return cachedBgutilServerHome;
  const candidate =
    process.env.BGUTIL_POT_SERVER_HOME?.trim() || '/opt/bgutil-pot/server';
  try {
    await fs.access(path.join(candidate, 'build', 'generate_once.js'));
    cachedBgutilServerHome = candidate;
    logger.info('Detected bgutil PO Token script provider', { serverHome: candidate });
    return cachedBgutilServerHome;
  } catch {
    cachedBgutilServerHome = null;
    return null;
  }
}

async function buildYtDlpBaseArgs(
  jobDir?: string,
  options?: { forceIpv4?: boolean; omitCookies?: boolean; impersonateChrome?: boolean }
): Promise<string[]> {
  const cmd = await resolveYtDlpCommand();
  const forceIpv4 = options?.forceIpv4 ?? true;
  const omitCookies = options?.omitCookies ?? false;
  const args = [
    ...(forceIpv4 ? ['--force-ipv4'] : []),
    '--no-playlist',
    '--retries',
    '3',
    '--fragment-retries',
    '3',
    '--extractor-retries',
    '2',
  ];

  if (options?.impersonateChrome && cmd?.supportsImpersonateChrome) {
    args.push('--impersonate', 'chrome');
  }

  // Enable Deno (preferred by yt-dlp-ejs) and Node.js JS challenge solvers automatically so
  // YouTube serves full 1080p/1440p/4K formats instead of dropping streams or returning 403.
  if (cmd?.supportsJsRuntimes) {
    const denoBin = await resolveDenoBinary();
    if (denoBin) {
      const denoArg = process.platform === 'win32' ? 'deno' : `deno:${denoBin}`;
      args.push('--js-runtimes', denoArg);
    }
    // On Windows avoid embedding spaces/drive-letter colons (C:\Program Files\...) in RUNTIME:PATH
    const jsRuntimeArg = process.platform === 'win32' ? 'node' : `node:${process.execPath}`;
    args.push('--js-runtimes', jsRuntimeArg);
  }
  if (cmd?.supportsRemoteComponents) {
    args.push('--remote-components', 'ejs:github');
  }

  // Wire local bgutil-ytdlp-pot-provider script backend when installed in Docker/server
  const bgutilHome = await resolveBgutilServerHome();
  if (bgutilHome) {
    args.push('--extractor-args', `youtubepot-bgutilscript:server_home=${bgutilHome}`);
  }

  if (!omitCookies) {
    const cookiesFile = await resolveCookiesFile(jobDir);
    if (cookiesFile) {
      args.push('--cookies', cookiesFile);
    } else {
      const browser = process.env.YTDLP_COOKIES_FROM_BROWSER?.trim().toLowerCase();
      if (browser && isValidCookiesBrowser(browser)) {
        args.push('--cookies-from-browser', browser);
      }
    }
  }

  const proxyUrl = getEffectiveProxyUrl();
  if (proxyUrl) {
    args.push('--proxy', proxyUrl);
  } else {
    const rawEnvProxy = process.env.YTDLP_PROXY?.trim() || config.ytdlpProxy;
    if (rawEnvProxy && !isValidProxyUrl(rawEnvProxy)) {
      logger.warn(
        'YTDLP_PROXY is set but invalid; expected public http://, https://, socks5://, or socks5h:// URL'
      );
    }
  }

  return args;
}

/**
 * Fetches video metadata via yt-dlp without downloading the media file.
 * Enforces the configured maximum duration limit (default 360 minutes / 6 hours).
 */
export async function fetchVideoMetadata(
  canonicalUrl: string,
  jobDir?: string
): Promise<VideoMetadata> {
  const baseArgs = await buildYtDlpBaseArgs(jobDir);
  const { stdout } = await execYtDlp(
    ['--dump-single-json', ...baseArgs, '--', canonicalUrl],
    { maxBuffer: 10 * 1024 * 1024, timeout: 60_000 }
  );

  const parsed = JSON.parse(stdout) as {
    id?: string;
    title?: string;
    duration?: number;
    is_live?: boolean;
  };

  if (parsed.is_live) {
    throw new Error('Live streams cannot be clipped. Wait until the broadcast finishes.');
  }

  const duration = typeof parsed.duration === 'number' ? parsed.duration : 0;
  if (duration <= 0) {
    throw new Error('Could not determine video duration from YouTube.');
  }

  if (duration > config.maxVideoDurationSeconds) {
    const maxMinutes = Math.round(config.maxVideoDurationSeconds / 60);
    throw new Error(`Videos longer than ${maxMinutes} minutes are not supported.`);
  }

  return {
    id: parsed.id ?? 'video',
    title: parsed.title ?? 'YouTube Video',
    duration,
  };
}

export const YTDLP_BEST_QUALITY_FORMAT = 'bestvideo+bestaudio/best';
export const YTDLP_HD_QUALITY_FORMAT =
  'bestvideo[height>=1440]+bestaudio/bestvideo[height>=1080]+bestaudio/bestvideo[height>=720]+bestaudio/best[height>=720]';
export const YTDLP_QUALITY_SORT = 'res,fps,vbr,abr';

export const YTDLP_DOWNLOAD_STRATEGIES: ReadonlyArray<{
  name: string;
  extraArgs: string[];
  format: string;
  sort: string;
  forceIpv4?: boolean;
  skipCookies?: boolean;
  impersonateChrome?: boolean;
  isLowResFallback?: boolean;
}> = [
  {
    // 1. yt-dlp native default + Deno/Node EJS + Chrome TLS impersonation (when curl_cffi installed)
    name: 'default-hd',
    extraArgs: [],
    format: YTDLP_HD_QUALITY_FORMAT,
    sort: YTDLP_QUALITY_SORT,
    impersonateChrome: true,
  },
  {
    // 2. Pure Android VR client — serves true 4K 2160p VP9/AV1 adaptive streams without cookies
    name: 'android_vr-4k',
    extraArgs: ['--extractor-args', 'youtube:player_client=android_vr'],
    format: YTDLP_HD_QUALITY_FORMAT,
    sort: YTDLP_QUALITY_SORT,
    skipCookies: true,
  },
  {
    // 3. Smart TV client — serves true 4K 2160p/1440p/1080p adaptive streams (supports cookies)
    name: 'tv-4k',
    extraArgs: ['--extractor-args', 'youtube:player_client=tv'],
    format: YTDLP_HD_QUALITY_FORMAT,
    sort: YTDLP_QUALITY_SORT,
    impersonateChrome: true,
  },
  {
    // 4. Safari HLS + adaptive fallback (bypasses HTTPS adaptive GVS PO-token 403s)
    name: 'web_safari-hls-hd',
    extraArgs: ['--extractor-args', 'youtube:player_client=web_safari'],
    format:
      'bestvideo[height>=1080][protocol^=m3u8]+bestaudio[protocol^=m3u8]/bestvideo[height>=720][protocol^=m3u8]+bestaudio[protocol^=m3u8]/bestvideo[height>=720]+bestaudio/best[height>=720]',
    sort: YTDLP_QUALITY_SORT,
    impersonateChrome: true,
  },
  {
    // 5. iOS HLS streams (1080p/4K HLS fallback — runs without cookies so yt-dlp does not skip it)
    name: 'ios-hls-hd',
    extraArgs: ['--extractor-args', 'youtube:player_client=ios'],
    format:
      'bestvideo[height>=1080][protocol^=m3u8]+bestaudio[protocol^=m3u8]/bestvideo[height>=720][protocol^=m3u8]+bestaudio[protocol^=m3u8]/best[height>=720][protocol^=m3u8]/bestvideo[height>=720]+bestaudio',
    sort: YTDLP_QUALITY_SORT,
    skipCookies: true,
  },
  {
    // 6. Mobile web client (frequently avoids desktop 403s while keeping 1080p/4K)
    name: 'mweb-hd',
    extraArgs: ['--extractor-args', 'youtube:player_client=mweb'],
    format: YTDLP_HD_QUALITY_FORMAT,
    sort: YTDLP_QUALITY_SORT,
    impersonateChrome: true,
  },
  {
    // 7. Dual-stack (IPv6-enabled) default fallback when IPv4 CGNAT is rate-limited with HTTP 403
    name: 'default-dualstack-4k',
    extraArgs: [],
    format: YTDLP_HD_QUALITY_FORMAT,
    sort: YTDLP_QUALITY_SORT,
    forceIpv4: false,
    impersonateChrome: true,
  },
  {
    // 8. Final fallback only when no HD/4K source exists via yt-dlp or direct stream
    name: 'best-any-fallback',
    extraArgs: [],
    format: YTDLP_BEST_QUALITY_FORMAT,
    sort: YTDLP_QUALITY_SORT,
    impersonateChrome: true,
    isLowResFallback: true,
  },
  {
    // 9. Multi-client resilient fallback (tv/web_safari/mweb/tv_simply) when default web SABR skips formats
    name: 'multi-client-any-fallback',
    extraArgs: ['--extractor-args', 'youtube:player_client=tv,web_safari,mweb'],
    format: 'bv*+ba/b',
    sort: YTDLP_QUALITY_SORT,
    impersonateChrome: true,
    isLowResFallback: true,
  },
  {
    // 10. Unauthenticated android_vr/ios any-resolution fallback in case cookies triggered API 403
    name: 'no-cookie-android_vr-fallback',
    extraArgs: ['--extractor-args', 'youtube:player_client=android_vr,ios'],
    format: 'bv*+ba/b',
    sort: YTDLP_QUALITY_SORT,
    skipCookies: true,
    isLowResFallback: true,
  },
];

async function cleanupPartialSourceFiles(jobDir: string): Promise<void> {
  try {
    const files = await fs.readdir(jobDir);
    await Promise.all(
      files
        .filter((name) => name.startsWith('source.'))
        .map((name) => fs.rm(assertPathInside(jobDir, path.join(jobDir, name)), { force: true }))
    );
  } catch {
    // Ignore cleanup errors between retries
  }
}

async function locateDownloadedSourceFile(jobDir: string): Promise<string | null> {
  const candidates = ['source.mkv', 'source.mp4', 'source.webm'];
  for (const name of candidates) {
    const candidatePath = assertPathInside(jobDir, path.join(jobDir, name));
    try {
      const stat = await fs.stat(candidatePath);
      if (stat.size > 10_000) {
        return candidatePath;
      }
    } catch {
      // Check next extension
    }
  }

  const files = await fs.readdir(jobDir);
  const matched = files.find((f) => f.startsWith('source.') && !f.endsWith('.part'));
  if (!matched) return null;

  const matchedPath = assertPathInside(jobDir, path.join(jobDir, matched));
  const stat = await fs.stat(matchedPath);
  return stat.size > 10_000 ? matchedPath : null;
}

/**
 * Downloads the highest available YouTube video & audio quality (including 4K/1440p/1080p60)
 * losslessly remuxed into the confined job directory, automatically retrying 4K adaptive, HLS,
 * dual-stack, Chrome TLS impersonation, and alternative player client strategies.
 */
export async function downloadVideo(
  canonicalUrl: string,
  jobDir: string,
  options?: { allowLowResFallback?: boolean }
): Promise<string> {
  const allowLowResFallback = options?.allowLowResFallback ?? true;
  const outputTemplate = assertPathInside(jobDir, path.join(jobDir, 'source.%(ext)s'));
  const ipv4BaseArgs = await buildYtDlpBaseArgs(jobDir, {
    forceIpv4: true,
    impersonateChrome: true,
  });
  const dualStackBaseArgs = await buildYtDlpBaseArgs(jobDir, {
    forceIpv4: false,
    impersonateChrome: true,
  });
  const noCookieIpv4BaseArgs = await buildYtDlpBaseArgs(jobDir, {
    forceIpv4: true,
    omitCookies: true,
  });
  const hasCookies =
    ipv4BaseArgs.includes('--cookies') || ipv4BaseArgs.includes('--cookies-from-browser');
  const hasProxy = ipv4BaseArgs.includes('--proxy');

  logger.info('Starting yt-dlp download', {
    hasCookies,
    hasProxy,
    allowLowResFallback,
  });

  // When authenticated cookies are present, try cookie-compatible clients first, then
  // fall back to cookie-free clients (android_vr/ios) without passing --cookies.
  const orderedStrategies = hasCookies
    ? [
        ...YTDLP_DOWNLOAD_STRATEGIES.filter((s) => !s.skipCookies),
        ...YTDLP_DOWNLOAD_STRATEGIES.filter((s) => s.skipCookies),
      ]
    : YTDLP_DOWNLOAD_STRATEGIES;

  let lastError: unknown = null;

  for (const strategy of orderedStrategies) {
    if (strategy.isLowResFallback && !allowLowResFallback) {
      continue;
    }
    await cleanupPartialSourceFiles(jobDir);
    const baseArgs = strategy.skipCookies
      ? noCookieIpv4BaseArgs
      : strategy.forceIpv4 === false
        ? dualStackBaseArgs
        : ipv4BaseArgs;
    try {
      await execYtDlp(
        [
          ...baseArgs,
          ...strategy.extraArgs,
          '-f',
          strategy.format,
          '-S',
          strategy.sort,
          '--merge-output-format',
          'mkv',
          '-o',
          outputTemplate,
          '--',
          canonicalUrl,
        ],
        { maxBuffer: 50 * 1024 * 1024, timeout: 45 * 60_000 }
      );

      const downloaded = await locateDownloadedSourceFile(jobDir);
      if (downloaded) {
        logger.info('yt-dlp downloaded source video successfully', {
          strategy: strategy.name,
          file: path.basename(downloaded),
        });
        return downloaded;
      }
    } catch (err) {
      const safeReason = redactProxyFromLog(err instanceof Error ? err.message : 'unknown');
      lastError = new Error(safeReason);
      logger.warn('yt-dlp strategy failed; trying next strategy', {
        strategy: strategy.name,
        reason: safeReason,
      });
    }
  }

  if (lastError instanceof Error) {
    throw lastError;
  }
  throw new Error('yt-dlp finished without producing a video file.');
}

function parseTimestampToSeconds(ts: string): number {
  const clean = ts.trim().replace(',', '.');
  const parts = clean.split(':').map(Number);
  if (parts.some((n) => Number.isNaN(n))) return 0;
  if (parts.length === 3) {
    return parts[0] * 3600 + parts[1] * 60 + parts[2];
  }
  if (parts.length === 2) {
    return parts[0] * 60 + parts[1];
  }
  return parts[0] ?? 0;
}

/**
 * Parses WebVTT or SRT subtitle text into deduplicated timestamped transcript segments.
 */
export function parseSubtitlesToSegments(rawText: string): TranscriptSegment[] {
  const normalized = rawText.replace(/\r\n/g, '\n');
  const blocks = normalized.split(/\n{2,}/);
  const segments: TranscriptSegment[] = [];

  for (const block of blocks) {
    const lines = block
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);

    const timeLineIndex = lines.findIndex((line) => line.includes('-->'));
    if (timeLineIndex === -1) continue;

    const timeLine = lines[timeLineIndex];
    const [rawStart, rawEndPart] = timeLine.split('-->');
    if (!rawStart || !rawEndPart) continue;

    const rawEnd = rawEndPart.trim().split(/\s+/)[0] ?? '';
    const start = parseTimestampToSeconds(rawStart);
    const end = parseTimestampToSeconds(rawEnd);
    if (end <= start) continue;

    const text = lines
      .slice(timeLineIndex + 1)
      .join(' ')
      .replace(/<[^>]+>/g, '')
      .replace(/&amp;/g, '&')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/\s+/g, ' ')
      .trim();

    if (!text) continue;

    const previous = segments[segments.length - 1];
    if (previous && previous.text === text) {
      previous.end = Math.max(previous.end, end);
      continue;
    }

    segments.push({
      start: Number(start.toFixed(2)),
      end: Number(end.toFixed(2)),
      text,
    });
  }

  return segments;
}

/**
 * Attempts to fetch English manual or auto-generated YouTube captions via yt-dlp.
 * Returns null if no usable caption track exists so the pipeline can fall back to Whisper.
 */
export async function tryFetchYouTubeCaptions(
  canonicalUrl: string,
  jobDir: string
): Promise<TranscriptSegment[] | null> {
  const outputTemplate = assertPathInside(jobDir, path.join(jobDir, 'captions.%(ext)s'));

  try {
    const baseArgs = await buildYtDlpBaseArgs(jobDir);
    await execYtDlp(
      [
        ...baseArgs,
        '--skip-download',
        '--write-subs',
        '--write-auto-subs',
        '--sub-langs',
        'en,en-orig,en-US,en-GB,en.*',
        '--sub-format',
        'vtt/srt/best',
        '-o',
        outputTemplate,
        '--',
        canonicalUrl,
      ],
      { maxBuffer: 25 * 1024 * 1024, timeout: 120_000 }
    );

    const files = await fs.readdir(jobDir);
    const subtitleFiles = files
      .filter(
        (name) => name.startsWith('captions.') && (name.endsWith('.vtt') || name.endsWith('.srt'))
      )
      .sort((a, b) => {
        const aNative = /^captions\.en(?:-orig|-US|-GB)?\./i.test(a) ? 0 : 1;
        const bNative = /^captions\.en(?:-orig|-US|-GB)?\./i.test(b) ? 0 : 1;
        return aNative - bNative;
      });

    const subtitleFile = subtitleFiles[0];
    if (!subtitleFile) {
      return null;
    }

    const subtitlePath = assertPathInside(jobDir, path.join(jobDir, subtitleFile));
    const content = await fs.readFile(subtitlePath, 'utf8');
    const segments = parseSubtitlesToSegments(content);
    return segments.length > 0 ? segments : null;
  } catch (err) {
    logger.warn('YouTube captions unavailable, will fall back to Whisper', {
      reason: err instanceof Error ? err.message : 'unknown',
    });
    return null;
  }
}
