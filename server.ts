import 'dotenv/config';
import crypto from 'crypto';
import fs from 'fs';
import {spawn, execFile, execFileSync} from 'child_process';
import {promisify} from 'util';
import express from 'express';
import path from 'path';
import {fileURLToPath} from 'url';
import {
  buildCorsHeaders,
  buildFfmpegHeadersArg,
  computeCryptoDigest,
  executeApiProxy,
  fetchModflixBaseUrls,
  isKnownH2OrCdnHost,
  parseEncodedHeaders,
  prepareStreamProxyResponse,
  type ProbedStreamInfo,
} from './server/proxyCore.ts';

export type {ProbedStreamInfo};

function resolveServerPort(rawPort = process.env.PORT): number {
  const trimmed = String(rawPort ?? '').trim();
  if (!trimmed) return 3000;
  const parsed = Number(trimmed);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    return 3000;
  }
  return parsed;
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DIST_DIR = path.join(__dirname, 'dist');
const DIST_INDEX_HTML = path.join(DIST_DIR, 'index.html');
const DEV_INDEX_HTML = path.join(__dirname, 'index.html');

function shouldRunApiOnlyMode(): boolean {
  const requestedApiOnly = ['true', '1'].includes(
    String(process.env.API_ONLY || '').trim().toLowerCase(),
  );
  if (!requestedApiOnly) return false;
  const isAiStudioHost =
    Boolean(process.env.K_SERVICE?.startsWith('ais-')) ||
    String(process.env.APP_URL || '').includes('.run.app') ||
    String(process.env.APP_URL || '').includes('ai.studio');
  if (isAiStudioHost) return false;
  const hasFrontend =
    process.env.NODE_ENV !== 'production'
      ? fs.existsSync(DEV_INDEX_HTML)
      : fs.existsSync(DIST_INDEX_HTML);
  return !hasFrontend;
}

const SERVER_PORT = resolveServerPort();
const SERVER_HOST = '0.0.0.0';
const API_ONLY = shouldRunApiOnlyMode();
const RUNTIME_ENV = process.env.K_SERVICE ? 'cloud-run' : 'node-express';
const execFileAsync = promisify(execFile);

function checkBinaryAvailable(bin: string, flag = '-version'): boolean {
  try {
    execFileSync(bin, [flag], {stdio: 'ignore', timeout: 3000});
    return true;
  } catch {
    return false;
  }
}

const FFMPEG_AVAILABLE = checkBinaryAvailable('ffmpeg', '-version');
const FFPROBE_AVAILABLE = checkBinaryAvailable('ffprobe', '-version');

function buildLoopbackStreamUrl(
  targetUrl: string,
  customHeaders: Record<string, string>,
): string {
  const params = new URLSearchParams({url: targetUrl});
  if (customHeaders && Object.keys(customHeaders).length > 0) {
    params.set(
      'headers',
      Buffer.from(JSON.stringify(customHeaders)).toString('base64'),
    );
  }
  return `http://127.0.0.1:${SERVER_PORT}/api/stream-proxy?${params.toString()}`;
}

const probeCache = new Map<string, {at: number; info: ProbedStreamInfo}>();

async function runFfprobeOnInput(inputUrl: string, headerStr: string) {
  const args: string[] = [
    '-v',
    'quiet',
    '-print_format',
    'json',
    '-show_format',
    '-show_streams',
    '-rw_timeout',
    '15000000',
  ];

  if (headerStr) {
    args.push('-headers', headerStr);
  }
  args.push(inputUrl);

  const {stdout} = await execFileAsync('ffprobe', args, {
    timeout: 18000,
    maxBuffer: 8 * 1024 * 1024,
  });

  return JSON.parse(stdout || '{}');
}

async function probeRemoteStream(
  targetUrl: string,
  customHeaders: Record<string, string>,
): Promise<ProbedStreamInfo> {
  if (!FFPROBE_AVAILABLE) {
    throw new Error('ffprobe is not installed on this server');
  }

  const cacheKey = `${targetUrl}::${JSON.stringify(customHeaders)}`;
  const cached = probeCache.get(cacheKey);
  if (cached && Date.now() - cached.at < 10 * 60 * 1000) {
    return cached.info;
  }

  let parsed: any;
  if (isKnownH2OrCdnHost(targetUrl)) {
    parsed = await runFfprobeOnInput(
      buildLoopbackStreamUrl(targetUrl, customHeaders),
      '',
    );
  } else {
    try {
      parsed = await runFfprobeOnInput(
        targetUrl,
        buildFfmpegHeadersArg(customHeaders),
      );
    } catch {
      parsed = await runFfprobeOnInput(
        buildLoopbackStreamUrl(targetUrl, customHeaders),
        '',
      );
    }
  }
  const streams: any[] = Array.isArray(parsed.streams) ? parsed.streams : [];
  const format = parsed.format || {};

  const videoStream = streams.find(s => s.codec_type === 'video') || {};
  const audioStreams = streams.filter(s => s.codec_type === 'audio');
  const subtitleStreams = streams.filter(s => s.codec_type === 'subtitle');

  const duration = Number(format.duration || videoStream.duration || 0) || 0;

  const info: ProbedStreamInfo = {
    duration,
    formatName: String(format.format_name || ''),
    videoCodec: String(videoStream.codec_name || '').toLowerCase(),
    width: Number(videoStream.width || 0),
    height: Number(videoStream.height || 0),
    audioTracks: audioStreams.map((a, idx) => ({
      index: idx,
      streamIndex: Number(a.index ?? idx),
      codec: String(a.codec_name || '').toLowerCase(),
      language: String(a.tags?.language || a.tags?.LANGUAGE || 'und'),
      title: String(
        a.tags?.title ||
          a.tags?.TITLE ||
          a.tags?.handler_name ||
          `Audio ${idx + 1}`,
      ),
      channels: Number(a.channels || 2),
    })),
    subtitleTracks: subtitleStreams
      .filter(s => {
        const c = String(s.codec_name || '').toLowerCase();
        return (
          c.includes('subrip') ||
          c.includes('srt') ||
          c.includes('ass') ||
          c.includes('ssa') ||
          c.includes('webvtt') ||
          c.includes('mov_text') ||
          c.includes('text')
        );
      })
      .map((s, idx) => ({
        index: idx,
        streamIndex: Number(s.index ?? idx),
        codec: String(s.codec_name || '').toLowerCase(),
        language: String(s.tags?.language || s.tags?.LANGUAGE || 'en'),
        title: String(
          s.tags?.title || s.tags?.TITLE || `Track ${idx + 1}`,
        ),
      })),
  };

  probeCache.set(cacheKey, {at: Date.now(), info});
  return info;
}

function getProxyOrigin(req: express.Request): string {
  const proto = String(
    req.headers['x-forwarded-proto'] || req.protocol || 'http',
  )
    .split(',')[0]
    .trim();
  const host = String(
    req.headers['x-forwarded-host'] || req.get('host') || '',
  )
    .split(',')[0]
    .trim();
  return host ? `${proto}://${host}` : '';
}

async function startServer() {
  const app = express();
  const PORT = SERVER_PORT;

  app.set('trust proxy', 1);
  app.use(express.json({limit: '25mb'}));

  app.use('/api', (req, res, next) => {
    const cors = buildCorsHeaders(
      String(req.headers.origin || ''),
      String(req.headers['access-control-request-headers'] || ''),
    );
    for (const [k, v] of Object.entries(cors)) {
      res.setHeader(k, v);
    }
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  });

  app.get(['/api/health', '/health', '/healthz'], (_req, res) => {
    res.json({
      ok: true,
      status: 'healthy',
      service: 'vega-web-server',
      runtime: RUNTIME_ENV,
      apiOnly: API_ONLY,
      remoteBackendCapable: true,
      ffmpegAvailable: FFMPEG_AVAILABLE,
      ffprobeAvailable: FFPROBE_AVAILABLE,
      uptime: Math.floor(process.uptime()),
      timestamp: new Date().toISOString(),
    });
  });

  const handleApiProxy = async (req: express.Request, res: express.Response) => {
    const isQueryMode =
      req.method === 'GET' ||
      req.method === 'HEAD' ||
      (!req.body?.url && typeof req.query?.url === 'string');

    let parsedQueryHeaders: Record<string, string> = {};
    if (
      isQueryMode &&
      typeof req.query?.headers === 'string' &&
      req.query.headers.trim()
    ) {
      try {
        parsedQueryHeaders = JSON.parse(req.query.headers);
      } catch {
        parsedQueryHeaders = {};
      }
    }

    const {
      url,
      method = isQueryMode
        ? String(req.query?.method || req.method || 'GET')
        : 'GET',
      headers = parsedQueryHeaders,
      bodyBase64,
      redirect = 'follow',
    } = isQueryMode
      ? {
          url: typeof req.query?.url === 'string' ? req.query.url : '',
          method:
            typeof req.query?.method === 'string'
              ? req.query.method
              : req.method === 'HEAD'
                ? 'HEAD'
                : 'GET',
          headers: parsedQueryHeaders,
          bodyBase64:
            typeof req.query?.bodyBase64 === 'string'
              ? req.query.bodyBase64
              : undefined,
          redirect: req.query?.redirect === 'manual' ? 'manual' : 'follow',
        }
      : req.body || {};

    try {
      const payload = await executeApiProxy(
        {url, method, headers, bodyBase64, redirect},
        {overallBudgetMs: 16500},
      );
      res.json(payload);
    } catch (error: any) {
      const msg = error?.message || 'Proxy request failed';
      const isValidationError =
        msg.includes('Missing or invalid url') ||
        msg.includes('Malformed target URL') ||
        msg.includes('Unsupported URL protocol') ||
        msg.includes('Target host is not permitted');
      const target =
        typeof url === 'string' && url
          ? (() => {
              try {
                const u = new URL(url);
                return `${u.origin}${u.pathname}`;
              } catch {
                return 'invalid-url';
              }
            })()
          : 'missing-url';
      console.warn(
        `[Proxy] FAIL ${String(method || 'GET').toUpperCase()} ${target} -> ${msg}`,
      );
      res.status(isValidationError ? 400 : 502).json({error: msg});
    }
  };

  app.get('/api/proxy', handleApiProxy);
  app.post('/api/proxy', handleApiProxy);
  app.put('/api/proxy', handleApiProxy);
  app.patch('/api/proxy', handleApiProxy);
  app.delete('/api/proxy', handleApiProxy);
  app.head('/api/proxy', handleApiProxy);
  app.get('/api/edge-proxy', handleApiProxy);
  app.post('/api/edge-proxy', handleApiProxy);
  app.put('/api/edge-proxy', handleApiProxy);
  app.patch('/api/edge-proxy', handleApiProxy);
  app.delete('/api/edge-proxy', handleApiProxy);
  app.head('/api/edge-proxy', handleApiProxy);

  app.get('/api/base-url', async (req, res) => {
    try {
      const providerValue = String(req.query.provider || '').trim();
      const map = await fetchModflixBaseUrls();
      if (!providerValue) {
        res.json(map);
        return;
      }
      const entry =
        map[providerValue] ||
        Object.entries(map).find(
          ([k]) => k.toLowerCase() === providerValue.toLowerCase(),
        )?.[1];
      res.json({
        provider: providerValue,
        url: entry?.url || '',
        name: entry?.name || providerValue,
      });
    } catch (error: any) {
      res.status(500).json({error: error?.message || 'Failed to resolve base URL'});
    }
  });

  app.post('/api/crypto/digest', (req, res) => {
    try {
      const {algorithm = 'SHA-256', data = '', encoding = 'hex'} = req.body || {};
      const digest = computeCryptoDigest(algorithm, data, encoding);
      res.json({digest});
    } catch (err: any) {
      res.status(400).json({error: err?.message || 'Crypto digest failed'});
    }
  });

  app.get('/api/probe-stream', async (req, res) => {
    try {
      const targetUrl = String(req.query.url || '').trim();
      const encodedHeaders = String(req.query.headers || '').trim();
      if (!targetUrl) {
        res.status(400).json({error: 'Missing url parameter'});
        return;
      }
      const customHeaders = parseEncodedHeaders(encodedHeaders);
      const info = await probeRemoteStream(targetUrl, customHeaders);
      res.json(info);
    } catch (err: any) {
      res.status(200).json({
        duration: 0,
        formatName: '',
        videoCodec: '',
        width: 0,
        height: 0,
        audioTracks: [],
        subtitleTracks: [],
        error: err?.message || 'Probe failed',
      });
    }
  });

  app.get('/api/subtitle-extract', (req, res) => {
    const targetUrl = String(req.query.url || '').trim();
    const encodedHeaders = String(req.query.headers || '').trim();
    const trackIndex = Math.max(0, parseInt(String(req.query.track || '0'), 10) || 0);
    const startSec = Math.max(0, parseFloat(String(req.query.start || '0')) || 0);

    if (!targetUrl) {
      res.status(400).send('Missing url');
      return;
    }

    if (!FFMPEG_AVAILABLE) {
      res.status(503).send('ffmpeg is not installed on this server');
      return;
    }

    const customHeaders = parseEncodedHeaders(encodedHeaders);
    const useLoopback = isKnownH2OrCdnHost(targetUrl);
    const inputUrl = useLoopback
      ? buildLoopbackStreamUrl(targetUrl, customHeaders)
      : targetUrl;
    const headerStr = useLoopback ? '' : buildFfmpegHeadersArg(customHeaders);

    const args: string[] = ['-v', 'error'];
    if (headerStr) {
      args.push('-headers', headerStr);
    }
    if (startSec > 0) {
      args.push('-ss', String(startSec));
    }
    args.push(
      '-i',
      inputUrl,
      '-map',
      `0:s:${trackIndex}`,
      '-f',
      'webvtt',
      'pipe:1',
    );

    res.setHeader('Content-Type', 'text/vtt; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');

    const ff = spawn('ffmpeg', args, {stdio: ['ignore', 'pipe', 'ignore']});
    ff.stdout.pipe(res);

    ff.on('error', () => {
      if (!res.headersSent) {
        res.status(502).end();
      } else {
        res.end();
      }
    });

    req.on('close', () => {
      ff.kill('SIGKILL');
    });
  });

  app.get('/api/resolve-keyframe', async (req, res) => {
    try {
      const targetUrl = String(req.query.url || '').trim();
      const encodedHeaders = String(req.query.headers || '').trim();
      const targetSec = Math.max(0, parseFloat(String(req.query.start || '0')) || 0);
      if (!targetUrl || !FFPROBE_AVAILABLE || targetSec <= 0) {
        res.json({keyframeSec: targetSec});
        return;
      }
      const customHeaders = parseEncodedHeaders(encodedHeaders);
      const useLoopback = isKnownH2OrCdnHost(targetUrl);
      const inputUrl = useLoopback
        ? buildLoopbackStreamUrl(targetUrl, customHeaders)
        : targetUrl;
      const headerStr = useLoopback ? '' : buildFfmpegHeadersArg(customHeaders);
      const winStart = Math.max(0, targetSec - 20);
      const winEnd = targetSec + 0.5;
      const args: string[] = [
        '-v',
        'quiet',
        '-rw_timeout',
        '4000000',
        '-read_intervals',
        `${winStart}%${winEnd}`,
        '-select_streams',
        'v:0',
        '-show_entries',
        'packet=pts_time,flags',
        '-of',
        'csv=p=0',
      ];
      if (headerStr) {
        args.push('-headers', headerStr);
      }
      args.push(inputUrl);
      const {stdout} = await execFileAsync('ffprobe', args, {
        timeout: 4500,
        maxBuffer: 2 * 1024 * 1024,
      });
      const kfs = String(stdout || '')
        .split('\n')
        .map(line => line.trim().split(','))
        .filter(([pts, flags]) => flags && flags.includes('K') && pts && Number.isFinite(Number(pts)))
        .map(([pts]) => Number(pts))
        .filter(pts => pts <= targetSec + 0.05)
        .sort((a, b) => b - a);
      res.json({keyframeSec: kfs.length > 0 ? kfs[0] : targetSec});
    } catch {
      const targetSec = Math.max(0, parseFloat(String(req.query.start || '0')) || 0);
      res.json({keyframeSec: targetSec});
    }
  });

  app.get('/api/transcode-stream', async (req, res) => {
    const targetUrl = String(req.query.url || '').trim();
    const encodedHeaders = String(req.query.headers || '').trim();
    const startSec = Math.max(0, parseFloat(String(req.query.start || '0')) || 0);
    const audioIndex = Math.max(0, parseInt(String(req.query.audio || '0'), 10) || 0);
    const requestedMode = String(req.query.mode || 'auto').toLowerCase();

    if (!targetUrl) {
      res.status(400).send('Missing url parameter');
      return;
    }

    if (!FFMPEG_AVAILABLE) {
      res.status(503).send('ffmpeg is not installed on this server');
      return;
    }

    const customHeaders = parseEncodedHeaders(encodedHeaders);
    const useLoopback = isKnownH2OrCdnHost(targetUrl);
    const inputUrl = useLoopback
      ? buildLoopbackStreamUrl(targetUrl, customHeaders)
      : targetUrl;
    const headerStr = useLoopback ? '' : buildFfmpegHeadersArg(customHeaders);

    const allowHevcCopy = String(req.query.allowHevc || '').trim() === '1';
    let useSoftwareVideoTranscode =
      requestedMode === 'sw' || requestedMode === 'transcode';
    let videoCodec = '';
    if (requestedMode === 'auto') {
      try {
        const info = await probeRemoteStream(targetUrl, customHeaders);
        videoCodec = info.videoCodec;
        if (info.duration > 0) {
          res.setHeader('X-Video-Duration', String(info.duration));
        }
        if (videoCodec) {
          res.setHeader('X-Video-Codec', videoCodec);
        }
        const normalizedCodec = String(videoCodec || '').toLowerCase();
        const isDirectlyMuxableCodec =
          /^(h264|avc|avc1|vp9|vp09|av1|av01)$/.test(normalizedCodec) ||
          (allowHevcCopy && /^(hevc|h265|hev1|hvc1)$/.test(normalizedCodec));
        if (normalizedCodec && !isDirectlyMuxableCodec) {
          useSoftwareVideoTranscode = true;
        }
      } catch {
        // Default to fast remux first
      }
    }

    const args: string[] = [
      '-v',
      'error',
      '-reconnect',
      '1',
      '-reconnect_streamed',
      '1',
      '-reconnect_delay_max',
      '5',
    ];

    if (headerStr) {
      args.push('-headers', headerStr);
    }

    if (startSec > 0) {
      if (!useSoftwareVideoTranscode) {
        args.push('-noaccurate_seek');
      }
      args.push('-ss', String(startSec));
    }

    args.push('-i', inputUrl);
    args.push('-map', '0:v:0', '-map', `0:a:${audioIndex}?`, '-sn', '-dn');

    if (useSoftwareVideoTranscode) {
      args.push(
        '-vf',
        "scale='min(1920,iw)':-2,format=yuv420p",
        '-c:v',
        'libx264',
        '-preset',
        'ultrafast',
        '-tune',
        'zerolatency',
        '-crf',
        '24',
        '-maxrate',
        '6M',
        '-bufsize',
        '12M',
      );
    } else {
      args.push('-c:v', 'copy');
      if (startSec > 0) {
        args.push('-avoid_negative_ts', 'make_zero');
      }
    }

    args.push(
      '-af',
      'aresample=async=1:min_hard_comp=0.100',
      '-c:a',
      'aac',
      '-ac',
      '2',
      '-b:a',
      '192k',
      '-movflags',
      'frag_keyframe+delay_moov+default_base_moof',
      '-f',
      'mp4',
      'pipe:1',
    );

    res.status(200);
    res.setHeader('Content-Type', 'video/mp4');
    res.setHeader('Cache-Control', 'no-cache, no-store');
    res.setHeader('Connection', 'keep-alive');

    const ff = spawn('ffmpeg', args, {
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    ff.stdout.pipe(res);

    ff.on('error', () => {
      if (!res.headersSent) {
        res.status(502).end();
      } else {
        res.end();
      }
    });

    req.on('close', () => {
      ff.kill('SIGKILL');
    });
  });

  const handleLocalStreamProxy = async (
    req: express.Request,
    res: express.Response,
  ) => {
    try {
      const targetUrl = String(req.query.url || '').trim();
      const encodedHeaders = String(req.query.headers || '').trim();
      const isDownload = req.query.download === '1';

      if (!targetUrl) {
        res.status(400).send('Missing url query parameter');
        return;
      }

      const outcome = await prepareStreamProxyResponse({
        targetUrl,
        encodedHeaders,
        isDownload,
        rangeHeader: req.headers.range,
        method: req.method === 'HEAD' ? 'HEAD' : 'GET',
        proxyOrigin: getProxyOrigin(req),
        maxAltIpAttempts: 10,
      });

      res.status(outcome.status);
      for (const [k, v] of Object.entries(outcome.headers)) {
        res.setHeader(k, v);
      }

      if (outcome.kind === 'buffered') {
        res.send(outcome.body);
        return;
      }

      outcome.stream.on('end', () => {
        outcome.destroy();
      });

      outcome.stream.on('error', () => {
        outcome.destroy();
        if (!res.headersSent) {
          res.status(502).end();
        } else {
          res.end();
        }
      });

      res.on('close', () => {
        if (!res.writableEnded) {
          outcome.destroy();
        }
      });

      outcome.stream.pipe(res);
    } catch (err: any) {
      if (!res.headersSent) {
        const msg = err?.message || 'Stream proxy error';
        const isValidationError =
          msg.includes('Missing or invalid url') ||
          msg.includes('Malformed target URL') ||
          msg.includes('Unsupported URL protocol') ||
          msg.includes('Target host is not permitted');
        res.status(isValidationError ? 400 : 502).send(msg);
      }
    }
  };

  app.get('/api/stream-proxy', handleLocalStreamProxy);
  app.head('/api/stream-proxy', handleLocalStreamProxy);

  // GitHub Existing Repository Push Endpoint (main + gh-pages)
  const GITHUB_API_BASE = 'https://api.github.com';

  interface GitHubApiResult<T = any> {
    status: number;
    ok: boolean;
    headers: Headers;
    data: T | null;
    rawText: string;
    contentType: string;
    errorMessage: string;
    isHtml: boolean;
    isRateLimited: boolean;
    rateLimitResetAt?: string;
  }

  async function githubApiRequest<T = any>(
    endpointPath: string,
    opts: {
      method?: 'GET' | 'POST' | 'PUT' | 'PATCH';
      token: string;
      body?: unknown;
      maxRedirects?: number;
    },
  ): Promise<GitHubApiResult<T>> {
    const cleanAuthToken = String(opts.token || '').trim();
    if (!cleanAuthToken || /[\r\n]/.test(cleanAuthToken)) {
      return {
        status: 400,
        ok: false,
        headers: new Headers(),
        data: null,
        rawText: '',
        contentType: '',
        errorMessage: 'Invalid GitHub token format.',
        isHtml: false,
        isRateLimited: false,
      };
    }

    let currentUrl = endpointPath.startsWith('http')
      ? endpointPath
      : `${GITHUB_API_BASE}${endpointPath.startsWith('/') ? '' : '/'}${endpointPath}`;

    let currentMethod: 'GET' | 'POST' | 'PUT' | 'PATCH' = opts.method || 'GET';
    const maxRedirects = opts.maxRedirects ?? 3;

    for (let hop = 0; hop <= maxRedirects; hop++) {
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(currentUrl);
      } catch {
        return {
          status: 400,
          ok: false,
          headers: new Headers(),
          data: null,
          rawText: '',
          contentType: '',
          errorMessage: `Malformed GitHub API URL: ${currentUrl}`,
          isHtml: false,
          isRateLimited: false,
        };
      }

      if (parsedUrl.origin !== GITHUB_API_BASE) {
        return {
          status: 502,
          ok: false,
          headers: new Headers(),
          data: null,
          rawText: '',
          contentType: '',
          errorMessage: `Blocked unexpected GitHub API host "${parsedUrl.origin}". Requests must stay on ${GITHUB_API_BASE}.`,
          isHtml: false,
          isRateLimited: false,
        };
      }

      const headers: Record<string, string> = {
        Authorization: `Bearer ${cleanAuthToken}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'Vega-Web-App',
      };

      let bodyStr: string | undefined;
      if (opts.body !== undefined && currentMethod !== 'GET') {
        headers['Content-Type'] = 'application/json';
        bodyStr = JSON.stringify(opts.body);
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 15000);
      let res: Response;
      try {
        res = await fetch(parsedUrl.toString(), {
          method: currentMethod,
          headers,
          body: bodyStr,
          redirect: 'manual',
          signal: controller.signal,
        });
      } catch (fetchErr: any) {
        const isTimeout = fetchErr?.name === 'AbortError';
        return {
          status: isTimeout ? 504 : 502,
          ok: false,
          headers: new Headers(),
          data: null,
          rawText: '',
          contentType: '',
          errorMessage: isTimeout
            ? `GitHub API request timed out after 15s (${parsedUrl.pathname}).`
            : `GitHub API request failed (${parsedUrl.pathname}): ${fetchErr?.message || 'Network error'}`,
          isHtml: false,
          isRateLimited: false,
        };
      } finally {
        clearTimeout(timer);
      }

      if (
        res.status === 301 ||
        res.status === 302 ||
        res.status === 303 ||
        res.status === 307 ||
        res.status === 308
      ) {
        const location = res.headers.get('location');
        if (!location) {
          return {
            status: res.status,
            ok: false,
            headers: res.headers,
            data: null,
            rawText: '',
            contentType: (res.headers.get('content-type') || '').toLowerCase(),
            errorMessage: `GitHub API returned HTTP ${res.status} redirect without Location header.`,
            isHtml: false,
            isRateLimited: false,
          };
        }
        const nextUrl = new URL(location, parsedUrl.toString());
        if (nextUrl.origin !== GITHUB_API_BASE) {
          return {
            status: 401,
            ok: false,
            headers: res.headers,
            data: null,
            rawText: '',
            contentType: (res.headers.get('content-type') || '').toLowerCase(),
            errorMessage: `GitHub API redirected to ${nextUrl.origin}${nextUrl.pathname} instead of returning API JSON. Please reconnect GitHub or generate a new token.`,
            isHtml: true,
            isRateLimited: false,
          };
        }
        if (hop >= maxRedirects) {
          return {
            status: 502,
            ok: false,
            headers: res.headers,
            data: null,
            rawText: '',
            contentType: '',
            errorMessage: 'GitHub API exceeded maximum redirects.',
            isHtml: false,
            isRateLimited: false,
          };
        }
        currentUrl = nextUrl.toString();
        if (res.status === 301 || res.status === 302 || res.status === 303) {
          currentMethod = 'GET';
        }
        continue;
      }

      const contentType = (res.headers.get('content-type') || '').toLowerCase();
      const rawText = await res.text().catch(() => '');
      const trimmed = rawText.trim();
      const isHtml =
        contentType.includes('text/html') ||
        /^\s*<(?:!doctype\s+html|html)\b/i.test(trimmed);

      let parsedData: T | null = null;
      if (
        !isHtml &&
        trimmed &&
        (contentType.includes('application/json') ||
          contentType.includes('+json') ||
          trimmed.startsWith('{') ||
          trimmed.startsWith('['))
      ) {
        try {
          parsedData = JSON.parse(trimmed) as T;
        } catch {
          parsedData = null;
        }
      }

      const remaining = res.headers.get('x-ratelimit-remaining');
      const resetEpoch = Number(res.headers.get('x-ratelimit-reset') || 0);
      const retryAfter = res.headers.get('retry-after');
      const apiMsg =
        parsedData && typeof (parsedData as any).message === 'string'
          ? String((parsedData as any).message)
          : '';
      const isRateLimited =
        res.status === 429 ||
        (res.status === 403 &&
          (remaining === '0' || /rate limit|secondary rate/i.test(apiMsg || rawText)));

      let rateLimitResetAt: string | undefined;
      if (resetEpoch > 0) {
        rateLimitResetAt = new Date(resetEpoch * 1000).toISOString();
      } else if (retryAfter) {
        rateLimitResetAt = `retry after ${retryAfter}s`;
      }

      let errorMessage = '';
      if (!res.ok) {
        if (isHtml) {
          const titleMatch = /<title[^>]*>([^<]+)<\/title>/i.exec(rawText);
          const htmlTitle = titleMatch ? titleMatch[1].trim() : 'HTML error page';
          errorMessage = `GitHub returned HTML instead of JSON (HTTP ${res.status}: ${htmlTitle}) at ${parsedUrl.pathname}.`;
        } else if (isRateLimited) {
          errorMessage = `GitHub API rate limit reached (HTTP ${res.status})${
            apiMsg ? `: ${apiMsg}` : ''
          }${rateLimitResetAt ? ` (resets at ${rateLimitResetAt})` : ''}.`;
        } else if (apiMsg) {
          const errorsDetail = Array.isArray((parsedData as any)?.errors)
            ? (parsedData as any).errors
                .map((e: any) => e?.message || e?.code || '')
                .filter(Boolean)
                .join('; ')
            : '';
          errorMessage = errorsDetail ? `${apiMsg} (${errorsDetail})` : apiMsg;
        } else {
          errorMessage =
            trimmed.slice(0, 200) || `GitHub API HTTP ${res.status}`;
        }
      } else if (isHtml || (!parsedData && trimmed && res.status !== 204)) {
        const titleMatch = /<title[^>]*>([^<]+)<\/title>/i.exec(rawText);
        const htmlTitle = titleMatch ? titleMatch[1].trim() : 'Non-JSON response';
        errorMessage = `GitHub API returned unexpected ${
          isHtml ? 'HTML' : contentType || 'non-JSON'
        } response (${htmlTitle}) instead of JSON at ${parsedUrl.pathname}.`;
        return {
          status: 502,
          ok: false,
          headers: res.headers,
          data: null,
          rawText,
          contentType,
          errorMessage,
          isHtml,
          isRateLimited,
          rateLimitResetAt,
        };
      }

      return {
        status: res.status,
        ok: res.ok,
        headers: res.headers,
        data: parsedData,
        rawText,
        contentType,
        errorMessage,
        isHtml,
        isRateLimited,
        rateLimitResetAt,
      };
    }

    return {
      status: 502,
      ok: false,
      headers: new Headers(),
      data: null,
      rawText: '',
      contentType: '',
      errorMessage: 'GitHub API redirect loop detected.',
      isHtml: false,
      isRateLimited: false,
    };
  }

  async function mapWithConcurrency<T, R>(
    items: T[],
    limit: number,
    worker: (item: T, index: number) => Promise<R>,
  ): Promise<R[]> {
    if (items.length === 0) return [];
    const results: R[] = new Array(items.length);
    let cursor = 0;
    const workerCount = Math.min(Math.max(1, limit), items.length);
    await Promise.all(
      Array.from({length: workerCount}, async () => {
        while (cursor < items.length) {
          const idx = cursor++;
          results[idx] = await worker(items[idx], idx);
        }
      }),
    );
    return results;
  }

  app.post('/api/github/push', async (req, res) => {
    try {
      const {
        token,
        owner = 'rahul882213',
        repoName = 'Vega-Web',
        commitMessage,
        remoteBackendUrl,
        deletePaths,
      } = req.body || {};

      const cleanToken = String(
        token ||
          process.env.GITHUB_TOKEN ||
          process.env.git ||
          process.env.GIT ||
          '',
      ).trim();
      if (!cleanToken) {
        res.status(400).json({
          needsReconnect: true,
          error:
            'GitHub Personal Access Token is required. Please reconnect GitHub or generate a token with "repo" and "workflow" scopes.',
        });
        return;
      }

      if (/[\r\n]/.test(cleanToken)) {
        res.status(400).json({
          needsReconnect: true,
          error:
            'GitHub Personal Access Token contains invalid whitespace/newlines. Please paste a clean token.',
        });
        return;
      }

      const targetOwner = String(owner || 'rahul882213').trim() || 'rahul882213';
      const sanitizedRepo =
        String(repoName || 'Vega-Web')
          .trim()
          .replace(/\s+/g, '-') || 'Vega-Web';

      if (
        !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/.test(targetOwner) ||
        !/^[A-Za-z0-9._-]{1,100}$/.test(sanitizedRepo) ||
        sanitizedRepo.includes('..')
      ) {
        res.status(400).json({
          error: 'Invalid GitHub owner or repository name.',
        });
        return;
      }

      // 1. Verify authenticated user and token scopes
      const userRes = await githubApiRequest<{login?: string}>('/user', {
        method: 'GET',
        token: cleanToken,
      });

      if (!userRes.ok) {
        const statusOut = userRes.isRateLimited
          ? 429
          : userRes.status === 401 || userRes.status === 403
            ? userRes.status
            : 502;
        res.status(statusOut).json({
          needsReconnect:
            !userRes.isRateLimited &&
            (userRes.status === 401 || userRes.status === 403),
          error: `GitHub authentication failed (${userRes.status}): ${userRes.errorMessage}. Please reconnect GitHub or generate a new token.`,
        });
        return;
      }

      const authedLogin: string = userRes.data?.login || targetOwner;
      const rawOauthScopes = String(
        userRes.headers.get('x-oauth-scopes') || '',
      );
      const oauthScopes = rawOauthScopes
        .split(',')
        .map(s => s.trim().toLowerCase())
        .filter(Boolean);

      // 2. Verify existing target repository (never create a new repository)
      const repoApiPath = `/repos/${encodeURIComponent(targetOwner)}/${encodeURIComponent(sanitizedRepo)}`;
      const repoRes = await githubApiRequest<{
        full_name?: string;
        private?: boolean;
        permissions?: {
          admin?: boolean;
          maintain?: boolean;
          push?: boolean;
          pull?: boolean;
        };
      }>(repoApiPath, {
        method: 'GET',
        token: cleanToken,
      });

      if (!repoRes.ok || !repoRes.data?.full_name) {
        if (repoRes.isRateLimited) {
          res.status(429).json({
            error: repoRes.errorMessage,
          });
          return;
        }
        const statusOut =
          repoRes.status === 401 ||
          repoRes.status === 403 ||
          repoRes.status === 404
            ? repoRes.status
            : 502;
        res.status(statusOut).json({
          needsReconnect:
            repoRes.status === 401 ||
            repoRes.status === 403 ||
            repoRes.status === 404,
          error: `Could not access repository ${targetOwner}/${sanitizedRepo} (${repoRes.status}): ${repoRes.errorMessage}. Please verify the repository exists and reconnect GitHub with write permissions.`,
        });
        return;
      }

      const repoPermissions = repoRes.data?.permissions;
      if (repoPermissions && repoPermissions.push === false) {
        res.status(403).json({
          needsReconnect: true,
          error: `Your GitHub account (${authedLogin}) only has read access to ${targetOwner}/${sanitizedRepo}. Please reconnect GitHub with write/push permissions.`,
        });
        return;
      }

      if (
        oauthScopes.length > 0 &&
        !oauthScopes.includes('repo') &&
        !(repoRes.data?.private === false && oauthScopes.includes('public_repo'))
      ) {
        res.status(403).json({
          needsReconnect: true,
          error: `Your GitHub token (${rawOauthScopes}) lacks repository write permissions ("repo" scope). Please generate a new token with "repo" and "workflow" scopes.`,
        });
        return;
      }

      // 3. Verify target branch is main and retrieve latest base commit + tree SHA
      const targetBranch = 'main';
      const refRes = await githubApiRequest<{object?: {sha?: string}}>(
        `${repoApiPath}/git/ref/heads/${targetBranch}`,
        {
          method: 'GET',
          token: cleanToken,
        },
      );

      if (!refRes.ok || !refRes.data?.object?.sha) {
        res
          .status(
            refRes.isRateLimited
              ? 429
              : refRes.status === 404 ||
                  refRes.status === 401 ||
                  refRes.status === 403
                ? refRes.status
                : 502,
          )
          .json({
            needsReconnect:
              !refRes.isRateLimited &&
              (refRes.status === 401 || refRes.status === 403),
            error: `Target branch "${targetBranch}" could not be verified on ${targetOwner}/${sanitizedRepo} (${refRes.status}): ${refRes.errorMessage}`,
          });
        return;
      }

      const latestCommitSha: string = refRes.data.object.sha;

      const baseCommitRes = await githubApiRequest<{tree?: {sha?: string}}>(
        `${repoApiPath}/git/commits/${latestCommitSha}`,
        {
          method: 'GET',
          token: cleanToken,
        },
      );

      const baseTreeSha: string | undefined = baseCommitRes.data?.tree?.sha;
      if (!baseCommitRes.ok || !baseTreeSha) {
        res.status(baseCommitRes.isRateLimited ? 429 : 502).json({
          error: `Failed to verify base commit ${latestCommitSha} on ${targetOwner}/${sanitizedRepo} (${baseCommitRes.status}): ${baseCommitRes.errorMessage}`,
        });
        return;
      }

      const existingTreeRes = await githubApiRequest<{
        tree?: Array<{type?: string; path?: string; sha?: string}>;
      }>(`${repoApiPath}/git/trees/${baseTreeSha}?recursive=1`, {
        method: 'GET',
        token: cleanToken,
      });

      if (!existingTreeRes.ok || !Array.isArray(existingTreeRes.data?.tree)) {
        res
          .status(
            existingTreeRes.isRateLimited
              ? 429
              : existingTreeRes.status === 404 ||
                  existingTreeRes.status === 401 ||
                  existingTreeRes.status === 403
                ? existingTreeRes.status
                : 502,
          )
          .json({
            needsReconnect:
              !existingTreeRes.isRateLimited &&
              (existingTreeRes.status === 401 ||
                existingTreeRes.status === 403 ||
                existingTreeRes.status === 404),
            error: `Failed to inspect existing repository tree (${existingTreeRes.status}): ${existingTreeRes.errorMessage}`,
          });
        return;
      }

      const existingBlobShaByPath = new Map<string, string>();
      for (const entry of existingTreeRes.data.tree) {
        if (entry?.type === 'blob' && entry?.path && entry?.sha) {
          existingBlobShaByPath.set(String(entry.path), String(entry.sha));
        }
      }

      // 4. Collect local files & diff against base_tree so untouched repo files are never overwritten or deleted
      const ignoredDirs = new Set([
        'node_modules',
        'dist',
        '.git',
        '.DS_Store',
        '.vega-ref',
        '.aistudio',
        '.netlify',
      ]);

      const changedFiles: Array<{
        path: string;
        contentBase64: string;
      }> = [];

      function walkDir(currentDir: string, relBase = '') {
        const entries = fs.readdirSync(currentDir, {withFileTypes: true});
        for (const entry of entries) {
          if (ignoredDirs.has(entry.name)) continue;
          const relPath = relBase
            ? `${relBase}/${entry.name}`
            : entry.name;
          if (
            relPath === '.env' ||
            relPath === 'bun.lock' ||
            relPath.startsWith('public/assets/aistudio') ||
            relPath.endsWith('.zip') ||
            relPath.endsWith('.jpg') ||
            relPath.endsWith('.png')
          ) {
            continue;
          }
          const fullPath = path.join(currentDir, entry.name);
          if (entry.isDirectory()) {
            walkDir(fullPath, relPath);
          } else if (entry.isFile()) {
            const rawBuf = fs.readFileSync(fullPath);
            const localGitBlobSha = crypto
              .createHash('sha1')
              .update(`blob ${rawBuf.length}\0`)
              .update(rawBuf)
              .digest('hex');
            if (existingBlobShaByPath.get(relPath) !== localGitBlobSha) {
              changedFiles.push({
                path: relPath,
                contentBase64: rawBuf.toString('base64'),
              });
            }
          }
        }
      }

      walkDir(__dirname);

      const workflowChangedFiles = changedFiles.filter(f =>
        f.path.startsWith('.github/workflows/'),
      );
      const nonWorkflowChangedFiles = changedFiles.filter(
        f => !f.path.startsWith('.github/workflows/'),
      );
      const missingWorkflowScope =
        workflowChangedFiles.length > 0 &&
        rawOauthScopes.trim().length > 0 &&
        !oauthScopes.includes('workflow');

      let filesToCommit = changedFiles;
      const skippedWorkflowFiles: string[] = [];

      if (missingWorkflowScope) {
        if (nonWorkflowChangedFiles.length === 0) {
          res.status(403).json({
            needsReconnect: true,
            error:
              'Your GitHub token does not have the "workflow" scope required to push .github/workflows/deploy-pages.yml (GitHub rejects tree creation with 404/422 without it). Please generate a new token with both "repo" and "workflow" scopes.',
          });
          return;
        }
        filesToCommit = nonWorkflowChangedFiles;
        skippedWorkflowFiles.push(...workflowChangedFiles.map(f => f.path));
      }

      const touchesWorkflowFiles = filesToCommit.some(f =>
        f.path.startsWith('.github/workflows/'),
      );

      const validatedDeletePaths: string[] = Array.isArray(deletePaths)
        ? deletePaths
            .map(p => String(p || '').trim())
            .filter(
              p =>
                p.length > 0 &&
                !p.startsWith('/') &&
                !p.includes('..') &&
                existingBlobShaByPath.has(p) &&
                !fs.existsSync(path.join(__dirname, p)),
            )
        : [];

      let finalCommitSha = latestCommitSha;
      let commitUrl = `https://github.com/${targetOwner}/${sanitizedRepo}/commit/${latestCommitSha}`;
      let noNewMainChanges = false;

      if (filesToCommit.length === 0 && validatedDeletePaths.length === 0) {
        noNewMainChanges = true;
      } else {
        const blobResults = await mapWithConcurrency(
          filesToCommit,
          6,
          async file => {
            const blobRes = await githubApiRequest<{sha?: string}>(
              `${repoApiPath}/git/blobs`,
              {
                method: 'POST',
                token: cleanToken,
                body: {
                  content: file.contentBase64,
                  encoding: 'base64',
                },
              },
            );
            return {file, blobRes};
          },
        );

        const failedBlob = blobResults.find(
          r => !r.blobRes.ok || !r.blobRes.data?.sha,
        );
        if (failedBlob) {
          const b = failedBlob.blobRes;
          const isPermErr =
            !b.isRateLimited &&
            (b.status === 401 || b.status === 403 || b.status === 404);
          res
            .status(b.isRateLimited ? 429 : isPermErr ? b.status : 500)
            .json({
              needsReconnect: isPermErr,
              error: `Failed to create blob for ${failedBlob.file.path} (${b.status}): ${b.errorMessage}`,
            });
          return;
        }

        const treeItems: Array<{
          path: string;
          mode: '100644';
          type: 'blob';
          sha: string | null;
        }> = [
          ...blobResults.map(r => ({
            path: r.file.path,
            mode: '100644' as const,
            type: 'blob' as const,
            sha: String(r.blobRes.data!.sha),
          })),
          ...validatedDeletePaths.map(delPath => ({
            path: delPath,
            mode: '100644' as const,
            type: 'blob' as const,
            sha: null,
          })),
        ];

        // 5. Create Git tree anchored to verified baseTreeSha
        const treeRes = await githubApiRequest<{sha?: string}>(
          `${repoApiPath}/git/trees`,
          {
            method: 'POST',
            token: cleanToken,
            body: {
              base_tree: baseTreeSha,
              tree: treeItems,
            },
          },
        );

        if (!treeRes.ok || !treeRes.data?.sha) {
          if (treeRes.isRateLimited) {
            res.status(429).json({error: treeRes.errorMessage});
            return;
          }
          const isWorkflowOrAuthFailure =
            treeRes.status === 404 ||
            treeRes.status === 403 ||
            treeRes.status === 422;
          const workflowHint = touchesWorkflowFiles
            ? ' Because this update includes .github/workflows/deploy-pages.yml, your GitHub token also needs the "workflow" scope (classic PAT: repo + workflow; fine-grained PAT: Contents + Workflows Read and write).'
            : '';
          res.status(isWorkflowOrAuthFailure ? 403 : 500).json({
            needsReconnect: isWorkflowOrAuthFailure || treeRes.status === 401,
            error: `Failed to create Git tree (${treeRes.status}): ${treeRes.errorMessage}.${workflowHint} Please reconnect GitHub or generate a new token with full write permissions for ${targetOwner}/${sanitizedRepo}.`,
          });
          return;
        }

        const commitRes = await githubApiRequest<{sha?: string}>(
          `${repoApiPath}/git/commits`,
          {
            method: 'POST',
            token: cleanToken,
            body: {
              message:
                (typeof commitMessage === 'string' && commitMessage.trim()) ||
                'chore: sync Vega Web hybrid frontend, proxy fixes, and GitHub Pages deployment',
              tree: treeRes.data.sha,
              parents: [latestCommitSha],
            },
          },
        );

        if (!commitRes.ok || !commitRes.data?.sha) {
          res.status(commitRes.isRateLimited ? 429 : 500).json({
            error: `Failed to create Git commit (${commitRes.status}): ${commitRes.errorMessage}`,
          });
          return;
        }

        // 6. Fast-forward main branch reference and confirm commit on GitHub
        const updateRefRes = await githubApiRequest<{object?: {sha?: string}}>(
          `${repoApiPath}/git/refs/heads/${targetBranch}`,
          {
            method: 'PATCH',
            token: cleanToken,
            body: {
              sha: commitRes.data.sha,
              force: false,
            },
          },
        );

        if (
          !updateRefRes.ok ||
          updateRefRes.data?.object?.sha !== commitRes.data.sha
        ) {
          if (updateRefRes.isRateLimited) {
            res.status(429).json({error: updateRefRes.errorMessage});
            return;
          }
          const isAuthFail =
            updateRefRes.status === 401 ||
            updateRefRes.status === 403 ||
            updateRefRes.status === 422;
          res.status(isAuthFail ? updateRefRes.status : 500).json({
            needsReconnect: isAuthFail,
            error: `Failed to update ${targetBranch} branch reference (${updateRefRes.status}): ${updateRefRes.errorMessage}`,
          });
          return;
        }

        const confirmCommitRes = await githubApiRequest<{
          sha?: string;
          html_url?: string;
        }>(`${repoApiPath}/commits/${commitRes.data.sha}`, {
          method: 'GET',
          token: cleanToken,
        });
        if (!confirmCommitRes.ok || !confirmCommitRes.data?.sha) {
          res.status(502).json({
            error: `Commit ${commitRes.data.sha} was created but could not be verified on GitHub (${confirmCommitRes.status}): ${confirmCommitRes.errorMessage}`,
          });
          return;
        }

        finalCommitSha = String(confirmCommitRes.data.sha);
        commitUrl =
          String(confirmCommitRes.data.html_url || '') ||
          `https://github.com/${targetOwner}/${sanitizedRepo}/commit/${finalCommitSha}`;
      }

      const sanitizeRemoteUrlForBuild = (raw: unknown): string => {
        const val = String(raw || '').trim().replace(/\/+$/, '');
        if (!val || /\s/.test(val) || !/^https?:\/\//i.test(val)) return '';
        try {
          const u = new URL(val);
          const h = u.hostname.toLowerCase();
          if (
            !h ||
            h === 'localhost' ||
            h === '127.0.0.1' ||
            h === '0.0.0.0' ||
            h === '::1' ||
            h.endsWith('.onrender.com') ||
            h.endsWith('.northflank.app') ||
            h.endsWith('.northflank.run') ||
            h.endsWith('.up.railway.app') ||
            h === 'github.io' ||
            h.endsWith('.github.io') ||
            h.endsWith('.gitlab.io') ||
            h.endsWith('.bitbucket.io') ||
            h.endsWith('.surge.sh')
          ) {
            return '';
          }
          if (!/^(?:\d{1,3}\.){3}\d{1,3}$/.test(h) && (!h.includes('.') || h.length < 4)) {
            return '';
          }
          return `${u.origin}${u.pathname.replace(/\/+$/, '')}`;
        } catch {
          return '';
        }
      };

      const buildRemoteBackendUrl =
        sanitizeRemoteUrlForBuild(
          remoteBackendUrl || process.env.VITE_REMOTE_BACKEND_URL || '',
        ) || 'https://vega-web-5c365.containers.snapdeploy.app';

      let pagesEnabled = false;
      let pagesUrl = `https://${targetOwner}.github.io/${sanitizedRepo}/`;
      let pagesError: string | undefined;

      try {
        await execFileAsync('npm', ['run', 'build'], {
          cwd: __dirname,
          timeout: 120000,
          env: {
            ...process.env,
            VITE_REMOTE_BACKEND_URL: buildRemoteBackendUrl,
          },
        });

        const distDir = path.join(__dirname, 'dist');
        const distIndex = path.join(distDir, 'index.html');
        if (!fs.existsSync(distIndex)) {
          throw new Error('Built dist/index.html missing after vite build');
        }

        fs.copyFileSync(distIndex, path.join(distDir, '404.html'));
        fs.writeFileSync(path.join(distDir, '.nojekyll'), '', 'utf8');

        const existingPagesRef = await githubApiRequest<{
          object?: {sha?: string};
        }>(`${repoApiPath}/git/ref/heads/gh-pages`, {
          method: 'GET',
          token: cleanToken,
        });

        const existingPagesBlobByPath = new Map<string, string>();
        if (existingPagesRef.ok && existingPagesRef.data?.object?.sha) {
          const pagesCommitRes = await githubApiRequest<{
            tree?: {sha?: string};
          }>(`${repoApiPath}/git/commits/${existingPagesRef.data.object.sha}`, {
            method: 'GET',
            token: cleanToken,
          });
          if (pagesCommitRes.ok && pagesCommitRes.data?.tree?.sha) {
            const pagesTreeRes = await githubApiRequest<{
              tree?: Array<{type?: string; path?: string; sha?: string}>;
            }>(
              `${repoApiPath}/git/trees/${pagesCommitRes.data.tree.sha}?recursive=1`,
              {method: 'GET', token: cleanToken},
            );
            if (pagesTreeRes.ok && Array.isArray(pagesTreeRes.data?.tree)) {
              for (const entry of pagesTreeRes.data.tree) {
                if (entry?.type === 'blob' && entry?.path && entry?.sha) {
                  existingPagesBlobByPath.set(
                    String(entry.path),
                    String(entry.sha),
                  );
                }
              }
            }
          }
        }

        const distFiles: Array<{
          path: string;
          contentBase64: string;
          localSha: string;
        }> = [];
        function walkDist(dir: string, relBase = '') {
          const entries = fs.readdirSync(dir, {withFileTypes: true});
          for (const entry of entries) {
            const relPath = relBase ? `${relBase}/${entry.name}` : entry.name;
            const fullPath = path.join(dir, entry.name);
            if (entry.isDirectory()) {
              walkDist(fullPath, relPath);
            } else if (entry.isFile()) {
              const rawBuf = fs.readFileSync(fullPath);
              const localSha = crypto
                .createHash('sha1')
                .update(`blob ${rawBuf.length}\0`)
                .update(rawBuf)
                .digest('hex');
              distFiles.push({
                path: relPath,
                contentBase64: rawBuf.toString('base64'),
                localSha,
              });
            }
          }
        }
        walkDist(distDir);

        const ghPagesTreeItems = await mapWithConcurrency(
          distFiles,
          6,
          async df => {
            const existingSha = existingPagesBlobByPath.get(df.path);
            if (existingSha && existingSha === df.localSha) {
              return {
                path: df.path,
                mode: '100644' as const,
                type: 'blob' as const,
                sha: existingSha,
              };
            }
            const bRes = await githubApiRequest<{sha?: string}>(
              `${repoApiPath}/git/blobs`,
              {
                method: 'POST',
                token: cleanToken,
                body: {content: df.contentBase64, encoding: 'base64'},
              },
            );
            if (!bRes.ok || !bRes.data?.sha) {
              throw new Error(
                `Failed to create gh-pages blob for ${df.path} (${bRes.status}): ${bRes.errorMessage}`,
              );
            }
            return {
              path: df.path,
              mode: '100644' as const,
              type: 'blob' as const,
              sha: bRes.data.sha,
            };
          },
        );

        const ghPagesTreeRes = await githubApiRequest<{sha?: string}>(
          `${repoApiPath}/git/trees`,
          {
            method: 'POST',
            token: cleanToken,
            body: {tree: ghPagesTreeItems},
          },
        );
        if (!ghPagesTreeRes.ok || !ghPagesTreeRes.data?.sha) {
          throw new Error(
            `Failed to create gh-pages Git tree (${ghPagesTreeRes.status}): ${ghPagesTreeRes.errorMessage}`,
          );
        }

        const ghPagesCommitPayload: Record<string, unknown> = {
          message: 'Deploy Vega Web to GitHub Pages',
          tree: ghPagesTreeRes.data.sha,
        };
        if (existingPagesRef.ok && existingPagesRef.data?.object?.sha) {
          ghPagesCommitPayload.parents = [existingPagesRef.data.object.sha];
        }

        const ghPagesCommitRes = await githubApiRequest<{sha?: string}>(
          `${repoApiPath}/git/commits`,
          {
            method: 'POST',
            token: cleanToken,
            body: ghPagesCommitPayload,
          },
        );
        if (!ghPagesCommitRes.ok || !ghPagesCommitRes.data?.sha) {
          throw new Error(
            `Failed to create gh-pages commit (${ghPagesCommitRes.status}): ${ghPagesCommitRes.errorMessage}`,
          );
        }

        if (existingPagesRef.ok) {
          const patchPagesRef = await githubApiRequest(
            `${repoApiPath}/git/refs/heads/gh-pages`,
            {
              method: 'PATCH',
              token: cleanToken,
              body: {sha: ghPagesCommitRes.data.sha, force: false},
            },
          );
          if (!patchPagesRef.ok) {
            throw new Error(
              `Failed to update gh-pages ref (${patchPagesRef.status}): ${patchPagesRef.errorMessage}`,
            );
          }
        } else {
          const createPagesRef = await githubApiRequest(
            `${repoApiPath}/git/refs`,
            {
              method: 'POST',
              token: cleanToken,
              body: {ref: 'refs/heads/gh-pages', sha: ghPagesCommitRes.data.sha},
            },
          );
          if (!createPagesRef.ok) {
            throw new Error(
              `Failed to create gh-pages ref (${createPagesRef.status}): ${createPagesRef.errorMessage}`,
            );
          }
        }

        const pagesInfoRes = await githubApiRequest<{
          html_url?: string;
          source?: {branch?: string};
        }>(`${repoApiPath}/pages`, {
          method: 'GET',
          token: cleanToken,
        });

        if (pagesInfoRes.status === 404) {
          const createPagesSite = await githubApiRequest<{html_url?: string}>(
            `${repoApiPath}/pages`,
            {
              method: 'POST',
              token: cleanToken,
              body: {source: {branch: 'gh-pages', path: '/'}},
            },
          );
          if (createPagesSite.ok || createPagesSite.status === 409) {
            pagesEnabled = true;
            if (createPagesSite.data?.html_url) {
              pagesUrl = createPagesSite.data.html_url;
            }
          } else {
            pagesError =
              createPagesSite.errorMessage ||
              `GitHub Pages activation returned HTTP ${createPagesSite.status}`;
          }
        } else if (pagesInfoRes.ok) {
          pagesEnabled = true;
          if (pagesInfoRes.data?.html_url) {
            pagesUrl = pagesInfoRes.data.html_url;
          }
          if (pagesInfoRes.data?.source?.branch !== 'gh-pages') {
            await githubApiRequest(`${repoApiPath}/pages`, {
              method: 'PUT',
              token: cleanToken,
              body: {source: {branch: 'gh-pages', path: '/'}},
            });
          }
        } else {
          pagesEnabled = true;
        }
      } catch (pagesErr: any) {
        pagesError =
          pagesErr?.message || 'Could not update gh-pages deployment branch';
      }

      const htmlUrl = `https://github.com/${targetOwner}/${sanitizedRepo}`;
      res.json({
        success: true,
        repoUrl: htmlUrl,
        owner: targetOwner,
        repo: sanitizedRepo,
        branch: targetBranch,
        authedAs: authedLogin,
        filesPushed: changedFiles.length,
        noNewMainChanges,
        baseCommitSha: latestCommitSha,
        commitSha: finalCommitSha,
        commitUrl,
        pagesEnabled,
        pagesUrl,
        pagesError,
      });
    } catch (err: any) {
      res.status(500).json({
        error: err?.message || 'Failed to push repository to GitHub',
      });
    }
  });

  app.all('/api/*', (req, res) => {
    res.status(404).json({
      error: `API route not found: ${req.method} ${req.originalUrl}`,
    });
  });

  if (process.env.NODE_ENV !== 'production' && !API_ONLY) {
    const {createServer: createViteServer} = await import('vite');
    const vite = await createViteServer({
      server: {middlewareMode: true},
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else if (API_ONLY) {
    app.get('/', (_req, res) => {
      res.json({
        ok: true,
        service: 'vega-web-server',
        runtime: RUNTIME_ENV,
        apiOnly: true,
      });
    });
  } else if (fs.existsSync(DIST_INDEX_HTML)) {
    app.use(express.static(DIST_DIR));
    app.get('*', (_req, res) => {
      res.sendFile(DIST_INDEX_HTML);
    });
  } else if (fs.existsSync(DEV_INDEX_HTML)) {
    const {createServer: createViteServer} = await import('vite');
    const vite = await createViteServer({
      server: {middlewareMode: true},
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    app.get('*', (_req, res) => {
      res.status(200).json({
        ok: true,
        service: 'vega-web-server',
        runtime: RUNTIME_ENV,
        message: 'API backend running without dist/index.html',
      });
    });
  }

  const server = app.listen(PORT, SERVER_HOST, () => {
    console.log(
      `Vega Web server running on http://${SERVER_HOST}:${PORT} (env=${process.env.NODE_ENV || 'development'}, runtime=${RUNTIME_ENV}, apiOnly=${API_ONLY}, ffmpeg=${FFMPEG_AVAILABLE}, ffprobe=${FFPROBE_AVAILABLE})`,
    );
  });

  // Disable requestTimeout for long-running HLS/DASH/MP4 video streaming & transcoding,
  // and keep keepAliveTimeout slightly above Cloud Run / GCLB 60s idle connection window.
  server.requestTimeout = 0;
  server.keepAliveTimeout = 65000;
  server.headersTimeout = 66000;

  let shuttingDown = false;
  const gracefulShutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`Received ${signal}, shutting down HTTP server cleanly...`);
    server.close(() => {
      process.exit(0);
    });
    setTimeout(() => {
      process.exit(0);
    }, 10000).unref();
  };

  process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
  process.on('SIGINT', () => gracefulShutdown('SIGINT'));
}

startServer();
