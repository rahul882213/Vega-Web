import React, {useState, useEffect, useRef, useMemo, useCallback} from 'react';
import Hls from 'hls.js';
import * as dashjs from 'dashjs';
import {
  ArrowLeft,
  Play,
  Pause,
  RotateCcw,
  RotateCw,
  Volume2,
  VolumeX,
  Maximize,
  Minimize,
  Subtitles,
  AudioWaveform,
  Gauge,
  SkipForward,
  Lock,
  Unlock,
  ListVideo,
  AlertTriangle,
  RefreshCw,
  Check,
  X,
  Plus,
  Minus,
  Maximize2,
  Moon,
  Cpu,
  PictureInPicture2,
  Server,
  ExternalLink,
  Copy,
  Download,
  FolderOpen,
  Clock,
} from 'lucide-react';
import {useM3Colors} from '../theme/M3PaletteContext';
import {useVegaNavigation, PlayerRouteParams} from '../NavigationContext';
import useContentStore from '../lib/zustand/contentStore';
import useContinueWatchingStore from '../lib/zustand/continueWatchingStore';
import {useStream, isLikelyWebpageUrl} from '../lib/hooks/useStream';
import {
  settingsStorage,
  cacheStorage,
  isStaticOrGitHubPagesHost,
  getNetlifyFallbackBaseUrl,
  PLAYBACK_SPEEDS,
  PLAYER_RESIZE_MODES,
  PlayerResizeMode,
} from '../lib/storage';
import {EpisodeLink, Stream} from '../lib/providers/types';
import {QualityOption} from '../components/PlayerSourceMenu';
import {
  getCookiesForUrl,
  getRecentProviderWafBlock,
  proxyFetch,
} from '../lib/sandbox/sandboxRuntime';
import {useBackendStatusStore} from '../lib/zustand/backendStatusStore';
import {
  ensureBackendAwakeForFeature,
  retryBackendConnection,
  syncBackendHealthOk,
  wakeBackendOnStartup,
} from '../lib/services/backendWakeup';
import {
  attachVideoFrameMonitor,
  createOptimizedHlsConfig,
  isBrowserHevcSupported,
  probeBrowserCodecSupport,
  type FrameMonitorHandle,
} from '../lib/video/playbackPerf';
import {
  buildProxyStreamUrl,
  buildTranscodeStreamUrl,
  chooseInitialTransport,
  clampSeekTargetToRange,
  getBufferedAheadSec,
  getSeekableTimelineRange,
  inspectStreamSource,
  isSuspiciousTranscodeReset,
  isTimeInBufferedRanges,
  selectPlaybackEngine,
  type PlaybackEngineKind,
} from '../lib/video/streamEngine';

interface AudioTrackItem {
  id: number;
  label: string;
  detail?: string;
  language?: string;
  source: 'hls' | 'probed';
}

interface SubtitleTrackItem {
  id: string;
  title: string;
  detail?: string;
  language: string;
  uri: string;
}

type DecoderMode = 'hw' | 'sw' | 'direct';
type SettingsTab = 'audio' | 'subtitle' | 'speed' | 'server' | 'sleep' | 'external';
type SleepOption = 'off' | 'episode' | number;

const SLEEP_PRESETS: SleepOption[] = ['off', 15, 30, 45, 60, 90, 'episode'];

let remoteProbeEndpointUnsupported = false;

const LANGUAGE_NAMES: Record<string, string> = {
  en: 'English',
  eng: 'English',
  hi: 'Hindi',
  hin: 'Hindi',
  ta: 'Tamil',
  tam: 'Tamil',
  te: 'Telugu',
  tel: 'Telugu',
  ml: 'Malayalam',
  mal: 'Malayalam',
  kn: 'Kannada',
  kan: 'Kannada',
  ja: 'Japanese',
  jpn: 'Japanese',
  ko: 'Korean',
  kor: 'Korean',
  es: 'Spanish',
  spa: 'Spanish',
  fr: 'French',
  fre: 'French',
  de: 'German',
  ger: 'German',
  ru: 'Russian',
  rus: 'Russian',
  pt: 'Portuguese',
  por: 'Portuguese',
  it: 'Italian',
  ita: 'Italian',
  zh: 'Chinese',
  chi: 'Chinese',
  und: 'Default Audio',
};

function formatLang(code?: string, fallback = 'Unknown'): string {
  if (!code) return fallback;
  const clean = code.toLowerCase().trim();
  return LANGUAGE_NAMES[clean] || code.toUpperCase();
}

function convertSrtToVtt(srtText: string): string {
  const cleaned = srtText
    .replace(/^\uFEFF/, '')
    .replace(/\r+/g, '')
    .replace(/(\d{1,2}:\d{2}:\d{2}),(\d{3})/g, (_, hms, ms) => {
      const padded = hms.length === 7 ? `0${hms}` : hms;
      return `${padded}.${ms}`;
    });
  return `WEBVTT\n\n${cleaned}`;
}

function parseVttTimestampToMs(ts: string): number {
  const parts = ts.trim().split(':');
  if (parts.length === 2) {
    const [m, secMs] = parts;
    const [s, ms = '0'] = secMs.split('.');
    return (Number(m) * 60 + Number(s)) * 1000 + Number(ms.padEnd(3, '0').slice(0, 3));
  }
  if (parts.length === 3) {
    const [h, m, secMs] = parts;
    const [s, ms = '0'] = secMs.split('.');
    return (Number(h) * 3600 + Number(m) * 60 + Number(s)) * 1000 + Number(ms.padEnd(3, '0').slice(0, 3));
  }
  return 0;
}

function formatMsToVttTimestamp(msTotal: number): string {
  const clamped = Math.max(0, Math.round(msTotal));
  const hrs = Math.floor(clamped / 3600000);
  const mins = Math.floor((clamped % 3600000) / 60000);
  const secs = Math.floor((clamped % 60000) / 1000);
  const ms = clamped % 1000;
  return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${String(ms).padStart(3, '0')}`;
}

function shiftVttTimestamps(vttText: string, delayMs: number): string {
  if (!delayMs) return vttText;
  return vttText.replace(
    /((?:\d{1,2}:)?\d{2}:\d{2}\.\d{3})\s*-->\s*((?:\d{1,2}:)?\d{2}:\d{2}\.\d{3})/g,
    (_match, startStr, endStr) => {
      const startMs = Math.max(0, parseVttTimestampToMs(startStr) + delayMs);
      const endMs = Math.max(startMs + 200, parseVttTimestampToMs(endStr) + delayMs);
      return `${formatMsToVttTimestamp(startMs)} --> ${formatMsToVttTimestamp(endMs)}`;
    },
  );
}

function formatTime(sec: number, showHoursForce = false): string {
  if (!Number.isFinite(sec) || sec < 0) return '00:00';
  const total = Math.floor(sec);
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return hrs > 0 || showHoursForce
    ? `${pad(hrs)}:${pad(mins)}:${pad(secs)}`
    : `${pad(mins)}:${pad(secs)}`;
}

export const Player: React.FC<{routeParams: PlayerRouteParams}> = ({
  routeParams,
}) => {
  const colors = useM3Colors();
  const {goBack} = useVegaNavigation();
  const {provider} = useContentStore();
  const {updateProgress, finishEpisode} = useContinueWatchingStore();

  const [episodeIndex, setEpisodeIndex] = useState<number>(
    routeParams.episodeIndex || 0,
  );
  useEffect(() => {
    setEpisodeIndex(routeParams.episodeIndex || 0);
  }, [routeParams.episodeIndex, routeParams.linkList]);

  const activeEpisode: EpisodeLink | null =
    routeParams.linkList?.[episodeIndex] || routeParams.linkList?.[0] || null;

  const {
    stream: streams,
    selectedStream,
    selectedStreamIndex,
    streamSelectionRevision,
    setSelectedStream,
    externalSubs,
    setExternalSubs,
    isLoading: streamLoading,
    error: streamError,
    refetch: refetchStreams,
    switchToNextStream,
  } = useStream({
    activeEpisode,
    routeParams,
    provider: routeParams.providerValue || provider.value,
    enabled: Boolean(activeEpisode?.link),
  });

  const containerRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const seekTrackRef = useRef<HTMLDivElement>(null);
  const hlsRef = useRef<Hls | null>(null);
  const dashRef = useRef<dashjs.MediaPlayerClass | null>(null);
  const subFileInputRef = useRef<HTMLInputElement>(null);
  const localVideoInputRef = useRef<HTMLInputElement>(null);
  const pendingDirectResumeRef = useRef<number>(0);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const delayNodeRef = useRef<DelayNode | null>(null);
  const mediaSourceConnectedRef = useRef<boolean>(false);

  // Canonical playback & seek synchronization refs
  const latestPositionRef = useRef<number>(0);
  const latestDurationRef = useRef<number>(0);
  const pausedAtPositionRef = useRef<number>(0);
  const desiredPlayingRef = useRef<boolean>(true);
  const isSeekingRef = useRef<boolean>(false);
  const pendingSeekTargetRef = useRef<number | null>(null);
  const seekSeqRef = useRef<number>(0);
  const lastRequestedDirectSeekRef = useRef<number>(0);
  const hasProbedStreamRef = useRef<boolean>(false);
  const transcodeSeekNonceRef = useRef<number>(0);
  const activeEpisodeRef = useRef<EpisodeLink | null>(activeEpisode);
  const lastPersistMsRef = useRef<number>(0);
  const stallRecoveryKeyRef = useRef<string>('');
  const seekScrubDraggingRef = useRef<boolean>(false);
  const seekScrubCommittedRef = useRef<boolean>(false);
  const activeEngineKindRef = useRef<PlaybackEngineKind>('native-html5');

  const rawTimeRef = useRef<number>(0);
  const bufferedEndRef = useRef<number>(0);
  const rawDurationRef = useRef<number>(0);
  const pendingSeekTimeRef = useRef<number | null>(null);
  const transcodeOffsetRef = useRef<number>(0);
  const showTimeRemainingRef = useRef<boolean>(false);
  const isUsingTranscodeEngineRef = useRef<boolean>(false);
  const isLiveStreamRef = useRef<boolean>(false);

  const progressBarRef = useRef<HTMLDivElement>(null);
  const bufferedBarRef = useRef<HTMLDivElement>(null);
  const seekThumbRef = useRef<HTMLDivElement>(null);
  const currentTimeLabelRef = useRef<HTMLButtonElement>(null);
  const remainingTimeLabelRef = useRef<HTMLButtonElement>(null);
  const frameMonitorRef = useRef<FrameMonitorHandle | null>(null);

  const [isPlaying, setIsPlaying] = useState(false);
  const [isBuffering, setIsBuffering] = useState(false);
  const [isLiveStream, setIsLiveStream] = useState(false);
  const [rawVideoDuration, setRawVideoDuration] = useState(0);
  const [probedDuration, setProbedDuration] = useState(0);
  const [transcodeRequestStart, setTranscodeRequestStart] = useState(0);
  const [transcodeOffset, setTranscodeOffset] = useState(0);
  const [transcodeSeekNonce, setTranscodeSeekNonce] = useState(0);
  const [pendingSeekTime, setPendingSeekTime] = useState<number | null>(null);
  const [activeSkipInterval, setActiveSkipInterval] = useState<
    {label: string; startTime: number; endTime: number} | undefined
  >(undefined);
  const activeSkipKeyRef = useRef<string>('');

  const [volume, setVolume] = useState(1);
  const [isMuted, setIsMuted] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [isLocked, setIsLocked] = useState(false);
  const [showUnlockPill, setShowUnlockPill] = useState(false);
  const [showControls, setShowControls] = useState(true);
  const [showTimeRemaining, setShowTimeRemaining] = useState(false);
  const [playbackError, setPlaybackError] = useState<string | null>(null);
  const [toastMessage, setToastMessage] = useState<string | null>(null);

  const backendStatus = useBackendStatusStore(state => state.status);
  const remoteBackendBase = settingsStorage.getRemoteBackendUrl();
  const netlifyFallbackBase = getNetlifyFallbackBaseUrl();
  const isRemoteTranscodeHost =
    typeof window !== 'undefined' && isStaticOrGitHubPagesHost();
  const [decoderMode, setDecoderMode] = useState<DecoderMode>('direct');
  const [transcodeAvailable, setTranscodeAvailable] = useState<boolean | null>(
    null,
  );
  const [probeAvailable, setProbeAvailable] = useState<boolean | null>(null);
  const [apiBaseUrl, setApiBaseUrl] = useState<string>(() =>
    isRemoteTranscodeHost ? remoteBackendBase : '',
  );
  const apiBaseUrlRef = useRef<string>(apiBaseUrl);
  apiBaseUrlRef.current = apiBaseUrl;
  // Frozen transport bases per playback attempt so background health/probe updates NEVER interrupt active playback
  const [activeProxyBase, setActiveProxyBase] = useState<string>(() =>
    isRemoteTranscodeHost ? netlifyFallbackBase || remoteBackendBase || '' : '',
  );
  const [activeTranscodeBase, setActiveTranscodeBase] = useState<string>(() =>
    isRemoteTranscodeHost ? remoteBackendBase : '',
  );
  const [useRawUrlFallback, setUseRawUrlFallback] = useState(true);
  const triedDecoderStagesRef = useRef<Set<string>>(new Set());
  const lastProxyErrorUrlRef = useRef<string>('');
  const lastProxyDiagnosticRef = useRef<string>('');
  const lastProxyBlockedReasonRef = useRef<string>('');
  const inspectProxyPromiseRef = useRef<{
    url: string;
    promise: Promise<string | null>;
  } | null>(null);
  const [probedAudioTracks, setProbedAudioTracks] = useState<AudioTrackItem[]>([]);
  const [probedSubTracks, setProbedSubTracks] = useState<SubtitleTrackItem[]>([]);
  const [probedResolution, setProbedResolution] = useState<string>('');
  const [probedDimensions, setProbedDimensions] = useState<{
    width: number;
    height: number;
  } | null>(null);
  const [probedVideoCodec, setProbedVideoCodec] = useState<string>('');
  const [videoDimensions, setVideoDimensions] = useState<{
    width: number;
    height: number;
  } | null>(null);

  // Scrubbing preview state
  const [hoverTime, setHoverTime] = useState<number | null>(null);
  const [hoverLeftPx, setHoverLeftPx] = useState<number>(0);
  const [skipFeedback, setSkipFeedback] = useState<{
    side: 'left' | 'right';
    seconds: number;
  } | null>(null);

  const [playbackSpeed, setPlaybackSpeed] = useState<number>(() =>
    settingsStorage.getPlaybackSpeed(),
  );
  const playbackSpeedRef = useRef<number>(playbackSpeed);
  useEffect(() => {
    playbackSpeedRef.current = playbackSpeed;
  }, [playbackSpeed]);

  const [resizeMode, setResizeMode] = useState<PlayerResizeMode>(() =>
    settingsStorage.getDefaultResizeMode(),
  );

  // Audio & Subtitle Delay (ms)
  const [audioDelayMs, setAudioDelayMs] = useState(0);
  const [subtitleDelayMs, setSubtitleDelayMs] = useState(0);
  const [baseVttText, setBaseVttText] = useState<string | null>(null);

  // Unified Vega Settings Sheet & Episode Drawer
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [activeTab, setActiveTab] = useState<SettingsTab>('server');
  const [episodeDrawerOpen, setEpisodeDrawerOpen] = useState(false);

  // Sleep Timer
  const [sleepOption, setSleepOption] = useState<SleepOption>('off');
  const [sleepMinutesLeft, setSleepMinutesLeft] = useState<number | null>(null);

  // HLS Quality & Audio Tracks
  const [qualityOptions, setQualityOptions] = useState<QualityOption[]>([
    {id: -1, label: 'Auto', detail: 'Adaptive bitrate'},
  ]);
  const [selectedQualityId, setSelectedQualityId] = useState<number>(-1);
  const [hlsAudioTracks, setHlsAudioTracks] = useState<AudioTrackItem[]>([]);
  const [selectedAudioTrackId, setSelectedAudioTrackId] = useState<number>(0);

  // Subtitles
  const [selectedSubtitleId, setSelectedSubtitleId] = useState<string>('off');
  const [activeVttBlobUrl, setActiveVttBlobUrl] = useState<string | null>(null);

  const seekInterval = settingsStorage.getSeekInterval();
  const hideSeekButtons = settingsStorage.hideSeekButtons();
  const showEpisodeSidebarBtn = settingsStorage.showPlayerEpisodeSidebar();
  const showSleepTimerBtn = settingsStorage.showSleepTimer();

  const showToast = useCallback((msg: string, durationMs = 2200) => {
    setToastMessage(msg);
    setTimeout(() => {
      setToastMessage(prev => (prev === msg ? null : prev));
    }, durationMs);
  }, []);

  const cookieAuthor =
    routeParams.sourceAuthor || provider.source?.author || 'default';

  const effectiveStreamHeaders = useMemo(() => {
    const merged: Record<string, string> = {};
    if (selectedStream?.headers && typeof selectedStream.headers === 'object') {
      for (const [k, v] of Object.entries(selectedStream.headers)) {
        if (v !== undefined && v !== null && String(v).trim() !== '') {
          merged[k] = String(v);
        }
      }
    }
    const rawLink = selectedStream?.link?.trim() || '';
    const hasCookieHeader = Object.keys(merged).some(
      k => k.toLowerCase() === 'cookie',
    );
    if (
      !hasCookieHeader &&
      rawLink &&
      !rawLink.startsWith('blob:') &&
      !rawLink.startsWith('/')
    ) {
      const jarCookies = getCookiesForUrl(cookieAuthor, rawLink);
      if (jarCookies) {
        merged.Cookie = jarCookies;
      }
    }
    return merged;
  }, [selectedStream?.headers, selectedStream?.link, cookieAuthor]);

  const encodedStreamHeaders = useMemo(() => {
    if (Object.keys(effectiveStreamHeaders).length === 0) {
      return '';
    }
    const json = JSON.stringify(effectiveStreamHeaders);
    try {
      return window.btoa(unescape(encodeURIComponent(json)));
    } catch {
      return window.btoa(json);
    }
  }, [effectiveStreamHeaders]);

  const streamInspection = useMemo(
    () =>
      inspectStreamSource({
        url: selectedStream?.link,
        type: selectedStream?.type,
        headers: effectiveStreamHeaders,
      }),
    [selectedStream?.link, selectedStream?.type, effectiveStreamHeaders],
  );

  const isHlsStream = streamInspection.isHls;
  const isDashStream = streamInspection.isDash;
  const isLocalBlob = streamInspection.isLocalBlob;

  const isUsingTranscodeEngine = useMemo(() => {
    if (
      isLocalBlob ||
      isHlsStream ||
      isDashStream ||
      !selectedStream?.link
    ) {
      return false;
    }
    return decoderMode === 'hw' || decoderMode === 'sw';
  }, [
    isLocalBlob,
    isHlsStream,
    isDashStream,
    selectedStream?.link,
    decoderMode,
  ]);
  isUsingTranscodeEngineRef.current = isUsingTranscodeEngine;
  transcodeOffsetRef.current = transcodeOffset;
  pendingSeekTimeRef.current = pendingSeekTime;
  showTimeRemainingRef.current = showTimeRemaining;
  isLiveStreamRef.current = isLiveStream;

  const activeEngineKind = useMemo<PlaybackEngineKind>(
    () =>
      selectPlaybackEngine({
        isHls: isHlsStream,
        isDash: isDashStream,
        useProxyTransport: !useRawUrlFallback,
        nativeHlsSupported: streamInspection.nativeHlsSupported,
        hlsJsSupported: streamInspection.hlsJsSupported,
      }),
    [
      isHlsStream,
      isDashStream,
      useRawUrlFallback,
      streamInspection.nativeHlsSupported,
      streamInspection.hlsJsSupported,
    ],
  );
  activeEngineKindRef.current = activeEngineKind;

  const getCurrentEffectiveTime = useCallback(() => {
    if (pendingSeekTimeRef.current !== null) {
      return pendingSeekTimeRef.current;
    }
    return isUsingTranscodeEngineRef.current
      ? transcodeOffsetRef.current + rawTimeRef.current
      : rawTimeRef.current;
  }, []);

  const duration = useMemo(() => {
    if (isLiveStream) return 0;
    if (probedDuration > 0 && isUsingTranscodeEngine) return probedDuration;
    if (
      Number.isFinite(rawVideoDuration) &&
      rawVideoDuration > 0 &&
      rawVideoDuration < 86400
    ) {
      return isUsingTranscodeEngine
        ? Math.max(probedDuration, transcodeOffset + rawVideoDuration)
        : rawVideoDuration;
    }
    if (probedDuration > 0) return probedDuration;
    return 0;
  }, [
    isLiveStream,
    probedDuration,
    rawVideoDuration,
    isUsingTranscodeEngine,
    transcodeOffset,
  ]);

  useEffect(() => {
    latestDurationRef.current = duration;
  }, [duration]);

  const syncTimelineDom = useCallback(() => {
    const video = videoRef.current;
    const range = getSeekableTimelineRange(video, {
      probedDuration: latestDurationRef.current,
      hls: hlsRef.current,
      dash: dashRef.current,
      isTranscode: isUsingTranscodeEngineRef.current,
    });
    const pos = getCurrentEffectiveTime();
    const rawBuf = bufferedEndRef.current;
    const effBuf = isUsingTranscodeEngineRef.current
      ? transcodeOffsetRef.current + rawBuf
      : rawBuf;

    let progressPct = 0;
    let bufferedPct = 0;
    const dur = range.isLive ? range.duration : latestDurationRef.current || range.duration;

    if (range.isLive && range.duration > 0) {
      progressPct = Math.min(
        100,
        Math.max(0, ((pos - range.start) / range.duration) * 100),
      );
      bufferedPct = Math.min(
        100,
        Math.max(0, ((effBuf - range.start) / range.duration) * 100),
      );
    } else if (dur > 0) {
      progressPct = Math.min(100, Math.max(0, (pos / dur) * 100));
      bufferedPct = Math.min(100, Math.max(0, (effBuf / dur) * 100));
    }

    if (progressBarRef.current) {
      progressBarRef.current.style.width = `${progressPct}%`;
    }
    if (seekThumbRef.current) {
      seekThumbRef.current.style.left = `${progressPct}%`;
    }
    if (bufferedBarRef.current) {
      bufferedBarRef.current.style.width = `${bufferedPct}%`;
    }
    if (currentTimeLabelRef.current) {
      if (range.isLive) {
        const behindLive = Math.max(0, range.end - pos);
        currentTimeLabelRef.current.textContent =
          behindLive < 4 ? 'LIVE' : `-${formatTime(behindLive)}`;
      } else {
        currentTimeLabelRef.current.textContent = formatTime(pos, dur >= 3600);
      }
    }
    if (remainingTimeLabelRef.current) {
      if (range.isLive) {
        remainingTimeLabelRef.current.textContent = 'LIVE';
      } else {
        remainingTimeLabelRef.current.textContent =
          dur > 0
            ? showTimeRemainingRef.current
              ? `-${formatTime(Math.max(0, dur - pos), dur >= 3600)}`
              : formatTime(dur, dur >= 3600)
            : '--:--';
      }
    }
  }, [getCurrentEffectiveTime]);

  useEffect(() => {
    syncTimelineDom();
  }, [
    showControls,
    duration,
    isLiveStream,
    pendingSeekTime,
    transcodeOffset,
    showTimeRemaining,
    syncTimelineDom,
  ]);

  const transcodeAvailableRef = useRef<boolean | null>(transcodeAvailable);
  transcodeAvailableRef.current = transcodeAvailable;
  const backendStatusRef = useRef(backendStatus);
  backendStatusRef.current = backendStatus;
  const continueWatchingId = routeParams.infoUrl || routeParams.primaryTitle || '';

  const persistProgressNow = useCallback(
    (pos: number, dur: number, force = false) => {
      const ep = activeEpisodeRef.current;
      if (!ep?.link || !Number.isFinite(pos) || pos < 0) return;
      if (!force && pos <= 3) return;
      const nowMs = Date.now();
      if (!force && nowMs - lastPersistMsRef.current < 1500) return;
      lastPersistMsRef.current = nowMs;

      const resolvedDur =
        Number.isFinite(dur) && dur > 0 ? dur : latestDurationRef.current;
      if (pos > 3 || force) {
        cacheStorage.setObject(`resume_${ep.link}`, pos);
      }
      if (continueWatchingId && (pos > 3 || force)) {
        updateProgress(continueWatchingId, pos, resolvedDur, ep);
      }
      if (resolvedDur > 0 && pos / resolvedDur > 0.9) {
        cacheStorage.setBool(`watched_${ep.link}`, true);
      }
    },
    [continueWatchingId, updateProgress],
  );

  // Flush progress before episode switch, tab hide, or page unload
  useEffect(() => {
    activeEpisodeRef.current = activeEpisode;
    const epSnapshot = activeEpisode;
    const handleVisibilityOrUnload = () => {
      if (epSnapshot?.link && latestPositionRef.current > 3) {
        cacheStorage.setObject(`resume_${epSnapshot.link}`, latestPositionRef.current);
        if (continueWatchingId) {
          updateProgress(
            continueWatchingId,
            latestPositionRef.current,
            latestDurationRef.current,
            epSnapshot,
          );
        }
      }
    };
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') {
        handleVisibilityOrUnload();
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', handleVisibilityOrUnload);
    window.addEventListener('beforeunload', handleVisibilityOrUnload);
    return () => {
      handleVisibilityOrUnload();
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', handleVisibilityOrUnload);
      window.removeEventListener('beforeunload', handleVisibilityOrUnload);
    };
  }, [activeEpisode, continueWatchingId, updateProgress]);

  const restartTranscodeAt = useCallback(
    (targetSec: number, autoPlay?: boolean, explicitBase?: string) => {
      const reqStart = Math.max(0, Math.floor(targetSec));
      const nextNonce = transcodeSeekNonceRef.current + 1;
      transcodeSeekNonceRef.current = nextNonce;
      setTranscodeSeekNonce(nextNonce);
      if (typeof autoPlay === 'boolean') {
        desiredPlayingRef.current = autoPlay;
      }
      const chosenBase =
        explicitBase !== undefined
          ? explicitBase
          : apiBaseUrlRef.current ||
            (isRemoteTranscodeHost ? remoteBackendBase : '');
      setActiveTranscodeBase(chosenBase);
      latestPositionRef.current = reqStart;
      pausedAtPositionRef.current = reqStart;
      isSeekingRef.current = true;
      pendingSeekTargetRef.current = reqStart;
      pendingSeekTimeRef.current = reqStart;
      setPendingSeekTime(reqStart);
      setIsBuffering(true);
      rawTimeRef.current = 0;
      bufferedEndRef.current = 0;
      setTranscodeRequestStart(reqStart);
      transcodeOffsetRef.current = reqStart;
      setTranscodeOffset(reqStart);
      syncTimelineDom();
    },
    [isRemoteTranscodeHost, remoteBackendBase, syncTimelineDom],
  );

  // Passive background check of optional backend capabilities (NEVER alters active playback URL!)
  useEffect(() => {
    if (
      isRemoteTranscodeHost &&
      (backendStatus === 'waking' ||
        backendStatus === 'connecting' ||
        backendStatus === 'unavailable' ||
        backendStatus === 'idle')
    ) {
      if (backendStatus !== 'idle') {
        setProbeAvailable(false);
        setTranscodeAvailable(false);
      }
      return;
    }

    let cancelled = false;
    const candidates = isRemoteTranscodeHost
      ? remoteBackendBase
        ? [remoteBackendBase]
        : []
      : remoteBackendBase
        ? ['', remoteBackendBase]
        : [''];
    (async () => {
      let bestProbe = false;
      for (const base of candidates) {
        const controller = new AbortController();
        const timer = window.setTimeout(() => controller.abort(), 5000);
        try {
          const r = await fetch(`${base}/api/health`, {signal: controller.signal});
          const ct = (r.headers.get('content-type') || '').toLowerCase();
          if (r.ok && ct.includes('application/json')) {
            const info = await r.json();
            if (cancelled) return;
            syncBackendHealthOk(base, {
              ffmpegAvailable: info?.ffmpegAvailable !== false,
              ffprobeAvailable: info?.ffprobeAvailable !== false,
              service: info?.service,
              runtime: info?.runtime,
            });
            if (info?.ffprobeAvailable !== false) {
              bestProbe = true;
              setProbeAvailable(true);
            }
            if (info?.ffmpegAvailable !== false) {
              setApiBaseUrl(base);
              apiBaseUrlRef.current = base;
              setTranscodeAvailable(true);
              if (info?.ffprobeAvailable === false) {
                setProbeAvailable(bestProbe);
              }
              return;
            }
          }
        } catch {
          // Try next backend candidate
        } finally {
          window.clearTimeout(timer);
        }
      }
      if (!cancelled) {
        setProbeAvailable(bestProbe);
        setTranscodeAvailable(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [isRemoteTranscodeHost, remoteBackendBase, backendStatus]);

  // Effect A: Direct-First session reset strictly when the selected stream or episode changes
  // (NEVER re-runs on async backend health or probe updates!)
  useEffect(() => {
    const rawLink = selectedStream?.link?.trim() || '';
    triedDecoderStagesRef.current = new Set();
    lastProxyErrorUrlRef.current = '';
    lastProxyDiagnosticRef.current = '';
    lastProxyBlockedReasonRef.current = '';
    inspectProxyPromiseRef.current = null;
    hasProbedStreamRef.current = false;
    transcodeSeekNonceRef.current = 0;
    setTranscodeSeekNonce(0);
    seekSeqRef.current += 1;
    isSeekingRef.current = false;
    pendingSeekTargetRef.current = null;
    pendingSeekTimeRef.current = null;
    lastRequestedDirectSeekRef.current = 0;
    stallRecoveryKeyRef.current = '';
    desiredPlayingRef.current = true;
    rawTimeRef.current = 0;
    bufferedEndRef.current = 0;
    rawDurationRef.current = 0;
    activeSkipKeyRef.current = '';
    isLiveStreamRef.current = false;
    setIsLiveStream(false);
    setActiveSkipInterval(undefined);
    setPendingSeekTime(null);
    setPlaybackError(null);
    setRawVideoDuration(0);
    setProbedDuration(0);
    setProbedAudioTracks([]);
    setProbedSubTracks([]);
    setProbedResolution('');
    setProbedDimensions(null);
    setProbedVideoCodec('');
    setVideoDimensions(null);
    setSelectedAudioTrackId(0);
    setSelectedSubtitleId('off');
    setBaseVttText(null);
    setActiveVttBlobUrl(null);

    const inspection = inspectStreamSource({
      url: rawLink,
      type: selectedStream?.type,
      headers: effectiveStreamHeaders,
    });

    const curBackendStatus = backendStatusRef.current;
    const isRemoteConnected = curBackendStatus === 'connected';
    const preferredProxyBase = isRemoteTranscodeHost
      ? isRemoteConnected && remoteBackendBase
        ? remoteBackendBase
        : netlifyFallbackBase || remoteBackendBase || ''
      : '';
    const hasProxyAvailable = isRemoteTranscodeHost
      ? Boolean(netlifyFallbackBase) || (Boolean(remoteBackendBase) && isRemoteConnected)
      : true;

    // Only lazily wake remote backend when the stream genuinely requires header injection
    if (
      isRemoteTranscodeHost &&
      inspection.requiresHeaderProxy &&
      remoteBackendBase &&
      curBackendStatus === 'idle'
    ) {
      void wakeBackendOnStartup();
    }

    const initialTransport = chooseInitialTransport({
      inspection,
      hasProxyAvailable,
    });

    setActiveProxyBase(preferredProxyBase);
    setActiveTranscodeBase(
      apiBaseUrlRef.current || (isRemoteTranscodeHost ? remoteBackendBase : ''),
    );
    // Direct-First: play original stream URL directly whenever custom header injection is not required
    setUseRawUrlFallback(initialTransport === 'direct');
    setDecoderMode('direct');
    setTranscodeRequestStart(0);
    transcodeOffsetRef.current = 0;
    setTranscodeOffset(0);

    const cachedResume =
      activeEpisode?.link
        ? cacheStorage.getObject<number>(`resume_${activeEpisode.link}`) || 0
        : 0;
    const cwMatch = activeEpisode?.link
      ? useContinueWatchingStore
          .getState()
          .items.find(
            it =>
              (it.episode?.link || '').trim() ===
              (activeEpisode.link || '').trim(),
          )
      : undefined;
    const savedResumePos = Math.max(
      cachedResume || 0,
      cwMatch?.position || 0,
    );
    const normalizedResume = savedResumePos > 5 ? savedResumePos : 0;
    latestPositionRef.current = normalizedResume;
    pausedAtPositionRef.current = normalizedResume;
  }, [
    selectedStream?.link,
    selectedStream?.server,
    selectedStream?.type,
    selectedStreamIndex,
    streamSelectionRevision,
    activeEpisode?.link,
  ]);

  // Effect B: Strictly non-destructive optional metadata probe (audio/subtitle track discovery).
  // Runs only when a backend with ffprobe is already available; NEVER wakes a cold backend or interrupts smooth native playback.
  useEffect(() => {
    const rawLink = selectedStream?.link?.trim() || '';
    if (
      !rawLink ||
      rawLink.startsWith('blob:') ||
      rawLink.startsWith('/api/') ||
      isHlsStream ||
      isDashStream ||
      probeAvailable !== true ||
      (isRemoteTranscodeHost &&
        (backendStatus !== 'connected' || !remoteBackendBase))
    ) {
      return;
    }

    if (hasProbedStreamRef.current) {
      return;
    }
    hasProbedStreamRef.current = true;

    let cancelled = false;
    const params = new URLSearchParams({url: rawLink});
    if (encodedStreamHeaders) {
      params.set('headers', encodedStreamHeaders);
    }

    const probeStreamWithFallback = async () => {
      const candidates = isRemoteTranscodeHost
        ? remoteProbeEndpointUnsupported || !remoteBackendBase
          ? []
          : [remoteBackendBase]
        : remoteProbeEndpointUnsupported || !remoteBackendBase
          ? ['']
          : ['', remoteBackendBase];
      for (const base of candidates) {
        try {
          const r = await fetch(`${base}/api/probe-stream?${params.toString()}`);
          const ct = (r.headers.get('content-type') || '').toLowerCase();
          if (r.ok && ct.includes('application/json')) {
            const info = await r.json();
            if (info && !info.error) {
              return {base, info};
            }
          } else if (base === remoteBackendBase && r.status === 404) {
            remoteProbeEndpointUnsupported = true;
          }
        } catch {
          // Transient error — ignore silently so direct playback is unaffected
        }
      }
      return null;
    };

    void probeStreamWithFallback().then(result => {
      if (cancelled || !result?.info) return;
      const {base, info} = result;
      apiBaseUrlRef.current = base;
      setApiBaseUrl(prev => (prev === base ? prev : base));
      if (typeof info.duration === 'number' && info.duration > 0) {
        setProbedDuration(info.duration);
      }
      if (info.height > 0) {
        setProbedResolution(`${info.height}p`);
        if (info.width > 0) {
          setProbedDimensions({width: info.width, height: info.height});
        }
      }
      if (info.videoCodec) {
        setProbedVideoCodec(String(info.videoCodec));
      }
      if (Array.isArray(info.audioTracks) && info.audioTracks.length > 0) {
        setProbedAudioTracks(
          info.audioTracks.map((a: any, idx: number) => ({
            id: idx,
            label: formatLang(a.language, `Audio ${idx + 1}`),
            detail: [
              a.codec?.toUpperCase(),
              a.channels ? `${a.channels}ch` : null,
              a.title,
            ]
              .filter(Boolean)
              .join(' · '),
            language: a.language,
            source: 'probed' as const,
          })),
        );
      }
      if (Array.isArray(info.subtitleTracks) && info.subtitleTracks.length > 0) {
        setProbedSubTracks(
          info.subtitleTracks.map((s: any, idx: number) => {
            const subParams = new URLSearchParams({
              url: rawLink,
              track: String(idx),
            });
            if (encodedStreamHeaders) {
              subParams.set('headers', encodedStreamHeaders);
            }
            return {
              id: `embedded-${idx}`,
              title: formatLang(s.language, `Subtitle ${idx + 1}`),
              detail: [s.codec?.toUpperCase(), s.title, 'Embedded']
                .filter(Boolean)
                .join(' · '),
              language: s.language || 'en',
              uri: `${base}/api/subtitle-extract?${subParams.toString()}`,
            };
          }),
        );
      }
      // Only escalate from direct to FFmpeg if audio codec is genuinely unplayable by browser (AC3/EAC3/DTS -> silent video)
      // or video codec is unsupported and the <video> element produced no video track at all.
      const codecDecision = probeBrowserCodecSupport(
        info.videoCodec,
        Array.isArray(info.audioTracks)
          ? info.audioTracks.map((a: any) => String(a.codec || ''))
          : [],
        String(info.formatName || ''),
      );
      const videoEl = videoRef.current;
      const missingVideoTrack = Boolean(
        videoEl &&
          videoEl.readyState >= 1 &&
          videoEl.videoWidth === 0 &&
          !codecDecision.videoSupported,
      );
      if (
        transcodeAvailableRef.current === true &&
        (codecDecision.incompatibleAudio || missingVideoTrack)
      ) {
        const targetMode: DecoderMode = !codecDecision.videoSupported ? 'sw' : 'hw';
        const curPos = Math.floor(
          latestPositionRef.current > 3
            ? latestPositionRef.current
            : videoEl?.currentTime || 0,
        );
        setDecoderMode(prev => {
          if (prev === 'direct') {
            restartTranscodeAt(curPos, desiredPlayingRef.current, base);
            return targetMode;
          }
          return prev;
        });
      }
    });

    return () => {
      cancelled = true;
    };
  }, [
    selectedStream?.link,
    streamSelectionRevision,
    encodedStreamHeaders,
    isHlsStream,
    isDashStream,
    probeAvailable,
    backendStatus,
    isRemoteTranscodeHost,
    remoteBackendBase,
    restartTranscodeAt,
  ]);

  // Refine transcodeOffset & subtitle start offset to the actual keyframe FFmpeg starts on when seeking in HW (-c:v copy) mode
  useEffect(() => {
    if (
      !isUsingTranscodeEngine ||
      decoderMode === 'sw' ||
      transcodeRequestStart <= 0 ||
      !selectedStream?.link ||
      isLocalBlob
    ) {
      return;
    }
    let cancelled = false;
    const expectedNonce = transcodeSeekNonceRef.current;
    const expectedReqStart = transcodeRequestStart;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4500);
    const transcodeBase =
      activeTranscodeBase ||
      apiBaseUrlRef.current ||
      (isRemoteTranscodeHost ? remoteBackendBase : '');
    const kfParams = new URLSearchParams({
      url: selectedStream.link.trim(),
      start: String(expectedReqStart),
    });
    if (encodedStreamHeaders) {
      kfParams.set('headers', encodedStreamHeaders);
    }
    fetch(`${transcodeBase}/api/resolve-keyframe?${kfParams.toString()}`, {
      signal: controller.signal,
    })
      .then(r => (r.ok ? r.json() : null))
      .then(data => {
        if (
          !cancelled &&
          transcodeSeekNonceRef.current === expectedNonce &&
          data &&
          typeof data.keyframeSec === 'number' &&
          Number.isFinite(data.keyframeSec) &&
          data.keyframeSec >= 0 &&
          Math.abs(data.keyframeSec - expectedReqStart) < 30
        ) {
          transcodeOffsetRef.current = data.keyframeSec;
          setTranscodeOffset(data.keyframeSec);
        }
      })
      .catch(() => {})
      .finally(() => clearTimeout(timer));

    return () => {
      cancelled = true;
      clearTimeout(timer);
      controller.abort();
    };
  }, [
    isUsingTranscodeEngine,
    decoderMode,
    transcodeRequestStart,
    transcodeSeekNonce,
    selectedStream?.link,
    isLocalBlob,
    activeTranscodeBase,
    isRemoteTranscodeHost,
    remoteBackendBase,
    encodedStreamHeaders,
  ]);

  const audioTracks = useMemo<AudioTrackItem[]>(() => {
    if (hlsAudioTracks.length > 0) return hlsAudioTracks;
    return probedAudioTracks;
  }, [hlsAudioTracks, probedAudioTracks]);

  const subtitleTracks = useMemo<SubtitleTrackItem[]>(() => {
    const ext = (externalSubs || []).map((sub, idx) => ({
      id: `ext-${idx}`,
      title: formatLang(sub.language, sub.title || `Subtitle ${idx + 1}`),
      detail: sub.title || 'External',
      language: sub.language || 'en',
      uri: sub.uri,
    }));
    return [...probedSubTracks, ...ext];
  }, [probedSubTracks, externalSubs]);

  const isSnapDeployConnected = backendStatus === 'connected';
  const streamProxyBase = activeProxyBase;
  const streamProxyBaseRef = useRef<string>(streamProxyBase);
  streamProxyBaseRef.current = streamProxyBase;
  const useRawUrlFallbackRef = useRef<boolean>(useRawUrlFallback);
  useRawUrlFallbackRef.current = useRawUrlFallback;
  const encodedStreamHeadersRef = useRef<string>(encodedStreamHeaders);
  encodedStreamHeadersRef.current = encodedStreamHeaders;

  const formatProxyFailureMessage = useCallback(
    (
      status: number,
      blockedReasonRaw: string,
      rawText: string,
      proxyLabel: string,
    ): {formatted: string; reason: string} => {
      const blockedReason = blockedReasonRaw.trim().toLowerCase();
      const detail = rawText.trim().slice(0, 180);
      const lowerDetail = detail.toLowerCase();
      if (
        blockedReason === 'cloudflare-challenge' ||
        detail.includes('<title>Just a moment...</title>') ||
        detail.includes('Cloudflare verification challenge') ||
        lowerDetail.includes('cf-browser-verification') ||
        lowerDetail.includes('challenges.cloudflare.com') ||
        lowerDetail.includes('attention required! | cloudflare')
      ) {
        return {
          reason: 'cloudflare-challenge',
          formatted: `Cloudflare verification challenge (HTTP ${status}) blocked the proxy server IP. Try switching server or opening in Vega Android / external player.`,
        };
      }
      if (
        status === 426 ||
        blockedReason === 'upstream-block' ||
        (status === 403 && detail.includes('nginx'))
      ) {
        return {
          reason: 'upstream-block',
          formatted: `Upstream CDN blocked the proxy server IP (HTTP ${status}) via ${proxyLabel}. Try switching server or opening in Vega Android / external player.`,
        };
      }
      if (blockedReason === 'zip-archive') {
        return {
          reason: 'zip-archive',
          formatted:
            'This server returned a compressed ZIP archive instead of a direct video stream. Switch server or open externally.',
        };
      }
      if (status === 415 || blockedReason === 'html-response') {
        return {
          reason: 'html-response',
          formatted:
            'Upstream returned an HTML webpage instead of a playable video stream. Try another server.',
        };
      }
      return {
        reason: blockedReason || `http-${status}`,
        formatted: `Stream failed with HTTP ${status}${detail ? `: ${detail}` : ''}`,
      };
    },
    [],
  );

  const inspectProxyFailure = useCallback(
    (
      targetDiagnosticUrl: string,
      expectedStreamLink?: string,
      updateStateOnComplete = true,
    ): Promise<string | null> => {
      if (!targetDiagnosticUrl || targetDiagnosticUrl.startsWith('blob:')) {
        return Promise.resolve(null);
      }

      const applyDiagnosticToState = (formatted: string) => {
        setPlaybackError(prev => {
          if (
            !prev ||
            (expectedStreamLink && selectedStream?.link !== expectedStreamLink)
          ) {
            return prev;
          }
          return formatted;
        });
      };

      const existing = inspectProxyPromiseRef.current;
      if (existing && existing.url === targetDiagnosticUrl) {
        if (updateStateOnComplete) {
          return existing.promise.then(formatted => {
            if (formatted) applyDiagnosticToState(formatted);
            return formatted;
          });
        }
        return existing.promise;
      }

      const run = (async (): Promise<string | null> => {
        try {
          const res = await fetch(targetDiagnosticUrl, {
            headers: {Range: 'bytes=0-1023'},
          });
          if (res.status < 400) return null;
          const blockedReason =
            res.headers.get('X-Proxy-Blocked-Reason') || '';
          const rawText = await res.text().catch(() => '');
          const {formatted, reason} = formatProxyFailureMessage(
            res.status,
            blockedReason,
            rawText,
            streamProxyBase || 'proxy backend',
          );
          lastProxyBlockedReasonRef.current = reason;
          lastProxyDiagnosticRef.current = formatted;
          if (updateStateOnComplete) {
            applyDiagnosticToState(formatted);
          }
          return formatted;
        } catch {
          return null;
        }
      })();

      inspectProxyPromiseRef.current = {
        url: targetDiagnosticUrl,
        promise: run,
      };
      return run;
    },
    [selectedStream?.link, streamProxyBase, formatProxyFailureMessage],
  );

  // Build resolved playback URL (frozen per transport attempt: ZERO dependency on async backendStatus/apiBaseUrl!)
  const resolvedVideoUrl = useMemo(() => {
    const rawLink = selectedStream?.link?.trim() || '';
    if (!rawLink) return '';
    if (rawLink.startsWith('blob:') || rawLink.startsWith('/api/')) {
      return rawLink;
    }

    // Direct-First: play original stream URL directly without proxy or FFmpeg whenever possible
    if (decoderMode === 'direct' && useRawUrlFallback) {
      return rawLink;
    }

    if (isHlsStream || isDashStream || decoderMode === 'direct') {
      return buildProxyStreamUrl(rawLink, activeProxyBase, encodedStreamHeaders);
    }

    // Fallback FFmpeg Remux ('hw') or Software Transcode ('sw') — only used on native decode failure or manual track/decoder switch
    return buildTranscodeStreamUrl({
      rawUrl: rawLink,
      transcodeBase: activeTranscodeBase,
      startSec: transcodeRequestStart,
      audioTrackId: selectedAudioTrackId,
      mode: decoderMode === 'sw' ? 'sw' : 'hw',
      nonce: transcodeSeekNonce,
      allowHevc: decoderMode !== 'sw' && isBrowserHevcSupported(),
      encodedHeaders: encodedStreamHeaders,
    });
  }, [
    selectedStream?.link,
    isHlsStream,
    isDashStream,
    decoderMode,
    useRawUrlFallback,
    activeProxyBase,
    activeTranscodeBase,
    transcodeRequestStart,
    transcodeSeekNonce,
    selectedAudioTrackId,
    encodedStreamHeaders,
  ]);

  const isCorsSafeVideoSource = useMemo(() => {
    if (!resolvedVideoUrl) return false;
    if (resolvedVideoUrl.startsWith('/') || resolvedVideoUrl.startsWith('blob:')) {
      return true;
    }
    if (typeof window !== 'undefined' && resolvedVideoUrl.startsWith(window.location.origin)) {
      return true;
    }
    if (remoteBackendBase && resolvedVideoUrl.startsWith(remoteBackendBase)) {
      return true;
    }
    if (netlifyFallbackBase && resolvedVideoUrl.startsWith(netlifyFallbackBase)) {
      return true;
    }
    return false;
  }, [resolvedVideoUrl, remoteBackendBase, netlifyFallbackBase]);

  // Escalate cleanly from direct -> proxy (with optional lazy wake on static host) -> remote proxy -> raw -> next server
  const escalateStreamTransportOnFailure = useCallback(
    (sourceType: 'hls' | 'dash') => {
      const tried = triedDecoderStagesRef.current;
      const curRaw = useRawUrlFallbackRef.current;

      if (curRaw && !isLocalBlob && !tried.has('proxy-after-direct')) {
        tried.add('proxy-after-direct');
        if (isRemoteTranscodeHost) {
          if (remoteBackendBase) {
            void ensureBackendAwakeForFeature(12000).then(ok => {
              if (ok) {
                setActiveProxyBase(remoteBackendBase);
                setUseRawUrlFallback(false);
              } else if (netlifyFallbackBase) {
                setActiveProxyBase(netlifyFallbackBase);
                setUseRawUrlFallback(false);
              } else {
                const switched = switchToNextStream();
                if (!switched) {
                  setPlaybackError(
                    `${sourceType.toUpperCase()} stream failed direct playback and remote proxy backend is unavailable.`,
                  );
                  setIsBuffering(false);
                }
              }
            });
            return true;
          }
          if (netlifyFallbackBase) {
            setActiveProxyBase(netlifyFallbackBase);
            setUseRawUrlFallback(false);
            return true;
          }
          return false;
        }
        setActiveProxyBase('');
        setUseRawUrlFallback(false);
        return true;
      }

      if (
        !curRaw &&
        Boolean(remoteBackendBase) &&
        streamProxyBaseRef.current !== remoteBackendBase &&
        !tried.has('remote-proxy')
      ) {
        tried.add('remote-proxy');
        void ensureBackendAwakeForFeature(12000).then(ok => {
          if (ok) {
            setActiveProxyBase(remoteBackendBase);
            setUseRawUrlFallback(false);
          } else if (!tried.has('raw-after-proxy') && !isLocalBlob) {
            tried.add('raw-after-proxy');
            setUseRawUrlFallback(true);
          }
        });
        return true;
      }

      if (!curRaw && !isLocalBlob && !tried.has('raw-after-proxy')) {
        tried.add('raw-after-proxy');
        if (lastProxyErrorUrlRef.current) {
          void inspectProxyFailure(
            lastProxyErrorUrlRef.current,
            selectedStream?.link,
            true,
          );
        }
        setUseRawUrlFallback(true);
        return true;
      }

      return false;
    },
    [
      isLocalBlob,
      isRemoteTranscodeHost,
      remoteBackendBase,
      netlifyFallbackBase,
      switchToNextStream,
      inspectProxyFailure,
      selectedStream?.link,
    ],
  );

  // Attach exactly ONE playback engine (dashjs | hlsjs | native-hls | native-html5)
  useEffect(() => {
    const video = videoRef.current;
    if (!video || !resolvedVideoUrl) return;

    if (!isCorsSafeVideoSource) {
      video.setAttribute('referrerpolicy', 'no-referrer');
    } else {
      video.removeAttribute('referrerpolicy');
    }

    // Atomic teardown of any previous engine before attaching a new one
    if (hlsRef.current) {
      hlsRef.current.destroy();
      hlsRef.current = null;
    }
    if (dashRef.current) {
      try {
        dashRef.current.reset();
      } catch {}
      dashRef.current = null;
    }

    setPlaybackError(null);
    setIsBuffering(true);
    pendingDirectResumeRef.current = 0;

    const engineKind = activeEngineKindRef.current;
    const cachedResumePos =
      activeEpisode?.link
        ? cacheStorage.getObject<number>(`resume_${activeEpisode.link}`) || 0
        : 0;
    const resumeTargetPos =
      latestPositionRef.current > 5
        ? latestPositionRef.current
        : cachedResumePos > 5
          ? cachedResumePos
          : 0;

    // Expose non-reactive diagnostic state for verification without causing React renders
    if (typeof window !== 'undefined') {
      (window as any).__vegaPlayerDebug = {
        engine: engineKind,
        transport:
          decoderMode === 'direct'
            ? useRawUrlFallback
              ? 'direct'
              : 'proxy'
            : decoderMode,
        resolvedUrl: resolvedVideoUrl,
        rawUrl: selectedStream?.link || '',
        episodeLink: activeEpisode?.link || '',
      };
    }

    if (engineKind === 'dashjs') {
      video.removeAttribute('src');
      const player = dashjs.MediaPlayer().create();
      dashRef.current = player;

      player.updateSettings({
        streaming: {
          enableManifestTimescaleMismatchFix: true,
          buffer: {
            bufferTimeAtTopQuality: 20,
            bufferTimeAtTopQualityLongForm: 30,
            fastSwitchEnabled: true,
            flushBufferAtTrackSwitch: true,
            enableSeekDecorrelationFix: true,
          },
          gaps: {
            jumpGaps: true,
            jumpLargeGaps: true,
          },
        },
      });

      player.addRequestInterceptor(async request => {
        if (
          useRawUrlFallbackRef.current ||
          !request.url ||
          request.url.startsWith('blob:') ||
          request.url.includes('/api/stream-proxy')
        ) {
          return request;
        }
        request.url = buildProxyStreamUrl(
          request.url,
          streamProxyBaseRef.current,
          encodedStreamHeadersRef.current,
        );
        return request;
      });

      player.on(dashjs.MediaPlayer.events.STREAM_INITIALIZED, () => {
        const isDyn =
          typeof player.isDynamic === 'function' ? Boolean(player.isDynamic()) : false;
        isLiveStreamRef.current = isDyn;
        setIsLiveStream(isDyn);

        const dashDur = Number(player.duration?.() || 0);
        if (!isDyn && Number.isFinite(dashDur) && dashDur > 0 && dashDur < 86400) {
          rawDurationRef.current = dashDur;
          setRawVideoDuration(dashDur);
        }

        const reps = player.getRepresentationsByType('video') || [];
        const levels: QualityOption[] = [
          {id: -1, label: 'Auto', detail: 'Adaptive bitrate'},
          ...reps.map((r, idx) => {
            const bps = r.bandwidth || (r.bitrateInKbit ? r.bitrateInKbit * 1000 : 0);
            return {
              id: idx,
              label: r.height ? `${r.height}p` : `Level ${idx + 1}`,
              detail: [
                bps
                  ? bps >= 1000000
                    ? `${(bps / 1000000).toFixed(1)} Mbps`
                    : `${Math.round(bps / 1000)} kbps`
                  : null,
                r.width && r.height ? `${r.width}x${r.height}` : null,
              ]
                .filter(Boolean)
                .join(' · '),
            };
          }),
        ];
        setQualityOptions(levels);

        const audioList = player.getTracksFor('audio') || [];
        if (audioList.length > 0) {
          setHlsAudioTracks(
            audioList.map((t, idx) => ({
              id: idx,
              label: formatLang(
                t.lang || undefined,
                t.labels?.[0]?.text || `Audio ${idx + 1}`,
              ),
              detail: t.codec || undefined,
              language: t.lang || undefined,
              source: 'hls' as const,
            })),
          );
          const currentTrack = player.getCurrentTrackFor('audio');
          const curIdx = currentTrack
            ? audioList.findIndex(t => t.index === currentTrack.index)
            : 0;
          setSelectedAudioTrackId(curIdx >= 0 ? curIdx : 0);
        }

        video.playbackRate = playbackSpeedRef.current;
        if (desiredPlayingRef.current) {
          video.play().catch(() => {});
        }
      });

      player.on(dashjs.MediaPlayer.events.CAN_PLAY, () => {
        setIsBuffering(false);
        setPlaybackError(null);
      });

      player.on(dashjs.MediaPlayer.events.PLAYBACK_SEEKED, () => {
        isSeekingRef.current = false;
        pendingSeekTargetRef.current = null;
        pendingSeekTimeRef.current = null;
        setPendingSeekTime(null);
        setIsBuffering(false);
      });

      player.on(dashjs.MediaPlayer.events.ERROR, (ev: any) => {
        const msg =
          ev?.error?.message || ev?.error || 'DASH manifest/segment error';
        if (resolvedVideoUrl.includes('/api/stream-proxy')) {
          lastProxyErrorUrlRef.current = resolvedVideoUrl;
        }
        if (escalateStreamTransportOnFailure('dash')) {
          return;
        }
        const diagUrl = lastProxyErrorUrlRef.current || resolvedVideoUrl;
        const failedLink = selectedStream?.link;
        const switched = switchToNextStream();
        if (!switched) {
          setPlaybackError(
            lastProxyDiagnosticRef.current ||
              `DASH Playback Error: ${String(msg)}`,
          );
          setIsBuffering(false);
          if (diagUrl && diagUrl.includes('/api/stream-proxy') && !lastProxyDiagnosticRef.current) {
            void inspectProxyFailure(diagUrl, failedLink, true);
          }
        }
      });

      player.initialize(
        video,
        resolvedVideoUrl,
        desiredPlayingRef.current,
        resumeTargetPos > 5 ? resumeTargetPos : undefined,
      );
    } else if (engineKind === 'hlsjs') {
      video.removeAttribute('src');
      const baseHlsCfg = createOptimizedHlsConfig({
        startPosition: resumeTargetPos > 5 ? resumeTargetPos : -1,
        isShortForm: false,
        xhrSetup: (xhr, reqUrl) => {
          if (
            !useRawUrlFallbackRef.current &&
            reqUrl &&
            !reqUrl.startsWith('blob:') &&
            !reqUrl.includes('/api/stream-proxy')
          ) {
            const proxied = buildProxyStreamUrl(
              reqUrl,
              streamProxyBaseRef.current,
              encodedStreamHeadersRef.current,
            );
            if (proxied) {
              xhr.open('GET', proxied, true);
            }
          }
        },
      });
      const hls = new Hls({
        ...baseHlsCfg,
        ...(useRawUrlFallback
          ? {
              manifestLoadingMaxRetry: 0,
              levelLoadingMaxRetry: 1,
              manifestLoadingRetryDelay: 250,
            }
          : {}),
      });
      hlsRef.current = hls;

      hls.loadSource(resolvedVideoUrl);
      hls.attachMedia(video);

      hls.on(Hls.Events.MANIFEST_PARSED, (_event, data) => {
        const levels: QualityOption[] = [
          {id: -1, label: 'Auto', detail: 'Adaptive bitrate'},
        ];
        data.levels.forEach((lvl, idx) => {
          const height = lvl.height ? `${lvl.height}p` : `Level ${idx + 1}`;
          const kbps = lvl.bitrate
            ? lvl.bitrate >= 1000000
              ? `${(lvl.bitrate / 1000000).toFixed(1)} Mbps`
              : `${Math.round(lvl.bitrate / 1000)} kbps`
            : undefined;
          levels.push({
            id: idx,
            label: height,
            detail: [
              kbps,
              lvl.width && lvl.height ? `${lvl.width}x${lvl.height}` : null,
            ]
              .filter(Boolean)
              .join(' · '),
          });
        });
        setQualityOptions(levels);

        if (hls.audioTracks && hls.audioTracks.length > 0) {
          setHlsAudioTracks(
            hls.audioTracks.map((t, idx) => ({
              id: idx,
              label: formatLang(t.lang, t.name || `Audio ${idx + 1}`),
              detail: t.name,
              language: t.lang,
              source: 'hls' as const,
            })),
          );
          setSelectedAudioTrackId(hls.audioTrack >= 0 ? hls.audioTrack : 0);
        }

        video.playbackRate = playbackSpeedRef.current;
        if (desiredPlayingRef.current) {
          video.play().catch(() => {});
        }
      });

      hls.on(Hls.Events.LEVEL_LOADED, (_event, data) => {
        const liveFlag = Boolean(data?.details?.live);
        if (liveFlag !== isLiveStreamRef.current) {
          isLiveStreamRef.current = liveFlag;
          setIsLiveStream(liveFlag);
        }
        const totalDur = Number(data?.details?.totalduration || 0);
        if (
          !liveFlag &&
          Number.isFinite(totalDur) &&
          totalDur > 0 &&
          totalDur < 86400
        ) {
          rawDurationRef.current = totalDur;
          setRawVideoDuration(totalDur);
        }
      });

      hls.on(Hls.Events.LEVEL_SWITCHED, () => {
        if (videoRef.current) {
          videoRef.current.playbackRate = playbackSpeedRef.current;
        }
      });

      hls.on(Hls.Events.AUDIO_TRACK_SWITCHED, () => {
        if (videoRef.current) {
          videoRef.current.playbackRate = playbackSpeedRef.current;
        }
      });

      hls.on(Hls.Events.AUDIO_TRACKS_UPDATED, (_event, data) => {
        setHlsAudioTracks(
          data.audioTracks.map((t, idx) => ({
            id: idx,
            label: formatLang(t.lang, t.name || `Audio ${idx + 1}`),
            detail: t.name,
            language: t.lang,
            source: 'hls' as const,
          })),
        );
      });

      let hlsMediaRecoverAttempts = 0;
      let hlsNetworkRecoverAttempts = 0;

      hls.on(Hls.Events.ERROR, (_event, data) => {
        if (!data.fatal) return;

        // Synchronously capture proxy HTTP failure info from hls.js XHR if present
        const net = data.networkDetails as XMLHttpRequest | undefined;
        if (net && typeof net.status === 'number' && net.status >= 400) {
          let blockedReason = '';
          try {
            if (typeof net.getResponseHeader === 'function') {
              blockedReason =
                net.getResponseHeader('X-Proxy-Blocked-Reason') || '';
            }
          } catch {}
          let rawText = '';
          try {
            if (
              (!net.responseType || net.responseType === 'text') &&
              typeof net.responseText === 'string'
            ) {
              rawText = net.responseText.trim();
            } else if (net.response instanceof ArrayBuffer) {
              rawText = new TextDecoder()
                .decode(net.response.slice(0, 512))
                .trim();
            }
          } catch {
            rawText = '';
          }
          const {formatted, reason} = formatProxyFailureMessage(
            net.status,
            blockedReason,
            rawText,
            streamProxyBaseRef.current || 'proxy backend',
          );
          lastProxyBlockedReasonRef.current = reason;
          lastProxyDiagnosticRef.current = formatted;
        }

        if (
          data.type === Hls.ErrorTypes.MEDIA_ERROR &&
          hlsMediaRecoverAttempts < 2
        ) {
          hlsMediaRecoverAttempts += 1;
          hls.recoverMediaError();
          return;
        }

        // When trying direct transport first, CORS blocks appear as status === 0
        // (and hotlink blocks as 401/403). Escalate immediately to proxy instead of
        // wasting 15-20s retrying a blocked origin.
        const isDirectOriginBlock =
          useRawUrlFallbackRef.current &&
          data.type === Hls.ErrorTypes.NETWORK_ERROR &&
          (!net ||
            net.status === 0 ||
            net.status === 401 ||
            net.status === 403);

        if (isDirectOriginBlock && escalateStreamTransportOnFailure('hls')) {
          return;
        }

        if (
          data.type === Hls.ErrorTypes.NETWORK_ERROR &&
          hlsNetworkRecoverAttempts < 2 &&
          (!net || net.status === 0 || net.status >= 500)
        ) {
          hlsNetworkRecoverAttempts += 1;
          const recoverAt =
            latestPositionRef.current > 1 ? latestPositionRef.current : -1;
          hls.startLoad(recoverAt);
          return;
        }

        const failedProxyUrl =
          data.url && data.url.includes('/api/stream-proxy')
            ? data.url
            : resolvedVideoUrl.includes('/api/stream-proxy')
              ? resolvedVideoUrl
              : '';
        if (failedProxyUrl) {
          lastProxyErrorUrlRef.current = failedProxyUrl;
        }

        if (escalateStreamTransportOnFailure('hls')) {
          return;
        }

        const diagUrl = lastProxyErrorUrlRef.current || resolvedVideoUrl;
        const failedLink = selectedStream?.link;
        const switched = switchToNextStream();
        if (!switched) {
          setPlaybackError(
            lastProxyDiagnosticRef.current ||
              `HLS Playback Error: ${data.details || 'Stream unreachable'}`,
          );
          setIsBuffering(false);
          if (diagUrl && diagUrl.includes('/api/stream-proxy') && !lastProxyDiagnosticRef.current) {
            void inspectProxyFailure(diagUrl, failedLink, true);
          }
        }
      });
    } else {
      // Native HLS (Safari/iOS) OR Native HTML5 (<video> MP4 / WebM / playable MKV / blob / fallback FFmpeg fMP4)
      setQualityOptions([
        {
          id: -1,
          label: 'Auto',
          detail: engineKind === 'native-hls' ? 'Native HLS' : 'Direct stream',
        },
      ]);
      setSelectedQualityId(-1);
      setHlsAudioTracks([]);

      pendingDirectResumeRef.current =
        !isUsingTranscodeEngine && resumeTargetPos > 5 ? resumeTargetPos : 0;
      video.src = resolvedVideoUrl;
      video.playbackRate = playbackSpeedRef.current;
    }

    return () => {
      if (hlsRef.current) {
        hlsRef.current.destroy();
        hlsRef.current = null;
      }
      if (dashRef.current) {
        try {
          dashRef.current.reset();
        } catch {}
        dashRef.current = null;
      }
    };
  }, [resolvedVideoUrl, streamSelectionRevision, activeEpisode?.link]);

  // Attach requestVideoFrameCallback monitor once to the stable <video> element (zero React re-renders!)
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    const handle = attachVideoFrameMonitor(video, 'player');
    frameMonitorRef.current = handle;
    return () => {
      handle.detach();
      frameMonitorRef.current = null;
    };
  }, []);

  useEffect(() => {
    frameMonitorRef.current?.reset();
  }, [resolvedVideoUrl]);

  // Stall watchdog for transcode HTTP streams (recovers silently if chunked pipe closed during a long pause)
  useEffect(() => {
    if (!isUsingTranscodeEngine || !isBuffering || playbackError) {
      return;
    }
    const checkPos = Math.floor(latestPositionRef.current);
    const key = `${transcodeSeekNonce}:${checkPos}`;
    const timer = window.setTimeout(() => {
      const video = videoRef.current;
      if (
        !video ||
        !desiredPlayingRef.current ||
        video.paused ||
        playbackError ||
        stallRecoveryKeyRef.current === key
      ) {
        return;
      }
      if (
        video.readyState < 3 ||
        video.ended ||
        Boolean(video.error)
      ) {
        stallRecoveryKeyRef.current = key;
        restartTranscodeAt(latestPositionRef.current, true);
      }
    }, 8000);
    return () => window.clearTimeout(timer);
  }, [
    isUsingTranscodeEngine,
    isBuffering,
    playbackError,
    transcodeSeekNonce,
    restartTranscodeAt,
  ]);

  // Wire Web Audio DelayNode lazily when user sets manual audioDelayMs > 0 on CORS-safe streams
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;

    if (delayNodeRef.current && audioCtxRef.current) {
      const sec = Math.max(0, Math.min(5, audioDelayMs / 1000));
      delayNodeRef.current.delayTime.setValueAtTime(
        sec,
        audioCtxRef.current.currentTime,
      );
      if (sec > 0 && audioCtxRef.current.state === 'suspended') {
        audioCtxRef.current.resume().catch(() => {});
      }
      return;
    }

    if (audioDelayMs <= 0 || !isCorsSafeVideoSource || mediaSourceConnectedRef.current) {
      return;
    }

    try {
      const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
      if (!AudioCtx) return;
      const ctx: AudioContext = audioCtxRef.current || new AudioCtx();
      const source = ctx.createMediaElementSource(video);
      const delay = ctx.createDelay(5.0);
      delay.delayTime.setValueAtTime(
        Math.max(0, Math.min(5, audioDelayMs / 1000)),
        ctx.currentTime,
      );
      source.connect(delay);
      delay.connect(ctx.destination);
      audioCtxRef.current = ctx;
      delayNodeRef.current = delay;
      mediaSourceConnectedRef.current = true;
      if (ctx.state === 'suspended') {
        ctx.resume().catch(() => {});
      }
    } catch {
      // Browser blocked MediaElementAudioSource; leave audio un-routed
    }
  }, [audioDelayMs, isCorsSafeVideoSource]);

  // Load and convert selected subtitle into base WebVTT text
  useEffect(() => {
    let active = true;

    async function loadSub() {
      if (selectedSubtitleId === 'off') {
        setBaseVttText(null);
        return;
      }
      const track = subtitleTracks.find(t => t.id === selectedSubtitleId);
      if (!track?.uri) {
        setBaseVttText(null);
        return;
      }

      try {
        let subText = '';
        if (track.uri.startsWith('blob:')) {
          const res = await fetch(track.uri);
          subText = await res.text();
        } else if (track.uri.includes('/api/subtitle-extract')) {
          let extractUrl = track.uri;
          if (isUsingTranscodeEngine && transcodeOffset > 0) {
            extractUrl = `${extractUrl}&start=${transcodeOffset.toFixed(3)}`;
          }
          const res = await fetch(extractUrl);
          subText = await res.text();
        } else {
          const subParams = new URLSearchParams({url: track.uri});
          if (encodedStreamHeaders) {
            subParams.set('headers', encodedStreamHeaders);
          }
          const bases = isRemoteTranscodeHost
            ? Array.from(
                new Set(
                  [
                    netlifyFallbackBase,
                    isSnapDeployConnected ? remoteBackendBase : '',
                  ].filter(Boolean),
                ),
              )
            : remoteBackendBase
              ? ['', remoteBackendBase]
              : [''];
          for (const base of bases) {
            try {
              const res = await fetch(
                `${base}/api/stream-proxy?${subParams.toString()}`,
              );
              if (res.ok) {
                const candidate = await res.text();
                if (
                  candidate &&
                  !candidate.trimStart().toLowerCase().startsWith('<!doctype') &&
                  !candidate.trimStart().toLowerCase().startsWith('<html')
                ) {
                  subText = candidate;
                  break;
                }
              }
            } catch {
              // Try next base
            }
          }
          if (!subText) {
            try {
              const proxiedSub = await proxyFetch('subtitle', track.uri, {
                method: 'GET',
                headers: effectiveStreamHeaders,
              });
              if (
                proxiedSub.status >= 200 &&
                proxiedSub.status < 300 &&
                proxiedSub.bodyText &&
                !proxiedSub.bodyText.trimStart().toLowerCase().startsWith('<html')
              ) {
                subText = proxiedSub.bodyText;
              }
            } catch {
              // Ignore subtitle proxy fallback failure
            }
          }
        }
        if (!active || !subText) {
          if (active) setBaseVttText(null);
          return;
        }
        const vtt = subText.trimStart().startsWith('WEBVTT')
          ? subText
          : convertSrtToVtt(subText);
        setBaseVttText(vtt);
      } catch {
        if (active) setBaseVttText(null);
      }
    }

    loadSub();
    return () => {
      active = false;
    };
  }, [
    selectedSubtitleId,
    subtitleTracks,
    isUsingTranscodeEngine,
    transcodeOffset,
    encodedStreamHeaders,
  ]);

  // Apply subtitleDelayMs cleanly without re-fetching subtitle source
  useEffect(() => {
    if (!baseVttText) {
      setActiveVttBlobUrl(null);
      return;
    }
    const shifted = shiftVttTimestamps(baseVttText, subtitleDelayMs);
    const blob = new Blob([shifted], {type: 'text/vtt'});
    const url = URL.createObjectURL(blob);
    setActiveVttBlobUrl(url);
    return () => {
      URL.revokeObjectURL(url);
    };
  }, [baseVttText, subtitleDelayMs]);

  // Auto-hide controls after 3.5s of inactivity
  useEffect(() => {
    if (!showControls || !isPlaying) return;
    const timer = setTimeout(() => {
      if (!settingsOpen && !episodeDrawerOpen) {
        setShowControls(false);
      }
    }, 3500);
    return () => clearTimeout(timer);
  }, [showControls, isPlaying, settingsOpen, episodeDrawerOpen]);

  // Close player sheets on Escape key
  useEffect(() => {
    if (!settingsOpen && !episodeDrawerOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setSettingsOpen(false);
        setEpisodeDrawerOpen(false);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [settingsOpen, episodeDrawerOpen]);

  // Countdown Sleep Timer
  useEffect(() => {
    if (typeof sleepOption !== 'number' || sleepOption <= 0) {
      setSleepMinutesLeft(null);
      return;
    }
    setSleepMinutesLeft(sleepOption);
    const interval = setInterval(() => {
      setSleepMinutesLeft(prev => {
        if (prev === null || prev <= 1) {
          videoRef.current?.pause();
          setSleepOption('off');
          showToast('Sleep timer paused playback');
          return null;
        }
        return prev - 1;
      });
    }, 60 * 1000);
    return () => clearInterval(interval);
  }, [sleepOption, showToast]);

  const seekTo = useCallback(
    (targetSec: number) => {
      const video = videoRef.current;
      if (!video) return;

      const range = getSeekableTimelineRange(video, {
        probedDuration: duration,
        hls: hlsRef.current,
        dash: dashRef.current,
        isTranscode: isUsingTranscodeEngine,
      });
      const maxDur = range.isLive ? range.end : range.duration;
      const clamped = clampSeekTargetToRange(targetSec, range);
      seekSeqRef.current += 1;

      if (isUsingTranscodeEngine) {
        const currentOffset = transcodeOffsetRef.current;
        const relTarget = clamped - currentOffset;
        const canSeekInsideCurrentStream =
          !video.error &&
          !video.ended &&
          video.readyState >= 2 &&
          relTarget >= 0 &&
          isTimeInBufferedRanges(video, relTarget);

        if (canSeekInsideCurrentStream) {
          isSeekingRef.current = true;
          pendingSeekTargetRef.current = clamped;
          pendingSeekTimeRef.current = clamped;
          setPendingSeekTime(clamped);
          latestPositionRef.current = clamped;
          pausedAtPositionRef.current = clamped;
          video.currentTime = relTarget;
          rawTimeRef.current = relTarget;
          syncTimelineDom();
          persistProgressNow(clamped, maxDur, true);
        } else {
          restartTranscodeAt(clamped, desiredPlayingRef.current);
          persistProgressNow(clamped, maxDur, true);
        }
        return;
      }

      if (activeEngineKindRef.current === 'dashjs' && dashRef.current) {
        isSeekingRef.current = true;
        pendingSeekTargetRef.current = clamped;
        pendingSeekTimeRef.current = clamped;
        setPendingSeekTime(clamped);
        setIsBuffering(true);
        latestPositionRef.current = clamped;
        pausedAtPositionRef.current = clamped;
        try {
          if (range.isLive) {
            dashRef.current.seek(Math.max(0, clamped - range.start));
          } else {
            dashRef.current.seek(clamped);
          }
        } catch {
          video.currentTime = clamped;
        }
        rawTimeRef.current = clamped;
        syncTimelineDom();
        if (!range.isLive) {
          persistProgressNow(clamped, maxDur, true);
        }
        return;
      }

      if (video.readyState === 0) {
        pendingDirectResumeRef.current = clamped;
        pendingSeekTargetRef.current = clamped;
        pendingSeekTimeRef.current = clamped;
        setPendingSeekTime(clamped);
        latestPositionRef.current = clamped;
        pausedAtPositionRef.current = clamped;
        syncTimelineDom();
        return;
      }

      if (
        !isHlsStream &&
        !range.isLive &&
        video.seekable &&
        video.seekable.length > 0
      ) {
        const maxSeekable = video.seekable.end(video.seekable.length - 1);
        if (maxSeekable < 2 && clamped > 5) {
          if (transcodeAvailableRef.current === true && !isLocalBlob) {
            setDecoderMode('hw');
            restartTranscodeAt(clamped, desiredPlayingRef.current);
            persistProgressNow(clamped, maxDur, true);
            showToast('Direct server lacks range seek — switching to HW Remux');
            return;
          }
          isSeekingRef.current = false;
          pendingSeekTargetRef.current = null;
          pendingSeekTimeRef.current = null;
          setPendingSeekTime(null);
          rawTimeRef.current = video.currentTime;
          syncTimelineDom();
          showToast('Seeking is not supported by this server — try switching server');
          return;
        }
      }

      lastRequestedDirectSeekRef.current = !isHlsStream && !range.isLive ? clamped : 0;
      isSeekingRef.current = true;
      pendingSeekTargetRef.current = clamped;
      pendingSeekTimeRef.current = clamped;
      setPendingSeekTime(clamped);
      setIsBuffering(true);
      latestPositionRef.current = clamped;
      pausedAtPositionRef.current = clamped;
      video.currentTime = clamped;
      rawTimeRef.current = clamped;
      syncTimelineDom();
      if (!range.isLive) {
        persistProgressNow(clamped, maxDur, true);
      }
    },
    [
      duration,
      isUsingTranscodeEngine,
      persistProgressNow,
      restartTranscodeAt,
      isHlsStream,
      isLocalBlob,
      showToast,
      syncTimelineDom,
    ],
  );

  const seekBy = useCallback(
    (deltaSec: number, side?: 'left' | 'right') => {
      seekTo(getCurrentEffectiveTime() + deltaSec);
      if (side) {
        setSkipFeedback({side, seconds: Math.abs(deltaSec)});
        setTimeout(() => setSkipFeedback(null), 650);
      }
    },
    [getCurrentEffectiveTime, seekTo],
  );

  const togglePlay = () => {
    const video = videoRef.current;
    if (!video) return;
    if (video.paused) {
      desiredPlayingRef.current = true;
      if (isUsingTranscodeEngine) {
        const currentOffset = transcodeOffsetRef.current;
        const engineNow = currentOffset + video.currentTime;
        const expectedPos = Math.max(
          pausedAtPositionRef.current,
          latestPositionRef.current,
        );
        const pipeReset = isSuspiciousTranscodeReset({
          isTranscode: true,
          videoCurrentTime: video.currentTime,
          transcodeOffset: currentOffset,
          lastConfirmedEffectivePos: expectedPos,
        });
        if (
          video.error ||
          video.ended ||
          video.readyState < 2 ||
          pipeReset ||
          (expectedPos > currentOffset + 3 && engineNow + 3 < expectedPos)
        ) {
          restartTranscodeAt(expectedPos, true);
          return;
        }
      }
      // For direct, HLS, and DASH streams, <video>.currentTime is the canonical timeline:
      // NEVER overwrite it on resume!
      video.play().catch(() => {
        if (isUsingTranscodeEngine && latestPositionRef.current > 0) {
          restartTranscodeAt(latestPositionRef.current, true);
        }
      });
    } else {
      desiredPlayingRef.current = false;
      video.pause();
    }
  };
  const togglePlayRef = useRef<() => void>(() => {});
  togglePlayRef.current = togglePlay;
  const seekByRef = useRef<(delta: number, side?: 'left' | 'right') => void>(() => {});
  seekByRef.current = seekBy;

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.isContentEditable)
      ) {
        return;
      }
      if (settingsOpen || episodeDrawerOpen) return;

      if (e.key === ' ' || e.key === 'k' || e.key === 'K') {
        e.preventDefault();
        if (target && target.tagName === 'BUTTON') {
          target.blur();
        }
        togglePlayRef.current();
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        seekByRef.current(-seekInterval, 'left');
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        seekByRef.current(seekInterval, 'right');
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [settingsOpen, episodeDrawerOpen, seekInterval]);
  const cycleDecoderMode = () => {
    const savedPos = Math.floor(
      latestPositionRef.current || getCurrentEffectiveTime(),
    );
    const order: DecoderMode[] = ['direct', 'hw', 'sw'];
    const next = order[(order.indexOf(decoderMode) + 1) % order.length];
    if (next === 'direct') {
      pendingDirectResumeRef.current = savedPos;
      setTranscodeRequestStart(0);
      transcodeOffsetRef.current = 0;
      setTranscodeOffset(0);
      setDecoderMode('direct');
      showToast('Switched to Direct Stream');
      return;
    }
    if (transcodeAvailableRef.current !== true) {
      if (isRemoteTranscodeHost && remoteBackendBase) {
        showToast('Waking FFmpeg backend...');
        void ensureBackendAwakeForFeature(12000).then(ok => {
          if (ok) {
            setTranscodeAvailable(true);
            setApiBaseUrl(remoteBackendBase);
            apiBaseUrlRef.current = remoteBackendBase;
            restartTranscodeAt(savedPos, desiredPlayingRef.current, remoteBackendBase);
            setDecoderMode(next);
            showToast(
              next === 'hw'
                ? 'Switched to HW Decoder (FFmpeg Remux)'
                : 'Switched to SW Decoder (FFmpeg Transcode)',
            );
          } else {
            showToast('FFmpeg backend unavailable — staying on Direct Stream');
          }
        });
        return;
      }
      showToast('FFmpeg backend unavailable — staying on Direct Stream');
      return;
    }
    restartTranscodeAt(savedPos, desiredPlayingRef.current);
    setDecoderMode(next);
    const label =
      next === 'hw'
        ? 'HW Decoder (FFmpeg Remux)'
        : 'SW Decoder (FFmpeg Transcode)';
    showToast(`Switched to ${label}`);
  };

  const handleToggleFullscreen = () => {
    const el = containerRef.current;
    if (!el) return;
    if (!document.fullscreenElement) {
      el.requestFullscreen?.().then(() => setIsFullscreen(true)).catch(() => {});
    } else {
      document.exitFullscreen?.().then(() => setIsFullscreen(false)).catch(() => {});
    }
  };

  const handleTogglePip = async () => {
    const video = videoRef.current;
    if (!video) return;
    try {
      if (document.pictureInPictureElement) {
        await document.exitPictureInPicture();
      } else if ((video as any).requestPictureInPicture) {
        await (video as any).requestPictureInPicture();
      }
    } catch {
      showToast('Picture-in-Picture is not supported for this stream');
    }
  };

  const handleSelectQuality = (levelId: number) => {
    setSelectedQualityId(levelId);
    if (hlsRef.current) {
      hlsRef.current.currentLevel = levelId;
    } else if (dashRef.current) {
      if (levelId < 0) {
        dashRef.current.updateSettings({
          streaming: {abr: {autoSwitchBitrate: {video: true}}},
        });
      } else {
        dashRef.current.updateSettings({
          streaming: {abr: {autoSwitchBitrate: {video: false}}},
        });
        dashRef.current.setRepresentationForTypeByIndex('video', levelId, true);
      }
    }
  };

  const handleSelectAudioTrack = (track: AudioTrackItem) => {
    const savedPos = Math.floor(
      latestPositionRef.current || getCurrentEffectiveTime(),
    );
    setSelectedAudioTrackId(track.id);
    if (track.source === 'hls' && hlsRef.current) {
      hlsRef.current.audioTrack = track.id;
    } else if (track.source === 'hls' && dashRef.current) {
      const audioTracksList = dashRef.current.getTracksFor('audio') || [];
      if (audioTracksList[track.id]) {
        dashRef.current.setCurrentTrack(audioTracksList[track.id]);
      }
    } else {
      // Switch audio track via transcode engine at current position
      if (decoderMode === 'direct') {
        setDecoderMode('hw');
      }
      restartTranscodeAt(savedPos, desiredPlayingRef.current);
    }
    showToast(`Audio: ${track.label}`);
    setSettingsOpen(false);
  };

  const handleChangeSpeed = (speed: number) => {
    const rounded = Math.max(0.25, Math.min(2.0, Math.round(speed * 20) / 20));
    setPlaybackSpeed(rounded);
    playbackSpeedRef.current = rounded;
    settingsStorage.setPlaybackSpeed(rounded);
    if (videoRef.current) {
      videoRef.current.playbackRate = rounded;
    }
  };

  const cycleResizeMode = () => {
    const idx = PLAYER_RESIZE_MODES.findIndex(m => m.mode === resizeMode);
    const nextItem = PLAYER_RESIZE_MODES[(idx + 1) % PLAYER_RESIZE_MODES.length];
    setResizeMode(nextItem.mode);
    settingsStorage.setDefaultResizeMode(nextItem.mode);
    showToast(`Resize: ${nextItem.label}`);
  };

  const handleUploadLocalSubtitle = (
    e: React.ChangeEvent<HTMLInputElement>,
  ) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const blobUrl = URL.createObjectURL(file);
    const newSub = {
      title: file.name,
      language: 'local',
      type: 'text/vtt' as const,
      uri: blobUrl,
    };
    const nextSubs = [...externalSubs, newSub];
    setExternalSubs(nextSubs);
    setSelectedSubtitleId(`ext-${nextSubs.length - 1}`);
    setSettingsOpen(false);
    showToast(`Loaded subtitle: ${file.name}`);
  };

  const handlePickLocalVideo = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const blobUrl = URL.createObjectURL(file);
    setDecoderMode('direct');
    setTranscodeRequestStart(0);
    setTranscodeOffset(0);
    setSelectedStream({
      server: `Local: ${file.name}`,
      link: blobUrl,
      type: 'mp4',
    });
    setSettingsOpen(false);
    showToast(`Playing local file: ${file.name}`);
  };

  const openSettingsTab = (tab: SettingsTab) => {
    setActiveTab(tab);
    setSettingsOpen(true);
  };

  const allSkipIntervals = useMemo(() => {
    const raw =
      selectedStream.skip || activeEpisode?.skip || routeParams.skip || [];
    return raw
      .map(s => ({
        from: s.startTime ?? s.from ?? 0,
        to: s.endTime ?? s.to ?? 0,
        label: s.type || s.title || 'Skip',
      }))
      .filter(s => s.to > s.from);
  }, [selectedStream.skip, activeEpisode?.skip, routeParams.skip]);

  const updateActiveSkipForTime = useCallback(
    (pos: number) => {
      let nextMatched:
        | {label: string; startTime: number; endTime: number}
        | undefined;
      let nextKey = '';
      for (const sk of allSkipIntervals) {
        if (pos >= sk.from && pos < sk.to) {
          nextMatched = {
            label: sk.label,
            startTime: sk.from,
            endTime: sk.to,
          };
          nextKey = `${sk.label}:${sk.from}:${sk.to}`;
          break;
        }
      }
      if (nextKey !== activeSkipKeyRef.current) {
        activeSkipKeyRef.current = nextKey;
        setActiveSkipInterval(nextMatched);
      }
    },
    [allSkipIntervals],
  );

  const hasNextEpisode =
    Boolean(routeParams.linkList) &&
    episodeIndex + 1 < routeParams.linkList.length;

  const videoFitClass =
    resizeMode === 'cover'
      ? 'w-full h-full object-cover transform-gpu'
      : resizeMode === 'zoom'
        ? 'w-full h-full object-cover scale-[1.22] transform-gpu'
        : resizeMode === 'stretch'
          ? 'w-full h-full object-fill transform-gpu'
          : resizeMode === 'contain'
            ? 'w-full h-full object-none transform-gpu'
            : 'w-full h-full object-contain transform-gpu';

  const resizeLabel =
    PLAYER_RESIZE_MODES.find(m => m.mode === resizeMode)?.label || 'Fit';

  const selectedAudioLabel =
    audioTracks.find(t => t.id === selectedAudioTrackId)?.label || 'Auto';

  const selectedSubLabel =
    selectedSubtitleId === 'off'
      ? 'None'
      : subtitleTracks.find(t => t.id === selectedSubtitleId)?.title || 'Sub';

  const serverQualityLabel =
    selectedQualityId >= 0
      ? qualityOptions.find(q => q.id === selectedQualityId)?.label || 'Server'
      : selectedStream.quality
        ? `${selectedStream.quality}p`
        : probedResolution || selectedStream.server || 'Server';

  const snapshotEffectiveTime = getCurrentEffectiveTime();
  const progressPercent =
    duration > 0
      ? Math.min(100, Math.max(0, (snapshotEffectiveTime / duration) * 100))
      : 0;

  const bufferedPercent =
    duration > 0
      ? Math.min(
          100,
          Math.max(
            0,
            ((isUsingTranscodeEngine
              ? transcodeOffset + bufferedEndRef.current
              : bufferedEndRef.current) /
              duration) *
              100,
          ),
        )
      : 0;

  // Absolute URL for external players (VLC, MX Player, Outplayer, etc.).
  // When the proxy server IP is blocked (HTTP 403 Cloudflare / HTTP 426 CDN), route external players to the raw URL
  // so the user's device IP handles playback instead of re-hitting the blocked serverless IP.
  const absoluteDirectStreamUrl = useMemo(() => {
    if (!selectedStream?.link) return '';
    const originBase = isRemoteTranscodeHost
      ? (isSnapDeployConnected ? remoteBackendBase : netlifyFallbackBase) ||
        remoteBackendBase ||
        netlifyFallbackBase ||
        window.location.origin
      : window.location.origin;
    if (selectedStream.link.startsWith('http')) {
      const proxyBlocked =
        lastProxyBlockedReasonRef.current === 'cloudflare-challenge' ||
        lastProxyBlockedReasonRef.current === 'upstream-block';
      const hasCustomHeaders = Boolean(encodedStreamHeaders);
      if (!hasCustomHeaders || proxyBlocked) return selectedStream.link;
      return `${originBase}/api/stream-proxy?url=${encodeURIComponent(
        selectedStream.link,
      )}&headers=${encodeURIComponent(encodedStreamHeaders)}`;
    }
    return `${originBase}${selectedStream.link}`;
  }, [
    selectedStream?.link,
    encodedStreamHeaders,
    remoteBackendBase,
    isRemoteTranscodeHost,
    playbackError,
  ]);

  return (
    <div
      ref={containerRef}
      onMouseMove={() => {
        if (!isLocked) setShowControls(true);
      }}
      onClick={() => {
        if (isLocked) {
          setShowUnlockPill(true);
          setTimeout(() => setShowUnlockPill(false), 3000);
        } else {
          setShowControls(prev => !prev);
        }
      }}
      className="fixed inset-0 z-50 bg-black flex items-center justify-center overflow-hidden select-none">
      {/* Hidden File Inputs */}
      <input
        ref={subFileInputRef}
        type="file"
        accept=".srt,.vtt,.ass,.ssa"
        className="hidden"
        onChange={handleUploadLocalSubtitle}
      />
      <input
        ref={localVideoInputRef}
        type="file"
        accept="video/*,.mkv,.mp4,.webm"
        className="hidden"
        onChange={handlePickLocalVideo}
      />

      {/* HTML5 Video Element */}
      <video
        ref={videoRef}
        crossOrigin={isCorsSafeVideoSource ? 'anonymous' : undefined}
        className={videoFitClass}
        preload="auto"
        playsInline
        onLoadedMetadata={e => {
          const v = e.currentTarget;
          if (v.videoWidth > 0 && v.videoHeight > 0) {
            setVideoDimensions({width: v.videoWidth, height: v.videoHeight});
          }
          if (v.duration === Infinity && !isUsingTranscodeEngine) {
            isLiveStreamRef.current = true;
            setIsLiveStream(true);
          } else if (
            v.duration &&
            Number.isFinite(v.duration) &&
            v.duration < 86400 &&
            Math.abs(v.duration - rawDurationRef.current) > 0.25
          ) {
            rawDurationRef.current = v.duration;
            setRawVideoDuration(v.duration);
          }
          if (
            activeEngineKindRef.current === 'native-html5' ||
            activeEngineKindRef.current === 'native-hls'
          ) {
            const resumeTarget = pendingDirectResumeRef.current;
            if (
              !isUsingTranscodeEngine &&
              !isLiveStreamRef.current &&
              resumeTarget > 5 &&
              resumeTarget < (v.duration || Infinity) - 5
            ) {
              const canSeekNow =
                !v.seekable ||
                v.seekable.length === 0 ||
                v.seekable.end(v.seekable.length - 1) >= resumeTarget;
              if (canSeekNow) {
                pendingDirectResumeRef.current = 0;
                isSeekingRef.current = true;
                pendingSeekTargetRef.current = resumeTarget;
                pendingSeekTimeRef.current = resumeTarget;
                setPendingSeekTime(resumeTarget);
                v.currentTime = resumeTarget;
              }
            }
            v.playbackRate = playbackSpeedRef.current;
            if (desiredPlayingRef.current) {
              v.play().catch(() => {});
            } else {
              setIsBuffering(false);
            }
          }
        }}
        onLoadedData={e => {
          const v = e.currentTarget;
          if (
            v.duration &&
            Number.isFinite(v.duration) &&
            v.duration < 86400 &&
            Math.abs(v.duration - rawDurationRef.current) > 0.25
          ) {
            rawDurationRef.current = v.duration;
            setRawVideoDuration(v.duration);
          }
          if (isUsingTranscodeEngine && v.readyState >= 2) {
            isSeekingRef.current = false;
            pendingSeekTargetRef.current = null;
            pendingSeekTimeRef.current = null;
            setPendingSeekTime(null);
            setIsBuffering(false);
          }
        }}
        onDurationChange={e => {
          const v = e.currentTarget;
          if (v.duration === Infinity && !isUsingTranscodeEngine) {
            isLiveStreamRef.current = true;
            setIsLiveStream(true);
            return;
          }
          if (
            v.duration &&
            Number.isFinite(v.duration) &&
            v.duration < 86400 &&
            Math.abs(v.duration - rawDurationRef.current) > 0.25
          ) {
            rawDurationRef.current = v.duration;
            setRawVideoDuration(v.duration);
          }
        }}
        onSeeking={() => {
          isSeekingRef.current = true;
        }}
        onSeeked={e => {
          const v = e.currentTarget;
          const actualRaw = v.currentTime;
          isSeekingRef.current = false;
          setIsBuffering(false);

          if (
            !isUsingTranscodeEngine &&
            !isHlsStream &&
            !isDashStream &&
            !isLiveStreamRef.current
          ) {
            const requested = lastRequestedDirectSeekRef.current;
            lastRequestedDirectSeekRef.current = 0;
            if (
              requested > 15 &&
              actualRaw < 5 &&
              Math.abs(actualRaw - requested) > 15
            ) {
              pendingSeekTargetRef.current = null;
              pendingSeekTimeRef.current = null;
              setPendingSeekTime(null);
              if (transcodeAvailableRef.current === true && !isLocalBlob) {
                setDecoderMode('hw');
                restartTranscodeAt(requested, desiredPlayingRef.current);
                showToast('Server rejected direct seek — switching to HW Remux');
                return;
              }
              rawTimeRef.current = actualRaw;
              latestPositionRef.current = actualRaw;
              pausedAtPositionRef.current = actualRaw;
              syncTimelineDom();
              showToast('Seeking is not supported by this server — try switching server');
              return;
            }
          }

          pendingSeekTargetRef.current = null;
          pendingSeekTimeRef.current = null;
          setPendingSeekTime(null);
          rawTimeRef.current = actualRaw;
          const effectiveActual = isUsingTranscodeEngine
            ? transcodeOffsetRef.current + actualRaw
            : actualRaw;
          latestPositionRef.current = effectiveActual;
          pausedAtPositionRef.current = effectiveActual;
          syncTimelineDom();
          updateActiveSkipForTime(effectiveActual);
          if (!isLiveStreamRef.current) {
            const effectiveDur =
              probedDuration ||
              (Number.isFinite(v.duration) && v.duration < 86400 ? v.duration : 0);
            persistProgressNow(effectiveActual, effectiveDur, true);
          }
        }}
        onPlay={e => {
          const v = e.currentTarget;
          setIsPlaying(true);
          desiredPlayingRef.current = true;
          v.playbackRate = playbackSpeedRef.current;
          if (audioCtxRef.current?.state === 'suspended') {
            audioCtxRef.current.resume().catch(() => {});
          }
          // ONLY guard chunked FFmpeg transcode pipes against browser reload-to-0 resets (BUG B).
          // For direct, HLS, and DASH streams, NEVER overwrite v.currentTime on play!
          if (isUsingTranscodeEngine && !isSeekingRef.current) {
            const currentOffset = transcodeOffsetRef.current;
            const nowPos = currentOffset + v.currentTime;
            const expectedPos = Math.max(
              pausedAtPositionRef.current,
              latestPositionRef.current,
            );
            const pipeReset = isSuspiciousTranscodeReset({
              isTranscode: true,
              videoCurrentTime: v.currentTime,
              transcodeOffset: currentOffset,
              lastConfirmedEffectivePos: expectedPos,
            });
            if (
              pipeReset ||
              (expectedPos > currentOffset + 3 && nowPos + 3 < expectedPos)
            ) {
              restartTranscodeAt(expectedPos, true);
            }
          }
        }}
        onPause={e => {
          setIsPlaying(false);
          const v = e.currentTarget;
          if (!isSeekingRef.current && pendingSeekTargetRef.current === null) {
            const currentOffset = transcodeOffsetRef.current;
            const pipeReset = isSuspiciousTranscodeReset({
              isTranscode: isUsingTranscodeEngine,
              videoCurrentTime: v.currentTime,
              transcodeOffset: currentOffset,
              lastConfirmedEffectivePos: latestPositionRef.current,
            });
            const pos =
              v.error || v.readyState === 0 || pipeReset
                ? latestPositionRef.current
                : isUsingTranscodeEngine
                  ? currentOffset + v.currentTime
                  : v.currentTime;
            latestPositionRef.current = pos;
            pausedAtPositionRef.current = pos;
            if (!pipeReset) {
              rawTimeRef.current = v.currentTime;
            }
            syncTimelineDom();
            if (!isLiveStreamRef.current) {
              const effectiveDur =
                probedDuration ||
                (Number.isFinite(v.duration) && v.duration < 86400 ? v.duration : 0);
              persistProgressNow(pos, effectiveDur, true);
            }
          }
        }}
        onWaiting={() => setIsBuffering(true)}
        onStalled={() => {
          if (desiredPlayingRef.current && !videoRef.current?.paused) {
            setIsBuffering(true);
          }
        }}
        onPlaying={e => {
          const v = e.currentTarget;
          setIsBuffering(false);
          setPlaybackError(null);
          stallRecoveryKeyRef.current = '';
          v.playbackRate = playbackSpeedRef.current;
          const currentOffset = transcodeOffsetRef.current;
          const effectiveNow = isUsingTranscodeEngine
            ? currentOffset + v.currentTime
            : v.currentTime;
          if (
            !v.seeking &&
            (pendingSeekTargetRef.current === null ||
              Math.abs(effectiveNow - pendingSeekTargetRef.current) < 3.5 ||
              isUsingTranscodeEngine)
          ) {
            isSeekingRef.current = false;
            pendingSeekTargetRef.current = null;
            pendingSeekTimeRef.current = null;
            setPendingSeekTime(null);
          }
        }}
        onCanPlay={e => {
          const v = e.currentTarget;
          setIsBuffering(false);
          if (
            !isUsingTranscodeEngine &&
            (activeEngineKindRef.current === 'native-html5' ||
              activeEngineKindRef.current === 'native-hls') &&
            !isLiveStreamRef.current &&
            pendingDirectResumeRef.current > 5
          ) {
            const target = pendingDirectResumeRef.current;
            pendingDirectResumeRef.current = 0;
            if (
              Math.abs(v.currentTime - target) > 3 &&
              target < (v.duration || Infinity) - 5
            ) {
              isSeekingRef.current = true;
              pendingSeekTargetRef.current = target;
              pendingSeekTimeRef.current = target;
              setPendingSeekTime(target);
              v.currentTime = target;
            }
          }
          if (isUsingTranscodeEngine) {
            isSeekingRef.current = false;
            pendingSeekTargetRef.current = null;
            pendingSeekTimeRef.current = null;
            setPendingSeekTime(null);
          }
        }}
        onTimeUpdate={e => {
          const v = e.currentTarget;
          if (
            !isLiveStreamRef.current &&
            v.duration &&
            Number.isFinite(v.duration) &&
            v.duration < 86400 &&
            Math.abs(v.duration - rawDurationRef.current) > 0.25
          ) {
            rawDurationRef.current = v.duration;
            setRawVideoDuration(v.duration);
          }
          if (v.buffered.length > 0) {
            let activeBufEnd = v.buffered.end(v.buffered.length - 1);
            for (let i = 0; i < v.buffered.length; i++) {
              if (
                v.currentTime >= v.buffered.start(i) - 0.5 &&
                v.currentTime <= v.buffered.end(i) + 0.5
              ) {
                activeBufEnd = v.buffered.end(i);
                break;
              }
            }
            bufferedEndRef.current = activeBufEnd;
          }
          if (v.seeking || isSeekingRef.current) {
            return;
          }

          const currentOffset = transcodeOffsetRef.current;
          // CRITICAL BUG B GUARD: If chunked FFmpeg pipe dropped & browser reset currentTime -> 0,
          // DO NOT clobber latestPositionRef (e.g. 18:00) with transcodeOffset (5:00)!
          if (
            isSuspiciousTranscodeReset({
              isTranscode: isUsingTranscodeEngine,
              videoCurrentTime: v.currentTime,
              transcodeOffset: currentOffset,
              lastConfirmedEffectivePos: latestPositionRef.current,
            })
          ) {
            if (desiredPlayingRef.current && !v.paused) {
              restartTranscodeAt(latestPositionRef.current, true);
            }
            return;
          }

          const effectiveNow = isUsingTranscodeEngine
            ? currentOffset + v.currentTime
            : v.currentTime;

          // Only clear pendingSeekTargetRef once playback has genuinely arrived near the seek target
          if (pendingSeekTargetRef.current !== null) {
            if (Math.abs(effectiveNow - pendingSeekTargetRef.current) < 2.5) {
              pendingSeekTargetRef.current = null;
              pendingSeekTimeRef.current = null;
              setPendingSeekTime(null);
            } else {
              return;
            }
          }

          rawTimeRef.current = v.currentTime;
          const effectiveDur =
            probedDuration ||
            (Number.isFinite(v.duration) && v.duration < 86400 ? v.duration : 0);

          latestPositionRef.current = effectiveNow;
          if (!v.paused) {
            pausedAtPositionRef.current = effectiveNow;
          }
          if (typeof window !== 'undefined' && (window as any).__vegaPlayerDebug) {
            (window as any).__vegaPlayerDebug.effectiveTime = effectiveNow;
            (window as any).__vegaPlayerDebug.bufferedAheadSec = getBufferedAheadSec(v);
            (window as any).__vegaPlayerDebug.isLive = isLiveStreamRef.current;
          }
          syncTimelineDom();
          updateActiveSkipForTime(effectiveNow);
          if (!isLiveStreamRef.current) {
            persistProgressNow(effectiveNow, effectiveDur, false);
          }
        }}
        onEnded={() => {
          if (sleepOption === 'episode') {
            setSleepOption('off');
            showToast('Sleep timer: Paused at end of episode');
            return;
          }
          if (activeEpisode?.link) {
            cacheStorage.setBool(`watched_${activeEpisode.link}`, true);
            const nextEp = hasNextEpisode
              ? routeParams.linkList[episodeIndex + 1]
              : undefined;
            finishEpisode(
              routeParams.infoUrl || routeParams.primaryTitle || '',
              activeEpisode,
              nextEp,
            );
            if (
              hasNextEpisode &&
              settingsStorage.isAutoPlayNextEpisodeEnabled()
            ) {
              setEpisodeIndex(i => i + 1);
            }
          }
        }}
        onError={e => {
          const isWebpageCandidate =
            isLikelyWebpageUrl(selectedStream?.link || '') ||
            selectedStream?.type?.toLowerCase() === 'iframe';
          const tried = triedDecoderStagesRef.current;
          const mediaErrCode = e.currentTarget.error?.code;
          const isMkvContainer = streamInspection.isMkv;
          const recoveryPos = Math.floor(
            latestPositionRef.current > 3
              ? latestPositionRef.current
              : pausedAtPositionRef.current > 3
                ? pausedAtPositionRef.current
                : getCurrentEffectiveTime(),
          );

          if (resolvedVideoUrl.includes('/api/stream-proxy')) {
            lastProxyErrorUrlRef.current = resolvedVideoUrl;
          }

          if (!isWebpageCandidate && !isLocalBlob) {
            // Stage 1: If direct playback failed (e.g., CORS / 403 / referer check), fall back to /api/stream-proxy
            if (
              decoderMode === 'direct' &&
              useRawUrlFallback &&
              !tried.has('proxy-after-direct')
            ) {
              tried.add('proxy-after-direct');
              pendingDirectResumeRef.current = recoveryPos;
              if (isRemoteTranscodeHost) {
                if (remoteBackendBase) {
                  void ensureBackendAwakeForFeature(12000).then(ok => {
                    if (ok) {
                      setActiveProxyBase(remoteBackendBase);
                      setUseRawUrlFallback(false);
                    } else if (netlifyFallbackBase) {
                      setActiveProxyBase(netlifyFallbackBase);
                      setUseRawUrlFallback(false);
                    } else {
                      const switched = switchToNextStream();
                      if (!switched) {
                        setPlaybackError(
                          'Direct stream failed and remote proxy backend is unavailable.',
                        );
                        setIsBuffering(false);
                      }
                    }
                  });
                  return;
                }
                if (netlifyFallbackBase) {
                  setActiveProxyBase(netlifyFallbackBase);
                  setUseRawUrlFallback(false);
                  return;
                }
              } else {
                setActiveProxyBase('');
                setUseRawUrlFallback(false);
                return;
              }
            }

            // Stage 2: If proxying on non-remote failed and a remote backend is configured, try remote backend proxy
            if (
              decoderMode === 'direct' &&
              !useRawUrlFallback &&
              Boolean(remoteBackendBase) &&
              streamProxyBase !== remoteBackendBase &&
              !tried.has('remote-proxy')
            ) {
              tried.add('remote-proxy');
              pendingDirectResumeRef.current = recoveryPos;
              void ensureBackendAwakeForFeature(12000).then(ok => {
                if (ok) {
                  setActiveProxyBase(remoteBackendBase);
                  setUseRawUrlFallback(false);
                }
              });
              return;
            }

            // Stage 3: Only escalate to FFmpeg remux ('hw') for non-HLS/non-DASH when native playback/decode failed
            if (
              decoderMode === 'direct' &&
              !isHlsStream &&
              !isDashStream &&
              transcodeAvailableRef.current === true &&
              !tried.has('hw')
            ) {
              tried.add('hw');
              restartTranscodeAt(recoveryPos, desiredPlayingRef.current);
              setDecoderMode('hw');
              showToast('Native playback unsupported — switching to HW Remux...');
              return;
            }

            // Stage 4: Escalate to software H.264 transcode ('sw') only if HW remux failed (e.g., HEVC on non-HEVC browser)
            if (
              decoderMode !== 'sw' &&
              !isHlsStream &&
              !isDashStream &&
              transcodeAvailableRef.current === true &&
              !tried.has('sw')
            ) {
              tried.add('sw');
              restartTranscodeAt(recoveryPos, desiredPlayingRef.current);
              setDecoderMode('sw');
              showToast('Switching to SW H.264 Decoder...');
              return;
            }

            // Stage 5: If we started on proxy (custom headers) and proxy failed (e.g., Cloudflare IP block), try direct raw URL
            if (!useRawUrlFallback && !tried.has('raw-after-proxy')) {
              tried.add('raw-after-proxy');
              if (lastProxyErrorUrlRef.current) {
                void inspectProxyFailure(
                  lastProxyErrorUrlRef.current,
                  selectedStream?.link,
                  true,
                );
              }
              pendingDirectResumeRef.current = recoveryPos;
              setTranscodeRequestStart(0);
              transcodeOffsetRef.current = 0;
              setTranscodeOffset(0);
              setDecoderMode('direct');
              setUseRawUrlFallback(true);
              return;
            }
          }

          const failedStreamLink = selectedStream?.link;
          const diagUrl =
            lastProxyErrorUrlRef.current || resolvedVideoUrl;
          const recentWafBlock = getRecentProviderWafBlock();
          const switched = switchToNextStream();
          if (!switched) {
            const codecOrContainerUnsupported =
              isMkvContainer &&
              transcodeAvailable === false &&
              (mediaErrCode === 3 || mediaErrCode === 4);
            const fallbackWafMsg =
              isWebpageCandidate && recentWafBlock
                ? `Cloudflare verification challenge (HTTP ${recentWafBlock.status}) blocked the proxy server IP while resolving streams from ${recentWafBlock.url}. Open the source link directly in your browser (uses your device IP), switch server, or open in Vega Android.`
                : isWebpageCandidate
                  ? 'This server links to an HTML download/locker page instead of a direct video stream. Open the source link directly in your browser, switch server, or open externally.'
                  : codecOrContainerUnsupported
                    ? 'This .mkv video or its audio/video codec (e.g., HEVC/AC3/EAC3) is not supported natively in this browser and server-side FFmpeg transcoding is unavailable on the active backend. Try an HLS/MP4 server, configure a live FFmpeg backend in Settings, or open in Vega Android / External Player.'
                    : 'Stream failed to load or format is unsupported. Try switching server or opening in an external player.';
            setPlaybackError(lastProxyDiagnosticRef.current || fallbackWafMsg);
            setIsBuffering(false);
            if (diagUrl && diagUrl.includes('/api/stream-proxy') && !lastProxyDiagnosticRef.current) {
              void inspectProxyFailure(diagUrl, failedStreamLink, true);
            }
          }
        }}>
        {activeVttBlobUrl && (
          <track
            kind="subtitles"
            src={activeVttBlobUrl}
            srcLang="en"
            label="Subtitles"
            default
          />
        )}
      </video>

      {/* Double-Tap Left / Right Gesture Zones */}
      {!isLocked && (
        <>
          <div
            onDoubleClick={e => {
              e.stopPropagation();
              seekBy(-seekInterval, 'left');
            }}
            className="absolute left-0 top-16 bottom-28 w-1/4 z-10"
          />
          <div
            onDoubleClick={e => {
              e.stopPropagation();
              seekBy(seekInterval, 'right');
            }}
            className="absolute right-0 top-16 bottom-28 w-1/4 z-10"
          />
        </>
      )}

      {/* Double-Tap Skip Feedback Overlay */}
      {skipFeedback && (
        <div
          className={`absolute top-1/2 -translate-y-1/2 z-30 px-5 py-3 rounded-full bg-black/70 text-white font-bold text-sm flex items-center gap-2 pointer-events-none animate-pulse ${
            skipFeedback.side === 'left' ? 'left-12' : 'right-12'
          }`}>
          {skipFeedback.side === 'left' ? (
            <>
              <RotateCcw size={18} />
              <span>-{skipFeedback.seconds}s</span>
            </>
          ) : (
            <>
              <span>+{skipFeedback.seconds}s</span>
              <RotateCw size={18} />
            </>
          )}
        </div>
      )}

      {/* Vega Toast Banner */}
      {toastMessage && (
        <div
          className="absolute top-16 left-1/2 -translate-x-1/2 z-50 px-4 py-2 rounded-full text-xs font-semibold text-white shadow-xl pointer-events-none"
          style={{backgroundColor: 'rgba(20,20,20,0.92)', border: '1px solid rgba(255,255,255,0.12)'}}>
          {toastMessage}
        </div>
      )}

      {/* Initial Stream Resolution Loading Screen (Matches Vega App) */}
      {streamLoading && !streamError && !playbackError && (
        <div className="absolute inset-0 bg-black flex flex-col items-center justify-center z-30">
          <button
            onClick={e => {
              e.stopPropagation();
              goBack();
            }}
            className="absolute top-4 left-4 w-11 h-11 rounded-full bg-white/10 hover:bg-white/20 flex items-center justify-center text-white cursor-pointer">
            <ArrowLeft size={22} />
          </button>
          <div
            className="w-12 h-12 rounded-full border-4 border-t-transparent animate-spin mb-3"
            style={{borderColor: colors.primary, borderTopColor: 'transparent'}}
          />
          <p className="text-sm font-bold text-white">
            Resolving streams...
          </p>
          <p className="text-xs text-white/60 mt-1">
            {activeEpisode?.title || routeParams.primaryTitle}
          </p>
        </div>
      )}

      {/* Playback Error Overlay */}
      {(streamError || playbackError) && (
        <div
          onClick={e => e.stopPropagation()}
          className="absolute inset-0 z-40 flex items-center justify-center bg-black/85 p-6">
          <div
            className="max-w-md w-full rounded-3xl p-6 border text-center"
            style={{
              backgroundColor: '#171717',
              borderColor: '#333333',
            }}>
            <AlertTriangle
              size={36}
              className="mx-auto mb-3"
              style={{color: colors.error}}
            />
            <h3 className="text-lg font-bold mb-1 text-white">
              Playback Error
            </h3>
            <p className="text-xs leading-relaxed mb-5 text-white/70">
              {streamError instanceof Error
                ? streamError.message
                : playbackError || 'Could not resolve playable stream.'}
            </p>
            <div className="flex flex-wrap items-center justify-center gap-2.5">
              <button
                onClick={goBack}
                className="px-4 py-2 rounded-full text-xs font-semibold border border-white/20 text-white cursor-pointer">
                Go Back
              </button>
              {streams.length > 1 && (
                <button
                  onClick={() => openSettingsTab('server')}
                  className="px-4 py-2 rounded-full text-xs font-semibold bg-[#292929] text-white cursor-pointer">
                  Switch Server ({streams.length})
                </button>
              )}
              {selectedStream?.link && (
                <button
                  onClick={() => openSettingsTab('external')}
                  className="px-4 py-2 rounded-full text-xs font-semibold bg-[#292929] text-white cursor-pointer">
                  External Player
                </button>
              )}
              {selectedStream?.link &&
                /^https?:\/\//i.test(selectedStream.link) &&
                (isLikelyWebpageUrl(selectedStream.link) ||
                  selectedStream.type?.toLowerCase() === 'iframe' ||
                  lastProxyBlockedReasonRef.current === 'cloudflare-challenge' ||
                  Boolean(getRecentProviderWafBlock())) && (
                  <a
                    href={selectedStream.link}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="px-4 py-2 rounded-full text-xs font-semibold bg-[#292929] hover:bg-[#333333] text-white inline-flex items-center gap-1.5">
                    <ExternalLink size={13} />
                    <span>Open Source in Browser</span>
                  </a>
                )}
              {isRemoteTranscodeHost && backendStatus === 'unavailable' && (
                <button
                  onClick={async () => {
                    await retryBackendConnection();
                    setPlaybackError(null);
                    refetchStreams();
                  }}
                  className="px-4 py-2 rounded-full text-xs font-semibold bg-[#292929] text-white cursor-pointer">
                  Wake Backend
                </button>
              )}
              <button
                onClick={() => {
                  setPlaybackError(null);
                  refetchStreams();
                }}
                className="px-5 py-2 rounded-full text-xs font-bold flex items-center gap-1.5 cursor-pointer"
                style={{
                  backgroundColor: colors.primary,
                  color: colors.onPrimary,
                }}>
                <RefreshCw size={14} />
                <span>Retry</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Unlock Button when Player is Locked (Exact Vega top-right lock pill) */}
      {isLocked && showUnlockPill && (
        <button
          onClick={e => {
            e.stopPropagation();
            setIsLocked(false);
            setShowControls(true);
            showToast('Player unlocked');
          }}
          className="absolute top-3 right-5 z-50 p-3 rounded-full bg-black/75 border border-white/15 text-white flex items-center gap-2 text-xs font-semibold cursor-pointer">
          <Lock size={18} />
          <span>Tap to Unlock</span>
        </button>
      )}

      {/* Floating Skip Intro / Recap / Credits Button (Exact Vega position: bottom 95, right 28) */}
      {activeSkipInterval && !streamLoading && !isLocked && (
        <button
          onClick={e => {
            e.stopPropagation();
            seekTo(activeSkipInterval.endTime);
          }}
          className="absolute bottom-24 right-7 z-30 px-5 py-2.5 rounded-full font-bold text-xs shadow-2xl flex items-center gap-1.5 transition-transform active:scale-95 cursor-pointer"
          style={{
            backgroundColor: colors.primary,
            color: colors.onPrimary,
          }}>
          <SkipForward size={14} fill="currentColor" />
          <span>Skip {activeSkipInterval.label}</span>
        </button>
      )}

      {/* ==================== VEGA MEDIA CONSOLE OVERLAY ==================== */}
      {showControls && !isLocked && !streamLoading && (
        <div
          onClick={e => e.stopPropagation()}
          className="absolute inset-0 z-20 flex flex-col justify-between bg-black/45 pointer-events-none">
          {/* 1. TOP ROW: Vega Title Pill (Left) + Vega Top Control Pill (Right) */}
          <div className="flex items-start justify-between gap-3 m-3 sm:m-4 pointer-events-auto">
            {/* Left: Vega Title Pill */}
            <div
              className="flex items-center gap-2.5 pl-2 pr-5 py-1.5 rounded-[28px] max-w-[60%] sm:max-w-[65%]"
              style={{backgroundColor: 'rgba(0,0,0,0.62)'}}>
              <button
                onClick={goBack}
                className="w-9 h-9 rounded-full hover:bg-white/10 flex items-center justify-center text-white shrink-0 cursor-pointer"
                title="Back">
                <ArrowLeft size={20} />
              </button>
              <div className="min-w-0">
                <h2 className="text-xs sm:text-sm font-bold text-white truncate">
                  {activeEpisode?.title ||
                    routeParams.secondaryTitle ||
                    routeParams.primaryTitle ||
                    'Now Playing'}
                </h2>
                <p className="text-[11px] text-white/70 truncate">
                  {[
                    routeParams.primaryTitle,
                    routeParams.seasonTitle,
                    selectedStream.server,
                    isUsingTranscodeEngine
                      ? decoderMode === 'sw'
                        ? 'SW H.264'
                        : 'HW Remux'
                      : null,
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </p>
              </div>
            </div>

            {/* Right: Vega Top PlayerControlBar Pill (Decoder, Sleep, Lock, External, Volume) */}
            <div className="flex items-center gap-2">
              {/* Volume Quick Control (Desktop & Tablet) */}
              <div
                className="hidden md:flex items-center gap-2 px-3 py-1.5 rounded-[28px]"
                style={{backgroundColor: 'rgba(0,0,0,0.62)'}}>
                <button
                  onClick={() => {
                    const nextMuted = !isMuted;
                    setIsMuted(nextMuted);
                    if (videoRef.current) videoRef.current.muted = nextMuted;
                  }}
                  className="text-white/90 hover:text-white cursor-pointer">
                  {isMuted || volume === 0 ? (
                    <VolumeX size={18} />
                  ) : (
                    <Volume2 size={18} />
                  )}
                </button>
                <input
                  type="range"
                  min={0}
                  max={1}
                  step={0.05}
                  value={isMuted ? 0 : volume}
                  onChange={e => {
                    const v = parseFloat(e.target.value);
                    setVolume(v);
                    setIsMuted(v === 0);
                    if (videoRef.current) {
                      videoRef.current.volume = v;
                      videoRef.current.muted = v === 0;
                    }
                  }}
                  className="w-16 accent-white cursor-pointer h-1"
                />
              </div>

              {/* Vega Top Control Pill */}
              <div
                className="flex items-center gap-1 px-2 py-1 rounded-[28px]"
                style={{backgroundColor: 'rgba(0,0,0,0.62)'}}>
                {/* Decoder Button (HW / SW / DIR badge just like Vega Android) */}
                {!isLocalBlob && !isHlsStream && (
                  <button
                    data-testid="player-decoder-btn"
                    onClick={cycleDecoderMode}
                    className="relative p-2 rounded-full hover:bg-white/10 text-white flex items-center justify-center cursor-pointer"
                    title="Switch Video Decoder (HW Remux / SW Transcode / Direct)">
                    <Cpu size={20} />
                    <span className="absolute -bottom-0.5 -right-0.5 px-1 py-[1px] rounded bg-[#141414] border border-white/70 text-[8px] font-extrabold text-white leading-none">
                      {decoderMode === 'hw'
                        ? 'HW'
                        : decoderMode === 'sw'
                          ? 'SW'
                          : 'DIR'}
                    </span>
                  </button>
                )}

                {/* Sleep Timer Button */}
                {showSleepTimerBtn && (
                  <button
                    onClick={() => openSettingsTab('sleep')}
                    className="relative p-2 rounded-full hover:bg-white/10 text-white flex items-center justify-center cursor-pointer"
                    title="Sleep timer">
                    <Moon size={20} />
                    {sleepOption !== 'off' && (
                      <span
                        className="absolute -bottom-0.5 -right-0.5 px-1 rounded text-[8px] font-bold text-black"
                        style={{backgroundColor: colors.primary}}>
                        {sleepOption === 'episode'
                          ? 'EP'
                          : `${sleepMinutesLeft ?? sleepOption}m`}
                      </span>
                    )}
                  </button>
                )}

                {/* Lock Player Button */}
                <button
                  onClick={() => {
                    setIsLocked(true);
                    setShowUnlockPill(true);
                    setTimeout(() => setShowUnlockPill(false), 2500);
                  }}
                  className="p-2 rounded-full hover:bg-white/10 text-white flex items-center justify-center cursor-pointer"
                  title="Lock player">
                  <Unlock size={20} />
                </button>

                {/* External Player / Cast Button */}
                <button
                  onClick={() => openSettingsTab('external')}
                  className="p-2 rounded-full hover:bg-white/10 text-white flex items-center justify-center cursor-pointer"
                  title="Open in External Player / Copy Stream Link">
                  <ExternalLink size={19} />
                </button>
              </div>
            </div>
          </div>

          {/* 2. CENTER ROW: Vega SeekControls & PlayPause */}
          <div className="flex items-center justify-center gap-12 sm:gap-20 pointer-events-auto">
            {!hideSeekButtons && (
              <button
                onClick={() => seekBy(-seekInterval, 'left')}
                className="relative w-14 h-14 rounded-full hover:bg-white/10 active:scale-95 flex items-center justify-center text-white/95 transition-transform cursor-pointer"
                title={`Rewind ${seekInterval}s`}>
                <RotateCcw size={38} strokeWidth={1.75} />
                <span className="absolute text-[10px] font-extrabold mt-0.5">
                  {seekInterval}
                </span>
              </button>
            )}

            <button
              data-testid="player-play-pause-btn"
              onClick={togglePlay}
              className="w-20 h-20 rounded-full hover:bg-white/10 active:scale-95 flex items-center justify-center text-white transition-transform cursor-pointer">
              {isBuffering ? (
                <div
                  className="w-14 h-14 rounded-full border-4 border-t-transparent animate-spin"
                  style={{
                    borderColor: colors.primary,
                    borderTopColor: 'transparent',
                  }}
                />
              ) : isPlaying ? (
                <Pause size={56} fill="rgba(255,255,255,0.95)" strokeWidth={0} />
              ) : (
                <Play
                  size={56}
                  fill="rgba(255,255,255,0.95)"
                  strokeWidth={0}
                  className="ml-1"
                />
              )}
            </button>

            {!hideSeekButtons && (
              <button
                onClick={() => seekBy(seekInterval, 'right')}
                className="relative w-14 h-14 rounded-full hover:bg-white/10 active:scale-95 flex items-center justify-center text-white/95 transition-transform cursor-pointer"
                title={`Forward ${seekInterval}s`}>
                <RotateCw size={38} strokeWidth={1.75} />
                <span className="absolute text-[10px] font-extrabold mt-0.5">
                  {seekInterval}
                </span>
              </button>
            )}
          </div>

          {/* 3. BOTTOM AREA: Vega Seekbar + Vega Bottom Pill Control Bar */}
          <div className="w-full px-3 sm:px-6 pb-3 space-y-2.5 pointer-events-auto">
            {/* Vega Seekbar Row */}
            <div className="flex items-center justify-center gap-3 px-2 sm:px-8">
              <button
                ref={currentTimeLabelRef}
                onClick={() => setShowTimeRemaining(prev => !prev)}
                className="text-xs font-light tracking-wider text-[#b3b3b3] min-w-[48px] text-right cursor-pointer tabular-nums">
                {formatTime(snapshotEffectiveTime, duration >= 3600)}
              </button>

              {/* Interactive Seek Track */}
              <div
                ref={seekTrackRef}
                data-testid="player-seek-track"
                onPointerDown={e => {
                  if (!seekTrackRef.current) return;
                  const range = getSeekableTimelineRange(videoRef.current, {
                    probedDuration: duration,
                    hls: hlsRef.current,
                    dash: dashRef.current,
                    isTranscode: isUsingTranscodeEngine,
                  });
                  if (range.duration <= 0) return;
                  seekScrubDraggingRef.current = true;
                  seekScrubCommittedRef.current = false;
                  try {
                    e.currentTarget.setPointerCapture(e.pointerId);
                  } catch {}
                  const rect = seekTrackRef.current.getBoundingClientRect();
                  const ratio = Math.max(
                    0,
                    Math.min(1, (e.clientX - rect.left) / rect.width),
                  );
                  setHoverLeftPx(e.clientX - rect.left);
                  setHoverTime(range.start + ratio * range.duration);
                }}
                onPointerMove={e => {
                  if (!seekTrackRef.current) return;
                  const range = getSeekableTimelineRange(videoRef.current, {
                    probedDuration: duration,
                    hls: hlsRef.current,
                    dash: dashRef.current,
                    isTranscode: isUsingTranscodeEngine,
                  });
                  if (range.duration <= 0) return;
                  const rect = seekTrackRef.current.getBoundingClientRect();
                  const ratio = Math.max(
                    0,
                    Math.min(1, (e.clientX - rect.left) / rect.width),
                  );
                  setHoverLeftPx(e.clientX - rect.left);
                  setHoverTime(range.start + ratio * range.duration);
                }}
                onPointerUp={e => {
                  if (!seekScrubDraggingRef.current) return;
                  seekScrubDraggingRef.current = false;
                  seekScrubCommittedRef.current = true;
                  try {
                    e.currentTarget.releasePointerCapture(e.pointerId);
                  } catch {}
                  if (!seekTrackRef.current) return;
                  const range = getSeekableTimelineRange(videoRef.current, {
                    probedDuration: duration,
                    hls: hlsRef.current,
                    dash: dashRef.current,
                    isTranscode: isUsingTranscodeEngine,
                  });
                  if (range.duration <= 0) return;
                  const rect = seekTrackRef.current.getBoundingClientRect();
                  const ratio = Math.max(
                    0,
                    Math.min(1, (e.clientX - rect.left) / rect.width),
                  );
                  seekTo(range.start + ratio * range.duration);
                }}
                onPointerCancel={() => {
                  seekScrubDraggingRef.current = false;
                }}
                onMouseMove={e => {
                  if (!seekTrackRef.current) return;
                  const range = getSeekableTimelineRange(videoRef.current, {
                    probedDuration: duration,
                    hls: hlsRef.current,
                    dash: dashRef.current,
                    isTranscode: isUsingTranscodeEngine,
                  });
                  if (range.duration <= 0) return;
                  const rect = seekTrackRef.current.getBoundingClientRect();
                  const ratio = Math.max(
                    0,
                    Math.min(1, (e.clientX - rect.left) / rect.width),
                  );
                  setHoverLeftPx(e.clientX - rect.left);
                  setHoverTime(range.start + ratio * range.duration);
                }}
                onMouseLeave={() => {
                  if (!seekScrubDraggingRef.current) {
                    setHoverTime(null);
                  }
                }}
                onClick={e => {
                  if (seekScrubCommittedRef.current) {
                    seekScrubCommittedRef.current = false;
                    return;
                  }
                  if (!seekTrackRef.current) return;
                  const range = getSeekableTimelineRange(videoRef.current, {
                    probedDuration: duration,
                    hls: hlsRef.current,
                    dash: dashRef.current,
                    isTranscode: isUsingTranscodeEngine,
                  });
                  if (range.duration <= 0) return;
                  const rect = seekTrackRef.current.getBoundingClientRect();
                  const ratio = Math.max(
                    0,
                    Math.min(1, (e.clientX - rect.left) / rect.width),
                  );
                  seekTo(range.start + ratio * range.duration);
                }}
                className="relative flex-1 h-6 flex items-center cursor-pointer group touch-none">
                {/* Hover Timestamp Preview Pill (Exact Vega Seekbar preview) */}
                {hoverTime !== null && (duration > 0 || isLiveStream) && (
                  <div
                    className="absolute bottom-7 -translate-x-1/2 px-2.5 py-1 rounded-md bg-black/90 border border-white/15 text-[11px] font-semibold text-white whitespace-nowrap pointer-events-none z-20"
                    style={{left: hoverLeftPx}}>
                    {(() => {
                      const formatted = formatTime(hoverTime, duration >= 3600);
                      const diff = Math.round(hoverTime - getCurrentEffectiveTime());
                      if (Math.abs(diff) < 1) return formatted;
                      const sign = diff > 0 ? '+' : '-';
                      return `${formatted} (${sign}${formatTime(Math.abs(diff))})`;
                    })()}
                  </div>
                )}

                {/* Track Background */}
                <div className="relative w-full h-[3px] group-hover:h-[5px] bg-white/30 rounded-full overflow-hidden transition-all">
                  {/* Buffered Bar */}
                  <div
                    ref={bufferedBarRef}
                    className="absolute inset-y-0 left-0 bg-[#dedede]/70"
                    style={{width: `${bufferedPercent}%`}}
                  />
                  {/* Active Fill Bar */}
                  <div
                    ref={progressBarRef}
                    className="absolute inset-y-0 left-0"
                    style={{
                      width: `${progressPercent}%`,
                      backgroundColor: colors.primary,
                    }}
                  />
                  {/* Skip Interval Black Ticks (Intro/Recap/Credits) */}
                  {duration > 0 &&
                    allSkipIntervals.map((sk, idx) => (
                      <React.Fragment key={idx}>
                        {sk.from > 0 && sk.from < duration && (
                          <div
                            className="absolute top-0 bottom-0 w-[3px] bg-black z-10"
                            style={{left: `${(sk.from / duration) * 100}%`}}
                          />
                        )}
                        {sk.to > 0 && sk.to < duration && (
                          <div
                            className="absolute top-0 bottom-0 w-[3px] bg-black z-10"
                            style={{left: `${(sk.to / duration) * 100}%`}}
                          />
                        )}
                      </React.Fragment>
                    ))}
                </div>

                {/* Seek Thumb Handle */}
                <div
                  ref={seekThumbRef}
                  className="absolute top-1/2 -translate-y-1/2 -translate-x-1/2 w-3.5 h-3.5 rounded-full shadow-md pointer-events-none transition-transform group-hover:scale-125"
                  style={{
                    left: `${progressPercent}%`,
                    backgroundColor: colors.primary,
                  }}
                />
              </div>

              <button
                ref={remainingTimeLabelRef}
                onClick={() => setShowTimeRemaining(prev => !prev)}
                className="text-xs font-light tracking-wider text-[#b3b3b3] min-w-[54px] text-left cursor-pointer tabular-nums">
                {duration > 0
                  ? showTimeRemaining
                    ? `-${formatTime(Math.max(0, duration - snapshotEffectiveTime), duration >= 3600)}`
                    : formatTime(duration, duration >= 3600)
                  : '--:--'}
              </button>
            </div>

            {/* Vega Bottom Floating Pill Toolbar (Exact PlayerControlBar match) */}
            <div className="mx-auto max-w-4xl">
              <div
                className="w-full rounded-[28px] px-4 py-1.5 overflow-x-auto no-scrollbar"
                style={{backgroundColor: 'rgba(0,0,0,0.65)'}}>
                <div className="flex items-center justify-between gap-4 min-w-max mx-auto px-2">
                  {/* Audio */}
                  <button
                    onClick={() => openSettingsTab('audio')}
                    className="min-h-[40px] px-2 py-1 flex items-center gap-1.5 text-white hover:text-white/80 cursor-pointer shrink-0">
                    <AudioWaveform size={20} />
                    <span className="text-xs font-light">
                      {selectedAudioLabel}
                    </span>
                  </button>

                  {/* Subtitles */}
                  <button
                    onClick={() => openSettingsTab('subtitle')}
                    className="min-h-[40px] px-2 py-1 flex items-center gap-1.5 text-white hover:text-white/80 cursor-pointer shrink-0">
                    <Subtitles size={20} />
                    <span className="text-xs font-light">
                      {selectedSubLabel}
                    </span>
                  </button>

                  {/* Playback Speed */}
                  <button
                    onClick={() => openSettingsTab('speed')}
                    className="min-h-[40px] px-2 py-1 flex items-center gap-1.5 text-white hover:text-white/80 cursor-pointer shrink-0">
                    <Gauge size={20} />
                    <span className="text-xs font-light">
                      {Number.isInteger(playbackSpeed)
                        ? `${playbackSpeed.toFixed(1)}x`
                        : `${playbackSpeed}x`}
                    </span>
                  </button>

                  {/* Picture in Picture */}
                  <button
                    onClick={handleTogglePip}
                    className="min-h-[40px] px-2 py-1 flex items-center gap-1.5 text-white hover:text-white/80 cursor-pointer shrink-0">
                    <PictureInPicture2 size={20} />
                    <span className="text-xs font-light">PIP</span>
                  </button>

                  {/* Server & Quality */}
                  <button
                    onClick={() => openSettingsTab('server')}
                    className="min-h-[40px] px-2 py-1 flex items-center gap-1.5 text-white hover:text-white/80 cursor-pointer shrink-0">
                    <Server size={20} />
                    <span className="text-xs font-light">
                      {serverQualityLabel}
                    </span>
                  </button>

                  {/* Video Fit / Resize */}
                  <button
                    onClick={cycleResizeMode}
                    className="min-h-[40px] px-2 py-1 flex items-center gap-1.5 text-white hover:text-white/80 cursor-pointer shrink-0">
                    <Maximize2 size={19} />
                    <span className="text-xs font-light">{resizeLabel}</span>
                  </button>

                  {/* Episodes Sidebar */}
                  {showEpisodeSidebarBtn &&
                    routeParams.linkList &&
                    routeParams.linkList.length > 1 && (
                      <button
                        onClick={() => setEpisodeDrawerOpen(true)}
                        className="min-h-[40px] px-2 py-1 flex items-center gap-1.5 text-white hover:text-white/80 cursor-pointer shrink-0">
                        <ListVideo size={21} />
                        <span className="text-xs font-light">Episodes</span>
                      </button>
                    )}

                  {/* Next Episode */}
                  {hasNextEpisode && (
                    <button
                      onClick={() =>
                        setEpisodeIndex(i =>
                          Math.min(routeParams.linkList.length - 1, i + 1),
                        )
                      }
                      className="min-h-[40px] px-2 py-1 flex items-center gap-1.5 text-white hover:text-white/80 cursor-pointer shrink-0">
                      <SkipForward size={20} />
                      <span className="text-xs font-light">Next</span>
                    </button>
                  )}

                  {/* Fullscreen */}
                  <button
                    onClick={handleToggleFullscreen}
                    className="min-h-[40px] px-2 py-1 flex items-center gap-1.5 text-white hover:text-white/80 cursor-pointer shrink-0"
                    title="Fullscreen">
                    {isFullscreen ? (
                      <Minimize size={20} />
                    ) : (
                      <Maximize size={20} />
                    )}
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ==================== VEGA UNIFIED PLAYER SETTINGS MODAL ==================== */}
      {settingsOpen && (
        <div
          onClick={() => setSettingsOpen(false)}
          className="fixed inset-0 z-50 bg-black/65 flex items-center justify-center p-4">
          <div
            onClick={e => e.stopPropagation()}
            className="w-full max-w-2xl rounded-[26px] p-5 sm:p-6 border border-white/15 bg-[#121212] shadow-2xl flex flex-col max-h-[85vh] overflow-hidden">
            {/* Close Button Header for non-server utility sheets */}
            {activeTab !== 'server' && (
              <div className="flex items-center justify-end pb-2 mb-1">
                <button
                  onClick={() => setSettingsOpen(false)}
                  className="w-8 h-8 rounded-full bg-white/10 hover:bg-white/15 flex items-center justify-center text-white shrink-0 cursor-pointer">
                  <X size={17} />
                </button>
              </div>
            )}

            {/* Tab Content Area */}
            <div className="flex-1 overflow-y-auto">
              {/* TAB 1: SERVER & QUALITY (Matches Vega Android App 2-Column Sheet) */}
              {activeTab === 'server' && (
                <div className="grid grid-cols-1 sm:grid-cols-2 sm:divide-x sm:divide-white/10 gap-5 sm:gap-0">
                  {/* Server Column */}
                  <div className="sm:pr-5 flex flex-col">
                    <h4 className="text-center text-white text-lg font-bold mb-4">
                      Server
                    </h4>
                    <div className="space-y-2.5 overflow-y-auto pr-0.5 max-h-[48vh]">
                      {streams.map((item, idx) => {
                        const selected =
                          selectedStreamIndex >= 0
                            ? idx === selectedStreamIndex
                            : item.link === selectedStream.link &&
                              item.server === selectedStream.server;
                        const serverLabel = item.server || `Server ${idx + 1}`;
                        const qualityText =
                          item.quality &&
                          !serverLabel
                            .toLowerCase()
                            .includes(String(item.quality).toLowerCase())
                            ? `${item.quality}p`
                            : null;
                        const metaParts = [
                          qualityText,
                          item.tag || null,
                          ...(item.tags || []),
                        ].filter(Boolean);
                        return (
                          <button
                            key={`${idx}:${item.server}:${item.link}`}
                            onClick={() => {
                              setPlaybackError(null);
                              setSelectedStream(item, idx);
                              setSettingsOpen(false);
                            }}
                            className={`w-full px-4 py-3.5 rounded-2xl text-left flex items-center justify-between gap-3 transition-colors cursor-pointer ${
                              selected
                                ? 'border-[1.5px] border-white bg-[#1a1a1a]'
                                : 'border border-white/15 bg-[#161616] hover:bg-[#1f1f1f]'
                            }`}>
                            <div className="flex items-center gap-3 min-w-0 flex-1">
                              <Server
                                size={20}
                                className="text-white/90 shrink-0"
                              />
                              <div className="min-w-0 flex-1">
                                <p className="text-sm font-bold text-white truncate">
                                  {serverLabel}
                                </p>
                                {metaParts.length > 0 && (
                                  <p className="text-[11px] text-white/55 truncate mt-0.5">
                                    {metaParts.join(' · ')}
                                  </p>
                                )}
                              </div>
                            </div>
                            {selected && (
                              <span className="w-6 h-6 rounded-full bg-white flex items-center justify-center shrink-0">
                                <Check
                                  size={14}
                                  strokeWidth={3}
                                  className="text-black"
                                />
                              </span>
                            )}
                          </button>
                        );
                      })}
                    </div>

                    <div className="border-t border-white/15 my-3.5" />

                    <button
                      onClick={() => localVideoInputRef.current?.click()}
                      className="w-full px-4 py-3.5 rounded-2xl border border-white/15 bg-[#161616] hover:bg-[#1f1f1f] text-left flex items-center gap-3.5 transition-colors cursor-pointer">
                      <FolderOpen
                        size={20}
                        className="text-white/85 shrink-0"
                      />
                      <div className="min-w-0">
                        <p className="text-sm font-bold text-white leading-snug">
                          Local video
                        </p>
                        <p className="text-xs text-white/55 truncate">
                          Choose a file from this device
                        </p>
                      </div>
                    </button>
                  </div>

                  {/* Quality Column */}
                  <div className="border-t sm:border-t-0 border-white/10 pt-5 sm:pt-0 sm:pl-5 flex flex-col">
                    <h4 className="text-center text-white text-lg font-bold mb-1.5">
                      Quality
                    </h4>

                    {qualityOptions.length <= 1 ? (
                      (() => {
                        const activeDims = probedDimensions || videoDimensions;
                        const numericQuality = Number.parseInt(
                          String(
                            activeDims?.height ||
                              selectedStream.quality ||
                              probedResolution ||
                              '',
                          ),
                          10,
                        );
                        const qualityLabel = activeDims?.height
                          ? `${activeDims.height}p`
                          : probedResolution
                            ? probedResolution
                            : selectedStream.quality
                              ? `${selectedStream.quality}p`
                              : 'Auto';
                        const badgeText =
                          Number.isFinite(numericQuality) &&
                          numericQuality >= 2160
                            ? '4K'
                            : Number.isFinite(numericQuality) &&
                                numericQuality > 0 &&
                                numericQuality < 720
                              ? 'SD'
                              : 'HD';
                        const dimText = activeDims
                          ? `${activeDims.width}x${activeDims.height}`
                          : null;
                        const codecText =
                          probedVideoCodec ||
                          (selectedStream.type
                            ? selectedStream.type.toUpperCase()
                            : 'MP4');
                        const detailLine = [dimText, codecText]
                          .filter(Boolean)
                          .join(' · ');

                        return (
                          <>
                            <p className="text-xs text-white/55 text-center mb-4">
                              This stream has a single quality
                            </p>
                            <div className="px-4 py-3.5 rounded-2xl border border-white/15 bg-[#161616] flex items-center gap-3.5">
                              <span className="bg-white text-black text-[11px] font-black px-1.5 py-0.5 rounded leading-tight shrink-0">
                                {badgeText}
                              </span>
                              <div className="min-w-0 flex-1">
                                <p className="text-sm font-bold text-white leading-snug">
                                  {qualityLabel}
                                </p>
                                {detailLine && (
                                  <p className="text-xs text-white/55 truncate">
                                    {detailLine}
                                  </p>
                                )}
                              </div>
                            </div>
                          </>
                        );
                      })()
                    ) : (
                      <div className="space-y-2.5 mt-2 overflow-y-auto pr-0.5">
                        {qualityOptions.map(q => {
                          const selected = selectedQualityId === q.id;
                          const numQ = Number.parseInt(q.label, 10);
                          const badge =
                            q.id === -1
                              ? 'AUTO'
                              : Number.isFinite(numQ) && numQ >= 2160
                                ? '4K'
                                : Number.isFinite(numQ) &&
                                    numQ > 0 &&
                                    numQ < 720
                                  ? 'SD'
                                  : 'HD';
                          return (
                            <button
                              key={q.id}
                              onClick={() => {
                                handleSelectQuality(q.id);
                                setSettingsOpen(false);
                              }}
                              className={`w-full px-4 py-3.5 rounded-2xl text-left flex items-center justify-between gap-3 transition-colors cursor-pointer ${
                                selected
                                  ? 'border-[1.5px] border-white bg-[#1a1a1a]'
                                  : 'border border-white/15 bg-[#161616] hover:bg-[#1f1f1f]'
                              }`}>
                              <div className="flex items-center gap-3.5 min-w-0 flex-1">
                                <span className="bg-white text-black text-[10px] font-black px-1.5 py-0.5 rounded leading-tight shrink-0">
                                  {badge}
                                </span>
                                <div className="min-w-0">
                                  <p className="text-sm font-bold text-white leading-snug">
                                    {q.label}
                                  </p>
                                  {q.detail && (
                                    <p className="text-xs text-white/55 truncate">
                                      {q.detail}
                                    </p>
                                  )}
                                </div>
                              </div>
                              {selected && (
                                <span className="w-6 h-6 rounded-full bg-white flex items-center justify-center shrink-0">
                                  <Check
                                    size={14}
                                    strokeWidth={3}
                                    className="text-black"
                                  />
                                </span>
                              )}
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>
                </div>
              )}

              {/* TAB 2: AUDIO (Vega PlayerDelayControl + Audio Tracks) */}
              {activeTab === 'audio' && (
                <div className="space-y-3">
                  <h4 className="text-center text-white text-base font-extrabold">
                    Audio
                  </h4>

                  {/* Audio Delay Control */}
                  <div className="p-3 rounded-2xl bg-[#222222] border border-[#303030] flex items-center justify-between">
                    <div>
                      <p className="text-xs font-bold text-white">Audio delay</p>
                      <p className="text-[11px] text-white/60">
                        {audioDelayMs === 0
                          ? '0 ms (In sync)'
                          : `+${audioDelayMs} ms (Sound plays later)`}
                      </p>
                    </div>
                    <div className="flex items-center gap-2">
                      <button
                        onClick={() => setAudioDelayMs(d => Math.max(0, d - 50))}
                        className="w-8 h-8 rounded-full bg-[#303030] hover:bg-[#3d3d3d] text-white flex items-center justify-center cursor-pointer">
                        <Minus size={15} />
                      </button>
                      <button
                        onClick={() => setAudioDelayMs(0)}
                        className="px-2.5 py-1 rounded-lg bg-[#303030] text-xs font-bold text-white cursor-pointer">
                        Reset
                      </button>
                      <button
                        onClick={() => setAudioDelayMs(d => Math.min(5000, d + 50))}
                        className="w-8 h-8 rounded-full bg-[#303030] hover:bg-[#3d3d3d] text-white flex items-center justify-center cursor-pointer">
                        <Plus size={15} />
                      </button>
                    </div>
                  </div>

                  {audioTracks.length === 0 ? (
                    <p className="text-xs text-center text-white/60 py-6">
                      Default audio track active
                    </p>
                  ) : (
                    <div className="space-y-1.5">
                      {audioTracks.map(track => {
                        const selected = selectedAudioTrackId === track.id;
                        return (
                          <button
                            key={track.id}
                            onClick={() => handleSelectAudioTrack(track)}
                            className="w-full p-3 rounded-2xl border text-left flex items-center justify-between cursor-pointer"
                            style={{
                              backgroundColor: selected ? '#303030' : '#222222',
                              borderColor: selected ? colors.primary : '#303030',
                            }}>
                            <div>
                              <p
                                className="text-sm font-bold"
                                style={{
                                  color: selected ? colors.primary : '#ffffff',
                                }}>
                                {track.label}
                              </p>
                              {track.detail && (
                                <p className="text-[11px] text-white/60">
                                  {track.detail}
                                </p>
                              )}
                            </div>
                            {selected && (
                              <Check size={16} style={{color: colors.primary}} />
                            )}
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}

              {/* TAB 3: SUBTITLES (Vega Subtitle Delay + Tracks + External File) */}
              {activeTab === 'subtitle' && (
                <div className="space-y-3">
                  <h4 className="text-center text-white text-base font-extrabold">
                    Subtitle
                  </h4>

                  {selectedSubtitleId !== 'off' && (
                    <div className="p-3 rounded-2xl bg-[#222222] border border-[#303030] flex items-center justify-between">
                      <div>
                        <p className="text-xs font-bold text-white">
                          Subtitle delay
                        </p>
                        <p className="text-[11px] text-white/60">
                          {subtitleDelayMs === 0
                            ? '0 ms (In sync)'
                            : subtitleDelayMs > 0
                              ? `+${subtitleDelayMs} ms (Text shows later)`
                              : `${subtitleDelayMs} ms (Text shows earlier)`}
                        </p>
                      </div>
                      <div className="flex items-center gap-2">
                        <button
                          onClick={() => setSubtitleDelayMs(d => d - 100)}
                          className="w-8 h-8 rounded-full bg-[#303030] text-white flex items-center justify-center cursor-pointer">
                          <Minus size={15} />
                        </button>
                        <button
                          onClick={() => setSubtitleDelayMs(0)}
                          className="px-2.5 py-1 rounded-lg bg-[#303030] text-xs font-bold text-white cursor-pointer">
                          Reset
                        </button>
                        <button
                          onClick={() => setSubtitleDelayMs(d => d + 100)}
                          className="w-8 h-8 rounded-full bg-[#303030] text-white flex items-center justify-center cursor-pointer">
                          <Plus size={15} />
                        </button>
                      </div>
                    </div>
                  )}

                  <div className="space-y-1.5">
                    <button
                      onClick={() => {
                        setSelectedSubtitleId('off');
                        setSettingsOpen(false);
                      }}
                      className="w-full p-3 rounded-2xl border text-left flex items-center justify-between cursor-pointer"
                      style={{
                        backgroundColor:
                          selectedSubtitleId === 'off' ? '#303030' : '#222222',
                        borderColor:
                          selectedSubtitleId === 'off'
                            ? colors.primary
                            : '#303030',
                      }}>
                      <span
                        className="text-sm font-bold"
                        style={{
                          color:
                            selectedSubtitleId === 'off'
                              ? colors.primary
                              : '#ffffff',
                        }}>
                        Disabled
                      </span>
                      {selectedSubtitleId === 'off' && (
                        <Check size={16} style={{color: colors.primary}} />
                      )}
                    </button>

                    {subtitleTracks.map(sub => {
                      const active = selectedSubtitleId === sub.id;
                      return (
                        <button
                          key={sub.id}
                          onClick={() => {
                            setSelectedSubtitleId(sub.id);
                            setSettingsOpen(false);
                          }}
                          className="w-full p-3 rounded-2xl border text-left flex items-center justify-between cursor-pointer"
                          style={{
                            backgroundColor: active ? '#303030' : '#222222',
                            borderColor: active ? colors.primary : '#303030',
                          }}>
                          <div>
                            <p
                              className="text-sm font-bold"
                              style={{
                                color: active ? colors.primary : '#ffffff',
                              }}>
                              {sub.title}
                            </p>
                            {sub.detail && (
                              <p className="text-[11px] text-white/60">
                                {sub.detail}
                              </p>
                            )}
                          </div>
                          {active && (
                            <Check size={16} style={{color: colors.primary}} />
                          )}
                        </button>
                      );
                    })}

                    <button
                      onClick={() => subFileInputRef.current?.click()}
                      className="w-full p-3 rounded-2xl border border-[#303030] bg-[#222222] hover:bg-[#2c2c2c] text-left flex items-center gap-2.5 cursor-pointer">
                      <Plus size={18} style={{color: colors.primary}} />
                      <span className="text-sm font-bold text-white">
                        Add external file (.srt / .vtt)
                      </span>
                    </button>
                  </div>
                </div>
              )}

              {/* TAB 4: PLAYBACK SPEED (Exact Vega PlayerSpeedControl) */}
              {activeTab === 'speed' && (
                <div className="space-y-4 py-2 px-2">
                  <div className="text-center">
                    <p className="text-white text-sm font-bold">
                      Playback speed
                    </p>
                    <p className="text-white text-xl font-extrabold mt-0.5 tabular-nums">
                      {Number.isInteger(playbackSpeed)
                        ? playbackSpeed.toFixed(1)
                        : playbackSpeed}
                      x
                    </p>
                  </div>

                  <div className="flex items-center gap-3">
                    <button
                      onClick={() => handleChangeSpeed(playbackSpeed - 0.05)}
                      className="w-9 h-9 rounded-full bg-[#262626] hover:bg-[#333333] text-white flex items-center justify-center cursor-pointer">
                      <Minus size={18} />
                    </button>
                    <input
                      type="range"
                      min={0.25}
                      max={2.0}
                      step={0.05}
                      value={playbackSpeed}
                      onChange={e =>
                        handleChangeSpeed(parseFloat(e.target.value))
                      }
                      className="flex-1 accent-white cursor-pointer"
                    />
                    <button
                      onClick={() => handleChangeSpeed(playbackSpeed + 0.05)}
                      className="w-9 h-9 rounded-full bg-[#262626] hover:bg-[#333333] text-white flex items-center justify-center cursor-pointer">
                      <Plus size={18} />
                    </button>
                  </div>

                  <div className="flex flex-wrap justify-center gap-2">
                    {PLAYBACK_SPEEDS.map(s => {
                      const active = Math.abs(playbackSpeed - s) < 0.01;
                      return (
                        <button
                          key={s}
                          onClick={() => handleChangeSpeed(s)}
                          className="min-w-[64px] px-3 py-2 rounded-[18px] text-center cursor-pointer"
                          style={{
                            backgroundColor: active ? '#444444' : '#262626',
                          }}>
                          <p
                            className="text-xs font-bold"
                            style={{
                              color: active ? colors.primary : '#ffffff',
                            }}>
                            {Number.isInteger(s) ? s.toFixed(1) : s}x
                          </p>
                          {s === 1 && (
                            <p className="text-[10px] text-[#bbbbbb]">Normal</p>
                          )}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* TAB 5: SLEEP TIMER (Exact Vega PlayerSleepControl) */}
              {activeTab === 'sleep' && (
                <div className="space-y-4 py-2 px-2">
                  <div className="text-center">
                    <p className="text-white text-sm font-bold">Sleep timer</p>
                    <p className="text-white text-xl font-extrabold mt-0.5 tabular-nums">
                      {sleepOption === 'off'
                        ? 'Off'
                        : sleepOption === 'episode'
                          ? 'End of episode'
                          : `${sleepMinutesLeft ?? sleepOption} min left`}
                    </p>
                  </div>

                  <div className="flex items-center justify-center gap-3">
                    <button
                      onClick={() => {
                        const cur =
                          typeof sleepOption === 'number' ? sleepOption : 0;
                        const next = Math.max(0, cur - 5);
                        setSleepOption(next === 0 ? 'off' : next);
                      }}
                      className="w-9 h-9 rounded-full bg-[#262626] text-white flex items-center justify-center cursor-pointer">
                      <Minus size={18} />
                    </button>
                    <span className="text-xs text-[#bbbbbb]">
                      Adjust by 5 minutes
                    </span>
                    <button
                      onClick={() => {
                        const cur =
                          typeof sleepOption === 'number' ? sleepOption : 0;
                        const next = Math.min(180, cur + 5);
                        setSleepOption(next);
                      }}
                      className="w-9 h-9 rounded-full bg-[#262626] text-white flex items-center justify-center cursor-pointer">
                      <Plus size={18} />
                    </button>
                  </div>

                  <div className="flex flex-wrap justify-center gap-2">
                    {SLEEP_PRESETS.map(opt => {
                      const selected = sleepOption === opt;
                      const label =
                        opt === 'off'
                          ? 'Off'
                          : opt === 'episode'
                            ? 'End of episode'
                            : `${opt} min`;
                      return (
                        <button
                          key={String(opt)}
                          onClick={() => {
                            setSleepOption(opt);
                            setSettingsOpen(false);
                            showToast(`Sleep timer: ${label}`);
                          }}
                          className="min-w-[72px] px-3.5 py-2 rounded-[18px] text-xs font-bold cursor-pointer"
                          style={{
                            backgroundColor: selected ? '#444444' : '#262626',
                            color: selected ? colors.primary : '#ffffff',
                          }}>
                          {label}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* TAB 6: EXTERNAL PLAYER & DIRECT DOWNLOAD (VLC / MX Player / Outplayer / Copy Link) */}
              {activeTab === 'external' && (
                <div className="space-y-3 py-1">
                  <h4 className="text-center text-white text-base font-extrabold">
                    External Player & Stream Link
                  </h4>
                  <p className="text-xs text-center text-white/60">
                    Open the resolved stream directly in VLC, MX Player, Outplayer, IINA, or download it.
                  </p>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 pt-1">
                    <a
                      href={`vlc://${absoluteDirectStreamUrl}`}
                      className="p-3 rounded-2xl bg-[#222222] hover:bg-[#2e2e2e] border border-[#333333] flex items-center gap-3 text-white">
                      <ExternalLink size={18} style={{color: colors.primary}} />
                      <div>
                        <p className="text-sm font-bold">Open in VLC Player</p>
                        <p className="text-[11px] text-white/60">
                          Android, iOS, macOS, Windows
                        </p>
                      </div>
                    </a>

                    <a
                      href={`intent:${absoluteDirectStreamUrl}#Intent;package=com.mxtech.videoplayer.ad;S.title=${encodeURIComponent(
                        routeParams.primaryTitle || 'Video',
                      )};end`}
                      className="p-3 rounded-2xl bg-[#222222] hover:bg-[#2e2e2e] border border-[#333333] flex items-center gap-3 text-white">
                      <ExternalLink size={18} style={{color: colors.primary}} />
                      <div>
                        <p className="text-sm font-bold">Open in MX Player</p>
                        <p className="text-[11px] text-white/60">
                          Android hardware/software player
                        </p>
                      </div>
                    </a>

                    <button
                      onClick={() => {
                        navigator.clipboard?.writeText(
                          selectedStream.link || absoluteDirectStreamUrl,
                        );
                        showToast('Stream URL copied to clipboard');
                      }}
                      className="p-3 rounded-2xl bg-[#222222] hover:bg-[#2e2e2e] border border-[#333333] flex items-center gap-3 text-white text-left cursor-pointer">
                      <Copy size={18} style={{color: colors.primary}} />
                      <div>
                        <p className="text-sm font-bold">Copy Direct Stream URL</p>
                        <p className="text-[11px] text-white/60 truncate max-w-[200px]">
                          {selectedStream.server || 'Current server'}
                        </p>
                      </div>
                    </button>

                    <a
                      href={`${
                        isRemoteTranscodeHost ? remoteBackendBase : ''
                      }/api/stream-proxy?url=${encodeURIComponent(
                        selectedStream.link,
                      )}${
                        encodedStreamHeaders
                          ? `&headers=${encodeURIComponent(encodedStreamHeaders)}`
                          : ''
                      }&download=1`}
                      download={`${routeParams.primaryTitle || 'video'}.${
                        selectedStream.type?.toLowerCase() === 'mp4' ||
                        selectedStream.link.toLowerCase().includes('.mp4')
                          ? 'mp4'
                          : selectedStream.type?.toLowerCase() === 'webm' ||
                              selectedStream.link.toLowerCase().includes('.webm')
                            ? 'webm'
                            : 'mkv'
                      }`}
                      className="p-3 rounded-2xl bg-[#222222] hover:bg-[#2e2e2e] border border-[#333333] flex items-center gap-3 text-white">
                      <Download size={18} style={{color: colors.primary}} />
                      <div>
                        <p className="text-sm font-bold">Direct Browser Download</p>
                        <p className="text-[11px] text-white/60">
                          Save video file to device
                        </p>
                      </div>
                    </a>
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* ==================== VEGA EPISODE DRAWER ==================== */}
      {episodeDrawerOpen && routeParams.linkList && (
        <div
          onClick={() => setEpisodeDrawerOpen(false)}
          className="fixed inset-0 z-50 bg-black/65 flex justify-end">
          <div
            onClick={e => e.stopPropagation()}
            className="w-full max-w-sm h-full p-5 border-l flex flex-col"
            style={{
              backgroundColor: '#171717',
              borderColor: '#2e2e2e',
            }}>
            <div className="flex items-center justify-between mb-4">
              <div>
                <h3 className="text-base font-bold text-white">Episodes</h3>
                <p className="text-xs text-white/60">
                  {routeParams.seasonTitle || routeParams.primaryTitle} (
                  {routeParams.linkList.length})
                </p>
              </div>
              <button
                onClick={() => setEpisodeDrawerOpen(false)}
                className="p-1.5 rounded-full bg-[#292929] text-white cursor-pointer">
                <X size={18} />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto space-y-2 pr-1">
              {routeParams.linkList.map((ep, idx) => {
                const active = idx === episodeIndex;
                return (
                  <button
                    key={`${ep.link}-${idx}`}
                    onClick={() => {
                      setEpisodeIndex(idx);
                      setEpisodeDrawerOpen(false);
                    }}
                    className="w-full p-3 rounded-2xl border text-left flex items-center justify-between gap-2 cursor-pointer"
                    style={{
                      backgroundColor: active ? '#303030' : '#222222',
                      borderColor: active ? colors.primary : '#303030',
                    }}>
                    <span
                      className="text-sm font-semibold truncate"
                      style={{
                        color: active ? colors.primary : '#ffffff',
                      }}>
                      {ep.title || `Episode ${idx + 1}`}
                    </span>
                    {active && <Play size={14} fill="currentColor" style={{color: colors.primary}} />}
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
