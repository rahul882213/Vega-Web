import type {HlsConfig} from 'hls.js';

export interface BrowserCodecDecision {
  videoSupported: boolean;
  hevcSupported: boolean;
  incompatibleAudio: boolean;
  requiresContainerRemux: boolean;
  recommendedMode: 'direct' | 'hw' | 'sw';
}

export interface VideoFrameMetrics {
  presentedFrames: number;
  droppedFrames: number;
  corruptedFrames: number;
  totalQualityFrames: number;
  estimatedFps: number;
  maxFrameGapMs: number;
  stutterEvents: number;
  usingRequestVideoFrameCallback: boolean;
  lastMediaTime: number;
  updatedAt: number;
}

let cachedProbeVideo: HTMLVideoElement | null = null;

function getProbeVideo(): HTMLVideoElement | null {
  if (typeof document === 'undefined') return null;
  if (!cachedProbeVideo) {
    cachedProbeVideo = document.createElement('video');
  }
  return cachedProbeVideo;
}

export function canPlayCodecMime(mime: string): boolean {
  const v = getProbeVideo();
  if (!v || typeof v.canPlayType !== 'function') return false;
  try {
    return v.canPlayType(mime) !== '';
  } catch {
    return false;
  }
}

export function isBrowserVp9Supported(): boolean {
  return (
    canPlayCodecMime('video/webm; codecs="vp9"') ||
    canPlayCodecMime('video/mp4; codecs="vp09.00.10.08"')
  );
}

export function isBrowserAv1Supported(): boolean {
  return (
    canPlayCodecMime('video/mp4; codecs="av01.0.04M.08"') ||
    canPlayCodecMime('video/webm; codecs="av01.0.04M.08"')
  );
}

export function isBrowserHevcSupported(): boolean {
  return (
    canPlayCodecMime('video/mp4; codecs="hvc1.1.6.L93.B0"') ||
    canPlayCodecMime('video/mp4; codecs="hev1.1.6.L93.B0"') ||
    canPlayCodecMime('video/mp4; codecs="hvc1"')
  );
}

export function probeBrowserCodecSupport(
  videoCodec?: string,
  audioCodecs: string[] = [],
  formatName = '',
): BrowserCodecDecision {
  const vCodec = String(videoCodec || '').trim().toLowerCase();
  const fmt = String(formatName || '').trim().toLowerCase();
  const hevcSupported = isBrowserHevcSupported();

  let videoSupported = true;
  if (vCodec) {
    if (/^(h264|avc|avc1)$/.test(vCodec)) {
      videoSupported = true;
    } else if (/^(vp9|vp09)$/.test(vCodec)) {
      videoSupported = isBrowserVp9Supported();
    } else if (/^(av1|av01)$/.test(vCodec)) {
      videoSupported = isBrowserAv1Supported();
    } else if (/^(hevc|h265|hev1|hvc1)$/.test(vCodec)) {
      videoSupported = hevcSupported;
    } else if (/^(mpeg4|msmpeg4v3|wmv\d*|xvid|divx|theora)$/.test(vCodec)) {
      videoSupported = false;
    }
  }

  let incompatibleAudio = false;
  for (const rawAudio of audioCodecs) {
    const aCodec = String(rawAudio || '').trim().toLowerCase();
    if (!aCodec) continue;
    if (/^(eac3|ec-3)$/.test(aCodec)) {
      if (!canPlayCodecMime('audio/mp4; codecs="ec-3"')) {
        incompatibleAudio = true;
        break;
      }
    } else if (/^(ac3|ac-3)$/.test(aCodec)) {
      if (!canPlayCodecMime('audio/mp4; codecs="ac-3"')) {
        incompatibleAudio = true;
        break;
      }
    } else if (/^(dts|dca|truehd|mlp)$/.test(aCodec)) {
      incompatibleAudio = true;
      break;
    }
  }

  const isWebm = fmt.includes('webm');
  const isMatroska = fmt.includes('matroska') && !isWebm;
  const browserCanTryMatroska =
    canPlayCodecMime('video/x-matroska') || canPlayCodecMime('video/webm');
  const requiresContainerRemux =
    isMatroska &&
    !(
      browserCanTryMatroska &&
      (vCodec === '' ||
        /^(h264|avc|avc1|vp8|vp9|vp09|av1|av01)$/.test(vCodec) ||
        (hevcSupported && /^(hevc|h265|hev1|hvc1)$/.test(vCodec)))
    );

  let recommendedMode: 'direct' | 'hw' | 'sw' = 'direct';
  if (!videoSupported) {
    recommendedMode = 'sw';
  } else if (incompatibleAudio || requiresContainerRemux) {
    recommendedMode = 'hw';
  }

  return {
    videoSupported,
    hevcSupported,
    incompatibleAudio,
    requiresContainerRemux,
    recommendedMode,
  };
}

export interface OptimizedHlsOptions {
  startPosition?: number;
  isShortForm?: boolean;
  autoStartLoad?: boolean;
  xhrSetup?: (xhr: XMLHttpRequest, url: string) => void;
}

export function createOptimizedHlsConfig(
  options: OptimizedHlsOptions = {},
): Partial<HlsConfig> {
  const {
    startPosition = -1,
    isShortForm = false,
    autoStartLoad = true,
    xhrSetup,
  } = options;

  return {
    enableWorker: true,
    autoStartLoad,
    startPosition,
    lowLatencyMode: false,
    backBufferLength: isShortForm ? 12 : 30,
    maxBufferLength: isShortForm ? 16 : 30,
    maxMaxBufferLength: isShortForm ? 32 : 60,
    maxBufferSize: 60 * 1000 * 1000,
    maxBufferHole: 0.5,
    highBufferWatchdogPeriod: 2,
    nudgeOffset: 0.1,
    nudgeMaxRetry: 5,
    stretchShortVideoTrack: true,
    maxAudioFramesDrift: 4,
    forceKeyFrameOnDiscontinuity: true,
    capLevelToPlayerSize: true,
    startFragPrefetch: true,
    ...(xhrSetup ? {xhrSetup} : {}),
  };
}

export interface FrameMonitorHandle {
  getMetrics: () => VideoFrameMetrics;
  reset: () => void;
  detach: () => void;
}

type RVFCVideo = HTMLVideoElement & {
  requestVideoFrameCallback?: (
    cb: (now: number, metadata: {mediaTime?: number; presentedFrames?: number}) => void,
  ) => number;
  cancelVideoFrameCallback?: (handle: number) => void;
};

/**
 * Monitors rendered frames using requestVideoFrameCallback + getVideoPlaybackQuality
 * purely in memory (refs / plain objects) without calling React setState on frames.
 */
export function attachVideoFrameMonitor(
  video: HTMLVideoElement,
  monitorKey = 'default',
): FrameMonitorHandle {
  const rVideo = video as RVFCVideo;
  let detached = false;
  let rvfcId: number | null = null;
  let lastNow = 0;
  let lastMediaTime = 0;

  const metrics: VideoFrameMetrics = {
    presentedFrames: 0,
    droppedFrames: 0,
    corruptedFrames: 0,
    totalQualityFrames: 0,
    estimatedFps: 0,
    maxFrameGapMs: 0,
    stutterEvents: 0,
    usingRequestVideoFrameCallback:
      typeof rVideo.requestVideoFrameCallback === 'function',
    lastMediaTime: 0,
    updatedAt: 0,
  };

  const publishToWindowRegistry = () => {
    if (typeof window === 'undefined') return;
    const w = window as unknown as Record<string, any>;
    if (!w.__vegaFrameMonitors || typeof w.__vegaFrameMonitors !== 'object') {
      w.__vegaFrameMonitors = {};
    }
    w.__vegaFrameMonitors[monitorKey] = {...metrics};
  };

  const sampleQuality = () => {
    const q = video.getVideoPlaybackQuality?.();
    if (q) {
      metrics.droppedFrames = q.droppedVideoFrames ?? metrics.droppedFrames;
      metrics.corruptedFrames = q.corruptedVideoFrames ?? metrics.corruptedFrames;
      metrics.totalQualityFrames =
        q.totalVideoFrames ?? metrics.totalQualityFrames;
    }
  };

  const onFrame = (
    now: number,
    meta: {mediaTime?: number; presentedFrames?: number},
  ) => {
    if (detached) return;

    const mediaTime =
      typeof meta?.mediaTime === 'number'
        ? meta.mediaTime
        : video.currentTime || 0;
    metrics.presentedFrames =
      typeof meta?.presentedFrames === 'number'
        ? meta.presentedFrames
        : metrics.presentedFrames + 1;

    if (
      lastNow > 0 &&
      !video.paused &&
      !video.seeking &&
      video.readyState >= 3
    ) {
      const wallDeltaMs = now - lastNow;
      const mediaDelta = mediaTime - lastMediaTime;
      if (wallDeltaMs > 0 && wallDeltaMs < 2000 && mediaDelta > 0) {
        const instantFps = 1000 / wallDeltaMs;
        metrics.estimatedFps =
          metrics.estimatedFps > 0
            ? metrics.estimatedFps * 0.8 + instantFps * 0.2
            : instantFps;
        if (wallDeltaMs > metrics.maxFrameGapMs) {
          metrics.maxFrameGapMs = wallDeltaMs;
        }
        // Only count real cadence stutters when playing continuously (>120ms between presented frames)
        if (wallDeltaMs > 120) {
          metrics.stutterEvents += 1;
        }
      }
    }

    lastNow = now;
    lastMediaTime = mediaTime;
    metrics.lastMediaTime = mediaTime;
    metrics.updatedAt = now;
    sampleQuality();
    publishToWindowRegistry();

    if (typeof rVideo.requestVideoFrameCallback === 'function') {
      rvfcId = rVideo.requestVideoFrameCallback(onFrame);
    }
  };

  if (typeof rVideo.requestVideoFrameCallback === 'function') {
    rvfcId = rVideo.requestVideoFrameCallback(onFrame);
  }

  return {
    getMetrics: () => {
      sampleQuality();
      return {...metrics};
    },
    reset: () => {
      lastNow = 0;
      lastMediaTime = 0;
      metrics.presentedFrames = 0;
      metrics.droppedFrames = 0;
      metrics.corruptedFrames = 0;
      metrics.totalQualityFrames = 0;
      metrics.estimatedFps = 0;
      metrics.maxFrameGapMs = 0;
      metrics.stutterEvents = 0;
      metrics.lastMediaTime = 0;
      metrics.updatedAt = 0;
      publishToWindowRegistry();
    },
    detach: () => {
      detached = true;
      if (
        rvfcId !== null &&
        typeof rVideo.cancelVideoFrameCallback === 'function'
      ) {
        try {
          rVideo.cancelVideoFrameCallback(rvfcId);
        } catch {}
      }
      rvfcId = null;
    },
  };
}
