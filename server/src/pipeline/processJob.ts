import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { config } from '../config.js';
import { logger } from '../logger.js';
import { AppError } from '../middleware/errorHandler.js';
import type { JobStore } from '../queue/jobStore.js';
import { uploadClipToCloudinary } from '../services/cloudinary.js';
import { renderVerticalClip } from '../services/ffmpeg.js';
import { ensureEnglishTranscript, selectBestMoments } from '../services/momentSelector.js';
import { transcribeWithWhisper } from '../services/whisper.js';
import {
  downloadYouTubeStreamsToFile,
  fetchYouTubeVideoInfo,
  type StreamCandidate,
} from '../services/youtubeFetch.js';
import {
  downloadVideo,
  resolveYtDlpCommand,
  tryFetchYouTubeCaptions,
} from '../services/ytdlp.js';
import { extractAndDownloadWithPuppeteer } from '../services/puppeteerExtractor.js';
import type { CaptionCue, ClipResult, JobRecord, TranscriptSegment } from '../types.js';
import { parseCanonicalYouTubeUrl } from '../validation.js';

const execFileAsync = promisify(execFile);

export const EXPORTS_BASE_DIR = path.resolve(os.tmpdir(), 'clipgenie-exports');
export const UPLOADS_BASE_DIR = path.resolve(os.tmpdir(), 'clipgenie-uploads');
export const AUDIO_TRACKS_BASE_DIR = path.resolve(os.tmpdir(), 'clipgenie-audio');
export const VERTICAL_4K_WIDTH = 2160 as const;
export const VERTICAL_4K_HEIGHT = 3840 as const;
export const VERTICAL_4K_RESOLUTION = '2160x3840' as const;
export const VERTICAL_4K_SCALE_FILTER = 'scale=2160:3840' as const;
export const VERTICAL_4K_VIDEO_CODEC = 'libx264' as const;
export const VERTICAL_4K_CRF = 18 as const;
export const VERTICAL_4K_PRESET = 'slow' as const;
export const VERTICAL_4K_TARGET_BITRATE = '35000k';

const ALLOWED_AUDIO_EXTS = ['.mp3', '.wav', '.m4a', '.ogg', '.flac', '.webm'] as const;

export async function resolveCustomAudioTrackPath(trackId: string): Promise<string | null> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(trackId)) {
    return null;
  }
  for (const ext of ALLOWED_AUDIO_EXTS) {
    const candidate = path.resolve(AUDIO_TRACKS_BASE_DIR, `${trackId}${ext}`);
    if (!candidate.startsWith(AUDIO_TRACKS_BASE_DIR + path.sep)) continue;
    try {
      await fs.access(candidate);
      return candidate;
    } catch {
      // Try next supported extension
    }
  }
  return null;
}

function hasCloudinaryConfig(): boolean {
  return Boolean(
    config.cloudinaryCloudName && config.cloudinaryApiKey && config.cloudinaryApiSecret
  );
}

async function isYtDlpAvailable(): Promise<boolean> {
  return Boolean(await resolveYtDlpCommand());
}

async function probeLocalVideoInfo(
  filePath: string
): Promise<{ duration: number; width: number; height: number; bitrateKbps: number }> {
  const { stdout } = await execFileAsync(
    'ffprobe',
    [
      '-v',
      'error',
      '-select_streams',
      'v:0',
      '-show_entries',
      'format=duration,bit_rate:stream=width,height,bit_rate',
      '-of',
      'json',
      filePath,
    ],
    { timeout: 30_000 }
  );
  const parsed = JSON.parse(stdout) as {
    format?: { duration?: string; bit_rate?: string };
    streams?: Array<{ width?: number; height?: number; bit_rate?: string }>;
  };
  const seconds = Number.parseFloat(parsed.format?.duration ?? '');
  if (!Number.isFinite(seconds) || seconds <= 0) {
    throw new Error('Could not read downloaded video duration.');
  }
  if (seconds > config.maxVideoDurationSeconds) {
    const maxMinutes = Math.round(config.maxVideoDurationSeconds / 60);
    throw new Error(`Videos longer than ${maxMinutes} minutes are not supported.`);
  }
  const rawBitrate = Number.parseInt(
    parsed.streams?.[0]?.bit_rate ?? parsed.format?.bit_rate ?? '0',
    10
  );
  return {
    duration: Math.round(seconds),
    width: parsed.streams?.[0]?.width ?? 0,
    height: parsed.streams?.[0]?.height ?? 0,
    bitrateKbps: Number.isFinite(rawBitrate) && rawBitrate > 0 ? Math.round(rawBitrate / 1000) : 0,
  };
}

function buildRelativeCaptionCues(
  transcript: TranscriptSegment[],
  clipStart: number,
  clipEnd: number
): CaptionCue[] {
  return transcript
    .filter((seg) => seg.end > clipStart && seg.start < clipEnd)
    .map((seg) => ({
      start: Number(Math.max(0, seg.start - clipStart).toFixed(2)),
      end: Number(Math.min(clipEnd - clipStart, seg.end - clipStart).toFixed(2)),
      text: seg.text.toUpperCase(),
    }))
    .filter((cue) => cue.end > cue.start && cue.text.length > 0);
}

const ALLOWED_SOURCE_VIDEO_EXTS = new Set(['.mp4', '.mkv', '.webm', '.mov', '.avi']);

function isPathInsideBase(targetPath: string, baseDir: string): boolean {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(targetPath);
  return resolvedTarget.startsWith(resolvedBase + path.sep);
}

async function persistJobSourceVideo(
  jobId: string,
  downloadedVideoPath: string
): Promise<string | undefined> {
  const jobExportDir = path.resolve(EXPORTS_BASE_DIR, jobId);
  if (!isPathInsideBase(jobExportDir, EXPORTS_BASE_DIR)) {
    return undefined;
  }

  const rawExt = path.extname(downloadedVideoPath).toLowerCase();
  const safeExt = ALLOWED_SOURCE_VIDEO_EXTS.has(rawExt) ? rawExt : '.mp4';
  const targetSourcePath = path.resolve(jobExportDir, `source${safeExt}`);
  if (!isPathInsideBase(targetSourcePath, jobExportDir)) {
    return undefined;
  }

  try {
    await fs.mkdir(jobExportDir, { recursive: true });
    await fs.copyFile(downloadedVideoPath, targetSourcePath);
    return targetSourcePath;
  } catch (err) {
    logger.warn('Could not cache source video for fast clip regeneration', {
      jobId,
      reason: err instanceof Error ? err.message : 'unknown',
    });
    return undefined;
  }
}

async function persistLocalClipExport(
  jobId: string,
  clipIndex: number,
  videoPath: string,
  posterPath: string | null,
  cacheVersion?: number
): Promise<{ videoUrl: string; posterUrl?: string }> {
  const jobExportDir = path.resolve(EXPORTS_BASE_DIR, jobId);
  if (!jobExportDir.startsWith(EXPORTS_BASE_DIR + path.sep)) {
    throw new Error('Unsafe export directory path.');
  }

  await fs.mkdir(jobExportDir, { recursive: true });

  const mp4Filename = `clip-${clipIndex + 1}.mp4`;
  const targetMp4 = path.resolve(jobExportDir, mp4Filename);
  if (!targetMp4.startsWith(jobExportDir + path.sep)) {
    throw new Error('Unsafe export MP4 path.');
  }
  await fs.copyFile(videoPath, targetMp4);

  const versionSuffix = cacheVersion ? `?v=${cacheVersion}` : '';

  let posterUrl: string | undefined;
  if (posterPath) {
    const jpgFilename = `clip-${clipIndex + 1}.jpg`;
    const targetJpg = path.resolve(jobExportDir, jpgFilename);
    if (targetJpg.startsWith(jobExportDir + path.sep)) {
      await fs.copyFile(posterPath, targetJpg);
      posterUrl = `/api/jobs/${jobId}/clips/${jpgFilename}${versionSuffix}`;
    }
  }

  return {
    videoUrl: `/api/jobs/${jobId}/clips/${mp4Filename}${versionSuffix}`,
    posterUrl,
  };
}

/**
 * Executes the full server-side ClipGenie YouTube pipeline:
 * 1. Fetch YouTube metadata & download the actual YouTube video into jobDir/source.mp4 (yt-dlp or direct stream)
 * 2. Extract timestamped captions (YouTube captions -> yt-dlp subs -> Whisper fallback on source.mp4)
 * 3. Select all N non-overlapping moments (Claude -> Gemini -> real transcript/chapter scorer + top-up)
 * 4. Cut & format every moment from local source.mp4 into 9:16 vertical H.264/AAC MP4 clips with ffmpeg
 * 5. Upload each MP4 to Cloudinary (when configured) or serve locally via /api/jobs/:id/clips/:filename
 * 6. Always delete temporary downloaded source video and working files in finally
 */
export async function processClipJob(jobId: string, store: JobStore): Promise<void> {
  const job: JobRecord | null = await store.get(jobId);
  if (!job) {
    logger.warn('Skipping unknown job ID', { jobId });
    return;
  }

  const baseTempRoot = path.resolve(os.tmpdir(), 'clipgenie-jobs');
  const jobDir = path.resolve(baseTempRoot, jobId);

  if (!jobDir.startsWith(baseTempRoot + path.sep)) {
    throw new Error('Unsafe job working directory path.');
  }

  await fs.mkdir(jobDir, { recursive: true });

  try {
    let videoId = 'uploaded';
    let canonicalUrl = job.url;
    let videoTitle = job.sourceTitle ?? 'Uploaded Video';
    let videoAuthor = 'Creator Upload';
    let thumbnailUrl: string | undefined;
    let chapters: Array<{ start: number; title: string }> = [];
    let transcript: TranscriptSegment[] = [];
    let videoDuration = 60;
    let downloadedVideoPath: string | null = null;
    let sourceWidth = 0;
    let sourceHeight = 0;
    let ytdlpInstalled = false;

    if (job.uploadedFilePath) {
      const resolvedUpload = path.resolve(job.uploadedFilePath);
      if (!resolvedUpload.startsWith(UPLOADS_BASE_DIR + path.sep)) {
        throw new Error('Unsafe uploaded video path.');
      }
      await fs.access(resolvedUpload);
      downloadedVideoPath = resolvedUpload;

      await store.updateProgress(jobId, {
        status: 'processing',
        step: 'Fetching video',
        progress: 24,
      });

      const probed = await probeLocalVideoInfo(downloadedVideoPath);
      videoDuration = probed.duration;
      sourceWidth = probed.width;
      sourceHeight = probed.height;
      logger.info('Probed uploaded source video quality', {
        jobId,
        sourceWidth,
        sourceHeight,
        duration: videoDuration,
      });
    } else {
      const parsedUrl = parseCanonicalYouTubeUrl(job.url);
      if (!parsedUrl.valid || !parsedUrl.videoId || !parsedUrl.canonicalUrl) {
        throw new Error(parsedUrl.error ?? 'Invalid YouTube URL.');
      }

      videoId = parsedUrl.videoId;
      canonicalUrl = parsedUrl.canonicalUrl;

      await store.updateProgress(jobId, {
        status: 'processing',
        step: 'Fetching video',
        progress: 12,
      });

      logger.info('Starting server-side YouTube clip job', {
        jobId,
        videoId,
        clipLength: job.clipLength,
        clipCount: job.clipCount,
        captions: job.captions,
      });

      const videoInfo = await fetchYouTubeVideoInfo(videoId, canonicalUrl);
      videoTitle = videoInfo.title;
      videoAuthor = videoInfo.author;
      thumbnailUrl = videoInfo.thumbnailUrl;
      chapters = videoInfo.chapters;
      transcript = videoInfo.transcript;
      videoDuration = videoInfo.duration;

      let ytDlpErrorReason = '';

      await store.updateProgress(jobId, {
        step: 'Fetching video',
        progress: 20,
        sourceCopyright: {
          videoId,
          title: videoInfo.title,
          channelName: videoInfo.author,
          channelId: videoInfo.channelId,
          canonicalUrl,
          sourceLicense: videoInfo.sourceLicense,
          category: videoInfo.category,
          hasLicensedMusicSignals: videoInfo.hasLicensedMusicSignals,
          audioMode: job.audioMode ?? 'original',
        },
      });

      const candidates: StreamCandidate[] =
        videoInfo.streamCandidates.length > 0
          ? videoInfo.streamCandidates
          : videoInfo.streamUrl
            ? [
                {
                  videoUrl: videoInfo.streamUrl,
                  audioUrl: videoInfo.audioStreamUrl,
                  height: 0,
                  userAgent: videoInfo.streamUserAgent,
                  clientName: 'DIRECT',
                },
              ]
            : [];

      const hasHdDirectCandidate = candidates.some((c) => c.height >= 1080);

      // Stage 1b: Download the highest available YouTube source video (4K/1440p/1080p)
      ytdlpInstalled = await isYtDlpAvailable();
      if (ytdlpInstalled) {
        try {
          downloadedVideoPath = await downloadVideo(canonicalUrl, jobDir, {
            allowLowResFallback: !hasHdDirectCandidate,
          });
          logger.info('Downloaded YouTube video via yt-dlp', { jobId, videoId });
        } catch (err) {
          ytDlpErrorReason = err instanceof Error ? err.message : 'yt-dlp download failed';
          logger.warn('yt-dlp download failed; checking direct YouTube stream', {
            jobId,
            videoId,
            reason: ytDlpErrorReason,
          });
        }
      } else {
        logger.warn('yt-dlp executable unavailable; relying on direct YouTube stream fallback', {
          jobId,
          videoId,
        });
      }

      if (downloadedVideoPath) {
        try {
          const probed = await probeLocalVideoInfo(downloadedVideoPath);
          videoDuration = probed.duration;
          sourceWidth = probed.width;
          sourceHeight = probed.height;
        } catch (probeErr) {
          if (probeErr instanceof Error && /longer than \d+ minutes/i.test(probeErr.message)) {
            throw probeErr;
          }
        }
      }

      // If yt-dlp failed OR downloaded a lower-resolution stream than an available 4K/1440p/1080p direct candidate,
      // try direct candidates that offer strictly higher resolution so we never settle for 360p/720p when 4K/1080p exists.
      let lastDirectDownloadError = '';
      const shouldTryDirectUpgrade =
        !downloadedVideoPath ||
        (sourceHeight > 0 &&
          sourceHeight < 1440 &&
          candidates.some((c) => c.height > sourceHeight));

      if (shouldTryDirectUpgrade && candidates.length > 0) {
        const directTargetDir = downloadedVideoPath
          ? path.resolve(jobDir, 'direct-hd')
          : jobDir;
        if (directTargetDir !== jobDir) {
          if (!directTargetDir.startsWith(jobDir + path.sep)) {
            throw new Error('Unsafe direct download subdirectory.');
          }
          await fs.mkdir(directTargetDir, { recursive: true });
        }

        const candidateList = downloadedVideoPath
          ? candidates.filter((c) => c.height > sourceHeight)
          : candidates;

        for (const candidate of candidateList) {
          try {
            const directPath = await downloadYouTubeStreamsToFile({
              videoStreamUrl: candidate.videoUrl,
              audioStreamUrl: candidate.audioUrl,
              isHls: candidate.isHls,
              userAgent: candidate.userAgent,
              cookieHeader: candidate.useCookies ? videoInfo.cookieHeader : undefined,
              jobDir: directTargetDir,
            });
            const directProbed = await probeLocalVideoInfo(directPath).catch(() => null);
            if (
              !downloadedVideoPath ||
              (directProbed && directProbed.height > sourceHeight)
            ) {
              downloadedVideoPath = directPath;
              if (directProbed) {
                videoDuration = directProbed.duration;
                sourceWidth = directProbed.width;
                sourceHeight = directProbed.height;
              }
              logger.info('Downloaded YouTube video via direct stream into server temp folder', {
                jobId,
                videoId,
                client: candidate.clientName,
                height: directProbed?.height ?? candidate.height,
                isHls: Boolean(candidate.isHls),
                adaptiveMux: Boolean(candidate.audioUrl),
              });
              break;
            }
          } catch (err) {
            lastDirectDownloadError = err instanceof Error ? err.message : 'unknown';
            logger.warn('Direct stream candidate download failed; trying next quality fallback', {
              jobId,
              videoId,
              client: candidate.clientName,
              height: candidate.height,
              isHls: Boolean(candidate.isHls),
              reason: lastDirectDownloadError,
            });
          }
        }
      }

      if (!downloadedVideoPath) {
        logger.info('yt-dlp and direct streams failed; attempting Puppeteer Chromium extraction', {
          jobId,
          videoId,
        });
        const puppeteerResult = await extractAndDownloadWithPuppeteer({
          videoId,
          canonicalUrl,
          jobDir,
        });
        if (puppeteerResult) {
          downloadedVideoPath = puppeteerResult.filePath;
          if (puppeteerResult.title && videoTitle === 'YouTube Video') {
            videoTitle = puppeteerResult.title;
          }
          if (puppeteerResult.duration && puppeteerResult.duration > 0) {
            videoDuration = puppeteerResult.duration;
          }
          if (transcript.length === 0 && puppeteerResult.transcript?.length) {
            transcript = puppeteerResult.transcript;
          }
          logger.info('Downloaded YouTube video via Puppeteer Chromium fallback', {
            jobId,
            videoId,
            strategy: puppeteerResult.strategy,
          });
        }
      }

      if (!downloadedVideoPath) {
        const botBlocked =
          videoInfo.botCheckBlocked ||
          /confirm you.?re not a bot|LOGIN_REQUIRED|Sign in|Failed to extract any player response|HTTP Error 429|Too Many Requests|Unable to download API page: HTTP Error 403|Only images are available/i.test(
            ytDlpErrorReason
          );

        if (botBlocked) {
          throw new Error(
            'YouTube blocked this cloud server IP with HTTP 403 / bot verification. Click "Add YouTube Cookies" to upload a fresh Incognito cookies.txt export and try again.'
          );
        }

        if (!ytdlpInstalled && /403|Forbidden/i.test(lastDirectDownloadError)) {
          throw new Error(
            'YouTube blocked the direct server stream with HTTP 403 for this video. Install yt-dlp on your machine (Windows: winget install yt-dlp.yt-dlp or pip install -U yt-dlp) and restart the server for reliable 4K/1080p downloads.'
          );
        }

        const maxMinutes = Math.round(config.maxVideoDurationSeconds / 60);
        throw new Error(
          `Could not download this YouTube video on the server. Make sure the video is public, under ${maxMinutes} minutes, and not region- or age-restricted.`
        );
      }

      // Confirm exact duration and resolution from the final selected source video file
      if (sourceWidth === 0 || sourceHeight === 0) {
        try {
          const probed = await probeLocalVideoInfo(downloadedVideoPath);
          videoDuration = probed.duration;
          sourceWidth = probed.width;
          sourceHeight = probed.height;
        } catch (probeErr) {
          if (probeErr instanceof Error && /longer than \d+ minutes/i.test(probeErr.message)) {
            throw probeErr;
          }
        }
      }

      logger.info('Probed downloaded source video quality', {
        jobId,
        videoId,
        sourceWidth,
        sourceHeight,
        duration: videoDuration,
      });
      if (sourceHeight > 0 && sourceHeight < 720) {
        logger.warn(
          'Downloaded source video is below 720p; update yt-dlp (yt-dlp -U) for full 1080p/4K source quality',
          {
            jobId,
            videoId,
            sourceWidth,
            sourceHeight,
          }
        );
      }
    }

    await store.updateProgress(jobId, {
      step: 'Fetching video',
      progress: 34,
    });

    // Stage 2: Transcribing
    await store.updateProgress(jobId, {
      step: 'Transcribing',
      progress: 42,
    });

    if (transcript.length === 0 && ytdlpInstalled) {
      const ytdlpTranscript = await tryFetchYouTubeCaptions(canonicalUrl, jobDir);
      if (ytdlpTranscript && ytdlpTranscript.length > 0) {
        transcript = ytdlpTranscript;
      }
    }

    if (transcript.length === 0 && config.openaiApiKey) {
      logger.info('Extracting audio and translating downloaded video to English with Whisper', {
        jobId,
      });
      transcript = await transcribeWithWhisper(downloadedVideoPath, jobDir);
    }

    if (transcript.length > 0) {
      transcript = await ensureEnglishTranscript(transcript);
    }

    await store.updateProgress(jobId, {
      step: 'Transcribing',
      progress: 56,
    });

    // Stage 3: Finding best moments (always returns all requested non-overlapping clips when duration permits)
    await store.updateProgress(jobId, {
      step: 'Finding best moments',
      progress: 66,
    });

    const moments = await selectBestMoments({
      transcript,
      chapters,
      clipLength: job.clipLength,
      clipCount: job.clipCount,
      videoDuration,
      videoTitle,
      author: videoAuthor,
    });

    await store.updateProgress(jobId, {
      step: 'Finding best moments',
      progress: 74,
    });

    // Stage 4 & 5: Cutting and formatting every clip from the downloaded local source into 4K 2160x3840
    await store.updateProgress(jobId, {
      step: 'Cutting and formatting',
      progress: 78,
    });

    const clips: ClipResult[] = [];
    const totalMoments = moments.length;
    const useCloudinary = hasCloudinaryConfig();

    let customAudioPath: string | undefined;
    if (job.audioMode === 'custom-audio' && job.customAudioTrackId) {
      const resolved = await resolveCustomAudioTrackPath(job.customAudioTrackId);
      if (!resolved) {
        throw new Error(
          'Uploaded royalty-free audio track was not found or expired. Please upload the audio track again.'
        );
      }
      customAudioPath = resolved;
    }

    for (let index = 0; index < totalMoments; index++) {
      const moment = moments[index];
      const relativeCues = buildRelativeCaptionCues(transcript, moment.start, moment.end);
      const duration = Math.max(1, Math.round(moment.end - moment.start));

      const artifacts = await renderVerticalClip({
        sourceInput: downloadedVideoPath,
        jobDir,
        clipIndex: index,
        moment,
        transcript,
        captions: job.captions,
        videoLayout: job.videoLayout,
        audioMode: job.audioMode ?? 'original',
        customAudioPath,
        scaleFilter: VERTICAL_4K_SCALE_FILTER,
        videoCodec: VERTICAL_4K_VIDEO_CODEC,
        crf: VERTICAL_4K_CRF,
        preset: VERTICAL_4K_PRESET,
        videoBitrate: VERTICAL_4K_TARGET_BITRATE,
        resolution: VERTICAL_4K_RESOLUTION,
      });

      const renderedProbe = await probeLocalVideoInfo(artifacts.videoPath).catch(() => null);
      const outputWidth = renderedProbe?.width || VERTICAL_4K_WIDTH;
      const outputHeight = renderedProbe?.height || VERTICAL_4K_HEIGHT;
      const outputBitrateKbps = renderedProbe?.bitrateKbps || undefined;

      if (
        renderedProbe &&
        (renderedProbe.width !== VERTICAL_4K_WIDTH || renderedProbe.height !== VERTICAL_4K_HEIGHT)
      ) {
        logger.warn('Rendered clip dimensions differed from expected 4K vertical 2160x3840', {
          jobId,
          clipIndex: index + 1,
          expectedWidth: VERTICAL_4K_WIDTH,
          expectedHeight: VERTICAL_4K_HEIGHT,
          actualWidth: renderedProbe.width,
          actualHeight: renderedProbe.height,
        });
      }

      logger.info('Rendered 4K vertical clip', {
        jobId,
        clipIndex: index + 1,
        sourceWidth,
        sourceHeight,
        outputWidth,
        outputHeight,
        outputBitrateKbps,
      });

      let clipVideoUrl: string;
      let clipPosterUrl: string | undefined = thumbnailUrl;

      if (useCloudinary) {
        try {
          clipVideoUrl = await uploadClipToCloudinary(artifacts.videoPath, jobId, index);
        } catch (cloudErr) {
          logger.warn('Cloudinary 4K upload failed; serving full 4K clip locally instead', {
            jobId,
            clipIndex: index + 1,
            reason: cloudErr instanceof Error ? cloudErr.message : 'unknown',
          });
          const exported = await persistLocalClipExport(
            jobId,
            index,
            artifacts.videoPath,
            artifacts.posterPath
          );
          clipVideoUrl = exported.videoUrl;
          clipPosterUrl = exported.posterUrl ?? thumbnailUrl;
        }
      } else {
        const exported = await persistLocalClipExport(
          jobId,
          index,
          artifacts.videoPath,
          artifacts.posterPath
        );
        clipVideoUrl = exported.videoUrl;
        clipPosterUrl = exported.posterUrl ?? thumbnailUrl;
      }

      clips.push({
        id: `${jobId}-clip-${index + 1}`,
        title: moment.title,
        videoUrl: clipVideoUrl,
        posterUrl: clipPosterUrl,
        videoId,
        playbackMode: 'mp4',
        duration,
        score: moment.score,
        caption: moment.caption,
        captionsEnabled: job.captions,
        captionCues: relativeCues,
        startTime: Math.floor(moment.start),
        endTime: Math.ceil(moment.end),
        width: outputWidth,
        height: outputHeight,
        bitrateKbps: outputBitrateKbps,
        sourceWidth: sourceWidth || undefined,
        sourceHeight: sourceHeight || undefined,
      });

      const clipProgress = 78 + Math.round(((index + 1) / totalMoments) * 19);
      await store.updateProgress(jobId, {
        step: 'Cutting and formatting',
        progress: Math.min(97, clipProgress),
      });
    }

    const cachedSourcePath = job.uploadedFilePath
      ? downloadedVideoPath
      : await persistJobSourceVideo(jobId, downloadedVideoPath);

    await store.updateProgress(jobId, {
      status: 'done',
      step: 'Done',
      progress: 100,
      clips,
      sourceFilePath: cachedSourcePath,
      sourceDuration: videoDuration,
      sourceWidth: sourceWidth || undefined,
      sourceHeight: sourceHeight || undefined,
      transcript,
    });

    logger.info('Completed server-side YouTube clip job', {
      jobId,
      videoId,
      clipCount: clips.length,
      requestedCount: job.clipCount,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unexpected processing failure.';
    const isExpectedUpstreamRestriction =
      /YouTube blocked unauthenticated download|longer than \d+ minutes|unavailable, private, or removed|could not be found or is set to private|Live streams cannot be clipped|Invalid YouTube URL/i.test(
        message
      );

    if (isExpectedUpstreamRestriction) {
      logger.warn('Clip job stopped due to upstream video restriction', { jobId, reason: message });
    } else {
      logger.error('Clip job failed', { jobId, error: message });
    }

    await store.updateProgress(jobId, {
      status: 'failed',
      error: message,
    });
  } finally {
    // Stage 6: Always delete temporary downloaded source video, cookies, and working files
    try {
      await fs.rm(jobDir, { recursive: true, force: true });
      logger.info('Cleaned up temp files', { jobId });
    } catch (cleanupErr) {
      logger.warn('Failed to clean up temp files', {
        jobId,
        error: cleanupErr instanceof Error ? cleanupErr.message : 'unknown',
      });
    }
  }
}

async function resolveExistingSourcePath(job: JobRecord): Promise<string | null> {
  const candidates = [
    { path: job.sourceFilePath, bases: [EXPORTS_BASE_DIR, UPLOADS_BASE_DIR] },
    { path: job.uploadedFilePath, bases: [UPLOADS_BASE_DIR] },
  ];

  for (const item of candidates) {
    if (!item.path) continue;
    const resolved = path.resolve(item.path);
    const confined = item.bases.some((base) => isPathInsideBase(resolved, base));
    if (!confined) continue;
    try {
      await fs.access(resolved);
      return resolved;
    } catch {
      // Cached source file no longer exists on disk
    }
  }

  return null;
}

/**
 * Regenerates a single clip within a completed job using user-adjusted start/end timestamps.
 * Reuses the job's cached source video and transcript when available, falling back to a fresh
 * YouTube download only if the cached file was removed by OS temp cleanup.
 */
export async function regenerateSingleClip(params: {
  jobId: string;
  clipIndex: number; // 1-based index (1..20)
  startTime: number;
  endTime: number;
  store: JobStore;
}): Promise<{ clip: ClipResult; sourceDuration?: number }> {
  const { jobId, clipIndex, startTime, endTime, store } = params;

  const job = await store.get(jobId);
  if (!job) {
    throw new AppError('Job not found.', 404, 'JOB_NOT_FOUND');
  }

  if (job.status !== 'done') {
    throw new AppError(
      'Wait until clip generation finishes before editing clip timestamps.',
      409,
      'JOB_NOT_READY'
    );
  }

  const arrayIndex = clipIndex - 1;
  const existingClip = job.clips[arrayIndex];
  if (!existingClip) {
    throw new AppError(`Clip ${clipIndex} was not found for this job.`, 404, 'CLIP_NOT_FOUND');
  }

  if (
    typeof job.sourceDuration === 'number' &&
    job.sourceDuration > 0 &&
    endTime > job.sourceDuration + 0.5
  ) {
    throw new AppError(
      `End time cannot exceed the source video duration (${Math.floor(job.sourceDuration)}s).`,
      400,
      'INVALID_TIMESTAMPS'
    );
  }

  const regenBaseRoot = path.resolve(os.tmpdir(), 'clipgenie-regen');
  const regenDir = path.resolve(regenBaseRoot, `${jobId}-${clipIndex}-${crypto.randomUUID()}`);
  if (!isPathInsideBase(regenDir, regenBaseRoot)) {
    throw new AppError('Unsafe clip regeneration directory.', 400, 'INVALID_PATH');
  }

  await fs.mkdir(regenDir, { recursive: true });

  try {
    let sourcePath = await resolveExistingSourcePath(job);
    let sourceDuration = job.sourceDuration ?? 0;
    let sourceWidth = job.sourceWidth ?? existingClip.sourceWidth ?? 0;
    let sourceHeight = job.sourceHeight ?? existingClip.sourceHeight ?? 0;

    if (!sourcePath) {
      if (job.uploadedFilePath) {
        throw new AppError(
          'The original uploaded source video is no longer available on the server. Upload the video again to re-cut clips.',
          410,
          'SOURCE_EXPIRED'
        );
      }

      const parsedUrl = parseCanonicalYouTubeUrl(job.url);
      if (!parsedUrl.valid || !parsedUrl.videoId || !parsedUrl.canonicalUrl) {
        throw new AppError('Original YouTube source URL is invalid.', 400, 'INVALID_URL');
      }

      const videoInfo = await fetchYouTubeVideoInfo(parsedUrl.videoId, parsedUrl.canonicalUrl);
      sourceDuration = videoInfo.duration || sourceDuration;
      const ytdlpInstalled = await isYtDlpAvailable();

      if (ytdlpInstalled) {
        try {
          sourcePath = await downloadVideo(parsedUrl.canonicalUrl, regenDir, {
            allowLowResFallback: !videoInfo.streamCandidates.some((c) => c.height >= 1080),
          });
        } catch (err) {
          logger.warn('yt-dlp re-download failed during clip regeneration; trying direct stream', {
            jobId,
            clipIndex,
            reason: err instanceof Error ? err.message : 'unknown',
          });
        }
      }

      if (!sourcePath && videoInfo.streamCandidates.length > 0) {
        for (const candidate of videoInfo.streamCandidates) {
          try {
            sourcePath = await downloadYouTubeStreamsToFile({
              videoStreamUrl: candidate.videoUrl,
              audioStreamUrl: candidate.audioUrl,
              isHls: candidate.isHls,
              userAgent: candidate.userAgent,
              cookieHeader: candidate.useCookies ? videoInfo.cookieHeader : undefined,
              jobDir: regenDir,
            });
            break;
          } catch {
            // Try next quality candidate
          }
        }
      }

      if (!sourcePath) {
        const puppeteerResult = await extractAndDownloadWithPuppeteer({
          videoId: parsedUrl.videoId,
          canonicalUrl: parsedUrl.canonicalUrl,
          jobDir: regenDir,
        });
        if (puppeteerResult) {
          sourcePath = puppeteerResult.filePath;
          if (puppeteerResult.duration && puppeteerResult.duration > 0) {
            sourceDuration = puppeteerResult.duration;
          }
        }
      }

      if (!sourcePath) {
        throw new AppError(
          'Could not reload the source video to regenerate this clip. Please try again.',
          502,
          'SOURCE_DOWNLOAD_FAILED'
        );
      }

      const cachedAgain = await persistJobSourceVideo(jobId, sourcePath);
      if (cachedAgain) {
        await store.updateProgress(jobId, { sourceFilePath: cachedAgain });
      }
    }

    if (!sourceDuration || !sourceWidth || !sourceHeight) {
      const probed = await probeLocalVideoInfo(sourcePath);
      sourceDuration = probed.duration;
      sourceWidth = probed.width || sourceWidth;
      sourceHeight = probed.height || sourceHeight;
    }

    if (sourceDuration > 0 && endTime > sourceDuration + 0.5) {
      throw new AppError(
        `End time cannot exceed the source video duration (${Math.floor(sourceDuration)}s).`,
        400,
        'INVALID_TIMESTAMPS'
      );
    }

    const safeStart = Number(Math.max(0, startTime).toFixed(2));
    const safeEnd = Number(
      (sourceDuration > 0 ? Math.min(sourceDuration, endTime) : endTime).toFixed(2)
    );
    if (safeEnd - safeStart < 3) {
      throw new AppError('Clip duration must be at least 3 seconds.', 400, 'INVALID_TIMESTAMPS');
    }

    let customAudioPath: string | undefined;
    if (job.audioMode === 'custom-audio' && job.customAudioTrackId) {
      const resolved = await resolveCustomAudioTrackPath(job.customAudioTrackId);
      if (!resolved) {
        throw new AppError(
          'Uploaded royalty-free audio track expired. Please create a new job with your audio file.',
          410,
          'AUDIO_TRACK_EXPIRED'
        );
      }
      customAudioPath = resolved;
    }

    const transcript = job.transcript ?? [];
    const relativeCues = buildRelativeCaptionCues(transcript, safeStart, safeEnd);
    const duration = Math.max(1, Math.round(safeEnd - safeStart));

    logger.info('Regenerating single 4K vertical clip with custom timestamps', {
      jobId,
      clipIndex,
      startTime: safeStart,
      endTime: safeEnd,
      duration,
    });

    const artifacts = await renderVerticalClip({
      sourceInput: sourcePath,
      jobDir: regenDir,
      clipIndex: arrayIndex,
      moment: {
        start: safeStart,
        end: safeEnd,
        title: existingClip.title,
        caption: existingClip.caption,
        score: existingClip.score,
      },
      transcript,
      captions: job.captions,
      videoLayout: job.videoLayout,
      audioMode: job.audioMode ?? 'original',
      customAudioPath,
      scaleFilter: VERTICAL_4K_SCALE_FILTER,
      videoCodec: VERTICAL_4K_VIDEO_CODEC,
      crf: VERTICAL_4K_CRF,
      preset: VERTICAL_4K_PRESET,
      videoBitrate: VERTICAL_4K_TARGET_BITRATE,
      resolution: VERTICAL_4K_RESOLUTION,
    });

    const renderedProbe = await probeLocalVideoInfo(artifacts.videoPath).catch(() => null);
    const outputWidth = renderedProbe?.width || VERTICAL_4K_WIDTH;
    const outputHeight = renderedProbe?.height || VERTICAL_4K_HEIGHT;
    const outputBitrateKbps = renderedProbe?.bitrateKbps || undefined;

    const cacheVersion = Date.now();
    let clipVideoUrl: string;
    let clipPosterUrl: string | undefined = existingClip.posterUrl;

    if (hasCloudinaryConfig()) {
      try {
        clipVideoUrl = await uploadClipToCloudinary(artifacts.videoPath, jobId, arrayIndex);
        if (artifacts.posterPath) {
          const localExport = await persistLocalClipExport(
            jobId,
            arrayIndex,
            artifacts.videoPath,
            artifacts.posterPath,
            cacheVersion
          );
          clipPosterUrl = localExport.posterUrl ?? existingClip.posterUrl;
        }
      } catch (cloudErr) {
        logger.warn('Cloudinary 4K upload failed during clip regeneration; serving locally', {
          jobId,
          clipIndex,
          reason: cloudErr instanceof Error ? cloudErr.message : 'unknown',
        });
        const exported = await persistLocalClipExport(
          jobId,
          arrayIndex,
          artifacts.videoPath,
          artifacts.posterPath,
          cacheVersion
        );
        clipVideoUrl = exported.videoUrl;
        clipPosterUrl = exported.posterUrl ?? existingClip.posterUrl;
      }
    } else {
      const exported = await persistLocalClipExport(
        jobId,
        arrayIndex,
        artifacts.videoPath,
        artifacts.posterPath,
        cacheVersion
      );
      clipVideoUrl = exported.videoUrl;
      clipPosterUrl = exported.posterUrl ?? existingClip.posterUrl;
    }

    const updatedClip: ClipResult = {
      ...existingClip,
      videoUrl: clipVideoUrl,
      posterUrl: clipPosterUrl,
      duration,
      startTime: safeStart,
      endTime: safeEnd,
      captionCues: relativeCues,
      width: outputWidth,
      height: outputHeight,
      bitrateKbps: outputBitrateKbps,
      sourceWidth: sourceWidth || existingClip.sourceWidth,
      sourceHeight: sourceHeight || existingClip.sourceHeight,
    };

    const latestJob = await store.get(jobId);
    const updatedClips = [...(latestJob?.clips ?? job.clips)];
    updatedClips[arrayIndex] = updatedClip;

    await store.updateProgress(jobId, {
      clips: updatedClips,
      sourceDuration: sourceDuration || undefined,
      sourceWidth: sourceWidth || undefined,
      sourceHeight: sourceHeight || undefined,
    });

    logger.info('Completed single 4K clip regeneration', {
      jobId,
      clipIndex,
      startTime: safeStart,
      endTime: safeEnd,
      outputWidth,
      outputHeight,
      outputBitrateKbps,
    });

    return {
      clip: updatedClip,
      sourceDuration: sourceDuration || undefined,
    };
  } finally {
    try {
      await fs.rm(regenDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup failures
    }
  }
}
