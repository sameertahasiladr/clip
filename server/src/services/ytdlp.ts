import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import { config } from '../config.js';
import { logger } from '../logger.js';
import type { TranscriptSegment } from '../types.js';
import { getRuntimeYouTubeCookiesRaw } from './cookieStore.js';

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

const BGUTIL_HTTP_PORT = 4416;
const BGUTIL_HTTP_BASE_URL = `http://127.0.0.1:${BGUTIL_HTTP_PORT}`;

let cachedBgutilServerHome: string | null | undefined;
let bgutilHttpInitPromise: Promise<string | null> | null = null;

async function resolveBgutilServerHome(): Promise<string | null> {
  if (cachedBgutilServerHome !== undefined) return cachedBgutilServerHome;
  const candidate =
    process.env.BGUTIL_POT_SERVER_HOME?.trim() || '/opt/bgutil-pot/server';
  try {
    await fs.access(path.join(candidate, 'build', 'generate_once.js'));
    cachedBgutilServerHome = candidate;
    logger.info('Detected bgutil PO Token provider', { serverHome: candidate });
    return cachedBgutilServerHome;
  } catch {
    cachedBgutilServerHome = null;
    return null;
  }
}

function isLocalPortOpen(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    const done = (open: boolean) => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(open);
    };
    socket.setTimeout(400);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

async function ensureBgutilHttpServer(): Promise<string | null> {
  const configuredUrl = process.env.BGUTIL_POT_BASE_URL?.trim();
  if (configuredUrl) return configuredUrl;

  if (await isLocalPortOpen(BGUTIL_HTTP_PORT)) {
    return BGUTIL_HTTP_BASE_URL;
  }

  if (bgutilHttpInitPromise) {
    return bgutilHttpInitPromise;
  }

  bgutilHttpInitPromise = (async () => {
    const serverHome = await resolveBgutilServerHome();
    if (!serverHome) return null;

    const mainJs = path.join(serverHome, 'build', 'main.js');
    try {
      await fs.access(mainJs);
    } catch {
      return null;
    }

    try {
      const child = spawn(process.execPath, [mainJs, '--port', String(BGUTIL_HTTP_PORT)], {
        cwd: serverHome,
        stdio: 'ignore',
        detached: true,
      });
      child.unref();

      const deadline = Date.now() + 3_500;
      while (Date.now() < deadline) {
        if (await isLocalPortOpen(BGUTIL_HTTP_PORT)) {
          logger.info('Started persistent bgutil PO Token HTTP server', {
            baseUrl: BGUTIL_HTTP_BASE_URL,
          });
          return BGUTIL_HTTP_BASE_URL;
        }
        await new Promise((r) => setTimeout(r, 250));
      }
    } catch {
      // Fall back to bgutil script provider if HTTP server cannot start
    }
    return null;
  })().finally(() => {
    bgutilHttpInitPromise = null;
  });

  return bgutilHttpInitPromise;
}

async function buildYtDlpBaseArgs(
  jobDir?: string,
  options?: {
    forceIpv4?: boolean;
    omitCookies?: boolean;
    impersonateChrome?: boolean;
    useBgutilPot?: boolean;
  }
): Promise<string[]> {
  const cmd = await resolveYtDlpCommand();
  const forceIpv4 = options?.forceIpv4 ?? true;
  const omitCookies = options?.omitCookies ?? false;
  const useBgutilPot = options?.useBgutilPot ?? false;
  const args = [
    ...(forceIpv4 ? ['--force-ipv4'] : []),
    '--no-cache-dir',
    '--no-playlist',
    '--retries',
    '2',
    '--fragment-retries',
    '2',
    '--extractor-retries',
    '1',
    '--sleep-requests',
    '1',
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

  // Wire persistent local bgutil PO Token HTTP server (or script fallback) ONLY for web-based
  // strategies so API-direct clients never block on Node cold-start timeouts.
  if (useBgutilPot) {
    const bgutilHttpUrl = await ensureBgutilHttpServer();
    if (bgutilHttpUrl) {
      args.push('--extractor-args', `youtubepot-bgutilhttp:base_url=${bgutilHttpUrl}`);
    } else {
      const bgutilHome = await resolveBgutilServerHome();
      if (bgutilHome) {
        args.push('--extractor-args', `youtubepot-bgutilscript:server_home=${bgutilHome}`);
      }
    }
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
  useBgutilPot?: boolean;
  isLowResFallback?: boolean;
}> = [
  {
    // 1. yt-dlp native web client + Deno/Node EJS + bgutil PO token + Chrome TLS impersonation
    name: 'default-hd',
    extraArgs: [],
    format: YTDLP_HD_QUALITY_FORMAT,
    sort: YTDLP_QUALITY_SORT,
    impersonateChrome: true,
    useBgutilPot: true,
  },
  {
    // 2. Android VR API-direct client — serves 4K/1080p streams without cookies or /watch HTML 429s
    name: 'android_vr-4k',
    extraArgs: ['--extractor-args', 'youtube:player_client=android_vr;player_skip=webpage,configs'],
    format: YTDLP_HD_QUALITY_FORMAT,
    sort: YTDLP_QUALITY_SORT,
    skipCookies: true,
  },
  {
    // 3. Smart TV API-direct client — supports cookies without Chrome header clash or /watch HTML 429s
    name: 'tv-4k',
    extraArgs: ['--extractor-args', 'youtube:player_client=tv;player_skip=webpage,configs'],
    format: YTDLP_HD_QUALITY_FORMAT,
    sort: YTDLP_QUALITY_SORT,
  },
  {
    // 4. Embedded web player — frequently bypasses main /watch 403 and bot checks
    name: 'web_embedded-hd',
    extraArgs: [
      '--extractor-args',
      'youtube:player_client=web_embedded;player_skip=webpage,configs',
    ],
    format: YTDLP_HD_QUALITY_FORMAT,
    sort: YTDLP_QUALITY_SORT,
  },
  {
    // 5. Safari HLS + adaptive fallback (bypasses HTTPS adaptive GVS PO-token 403s)
    name: 'web_safari-hls-hd',
    extraArgs: ['--extractor-args', 'youtube:player_client=web_safari'],
    format:
      'bestvideo[height>=1080][protocol^=m3u8]+bestaudio[protocol^=m3u8]/bestvideo[height>=720][protocol^=m3u8]+bestaudio[protocol^=m3u8]/bestvideo[height>=720]+bestaudio/best[height>=720]',
    sort: YTDLP_QUALITY_SORT,
    impersonateChrome: true,
    useBgutilPot: true,
  },
  {
    // 6. iOS HLS API-direct client — runs without cookies and skips /watch HTML
    name: 'ios-hls-hd',
    extraArgs: ['--extractor-args', 'youtube:player_client=ios;player_skip=webpage,configs'],
    format:
      'bestvideo[height>=1080][protocol^=m3u8]+bestaudio[protocol^=m3u8]/bestvideo[height>=720][protocol^=m3u8]+bestaudio[protocol^=m3u8]/best[height>=720][protocol^=m3u8]/bestvideo[height>=720]+bestaudio',
    sort: YTDLP_QUALITY_SORT,
    skipCookies: true,
  },
  {
    // 7. Native Android API-direct client — cookie-free fallback skipping /watch HTML
    name: 'android-hd',
    extraArgs: ['--extractor-args', 'youtube:player_client=android;player_skip=webpage,configs'],
    format: YTDLP_HD_QUALITY_FORMAT,
    sort: YTDLP_QUALITY_SORT,
    skipCookies: true,
  },
  {
    // 8. Resilient low-res fallback via TV Simply (requires skipCookies so yt-dlp does not skip it)
    name: 'tv_simply-any-fallback',
    extraArgs: [
      '--extractor-args',
      'youtube:player_client=tv_simply;player_skip=webpage,configs',
    ],
    format: 'bv*+ba/b',
    sort: YTDLP_QUALITY_SORT,
    skipCookies: true,
    isLowResFallback: true,
  },
  {
    // 9. Dual-stack (IPv6/IPv4) API-direct fallback in case the host's IPv4 range is blocked
    name: 'dualstack-fallback',
    extraArgs: [
      '--extractor-args',
      'youtube:player_client=android_vr,ios,tv_simply;player_skip=webpage,configs',
    ],
    format: 'bv*+ba/b',
    sort: YTDLP_QUALITY_SORT,
    forceIpv4: false,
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
 * Chrome TLS impersonation, and API-direct player client strategies.
 */
export async function downloadVideo(
  canonicalUrl: string,
  jobDir: string,
  options?: { allowLowResFallback?: boolean }
): Promise<string> {
  const allowLowResFallback = options?.allowLowResFallback ?? true;
  const outputTemplate = assertPathInside(jobDir, path.join(jobDir, 'source.%(ext)s'));
  const probeCookiesArgs = await buildYtDlpBaseArgs(jobDir);
  const hasCookies =
    probeCookiesArgs.includes('--cookies') || probeCookiesArgs.includes('--cookies-from-browser');

  logger.info('Starting yt-dlp download', {
    hasCookies,
    allowLowResFallback,
  });

  // When authenticated cookies are present, try cookie-compatible clients first, then
  // fall back to cookie-free API clients (android_vr/ios) without passing --cookies.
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
    const baseArgs = await buildYtDlpBaseArgs(jobDir, {
      forceIpv4: strategy.forceIpv4 ?? true,
      omitCookies: strategy.skipCookies ?? false,
      impersonateChrome: strategy.impersonateChrome ?? false,
      useBgutilPot: strategy.useBgutilPot ?? false,
    });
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
      const reason = err instanceof Error ? err.message : 'unknown';
      lastError = err;
      logger.warn('yt-dlp strategy failed; trying next strategy', {
        strategy: strategy.name,
        reason,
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
