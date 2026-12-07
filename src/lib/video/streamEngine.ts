import Hls from 'hls.js';
import type * as dashjs from 'dashjs';
import {canPlayCodecMime} from './playbackPerf';

export type StreamFormat =
  | 'hls'
  | 'dash'
  | 'mp4'
  | 'webm'
  | 'mkv'
  | 'blob'
  | 'unknown';

export type PlaybackEngineKind =
  | 'native-hls'
  | 'hlsjs'
  | 'dashjs'
  | 'native-html5';

export type TransportKind = 'direct' | 'proxy' | 'hw' | 'sw';

export interface StreamInspection {
  rawUrl: string;
  format: StreamFormat;
  isHls: boolean;
  isDash: boolean;
  isMkv: boolean;
  isLocalBlob: boolean;
  isRelativeApi: boolean;
  isHttpUrl: boolean;
  hasCustomHeaders: boolean;
  requiresHeaderProxy: boolean;
  nativeHlsSupported: boolean;
  hlsJsSupported: boolean;
  preferredEngine: PlaybackEngineKind;
}

export interface TimelineRange {
  start: number;
  end: number;
  duration: number;
  isLive: boolean;
  isSeekable: boolean;
}

export function isNativeHlsSupported(): boolean {
  return (
    canPlayCodecMime('application/vnd.apple.mpegurl') ||
    canPlayCodecMime('application/x-mpegURL')
  );
}

export function hasNonEmptyHeaders(headers?: Record<string, string>): boolean {
  if (!headers || typeof headers !== 'object') return false;
  for (const [, val] of Object.entries(headers)) {
    if (val !== undefined && val !== null && String(val).trim() !== '') {
      return true;
    }
  }
  return false;
}

export function detectStreamFormat(rawUrl: string, explicitType?: string): StreamFormat {
  const url = (rawUrl || '').trim();
  const lowerUrl = url.toLowerCase();
  const lowerType = (explicitType || '').trim().toLowerCase();

  if (lowerUrl.startsWith('blob:')) return 'blob';

  const cleanPath = lowerUrl.split('?')[0].split('#')[0];

  if (
    lowerType === 'm3u8' ||
    lowerType === 'hls' ||
    cleanPath.endsWith('.m3u8') ||
    lowerUrl.includes('.m3u8')
  ) {
    return 'hls';
  }
  if (
    lowerType === 'mpd' ||
    lowerType === 'dash' ||
    cleanPath.endsWith('.mpd') ||
    lowerUrl.includes('.mpd')
  ) {
    return 'dash';
  }
  if (
    lowerType === 'mkv' ||
    lowerType === 'matroska' ||
    cleanPath.endsWith('.mkv') ||
    lowerUrl.includes('.mkv')
  ) {
    return 'mkv';
  }
  if (
    lowerType === 'webm' ||
    cleanPath.endsWith('.webm') ||
    lowerUrl.includes('.webm')
  ) {
    return 'webm';
  }
  if (
    lowerType === 'mp4' ||
    lowerType === 'm4v' ||
    cleanPath.endsWith('.mp4') ||
    cleanPath.endsWith('.m4v') ||
    lowerUrl.includes('.mp4')
  ) {
    return 'mp4';
  }
  return 'unknown';
}

export function isAppleSafariBrowser(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  const isWebKit = /AppleWebKit/i.test(ua);
  const isSafari = /Safari/i.test(ua);
  const isOtherBrowser = /Chrome|Chromium|CriOS|FxiOS|Edg|EdgiOS|OPR|Android/i.test(ua);
  return isWebKit && isSafari && !isOtherBrowser;
}

export function selectPlaybackEngine(params: {
  isHls: boolean;
  isDash: boolean;
  useProxyTransport: boolean;
  nativeHlsSupported?: boolean;
  hlsJsSupported?: boolean;
}): PlaybackEngineKind {
  const nativeHls = params.nativeHlsSupported ?? isNativeHlsSupported();
  const hlsJs = params.hlsJsSupported ?? Hls.isSupported();

  if (params.isDash) {
    return 'dashjs';
  }
  if (params.isHls) {
    // Use native HLS on iOS/WebKit without MSE, or on Apple Safari when playing directly.
    // On Chromium/Firefox/Edge with MSE, prefer hls.js so ABR levels, multi-audio tracks,
    // Live DVR seekable windows, and CORS/network error fallback work reliably.
    if (!hlsJs && nativeHls) {
      return 'native-hls';
    }
    if (isAppleSafariBrowser() && nativeHls && !params.useProxyTransport) {
      return 'native-hls';
    }
    if (hlsJs) {
      return 'hlsjs';
    }
    if (nativeHls) {
      return 'native-hls';
    }
  }
  return 'native-html5';
}

export function inspectStreamSource(params: {
  url?: string;
  type?: string;
  headers?: Record<string, string>;
  forceProxy?: boolean;
}): StreamInspection {
  const rawUrl = (params.url || '').trim();
  const format = detectStreamFormat(rawUrl, params.type);
  const isLocalBlob = rawUrl.startsWith('blob:');
  const isRelativeApi = rawUrl.startsWith('/api/');
  const isHttpUrl = /^https?:\/\//i.test(rawUrl);
  const isHls = format === 'hls';
  const isDash = format === 'dash';
  const isMkv = format === 'mkv';
  const hasCustomHeaders = hasNonEmptyHeaders(params.headers);
  const requiresHeaderProxy = isHttpUrl && hasCustomHeaders;
  const nativeHlsSupported = isNativeHlsSupported();
  const hlsJsSupported = Hls.isSupported();
  const useProxyTransport = Boolean(params.forceProxy || requiresHeaderProxy);
  const preferredEngine = selectPlaybackEngine({
    isHls,
    isDash,
    useProxyTransport,
    nativeHlsSupported,
    hlsJsSupported,
  });

  return {
    rawUrl,
    format,
    isHls,
    isDash,
    isMkv,
    isLocalBlob,
    isRelativeApi,
    isHttpUrl,
    hasCustomHeaders,
    requiresHeaderProxy,
    nativeHlsSupported,
    hlsJsSupported,
    preferredEngine,
  };
}

/**
 * Direct-First Transport Planner (Vega Android behavior parity):
 * Always play the original resolved stream URL directly in the browser unless:
 *  1) Custom headers/cookies must be injected by a proxy (browsers forbid setting Referer/Cookie/UA on <video>), AND
 *  2) A proxy endpoint is actually available.
 * Never eagerly force FFmpeg remux/transcode before the browser gets a chance to decode natively.
 */
export function chooseInitialTransport(params: {
  inspection: StreamInspection;
  hasProxyAvailable: boolean;
}): TransportKind {
  const {inspection, hasProxyAvailable} = params;
  if (
    !inspection.rawUrl ||
    inspection.isLocalBlob ||
    inspection.isRelativeApi
  ) {
    return 'direct';
  }
  if (inspection.requiresHeaderProxy && hasProxyAvailable) {
    return 'proxy';
  }
  return 'direct';
}

export function buildProxyStreamUrl(
  rawUrl: string,
  proxyBase: string,
  encodedHeaders?: string,
): string {
  const trimmed = (rawUrl || '').trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('blob:') || trimmed.startsWith('/api/')) {
    return trimmed;
  }
  const params = new URLSearchParams({url: trimmed});
  if (encodedHeaders) {
    params.set('headers', encodedHeaders);
  }
  return `${proxyBase}/api/stream-proxy?${params.toString()}`;
}

export function buildTranscodeStreamUrl(options: {
  rawUrl: string;
  transcodeBase: string;
  startSec: number;
  audioTrackId: number;
  mode: 'hw' | 'sw';
  nonce: number;
  allowHevc: boolean;
  encodedHeaders?: string;
}): string {
  const params = new URLSearchParams({
    url: options.rawUrl.trim(),
    start: String(Math.max(0, Math.floor(options.startSec))),
    audio: String(Math.max(0, options.audioTrackId)),
    mode: options.mode === 'sw' ? 'sw' : 'auto',
    v: String(options.nonce),
  });
  if (options.mode !== 'sw' && options.allowHevc) {
    params.set('allowHevc', '1');
  }
  if (options.encodedHeaders) {
    params.set('headers', options.encodedHeaders);
  }
  return `${options.transcodeBase}/api/transcode-stream?${params.toString()}`;
}

export function getSeekableTimelineRange(
  video: HTMLVideoElement | null,
  options: {
    probedDuration?: number;
    hls?: Hls | null;
    dash?: dashjs.MediaPlayerClass | null;
    isTranscode?: boolean;
  } = {},
): TimelineRange {
  const probedDur =
    options.probedDuration && Number.isFinite(options.probedDuration) && options.probedDuration > 0
      ? options.probedDuration
      : 0;

  if (!video) {
    return {
      start: 0,
      end: probedDur,
      duration: probedDur,
      isLive: false,
      isSeekable: probedDur > 0,
    };
  }

  let isLive = false;
  if (video.duration === Infinity) {
    isLive = true;
  }
  if (options.hls) {
    try {
      const level = options.hls.levels?.[options.hls.currentLevel];
      if (level?.details?.live) {
        isLive = true;
      }
    } catch {
      // Ignore HLS internals access errors
    }
  }
  if (options.dash) {
    try {
      if (typeof options.dash.isDynamic === 'function' && options.dash.isDynamic()) {
        isLive = true;
      }
    } catch {
      // Ignore DASH internals access errors
    }
  }

  let seekStart = 0;
  let seekEnd = 0;
  let hasSeekable = false;
  try {
    if (video.seekable && video.seekable.length > 0) {
      seekStart = video.seekable.start(0);
      seekEnd = video.seekable.end(video.seekable.length - 1);
      hasSeekable = Number.isFinite(seekStart) && Number.isFinite(seekEnd) && seekEnd > seekStart;
    }
  } catch {
    hasSeekable = false;
  }

  if (options.isTranscode) {
    const dur =
      probedDur > 0
        ? probedDur
        : Number.isFinite(video.duration) && video.duration > 0 && video.duration < 86400
          ? video.duration
          : 0;
    return {
      start: 0,
      end: dur,
      duration: dur,
      isLive: false,
      isSeekable: dur > 0,
    };
  }

  if (isLive) {
    const start = hasSeekable ? Math.max(0, seekStart) : 0;
    const end = hasSeekable ? seekEnd : Math.max(video.currentTime || 0, 0);
    const windowDur = Math.max(0, end - start);
    return {
      start,
      end,
      duration: windowDur,
      isLive: true,
      isSeekable: hasSeekable && windowDur > 2,
    };
  }

  const rawDur =
    Number.isFinite(video.duration) && video.duration > 0 && video.duration < 86400
      ? video.duration
      : 0;
  const effectiveDur = rawDur > 0 ? rawDur : probedDur > 0 ? probedDur : hasSeekable ? seekEnd : 0;

  return {
    start: 0,
    end: effectiveDur,
    duration: effectiveDur,
    isLive: false,
    isSeekable: effectiveDur > 0 && (!hasSeekable || seekEnd - seekStart > 1),
  };
}

export function clampSeekTargetToRange(
  targetSec: number,
  range: TimelineRange,
): number {
  if (!Number.isFinite(targetSec)) return range.start;
  if (range.isLive) {
    const safeEnd = Math.max(range.start, range.end - 0.5);
    return Math.min(safeEnd, Math.max(range.start, targetSec));
  }
  if (range.end <= 0) {
    return Math.max(0, targetSec);
  }
  const safeEnd = Math.max(0, range.end - 0.35);
  return Math.min(safeEnd, Math.max(0, targetSec));
}

export function isTimeInBufferedRanges(
  video: HTMLVideoElement,
  timeSec: number,
): boolean {
  try {
    const ranges = video.buffered;
    for (let i = 0; i < ranges.length; i++) {
      const start = ranges.start(i);
      const end = ranges.end(i);
      if (timeSec >= Math.max(0, start - 0.05) && timeSec <= end - 0.1) {
        return true;
      }
    }
  } catch {
    // Ignore invalid TimeRanges access
  }
  return false;
}

export function getBufferedAheadSec(video: HTMLVideoElement | null): number {
  if (!video) return 0;
  try {
    const t = video.currentTime || 0;
    const ranges = video.buffered;
    for (let i = 0; i < ranges.length; i++) {
      const start = ranges.start(i);
      const end = ranges.end(i);
      if (t >= start - 0.25 && t <= end + 0.25) {
        return Math.max(0, end - t);
      }
    }
  } catch {
    // Ignore invalid TimeRanges access
  }
  return 0;
}

/**
 * Guards against the chunked FFmpeg fMP4 reset bug (BUG B):
 * When an unseekable chunked /api/transcode-stream?start=300 connection drops during a pause
 * or stalls/reloads, the browser resets video.currentTime back toward 0 (making offset + currentTime
 * suddenly drop from e.g. 1080s back to 300s). Detecting this spike prevents clobbering the real
 * playback position and lets resume restart FFmpeg cleanly from 1080s instead of 300s.
 */
export function isSuspiciousTranscodeReset(params: {
  isTranscode: boolean;
  videoCurrentTime: number;
  transcodeOffset: number;
  lastConfirmedEffectivePos: number;
}): boolean {
  if (!params.isTranscode) return false;
  const effectiveNow = params.transcodeOffset + params.videoCurrentTime;
  return (
    params.lastConfirmedEffectivePos > params.transcodeOffset + 5 &&
    params.videoCurrentTime < 1.5 &&
    params.lastConfirmedEffectivePos - effectiveNow > 5
  );
}
