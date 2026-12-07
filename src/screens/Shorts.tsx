import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import Hls from 'hls.js';
import * as dashjs from 'dashjs';
import {
  ChevronUp,
  ChevronDown,
  Play,
  Pause,
  Volume2,
  VolumeX,
  Maximize2,
  RefreshCw,
  Repeat,
  Link2,
  X,
  Clapperboard,
  AlertTriangle,
} from 'lucide-react';
import {useM3Colors} from '../theme/M3PaletteContext';
import {useVegaNavigation} from '../NavigationContext';
import useContentStore from '../lib/zustand/contentStore';
import {providerManager} from '../lib/services/ProviderManager';
import {EpisodeLink, Post, Stream} from '../lib/providers/types';
import {isLikelyWebpageUrl} from '../lib/hooks/useStream';
import {
  getNetlifyFallbackBaseUrl,
  isStaticOrGitHubPagesHost,
  settingsStorage,
} from '../lib/storage';
import {ensureBackendAwakeForFeature} from '../lib/services/backendWakeup';
import {
  attachVideoFrameMonitor,
  createOptimizedHlsConfig,
  FrameMonitorHandle,
} from '../lib/video/playbackPerf';
import {
  buildProxyStreamUrl,
  chooseInitialTransport,
  inspectStreamSource,
  selectPlaybackEngine,
} from '../lib/video/streamEngine';

export interface ShortFeedItem {
  id: string;
  title: string;
  poster?: string;
  link: string;
  providerValue: string;
  sourceAuthor?: string;
  directStream?: Stream;
}

function encodeHeadersBase64(headers?: Record<string, string>): string {
  if (!headers || Object.keys(headers).length === 0) return '';
  const json = JSON.stringify(headers);
  try {
    return window.btoa(unescape(encodeURIComponent(json)));
  } catch {
    return window.btoa(json);
  }
}

function pickPlayableStream(streams: Stream[]): Stream | null {
  if (!streams || streams.length === 0) return null;
  const playable = streams.filter(
    s =>
      s?.link &&
      !isLikelyWebpageUrl(s.link) &&
      (s.type || '').toLowerCase() !== 'iframe',
  );
  const candidates = playable.length > 0 ? playable : streams;
  return (
    candidates.find(s => (s.type || '').toLowerCase() === 'm3u8') ||
    candidates.find(s => (s.type || '').toLowerCase() === 'mp4') ||
    candidates[0] ||
    null
  );
}

function parseQuerySeedShorts(): ShortFeedItem[] {
  if (typeof window === 'undefined') return [];
  const win = window as unknown as {__vegaShortsSeed?: ShortFeedItem[]};
  if (Array.isArray(win.__vegaShortsSeed) && win.__vegaShortsSeed.length > 0) {
    return win.__vegaShortsSeed;
  }
  try {
    const params = new URLSearchParams(window.location.search);
    const feedJson = params.get('shortsFeed');
    if (feedJson) {
      const parsed = JSON.parse(feedJson);
      if (Array.isArray(parsed)) {
        return parsed
          .filter(x => x && (x.url || x.link || x.directStream?.link))
          .map((x, idx) => {
            const url = String(x.directStream?.link || x.url || x.link);
            const inferType = url.toLowerCase().includes('.m3u8')
              ? 'm3u8'
              : url.toLowerCase().includes('.mpd')
                ? 'mpd'
                : 'mp4';
            return {
              id: String(x.id || `seed-${idx}`),
              title: String(x.title || `Short #${idx + 1}`),
              poster: x.poster ? String(x.poster) : undefined,
              link: url,
              providerValue: String(x.providerValue || 'direct'),
              directStream: x.directStream || {
                server: 'Direct',
                link: url,
                type: String(x.type || inferType),
              },
            };
          });
      }
    }
    const singleUrl = params.get('shortsUrl');
    if (singleUrl) {
      return singleUrl
        .split(',')
        .map(u => u.trim())
        .filter(Boolean)
        .map((url, idx) => ({
          id: `query-short-${idx}`,
          title: `Short Clip ${idx + 1}`,
          link: url,
          providerValue: 'direct',
          directStream: {
            server: 'Direct',
            link: url,
            type: url.toLowerCase().includes('.m3u8')
              ? 'm3u8'
              : url.toLowerCase().includes('.mpd')
                ? 'mpd'
                : 'mp4',
          },
        }));
    }
  } catch {
    // Ignore malformed query seed
  }
  return [];
}

interface ShortVideoCardProps {
  item: ShortFeedItem;
  index: number;
  activeIndex: number;
  activeIndexRef: React.MutableRefObject<number>;
  resolvedStream: Stream | null;
  streamError: string | null;
  isResolvingStream: boolean;
  isMuted: boolean;
  isLooping: boolean;
  playbackSpeed: number;
  isRemoteHost: boolean;
  remoteBackendBase: string;
  netlifyFallbackBase: string;
  screenVisible: boolean;
  registerVideoRef: (index: number, video: HTMLVideoElement | null) => void;
  onForceMute: () => void;
  onToggleMute: () => void;
  onToggleLoop: () => void;
  onCycleSpeed: () => void;
  onOpenFullPlayer: (item: ShortFeedItem, stream: Stream | null) => void;
  onRetryResolve: (item: ShortFeedItem) => void;
}

const ShortVideoCard: React.FC<ShortVideoCardProps> = React.memo(
  ({
    item,
    index,
    activeIndex,
    activeIndexRef,
    resolvedStream,
    streamError,
    isResolvingStream,
    isMuted,
    isLooping,
    playbackSpeed,
    isRemoteHost,
    remoteBackendBase,
    netlifyFallbackBase,
    screenVisible,
    registerVideoRef,
    onForceMute,
    onToggleMute,
    onToggleLoop,
    onCycleSpeed,
    onOpenFullPlayer,
    onRetryResolve,
  }) => {
    const isActive = index === activeIndex;
    const isMountedInWindow = Math.abs(index - activeIndex) <= 1;

    const videoElRef = useRef<HTMLVideoElement | null>(null);
    const progressFillRef = useRef<HTMLDivElement | null>(null);
    const hlsRef = useRef<Hls | null>(null);
    const dashRef = useRef<dashjs.MediaPlayerClass | null>(null);
    const frameMonitorRef = useRef<FrameMonitorHandle | null>(null);
    const hlsLoadedSourceRef = useRef<boolean>(false);
    const triedStagesRef = useRef<Set<string>>(new Set());

    const rawUrl = resolvedStream?.link?.trim() || '';
    const encodedHeaders = useMemo(
      () => encodeHeadersBase64(resolvedStream?.headers),
      [resolvedStream?.headers],
    );
    const inspection = useMemo(
      () =>
        inspectStreamSource({
          url: rawUrl,
          type: resolvedStream?.type,
          headers: resolvedStream?.headers,
        }),
      [rawUrl, resolvedStream?.type, resolvedStream?.headers],
    );

    const hasStaticProxy = Boolean(netlifyFallbackBase || remoteBackendBase);
    const initialTransport = chooseInitialTransport({
      inspection,
      hasProxyAvailable: !isRemoteHost || hasStaticProxy,
    });

    const [userPaused, setUserPaused] = useState(false);
    const [isBuffering, setIsBuffering] = useState(false);
    const [videoError, setVideoError] = useState<string | null>(null);
    // Direct-First: play original resolved stream directly unless custom headers require proxy
    const [useProxyTransport, setUseProxyTransport] = useState<boolean>(
      initialTransport === 'proxy',
    );
    const [activeProxyBase, setActiveProxyBase] = useState<string>(() =>
      isRemoteHost ? netlifyFallbackBase || remoteBackendBase || '' : '',
    );

    // Reset transport cleanly when stream URL changes
    useEffect(() => {
      triedStagesRef.current = new Set();
      setVideoError(null);
      setUseProxyTransport(initialTransport === 'proxy');
      setActiveProxyBase(
        isRemoteHost ? netlifyFallbackBase || remoteBackendBase || '' : '',
      );
    }, [
      rawUrl,
      initialTransport,
      isRemoteHost,
      netlifyFallbackBase,
      remoteBackendBase,
    ]);

    const isActiveRef = useRef(isActive);
    isActiveRef.current = isActive;
    const userPausedRef = useRef(userPaused);
    userPausedRef.current = userPaused;
    const screenVisibleRef = useRef(screenVisible);
    screenVisibleRef.current = screenVisible;
    const useProxyRef = useRef(useProxyTransport);
    useProxyRef.current = useProxyTransport;
    const activeProxyBaseRef = useRef(activeProxyBase);
    activeProxyBaseRef.current = activeProxyBase;

    const engineKind = useMemo(
      () =>
        selectPlaybackEngine({
          isHls: inspection.isHls,
          isDash: inspection.isDash,
          useProxyTransport,
          nativeHlsSupported: inspection.nativeHlsSupported,
          hlsJsSupported: inspection.hlsJsSupported,
        }),
      [
        inspection.isHls,
        inspection.isDash,
        inspection.nativeHlsSupported,
        inspection.hlsJsSupported,
        useProxyTransport,
      ],
    );

    const effectivePlaybackUrl = useMemo(() => {
      if (!rawUrl) return '';
      if (inspection.isLocalBlob || inspection.isRelativeApi) {
        return rawUrl;
      }
      if (!useProxyTransport) {
        return rawUrl;
      }
      return buildProxyStreamUrl(rawUrl, activeProxyBase, encodedHeaders);
    }, [
      rawUrl,
      inspection.isLocalBlob,
      inspection.isRelativeApi,
      useProxyTransport,
      activeProxyBase,
      encodedHeaders,
    ]);

    const escalateShortTransport = useCallback((): boolean => {
      const tried = triedStagesRef.current;
      if (!rawUrl || !inspection.isHttpUrl) return false;

      if (!useProxyRef.current && !tried.has('proxy')) {
        tried.add('proxy');
        if (isRemoteHost) {
          if (remoteBackendBase) {
            void ensureBackendAwakeForFeature(10000).then(ok => {
              if (ok) {
                setActiveProxyBase(remoteBackendBase);
                setUseProxyTransport(true);
              } else if (netlifyFallbackBase) {
                setActiveProxyBase(netlifyFallbackBase);
                setUseProxyTransport(true);
              } else {
                setIsBuffering(false);
                setVideoError('Direct playback failed and remote proxy is unavailable.');
              }
            });
            return true;
          }
          if (netlifyFallbackBase) {
            setActiveProxyBase(netlifyFallbackBase);
            setUseProxyTransport(true);
            return true;
          }
          return false;
        }
        setActiveProxyBase('');
        setUseProxyTransport(true);
        return true;
      }

      if (useProxyRef.current && !tried.has('direct')) {
        tried.add('direct');
        setUseProxyTransport(false);
        return true;
      }

      return false;
    }, [
      rawUrl,
      inspection.isHttpUrl,
      isRemoteHost,
      remoteBackendBase,
      netlifyFallbackBase,
    ]);

    const attachVideoRef = useCallback(
      (node: HTMLVideoElement | null) => {
        videoElRef.current = node;
        registerVideoRef(index, node);
      },
      [index, registerVideoRef],
    );

    // Attach requestVideoFrameCallback telemetry cleanly without touching React state
    useEffect(() => {
      const video = videoElRef.current;
      if (!isMountedInWindow || !video) {
        frameMonitorRef.current?.detach();
        frameMonitorRef.current = null;
        return;
      }
      const monitor = attachVideoFrameMonitor(video, `short_${index}`);
      frameMonitorRef.current = monitor;
      return () => {
        monitor.detach();
        if (frameMonitorRef.current === monitor) {
          frameMonitorRef.current = null;
        }
      };
    }, [isMountedInWindow, index]);

    // Sync muted / loop / speed props without recreating the media pipeline
    useEffect(() => {
      const video = videoElRef.current;
      if (!video) return;
      video.muted = isMuted;
      video.loop = isLooping;
      if (video.playbackRate !== playbackSpeed) {
        video.playbackRate = playbackSpeed;
      }
    }, [isMuted, isLooping, playbackSpeed, isMountedInWindow]);

    // Attach exactly ONE media engine ONLY when inside active +/- 1 window
    useEffect(() => {
      const video = videoElRef.current;
      if (!isMountedInWindow || !video || !effectivePlaybackUrl) {
        return;
      }

      setVideoError(null);
      setIsBuffering(isActiveRef.current);
      hlsLoadedSourceRef.current = false;
      frameMonitorRef.current?.reset();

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

      if (typeof window !== 'undefined') {
        const w = window as any;
        w.__vegaShortsDebug = w.__vegaShortsDebug || {};
        w.__vegaShortsDebug[index] = {
          engine: engineKind,
          transport: useProxyTransport ? 'proxy' : 'direct',
          resolvedUrl: effectivePlaybackUrl,
          rawUrl,
        };
      }

      const tryPlayIfActive = () => {
        if (
          !isActiveRef.current ||
          activeIndexRef.current !== index ||
          userPausedRef.current ||
          !screenVisibleRef.current
        ) {
          if (!video.paused) video.pause();
          return;
        }
        const p = video.play();
        if (p && typeof p.catch === 'function') {
          p.catch((err: unknown) => {
            const name = err instanceof Error ? err.name : '';
            if (name === 'NotAllowedError' && !video.muted) {
              video.muted = true;
              onForceMute();
              if (
                isActiveRef.current &&
                activeIndexRef.current === index &&
                !userPausedRef.current &&
                screenVisibleRef.current
              ) {
                video.play().catch(() => {});
              }
            }
          });
        }
      };

      if (engineKind === 'hlsjs') {
        const baseShortHlsCfg = createOptimizedHlsConfig({
          isShortForm: true,
          autoStartLoad: isActiveRef.current,
          xhrSetup: (xhr, reqUrl) => {
            if (
              useProxyRef.current &&
              reqUrl &&
              /^https?:\/\//i.test(reqUrl) &&
              !reqUrl.includes('/api/stream-proxy')
            ) {
              const proxied = buildProxyStreamUrl(
                reqUrl,
                activeProxyBaseRef.current,
                encodedHeaders,
              );
              if (proxied) {
                xhr.open('GET', proxied, true);
              }
            }
          },
        });
        const hls = new Hls({
          ...baseShortHlsCfg,
          ...(!useProxyTransport
            ? {
                manifestLoadingMaxRetry: 0,
                levelLoadingMaxRetry: 1,
                manifestLoadingRetryDelay: 250,
              }
            : {}),
        });
        hlsRef.current = hls;
        hls.on(Hls.Events.MANIFEST_PARSED, () => {
          hlsLoadedSourceRef.current = true;
          setIsBuffering(false);
          if (isActiveRef.current) {
            try {
              hls.startLoad(-1);
            } catch {}
            tryPlayIfActive();
          }
        });
        hls.on(Hls.Events.FRAG_BUFFERED, () => {
          if (isActiveRef.current && video.paused && !userPausedRef.current) {
            setIsBuffering(false);
            tryPlayIfActive();
          }
        });
        hls.on(Hls.Events.ERROR, (_ev, data) => {
          if (!data.fatal) return;
          if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
            hls.recoverMediaError();
            return;
          }
          if (escalateShortTransport()) {
            return;
          }
          setIsBuffering(false);
          setVideoError('HLS stream unavailable for this clip.');
        });
        hls.loadSource(effectivePlaybackUrl);
        hls.attachMedia(video);
      } else if (engineKind === 'dashjs') {
        const player = dashjs.MediaPlayer().create();
        dashRef.current = player;
        player.updateSettings({
          streaming: {
            buffer: {
              fastSwitchEnabled: true,
              bufferTimeAtTopQuality: 16,
              bufferTimeAtTopQualityLongForm: 16,
            },
          },
        });
        if (useProxyTransport) {
          player.extend(
            'RequestModifier',
            () => ({
              modifyRequestHeader: (xhr: XMLHttpRequest) => xhr,
              modifyRequestURL: (url: string) => {
                if (
                  url &&
                  /^https?:\/\//i.test(url) &&
                  !url.includes('/api/stream-proxy')
                ) {
                  return buildProxyStreamUrl(
                    url,
                    activeProxyBaseRef.current,
                    encodedHeaders,
                  );
                }
                return url;
              },
            }),
            true,
          );
        }
        player.on(dashjs.MediaPlayer.events.CAN_PLAY, () => {
          setIsBuffering(false);
          tryPlayIfActive();
        });
        player.on(dashjs.MediaPlayer.events.ERROR, () => {
          if (escalateShortTransport()) {
            return;
          }
          setIsBuffering(false);
          setVideoError('DASH stream unavailable for this clip.');
        });
        player.initialize(video, effectivePlaybackUrl, isActiveRef.current);
      } else {
        // Native HLS (Safari/iOS) or Native HTML5 (<video> MP4 / WebM / playable MKV)
        video.src = effectivePlaybackUrl;
        video.preload = isActiveRef.current ? 'auto' : 'metadata';
        if (isActiveRef.current) {
          tryPlayIfActive();
        }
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
        video.pause();
        video.removeAttribute('src');
        video.load();
      };
    }, [
      isMountedInWindow,
      effectivePlaybackUrl,
      engineKind,
      index,
      activeIndexRef,
      encodedHeaders,
      useProxyTransport,
      rawUrl,
      escalateShortTransport,
      onForceMute,
    ]);

    // Enforce exclusive active playback when activeIndex / screenVisible / userPaused changes
    useEffect(() => {
      const video = videoElRef.current;
      if (!isMountedInWindow || !video) return;

      if (!isActive || !screenVisible) {
        if (!video.paused) {
          video.pause();
        }
        if (dashRef.current) {
          try {
            dashRef.current.pause();
          } catch {}
        }
        if (hlsRef.current && hlsLoadedSourceRef.current) {
          try {
            hlsRef.current.stopLoad();
          } catch {}
        }
        setUserPaused(false);
        setIsBuffering(false);
        return;
      }

      video.preload = 'auto';
      if (video.playbackRate !== playbackSpeed) {
        video.playbackRate = playbackSpeed;
      }
      if (hlsRef.current) {
        try {
          if (!hlsLoadedSourceRef.current && effectivePlaybackUrl) {
            hlsRef.current.loadSource(effectivePlaybackUrl);
          }
          hlsRef.current.startLoad(-1);
        } catch {}
      }

      if (userPaused) {
        if (!video.paused) video.pause();
        return;
      }

      if (dashRef.current) {
        try {
          dashRef.current.play();
        } catch {}
      }

      const p = video.play();
      if (p && typeof p.catch === 'function') {
        p.catch((err: unknown) => {
          const name = err instanceof Error ? err.name : '';
          if (name === 'NotAllowedError' && !video.muted) {
            video.muted = true;
            onForceMute();
            if (isActiveRef.current && !userPausedRef.current && screenVisibleRef.current) {
              video.play().catch(() => {});
            }
          }
        });
      }
    }, [
      isMountedInWindow,
      isActive,
      screenVisible,
      userPaused,
      onForceMute,
      effectivePlaybackUrl,
    ]);

    const handleTogglePlayPause = useCallback(() => {
      const video = videoElRef.current;
      if (!video || !isActive) return;
      if (video.paused) {
        setUserPaused(false);
        video.play().catch(() => {});
      } else {
        setUserPaused(true);
        video.pause();
      }
    }, [isActive]);

    const handleTimeUpdate = useCallback(() => {
      const video = videoElRef.current;
      const fill = progressFillRef.current;
      if (!video || !fill) return;
      const dur = video.duration;
      if (!Number.isFinite(dur) || dur <= 0) {
        fill.style.transform = 'scaleX(0)';
        return;
      }
      const ratio = Math.min(1, Math.max(0, video.currentTime / dur));
      fill.style.transform = `scaleX(${ratio.toFixed(4)})`;
    }, []);

    return (
      <section
        data-short-index={index}
        data-short-id={item.id}
        className="relative w-full h-full shrink-0 snap-start snap-always flex items-center justify-center bg-black overflow-hidden select-none">
        {/* Background poster placeholder when unloaded or loading */}
        {item.poster && (
          <img
            src={item.poster}
            alt=""
            aria-hidden="true"
            className="absolute inset-0 w-full h-full object-cover opacity-20 blur-xl pointer-events-none"
          />
        )}

        {/* Active (+/- 1) viewport container */}
        <div className="relative w-full h-full max-w-[460px] mx-auto bg-black flex items-center justify-center overflow-hidden sm:border-x sm:border-white/10">
          {isMountedInWindow ? (
            <video
              ref={attachVideoRef}
              preload={isActive ? 'auto' : 'metadata'}
              playsInline
              loop={isLooping}
              muted={isMuted}
              poster={item.poster}
              onClick={handleTogglePlayPause}
              onTimeUpdate={handleTimeUpdate}
              onPlay={() => {
                const v = videoElRef.current;
                if (
                  v &&
                  (activeIndexRef.current !== index || !screenVisibleRef.current)
                ) {
                  v.pause();
                }
              }}
              onWaiting={() => {
                if (isActiveRef.current) setIsBuffering(true);
              }}
              onCanPlay={() => setIsBuffering(false)}
              onPlaying={() => setIsBuffering(false)}
              onError={() => {
                if (escalateShortTransport()) {
                  return;
                }
                setIsBuffering(false);
                if (effectivePlaybackUrl) {
                  setVideoError('Could not play this short clip.');
                }
              }}
              className="w-full h-full object-contain bg-black transform-gpu cursor-pointer"
            />
          ) : (
            <div className="w-full h-full flex items-center justify-center bg-black">
              {item.poster ? (
                <img
                  src={item.poster}
                  alt={item.title}
                  className="w-full h-full object-cover opacity-70"
                />
              ) : (
                <Clapperboard size={40} className="text-white/30" />
              )}
            </div>
          )}

          {/* Subtle Pause / Buffering / Error indicator (never wraps or transitions the video element) */}
          {isActive && userPaused && !videoError && (
            <button
              type="button"
              onClick={handleTogglePlayPause}
              aria-label="Resume short"
              className="absolute inset-0 flex items-center justify-center bg-black/20 cursor-pointer">
              <div className="w-16 h-16 rounded-full bg-black/70 border border-white/25 flex items-center justify-center text-white">
                <Play size={28} fill="currentColor" className="ml-1" />
              </div>
            </button>
          )}

          {isActive &&
            (isResolvingStream || (isBuffering && effectivePlaybackUrl)) &&
            !userPaused &&
            !videoError &&
            !streamError && (
              <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
                <div className="w-11 h-11 rounded-full border-3 border-white/25 border-t-white animate-spin" />
              </div>
            )}

          {isActive && (streamError || videoError) && (
            <div className="absolute inset-0 flex flex-col items-center justify-center p-6 text-center bg-black/80">
              <AlertTriangle size={28} className="text-amber-400 mb-2" />
              <p className="text-sm font-semibold text-white mb-1">
                {item.title}
              </p>
              <p className="text-xs text-white/70 max-w-xs mb-4">
                {videoError || streamError}
              </p>
              <button
                type="button"
                onClick={() => {
                  triedStagesRef.current = new Set();
                  setVideoError(null);
                  setUseProxyTransport(initialTransport === 'proxy');
                  onRetryResolve(item);
                }}
                className="px-4 py-2 rounded-full bg-white text-black text-xs font-bold flex items-center gap-1.5 cursor-pointer">
                <RefreshCw size={13} />
                Retry Stream
              </button>
            </div>
          )}

          {/* Right Action Rail */}
          <div className="absolute right-3 bottom-20 z-20 flex flex-col items-center gap-3">
            <button
              type="button"
              onClick={handleTogglePlayPause}
              title={userPaused ? 'Play' : 'Pause'}
              className="w-10 h-10 rounded-full bg-black/60 hover:bg-black/80 border border-white/20 text-white flex items-center justify-center cursor-pointer">
              {userPaused ? <Play size={17} /> : <Pause size={17} />}
            </button>
            <button
              type="button"
              onClick={onToggleMute}
              title={isMuted ? 'Unmute' : 'Mute'}
              className="w-10 h-10 rounded-full bg-black/60 hover:bg-black/80 border border-white/20 text-white flex items-center justify-center cursor-pointer">
              {isMuted ? <VolumeX size={17} /> : <Volume2 size={17} />}
            </button>
            <button
              type="button"
              onClick={onToggleLoop}
              title={isLooping ? 'Loop On' : 'Loop Off'}
              className={`w-10 h-10 rounded-full border text-white flex items-center justify-center cursor-pointer ${
                isLooping
                  ? 'bg-white/25 border-white/50'
                  : 'bg-black/60 border-white/20'
              }`}>
              <Repeat size={16} />
            </button>
            <button
              type="button"
              onClick={onCycleSpeed}
              title="Playback speed"
              className="w-10 h-10 rounded-full bg-black/60 hover:bg-black/80 border border-white/20 text-white text-[11px] font-bold flex items-center justify-center cursor-pointer">
              {playbackSpeed}x
            </button>
            <button
              type="button"
              onClick={() => onOpenFullPlayer(item, resolvedStream)}
              title="Open in Full Player"
              className="w-10 h-10 rounded-full bg-black/60 hover:bg-black/80 border border-white/20 text-white flex items-center justify-center cursor-pointer">
              <Maximize2 size={16} />
            </button>
          </div>

          {/* Bottom Metadata Overlay */}
          <div className="pointer-events-none absolute inset-x-0 bottom-0 z-10 p-4 pb-5 bg-gradient-to-t from-black/85 via-black/35 to-transparent">
            <div className="pr-14">
              <div className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full bg-white/15 text-[11px] font-semibold text-white/90 mb-1.5">
                <Clapperboard size={11} />
                <span>{item.providerValue}</span>
              </div>
              <h2 className="text-sm font-bold text-white line-clamp-2 leading-snug">
                {item.title}
              </h2>
            </div>
          </div>

          {/* Zero-Re-Render Timeline Progress Bar */}
          <div className="pointer-events-none absolute inset-x-0 bottom-0 z-20 h-1 bg-white/20">
            <div
              ref={progressFillRef}
              className="h-full w-full bg-white origin-left will-change-transform"
              style={{transform: 'scaleX(0)'}}
            />
          </div>
        </div>
      </section>
    );
  },
);

ShortVideoCard.displayName = 'ShortVideoCard';

export const Shorts: React.FC = () => {
  const colors = useM3Colors();
  const {navigate, activeTab, currentScreen} = useVegaNavigation();
  const {installedProviders, provider: activeProvider} = useContentStore();

  const remoteBackendBase = settingsStorage.getRemoteBackendUrl();
  const netlifyFallbackBase = getNetlifyFallbackBaseUrl();
  const isRemoteHost =
    typeof window !== 'undefined' && isStaticOrGitHubPagesHost();

  const [items, setItems] = useState<ShortFeedItem[]>(() =>
    parseQuerySeedShorts(),
  );
  const [activeIndex, setActiveIndex] = useState<number>(0);
  const activeIndexRef = useRef<number>(0);
  activeIndexRef.current = activeIndex;

  const [isLoadingFeed, setIsLoadingFeed] = useState<boolean>(false);
  const [feedError, setFeedError] = useState<string | null>(null);
  const [resolvedStreams, setResolvedStreams] = useState<
    Record<string, Stream | null>
  >({});
  const [resolvingMap, setResolvingMap] = useState<Record<string, boolean>>({});
  const [streamErrorMap, setStreamErrorMap] = useState<
    Record<string, string | null>
  >({});

  const [isMuted, setIsMuted] = useState<boolean>(false);
  const [isLooping, setIsLooping] = useState<boolean>(true);
  const [playbackSpeed, setPlaybackSpeed] = useState<number>(1);
  const [screenVisible, setScreenVisible] = useState<boolean>(true);
  const [urlInputOpen, setUrlInputOpen] = useState<boolean>(false);
  const [customUrlInput, setCustomUrlInput] = useState<string>('');

  const feedContainerRef = useRef<HTMLDivElement | null>(null);
  const videoRefs = useRef<Map<number, HTMLVideoElement>>(new Map());
  const resolvingRef = useRef<Set<string>>(new Set());
  const resolvedStreamsRef = useRef<Record<string, Stream | null>>(resolvedStreams);
  resolvedStreamsRef.current = resolvedStreams;
  const programmaticScrollRef = useRef<{target: number; until: number} | null>(
    null,
  );

  const screenIsFocused =
    screenVisible && currentScreen.name === 'Tabs' && activeTab === 'Shorts';

  const registerVideoRef = useCallback(
    (index: number, video: HTMLVideoElement | null) => {
      if (video) {
        videoRefs.current.set(index, video);
      } else {
        videoRefs.current.delete(index);
      }
    },
    [],
  );

  const pauseAllInactiveVideos = useCallback((keepIndex: number) => {
    videoRefs.current.forEach((vid, idx) => {
      if (idx !== keepIndex && !vid.paused) {
        vid.pause();
      }
    });
  }, []);

  // Pause immediately on tab hide or screen exit
  useEffect(() => {
    const onVisibilityChange = () => {
      const visible = document.visibilityState === 'visible';
      setScreenVisible(visible);
      if (!visible) {
        videoRefs.current.forEach(v => {
          if (!v.paused) v.pause();
        });
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
      videoRefs.current.forEach(v => {
        if (!v.paused) v.pause();
      });
    };
  }, []);

  // Expose active index + pause inactive immediately whenever activeIndex changes
  useEffect(() => {
    activeIndexRef.current = activeIndex;
    pauseAllInactiveVideos(activeIndex);
  }, [activeIndex, pauseAllInactiveVideos]);

  const loadFeedFromProviders = useCallback(async () => {
    const querySeed = parseQuerySeedShorts();
    if (querySeed.length > 0) {
      setItems(querySeed);
      setFeedError(null);
      const seededStreams: Record<string, Stream | null> = {};
      querySeed.forEach(item => {
        if (item.directStream) seededStreams[item.id] = item.directStream;
      });
      setResolvedStreams(prev => ({...prev, ...seededStreams}));
      return;
    }

    if (!installedProviders || installedProviders.length === 0) {
      setItems([]);
      setFeedError('No providers installed. Install YouTube or a video provider in Extensions.');
      return;
    }

    setIsLoadingFeed(true);
    setFeedError(null);
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 15000);

    try {
      const youtubeProvider = installedProviders.find(p =>
        /youtube/i.test(p.value) || /youtube/i.test(p.display_name || ''),
      );
      const candidates = [
        youtubeProvider,
        activeProvider?.value ? activeProvider : undefined,
        ...installedProviders,
      ].filter(
        (p, i, arr): p is NonNullable<typeof p> =>
          Boolean(p?.value) && arr.findIndex(x => x?.value === p?.value) === i,
      );

      let collected: ShortFeedItem[] = [];
      for (const candidate of candidates) {
        try {
          let posts: Post[] = [];
          if (/youtube/i.test(candidate.value)) {
            posts = await providerManager
              .getSearchPosts({
                searchQuery: '#shorts',
                page: 1,
                providerValue: candidate.value,
                sourceAuthor: candidate.source?.author,
                signal: controller.signal,
              })
              .catch(() => []);
          }
          if (!posts || posts.length === 0) {
            const catalog = await providerManager.getCatalogAsync({
              providerValue: candidate.value,
              sourceAuthor: candidate.source?.author,
              signal: controller.signal,
            });
            const preferredFilter =
              catalog.find(c => /short|trending|latest|popular/i.test(c.title))
                ?.filter || catalog[0]?.filter;
            if (preferredFilter) {
              posts = await providerManager.getPosts({
                filter: preferredFilter,
                page: 1,
                providerValue: candidate.value,
                sourceAuthor: candidate.source?.author,
                signal: controller.signal,
              });
            }
          }

          if (posts && posts.length > 0) {
            collected = posts.slice(0, 20).map((post, idx) => ({
              id: `${candidate.value}::${post.link}::${idx}`,
              title: post.title || `Clip ${idx + 1}`,
              poster: post.image || undefined,
              link: post.link,
              providerValue: candidate.value,
              sourceAuthor: candidate.source?.author,
            }));
            break;
          }
        } catch {
          // Try next installed provider
        }
      }

      if (collected.length === 0) {
        setFeedError(
          'Could not load Shorts from installed providers right now. Retry or load a direct stream URL.',
        );
      }
      setItems(collected);
      setActiveIndex(0);
    } finally {
      window.clearTimeout(timer);
      setIsLoadingFeed(false);
    }
  }, [installedProviders, activeProvider]);

  useEffect(() => {
    void loadFeedFromProviders();
  }, [loadFeedFromProviders]);

  const resolveStreamForItem = useCallback(
    async (item: ShortFeedItem, force = false) => {
      if (!item) return;
      if (item.directStream) {
        if (resolvedStreamsRef.current[item.id] !== item.directStream) {
          setResolvedStreams(prev => ({...prev, [item.id]: item.directStream!}));
        }
        return;
      }
      if (!force && resolvedStreamsRef.current[item.id] !== undefined) return;
      if (resolvingRef.current.has(item.id)) return;

      resolvingRef.current.add(item.id);
      setResolvingMap(prev => ({...prev, [item.id]: true}));
      setStreamErrorMap(prev => ({...prev, [item.id]: null}));

      const controller = new AbortController();
      const timer = window.setTimeout(() => controller.abort(), 16000);

      try {
        const meta = await providerManager.getMeta({
          link: item.link,
          provider: item.providerValue,
          sourceAuthor: item.sourceAuthor,
          signal: controller.signal,
        });

        let targetEpisodeLink = item.link;
        let targetType = meta?.type || 'movie';

        const firstLinkGroup = meta?.linkList?.[0];
        if (firstLinkGroup?.directLinks?.[0]?.link) {
          targetEpisodeLink = firstLinkGroup.directLinks[0].link;
          targetType = firstLinkGroup.directLinks[0].type || targetType;
        } else if (firstLinkGroup?.episodesLink) {
          const eps = await providerManager
            .getEpisodes({
              url: firstLinkGroup.episodesLink,
              providerValue: item.providerValue,
              sourceAuthor: item.sourceAuthor,
              signal: controller.signal,
            })
            .catch(() => [] as EpisodeLink[]);
          if (eps[0]?.link) {
            targetEpisodeLink = eps[0].link;
            targetType = meta?.type || 'series';
          }
        }

        const streams = await providerManager.getStream({
          link: targetEpisodeLink,
          type: targetType,
          providerValue: item.providerValue,
          sourceAuthor: item.sourceAuthor,
          signal: controller.signal,
        });

        const chosen = pickPlayableStream(streams);
        setResolvedStreams(prev => ({...prev, [item.id]: chosen}));
        if (!chosen) {
          setStreamErrorMap(prev => ({
            ...prev,
            [item.id]: 'No playable video stream returned by provider.',
          }));
        }
      } catch (err: unknown) {
        setResolvedStreams(prev => ({...prev, [item.id]: null}));
        setStreamErrorMap(prev => ({
          ...prev,
          [item.id]:
            err instanceof Error
              ? err.message
              : 'Failed to resolve stream for this short.',
        }));
      } finally {
        window.clearTimeout(timer);
        resolvingRef.current.delete(item.id);
        setResolvingMap(prev => ({...prev, [item.id]: false}));
      }
    },
    [],
  );

  // Resolve current item and look ahead 1 item ahead for instant seamless swipe
  useEffect(() => {
    if (items.length === 0) return;
    const cur = items[activeIndex];
    const next = items[activeIndex + 1];
    if (cur) void resolveStreamForItem(cur);
    if (next) void resolveStreamForItem(next);
  }, [items, activeIndex, resolveStreamForItem]);

  // Observe vertical snap cards so activeIndex matches visible viewport
  useEffect(() => {
    const container = feedContainerRef.current;
    if (!container || items.length === 0) return;

    const sections = container.querySelectorAll<HTMLElement>(
      '[data-short-index]',
    );
    const observer = new IntersectionObserver(
      entries => {
        for (const entry of entries) {
          if (entry.isIntersecting && entry.intersectionRatio >= 0.6) {
            const idx = Number(
              (entry.target as HTMLElement).dataset.shortIndex,
            );
            if (!Number.isFinite(idx)) continue;
            const lock = programmaticScrollRef.current;
            if (lock) {
              if (idx === lock.target) {
                programmaticScrollRef.current = null;
              } else if (Date.now() < lock.until) {
                continue;
              } else {
                programmaticScrollRef.current = null;
              }
            }
            if (idx !== activeIndexRef.current) {
              activeIndexRef.current = idx;
              pauseAllInactiveVideos(idx);
              setActiveIndex(idx);
            }
          }
        }
      },
      {root: container, threshold: [0.6]},
    );

    sections.forEach(s => observer.observe(s));
    return () => observer.disconnect();
  }, [items, pauseAllInactiveVideos]);

  const goToIndex = useCallback(
    (nextIndex: number) => {
      if (nextIndex < 0 || nextIndex >= items.length) return;
      programmaticScrollRef.current = {
        target: nextIndex,
        until: Date.now() + 900,
      };
      activeIndexRef.current = nextIndex;
      pauseAllInactiveVideos(nextIndex);
      setActiveIndex(nextIndex);
      const container = feedContainerRef.current;
      const target = container?.querySelector<HTMLElement>(
        `[data-short-index="${nextIndex}"]`,
      );
      if (container && target) {
        container.scrollTo({top: target.offsetTop, behavior: 'smooth'});
      }
    },
    [items.length, pauseAllInactiveVideos],
  );

  // Keyboard navigation when Shorts tab is focused
  useEffect(() => {
    if (!screenIsFocused) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')
      ) {
        return;
      }
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        goToIndex(activeIndexRef.current + 1);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        goToIndex(activeIndexRef.current - 1);
      } else if (e.key.toLowerCase() === 'm') {
        e.preventDefault();
        setIsMuted(m => !m);
      } else if (e.key === ' ') {
        e.preventDefault();
        if (target && target.tagName === 'BUTTON') {
          target.blur();
        }
        const vid = videoRefs.current.get(activeIndexRef.current);
        if (vid) {
          if (vid.paused) vid.play().catch(() => {});
          else vid.pause();
        }
      }
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key === ' ') {
        const target = e.target as HTMLElement | null;
        if (
          !target ||
          (target.tagName !== 'INPUT' && target.tagName !== 'TEXTAREA')
        ) {
          e.preventDefault();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
    };
  }, [screenIsFocused, goToIndex]);

  const handleOpenFullPlayer = useCallback(
    (item: ShortFeedItem, stream: Stream | null) => {
      navigate({
        name: 'Player',
        params: {
          linkList: [{title: item.title, link: item.link}],
          episodeIndex: 0,
          type: 'movie',
          primaryTitle: item.title,
          poster: {poster: item.poster},
          providerValue:
            item.providerValue === 'direct' ? undefined : item.providerValue,
          sourceAuthor: item.sourceAuthor,
          file: stream?.link,
          infoUrl: item.link,
        },
      });
    },
    [navigate],
  );

  const handleForceMute = useCallback(() => {
    setIsMuted(true);
  }, []);

  const handleToggleMute = useCallback(() => {
    setIsMuted(m => !m);
  }, []);

  const handleToggleLoop = useCallback(() => {
    setIsLooping(l => !l);
  }, []);

  const handleRetryResolve = useCallback(
    (targetItem: ShortFeedItem) => {
      void resolveStreamForItem(targetItem, true);
    },
    [resolveStreamForItem],
  );

  const handleCycleSpeed = useCallback(() => {
    setPlaybackSpeed(prev => {
      const steps = [1, 1.25, 1.5, 2];
      const idx = steps.indexOf(prev);
      return steps[(idx + 1) % steps.length];
    });
  }, []);

  const handleAddCustomUrl = useCallback(
    (e: React.FormEvent) => {
      e.preventDefault();
      const raw = customUrlInput.trim();
      if (!raw) return;
      const lower = raw.toLowerCase();
      const type = lower.includes('.m3u8')
        ? 'm3u8'
        : lower.includes('.mpd')
          ? 'mpd'
          : 'mp4';
      const newItem: ShortFeedItem = {
        id: `custom-${Date.now()}`,
        title: raw.split('/').pop()?.split('?')[0] || 'Custom Short Stream',
        link: raw,
        providerValue: 'direct',
        directStream: {server: 'Direct', link: raw, type},
      };
      setResolvedStreams(prev => ({...prev, [newItem.id]: newItem.directStream!}));
      setItems(prev => [newItem, ...prev]);
      setActiveIndex(0);
      setCustomUrlInput('');
      setUrlInputOpen(false);
    },
    [customUrlInput],
  );

  return (
    <div
      className="relative w-full h-[100dvh] max-h-[100dvh] overflow-hidden flex flex-col bg-black"
      data-testid="shorts-screen">
      {/* Compact Top Overlay Bar */}
      <div className="pointer-events-none absolute top-0 inset-x-0 z-30 flex items-center justify-between px-4 py-3 bg-gradient-to-b from-black/75 to-transparent">
        <div className="pointer-events-auto flex items-center gap-2">
          <Clapperboard size={18} className="text-white" />
          <span className="text-sm font-bold text-white tracking-tight">
            Shorts
          </span>
          {items.length > 0 && (
            <span className="text-xs text-white/70 font-medium">
              {activeIndex + 1} / {items.length}
            </span>
          )}
        </div>

        <div className="pointer-events-auto flex items-center gap-2">
          <button
            type="button"
            onClick={() => setUrlInputOpen(v => !v)}
            title="Play Direct Stream URL"
            className="px-3 py-1.5 rounded-full bg-white/15 hover:bg-white/25 text-white text-xs font-semibold flex items-center gap-1.5 cursor-pointer">
            <Link2 size={13} />
            URL
          </button>
          <button
            type="button"
            onClick={() => void loadFeedFromProviders()}
            disabled={isLoadingFeed}
            title="Refresh Shorts"
            className="p-2 rounded-full bg-white/15 hover:bg-white/25 text-white cursor-pointer disabled:opacity-50">
            <RefreshCw
              size={14}
              className={isLoadingFeed ? 'animate-spin' : ''}
            />
          </button>
        </div>
      </div>

      {/* Optional Direct URL Input Popover */}
      {urlInputOpen && (
        <form
          onSubmit={handleAddCustomUrl}
          className="absolute top-14 right-4 z-40 w-[min(92vw,360px)] p-3 rounded-2xl border border-white/15 bg-neutral-950/95 shadow-2xl flex items-center gap-2">
          <input
            type="url"
            value={customUrlInput}
            onChange={e => setCustomUrlInput(e.target.value)}
            placeholder="https://.../short.mp4 or .m3u8"
            className="flex-1 bg-white/10 text-white text-xs px-3 py-2 rounded-xl outline-none border border-white/10 focus:border-white/40"
            required
          />
          <button
            type="submit"
            className="px-3 py-2 rounded-xl bg-white text-black text-xs font-bold cursor-pointer">
            Play
          </button>
          <button
            type="button"
            onClick={() => setUrlInputOpen(false)}
            className="p-1.5 text-white/70 hover:text-white cursor-pointer">
            <X size={15} />
          </button>
        </form>
      )}

      {/* Prev / Next Navigation Buttons on Desktop/Tablet */}
      {items.length > 1 && (
        <div className="hidden sm:flex flex-col gap-2 absolute right-5 top-1/2 -translate-y-1/2 z-30">
          <button
            type="button"
            data-testid="shorts-prev-btn"
            disabled={activeIndex <= 0}
            onClick={() => goToIndex(activeIndex - 1)}
            title="Previous Short"
            className="w-10 h-10 rounded-full bg-white/15 hover:bg-white/25 disabled:opacity-30 text-white flex items-center justify-center cursor-pointer">
            <ChevronUp size={20} />
          </button>
          <button
            type="button"
            data-testid="shorts-next-btn"
            disabled={activeIndex >= items.length - 1}
            onClick={() => goToIndex(activeIndex + 1)}
            title="Next Short"
            className="w-10 h-10 rounded-full bg-white/15 hover:bg-white/25 disabled:opacity-30 text-white flex items-center justify-center cursor-pointer">
            <ChevronDown size={20} />
          </button>
        </div>
      )}

      {/* Empty / Loading / Error State */}
      {items.length === 0 ? (
        <div
          className="flex-1 flex flex-col items-center justify-center p-6 text-center pb-24 sm:pb-6"
          style={{backgroundColor: colors.background, color: colors.onSurface}}>
          {isLoadingFeed ? (
            <>
              <div className="w-10 h-10 rounded-full border-3 border-white/20 border-t-white animate-spin mb-3" />
              <p className="text-sm font-medium opacity-80">
                Loading Shorts feed...
              </p>
            </>
          ) : (
            <>
              <Clapperboard size={40} className="opacity-45 mb-3" />
              <h2 className="text-base font-bold mb-1">No Shorts loaded</h2>
              <p
                className="text-xs max-w-sm mb-4"
                style={{color: colors.onSurfaceVariant}}>
                {feedError ||
                  'Install a video provider in Extensions or load a direct stream URL.'}
              </p>
              <div className="flex flex-wrap items-center justify-center gap-2">
                <button
                  type="button"
                  onClick={() => void loadFeedFromProviders()}
                  className="px-4 py-2 rounded-full text-xs font-semibold flex items-center gap-1.5 cursor-pointer"
                  style={{
                    backgroundColor: colors.primary,
                    color: colors.onPrimary,
                  }}>
                  <RefreshCw size={13} />
                  Retry
                </button>
                <button
                  type="button"
                  onClick={() => setUrlInputOpen(true)}
                  className="px-4 py-2 rounded-full text-xs font-semibold border cursor-pointer"
                  style={{
                    borderColor: colors.outlineVariant,
                    color: colors.onSurface,
                  }}>
                  Load Stream URL
                </button>
                <button
                  type="button"
                  onClick={() => navigate({name: 'Extensions'})}
                  className="px-4 py-2 rounded-full text-xs font-semibold border cursor-pointer"
                  style={{
                    borderColor: colors.outlineVariant,
                    color: colors.onSurface,
                  }}>
                  Extensions
                </button>
              </div>
            </>
          )}
        </div>
      ) : (
        <div
          ref={feedContainerRef}
          className="relative flex-1 min-h-0 w-full h-full overflow-y-scroll snap-y snap-mandatory pb-16 sm:pb-0">
          {items.map((item, index) => (
            <ShortVideoCard
              key={item.id}
              item={item}
              index={index}
              activeIndex={activeIndex}
              activeIndexRef={activeIndexRef}
              resolvedStream={
                resolvedStreams[item.id] ?? item.directStream ?? null
              }
              streamError={streamErrorMap[item.id] ?? null}
              isResolvingStream={Boolean(resolvingMap[item.id])}
              isMuted={isMuted}
              isLooping={isLooping}
              playbackSpeed={playbackSpeed}
              isRemoteHost={isRemoteHost}
              remoteBackendBase={remoteBackendBase}
              netlifyFallbackBase={netlifyFallbackBase}
              screenVisible={screenIsFocused}
              registerVideoRef={registerVideoRef}
              onForceMute={handleForceMute}
              onToggleMute={handleToggleMute}
              onToggleLoop={handleToggleLoop}
              onCycleSpeed={handleCycleSpeed}
              onOpenFullPlayer={handleOpenFullPlayer}
              onRetryResolve={handleRetryResolve}
            />
          ))}
        </div>
      )}
    </div>
  );
};
