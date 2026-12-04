import 'dotenv/config';
import fs from 'fs';
import {spawn, execFile, execFileSync} from 'child_process';
import {promisify} from 'util';
import express from 'express';
import path from 'path';
import {fileURLToPath} from 'url';
import axios from 'axios';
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

const parsedEnvPort = Number(process.env.PORT);
const SERVER_PORT =
  Number.isFinite(parsedEnvPort) && parsedEnvPort > 0 ? parsedEnvPort : 3000;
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

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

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
  ).trim();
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

  app.get(['/api/health', '/health'], (_req, res) => {
    res.json({
      ok: true,
      status: 'healthy',
      service: 'vega-web-server',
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
        '3000000',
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
        timeout: 3500,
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

    let useSoftwareVideoTranscode = requestedMode === 'sw' || requestedMode === 'transcode';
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
        if (
          videoCodec &&
          videoCodec !== 'h264' &&
          videoCodec !== 'avc1'
        ) {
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

  // GitHub Repository Creation & Push Endpoint
  app.post('/api/github/push', async (req, res) => {
    try {
      const {
        token,
        owner = 'rahul882213',
        repoName = 'Vega-Web',
        description = 'Vega Web — Exact web browser version of the Vega streaming application',
        isPrivate = false,
        commitMessage,
        remoteBackendUrl,
      } = req.body || {};

      const cleanToken = String(token || process.env.GITHUB_TOKEN || '').trim();
      if (!cleanToken) {
        res.status(400).json({
          error:
            'GitHub Personal Access Token is required to create and push to your GitHub repository.',
        });
        return;
      }

      const sanitizedRepo =
        String(repoName || 'Vega-Web')
          .trim()
          .replace(/\s+/g, '-') || 'Vega-Web';

      const ghHeaders = {
        Authorization: `Bearer ${cleanToken}`,
        Accept: 'application/vnd.github+json',
        'User-Agent': 'Vega-Web-App',
      };

      const userRes = await axios.get('https://api.github.com/user', {
        headers: ghHeaders,
        validateStatus: () => true,
      });

      if (userRes.status !== 200) {
        res.status(401).json({
          error: `GitHub authentication failed (${userRes.status}): ${
            userRes.data?.message || 'Invalid token'
          }`,
        });
        return;
      }

      const authedLogin: string = userRes.data?.login || owner;

      const createRes = await axios.post(
        'https://api.github.com/user/repos',
        {
          name: sanitizedRepo,
          description,
          private: Boolean(isPrivate),
          auto_init: true,
        },
        {
          headers: ghHeaders,
          validateStatus: () => true,
        },
      );

      if (createRes.status !== 201 && createRes.status !== 422) {
        res.status(400).json({
          error: `Failed to create repository (${createRes.status}): ${
            createRes.data?.message || 'Unknown error'
          }`,
        });
        return;
      }

      let refRes = await axios.get(
        `https://api.github.com/repos/${authedLogin}/${sanitizedRepo}/git/ref/heads/main`,
        {
          headers: ghHeaders,
          validateStatus: () => true,
        },
      );

      if (refRes.status !== 200) {
        const readmePath = path.join(__dirname, 'README.md');
        const readmeContent = fs.existsSync(readmePath)
          ? fs.readFileSync(readmePath, 'utf8')
          : `# ${sanitizedRepo}\n\n${description}\n`;

        const initRes = await axios.put(
          `https://api.github.com/repos/${authedLogin}/${sanitizedRepo}/contents/README.md`,
          {
            message: 'Initial commit: Initialize Vega Web repository',
            content: Buffer.from(readmeContent, 'utf8').toString('base64'),
            branch: 'main',
          },
          {
            headers: ghHeaders,
            validateStatus: () => true,
          },
        );

        if (initRes.status !== 201 && initRes.status !== 200) {
          res.status(400).json({
            error: `Failed to initialize repository (${initRes.status}): ${
              initRes.data?.message || 'Unknown error'
            }`,
          });
          return;
        }

        refRes = await axios.get(
          `https://api.github.com/repos/${authedLogin}/${sanitizedRepo}/git/ref/heads/main`,
          {
            headers: ghHeaders,
            validateStatus: () => true,
          },
        );
      }

      const latestCommitSha = refRes.data?.object?.sha;
      if (!latestCommitSha) {
        res.status(500).json({
          error: 'Could not resolve repository main branch SHA.',
        });
        return;
      }

      const ignoredDirs = new Set([
        'node_modules',
        'dist',
        '.git',
        '.DS_Store',
        '.vega-ref',
        '.aistudio',
        '.netlify',
      ]);

      const rawFiles: Array<{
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
            const contentBase64 = fs.readFileSync(fullPath).toString('base64');
            rawFiles.push({
              path: relPath,
              contentBase64,
            });
          }
        }
      }

      walkDir(__dirname);

      const treeItems: Array<{
        path: string;
        mode: '100644';
        type: 'blob';
        sha: string;
      }> = [];

      for (const file of rawFiles) {
        const blobRes = await axios.post(
          `https://api.github.com/repos/${authedLogin}/${sanitizedRepo}/git/blobs`,
          {
            content: file.contentBase64,
            encoding: 'base64',
          },
          {
            headers: ghHeaders,
            validateStatus: () => true,
          },
        );
        if (blobRes.status !== 201 || !blobRes.data?.sha) {
          res.status(500).json({
            error: `Failed to create blob for ${file.path} (${blobRes.status}): ${
              blobRes.data?.message || 'Unknown error'
            }`,
          });
          return;
        }
        treeItems.push({
          path: file.path,
          mode: '100644',
          type: 'blob',
          sha: blobRes.data.sha,
        });
      }

      const treeRes = await axios.post(
        `https://api.github.com/repos/${authedLogin}/${sanitizedRepo}/git/trees`,
        {
          tree: treeItems,
        },
        {
          headers: ghHeaders,
          validateStatus: () => true,
        },
      );

      if (treeRes.status !== 201 || !treeRes.data?.sha) {
        res.status(500).json({
          error: `Failed to create Git tree (${treeRes.status}): ${
            treeRes.data?.message || 'Unknown error'
          }`,
        });
        return;
      }

      const commitRes = await axios.post(
        `https://api.github.com/repos/${authedLogin}/${sanitizedRepo}/git/commits`,
        {
          message:
            (typeof commitMessage === 'string' && commitMessage.trim()) ||
            'feat: migrate Vega Web backend to Netlify Functions and remove Render/Northflank configs',
          tree: treeRes.data.sha,
          parents: [latestCommitSha],
        },
        {
          headers: ghHeaders,
          validateStatus: () => true,
        },
      );

      if (commitRes.status !== 201 || !commitRes.data?.sha) {
        res.status(500).json({
          error: `Failed to create Git commit (${commitRes.status}): ${
            commitRes.data?.message || 'Unknown error'
          }`,
        });
        return;
      }

      const updateRefRes = await axios.patch(
        `https://api.github.com/repos/${authedLogin}/${sanitizedRepo}/git/refs/heads/main`,
        {
          sha: commitRes.data.sha,
          force: true,
        },
        {
          headers: ghHeaders,
          validateStatus: () => true,
        },
      );

      if (updateRefRes.status !== 200) {
        res.status(500).json({
          error: `Failed to update main branch reference (${updateRefRes.status}): ${
            updateRefRes.data?.message || 'Unknown error'
          }`,
        });
        return;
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
            h === '::1'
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

      const buildRemoteBackendUrl = sanitizeRemoteUrlForBuild(
        remoteBackendUrl || process.env.VITE_REMOTE_BACKEND_URL,
      );
      if (buildRemoteBackendUrl) {
        await execFileAsync('npm', ['run', 'build'], {
          cwd: __dirname,
          timeout: 120000,
          env: {
            ...process.env,
            VITE_REMOTE_BACKEND_URL: buildRemoteBackendUrl,
          },
        }).catch(() => {});
      }

      const htmlUrl = `https://github.com/${authedLogin}/${sanitizedRepo}`;
      res.json({
        success: true,
        repoUrl: htmlUrl,
        owner: authedLogin,
        repo: sanitizedRepo,
        filesPushed: treeItems.length,
        commitSha: commitRes.data.sha,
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

  if (process.env.NODE_ENV !== 'production') {
    const {createServer: createViteServer} = await import('vite');
    const vite = await createViteServer({
      server: {middlewareMode: true},
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(__dirname, 'dist');
    const indexHtmlPath = path.join(distPath, 'index.html');
    if (fs.existsSync(distPath)) {
      app.use(express.static(distPath));
    }
    app.get('*', (_req, res) => {
      if (fs.existsSync(indexHtmlPath)) {
        res.sendFile(indexHtmlPath);
        return;
      }
      res.status(503).json({
        error: 'Frontend build (dist/index.html) not found. Run npm run build.',
      });
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(
      `Vega Web server running on http://0.0.0.0:${PORT} (env=${process.env.NODE_ENV || 'development'}, ffmpeg=${FFMPEG_AVAILABLE}, ffprobe=${FFPROBE_AVAILABLE})`,
    );
  });
}

startServer();
