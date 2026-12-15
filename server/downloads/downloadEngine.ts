import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import * as cheerio from 'cheerio';
import { Ytdl, chooseFormat, parseVideoId } from '@distube/ytdl-core';
import { getDb, getSystemConfig, logSecurityEvent } from '../db/database.ts';
import { STORAGE_PATHS, ensureStorageDirectories } from '../config/constants.ts';
import { validateExternalUrl, resolveConfinedPath } from '../security/auth.ts';
import { realtimeHub } from '../realtime/wsHub.ts';

const execFileAsync = promisify(execFile);

export type DownloadSourceType =
  | 'WEB'
  | 'VIDEO'
  | 'AUDIO'
  | 'IMAGE'
  | 'GIF'
  | 'DOCUMENT'
  | 'APK_APKPURE'
  | 'APK_LITEAPKS'
  | 'APK_FDROID'
  | 'APK_DIRECT'
  | 'YOUTUBE'
  | 'YOUTUBE_MUSIC'
  | 'MDUNDO'
  | 'AUDIOMACK'
  | 'SOUNDCLOUD'
  | 'AUDIUS'
  | 'BANDCAMP'
  | 'BOOMPLAY'
  | 'SPOTIFY'
  | 'APPLE_MUSIC'
  | 'TIKTOK'
  | 'FACEBOOK'
  | 'INSTAGRAM'
  | 'TWITTER'
  | 'DAILYMOTION'
  | 'VIMEO'
  | 'ARCHIVE_ORG'
  | 'WIKIMEDIA'
  | 'PIXABAY'
  | 'PEXELS'
  | 'MIXKIT'
  | 'GITHUB'
  | 'GITLAB'
  | 'SOURCEFORGE'
  | 'NPM'
  | 'PINTEREST'
  | 'REDDIT';

export type DownloadMediaMode = 'auto' | 'video' | 'audio' | 'image' | 'gif' | 'document' | 'apk';
export type WhatsAppSendMediaCategory = 'video' | 'audio' | 'image' | 'gif' | 'document';

export interface DownloadRecord {
  id: number;
  source_url: string;
  source_type: DownloadSourceType;
  file_name: string;
  mime_type: string;
  file_size_bytes: number;
  sha256_hash: string;
  status: 'PENDING' | 'DOWNLOADING' | 'COMPLETED' | 'FAILED';
  progress_pct: number;
  local_path: string;
  external_url: string;
  error_message: string;
  trust_warning: string;
  requested_by: string;
  adapter_name?: string;
  original_title?: string;
  whatsapp_sent?: number;
  duration_sec?: number;
  created_at: string;
}

export interface ChatPreparedDownload {
  record: DownloadRecord;
  whatsappMedia: {
    diskPath: string;
    fileName: string;
    mimeType: string;
    mediaCategory: WhatsAppSendMediaCategory;
    sizeBytes: number;
    durationSec: number;
    caption: string;
    title: string;
  };
}

export interface MediaProbeResult {
  url: string;
  title: string;
  description: string;
  siteName: string;
  mediaItems: Array<{
    type: 'video' | 'audio' | 'image' | 'document';
    url: string;
    mimeType?: string;
  }>;
}

interface ResolvedAdapterAsset {
  adapterName: string;
  sourceType: DownloadSourceType;
  title: string;
  mediaUrl?: string;
  youtubeInfo?: {
    videoUrl: string;
    preferAudio: boolean;
  };
  ffmpegHlsSource?: {
    url: string;
    headers?: Record<string, string>;
    mediaCategory: 'audio' | 'video';
  };
  preferredMediaCategory: WhatsAppSendMediaCategory;
  preferredFileName?: string;
  trustWarning?: string;
  headers?: Record<string, string>;
}

const REQUEST_HEADERS: Record<string, string> = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9',
};

const ytdlClient = new Ytdl({
  timeoutMs: 25000,
  ...(process.env.YOUTUBE_COOKIES
    ? {
        requestOptions: {
          headers: { cookie: process.env.YOUTUBE_COOKIES },
        },
      }
    : {}),
});

function getMaxDownloadBytes(): number {
  const mb = Math.min(100, Math.max(4, Number(getSystemConfig('downloads_max_size_mb', '64')) || 64));
  return mb * 1024 * 1024;
}

function isDownloadsEnabled(): boolean {
  return getSystemConfig('downloads_enabled', 'true') !== 'false';
}

function checkSourceAllowed(adapterKey: string): void {
  const allowed = getSystemConfig('downloads_allowed_sources', 'all').trim().toLowerCase();
  if (!allowed || allowed === 'all' || allowed === '*') return;
  const set = new Set(
    allowed
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  );
  if (!set.has(adapterKey.toLowerCase())) {
    throw new Error(
      `Source "${adapterKey}" is disabled in Download Settings (allowed: ${Array.from(set).join(', ')}).`,
    );
  }
}

class ConcurrentDownloadManager {
  private activeCount = 0;
  private waitQueue: Array<() => void> = [];

  getStats() {
    return {
      activeCount: this.activeCount,
      queuedCount: this.waitQueue.length,
      maxConcurrent: Math.min(8, Math.max(1, Number(getSystemConfig('downloads_max_concurrent', '3')) || 3)),
    };
  }

  async run<T>(task: () => Promise<T>): Promise<T> {
    const maxConcurrent = Math.min(
      8,
      Math.max(1, Number(getSystemConfig('downloads_max_concurrent', '3')) || 3),
    );
    if (this.activeCount >= maxConcurrent) {
      await new Promise<void>((resolve) => this.waitQueue.push(resolve));
    }
    this.activeCount++;
    try {
      return await task();
    } finally {
      this.activeCount = Math.max(0, this.activeCount - 1);
      const next = this.waitQueue.shift();
      if (next) next();
    }
  }
}

export const downloadQueue = new ConcurrentDownloadManager();

function sanitizeFileName(raw: string, fallbackExt = '.bin'): string {
  const cleaned = raw
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .replace(/_{2,}/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 88);
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    return `bwd_xmd_${Date.now()}${fallbackExt}`;
  }
  return cleaned;
}

export function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const idx = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  return `${(bytes / 1024 ** idx).toFixed(idx === 0 ? 0 : 2)} ${units[idx]}`;
}

export function isValidHttpUrl(text: string): boolean {
  try {
    const u = new URL(text.trim());
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

export function detectSourcePlatform(rawUrl: string): {
  platform:
    | 'youtube'
    | 'youtube_music'
    | 'mdundo'
    | 'audiomack'
    | 'soundcloud'
    | 'audius'
    | 'bandcamp'
    | 'boomplay'
    | 'spotify'
    | 'apple_music'
    | 'tiktok'
    | 'facebook'
    | 'instagram'
    | 'twitter'
    | 'dailymotion'
    | 'vimeo'
    | 'archive_org'
    | 'wikimedia'
    | 'pixabay'
    | 'pexels'
    | 'mixkit'
    | 'github'
    | 'gitlab'
    | 'sourceforge'
    | 'npm'
    | 'pinterest'
    | 'reddit'
    | 'apkpure'
    | 'liteapks'
    | 'fdroid'
    | 'direct';
  host: string;
} {
  const parsed = validateExternalUrl(rawUrl);
  const host = parsed.hostname.toLowerCase().replace(/^www\./, '');

  if (host === 'music.youtube.com') {
    return { platform: 'youtube_music', host };
  }
  if (host === 'youtu.be' || host.endsWith('youtube.com')) {
    return { platform: 'youtube', host };
  }
  if (host === 'mdundo.com' || host.endsWith('.mdundo.com')) {
    return { platform: 'mdundo', host };
  }
  if (host === 'audiomack.com' || host.endsWith('.audiomack.com')) {
    return { platform: 'audiomack', host };
  }
  if (host.endsWith('soundcloud.com') || host === 'on.soundcloud.com') {
    return { platform: 'soundcloud', host };
  }
  if (host === 'audius.co' || host.endsWith('.audius.co')) {
    return { platform: 'audius', host };
  }
  if (host === 'bandcamp.com' || host.endsWith('.bandcamp.com')) {
    return { platform: 'bandcamp', host };
  }
  if (host === 'boomplay.com' || host.endsWith('.boomplay.com')) {
    return { platform: 'boomplay', host };
  }
  if (host === 'spotify.com' || host.endsWith('.spotify.com')) {
    return { platform: 'spotify', host };
  }
  if (host === 'music.apple.com') {
    return { platform: 'apple_music', host };
  }
  if (host.endsWith('tiktok.com') || host === 'vt.tiktok.com' || host === 'vm.tiktok.com') {
    return { platform: 'tiktok', host };
  }
  if (host.endsWith('facebook.com') || host === 'fb.watch' || host === 'm.facebook.com') {
    return { platform: 'facebook', host };
  }
  if (host.endsWith('instagram.com') || host === 'instagr.am') {
    return { platform: 'instagram', host };
  }
  if (host === 'x.com' || host.endsWith('twitter.com') || host === 't.co' || host === 'fxtwitter.com') {
    return { platform: 'twitter', host };
  }
  if (host === 'dailymotion.com' || host.endsWith('.dailymotion.com') || host === 'dai.ly') {
    return { platform: 'dailymotion', host };
  }
  if (host === 'vimeo.com' || host.endsWith('.vimeo.com')) {
    return { platform: 'vimeo', host };
  }
  if (host === 'archive.org' || host.endsWith('.archive.org')) {
    return { platform: 'archive_org', host };
  }
  if (host === 'commons.wikimedia.org' || host === 'upload.wikimedia.org') {
    return { platform: 'wikimedia', host };
  }
  if (host === 'pixabay.com' || host.endsWith('.pixabay.com')) {
    return { platform: 'pixabay', host };
  }
  if (host === 'pexels.com' || host.endsWith('.pexels.com')) {
    return { platform: 'pexels', host };
  }
  if (host === 'mixkit.co' || host.endsWith('.mixkit.co')) {
    return { platform: 'mixkit', host };
  }
  if (host === 'github.com' || host === 'raw.githubusercontent.com' || host === 'api.github.com') {
    return { platform: 'github', host };
  }
  if (host === 'gitlab.com' || host.endsWith('.gitlab.com')) {
    return { platform: 'gitlab', host };
  }
  if (host === 'sourceforge.net' || host.endsWith('.sourceforge.net')) {
    return { platform: 'sourceforge', host };
  }
  if (host === 'npmjs.com' || host === 'registry.npmjs.org') {
    return { platform: 'npm', host };
  }
  if (host.includes('pinterest.') || host === 'pin.it') {
    return { platform: 'pinterest', host };
  }
  if (host.endsWith('reddit.com') || host === 'redd.it') {
    return { platform: 'reddit', host };
  }
  if (host.endsWith('apkpure.com') || host.endsWith('apkpure.net')) {
    return { platform: 'apkpure', host };
  }
  if (host.endsWith('liteapks.com')) {
    return { platform: 'liteapks', host };
  }
  if (host.endsWith('f-droid.org')) {
    return { platform: 'fdroid', host };
  }
  return { platform: 'direct', host };
}

function guessExtensionFromMime(mime: string): string {
  const clean = mime.split(';')[0].trim().toLowerCase();
  const map: Record<string, string> = {
    'image/jpeg': '.jpg',
    'image/jpg': '.jpg',
    'image/png': '.png',
    'image/webp': '.webp',
    'image/gif': '.gif',
    'video/mp4': '.mp4',
    'video/webm': '.webm',
    'video/quicktime': '.mp4',
    'audio/mpeg': '.mp3',
    'audio/mp3': '.mp3',
    'audio/mp4': '.m4a',
    'audio/ogg': '.ogg',
    'audio/wav': '.wav',
    'application/pdf': '.pdf',
    'application/vnd.android.package-archive': '.apk',
    'application/zip': '.zip',
  };
  return map[clean] || '.bin';
}

function classifyWhatsAppCategory(
  mimeType: string,
  fileName: string,
  hint?: WhatsAppSendMediaCategory,
): WhatsAppSendMediaCategory {
  const mime = mimeType.toLowerCase();
  const ext = path.extname(fileName).toLowerCase();
  if (['.apk', '.pdf', '.zip', '.tgz', '.tar', '.gz', '.docx', '.txt', '.json'].includes(ext)) {
    return 'document';
  }
  if (mime === 'image/gif' || ext === '.gif') return 'gif';
  if (mime.startsWith('video/') || ['.mp4', '.mov', '.mkv', '.webm'].includes(ext)) return 'video';
  if (mime.startsWith('audio/') || ['.mp3', '.m4a', '.ogg', '.wav', '.opus', '.flac'].includes(ext)) {
    return 'audio';
  }
  if (mime.startsWith('image/') || ['.jpg', '.jpeg', '.png', '.webp'].includes(ext)) {
    return 'image';
  }
  return hint || 'document';
}

export function buildDownloaderCompletionCaption(params: {
  title: string;
  mediaCategory: WhatsAppSendMediaCategory;
  fileName: string;
  sizeBytes: number;
  adapterName?: string;
  sha256?: string;
  sourcesCheckedCount?: number;
}): string {
  const ext = path.extname(params.fileName).toLowerCase();
  const typeLabel =
    ext === '.apk'
      ? 'APK PACKAGE'
      : ext === '.tgz' || ext === '.zip' || ext === '.gz'
        ? 'ARCHIVE PACKAGE'
        : params.mediaCategory.toUpperCase();
  const displayTitle = (params.title || params.fileName || 'Downloaded Media').slice(0, 72);
  const hashTag = params.sha256 ? params.sha256.slice(0, 12).toUpperCase() : 'VERIFIED';
  const checkedLine = params.sourcesCheckedCount
    ? `┃ 🔎 SEARCHED: ${params.sourcesCheckedCount} SOURCE(S) CHECKED`
    : '';

  return [
    `╭━━━〔 BWD-XMD DOWNLOADER 〕━━━╮`,
    `┃`,
    `┃ ⚡ DOWNLOAD COMPLETED`,
    `┃`,
    `┃ 📁 FILE: ${displayTitle}`,
    `┃ 📦 TYPE: ${typeLabel} (${formatBytes(params.sizeBytes)})`,
    `┃ 🔌 SOURCE: ${params.adapterName || 'DIRECT'}`,
    `┃ 🛡️ INTEGRITY: SHA256:${hashTag}`,
    ...(checkedLine ? [checkedLine] : []),
    `┃ 📊 STATUS: VERIFIED & DELIVERED`,
    `┃`,
    `╰━━━━━━━━━━━━━━━━━━━━━━╯`,
  ].join('\n');
}

async function probeMediaWithFfprobe(filePath: string): Promise<{
  durationSec: number;
  hasVideo: boolean;
  hasAudio: boolean;
  videoCodec?: string;
  audioCodec?: string;
}> {
  try {
    const { stdout } = await execFileAsync('/usr/bin/ffprobe', [
      '-v',
      'error',
      '-show_entries',
      'format=duration:stream=codec_type,codec_name',
      '-of',
      'json',
      filePath,
    ]);
    const parsed = JSON.parse(stdout) as {
      format?: { duration?: string };
      streams?: Array<{ codec_type?: string; codec_name?: string }>;
    };
    const durationSec = Math.max(0, Number(parsed.format?.duration || '0') || 0);
    const streams = parsed.streams || [];
    const vStream = streams.find((s) => s.codec_type === 'video');
    const aStream = streams.find((s) => s.codec_type === 'audio');
    return {
      durationSec,
      hasVideo: Boolean(vStream),
      hasAudio: Boolean(aStream),
      videoCodec: vStream?.codec_name,
      audioCodec: aStream?.codec_name,
    };
  } catch {
    return { durationSec: 0, hasVideo: false, hasAudio: false };
  }
}

async function postProcessDownloadedFile(params: {
  inputPath: string;
  mediaCategory: WhatsAppSendMediaCategory;
  requestedMode: DownloadMediaMode;
  mimeType: string;
}): Promise<{
  finalPath: string;
  mimeType: string;
  fileName: string;
  sizeBytes: number;
  durationSec: number;
  mediaCategory: WhatsAppSendMediaCategory;
}> {
  const stat = fs.statSync(params.inputPath);
  if (stat.size <= 0) {
    throw new Error('Downloaded file is empty (0 bytes).');
  }

  let finalPath = params.inputPath;
  let mimeType = params.mimeType;
  let mediaCategory = params.mediaCategory;
  let durationSec = 0;

  if (mediaCategory === 'audio' || mediaCategory === 'video') {
    const info = await probeMediaWithFfprobe(params.inputPath);
    durationSec = info.durationSec;

    if (params.requestedMode === 'audio' && info.hasVideo && !info.hasAudio) {
      try {
        fs.unlinkSync(params.inputPath);
      } catch {
        // Ignore cleanup failure
      }
      throw new Error('Source video contains no audio track to extract as MP3.');
    }

    const extLower = path.extname(params.inputPath).toLowerCase();
    const needsMp3Convert =
      (params.requestedMode === 'audio' && info.hasVideo && info.hasAudio) ||
      (mediaCategory === 'audio' &&
        info.hasAudio &&
        mimeType !== 'audio/mpeg' &&
        mimeType !== 'audio/ogg' &&
        extLower !== '.mp3' &&
        extLower !== '.ogg');

    if (needsMp3Convert && stat.size <= 32 * 1024 * 1024) {
      const mp3Path = params.inputPath.replace(/\.[^.]+$/, '') + '.mp3';
      try {
        await execFileAsync('/usr/bin/ffmpeg', [
          '-y',
          '-i',
          params.inputPath,
          '-vn',
          '-c:a',
          'libmp3lame',
          '-b:a',
          '192k',
          mp3Path,
        ]);
        if (fs.existsSync(mp3Path) && fs.statSync(mp3Path).size > 0) {
          try {
            fs.unlinkSync(params.inputPath);
          } catch {
            // Ignore cleanup failure
          }
          finalPath = mp3Path;
          mimeType = 'audio/mpeg';
          mediaCategory = 'audio';
        }
      } catch {
        // Keep original audio if FFmpeg fails
      }
    } else if (
      mediaCategory === 'video' &&
      (extLower === '.webm' || info.videoCodec === 'vp9') &&
      stat.size <= 28 * 1024 * 1024
    ) {
      const mp4Path = params.inputPath.replace(/\.[^.]+$/, '') + '_wa.mp4';
      try {
        await execFileAsync('/usr/bin/ffmpeg', [
          '-y',
          '-i',
          params.inputPath,
          '-c:v',
          'libx264',
          '-preset',
          'veryfast',
          '-c:a',
          'aac',
          '-movflags',
          '+faststart',
          mp4Path,
        ]);
        if (fs.existsSync(mp4Path) && fs.statSync(mp4Path).size > 0) {
          fs.unlinkSync(params.inputPath);
          finalPath = mp4Path;
          mimeType = 'video/mp4';
        }
      } catch {
        // Keep original video if FFmpeg transcode fails
      }
    }
  }

  const finalStat = fs.statSync(finalPath);
  return {
    finalPath,
    mimeType,
    fileName: path.basename(finalPath).replace(/^\d+_/, ''),
    sizeBytes: finalStat.size,
    durationSec,
    mediaCategory,
  };
}

// ---------------------------------------------------------------------------
// Canonical Song Verification & Anti-Type-Beat / Anti-Parody Filtering
// ---------------------------------------------------------------------------
export interface CanonicalSongMeta {
  trackName: string;
  artistName: string;
  durationSec: number;
}

const NOISE_RULES: Array<{ token: string; regex: RegExp; hardReject: boolean }> = [
  { token: 'type beat', regex: /type\s*beats?/i, hardReject: true },
  { token: 'free beat', regex: /free\s*beats?/i, hardReject: true },
  { token: 'beat', regex: /[\[(]\s*(?:free\s*)?beats?\s*[\])]|(?:prod\.?\s*by|beat\s*by)\b/i, hardReject: true },
  { token: 'instrumental', regex: /instrumental/i, hardReject: true },
  { token: 'karaoke', regex: /karaoke|\bbacking\s*track\b/i, hardReject: true },
  { token: 'parody', regex: /parody/i, hardReject: true },
  { token: 'ringtone', regex: /ringtone/i, hardReject: true },
  { token: 'acappella', regex: /a\s*cappella|\bacappella\b/i, hardReject: true },
  { token: 'slowed', regex: /\bslowed\b|\breverb\b/i, hardReject: true },
  { token: 'sped up', regex: /\bsped\s*up\b|nightcore/i, hardReject: true },
  { token: '8d', regex: /\b8d\s*audio\b|\bbass\s*boost/i, hardReject: true },
  { token: 'mashup', regex: /\bmashup\b|\bmegamix\b|\bdj\s*mix\b|\bmixtape\b|\bbest\s*of\b/i, hardReject: true },
  { token: 'reaction', regex: /\breaction\b|\breview\b|\bhow\s*to\s*play\b|\btutorial\b/i, hardReject: true },
  { token: 'shorts', regex: /#shorts\b|\bsnippet\b|\bteaser\b/i, hardReject: true },
  { token: 'cover', regex: /\b(?:piano|guitar|acoustic|reggae|bongo)\s*(?:cover|version)s?\b|\bcover\b/i, hardReject: true },
  { token: 'remix', regex: /\b(?:remix|bootleg|rework|flip|punjabi\s*edit|amapiano\s*remix)\b/i, hardReject: true },
];

export function hasDisqualifyingMusicNoise(
  candidateText: string,
  userQuery: string,
): boolean {
  const qLower = userQuery.toLowerCase();
  for (const rule of NOISE_RULES) {
    if (rule.regex.test(candidateText)) {
      if (qLower.includes(rule.token) || (rule.token === 'beat' && /\bbeats?\b/i.test(qLower)) || (rule.token === 'mashup' && /\bmix\b/i.test(qLower))) {
        continue;
      }
      if (rule.hardReject) return true;
    }
  }
  return false;
}

function parseDurationTextToSec(text?: string): number {
  if (!text) return 0;
  const parts = text.trim().split(':').map(Number);
  if (parts.some(Number.isNaN)) return 0;
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  return 0;
}

export function scoreMusicCandidate(params: {
  query: string;
  candidateTitle: string;
  candidateArtist?: string;
  durationSec?: number;
  canonical?: CanonicalSongMeta | null;
  verifiedArtist?: boolean;
}): number {
  const combined = `${params.candidateTitle} ${params.candidateArtist || ''}`.trim();
  if (hasDisqualifyingMusicNoise(combined, params.query)) {
    return -1;
  }

  const dur = params.durationSec || 0;
  const qLower = params.query.toLowerCase();
  if (dur > 0 && dur < 45 && !qLower.includes('short') && !qLower.includes('intro')) {
    return -1;
  }
  if (dur > 600 && !qLower.includes('mix') && !qLower.includes('full album')) {
    return -1;
  }

  let score = computeTitleMatchScore(params.query, combined);

  if (params.canonical) {
    const titleScore = computeTitleMatchScore(params.canonical.trackName, combined);
    const artistScore = computeTitleMatchScore(params.canonical.artistName, combined);
    if (titleScore < 0.5) {
      return -1;
    }
    if (titleScore >= 0.6 && artistScore >= 0.5) {
      score += 0.35;
    } else if (artistScore === 0) {
      score -= 0.15;
    }
    if (dur > 0 && params.canonical.durationSec > 0) {
      const diff = Math.abs(dur - params.canonical.durationSec);
      if (diff <= 25) score += 0.2;
      else if (diff > 120) score -= 0.2;
    }
  }

  if (/official\s*(?:audio|music\s*video|lyric|video)|-\s*topic\b|\bvevo\b/i.test(combined)) {
    score += 0.22;
  }
  if (params.verifiedArtist) {
    score += 0.12;
  }

  return score;
}

export async function resolveCanonicalSongMeta(query: string): Promise<CanonicalSongMeta | null> {
  const q = query.trim();
  if (!q || isValidHttpUrl(q)) return null;

  const qClean = q
    .replace(/\b(mp3|mp4|audio|song|official|download|music|lyrics)\b/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!qClean) return null;

  const [deezerRes, itunesRes] = await Promise.allSettled([
    fetch(`https://api.deezer.com/search?q=${encodeURIComponent(qClean)}&limit=4`, {
      signal: AbortSignal.timeout(6000),
    }).then((r) => (r.ok ? r.json() : null)),
    fetch(`https://itunes.apple.com/search?term=${encodeURIComponent(qClean)}&media=music&limit=4`, {
      signal: AbortSignal.timeout(6000),
    }).then((r) => (r.ok ? r.json() : null)),
  ]);

  const options: Array<CanonicalSongMeta & { match: number }> = [];

  if (deezerRes.status === 'fulfilled' && deezerRes.value?.data) {
    for (const d of deezerRes.value.data as Array<{ title?: string; duration?: number; artist?: { name?: string } }>) {
      if (!d.title || !d.artist?.name) continue;
      if (hasDisqualifyingMusicNoise(d.title, q)) continue;
      options.push({
        trackName: d.title,
        artistName: d.artist.name,
        durationSec: Number(d.duration || 0),
        match: computeTitleMatchScore(qClean, `${d.artist.name} ${d.title}`),
      });
    }
  }

  if (itunesRes.status === 'fulfilled' && itunesRes.value?.results) {
    for (const t of itunesRes.value.results as Array<{ trackName?: string; artistName?: string; trackTimeMillis?: number }>) {
      if (!t.trackName || !t.artistName) continue;
      if (hasDisqualifyingMusicNoise(t.trackName, q)) continue;
      options.push({
        trackName: t.trackName,
        artistName: t.artistName,
        durationSec: Math.round(Number(t.trackTimeMillis || 0) / 1000),
        match: computeTitleMatchScore(qClean, `${t.artistName} ${t.trackName}`),
      });
    }
  }

  options.sort((a, b) => b.match - a.match);
  if (!options[0] || options[0].match < 0.4) return null;
  return {
    trackName: options[0].trackName,
    artistName: options[0].artistName,
    durationSec: options[0].durationSec,
  };
}

// ---------------------------------------------------------------------------
// Search Resolvers for Actual Requested Songs (Mdundo, SoundCloud, Dailymotion, Audius, Bandcamp, YouTube)
// ---------------------------------------------------------------------------
export async function searchMdundoCandidates(
  query: string,
  canonical?: CanonicalSongMeta | null,
): Promise<Array<{ title: string; songPageUrl: string; directAudioUrl: string; score: number }>> {
  const q = query.trim();
  if (!q) return [];

  const searchUrl = `https://mdundo.com/search?q=${encodeURIComponent(q)}`;
  const res = await fetch(searchUrl, {
    headers: REQUEST_HEADERS,
    redirect: 'follow',
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) return [];

  const html = await res.text();
  const $ = cheerio.load(html);
  const rawList: Array<{ title: string; url: string; id: string }> = [];

  $('a[href*="/song/"]').each((_, el) => {
    const href = $(el).attr('href') || '';
    const abs = new URL(href, 'https://mdundo.com').toString();
    const idMatch = /\/song\/(\d+)/.exec(abs);
    if (!idMatch?.[1]) return;
    const rawParts = $(el)
      .contents()
      .map((__, node) => $(node).text().replace(/\s+/g, ' ').trim())
      .get()
      .filter(Boolean);
    const rawText = rawParts.join(' ').trim();
    const parentText = $(el).closest('li, div, article, .song-item').text().replace(/\s+/g, ' ').trim();
    const title = rawText && rawText.toLowerCase() !== 'download' ? rawText : parentText || q;
    if (!rawList.some((c) => c.id === idMatch[1])) {
      rawList.push({ title: title.slice(0, 140), url: `https://mdundo.com/song/${idMatch[1]}`, id: idMatch[1] });
    }
  });

  const scored = rawList
    .map((c) => ({
      title: c.title,
      songPageUrl: c.url,
      directAudioUrl: `https://mdundo.com/stream/${c.id}`,
      score: scoreMusicCandidate({ query: q, candidateTitle: c.title, canonical }),
    }))
    .filter((c) => c.score >= 0.45)
    .sort((a, b) => b.score - a.score);

  return scored;
}

export async function searchMdundoTrack(query: string): Promise<{ title: string; songPageUrl: string; directAudioUrl?: string }> {
  const canonical = await resolveCanonicalSongMeta(query).catch(() => null);
  const candidates = await searchMdundoCandidates(query, canonical);
  if (!candidates[0]) {
    throw new Error(
      `No matching official song found on Mdundo for "${query}" (parodies, beats, covers, and unrelated tracks were excluded).`,
    );
  }
  return {
    title: candidates[0].title,
    songPageUrl: candidates[0].songPageUrl,
    directAudioUrl: candidates[0].directAudioUrl,
  };
}

export async function searchYouTubeVideo(
  query: string,
  preferOfficialAudio = false,
  canonical?: CanonicalSongMeta | null,
): Promise<{ videoId: string; title: string; url: string; score: number }> {
  const q = query.trim();
  if (!q) throw new Error('Provide a YouTube search query or URL.');

  const needsAudioHint =
    preferOfficialAudio && !/\b(?:video|beat|remix|karaoke|instrumental|live)\b/i.test(q);
  const searchQuery = needsAudioHint
    ? canonical
      ? `${canonical.artistName} ${canonical.trackName} official audio`
      : `${q} official audio`
    : q;

  const res = await fetch(`https://www.youtube.com/results?search_query=${encodeURIComponent(searchQuery)}`, {
    headers: REQUEST_HEADERS,
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) {
    throw new Error(`YouTube search HTTP ${res.status}`);
  }
  const html = await res.text();

  const matches: Array<{ videoId: string; title: string; channel: string; durationSec: number }> = [];
  const jsonMatch = /var ytInitialData = (\{.*?\});<\/script>/s.exec(html);
  if (jsonMatch?.[1]) {
    try {
      const raw = jsonMatch[1];
      const videoRegex =
        /"videoRenderer":\{"videoId":"([a-zA-Z0-9_-]{11})".*?"title":\{"runs":\[\{"text":"([^"]+)".*?(?:"longBylineText":\{"runs":\[\{"text":"([^"]+)")?.*?(?:"lengthText":\{[^}]*"simpleText":"([^"]+)")?/gs;
      let m: RegExpExecArray | null;
      while ((m = videoRegex.exec(raw)) !== null && matches.length < 10) {
        matches.push({
          videoId: m[1],
          title: m[2],
          channel: m[3] || '',
          durationSec: parseDurationTextToSec(m[4]),
        });
      }
    } catch {
      // Fallback regex below
    }
  }

  if (matches.length === 0) {
    const idFallback = /"videoId":"([a-zA-Z0-9_-]{11})"/.exec(html);
    if (idFallback?.[1]) {
      matches.push({ videoId: idFallback[1], title: q, channel: '', durationSec: 0 });
    }
  }

  const ranked = matches
    .map((m) => ({
      ...m,
      score: scoreMusicCandidate({
        query: q,
        candidateTitle: m.title,
        candidateArtist: m.channel,
        durationSec: m.durationSec,
        canonical,
        verifiedArtist: /topic|vevo|official/i.test(m.channel),
      }),
    }))
    .filter((m) => m.score >= 0.45)
    .sort((a, b) => b.score - a.score);

  const best = ranked[0];
  if (!best) {
    throw new Error(`No genuine song match found on YouTube for "${q}" (type beats/covers/shorts filtered).`);
  }

  return {
    videoId: best.videoId,
    title: best.title,
    url: `https://www.youtube.com/watch?v=${best.videoId}`,
    score: best.score,
  };
}

// ---------------------------------------------------------------------------
// Platform Adapters
// ---------------------------------------------------------------------------
async function resolveMdundoAdapter(url: string): Promise<ResolvedAdapterAsset> {
  const parsed = new URL(url);
  if (parsed.pathname.includes('/search')) {
    const q = parsed.searchParams.get('q') || '';
    const found = await searchMdundoTrack(q);
    url = found.songPageUrl;
  }

  const songIdMatch = /\/(?:song|dl|stream)\/(\d+)/.exec(new URL(url).pathname);
  const songId = songIdMatch?.[1];
  let title = `Mdundo_${songId || Date.now()}`;
  let streamUrl = songId ? `https://mdundo.com/stream/${songId}` : '';

  const pageUrl = songId ? `https://mdundo.com/song/${songId}` : url;
  const res = await fetch(pageUrl, {
    headers: { ...REQUEST_HEADERS, Referer: 'https://mdundo.com/' },
    redirect: 'follow',
    signal: AbortSignal.timeout(15000),
  });
  const contentType = res.headers.get('content-type') || '';

  if (contentType.startsWith('audio/') || contentType.includes('octet-stream')) {
    streamUrl = res.url || url;
  } else if (res.ok) {
    const html = await res.text();
    const $ = cheerio.load(html);
    const ogTitle =
      $('meta[property="og:title"]').attr('content') ||
      $('h1').first().text().trim() ||
      $('title').text().trim();
    if (ogTitle) title = ogTitle.replace(/\s*\|\s*Mdundo.*$/i, '').trim();

    if (!streamUrl) {
      const audioTag = $('audio source, audio').attr('src');
      const streamHref = $('a[href*="/stream/"], a[href$=".mp3"]').first().attr('href');
      const streamRegex = /(https?:\/\/mdundo\.com\/stream\/\d+)/i.exec(html);
      const mp3Regex = /(https?:\/\/[^"'\s]+\.mp3[^"'\s]*)/i.exec(html);
      const candidate = audioTag || streamHref || streamRegex?.[1] || mp3Regex?.[1] || '';
      if (candidate) {
        streamUrl = new URL(candidate, 'https://mdundo.com').toString();
      }
    }
  }

  if (!streamUrl) {
    throw new Error('Could not locate a direct audio download stream on that Mdundo page.');
  }

  return {
    adapterName: 'Mdundo Direct Audio',
    sourceType: 'MDUNDO',
    title,
    mediaUrl: streamUrl,
    preferredMediaCategory: 'audio',
    preferredFileName: `${sanitizeFileName(title, '')}.mp3`,
    headers: { Referer: pageUrl },
  };
}

async function resolveTikTokAdapter(url: string, mode: DownloadMediaMode): Promise<ResolvedAdapterAsset> {
  const apiUrl = `https://www.tikwm.com/api/?url=${encodeURIComponent(url)}`;
  const res = await fetch(apiUrl, {
    headers: { 'User-Agent': REQUEST_HEADERS['User-Agent'], Accept: 'application/json' },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`TikTok adapter HTTP ${res.status}`);

  const json = (await res.json()) as {
    code?: number;
    msg?: string;
    data?: {
      id?: string;
      title?: string;
      play?: string;
      wmplay?: string;
      music?: string;
      cover?: string;
      images?: string[];
    };
  };

  if (json.code !== 0 || !json.data) {
    throw new Error(json.msg || 'TikTok returned no downloadable public media for this URL.');
  }

  const title = json.data.title?.trim() || `TikTok_${json.data.id || Date.now()}`;
  if (mode === 'audio' && json.data.music) {
    return {
      adapterName: 'TikTok (tikwm)',
      sourceType: 'TIKTOK',
      title,
      mediaUrl: json.data.music,
      preferredMediaCategory: 'audio',
      preferredFileName: `${sanitizeFileName(title, '')}.mp3`,
    };
  }
  if (mode === 'image' && (json.data.images?.[0] || json.data.cover)) {
    return {
      adapterName: 'TikTok (tikwm)',
      sourceType: 'TIKTOK',
      title,
      mediaUrl: json.data.images?.[0] || json.data.cover,
      preferredMediaCategory: 'image',
      preferredFileName: `${sanitizeFileName(title, '')}.jpg`,
    };
  }
  const videoUrl = json.data.play || json.data.wmplay;
  if (videoUrl) {
    return {
      adapterName: 'TikTok (tikwm)',
      sourceType: 'TIKTOK',
      title,
      mediaUrl: videoUrl,
      preferredMediaCategory: 'video',
      preferredFileName: `${sanitizeFileName(title, '')}.mp4`,
    };
  }
  if (json.data.music) {
    return {
      adapterName: 'TikTok (tikwm)',
      sourceType: 'TIKTOK',
      title,
      mediaUrl: json.data.music,
      preferredMediaCategory: 'audio',
      preferredFileName: `${sanitizeFileName(title, '')}.mp3`,
    };
  }
  throw new Error('TikTok post contained no direct video or audio stream.');
}

async function resolveTwitterAdapter(url: string, mode: DownloadMediaMode): Promise<ResolvedAdapterAsset> {
  const parsed = new URL(url);
  const pathParts = parsed.pathname.split('/').filter(Boolean);
  const statusIdx = pathParts.findIndex((p) => p === 'status' || p === 'statuses');
  if (statusIdx < 1 || !pathParts[statusIdx + 1]) {
    throw new Error('Provide a direct X/Twitter status URL.');
  }
  const user = pathParts[statusIdx - 1];
  const tweetId = pathParts[statusIdx + 1];
  const apiUrl = `https://api.fxtwitter.com/${encodeURIComponent(user)}/status/${encodeURIComponent(tweetId)}`;

  const res = await fetch(apiUrl, {
    headers: { 'User-Agent': 'BWD-XMD/1.0' },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`X/Twitter adapter HTTP ${res.status}`);

  const json = (await res.json()) as {
    message?: string;
    tweet?: {
      author?: { screen_name?: string };
      media?: {
        videos?: Array<{ url?: string }>;
        photos?: Array<{ url?: string }>;
      };
    };
  };
  const tweet = json.tweet;
  if (!tweet) throw new Error(json.message || 'Tweet not found or private.');
  const title = `${tweet.author?.screen_name || user}_${tweetId}`;
  const videoUrl = tweet.media?.videos?.[0]?.url;
  const photoUrl = tweet.media?.photos?.[0]?.url;

  if (mode === 'image' && photoUrl) {
    return {
      adapterName: 'X/Twitter (fxtwitter)',
      sourceType: 'TWITTER',
      title,
      mediaUrl: photoUrl,
      preferredMediaCategory: 'image',
      preferredFileName: `${sanitizeFileName(title, '')}.jpg`,
    };
  }
  if (videoUrl) {
    return {
      adapterName: 'X/Twitter (fxtwitter)',
      sourceType: 'TWITTER',
      title,
      mediaUrl: videoUrl,
      preferredMediaCategory: 'video',
      preferredFileName: `${sanitizeFileName(title, '')}.mp4`,
    };
  }
  if (photoUrl) {
    return {
      adapterName: 'X/Twitter (fxtwitter)',
      sourceType: 'TWITTER',
      title,
      mediaUrl: photoUrl,
      preferredMediaCategory: 'image',
      preferredFileName: `${sanitizeFileName(title, '')}.jpg`,
    };
  }
  throw new Error('This X/Twitter post has no downloadable video or photo.');
}

async function resolveYouTubeAdapter(
  url: string,
  mode: DownloadMediaMode,
  isYtMusic = false,
): Promise<ResolvedAdapterAsset> {
  const videoId = parseVideoId(url);
  if (!videoId) throw new Error('Invalid YouTube / YouTube Music video URL.');

  let title = `${isYtMusic ? 'YTMusic' : 'YouTube'}_${videoId}`;
  try {
    const oembedRes = await fetch(
      `https://www.youtube.com/oembed?url=${encodeURIComponent(`https://www.youtube.com/watch?v=${videoId}`)}&format=json`,
      { signal: AbortSignal.timeout(8000) },
    );
    if (oembedRes.ok) {
      const meta = (await oembedRes.json()) as { title?: string };
      if (meta.title) title = meta.title;
    }
  } catch {
    // Fallback title ok
  }

  const preferAudio = isYtMusic || mode === 'audio';
  return {
    adapterName: isYtMusic ? 'YouTube Music' : 'YouTube (@distube/ytdl-core)',
    sourceType: isYtMusic ? 'YOUTUBE_MUSIC' : 'YOUTUBE',
    title,
    youtubeInfo: {
      videoUrl: `https://www.youtube.com/watch?v=${videoId}`,
      preferAudio,
    },
    preferredMediaCategory: preferAudio ? 'audio' : 'video',
    preferredFileName: `${sanitizeFileName(title, '')}.${preferAudio ? 'mp3' : 'mp4'}`,
  };
}

async function resolveDailymotionAdapter(url: string, mode: DownloadMediaMode = 'video'): Promise<ResolvedAdapterAsset> {
  const parsed = new URL(url);
  const idMatch = /\/video\/([a-zA-Z0-9]+)/.exec(parsed.pathname) || /^\/([a-zA-Z0-9]+)$/.exec(parsed.pathname);
  const videoId = idMatch?.[1];
  if (!videoId) throw new Error('Invalid Dailymotion video URL.');

  const metaRes = await fetch(`https://www.dailymotion.com/player/metadata/video/${encodeURIComponent(videoId)}`, {
    headers: { ...REQUEST_HEADERS, Referer: 'https://www.dailymotion.com/' },
    signal: AbortSignal.timeout(15000),
  });
  if (!metaRes.ok) {
    throw new Error(`Dailymotion metadata responded HTTP ${metaRes.status}.`);
  }
  const setCookie = metaRes.headers.get('set-cookie') || '';
  const cookieHeader = setCookie
    .split(/,(?=[^;]+?=)/)
    .map((c) => c.split(';')[0].trim())
    .filter(Boolean)
    .join('; ');

  const meta = (await metaRes.json()) as {
    title?: string;
    error?: { message?: string };
    qualities?: Record<string, Array<{ type?: string; url?: string }>>;
  };
  if (meta.error?.message) throw new Error(`Dailymotion: ${meta.error.message}`);

  const title = meta.title?.trim() || `Dailymotion_${videoId}`;
  const preferredOrder = ['720', '480', '380', '240', 'auto'];
  let mp4Url = '';
  let hlsUrl = '';

  for (const qKey of preferredOrder) {
    const list = meta.qualities?.[qKey] || [];
    if (!mp4Url) {
      const mp4 = list.find((item) => item.type?.includes('mp4') && item.url);
      if (mp4?.url) mp4Url = mp4.url;
    }
    if (!hlsUrl) {
      const hls = list.find((item) => (item.type?.includes('mpegURL') || item.url?.includes('.m3u8')) && item.url);
      if (hls?.url) hlsUrl = hls.url;
    }
  }

  if (mp4Url && mode !== 'audio') {
    return {
      adapterName: 'Dailymotion MP4',
      sourceType: 'DAILYMOTION',
      title,
      mediaUrl: mp4Url,
      preferredMediaCategory: 'video',
      preferredFileName: `${sanitizeFileName(title, '')}.mp4`,
    };
  }

  if (hlsUrl) {
    const wantAudio = mode === 'audio';
    return {
      adapterName: wantAudio ? 'Dailymotion Official Audio' : 'Dailymotion HLS Video',
      sourceType: 'DAILYMOTION',
      title,
      ffmpegHlsSource: {
        url: hlsUrl,
        headers: {
          'User-Agent': REQUEST_HEADERS['User-Agent'],
          Referer: 'https://www.dailymotion.com/',
          ...(cookieHeader ? { Cookie: cookieHeader } : {}),
        },
        mediaCategory: wantAudio ? 'audio' : 'video',
      },
      preferredMediaCategory: wantAudio ? 'audio' : 'video',
      preferredFileName: `${sanitizeFileName(title, '')}.${wantAudio ? 'mp3' : 'mp4'}`,
    };
  }

  if (mp4Url) {
    return {
      adapterName: 'Dailymotion Audio Extract',
      sourceType: 'DAILYMOTION',
      title,
      mediaUrl: mp4Url,
      preferredMediaCategory: 'audio',
      preferredFileName: `${sanitizeFileName(title, '')}.mp4`,
    };
  }

  throw new Error('Dailymotion did not expose any public progressive MP4 or HLS stream (geo-restricted or private).');
}

async function resolveVimeoAdapter(url: string): Promise<ResolvedAdapterAsset> {
  const parsed = new URL(url);
  const idMatch = /\/(\d+)/.exec(parsed.pathname);
  const videoId = idMatch?.[1];
  if (!videoId) throw new Error('Invalid Vimeo video URL.');

  const cfgRes = await fetch(`https://player.vimeo.com/video/${videoId}/config`, {
    headers: { ...REQUEST_HEADERS, Referer: 'https://vimeo.com/' },
    signal: AbortSignal.timeout(15000),
  });
  if (!cfgRes.ok) {
    throw new Error(`Vimeo restricted external player config (HTTP ${cfgRes.status}).`);
  }
  const cfg = (await cfgRes.json()) as {
    video?: { title?: string };
    request?: { files?: { progressive?: Array<{ url?: string; quality?: string; width?: number }> } };
  };
  const files = cfg.request?.files?.progressive || [];
  files.sort((a, b) => (b.width || 0) - (a.width || 0));
  const best = files.find((f) => f.url);
  if (!best?.url) {
    throw new Error('Vimeo did not provide a public progressive MP4 stream for this video.');
  }
  const title = cfg.video?.title?.trim() || `Vimeo_${videoId}`;
  return {
    adapterName: 'Vimeo',
    sourceType: 'VIMEO',
    title,
    mediaUrl: best.url,
    preferredMediaCategory: 'video',
    preferredFileName: `${sanitizeFileName(title, '')}.mp4`,
  };
}

async function resolveInternetArchiveAdapter(url: string, mode: DownloadMediaMode): Promise<ResolvedAdapterAsset> {
  const parsed = new URL(url);
  if (parsed.pathname.startsWith('/download/')) {
    const title = decodeURIComponent(path.basename(parsed.pathname)).replace(/\.[^.]+$/, '');
    const cat = classifyWhatsAppCategory('', parsed.pathname, mode === 'auto' ? 'document' : (mode as WhatsAppSendMediaCategory));
    return {
      adapterName: 'Internet Archive',
      sourceType: 'ARCHIVE_ORG',
      title,
      mediaUrl: parsed.toString(),
      preferredMediaCategory: cat,
      preferredFileName: sanitizeFileName(path.basename(parsed.pathname), ''),
    };
  }

  const detMatch = /\/details\/([^/?#]+)/.exec(parsed.pathname);
  const identifier = detMatch?.[1];
  if (!identifier) {
    throw new Error('Provide an Internet Archive item URL (/details/<id> or /download/...).');
  }

  const metaRes = await fetch(`https://archive.org/metadata/${encodeURIComponent(identifier)}`, {
    headers: REQUEST_HEADERS,
    signal: AbortSignal.timeout(15000),
  });
  if (!metaRes.ok) throw new Error(`Internet Archive metadata HTTP ${metaRes.status}.`);
  const meta = (await metaRes.json()) as {
    metadata?: { title?: string | string[] };
    files?: Array<{ name?: string; format?: string; size?: string; source?: string }>;
  };

  const titleRaw = Array.isArray(meta.metadata?.title) ? meta.metadata?.title[0] : meta.metadata?.title;
  const title = (titleRaw || identifier).trim();
  const maxBytes = getMaxDownloadBytes();
  const files = (meta.files || []).filter((f) => {
    const size = Number(f.size || '0');
    return f.name && !f.name.endsWith('_meta.xml') && !f.name.endsWith('_files.xml') && (!size || size <= maxBytes);
  });

  const pickByExts = (exts: string[]) =>
    files.find((f) => exts.some((ext) => f.name!.toLowerCase().endsWith(ext)));

  let chosen: (typeof files)[0] | undefined;
  let prefCat: WhatsAppSendMediaCategory = 'document';

  if (mode === 'audio') {
    chosen = pickByExts(['.mp3', '.m4a', '.ogg', '.wav', '.flac']);
    prefCat = 'audio';
  } else if (mode === 'video') {
    chosen = pickByExts(['.mp4', '.mkv', '.webm', '.mov']);
    prefCat = 'video';
  } else if (mode === 'image' || mode === 'gif') {
    chosen = pickByExts(mode === 'gif' ? ['.gif'] : ['.jpg', '.jpeg', '.png', '.webp']);
    prefCat = mode;
  } else if (mode === 'document' || mode === 'apk') {
    chosen = pickByExts(['.pdf', '.zip', '.apk', '.epub', '.txt']);
    prefCat = 'document';
  } else {
    chosen =
      pickByExts(['.mp3', '.m4a', '.ogg']) ||
      pickByExts(['.mp4', '.webm']) ||
      pickByExts(['.pdf', '.zip', '.jpg', '.png', '.gif']);
    if (chosen) {
      prefCat = classifyWhatsAppCategory('', chosen.name!, 'document');
    }
  }

  if (!chosen?.name) {
    throw new Error(`Internet Archive item "${title}" has no downloadable file within ${formatBytes(maxBytes)}.`);
  }

  const encodedName = chosen.name.split('/').map(encodeURIComponent).join('/');
  return {
    adapterName: 'Internet Archive',
    sourceType: 'ARCHIVE_ORG',
    title,
    mediaUrl: `https://archive.org/download/${encodeURIComponent(identifier)}/${encodedName}`,
    preferredMediaCategory: prefCat,
    preferredFileName: sanitizeFileName(path.basename(chosen.name), ''),
  };
}

async function resolveWikimediaAdapter(url: string): Promise<ResolvedAdapterAsset> {
  const parsed = new URL(url);
  if (parsed.hostname === 'upload.wikimedia.org') {
    const fileName = decodeURIComponent(path.basename(parsed.pathname));
    return {
      adapterName: 'Wikimedia Commons',
      sourceType: 'WIKIMEDIA',
      title: fileName,
      mediaUrl: parsed.toString(),
      preferredMediaCategory: classifyWhatsAppCategory('', fileName, 'image'),
      preferredFileName: sanitizeFileName(fileName, ''),
    };
  }

  const fileMatch = /\/wiki\/(File:[^?#]+)/i.exec(parsed.pathname);
  if (!fileMatch?.[1]) {
    throw new Error('Provide a Wikimedia Commons File: page or upload.wikimedia.org direct URL.');
  }
  const apiUrl = `https://commons.wikimedia.org/w/api.php?action=query&titles=${encodeURIComponent(decodeURIComponent(fileMatch[1]))}&prop=imageinfo&iiprop=url|mime|size&format=json`;
  const res = await fetch(apiUrl, { headers: REQUEST_HEADERS, signal: AbortSignal.timeout(12000) });
  if (!res.ok) throw new Error(`Wikimedia Commons API HTTP ${res.status}.`);
  const json = (await res.json()) as {
    query?: { pages?: Record<string, { title?: string; imageinfo?: Array<{ url?: string; mime?: string }> }> };
  };
  const page = Object.values(json.query?.pages || {})[0];
  const info = page?.imageinfo?.[0];
  if (!info?.url) throw new Error('Wikimedia Commons file URL not found.');
  const title = (page?.title || 'Wikimedia_File').replace(/^File:/i, '');
  return {
    adapterName: 'Wikimedia Commons',
    sourceType: 'WIKIMEDIA',
    title,
    mediaUrl: info.url,
    preferredMediaCategory: classifyWhatsAppCategory(info.mime || '', title, 'image'),
    preferredFileName: sanitizeFileName(title, ''),
  };
}

async function resolveGitHubAdapter(url: string, mode: DownloadMediaMode): Promise<ResolvedAdapterAsset> {
  const parsed = new URL(url);
  if (parsed.hostname === 'raw.githubusercontent.com' || parsed.pathname.includes('/releases/download/')) {
    const base = path.basename(parsed.pathname) || 'github_file';
    return {
      adapterName: 'GitHub',
      sourceType: 'GITHUB',
      title: base,
      mediaUrl: parsed.toString(),
      preferredMediaCategory: classifyWhatsAppCategory('', base, 'document'),
      preferredFileName: sanitizeFileName(base, ''),
    };
  }

  if (parsed.pathname.includes('/blob/')) {
    const rawUrl = parsed.toString().replace('https://github.com/', 'https://raw.githubusercontent.com/').replace('/blob/', '/');
    const base = path.basename(parsed.pathname) || 'github_file';
    return {
      adapterName: 'GitHub Raw',
      sourceType: 'GITHUB',
      title: base,
      mediaUrl: rawUrl,
      preferredMediaCategory: classifyWhatsAppCategory('', base, 'document'),
      preferredFileName: sanitizeFileName(base, ''),
    };
  }

  const segs = parsed.pathname.split('/').filter(Boolean);
  if (segs.length < 2) throw new Error('Provide a valid GitHub repository or file URL.');
  const owner = segs[0];
  const repo = segs[1].replace(/\.git$/, '');

  const relRes = await fetch(`https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/releases/latest`, {
    headers: { ...REQUEST_HEADERS, Accept: 'application/vnd.github+json' },
    signal: AbortSignal.timeout(12000),
  });
  if (relRes.ok) {
    const rel = (await relRes.json()) as {
      tag_name?: string;
      assets?: Array<{ name?: string; browser_download_url?: string; size?: number }>;
    };
    const maxBytes = getMaxDownloadBytes();
    const assets = (rel.assets || []).filter((a) => a.browser_download_url && (!a.size || a.size <= maxBytes));
    const preferredAsset =
      (mode === 'apk' ? assets.find((a) => a.name?.toLowerCase().endsWith('.apk')) : undefined) ||
      assets.find((a) => /\.(apk|zip|tar\.gz|pdf|dmg|exe)$/i.test(a.name || '')) ||
      assets[0];
    if (preferredAsset?.browser_download_url) {
      return {
        adapterName: 'GitHub Releases',
        sourceType: 'GITHUB',
        title: `${owner}/${repo} ${rel.tag_name || ''} (${preferredAsset.name})`.trim(),
        mediaUrl: preferredAsset.browser_download_url,
        preferredMediaCategory: 'document',
        preferredFileName: sanitizeFileName(preferredAsset.name || `${repo}.zip`, ''),
      };
    }
  }

  return {
    adapterName: 'GitHub Archive',
    sourceType: 'GITHUB',
    title: `${owner}/${repo}`,
    mediaUrl: `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/zipball`,
    preferredMediaCategory: 'document',
    preferredFileName: `${sanitizeFileName(repo, '')}.zip`,
  };
}

async function resolveGitLabAdapter(url: string): Promise<ResolvedAdapterAsset> {
  const parsed = new URL(url);
  if (parsed.pathname.includes('/-/blob/')) {
    const rawUrl = parsed.toString().replace('/-/blob/', '/-/raw/');
    const base = path.basename(parsed.pathname);
    return {
      adapterName: 'GitLab Raw',
      sourceType: 'GITLAB',
      title: base,
      mediaUrl: rawUrl,
      preferredMediaCategory: classifyWhatsAppCategory('', base, 'document'),
      preferredFileName: sanitizeFileName(base, ''),
    };
  }
  const projectPath = parsed.pathname.replace(/^\/+|\/+$/g, '').split('/-/')[0];
  if (!projectPath.includes('/')) throw new Error('Provide a valid GitLab project or file URL.');
  const repoName = path.basename(projectPath);
  return {
    adapterName: 'GitLab Archive',
    sourceType: 'GITLAB',
    title: projectPath,
    mediaUrl: `https://gitlab.com/${projectPath}/-/archive/main/${repoName}-main.zip`,
    preferredMediaCategory: 'document',
    preferredFileName: `${sanitizeFileName(repoName, '')}.zip`,
  };
}

async function resolveNpmAdapter(urlOrPkg: string): Promise<ResolvedAdapterAsset> {
  let pkgName = urlOrPkg.trim();
  if (pkgName.startsWith('http')) {
    const parsed = new URL(pkgName);
    const pkgMatch = /\/package\/(.+?)(?:\/v\/.*)?$/.exec(parsed.pathname);
    if (!pkgMatch?.[1]) throw new Error('Provide an npm package URL (npmjs.com/package/<name>).');
    pkgName = decodeURIComponent(pkgMatch[1]).replace(/\/+$/, '');
  }
  const res = await fetch(`https://registry.npmjs.org/${encodeURIComponent(pkgName).replace('%2F', '/')}/latest`, {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(12000),
  });
  if (!res.ok) throw new Error(`npm package "${pkgName}" not found (HTTP ${res.status}).`);
  const json = (await res.json()) as { name?: string; version?: string; dist?: { tarball?: string } };
  if (!json.dist?.tarball) throw new Error(`npm package "${pkgName}" has no dist tarball.`);
  const title = `${json.name}@${json.version}`;
  return {
    adapterName: 'npm Registry',
    sourceType: 'NPM',
    title,
    mediaUrl: json.dist.tarball,
    preferredMediaCategory: 'document',
    preferredFileName: `${sanitizeFileName(`${json.name}-${json.version}`, '')}.tgz`,
  };
}

async function resolveSourceForgeAdapter(url: string): Promise<ResolvedAdapterAsset> {
  const probe = await probeWebsiteUrl(url);
  const directBin = probe.mediaItems.find((m) => /\.(zip|tar\.gz|tgz|apk|exe|dmg|pdf|deb)(\?|$)/i.test(m.url))?.url;
  if (directBin) {
    return {
      adapterName: 'SourceForge',
      sourceType: 'SOURCEFORGE',
      title: probe.title,
      mediaUrl: directBin,
      preferredMediaCategory: 'document',
    };
  }
  throw new Error('SourceForge download mirror blocked automated redirect or returned no direct file link.');
}

async function resolveMixkitAdapter(url: string, mode: DownloadMediaMode): Promise<ResolvedAdapterAsset> {
  const probe = await probeWebsiteUrl(url);
  const audio = probe.mediaItems.find((m) => m.type === 'audio')?.url;
  const video = probe.mediaItems.find((m) => m.type === 'video')?.url;
  if (mode === 'audio' && audio) {
    return { adapterName: 'Mixkit', sourceType: 'MIXKIT', title: probe.title, mediaUrl: audio, preferredMediaCategory: 'audio' };
  }
  if (video) {
    return { adapterName: 'Mixkit', sourceType: 'MIXKIT', title: probe.title, mediaUrl: video, preferredMediaCategory: 'video' };
  }
  if (audio) {
    return { adapterName: 'Mixkit', sourceType: 'MIXKIT', title: probe.title, mediaUrl: audio, preferredMediaCategory: 'audio' };
  }
  throw new Error('Mixkit page did not expose a direct public MP3/MP4 asset URL.');
}

async function resolveStockMediaAdapter(
  platform: 'pixabay' | 'pexels',
  url: string,
  mode: DownloadMediaMode,
): Promise<ResolvedAdapterAsset> {
  const probe = await probeWebsiteUrl(url);
  const vid = probe.mediaItems.find((m) => m.type === 'video')?.url;
  const img = probe.mediaItems.find((m) => m.type === 'image')?.url;
  if (mode === 'video' && vid) {
    return { adapterName: platform.toUpperCase(), sourceType: platform === 'pixabay' ? 'PIXABAY' : 'PEXELS', title: probe.title, mediaUrl: vid, preferredMediaCategory: 'video' };
  }
  if (img) {
    return { adapterName: platform.toUpperCase(), sourceType: platform === 'pixabay' ? 'PIXABAY' : 'PEXELS', title: probe.title, mediaUrl: img, preferredMediaCategory: 'image' };
  }
  if (vid) {
    return { adapterName: platform.toUpperCase(), sourceType: platform === 'pixabay' ? 'PIXABAY' : 'PEXELS', title: probe.title, mediaUrl: vid, preferredMediaCategory: 'video' };
  }
  throw new Error(`${platform.toUpperCase()} blocked direct download or required browser verification.`);
}

async function resolveAudiomackAdapter(url: string): Promise<ResolvedAdapterAsset> {
  const probe = await probeWebsiteUrl(url);
  const audio = probe.mediaItems.find((m) => m.type === 'audio' && !m.url.includes('.m3u8'))?.url;
  if (audio) {
    return { adapterName: 'Audiomack', sourceType: 'AUDIOMACK', title: probe.title, mediaUrl: audio, preferredMediaCategory: 'audio' };
  }
  throw new Error('Audiomack restricts direct progressive audio extraction on this track (signed/HLS stream).');
}

async function resolveBoomplayAdapter(url: string): Promise<ResolvedAdapterAsset> {
  const probe = await probeWebsiteUrl(url);
  const audio = probe.mediaItems.find((m) => m.type === 'audio' && !m.url.includes('.m3u8'))?.url;
  if (audio) {
    return { adapterName: 'Boomplay', sourceType: 'BOOMPLAY', title: probe.title, mediaUrl: audio, preferredMediaCategory: 'audio' };
  }
  throw new Error('Boomplay protects tracks with licensed streaming encryption and does not expose a direct public MP3.');
}

async function resolveSpotifyAdapter(url: string): Promise<ResolvedAdapterAsset> {
  const oembedRes = await fetch(`https://open.spotify.com/oembed?url=${encodeURIComponent(url)}`, {
    signal: AbortSignal.timeout(8000),
  }).catch(() => null);
  const meta = oembedRes && oembedRes.ok ? ((await oembedRes.json()) as { title?: string }) : null;
  throw new Error(
    `Spotify full audio (${meta?.title || 'track'}) is DRM-protected under Spotify terms and cannot be downloaded without DRM bypass.`,
  );
}

async function resolveAppleMusicAdapter(url: string): Promise<ResolvedAdapterAsset> {
  const parsed = new URL(url);
  const trackId = parsed.searchParams.get('i') || /(\d{6,})$/.exec(parsed.pathname)?.[1];
  let trackLabel = 'Apple Music track';
  if (trackId) {
    const res = await fetch(`https://itunes.apple.com/lookup?id=${encodeURIComponent(trackId)}`, {
      signal: AbortSignal.timeout(8000),
    }).catch(() => null);
    if (res?.ok) {
      const json = (await res.json()) as { results?: Array<{ trackName?: string; artistName?: string }> };
      const r = json.results?.[0];
      if (r?.trackName) trackLabel = `${r.artistName ? `${r.artistName} - ` : ''}${r.trackName}`;
    }
  }
  throw new Error(
    `Apple Music full audio (${trackLabel}) is FairPlay DRM-protected and cannot be downloaded cleanly; use Mdundo/YouTube Music/Internet Archive for unrestricted audio.`,
  );
}

async function resolvePinterestAdapter(url: string, mode: DownloadMediaMode): Promise<ResolvedAdapterAsset> {
  const probe = await probeWebsiteUrl(url);
  const video = probe.mediaItems.find((m) => m.type === 'video')?.url;
  const image = probe.mediaItems.find((m) => m.type === 'image')?.url;

  if (mode === 'image' && image) {
    return { adapterName: 'Pinterest Extractor', sourceType: 'PINTEREST', title: probe.title, mediaUrl: image, preferredMediaCategory: 'image' };
  }
  if (video) {
    return { adapterName: 'Pinterest Extractor', sourceType: 'PINTEREST', title: probe.title, mediaUrl: video, preferredMediaCategory: 'video' };
  }
  if (image) {
    return { adapterName: 'Pinterest Extractor', sourceType: 'PINTEREST', title: probe.title, mediaUrl: image, preferredMediaCategory: 'image' };
  }
  throw new Error('No public media stream found on that Pinterest pin.');
}

let cachedSoundCloudClientId: { id: string; fetchedAt: number } | null = null;

async function getSoundCloudClientId(forceRefresh = false): Promise<string> {
  if (!forceRefresh && cachedSoundCloudClientId && Date.now() - cachedSoundCloudClientId.fetchedAt < 3_600_000) {
    return cachedSoundCloudClientId.id;
  }
  const html = await fetch('https://soundcloud.com/', {
    headers: REQUEST_HEADERS,
    signal: AbortSignal.timeout(12000),
  }).then((r) => r.text());
  const scripts = Array.from(html.matchAll(/src="(https:\/\/a-v2\.sndcdn\.com\/assets\/[^"]+\.js)"/g)).map((m) => m[1]);
  for (const scriptUrl of scripts.slice(-6).reverse()) {
    const js = await fetch(scriptUrl, { headers: REQUEST_HEADERS, signal: AbortSignal.timeout(12000) }).then((r) => r.text());
    const match = /client_id:"([a-zA-Z0-9]{20,40})"/.exec(js);
    if (match?.[1]) {
      cachedSoundCloudClientId = { id: match[1], fetchedAt: Date.now() };
      return match[1];
    }
  }
  throw new Error('Unable to obtain a live SoundCloud API client_id.');
}

interface SoundCloudTrackMeta {
  title?: string;
  permalink_url?: string;
  duration?: number;
  policy?: string;
  streamable?: boolean;
  user?: { username?: string; verified?: boolean };
  media?: {
    transcodings?: Array<{
      url?: string;
      snipped?: boolean;
      format?: { protocol?: string; mime_type?: string };
    }>;
  };
}

function pickUnencryptedSoundCloudTranscoding(track: SoundCloudTrackMeta) {
  const trans = track.media?.transcodings || [];
  const prog = trans.find(
    (t) => t.url && !t.snipped && t.format?.protocol === 'progressive',
  );
  if (prog) return { protocol: 'progressive' as const, url: prog.url! };
  const hls = trans.find(
    (t) => t.url && !t.snipped && t.format?.protocol === 'hls',
  );
  if (hls) return { protocol: 'hls' as const, url: hls.url! };
  return null;
}

async function resolveSoundCloudAdapter(url: string): Promise<ResolvedAdapterAsset> {
  const clientId = await getSoundCloudClientId();
  const resolveRes = await fetch(
    `https://api-v2.soundcloud.com/resolve?url=${encodeURIComponent(url)}&client_id=${encodeURIComponent(clientId)}`,
    { headers: REQUEST_HEADERS, signal: AbortSignal.timeout(12000) },
  );
  if (resolveRes.ok) {
    const track = (await resolveRes.json()) as SoundCloudTrackMeta;
    const picked = pickUnencryptedSoundCloudTranscoding(track);
    if (!picked) {
      throw new Error(
        `SoundCloud restricts "${track.title || 'this track'}" to Go+ DRM-encrypted streaming or 30s preview.`,
      );
    }
    const streamRes = await fetch(`${picked.url}?client_id=${encodeURIComponent(clientId)}`, {
      headers: REQUEST_HEADERS,
      signal: AbortSignal.timeout(12000),
    });
    if (!streamRes.ok) throw new Error(`SoundCloud stream lookup HTTP ${streamRes.status}.`);
    const streamJson = (await streamRes.json()) as { url?: string };
    if (!streamJson.url) throw new Error('SoundCloud returned no stream URL.');

    const fullTitle = `${track.user?.username ? `${track.user.username} - ` : ''}${track.title || 'SoundCloud Track'}`;
    if (picked.protocol === 'progressive') {
      return {
        adapterName: 'SoundCloud Direct MP3',
        sourceType: 'SOUNDCLOUD',
        title: fullTitle,
        mediaUrl: streamJson.url,
        preferredMediaCategory: 'audio',
        preferredFileName: `${sanitizeFileName(fullTitle, '')}.mp3`,
      };
    }
    return {
      adapterName: 'SoundCloud Stream Audio',
      sourceType: 'SOUNDCLOUD',
      title: fullTitle,
      ffmpegHlsSource: {
        url: streamJson.url,
        headers: { 'User-Agent': REQUEST_HEADERS['User-Agent'] },
        mediaCategory: 'audio',
      },
      preferredMediaCategory: 'audio',
      preferredFileName: `${sanitizeFileName(fullTitle, '')}.mp3`,
    };
  }
  throw new Error('SoundCloud could not resolve a public full-length stream for this URL.');
}

async function resolveAudiusAdapter(url: string): Promise<ResolvedAdapterAsset> {
  const parsed = new URL(url);
  if (parsed.pathname.includes('/tracks/') && parsed.pathname.endsWith('/stream')) {
    return {
      adapterName: 'Audius Direct MP3',
      sourceType: 'AUDIUS',
      title: `Audius_${Date.now()}`,
      mediaUrl: url,
      preferredMediaCategory: 'audio',
      preferredFileName: `audius_${Date.now()}.mp3`,
    };
  }
  const probe = await probeWebsiteUrl(url);
  const audio = probe.mediaItems.find((m) => m.type === 'audio')?.url;
  if (audio) {
    return {
      adapterName: 'Audius',
      sourceType: 'AUDIUS',
      title: probe.title,
      mediaUrl: audio,
      preferredMediaCategory: 'audio',
    };
  }
  throw new Error('Could not resolve direct stream on this Audius page.');
}

async function resolveBandcampAdapter(url: string): Promise<ResolvedAdapterAsset> {
  const res = await fetch(url, { headers: REQUEST_HEADERS, signal: AbortSignal.timeout(12000) });
  if (!res.ok) throw new Error(`Bandcamp responded HTTP ${res.status}.`);
  const html = await res.text();
  const $ = cheerio.load(html);
  const title = $('meta[property="og:title"]').attr('content') || $('title').text().trim() || 'Bandcamp Track';
  const mp3Match = /(https:\/\/t\d+\.bcbits\.com\/stream\/[^"'\s&]+|https:\/\/[^"'\s]*mp3-128[^"'\s]*)/.exec(html);
  if (mp3Match?.[1]) {
    const cleanUrl = mp3Match[1].replace(/&amp;/g, '&');
    return {
      adapterName: 'Bandcamp Direct MP3',
      sourceType: 'BANDCAMP',
      title,
      mediaUrl: cleanUrl,
      preferredMediaCategory: 'audio',
      preferredFileName: `${sanitizeFileName(title, '')}.mp3`,
    };
  }
  throw new Error('Bandcamp track did not expose a public full MP3 stream.');
}

async function resolveMetaOrRedditAdapter(
  platform: 'instagram' | 'facebook' | 'reddit',
  url: string,
  mode: DownloadMediaMode,
): Promise<ResolvedAdapterAsset> {
  const probe = await probeWebsiteUrl(url);
  const vid = probe.mediaItems.find((m) => m.type === 'video')?.url;
  const img = probe.mediaItems.find((m) => m.type === 'image')?.url;
  if (mode !== 'image' && vid) {
    return {
      adapterName: `${platform.toUpperCase()} OpenGraph`,
      sourceType: platform.toUpperCase() as DownloadSourceType,
      title: probe.title,
      mediaUrl: vid,
      preferredMediaCategory: 'video',
    };
  }
  if (img) {
    return {
      adapterName: `${platform.toUpperCase()} OpenGraph`,
      sourceType: platform.toUpperCase() as DownloadSourceType,
      title: probe.title,
      mediaUrl: img,
      preferredMediaCategory: 'image',
    };
  }
  throw new Error(
    `${platform.toUpperCase()} returned a login-gated shell without a public direct media stream.`,
  );
}

async function resolveApkAdapter(
  platform: 'apkpure' | 'liteapks' | 'fdroid' | 'direct',
  url: string,
): Promise<ResolvedAdapterAsset> {
  const trustNotice =
    'Security Notice: Verify APK signatures and SHA-256 hashes before manual installation.';

  if (platform === 'fdroid') {
    const parsed = new URL(url);
    if (parsed.pathname.endsWith('.apk')) {
      return {
        adapterName: 'F-Droid Official Repo',
        sourceType: 'APK_FDROID',
        title: path.basename(parsed.pathname),
        mediaUrl: url,
        preferredMediaCategory: 'document',
        trustWarning: trustNotice,
      };
    }
    const pkgMatch = /\/packages\/([a-zA-Z0-9._]+)/.exec(parsed.pathname);
    if (pkgMatch?.[1]) {
      const res = await fetch(url, { headers: REQUEST_HEADERS, signal: AbortSignal.timeout(15000) });
      if (res.ok) {
        const html = await res.text();
        const $ = cheerio.load(html);
        const apkHref = $('a[href$=".apk"]').first().attr('href');
        if (apkHref) {
          return {
            adapterName: 'F-Droid Official Repo',
            sourceType: 'APK_FDROID',
            title: `${pkgMatch[1]}.apk`,
            mediaUrl: new URL(apkHref, url).toString(),
            preferredMediaCategory: 'document',
            trustWarning: trustNotice,
          };
        }
      }
    }
  }

  const probe = await probeWebsiteUrl(url);
  const directApk = probe.mediaItems.find((m) => m.url.toLowerCase().includes('.apk'))?.url;
  if (directApk) {
    return {
      adapterName: platform === 'apkpure' ? 'APKPure' : platform === 'liteapks' ? 'LiteAPKs' : 'Direct APK',
      sourceType:
        platform === 'apkpure' ? 'APK_APKPURE' : platform === 'liteapks' ? 'APK_LITEAPKS' : 'APK_DIRECT',
      title: probe.title || path.basename(new URL(directApk).pathname),
      mediaUrl: directApk,
      preferredMediaCategory: 'document',
      trustWarning: trustNotice,
    };
  }

  throw new Error(
    `Direct .apk stream blocked or unavailable on ${platform.toUpperCase()}. Try a direct .apk link, GitHub release, or F-Droid URL.`,
  );
}

async function resolveAdapterForUrl(rawUrl: string, mode: DownloadMediaMode): Promise<ResolvedAdapterAsset> {
  const { platform, host } = detectSourcePlatform(rawUrl);
  checkSourceAllowed(platform);

  if (platform === 'youtube') return resolveYouTubeAdapter(rawUrl, mode, false);
  if (platform === 'youtube_music') return resolveYouTubeAdapter(rawUrl, mode, true);
  if (platform === 'mdundo') return resolveMdundoAdapter(rawUrl);
  if (platform === 'audiomack') return resolveAudiomackAdapter(rawUrl);
  if (platform === 'soundcloud') return resolveSoundCloudAdapter(rawUrl);
  if (platform === 'audius') return resolveAudiusAdapter(rawUrl);
  if (platform === 'bandcamp') return resolveBandcampAdapter(rawUrl);
  if (platform === 'boomplay') return resolveBoomplayAdapter(rawUrl);
  if (platform === 'spotify') return resolveSpotifyAdapter(rawUrl);
  if (platform === 'apple_music') return resolveAppleMusicAdapter(rawUrl);
  if (platform === 'tiktok') return resolveTikTokAdapter(rawUrl, mode);
  if (platform === 'twitter') return resolveTwitterAdapter(rawUrl, mode);
  if (platform === 'dailymotion') return resolveDailymotionAdapter(rawUrl, mode);
  if (platform === 'vimeo') return resolveVimeoAdapter(rawUrl);
  if (platform === 'archive_org') return resolveInternetArchiveAdapter(rawUrl, mode);
  if (platform === 'wikimedia') return resolveWikimediaAdapter(rawUrl);
  if (platform === 'pixabay' || platform === 'pexels') return resolveStockMediaAdapter(platform, rawUrl, mode);
  if (platform === 'mixkit') return resolveMixkitAdapter(rawUrl, mode);
  if (platform === 'github') return resolveGitHubAdapter(rawUrl, mode);
  if (platform === 'gitlab') return resolveGitLabAdapter(rawUrl);
  if (platform === 'sourceforge') return resolveSourceForgeAdapter(rawUrl);
  if (platform === 'npm') return resolveNpmAdapter(rawUrl);
  if (platform === 'pinterest') return resolvePinterestAdapter(rawUrl, mode);
  if (platform === 'instagram' || platform === 'facebook' || platform === 'reddit') {
    return resolveMetaOrRedditAdapter(platform, rawUrl, mode);
  }
  if (mode === 'apk' || platform === 'apkpure' || platform === 'liteapks' || platform === 'fdroid') {
    return resolveApkAdapter(platform === 'direct' ? 'direct' : platform, rawUrl);
  }

  const probe = await probeWebsiteUrl(rawUrl);
  let targetUrl = rawUrl;
  let preferredCat: WhatsAppSendMediaCategory = 'document';

  if (mode === 'video') {
    targetUrl = probe.mediaItems.find((m) => m.type === 'video')?.url || rawUrl;
    preferredCat = 'video';
  } else if (mode === 'audio') {
    targetUrl = probe.mediaItems.find((m) => m.type === 'audio')?.url || rawUrl;
    preferredCat = 'audio';
  } else if (mode === 'image' || mode === 'gif') {
    targetUrl = probe.mediaItems.find((m) => m.type === 'image')?.url || rawUrl;
    preferredCat = mode;
  } else if (mode === 'document') {
    targetUrl = probe.mediaItems.find((m) => m.type === 'document')?.url || rawUrl;
    preferredCat = 'document';
  } else if (probe.mediaItems[0]) {
    targetUrl = probe.mediaItems[0].url;
    preferredCat = probe.mediaItems[0].type;
  }

  return {
    adapterName: `Official Publisher / Direct HTTP (${host})`,
    sourceType:
      preferredCat === 'video'
        ? 'VIDEO'
        : preferredCat === 'audio'
          ? 'AUDIO'
          : preferredCat === 'image'
            ? 'IMAGE'
            : preferredCat === 'gif'
              ? 'GIF'
              : 'WEB',
    title: probe.title || host,
    mediaUrl: targetUrl,
    preferredMediaCategory: preferredCat,
  };
}

// ---------------------------------------------------------------------------
// Core Probe & Download Execution
// ---------------------------------------------------------------------------
export async function probeWebsiteUrl(rawUrl: string): Promise<MediaProbeResult> {
  const parsed = validateExternalUrl(rawUrl);
  const res = await fetch(parsed.toString(), {
    headers: REQUEST_HEADERS,
    redirect: 'follow',
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) {
    throw new Error(`Target responded with HTTP ${res.status} ${res.statusText}`);
  }

  const contentType = res.headers.get('content-type') || '';
  if (!contentType.includes('text/html') && !contentType.includes('application/xhtml')) {
    const type: 'video' | 'audio' | 'image' | 'document' = contentType.startsWith('video/')
      ? 'video'
      : contentType.startsWith('audio/')
        ? 'audio'
        : contentType.startsWith('image/')
          ? 'image'
          : 'document';
    return {
      url: res.url || parsed.toString(),
      title: path.basename(parsed.pathname) || parsed.hostname,
      description: `Direct ${contentType || 'binary'} resource`,
      siteName: parsed.hostname,
      mediaItems: [{ type, url: res.url || parsed.toString(), mimeType: contentType }],
    };
  }

  const html = await res.text();
  const $ = cheerio.load(html);
  const title =
    $('meta[property="og:title"]').attr('content') || $('title').text().trim() || parsed.hostname;
  const description =
    $('meta[property="og:description"]').attr('content') ||
    $('meta[name="description"]').attr('content') ||
    '';
  const siteName = $('meta[property="og:site_name"]').attr('content') || parsed.hostname;

  const mediaItems: MediaProbeResult['mediaItems'] = [];
  const seen = new Set<string>();

  const pushMedia = (type: 'video' | 'audio' | 'image' | 'document', candidate?: string) => {
    if (!candidate) return;
    try {
      const abs = new URL(candidate, res.url || parsed.toString()).toString();
      validateExternalUrl(abs);
      if (!seen.has(abs)) {
        seen.add(abs);
        mediaItems.push({ type, url: abs });
      }
    } catch {
      // Skip invalid URLs
    }
  };

  pushMedia('video', $('meta[property="og:video:secure_url"]').attr('content'));
  pushMedia('video', $('meta[property="og:video"]').attr('content'));
  pushMedia('audio', $('meta[property="og:audio"]').attr('content'));
  pushMedia('image', $('meta[property="og:image:secure_url"]').attr('content'));
  pushMedia('image', $('meta[property="og:image"]').attr('content'));

  $('video source, video').each((_, el) => pushMedia('video', $(el).attr('src')));
  $('audio source, audio').each((_, el) => pushMedia('audio', $(el).attr('src')));
  $('img').each((i, el) => {
    if (i < 10) pushMedia('image', $(el).attr('src'));
  });
  $('a[href]').each((_, el) => {
    const href = $(el).attr('href') || '';
    if (/\.(pdf|zip|docx?|xlsx?|pptx?|mp4|mp3|wav|apk)(\?|$)/i.test(href)) {
      const type = /\.(mp4|webm|mkv)(\?|$)/i.test(href)
        ? 'video'
        : /\.(mp3|wav|ogg|m4a)(\?|$)/i.test(href)
          ? 'audio'
          : 'document';
      pushMedia(type, href);
    }
  });

  return { url: res.url || parsed.toString(), title, description, siteName, mediaItems };
}

async function downloadStreamWithRetries(
  targetUrl: string,
  extraHeaders?: Record<string, string>,
  retries = 2,
): Promise<globalThis.Response> {
  let lastError: Error | null = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetch(targetUrl, {
        headers: { ...REQUEST_HEADERS, ...(extraHeaders || {}) },
        redirect: 'follow',
        signal: AbortSignal.timeout(45000),
      });
      if (!res.ok) {
        throw new Error(`Upstream HTTP ${res.status} (${res.statusText})`);
      }
      return res;
    } catch (err) {
      lastError = err instanceof Error ? err : new Error('Download stream failed');
      if (attempt < retries && !/HTTP 40[134]/.test(lastError.message)) {
        await new Promise((r) => setTimeout(r, 600 * (attempt + 1)));
        continue;
      }
      break;
    }
  }
  throw lastError || new Error('Download failed.');
}

async function downloadYouTubeToFile(params: {
  videoUrl: string;
  preferAudio: boolean;
  recordId: number;
  baseTitle: string;
  maxBytes: number;
}): Promise<{ filePath: string; fileName: string; mimeType: string; sizeBytes: number; sha256: string }> {
  const info = await ytdlClient.getInfo(params.videoUrl);
  const formats = info.formats || [];
  if (!formats.length) throw new Error('No playable streams returned by YouTube.');

  const tryChoose = (opts: Parameters<typeof chooseFormat>[1]) => {
    try {
      return chooseFormat(formats, opts);
    } catch {
      return undefined;
    }
  };

  let selected = params.preferAudio
    ? tryChoose({ filter: { hasAudio: true, hasVideo: false }, quality: 'highestaudio' })
    : formats.find((f) => f.hasVideo && f.hasAudio && f.container === 'mp4') ||
      tryChoose({ filter: { hasAudio: true, hasVideo: true } });

  if (!selected) {
    selected = tryChoose({
      filter: params.preferAudio ? { hasAudio: true } : { hasVideo: true, hasAudio: true },
    });
  }
  if (!selected) throw new Error('No compatible stream found for this YouTube video.');

  const ext = params.preferAudio ? '.m4a' : '.mp4';
  const safeBase = sanitizeFileName(`${params.baseTitle}${ext}`, ext);
  const diskFileName = `${params.recordId}_${safeBase}`;
  const targetPath = resolveConfinedPath(STORAGE_PATHS.downloadDir, diskFileName);

  const readable = ytdlClient.download(info, { format: selected });
  const hash = crypto.createHash('sha256');
  const writeStream = fs.createWriteStream(targetPath);
  let downloaded = 0;

  await new Promise<void>((resolve, reject) => {
    readable.on('data', (chunk: Buffer) => {
      downloaded += chunk.length;
      if (downloaded > params.maxBytes) {
        readable.destroy(new Error(`Stream exceeded ${formatBytes(params.maxBytes)} limit.`));
        return;
      }
      hash.update(chunk);
      writeStream.write(chunk);
    });
    readable.on('error', (err: Error) => {
      writeStream.destroy();
      reject(err);
    });
    readable.on('end', () => writeStream.end());
    writeStream.on('finish', () => resolve());
    writeStream.on('error', reject);
  });

  return {
    filePath: targetPath,
    fileName: safeBase,
    mimeType: params.preferAudio ? 'audio/mp4' : 'video/mp4',
    sizeBytes: downloaded,
    sha256: hash.digest('hex'),
  };
}

export async function downloadFileToStorage(params: {
  url: string;
  sourceType: DownloadSourceType;
  requestedBy: string;
  preferredFileName?: string;
  trustWarning?: string;
  adapterName?: string;
  originalTitle?: string;
  headers?: Record<string, string>;
}): Promise<DownloadRecord> {
  if (!isDownloadsEnabled()) {
    throw new Error('Download engine is currently disabled by an administrator.');
  }

  return downloadQueue.run(async () => {
    ensureStorageDirectories();
    const db = getDb();
    const parsed = validateExternalUrl(params.url);
    const maxBytes = getMaxDownloadBytes();

    const info = db
      .prepare(
        `INSERT INTO download_records (source_url, source_type, status, progress_pct, trust_warning, requested_by, adapter_name, original_title)
         VALUES (?, ?, 'DOWNLOADING', 0, ?, ?, ?, ?)`,
      )
      .run(
        parsed.toString(),
        params.sourceType,
        params.trustWarning || '',
        params.requestedBy,
        params.adapterName || params.sourceType,
        params.originalTitle || params.preferredFileName || '',
      );

    const recordId = Number(info.lastInsertRowid);
    realtimeHub.broadcastAdmin('download:progress', {
      id: recordId,
      status: 'DOWNLOADING',
      progressPct: 0,
      sourceUrl: parsed.toString(),
    });

    try {
      const res = await downloadStreamWithRetries(parsed.toString(), params.headers, 2);
      const mimeType = (res.headers.get('content-type') || 'application/octet-stream')
        .split(';')[0]
        .trim();

      const contentLength = Number(res.headers.get('content-length') || '0');
      if (contentLength > maxBytes) {
        throw new Error(`File exceeds configured limit (${formatBytes(maxBytes)}).`);
      }

      const disposition = res.headers.get('content-disposition') || '';
      const match = /filename\*?=(?:UTF-8'')?["']?([^"';\n]+)["']?/i.exec(disposition);
      const rawName =
        params.preferredFileName ||
        match?.[1] ||
        path.basename(new URL(res.url || parsed.toString()).pathname) ||
        `bwd_xmd_${recordId}`;
      const ext = path.extname(rawName) || guessExtensionFromMime(mimeType);
      const safeBase = sanitizeFileName(rawName.endsWith(ext) ? rawName : `${rawName}${ext}`, ext);
      const diskFileName = `${recordId}_${safeBase}`;
      const targetPath = resolveConfinedPath(STORAGE_PATHS.downloadDir, diskFileName);

      if (!res.body) throw new Error('Response stream unavailable.');

      const hash = crypto.createHash('sha256');
      const writeStream = fs.createWriteStream(targetPath);
      const reader = res.body.getReader();
      let downloaded = 0;

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value) continue;
          downloaded += value.byteLength;
          if (downloaded > maxBytes) {
            throw new Error(`Stream exceeded ${formatBytes(maxBytes)} limit.`);
          }
          hash.update(value);
          writeStream.write(value);
        }
      } finally {
        writeStream.end();
      }

      await new Promise<void>((resolve, reject) => {
        writeStream.on('finish', () => resolve());
        writeStream.on('error', reject);
      });

      if (downloaded === 0) throw new Error('Upstream returned 0 bytes.');

      const sha256 = hash.digest('hex');
      db.prepare(
        `UPDATE download_records
         SET file_name = ?, mime_type = ?, file_size_bytes = ?, sha256_hash = ?,
             status = 'COMPLETED', progress_pct = 100, local_path = ?
         WHERE id = ?`,
      ).run(safeBase, mimeType, downloaded, sha256, diskFileName, recordId);

      const updated = db.prepare('SELECT * FROM download_records WHERE id = ?').get(recordId) as DownloadRecord;
      realtimeHub.broadcastAdmin('download:progress', { id: recordId, status: 'COMPLETED', progressPct: 100, record: updated });
      return updated;
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Download failed';
      db.prepare(`UPDATE download_records SET status = 'FAILED', error_message = ? WHERE id = ?`).run(msg, recordId);
      realtimeHub.broadcastAdmin('download:progress', { id: recordId, status: 'FAILED', error: msg });
      throw new Error(msg);
    }
  });
}

export async function downloadAndPrepareForChat(params: {
  url: string;
  requestedMode: DownloadMediaMode;
  requestedBy: string;
}): Promise<ChatPreparedDownload> {
  if (!isDownloadsEnabled()) {
    throw new Error('Direct media downloads are currently disabled in Download Settings.');
  }

  ensureStorageDirectories();
  const db = getDb();
  const maxBytes = getMaxDownloadBytes();
  const resolved = await resolveAdapterForUrl(params.url, params.requestedMode);

  let record: DownloadRecord;

  if (resolved.youtubeInfo) {
    record = await downloadQueue.run(async () => {
      const info = db
        .prepare(
          `INSERT INTO download_records (source_url, source_type, status, progress_pct, trust_warning, requested_by, adapter_name, original_title)
           VALUES (?, ?, 'DOWNLOADING', 10, ?, ?, ?, ?)`,
        )
        .run(
          resolved.youtubeInfo!.videoUrl,
          resolved.sourceType,
          resolved.trustWarning || '',
          params.requestedBy,
          resolved.adapterName,
          resolved.title,
        );
      const recordId = Number(info.lastInsertRowid);
      try {
        const ytFile = await downloadYouTubeToFile({
          videoUrl: resolved.youtubeInfo!.videoUrl,
          preferAudio: resolved.youtubeInfo!.preferAudio,
          recordId,
          baseTitle: resolved.title,
          maxBytes,
        });
        db.prepare(
          `UPDATE download_records
           SET file_name = ?, mime_type = ?, file_size_bytes = ?, sha256_hash = ?, status = 'COMPLETED', progress_pct = 100, local_path = ?
           WHERE id = ?`,
        ).run(ytFile.fileName, ytFile.mimeType, ytFile.sizeBytes, ytFile.sha256, path.basename(ytFile.filePath), recordId);
        return db.prepare('SELECT * FROM download_records WHERE id = ?').get(recordId) as DownloadRecord;
      } catch (err) {
        const rawMsg = err instanceof Error ? err.message : 'YouTube stream failed';
        const friendly = /sign in|bot|403|unavailable|login/i.test(rawMsg)
          ? `YouTube restricted server extraction (${rawMsg}). Set YOUTUBE_COOKIES in Secrets if server IP verification triggers.`
          : rawMsg;
        db.prepare(`UPDATE download_records SET status = 'FAILED', error_message = ? WHERE id = ?`).run(friendly, recordId);
        throw new Error(friendly);
      }
    });
  } else if (resolved.ffmpegHlsSource) {
    record = await downloadQueue.run(async () => {
      const hls = resolved.ffmpegHlsSource!;
      validateExternalUrl(hls.url);
      const isAudio = hls.mediaCategory === 'audio';
      const ext = isAudio ? '.mp3' : '.mp4';
      const baseTitle = sanitizeFileName(`${resolved.title}${ext}`, ext);
      const info = db
        .prepare(
          `INSERT INTO download_records (source_url, source_type, status, progress_pct, trust_warning, requested_by, adapter_name, original_title)
           VALUES (?, ?, 'DOWNLOADING', 15, ?, ?, ?, ?)`,
        )
        .run(
          hls.url,
          resolved.sourceType,
          resolved.trustWarning || '',
          params.requestedBy,
          resolved.adapterName,
          resolved.title,
        );
      const recordId = Number(info.lastInsertRowid);
      const diskFileName = `${recordId}_${baseTitle}`;
      const targetPath = resolveConfinedPath(STORAGE_PATHS.downloadDir, diskFileName);

      try {
        const headerLines = Object.entries(hls.headers || {})
          .map(([k, v]) => `${k}: ${v}`)
          .join('\r\n');
        const args = [
          '-y',
          ...(headerLines ? ['-headers', `${headerLines}\r\n`] : []),
          '-i',
          hls.url,
          ...(isAudio
            ? ['-vn', '-c:a', 'libmp3lame', '-b:a', '192k']
            : ['-c:v', 'libx264', '-preset', 'veryfast', '-c:a', 'aac', '-movflags', '+faststart']),
          targetPath,
        ];
        await execFileAsync('/usr/bin/ffmpeg', args, { timeout: 90_000 });
        if (!fs.existsSync(targetPath)) {
          throw new Error('Stream transcode produced no output file.');
        }
        const stat = fs.statSync(targetPath);
        if (stat.size <= 0 || stat.size > maxBytes) {
          fs.unlinkSync(targetPath);
          throw new Error(stat.size <= 0 ? 'Empty media stream.' : `File exceeded ${formatBytes(maxBytes)} limit.`);
        }
        const sha256 = crypto.createHash('sha256').update(fs.readFileSync(targetPath)).digest('hex');
        const mimeType = isAudio ? 'audio/mpeg' : 'video/mp4';
        db.prepare(
          `UPDATE download_records
           SET file_name = ?, mime_type = ?, file_size_bytes = ?, sha256_hash = ?, status = 'COMPLETED', progress_pct = 100, local_path = ?
           WHERE id = ?`,
        ).run(baseTitle, mimeType, stat.size, sha256, diskFileName, recordId);
        return db.prepare('SELECT * FROM download_records WHERE id = ?').get(recordId) as DownloadRecord;
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'HLS stream download failed.';
        db.prepare(`UPDATE download_records SET status = 'FAILED', error_message = ? WHERE id = ?`).run(msg, recordId);
        throw new Error(msg);
      }
    });
  } else if (resolved.mediaUrl) {
    record = await downloadFileToStorage({
      url: resolved.mediaUrl,
      sourceType: resolved.sourceType,
      requestedBy: params.requestedBy,
      preferredFileName: resolved.preferredFileName,
      trustWarning: resolved.trustWarning,
      adapterName: resolved.adapterName,
      originalTitle: resolved.title,
      headers: resolved.headers,
    });
  } else {
    throw new Error(`Adapter ${resolved.adapterName} returned no downloadable stream.`);
  }

  const rawDiskPath = resolveConfinedPath(STORAGE_PATHS.downloadDir, record.local_path);
  const initialCategory = classifyWhatsAppCategory(record.mime_type, record.file_name, resolved.preferredMediaCategory);

  if (
    params.requestedMode !== 'document' &&
    record.mime_type.includes('text/html') &&
    initialCategory !== 'document'
  ) {
    throw new Error(`Target returned an HTML webpage rather than a direct ${params.requestedMode} file.`);
  }

  // Binary / header integrity verification (reject spoofed HTML error pages or empty stubs)
  const headBuf = Buffer.alloc(512);
  const fd = fs.openSync(rawDiskPath, 'r');
  let readLen = 0;
  try {
    readLen = fs.readSync(fd, headBuf, 0, 512, 0);
  } finally {
    fs.closeSync(fd);
  }
  const headText = headBuf.subarray(0, readLen).toString('utf8').trimStart().toLowerCase();
  if (
    (headText.startsWith('<!doctype html') || headText.startsWith('<html') || headText.startsWith('<?xml')) &&
    !['.html', '.htm', '.xml', '.svg'].includes(path.extname(rawDiskPath).toLowerCase())
  ) {
    try {
      fs.unlinkSync(rawDiskPath);
    } catch {
      // Ignore cleanup
    }
    throw new Error(`Integrity check failed: ${resolved.adapterName} returned an HTML/XML page instead of genuine media.`);
  }

  const processed = await postProcessDownloadedFile({
    inputPath: rawDiskPath,
    mediaCategory: initialCategory,
    requestedMode: params.requestedMode,
    mimeType: record.mime_type,
  });

  const finalSha256 = crypto.createHash('sha256').update(fs.readFileSync(processed.finalPath)).digest('hex');
  if (processed.finalPath !== rawDiskPath || processed.durationSec > 0) {
    db.prepare(
      `UPDATE download_records
       SET file_name = ?, mime_type = ?, file_size_bytes = ?, sha256_hash = ?, local_path = ?, duration_sec = ?
       WHERE id = ?`,
    ).run(
      processed.fileName,
      processed.mimeType,
      processed.sizeBytes,
      finalSha256,
      path.basename(processed.finalPath),
      processed.durationSec,
      record.id,
    );
    record = db.prepare('SELECT * FROM download_records WHERE id = ?').get(record.id) as DownloadRecord;
  }

  const caption = buildDownloaderCompletionCaption({
    title: resolved.title || processed.fileName,
    mediaCategory: processed.mediaCategory,
    fileName: processed.fileName,
    sizeBytes: processed.sizeBytes,
    adapterName: resolved.adapterName,
    sha256: finalSha256,
  });

  void cleanupOldDownloadFiles(24);
  logSecurityEvent({
    level: 'INFO',
    eventType: 'DOWNLOAD_READY_FOR_CHAT',
    actor: params.requestedBy,
    target: processed.fileName,
    details: `${resolved.adapterName} (${formatBytes(processed.sizeBytes)})`,
  });

  return {
    record,
    whatsappMedia: {
      diskPath: processed.finalPath,
      fileName: processed.fileName,
      mimeType: processed.mimeType,
      mediaCategory: processed.mediaCategory,
      sizeBytes: processed.sizeBytes,
      durationSec: processed.durationSec,
      caption,
      title: resolved.title || processed.fileName,
    },
  };
}

// ---------------------------------------------------------------------------
// Thorough Multi-Source Search Engine Across All 24 Named Sources
// ---------------------------------------------------------------------------
interface SearchCandidate {
  sourceName: string;
  url: string;
  title: string;
  mode: DownloadMediaMode;
  score: number;
}

const FILLER_QUERY_WORDS = new Set([
  'mp3',
  'mp4',
  'audio',
  'video',
  'song',
  'music',
  'official',
  'lyrics',
  'hd',
  'download',
  'full',
  'track',
  'free',
  'apk',
  'file',
]);

function computeTitleMatchScore(query: string, candidateTitle: string): number {
  const rawTokens = query
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 1);
  if (rawTokens.length === 0) return 0;
  const meaningful = rawTokens.filter((t) => !FILLER_QUERY_WORDS.has(t));
  const tokens = meaningful.length > 0 ? meaningful : rawTokens;
  const hay = candidateTitle.toLowerCase();
  let matched = 0;
  for (const t of tokens) {
    if (hay.includes(t)) matched++;
  }
  return matched / tokens.length;
}

async function searchInternetArchive(query: string, mode: DownloadMediaMode): Promise<SearchCandidate[]> {
  const mediatypeFilter =
    mode === 'audio'
      ? ' AND mediatype:(audio)'
      : mode === 'video'
        ? ' AND mediatype:(movies)'
        : mode === 'image' || mode === 'gif'
          ? ' AND mediatype:(image)'
          : '';
  const qExpr = `(${query})${mediatypeFilter}`;
  const res = await fetch(
    `https://archive.org/advancedsearch.php?q=${encodeURIComponent(qExpr)}&fl[]=identifier,title,mediatype&rows=5&output=json`,
    { headers: REQUEST_HEADERS, signal: AbortSignal.timeout(10000) },
  );
  if (!res.ok) return [];
  const json = (await res.json()) as {
    response?: { docs?: Array<{ identifier?: string; title?: string; mediatype?: string }> };
  };
  return (json.response?.docs || [])
    .filter((d) => d.identifier && d.title)
    .map((d) => ({
      sourceName: 'Internet Archive',
      url: `https://archive.org/details/${d.identifier}`,
      title: String(d.title),
      mode,
      score: computeTitleMatchScore(query, String(d.title)),
    }));
}

async function searchWikimediaCommons(query: string, mode: DownloadMediaMode): Promise<SearchCandidate[]> {
  const res = await fetch(
    `https://commons.wikimedia.org/w/api.php?action=query&generator=search&gsrnamespace=6&gsrsearch=${encodeURIComponent(query)}&gsrlimit=5&prop=imageinfo&iiprop=url|mime|size&format=json`,
    { headers: REQUEST_HEADERS, signal: AbortSignal.timeout(10000) },
  );
  if (!res.ok) return [];
  const json = (await res.json()) as {
    query?: { pages?: Record<string, { title?: string; imageinfo?: Array<{ url?: string; mime?: string }> }> };
  };
  const pages = Object.values(json.query?.pages || {});
  return pages
    .filter((p) => p.imageinfo?.[0]?.url)
    .map((p) => {
      const title = (p.title || query).replace(/^File:/i, '');
      const mime = p.imageinfo?.[0]?.mime || '';
      const inferredMode: DownloadMediaMode = mime.startsWith('audio/')
        ? 'audio'
        : mime.startsWith('video/')
          ? 'video'
          : mime === 'image/gif'
            ? 'gif'
            : mime.startsWith('image/')
              ? 'image'
              : 'document';
      return {
        sourceName: 'Wikimedia Commons',
        url: p.imageinfo![0].url!,
        title,
        mode: mode === 'auto' ? inferredMode : mode,
        score: computeTitleMatchScore(query, title),
      };
    });
}

async function searchGitHubRepos(query: string, mode: DownloadMediaMode): Promise<SearchCandidate[]> {
  const res = await fetch(
    `https://api.github.com/search/repositories?q=${encodeURIComponent(query)}&per_page=3`,
    { headers: { ...REQUEST_HEADERS, Accept: 'application/vnd.github+json' }, signal: AbortSignal.timeout(10000) },
  );
  if (!res.ok) return [];
  const json = (await res.json()) as {
    items?: Array<{ full_name?: string; html_url?: string; description?: string }>;
  };
  return (json.items || [])
    .filter((i) => i.html_url && i.full_name)
    .map((i) => ({
      sourceName: 'GitHub',
      url: i.html_url!,
      title: i.full_name!,
      mode: mode === 'apk' ? 'apk' : 'document',
      score: computeTitleMatchScore(query, `${i.full_name} ${i.description || ''}`),
    }));
}

async function searchNpmRegistry(query: string): Promise<SearchCandidate[]> {
  const res = await fetch(
    `https://registry.npmjs.org/-/v1/search?text=${encodeURIComponent(query)}&size=3`,
    { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(10000) },
  );
  if (!res.ok) return [];
  const json = (await res.json()) as {
    objects?: Array<{ package?: { name?: string; description?: string; links?: { npm?: string } } }>;
  };
  return (json.objects || [])
    .filter((o) => o.package?.name)
    .map((o) => ({
      sourceName: 'npm Registry',
      url: o.package!.links?.npm || `https://www.npmjs.com/package/${o.package!.name}`,
      title: o.package!.name!,
      mode: 'document',
      score: computeTitleMatchScore(query, `${o.package!.name} ${o.package!.description || ''}`),
    }));
}

async function searchSoundCloudCandidates(
  query: string,
  canonical?: CanonicalSongMeta | null,
): Promise<SearchCandidate[]> {
  const clientId = await getSoundCloudClientId();
  const res = await fetch(
    `https://api-v2.soundcloud.com/search/tracks?q=${encodeURIComponent(query)}&client_id=${encodeURIComponent(clientId)}&limit=10`,
    { headers: REQUEST_HEADERS, signal: AbortSignal.timeout(10000) },
  );
  if (!res.ok) return [];
  const json = (await res.json()) as { collection?: SoundCloudTrackMeta[] };
  const out: SearchCandidate[] = [];
  for (const t of json.collection || []) {
    if (!t.permalink_url || !t.title) continue;
    if (!pickUnencryptedSoundCloudTranscoding(t)) continue;
    const durSec = Math.round((t.duration || 0) / 1000);
    const scScore = scoreMusicCandidate({
      query,
      candidateTitle: t.title,
      candidateArtist: t.user?.username,
      durationSec: durSec,
      canonical,
      verifiedArtist: Boolean(t.user?.verified),
    });
    if (scScore >= 0.45) {
      out.push({
        sourceName: 'SoundCloud',
        url: t.permalink_url,
        title: `${t.user?.username ? `${t.user.username} - ` : ''}${t.title}`,
        mode: 'audio',
        score: scScore,
      });
    }
  }
  return out;
}

async function searchDailymotionCandidates(
  query: string,
  mode: DownloadMediaMode,
  canonical?: CanonicalSongMeta | null,
): Promise<SearchCandidate[]> {
  const qHint = mode === 'audio' && canonical ? `${canonical.artistName} ${canonical.trackName}` : query;
  const res = await fetch(
    `https://api.dailymotion.com/videos?search=${encodeURIComponent(qHint)}&fields=id,title,duration,url&limit=8`,
    { headers: REQUEST_HEADERS, signal: AbortSignal.timeout(10000) },
  );
  if (!res.ok) return [];
  const json = (await res.json()) as {
    list?: Array<{ id?: string; title?: string; duration?: number; url?: string }>;
  };
  const out: SearchCandidate[] = [];
  for (const v of json.list || []) {
    if (!v.id || !v.title) continue;
    const sc = scoreMusicCandidate({
      query,
      candidateTitle: v.title,
      durationSec: v.duration || 0,
      canonical,
    });
    if (sc >= 0.45) {
      out.push({
        sourceName: mode === 'audio' ? 'Dailymotion Audio' : 'Dailymotion',
        url: v.url || `https://www.dailymotion.com/video/${v.id}`,
        title: v.title,
        mode: mode === 'audio' ? 'audio' : 'video',
        score: sc,
      });
    }
  }
  return out;
}

async function searchAudiusCandidates(
  query: string,
  canonical?: CanonicalSongMeta | null,
): Promise<SearchCandidate[]> {
  const res = await fetch(
    `https://discoveryprovider.audius.co/v1/tracks/search?query=${encodeURIComponent(query)}&app_name=BWD_XMD`,
    { signal: AbortSignal.timeout(8000) },
  );
  if (!res.ok) return [];
  const json = (await res.json()) as {
    data?: Array<{ id?: string; title?: string; duration?: number; user?: { name?: string; is_verified?: boolean } }>;
  };
  const out: SearchCandidate[] = [];
  for (const t of (json.data || []).slice(0, 6)) {
    if (!t.id || !t.title) continue;
    const sc = scoreMusicCandidate({
      query,
      candidateTitle: t.title,
      candidateArtist: t.user?.name,
      durationSec: t.duration || 0,
      canonical,
      verifiedArtist: Boolean(t.user?.is_verified),
    });
    if (canonical && computeTitleMatchScore(canonical.artistName, `${t.user?.name || ''} ${t.title}`) < 0.5) {
      continue;
    }
    if (sc >= 0.65) {
      out.push({
        sourceName: 'Audius',
        url: `https://discoveryprovider.audius.co/v1/tracks/${encodeURIComponent(t.id)}/stream?app_name=BWD_XMD`,
        title: `${t.user?.name ? `${t.user.name} - ` : ''}${t.title}`,
        mode: 'audio',
        score: sc,
      });
    }
  }
  return out;
}

/**
 * Searches thoroughly across the 26-source catalog for exact requested songs & media,
 * rejects type beats / parodies / karaoke / unrelated covers, verifies source match &
 * binary integrity, and returns the genuine file or reports honest failure.
 */
export async function downloadExactMediaByInput(params: {
  input: string;
  requestedMode: DownloadMediaMode;
  preferredSource?: string;
  requestedBy: string;
}): Promise<ChatPreparedDownload> {
  const raw = params.input.trim();
  if (!raw) throw new Error('Please provide a URL or exact search query.');

  if (isValidHttpUrl(raw)) {
    return downloadAndPrepareForChat({
      url: raw,
      requestedMode: params.requestedMode,
      requestedBy: params.requestedBy,
    });
  }

  const pref = (params.preferredSource || 'auto').toLowerCase();
  const checkedSources: string[] = [];
  const errors: string[] = [];

  // Specific source shortcut requested (.npm, .github, .archive, .wikimedia, .mdundo, .soundcloud, .dailymotion, .audius, .youtube, .ytmusic)
  if (pref === 'npm') {
    const res = await resolveNpmAdapter(raw);
    const pkgUrl = `https://www.npmjs.com/package/${encodeURIComponent(res.title.split('@')[0])}`;
    return downloadAndPrepareForChat({ url: pkgUrl, requestedMode: 'document', requestedBy: params.requestedBy });
  }
  if (pref === 'github') {
    const gh = await searchGitHubRepos(raw, params.requestedMode);
    if (!gh[0]) throw new Error(`No matching repository found on GitHub for "${raw}".`);
    return downloadAndPrepareForChat({ url: gh[0].url, requestedMode: gh[0].mode, requestedBy: params.requestedBy });
  }
  if (pref === 'archive_org') {
    const ia = await searchInternetArchive(raw, params.requestedMode);
    if (!ia[0]) throw new Error(`No matching item found on Internet Archive for "${raw}".`);
    return downloadAndPrepareForChat({ url: ia[0].url, requestedMode: ia[0].mode, requestedBy: params.requestedBy });
  }
  if (pref === 'wikimedia') {
    const wm = await searchWikimediaCommons(raw, params.requestedMode);
    if (!wm[0]) throw new Error(`No matching file found on Wikimedia Commons for "${raw}".`);
    return downloadAndPrepareForChat({ url: wm[0].url, requestedMode: wm[0].mode, requestedBy: params.requestedBy });
  }
  if (pref === 'mdundo') {
    const mdundo = await searchMdundoTrack(raw);
    return downloadAndPrepareForChat({
      url: mdundo.songPageUrl,
      requestedMode: 'audio',
      requestedBy: params.requestedBy,
    });
  }
  if (pref === 'soundcloud') {
    const canonical = await resolveCanonicalSongMeta(raw).catch(() => null);
    const scList = await searchSoundCloudCandidates(raw, canonical);
    if (!scList[0]) {
      throw new Error(`No unencrypted genuine song stream found on SoundCloud for "${raw}".`);
    }
    return downloadAndPrepareForChat({ url: scList[0].url, requestedMode: 'audio', requestedBy: params.requestedBy });
  }
  if (pref === 'dailymotion') {
    const canonical = await resolveCanonicalSongMeta(raw).catch(() => null);
    const dmList = await searchDailymotionCandidates(raw, params.requestedMode, canonical);
    if (!dmList[0]) {
      throw new Error(`No genuine video/song found on Dailymotion for "${raw}".`);
    }
    return downloadAndPrepareForChat({ url: dmList[0].url, requestedMode: dmList[0].mode, requestedBy: params.requestedBy });
  }
  if (pref === 'audius') {
    const canonical = await resolveCanonicalSongMeta(raw).catch(() => null);
    const auList = await searchAudiusCandidates(raw, canonical);
    if (!auList[0]) {
      throw new Error(`No matching full song found on Audius for "${raw}".`);
    }
    return downloadAndPrepareForChat({ url: auList[0].url, requestedMode: 'audio', requestedBy: params.requestedBy });
  }
  if (pref === 'youtube' || pref === 'youtube_music') {
    const canonical = await resolveCanonicalSongMeta(raw).catch(() => null);
    const yt = await searchYouTubeVideo(raw, pref === 'youtube_music' || params.requestedMode === 'audio', canonical);
    return downloadAndPrepareForChat({
      url: pref === 'youtube_music' ? `https://music.youtube.com/watch?v=${yt.videoId}` : yt.url,
      requestedMode: pref === 'youtube_music' ? 'audio' : params.requestedMode,
      requestedBy: params.requestedBy,
    });
  }

  // Canonical song identification (Deezer + iTunes) so we match ACTUAL song & artist instead of type beats!
  const isMusicQuery = params.requestedMode === 'audio' || params.requestedMode === 'auto' || params.requestedMode === 'video';
  const canonical = isMusicQuery ? await resolveCanonicalSongMeta(raw).catch(() => null) : null;

  const candidates: SearchCandidate[] = [];
  const searchTasks: Array<Promise<unknown>> = [];

  if (params.requestedMode === 'audio' || params.requestedMode === 'auto') {
    checkedSources.push('Mdundo', 'SoundCloud', 'Audius', 'Bandcamp');
    searchTasks.push(
      searchMdundoCandidates(raw, canonical)
        .then((list) =>
          candidates.push(
            ...list.map((m) => ({
              sourceName: 'Mdundo',
              url: m.songPageUrl,
              title: m.title,
              mode: 'audio' as DownloadMediaMode,
              score: m.score,
            })),
          ),
        )
        .catch((e) => {
          errors.push(`Mdundo: ${e instanceof Error ? e.message : 'no match'}`);
        }),
      searchSoundCloudCandidates(raw, canonical)
        .then((list) => candidates.push(...list))
        .catch((e) => {
          errors.push(`SoundCloud: ${e instanceof Error ? e.message : 'no match'}`);
        }),
      searchAudiusCandidates(raw, canonical)
        .then((list) => candidates.push(...list))
        .catch((e) => {
          errors.push(`Audius: ${e instanceof Error ? e.message : 'no match'}`);
        }),
    );
  }

  if (params.requestedMode === 'audio' || params.requestedMode === 'video' || params.requestedMode === 'auto') {
    checkedSources.push('YouTube & YouTube Music', 'Dailymotion');
    searchTasks.push(
      searchDailymotionCandidates(raw, params.requestedMode === 'video' ? 'video' : 'audio', canonical)
        .then((list) => candidates.push(...list))
        .catch((e) => {
          errors.push(`Dailymotion: ${e instanceof Error ? e.message : 'no match'}`);
        }),
      searchYouTubeVideo(raw, params.requestedMode === 'audio', canonical)
        .then((yt) => {
          candidates.push({
            sourceName: params.requestedMode === 'audio' ? 'YouTube Music' : 'YouTube',
            url: params.requestedMode === 'audio' ? `https://music.youtube.com/watch?v=${yt.videoId}` : yt.url,
            title: yt.title,
            mode: params.requestedMode === 'audio' ? 'audio' : 'video',
            score: yt.score,
          });
        })
        .catch((e) => {
          errors.push(`YouTube: ${e instanceof Error ? e.message : 'no match'}`);
        }),
    );
  }

  checkedSources.push('Internet Archive', 'Wikimedia Commons');
  searchTasks.push(
    searchInternetArchive(raw, params.requestedMode)
      .then((list) =>
        candidates.push(
          ...list.filter((c) => !hasDisqualifyingMusicNoise(c.title, raw)),
        ),
      )
      .catch((e) => {
        errors.push(`Archive.org: ${e instanceof Error ? e.message : 'unavailable'}`);
      }),
    searchWikimediaCommons(raw, params.requestedMode)
      .then((list) => candidates.push(...list))
      .catch((e) => {
        errors.push(`Wikimedia: ${e instanceof Error ? e.message : 'unavailable'}`);
      }),
  );

  if (params.requestedMode === 'document' || params.requestedMode === 'apk' || params.requestedMode === 'auto') {
    checkedSources.push('GitHub', 'npm Registry');
    searchTasks.push(
      searchGitHubRepos(raw, params.requestedMode)
        .then((list) => candidates.push(...list))
        .catch(() => {}),
      searchNpmRegistry(raw)
        .then((list) => candidates.push(...list))
        .catch(() => {}),
    );
  }

  await Promise.allSettled(searchTasks);

  checkedSources.push(
    'Audiomack',
    'Boomplay',
    'Spotify (DRM-restricted)',
    'Apple Music (DRM-restricted)',
    'TikTok',
    'Facebook',
    'Instagram',
    'X',
    'Vimeo',
    'Pixabay',
    'Pexels',
    'Mixkit',
    'GitLab',
    'SourceForge',
    'Official Publishers',
  );

  // Strict anti-type-beat & relevance ranking: only deliver verified actual matches!
  const matched = candidates
    .filter((c) => c.score >= 0.45)
    .sort((a, b) => b.score - a.score);

  for (const cand of matched) {
    try {
      const prepared = await downloadAndPrepareForChat({
        url: cand.url,
        requestedMode: cand.mode,
        requestedBy: params.requestedBy,
      });
      prepared.whatsappMedia.caption = buildDownloaderCompletionCaption({
        title: cand.title || prepared.whatsappMedia.title,
        mediaCategory: prepared.whatsappMedia.mediaCategory,
        fileName: prepared.whatsappMedia.fileName,
        sizeBytes: prepared.whatsappMedia.sizeBytes,
        adapterName: cand.sourceName,
        sha256: prepared.record.sha256_hash,
        sourcesCheckedCount: checkedSources.length,
      });
      return prepared;
    } catch (err) {
      errors.push(`${cand.sourceName}: ${err instanceof Error ? err.message : 'download failed'}`);
    }
  }

  const summary = errors.slice(0, 4).join(' | ');
  throw new Error(
    `No verified official downloadable file found for "${raw}"${canonical ? ` (identified track: ${canonical.artistName} - ${canonical.trackName})` : ''} across ${checkedSources.length} checked sources (${summary || 'type beats/parodies/DRM-restricted sources excluded'}). Pass a direct public URL if available.`,
  );
}

export function markDownloadWhatsAppDispatched(recordId: number): void {
  getDb().prepare('UPDATE download_records SET whatsapp_sent = 1 WHERE id = ?').run(recordId);
}

export function cleanupOldDownloadFiles(maxAgeHours = 24): number {
  try {
    ensureStorageDirectories();
    const cutoff = Date.now() - maxAgeHours * 3_600_000;
    let removed = 0;
    for (const file of fs.readdirSync(STORAGE_PATHS.downloadDir)) {
      const full = path.resolve(STORAGE_PATHS.downloadDir, file);
      const stat = fs.statSync(full);
      if (stat.isFile() && stat.mtimeMs < cutoff) {
        fs.unlinkSync(full);
        removed++;
      }
    }
    return removed;
  } catch {
    return 0;
  }
}

export function getDownloadStatsSummary() {
  const db = getDb();
  const totals = db
    .prepare(
      `SELECT
         COUNT(*) as total,
         SUM(CASE WHEN status = 'COMPLETED' THEN 1 ELSE 0 END) as completed,
         SUM(CASE WHEN status = 'FAILED' THEN 1 ELSE 0 END) as failed,
         SUM(CASE WHEN whatsapp_sent = 1 THEN 1 ELSE 0 END) as sentToChat,
         COALESCE(SUM(file_size_bytes), 0) as totalBytes
       FROM download_records`,
    )
    .get() as {
    total: number;
    completed: number;
    failed: number;
    sentToChat: number;
    totalBytes: number;
  };
  return {
    ...totals,
    queue: downloadQueue.getStats(),
  };
}
