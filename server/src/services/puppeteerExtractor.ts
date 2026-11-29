import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import puppeteer, { type CookieParam, type Page } from 'puppeteer-core';
import { config } from '../config.js';
import { logger } from '../logger.js';
import type { TranscriptSegment } from '../types.js';
import { getRuntimeYouTubeCookiesRaw } from './cookieStore.js';
import {
  downloadYouTubeStreamsToFile,
  ensureEnglishCaptionUrl,
  extractStreamCandidates,
  isTrustedGoogleVideoStreamUrl,
  parseTimedTextXml,
} from './youtubeFetch.js';

const execFileAsync = promisify(execFile);

export interface CapturedMediaTrack {
  url: string;
  kind: 'video' | 'audio' | 'muxed';
  itag: number;
  mimeType: string;
  height: number;
  contentLength: number;
  hasPoToken: boolean;
  verifiedPlayable: boolean;
}

export interface PuppeteerExtractionResult {
  filePath: string;
  title?: string;
  duration?: number;
  transcript?: TranscriptSegment[];
  strategy: string;
}

const ITAG_HEIGHT_MAP: Record<number, number> = {
  // 4K / 2160p
  313: 2160,
  315: 2160,
  401: 2160,
  266: 2160,
  337: 2160,
  701: 2160,
  // 1440p
  271: 1440,
  308: 1440,
  400: 1440,
  264: 1440,
  336: 1440,
  700: 1440,
  // 1080p
  137: 1080,
  248: 1080,
  299: 1080,
  303: 1080,
  399: 1080,
  335: 1080,
  699: 1080,
  // 720p
  136: 720,
  247: 720,
  298: 720,
  302: 720,
  398: 720,
  22: 720,
  698: 720,
  // 480p
  135: 480,
  244: 480,
  397: 480,
  697: 480,
  // 360p
  134: 360,
  243: 360,
  396: 360,
  18: 360,
  // 240p / 144p
  133: 240,
  242: 240,
  395: 240,
  160: 144,
  278: 144,
  394: 144,
};

const AUDIO_ITAGS = new Set([139, 140, 141, 249, 250, 251, 256, 258, 327, 328, 338]);
const MUXED_ITAGS = new Set([18, 22, 37, 38, 43]);

const ALLOWED_COOKIE_DOMAINS = new Set([
  'youtube.com',
  '.youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'music.youtube.com',
  'google.com',
  '.google.com',
  'accounts.google.com',
]);

const CHROMIUM_CANDIDATE_PATHS: readonly string[] = [
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/snap/bin/chromium',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
];

const AD_AND_TRACKER_HOSTS = [
  'doubleclick.net',
  'googlesyndication.com',
  'googleadservices.com',
  'google-analytics.com',
  'googletagmanager.com',
  'adservice.google.com',
];

function assertPathInside(baseDir: string, targetPath: string): string {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(targetPath);
  if (resolvedTarget !== resolvedBase && !resolvedTarget.startsWith(resolvedBase + path.sep)) {
    throw new Error('Attempted filesystem access outside the job working directory.');
  }
  return resolvedTarget;
}

/**
 * Returns hardened, low-memory Chromium launch flags suitable for Docker / Render containers
 * without exposing automation signals that trigger YouTube's bot check.
 */
export function buildPuppeteerLaunchArgs(): string[] {
  return [
    '--no-sandbox',
    '--disable-setuid-sandbox',
    '--disable-dev-shm-usage',
    '--disable-gpu',
    '--disable-blink-features=AutomationControlled',
    '--autoplay-policy=no-user-gesture-required',
    '--mute-audio',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-renderer-backgrounding',
    '--disable-background-timer-throttling',
    '--window-size=1920,1080',
    '--lang=en-US',
  ];
}

let cachedChromiumPath: string | null | undefined;

/**
 * Resolves an installed Chromium/Chrome executable across Linux/Docker, macOS, and Windows.
 */
export async function resolveChromiumExecutablePath(): Promise<string | null> {
  if (cachedChromiumPath !== undefined) return cachedChromiumPath;

  const envCandidates = [
    process.env.PUPPETEER_EXECUTABLE_PATH?.trim(),
    process.env.CHROME_PATH?.trim(),
    process.env.CHROMIUM_PATH?.trim(),
  ].filter((p): p is string => Boolean(p));

  for (const candidate of [...envCandidates, ...CHROMIUM_CANDIDATE_PATHS]) {
    try {
      await fs.access(candidate);
      cachedChromiumPath = candidate;
      return cachedChromiumPath;
    } catch {
      // Check next candidate path
    }
  }

  cachedChromiumPath = null;
  return null;
}

/**
 * Converts a Netscape cookies.txt string into Puppeteer CookieParam objects scoped strictly
 * to YouTube and Google auth domains, dropping expired rows and deduplicating entries.
 */
export function parseNetscapeCookiesForPuppeteer(rawText: string): CookieParam[] {
  const nowSeconds = Math.floor(Date.now() / 1000);
  const deduped = new Map<string, CookieParam>();

  for (const rawLine of rawText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const isHttpOnly = /^#HttpOnly_/i.test(line);
    if (line.startsWith('#') && !isHttpOnly) continue;

    const parts = line.split('\t');
    if (parts.length < 7) continue;

    const rawDomain = parts[0].trim().replace(/^#HttpOnly_/i, '').toLowerCase();
    if (!ALLOWED_COOKIE_DOMAINS.has(rawDomain)) continue;

    const cookiePath = parts[2].trim() || '/';
    const secure = parts[3].trim().toUpperCase() === 'TRUE';
    const expiryRaw = parts[4].trim();
    const expires = /^\d+$/.test(expiryRaw) ? Number.parseInt(expiryRaw, 10) : 0;
    if (expires > 0 && expires < nowSeconds) continue;

    const name = parts[5].trim();
    const value = parts[6].trim();
    if (!name) continue;

    const key = `${rawDomain}|${cookiePath}|${name}`;
    const param: CookieParam = {
      name,
      value,
      domain: rawDomain,
      path: cookiePath,
      secure,
      httpOnly: isHttpOnly,
      ...(expires > 0 ? { expires } : {}),
    };
    deduped.set(key, param);
  }

  return Array.from(deduped.values());
}

async function loadRawCookiesText(): Promise<string | null> {
  try {
    const runtimeRaw = getRuntimeYouTubeCookiesRaw();
    if (runtimeRaw) return runtimeRaw;

    const cookiesPath = process.env.YTDLP_COOKIES_PATH?.trim() || config.ytdlpCookiesPath;
    if (cookiesPath) {
      return await fs.readFile(cookiesPath, 'utf8');
    }

    const rawOrB64 = process.env.YTDLP_COOKIES_B64?.trim() || config.ytdlpCookiesB64;
    if (rawOrB64) {
      const looksRaw = rawOrB64.includes('\t') && rawOrB64.includes('youtube.com');
      const cleanedB64 = rawOrB64
        .replace(/-----BEGIN [^-]+-----/g, '')
        .replace(/-----END [^-]+-----/g, '')
        .replace(/\s+/g, '');
      return looksRaw ? rawOrB64 : Buffer.from(cleanedB64, 'base64').toString('utf8');
    }
  } catch {
    logger.warn('Could not load YouTube cookies for Puppeteer extractor');
  }
  return null;
}

/**
 * Normalizes a live `https://*.googlevideo.com/videoplayback` request captured from YouTube's
 * HTML5 player into a full-file stream URL (preserving its freshly decrypted `sig`/`n` and `pot`
 * PO token while stripping ephemeral chunk parameters like `range`, `rn`, `rbuf`, and `ump`).
 */
export function normalizeCapturedGoogleVideoUrl(
  rawUrl: string,
  verifiedPlayable = false
): CapturedMediaTrack | null {
  if (!isTrustedGoogleVideoStreamUrl(rawUrl)) return null;

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }

  if (!parsed.pathname.includes('/videoplayback')) return null;

  const mimeRaw = (parsed.searchParams.get('mime') ?? '').toLowerCase();
  const itag = Number.parseInt(parsed.searchParams.get('itag') ?? '0', 10) || 0;
  const contentLength = Number.parseInt(parsed.searchParams.get('clen') ?? '0', 10) || 0;
  const hasPoToken = parsed.searchParams.has('pot') && Boolean(parsed.searchParams.get('pot'));

  // Ignore SABR/UMP-only server-push endpoints that lack a standard media mime/itag
  let kind: 'video' | 'audio' | 'muxed' | null = null;
  if (MUXED_ITAGS.has(itag)) {
    kind = 'muxed';
  } else if (mimeRaw.startsWith('audio/') || AUDIO_ITAGS.has(itag)) {
    kind = 'audio';
  } else if (mimeRaw.startsWith('video/') || itag in ITAG_HEIGHT_MAP) {
    kind = 'video';
  }
  if (!kind) return null;

  // Strip ephemeral chunk/buffer query parameters so the full asset can be downloaded cleanly
  const transientParams = ['range', 'rn', 'rbuf', 'ump', 'srfvp', 'alr'];
  for (const key of transientParams) {
    parsed.searchParams.delete(key);
  }

  const height = kind === 'audio' ? 0 : (ITAG_HEIGHT_MAP[itag] ?? 720);

  return {
    url: parsed.toString(),
    kind,
    itag,
    mimeType: mimeRaw || (kind === 'audio' ? 'audio/mp4' : 'video/mp4'),
    height,
    contentLength,
    hasPoToken,
    verifiedPlayable,
  };
}

/**
 * Picks the best captured stream pair (highest verified/HD video + highest-quality audio, or
 * highest muxed fallback) from all intercepted browser `videoplayback` requests.
 */
export function selectBestCapturedMediaPair(tracks: CapturedMediaTrack[]): {
  videoUrl: string;
  audioUrl: string | null;
  height: number;
} | null {
  if (tracks.length === 0) return null;

  const sortVideo = (a: CapturedMediaTrack, b: CapturedMediaTrack) => {
    if (a.verifiedPlayable !== b.verifiedPlayable) return a.verifiedPlayable ? -1 : 1;
    if (a.hasPoToken !== b.hasPoToken) return a.hasPoToken ? -1 : 1;
    if (b.height !== a.height) return b.height - a.height;
    return b.contentLength - a.contentLength;
  };

  const sortAudio = (a: CapturedMediaTrack, b: CapturedMediaTrack) => {
    if (a.verifiedPlayable !== b.verifiedPlayable) return a.verifiedPlayable ? -1 : 1;
    if (a.hasPoToken !== b.hasPoToken) return a.hasPoToken ? -1 : 1;
    const aMp4 = a.mimeType.startsWith('audio/mp4') ? 1 : 0;
    const bMp4 = b.mimeType.startsWith('audio/mp4') ? 1 : 0;
    if (b.contentLength !== a.contentLength) return b.contentLength - a.contentLength;
    return bMp4 - aMp4;
  };

  const videos = tracks.filter((t) => t.kind === 'video').sort(sortVideo);
  const audios = tracks.filter((t) => t.kind === 'audio').sort(sortAudio);
  const muxed = tracks.filter((t) => t.kind === 'muxed').sort(sortVideo);

  if (videos[0] && audios[0]) {
    return {
      videoUrl: videos[0].url,
      audioUrl: audios[0].url,
      height: videos[0].height,
    };
  }

  if (muxed[0]) {
    return {
      videoUrl: muxed[0].url,
      audioUrl: null,
      height: muxed[0].height,
    };
  }

  return null;
}

/**
 * Downloads a trusted `googlevideo.com` URL directly inside the live Chromium browser context
 * using chunked `Range` requests, writing each chunk straight to disk via a Node binding so
 * Chromium's authentic TLS/HTTP2 stack and active session cookies handle the transfer.
 */
async function downloadStreamInsideBrowser(params: {
  page: Page;
  streamUrl: string;
  targetPath: string;
  maxBytes?: number;
}): Promise<void> {
  const { page, streamUrl, targetPath, maxBytes = 500 * 1024 * 1024 } = params;

  if (!isTrustedGoogleVideoStreamUrl(streamUrl)) {
    throw new Error('Refused untrusted stream URL inside browser download.');
  }

  const handle = await fs.open(targetPath, 'w');
  const bindingName = `__clipgenieWrite_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let totalWritten = 0;

  try {
    await page.exposeFunction(bindingName, async (base64Chunk: string): Promise<number> => {
      const buf = Buffer.from(base64Chunk, 'base64');
      totalWritten += buf.length;
      if (totalWritten > maxBytes) {
        throw new Error('Downloaded stream exceeded maximum size safety cap.');
      }
      await handle.write(buf);
      return buf.length;
    });

    const result = await page.evaluate(
      async (url: string, writerName: string, sizeCap: number) => {
        const writeChunk = (window as unknown as Record<string, (b64: string) => Promise<number>>)[
          writerName
        ];
        const CHUNK_SIZE = 2 * 1024 * 1024; // 2 MiB per chunk

        const toBase64 = (bytes: Uint8Array): string => {
          let binary = '';
          const step = 0x8000;
          for (let i = 0; i < bytes.length; i += step) {
            binary += String.fromCharCode(...bytes.subarray(i, i + step));
          }
          return btoa(binary);
        };

        let offset = 0;
        let expectedTotal: number | null = null;

        while (offset < sizeCap) {
          const end = expectedTotal !== null ? Math.min(offset + CHUNK_SIZE - 1, expectedTotal - 1) : offset + CHUNK_SIZE - 1;
          const res = await fetch(url, {
            method: 'GET',
            credentials: 'include',
            headers: {
              Range: `bytes=${offset}-${end}`,
            },
          });

          if (res.status === 416) {
            break;
          }
          if (!res.ok) {
            return { ok: false, status: res.status, totalBytes: offset };
          }

          const contentRange = res.headers.get('content-range');
          if (contentRange) {
            const match = contentRange.match(/\/(\d+)$/);
            if (match) {
              expectedTotal = Number.parseInt(match[1], 10);
            }
          }

          const arrayBuf = await res.arrayBuffer();
          const bytes = new Uint8Array(arrayBuf);
          if (bytes.length === 0) break;

          await writeChunk(toBase64(bytes));
          offset += bytes.length;

          // Non-range full response (HTTP 200) finishes in one shot
          if (res.status === 200) break;
          if (expectedTotal !== null && offset >= expectedTotal) break;
          if (bytes.length < CHUNK_SIZE) break;
        }

        return { ok: offset > 10_000, status: 200, totalBytes: offset };
      },
      streamUrl,
      bindingName,
      maxBytes
    );

    if (!result.ok) {
      throw new Error(`In-browser Chromium stream fetch failed with HTTP ${result.status}`);
    }
  } finally {
    await handle.close();
  }
}

async function fetchCaptionsFromPlayerResponse(
  playerResponse: Record<string, unknown> | null,
  cookieHeader?: string,
  userAgent?: string
): Promise<TranscriptSegment[]> {
  if (!playerResponse) return [];
  const captions = playerResponse.captions as
    | {
        playerCaptionsTracklistRenderer?: {
          captionTracks?: Array<{ baseUrl?: string; languageCode?: string; kind?: string }>;
        };
      }
    | undefined;
  const tracks = captions?.playerCaptionsTracklistRenderer?.captionTracks ?? [];
  if (tracks.length === 0) return [];

  const sorted = [...tracks].sort((a, b) => {
    const aEn = (a.languageCode ?? '').toLowerCase().startsWith('en') ? 0 : 1;
    const bEn = (b.languageCode ?? '').toLowerCase().startsWith('en') ? 0 : 1;
    if (aEn !== bEn) return aEn - bEn;
    return (a.kind === 'asr' ? 1 : 0) - (b.kind === 'asr' ? 1 : 0);
  });

  for (const track of sorted.slice(0, 2)) {
    if (!track.baseUrl) continue;
    const englishUrl = ensureEnglishCaptionUrl(track.baseUrl, track.languageCode);
    if (!englishUrl) continue;
    try {
      const res = await fetch(englishUrl, {
        headers: {
          ...(userAgent ? { 'User-Agent': userAgent } : {}),
          ...(cookieHeader ? { Cookie: cookieHeader } : {}),
        },
        signal: AbortSignal.timeout(8_000),
      });
      if (!res.ok) continue;
      const xml = await res.text();
      const segs = parseTimedTextXml(xml);
      if (segs.length > 0) return segs;
    } catch {
      // Try next caption track
    }
  }
  return [];
}

/**
 * Alternative headless-Chromium (Puppeteer) YouTube extractor & downloader.
 * Runs YouTube's real HTML5 player, JS signature solver, and BotGuard PO-token attestation
 * inside Chromium, captures live authorized `googlevideo.com/videoplayback` streams (from both
 * `/watch` and `/embed` pages), and downloads via Node or in-browser Chromium fetch without
 * requiring any residential proxy.
 */
export async function extractAndDownloadWithPuppeteer(params: {
  videoId: string;
  canonicalUrl: string;
  jobDir: string;
}): Promise<PuppeteerExtractionResult | null> {
  const { videoId, jobDir } = params;

  const executablePath = await resolveChromiumExecutablePath();
  if (!executablePath) {
    logger.warn('Chromium executable not found; skipping Puppeteer extraction fallback', {
      videoId,
    });
    return null;
  }

  logger.info('Starting Puppeteer headless-Chromium YouTube extraction fallback', {
    videoId,
    executablePath,
  });

  const browser = await puppeteer.launch({
    executablePath,
    headless: true,
    args: buildPuppeteerLaunchArgs(),
    defaultViewport: { width: 1920, height: 1080 },
    timeout: 25_000,
  });

  try {
    const page = await browser.newPage();

    // Remove HeadlessChrome token from UA so YouTube serves standard desktop HTML5 streams
    const rawUa = await browser.userAgent();
    const browserUa = rawUa.replace(/HeadlessChrome/gi, 'Chrome');
    await page.setUserAgent(browserUa);
    await page.setExtraHTTPHeaders({
      'Accept-Language': 'en-US,en;q=0.9',
    });

    // Minimal stealth patches before any YouTube script executes
    await page.evaluateOnNewDocument(() => {
      Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
      Object.defineProperty(navigator, 'languages', { get: () => ['en-US', 'en'] });
      if (!(window as unknown as Record<string, unknown>).chrome) {
        (window as unknown as Record<string, unknown>).chrome = { runtime: {} };
      }
    });

    // Inject user's uploaded YouTube cookies (if configured) directly into Chromium's cookie jar
    const rawCookies = await loadRawCookiesText();
    if (rawCookies) {
      const puppeteerCookies = parseNetscapeCookiesForPuppeteer(rawCookies);
      if (puppeteerCookies.length > 0) {
        await page.setCookie(...puppeteerCookies);
        logger.info('Injected YouTube cookies into Puppeteer browser context', {
          videoId,
          cookieCount: puppeteerCookies.length,
        });
      }
    }

    // Intercept network requests to block ads/fonts (faster load + skip pre-roll ads) and capture
    // authorized `googlevideo.com/videoplayback` streams emitted by YouTube's own HTML5 player.
    const capturedTracks = new Map<string, CapturedMediaTrack>();
    let capturedPlayerResponse: Record<string, unknown> | null = null;
    let capturedTitle: string | undefined;
    let capturedDuration: number | undefined;

    await page.setRequestInterception(true);
    page.on('request', (req) => {
      const reqUrl = req.url();
      const resourceType = req.resourceType();

      try {
        const host = new URL(reqUrl).hostname.toLowerCase();
        if (
          resourceType === 'font' ||
          AD_AND_TRACKER_HOSTS.some((blocked) => host === blocked || host.endsWith('.' + blocked))
        ) {
          void req.abort().catch(() => {});
          return;
        }
      } catch {
        // Ignore malformed URLs
      }

      if (reqUrl.includes('googlevideo.com/videoplayback')) {
        const track = normalizeCapturedGoogleVideoUrl(reqUrl, false);
        if (track) {
          const key = `${track.kind}:${track.itag}`;
          const existing = capturedTracks.get(key);
          if (!existing || (!existing.verifiedPlayable && track.hasPoToken)) {
            capturedTracks.set(key, track);
          }
        }
      }

      void req.continue().catch(() => {});
    });

    page.on('response', async (res) => {
      const resUrl = res.url();
      const status = res.status();

      if (resUrl.includes('googlevideo.com/videoplayback') && (status === 200 || status === 206)) {
        const track = normalizeCapturedGoogleVideoUrl(resUrl, true);
        if (track) {
          capturedTracks.set(`${track.kind}:${track.itag}`, track);
        }
        return;
      }

      if (resUrl.includes('/youtubei/v1/player') && status >= 200 && status < 300) {
        try {
          const json = (await res.json()) as Record<string, unknown>;
          const playability = json.playabilityStatus as { status?: string } | undefined;
          if (playability?.status === 'OK') {
            capturedPlayerResponse = json;
            const vd = json.videoDetails as { title?: string; lengthSeconds?: string } | undefined;
            if (vd?.title) capturedTitle = vd.title;
            if (vd?.lengthSeconds && Number(vd.lengthSeconds) > 0) {
              capturedDuration = Number(vd.lengthSeconds);
            }
          }
        } catch {
          // Ignore non-JSON or cancelled responses
        }
      }
    });

    const pageAttempts: Array<{ strategy: string; url: string; waitMs: number }> = [
      {
        strategy: 'puppeteer-watch',
        url: `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}&hl=en`,
        waitMs: 11_000,
      },
      {
        strategy: 'puppeteer-embed',
        url: `https://www.youtube.com/embed/${encodeURIComponent(videoId)}?autoplay=1&mute=1&hl=en`,
        waitMs: 9_000,
      },
    ];

    let winningStrategy = 'puppeteer-watch';

    for (const attempt of pageAttempts) {
      try {
        await page.goto(attempt.url, {
          waitUntil: 'domcontentloaded',
          timeout: 25_000,
        });

        // Dismiss YouTube consent banner if shown, trigger playback, and request HD/4K quality
        await page
          .evaluate(() => {
            const consentBtn = document.querySelector<HTMLButtonElement>(
              'button[aria-label*="Accept"], form[action*="consent"] button'
            );
            if (consentBtn) consentBtn.click();

            const player = document.getElementById('movie_player') as
              | (HTMLElement & {
                  setPlaybackQualityRange?: (min: string, max: string) => void;
                  playVideo?: () => void;
                  mute?: () => void;
                })
              | null;
            if (player) {
              try {
                player.mute?.();
                player.setPlaybackQualityRange?.('hd2160', 'hd2160');
                player.setPlaybackQualityRange?.('hd1080', 'hd1080');
                player.playVideo?.();
              } catch {
                // Player API may not be ready yet
              }
            }

            const playBtn = document.querySelector<HTMLButtonElement>(
              '.ytp-large-play-button, .ytp-play-button'
            );
            if (playBtn) {
              playBtn.click();
            }
          })
          .catch(() => {});

        // Read inline ytInitialPlayerResponse from the live watch/embed DOM
        const domPlayerResponse = await page
          .evaluate(() => {
            const w = window as unknown as { ytInitialPlayerResponse?: Record<string, unknown> };
            return w.ytInitialPlayerResponse ?? null;
          })
          .catch(() => null);

        if (domPlayerResponse) {
          const playability = domPlayerResponse.playabilityStatus as
            | { status?: string; reason?: string }
            | undefined;
          if (playability?.status === 'OK' && !capturedPlayerResponse) {
            capturedPlayerResponse = domPlayerResponse;
          }
          const vd = domPlayerResponse.videoDetails as
            | { title?: string; lengthSeconds?: string }
            | undefined;
          if (vd?.title && !capturedTitle) capturedTitle = vd.title;
          if (vd?.lengthSeconds && Number(vd.lengthSeconds) > 0 && !capturedDuration) {
            capturedDuration = Number(vd.lengthSeconds);
          }
        }

        // Wait for live video + audio videoplayback network requests to appear
        const waitDeadline = Date.now() + attempt.waitMs;
        while (Date.now() < waitDeadline) {
          const pair = selectBestCapturedMediaPair(Array.from(capturedTracks.values()));
          if (pair && pair.height >= 720) {
            break;
          }
          await new Promise((r) => setTimeout(r, 400));
        }

        winningStrategy = attempt.strategy;
        const foundPair = selectBestCapturedMediaPair(Array.from(capturedTracks.values()));
        if (foundPair) {
          break;
        }
      } catch (navErr) {
        logger.warn('Puppeteer page strategy failed; trying next page strategy', {
          videoId,
          strategy: attempt.strategy,
          reason: navErr instanceof Error ? navErr.message : 'unknown',
        });
      }
    }

    // Build ordered stream pairs: live network-captured pairs (already carrying fresh PO tokens &
    // decrypted signatures) first, followed by any direct streamingData candidates from the browser.
    const candidatePairs: Array<{ videoUrl: string; audioUrl: string | null; height: number; isHls?: boolean }> = [];
    const capturedPair = selectBestCapturedMediaPair(Array.from(capturedTracks.values()));
    if (capturedPair) {
      candidatePairs.push(capturedPair);
    }

    if (capturedPlayerResponse) {
      const streamingData = capturedPlayerResponse.streamingData as Parameters<
        typeof extractStreamCandidates
      >[0];
      for (const pair of extractStreamCandidates(streamingData)) {
        candidatePairs.push(pair);
      }
    }

    if (candidatePairs.length === 0) {
      logger.warn('Puppeteer did not capture any playable YouTube media streams', {
        videoId,
        capturedTrackCount: capturedTracks.size,
      });
      return null;
    }

    // Grab the live browser cookie header (includes any fresh VISITOR_INFO1_LIVE / YSC / GPS cookies)
    const liveCookies = await page.cookies('https://www.youtube.com');
    const liveCookieHeader = liveCookies.map((c) => `${c.name}=${c.value}`).join('; ') || undefined;

    const transcript = await fetchCaptionsFromPlayerResponse(
      capturedPlayerResponse,
      liveCookieHeader,
      browserUa
    );

    const puppeteerTargetDir = assertPathInside(jobDir, path.join(jobDir, 'puppeteer-dl'));
    await fs.mkdir(puppeteerTargetDir, { recursive: true });

    for (const pair of candidatePairs) {
      // Path 1: Fast direct download via Node/FFmpeg using Chromium's exact UA, Referer, Origin & live cookies
      try {
        const downloadedPath = await downloadYouTubeStreamsToFile({
          videoStreamUrl: pair.videoUrl,
          audioStreamUrl: pair.audioUrl,
          isHls: pair.isHls,
          userAgent: browserUa,
          cookieHeader: liveCookieHeader,
          referer: 'https://www.youtube.com/',
          origin: 'https://www.youtube.com',
          jobDir: puppeteerTargetDir,
        });
        logger.info('Downloaded YouTube video via Puppeteer extracted stream', {
          videoId,
          strategy: winningStrategy,
          transferMode: 'direct-node',
          height: pair.height,
        });
        return {
          filePath: downloadedPath,
          title: capturedTitle,
          duration: capturedDuration,
          transcript: transcript.length > 0 ? transcript : undefined,
          strategy: `${winningStrategy}:direct`,
        };
      } catch (directErr) {
        logger.warn('Direct download of Puppeteer stream failed; retrying inside Chromium context', {
          videoId,
          strategy: winningStrategy,
          reason: directErr instanceof Error ? directErr.message : 'unknown',
        });
      }

      // Path 2: In-browser Chromium chunked fetch (identical TLS fingerprint + active session)
      if (!pair.isHls) {
        try {
          const outputPath = assertPathInside(
            puppeteerTargetDir,
            path.join(puppeteerTargetDir, pair.audioUrl ? 'source.mkv' : 'source.mp4')
          );

          if (!pair.audioUrl) {
            await downloadStreamInsideBrowser({
              page,
              streamUrl: pair.videoUrl,
              targetPath: outputPath,
            });
          } else {
            const tempVideo = assertPathInside(
              puppeteerTargetDir,
              path.join(puppeteerTargetDir, 'browser-video.bin')
            );
            const tempAudio = assertPathInside(
              puppeteerTargetDir,
              path.join(puppeteerTargetDir, 'browser-audio.bin')
            );

            await downloadStreamInsideBrowser({
              page,
              streamUrl: pair.videoUrl,
              targetPath: tempVideo,
            });
            await downloadStreamInsideBrowser({
              page,
              streamUrl: pair.audioUrl,
              targetPath: tempAudio,
            });

            await execFileAsync(
              'ffmpeg',
              [
                '-y',
                '-loglevel',
                'error',
                '-i',
                tempVideo,
                '-i',
                tempAudio,
                '-map',
                '0:v:0',
                '-map',
                '1:a:0',
                '-c',
                'copy',
                '-shortest',
                outputPath,
              ],
              { timeout: 15 * 60_000 }
            );
          }

          const stat = await fs.stat(outputPath);
          if (stat.size > 10_000) {
            logger.info('Downloaded YouTube video via in-browser Chromium fetch', {
              videoId,
              strategy: winningStrategy,
              transferMode: 'in-browser',
              height: pair.height,
              bytes: stat.size,
            });
            return {
              filePath: outputPath,
              title: capturedTitle,
              duration: capturedDuration,
              transcript: transcript.length > 0 ? transcript : undefined,
              strategy: `${winningStrategy}:in-browser`,
            };
          }
        } catch (browserDlErr) {
          logger.warn('In-browser Chromium stream download failed; trying next captured pair', {
            videoId,
            strategy: winningStrategy,
            reason: browserDlErr instanceof Error ? browserDlErr.message : 'unknown',
          });
        }
      }
    }

    return null;
  } catch (err) {
    logger.warn('Puppeteer headless-Chromium extraction failed', {
      videoId,
      reason: err instanceof Error ? err.message : 'unknown',
    });
    return null;
  } finally {
    await Promise.race([
      browser.close().catch(() => {}),
      new Promise((r) => setTimeout(r, 4_000)),
    ]);
  }
}
