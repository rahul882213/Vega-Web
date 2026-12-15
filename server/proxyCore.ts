import crypto from 'crypto';
import dns from 'dns';
import http from 'http';
import http2 from 'http2';
import https from 'https';
import {PassThrough} from 'stream';
import zlib from 'zlib';

export const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export const httpAgent = new http.Agent({
  keepAlive: true,
});

export const httpsAgent = new https.Agent({
  rejectUnauthorized: false,
  keepAlive: true,
});

export interface ProbedStreamInfo {
  duration: number;
  formatName: string;
  videoCodec: string;
  width: number;
  height: number;
  audioTracks: Array<{
    index: number;
    streamIndex: number;
    codec: string;
    language: string;
    title: string;
    channels: number;
  }>;
  subtitleTracks: Array<{
    index: number;
    streamIndex: number;
    codec: string;
    language: string;
    title: string;
  }>;
}

function maybeDecompressBuffer(
  buf: Buffer,
  contentEncoding: string | string[] | undefined,
): {data: Buffer; decompressed: boolean} {
  const enc = String(
    Array.isArray(contentEncoding) ? contentEncoding[0] : contentEncoding || '',
  )
    .trim()
    .toLowerCase();
  if (!enc || enc === 'identity' || buf.length === 0) {
    return {data: buf, decompressed: false};
  }
  try {
    if (enc.includes('gzip')) {
      return {data: zlib.gunzipSync(buf), decompressed: true};
    }
    if (enc.includes('deflate')) {
      return {data: zlib.inflateSync(buf), decompressed: true};
    }
    if (enc.includes('br')) {
      return {data: zlib.brotliDecompressSync(buf), decompressed: true};
    }
  } catch {
    return {data: buf, decompressed: false};
  }
  return {data: buf, decompressed: false};
}

function isSmallRangeRequestHeader(headers?: Record<string, string>): boolean {
  if (!headers) return false;
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === 'range') {
      const m = /^bytes=(\d+)-(\d+)$/i.exec(String(v || '').trim());
      if (m) {
        const start = Number(m[1]);
        const end = Number(m[2]);
        if (Number.isFinite(start) && Number.isFinite(end) && end >= start && end - start <= 65536) {
          return true;
        }
      }
    }
  }
  return false;
}

function isBinaryMediaBufferResponse(
  resHeaders: Record<string, any>,
  firstChunk?: Buffer,
): boolean {
  const ct = String(resHeaders?.['content-type'] || '').toLowerCase();
  if (
    ct.startsWith('video/') ||
    ct.startsWith('audio/') ||
    ct.includes('application/x-matroska') ||
    ct.includes('video/x-matroska')
  ) {
    return true;
  }
  const cl = Number(resHeaders?.['content-length'] || 0);
  if (Number.isFinite(cl) && cl > 4 * 1024 * 1024) {
    return true;
  }
  if (firstChunk && firstChunk.length >= 12) {
    // Matroska / WebM EBML magic bytes: 1A 45 DF A3
    if (
      firstChunk[0] === 0x1a &&
      firstChunk[1] === 0x45 &&
      firstChunk[2] === 0xdf &&
      firstChunk[3] === 0xa3
    ) {
      return true;
    }
    // MP4 ftyp box magic bytes at offset 4..8
    if (firstChunk.slice(4, 8).toString('ascii') === 'ftyp') {
      return true;
    }
  }
  return false;
}

const MAX_BINARY_PROBE_BUFFER_BYTES = 65536;

function nativeHttpRequestBuffer(opts: {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: Buffer;
  timeoutMs?: number;
  agent?: http.Agent | https.Agent;
  decompress?: boolean;
}): Promise<{
  status: number;
  statusText: string;
  headers: Record<string, string | string[] | undefined>;
  data: Buffer;
}> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let req: http.ClientRequest | undefined;
    const timeoutMs = opts.timeoutMs ?? 6000;
    const isSmallRangeProbe = isSmallRangeRequestHeader(opts.headers);
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        try {
          req?.destroy(new Error(`Request timeout after ${timeoutMs}ms`));
        } catch {}
        reject(new Error(`Request timeout after ${timeoutMs}ms`));
      }
    }, timeoutMs);

    try {
      const parsed = new URL(opts.url);
      const isHttps = parsed.protocol === 'https:';
      const transport = isHttps ? https : http;
      const reqMethod = String(opts.method || 'GET').toUpperCase();
      const reqHeaders: Record<string, string> = {...(opts.headers || {})};

      if (
        opts.body &&
        opts.body.length > 0 &&
        reqMethod !== 'GET' &&
        reqMethod !== 'HEAD'
      ) {
        reqHeaders['Content-Length'] = String(opts.body.length);
      }

      const defaultAgent = isHttps ? httpsAgent : httpAgent;
      req = transport.request(
        {
          protocol: parsed.protocol,
          hostname: parsed.hostname,
          port: parsed.port || (isHttps ? 443 : 80),
          path: parsed.pathname + parsed.search,
          method: reqMethod,
          headers: reqHeaders,
          agent: opts.agent || defaultAgent,
          ...(isHttps ? {rejectUnauthorized: false} : {}),
        },
        res => {
          const chunks: Buffer[] = [];
          let totalBytes = 0;
          let capAtProbeLimit = isSmallRangeProbe || isBinaryMediaBufferResponse(res.headers);

          const finalizeResponse = (truncated: boolean) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            const raw = Buffer.concat(chunks);
            const headers: Record<string, string | string[] | undefined> = {
              ...res.headers,
            };
            let finalData: Buffer = truncated
              ? raw.slice(0, MAX_BINARY_PROBE_BUFFER_BYTES)
              : raw;
            if (!truncated && opts.decompress !== false) {
              const dec = maybeDecompressBuffer(
                raw,
                res.headers['content-encoding'],
              );
              finalData = dec.data;
              if (dec.decompressed) {
                delete headers['content-encoding'];
                delete headers['content-length'];
              }
            }
            resolve({
              status: Number(res.statusCode || 200),
              statusText: String(res.statusMessage || ''),
              headers,
              data: finalData,
            });
          };

          res.on('data', chunk => {
            if (settled) return;
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            if (chunks.length === 0 && !capAtProbeLimit) {
              capAtProbeLimit = isBinaryMediaBufferResponse(res.headers, buf);
            }
            chunks.push(buf);
            totalBytes += buf.length;
            if (capAtProbeLimit && totalBytes >= MAX_BINARY_PROBE_BUFFER_BYTES) {
              finalizeResponse(true);
              try {
                res.destroy();
                req?.destroy();
              } catch {}
            }
          });
          res.on('end', () => {
            finalizeResponse(false);
          });
          res.on('close', () => {
            if (!settled && chunks.length > 0) {
              finalizeResponse(capAtProbeLimit);
            }
          });
          res.on('error', err => {
            if (!settled) {
              settled = true;
              clearTimeout(timer);
              reject(err);
            }
          });
        },
      );

      req.on('error', err => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(err);
        }
      });

      if (
        opts.body &&
        opts.body.length > 0 &&
        reqMethod !== 'GET' &&
        reqMethod !== 'HEAD'
      ) {
        req.write(opts.body);
      }
      req.end();
    } catch (err) {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(err);
      }
    }
  });
}

function nativeHttpRequestStream(opts: {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
  agent?: http.Agent | https.Agent;
}): Promise<{
  status: number;
  headers: Record<string, string | string[] | undefined>;
  stream: http.IncomingMessage;
}> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let req: http.ClientRequest | undefined;
    const timeoutMs = opts.timeoutMs ?? 15000;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        try {
          req?.destroy(new Error(`Stream timeout after ${timeoutMs}ms`));
        } catch {}
        reject(new Error(`Stream timeout after ${timeoutMs}ms`));
      }
    }, timeoutMs);

    try {
      const parsed = new URL(opts.url);
      const isHttps = parsed.protocol === 'https:';
      const transport = isHttps ? https : http;
      const reqMethod = String(opts.method || 'GET').toUpperCase();
      const defaultAgent = isHttps ? httpsAgent : httpAgent;

      req = transport.request(
        {
          protocol: parsed.protocol,
          hostname: parsed.hostname,
          port: parsed.port || (isHttps ? 443 : 80),
          path: parsed.pathname + parsed.search,
          method: reqMethod,
          headers: opts.headers || {},
          agent: opts.agent || defaultAgent,
          ...(isHttps ? {rejectUnauthorized: false} : {}),
        },
        res => {
          if (settled) {
            try {
              res.destroy();
            } catch {}
            return;
          }
          settled = true;
          clearTimeout(timer);
          resolve({
            status: Number(res.statusCode || 200),
            headers: {...res.headers},
            stream: res,
          });
        },
      );

      req.on('error', err => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(err);
        }
      });

      req.end();
    } catch (err) {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(err);
      }
    }
  });
}

async function nativeGetWithRedirects(
  targetUrl: string,
  opts: {
    timeoutMs?: number;
    headers?: Record<string, string>;
    maxRedirects?: number;
  } = {},
): Promise<{
  status: number;
  headers: Record<string, string | string[] | undefined>;
  data: Buffer;
  finalUrl: string;
}> {
  let currentUrl = assertSafePublicHttpUrl(targetUrl).toString();
  const maxRedirects = opts.maxRedirects ?? 5;
  const headers = {...(opts.headers || {})};

  for (let hop = 0; hop <= maxRedirects; hop++) {
    const res = await nativeHttpRequestBuffer({
      url: currentUrl,
      method: 'GET',
      headers,
      timeoutMs: opts.timeoutMs ?? 6000,
      decompress: true,
    });

    if (
      res.status >= 300 &&
      res.status < 400 &&
      res.headers.location &&
      hop < maxRedirects
    ) {
      const loc = Array.isArray(res.headers.location)
        ? res.headers.location[0]
        : res.headers.location;
      currentUrl = assertSafePublicHttpUrl(
        new URL(String(loc), currentUrl).toString(),
      ).toString();
      continue;
    }

    return {
      status: res.status,
      headers: res.headers,
      data: res.data,
      finalUrl: currentUrl,
    };
  }

  throw new Error('Too many redirects');
}

export interface BaseUrlEntry {
  name?: string;
  url: string;
}

const ZENDA_URLS_JSON =
  'https://raw.githubusercontent.com/Zenda-Cross/vega-providers/refs/heads/main/urls.json';
const PUNISHER_MODFLIX_JSON =
  'https://raw.githubusercontent.com/punisher-303/providers/main/modflix.json';

const STALE_URL_HOSTS = [
  'new3.cinevood.plus',
  'cinevood.plus',
  'one.1cinevood.baby',
  'one.cinevood.business',
  'cinevood.college',
  'animesalt.cx',
  'moviesleech.club',
  'world4ufree.vu',
  'world4ufree.beer',
  'ex5wfv.movielinkbd.li',
];

const FALLBACK_LIVE_MIRRORS: Record<string, BaseUrlEntry> = {
  '1cinevood': {name: 'cinewood', url: 'https://proxy01.cvproxy.workers.dev'},
  cinewood: {name: 'cinewood', url: 'https://proxy01.cvproxy.workers.dev'},
  w4u: {name: 'world4ufree', url: 'https://new2.world4ufree.watch'},
  movielinkbd: {name: 'movielinkbd', url: 'https://y85rfw.movielinkbd.at'},
  movielinkdb: {name: 'movielinkbd', url: 'https://y85rfw.movielinkbd.at'},
};

export function isDisallowedHostOrIp(rawHostname: string): boolean {
  const host = String(rawHostname || '')
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === '0.0.0.0' ||
    host === '::' ||
    host === '::1' ||
    host === 'metadata.google.internal' ||
    host.endsWith('.internal') ||
    host.endsWith('.local')
  ) {
    return true;
  }

  // Strip IPv6 zone / v4-mapped prefix if present
  const bare = host.startsWith('::ffff:') ? host.slice(7) : host;
  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(bare);
  if (ipv4Match) {
    const a = Number(ipv4Match[1]);
    const b = Number(ipv4Match[2]);
    if (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127)
    ) {
      return true;
    }
  }

  if (
    bare.startsWith('fc') ||
    bare.startsWith('fd') ||
    bare.startsWith('fe80')
  ) {
    return true;
  }

  return false;
}

export function assertSafePublicHttpUrl(rawUrl: unknown): URL {
  const value = String(rawUrl || '').trim();
  if (!value || !/^https?:\/\//i.test(value)) {
    throw new Error('Missing or invalid url (must start with http:// or https://)');
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error('Malformed target URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Unsupported URL protocol');
  }
  if (isDisallowedHostOrIp(parsed.hostname)) {
    throw new Error('Target host is not permitted');
  }
  return parsed;
}

export function buildCorsHeaders(
  reqOriginHeader?: string | null,
  requestedHeaders?: string | null,
): Record<string, string> {
  const rawAllowedOrigins = String(process.env.ALLOWED_ORIGINS || '*').trim();
  const parsedOrigins = rawAllowedOrigins
    .split(',')
    .map(o => o.trim().replace(/\/+$/, ''))
    .filter(o => o === '*' || /^https?:\/\/[^/\s]+$/i.test(o));
  const allowedOriginList =
    parsedOrigins.length === 0 || parsedOrigins.includes('*')
      ? ['*']
      : parsedOrigins;

  const headers: Record<string, string> = {
    'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS',
    'Access-Control-Allow-Headers':
      String(requestedHeaders || '').trim() ||
      'Content-Type, Authorization, X-Requested-With, Accept, Range, Cache-Control, Pragma',
    'Access-Control-Expose-Headers':
      'Content-Length, Content-Range, Accept-Ranges, Content-Type, X-Video-Duration, X-Video-Codec, X-Proxy-Blocked-Reason, X-Proxy-Range-Ignored',
    'Access-Control-Max-Age': '86400',
  };

  const reqOrigin = String(reqOriginHeader || '')
    .trim()
    .replace(/\/+$/, '');

  if (allowedOriginList.includes('*')) {
    headers['Access-Control-Allow-Origin'] = '*';
  } else if (reqOrigin) {
    const matched = allowedOriginList.find(
      o => o.toLowerCase() === reqOrigin.toLowerCase(),
    );
    if (matched) {
      headers['Access-Control-Allow-Origin'] = matched;
      headers['Vary'] = 'Origin';
    }
  }

  return headers;
}

async function resolvePortalUrl(
  portalUrl: string,
  pattern: RegExp,
  fallbackUrl: string,
): Promise<string> {
  try {
    const resp = await nativeGetWithRedirects(portalUrl, {
      timeoutMs: 4500,
      headers: {'User-Agent': DEFAULT_USER_AGENT},
    });
    if (resp.status >= 200 && resp.status < 400) {
      const html = resp.data.toString('utf8');
      const portalBase = portalUrl.replace(/\/+$/, '').toLowerCase();
      const matches = html.match(new RegExp(pattern.source, 'gi')) || [];
      const liveMatch = matches.find(m => {
        const clean = m.replace(/\/+$/, '').toLowerCase();
        return (
          clean !== portalBase &&
          !STALE_URL_HOSTS.some(bad => clean.includes(bad))
        );
      });
      if (liveMatch) {
        return liveMatch.replace(/\/+$/, '');
      }
    }
  } catch {
    // Fallback to verified live mirror
  }
  return fallbackUrl;
}

let cachedModflixMap: Record<string, BaseUrlEntry> | null = null;
let cachedModflixAt = 0;
const MODFLIX_TTL_MS = 60 * 60 * 1000;
let portalRefreshInflight = false;

export async function fetchModflixBaseUrls(): Promise<
  Record<string, BaseUrlEntry>
> {
  const now = Date.now();
  if (cachedModflixMap && now - cachedModflixAt < MODFLIX_TTL_MS) {
    return cachedModflixMap;
  }
  const fetchJsonMap = async (target: string, timeoutMs = 4500) => {
    const res = await nativeGetWithRedirects(target, {
      timeoutMs,
      headers: {'User-Agent': DEFAULT_USER_AGENT, Accept: 'application/json'},
    });
    if (res.status < 200 || res.status >= 400) {
      throw new Error(`HTTP ${res.status} fetching ${target}`);
    }
    return JSON.parse(res.data.toString('utf8')) as Record<string, BaseUrlEntry>;
  };

  const zendaRes = await Promise.allSettled([
    fetchJsonMap(ZENDA_URLS_JSON, 4500),
  ]).then(r => r[0]);

  const zendaMap: Record<string, BaseUrlEntry> =
    zendaRes.status === 'fulfilled' &&
    zendaRes.value &&
    typeof zendaRes.value === 'object'
      ? zendaRes.value
      : {};

  const applyOverrides = (
    baseMap: Record<string, BaseUrlEntry>,
    punisherMap: Record<string, BaseUrlEntry>,
    w4uUrl: string,
    mlbdUrl: string,
  ): Record<string, BaseUrlEntry> => {
    const merged: Record<string, BaseUrlEntry> = {
      ...punisherMap,
      ...baseMap,
      ...FALLBACK_LIVE_MIRRORS,
    };
    merged.w4u = {name: 'world4ufree', url: w4uUrl};
    merged.movielinkbd = {name: 'movielinkbd', url: mlbdUrl};
    merged.movielinkdb = {name: 'movielinkbd', url: mlbdUrl};

    for (const [k, entry] of Object.entries(merged)) {
      const rawUrl = String(entry?.url || '').toLowerCase();
      if (STALE_URL_HOSTS.some(bad => rawUrl.includes(bad))) {
        const lowerKey = k.toLowerCase();
        const fallbackAlt =
          FALLBACK_LIVE_MIRRORS[k] || FALLBACK_LIVE_MIRRORS[lowerKey];
        const punisherAlt =
          punisherMap[k] ||
          Object.entries(punisherMap).find(
            ([pk]) => pk.toLowerCase() === lowerKey,
          )?.[1];
        if (fallbackAlt?.url) {
          merged[k] = fallbackAlt;
        } else if (
          punisherAlt?.url &&
          !STALE_URL_HOSTS.some(b => punisherAlt.url.toLowerCase().includes(b))
        ) {
          merged[k] = punisherAlt;
        }
      }
    }
    return merged;
  };

  const merged = applyOverrides(
    zendaMap,
    {},
    FALLBACK_LIVE_MIRRORS.w4u.url,
    FALLBACK_LIVE_MIRRORS.movielinkbd.url,
  );

  if (!portalRefreshInflight) {
    portalRefreshInflight = true;
    void Promise.allSettled([
      fetchJsonMap(PUNISHER_MODFLIX_JSON, 5000),
      resolvePortalUrl(
        'https://world4ufree.vu/',
        /https:\/\/[a-z0-9.-]*world4ufree\.[a-z]{2,}/i,
        FALLBACK_LIVE_MIRRORS.w4u.url,
      ),
      resolvePortalUrl(
        'https://movielinkbd.com/',
        /https:\/\/[a-z0-9-]+\.movielinkbd\.[a-z]{2,}/i,
        FALLBACK_LIVE_MIRRORS.movielinkbd.url,
      ),
    ])
      .then(([punisherRes, liveW4uUrl, liveMlbdUrl]) => {
        const punisherMap =
          punisherRes.status === 'fulfilled' &&
          punisherRes.value &&
          typeof punisherRes.value === 'object'
            ? punisherRes.value
            : {};
        const resolvedW4u =
          liveW4uUrl.status === 'fulfilled'
            ? liveW4uUrl.value
            : FALLBACK_LIVE_MIRRORS.w4u.url;
        const resolvedMlbd =
          liveMlbdUrl.status === 'fulfilled'
            ? liveMlbdUrl.value
            : FALLBACK_LIVE_MIRRORS.movielinkbd.url;
        cachedModflixMap = applyOverrides(
          zendaMap,
          punisherMap,
          resolvedW4u,
          resolvedMlbd,
        );
        cachedModflixAt = Date.now();
      })
      .finally(() => {
        portalRefreshInflight = false;
      });
  }

  if (Object.keys(merged).length > 0) {
    cachedModflixMap = merged;
    cachedModflixAt = now;
    return merged;
  }
  return cachedModflixMap || {};
}

export function computeCryptoDigest(
  algorithm = 'SHA-256',
  data = '',
  encoding = 'hex',
): string {
  const normalizedAlgo = String(algorithm)
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
  const algoMap: Record<string, string> = {
    MD5: 'md5',
    SHA1: 'sha1',
    SHA256: 'sha256',
    SHA384: 'sha384',
    SHA512: 'sha512',
  };
  const nodeAlgo = algoMap[normalizedAlgo] || 'sha256';
  return crypto
    .createHash(nodeAlgo)
    .update(String(data), 'utf8')
    .digest(encoding === 'base64' ? 'base64' : 'hex');
}

export function setHeaderCaseInsensitive(
  headers: Record<string, string>,
  key: string,
  value: string,
): void {
  const lower = key.toLowerCase();
  for (const existingKey of Object.keys(headers)) {
    if (existingKey.toLowerCase() === lower) {
      delete headers[existingKey];
    }
  }
  headers[key] = value;
}

export function parseEncodedHeaders(
  encodedHeaders: string,
): Record<string, string> {
  const customHeaders: Record<string, string> = {};
  if (!encodedHeaders) return customHeaders;
  try {
    const decoded = Buffer.from(encodedHeaders, 'base64').toString('utf8');
    const parsed = JSON.parse(decoded);
    if (parsed && typeof parsed === 'object') {
      for (const [k, v] of Object.entries(parsed)) {
        if (v !== undefined && v !== null && String(v).trim() !== '') {
          setHeaderCaseInsensitive(customHeaders, k, String(v));
        }
      }
    }
  } catch {
    // Ignore malformed base64 headers
  }
  return customHeaders;
}

export function buildFfmpegHeadersArg(
  customHeaders: Record<string, string>,
): string {
  const merged: Record<string, string> = {
    'User-Agent': DEFAULT_USER_AGENT,
    ...customHeaders,
  };
  const lines: string[] = [];
  for (const [k, v] of Object.entries(merged)) {
    const lower = k.toLowerCase();
    if (lower === 'host' || lower === 'connection' || lower === 'range') {
      continue;
    }
    lines.push(`${k}: ${v}`);
  }
  return lines.length > 0 ? `${lines.join('\r\n')}\r\n` : '';
}

export function rewriteM3u8Playlist(
  playlistText: string,
  baseUrl: string,
  encodedHeaders: string,
  proxyOrigin = '',
): string {
  const buildProxyUrl = (rawTarget: string) => {
    try {
      const resolved = new URL(rawTarget.trim(), baseUrl).toString();
      const params = new URLSearchParams();
      params.set('url', resolved);
      if (encodedHeaders) {
        params.set('headers', encodedHeaders);
      }
      return `${proxyOrigin}/api/stream-proxy?${params.toString()}`;
    } catch {
      return rawTarget;
    }
  };

  return playlistText
    .split(/\r?\n/)
    .map(line => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      if (trimmed.startsWith('#')) {
        return line.replace(/URI="([^"]+)"/g, (_match, uri) => {
          return `URI="${buildProxyUrl(uri)}"`;
        });
      }
      return buildProxyUrl(trimmed);
    })
    .join('\n');
}

function unescapeXmlEntities(value: string): string {
  return value
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

function escapeXmlText(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function rewriteMpdManifest(mpdText: string, finalUrl: string): string {
  const baseDirUrl = (() => {
    try {
      return new URL('.', finalUrl).toString();
    } catch {
      return finalUrl;
    }
  })();

  let updated = mpdText.replace(
    /(<BaseURL\b[^>]*>)([\s\S]*?)(<\/BaseURL>)/gi,
    (_m, openTag: string, inner: string, closeTag: string) => {
      const raw = unescapeXmlEntities(inner.trim());
      if (!raw) return `${openTag}${inner}${closeTag}`;
      try {
        const resolved = new URL(raw, finalUrl).toString();
        return `${openTag}${escapeXmlText(resolved)}${closeTag}`;
      } catch {
        return `${openTag}${inner}${closeTag}`;
      }
    },
  );

  // If the MPD lacks a top-level <BaseURL> before the first <Period>, inject finalUrl's directory
  // so dash.js resolves relative <BaseURL> / <SegmentTemplate> against the upstream CDN instead of /api/.
  const firstPeriodIdx = updated.search(/<Period\b/i);
  const headerSlice =
    firstPeriodIdx >= 0 ? updated.slice(0, firstPeriodIdx) : updated;
  if (!/<BaseURL\b/i.test(headerSlice)) {
    const baseUrlTag = `<BaseURL>${escapeXmlText(baseDirUrl)}</BaseURL>`;
    if (firstPeriodIdx >= 0) {
      updated = `${updated.slice(0, firstPeriodIdx)}${baseUrlTag}\n  ${updated.slice(firstPeriodIdx)}`;
    } else {
      updated = updated.replace(/(<MPD\b[^>]*>)/i, `$1\n  ${baseUrlTag}`);
    }
  }

  return updated;
}

export function detectHtmlOrCloudflareBlock(
  textSample: string,
  contentType = '',
  cfMitigated = '',
): 'cloudflare-challenge' | 'html-page' | null {
  const ctLower = String(contentType || '').toLowerCase();
  const cfLower = String(cfMitigated || '').toLowerCase();
  const sample = String(textSample || '');
  const sampleLower = sample.trimStart().toLowerCase();

  if (
    cfLower.includes('challenge') ||
    sample.includes('<title>Just a moment...</title>') ||
    sample.includes('Attention Required! | Cloudflare') ||
    sample.includes('cf-browser-verification') ||
    sample.includes('challenges.cloudflare.com') ||
    sample.includes('_cf_chl_opt') ||
    sample.includes('cf-chl-widget')
  ) {
    return 'cloudflare-challenge';
  }

  if (
    ctLower.includes('text/html') ||
    sampleLower.startsWith('<!doctype html') ||
    sampleLower.startsWith('<html') ||
    sampleLower.startsWith('<head') ||
    sampleLower.startsWith('<body')
  ) {
    return 'html-page';
  }

  return null;
}

const STREAM_COOKIE_TTL_MS = 30 * 60 * 1000;
const streamCookieJar = new Map<
  string,
  {updatedAt: number; cookies: Map<string, string>}
>();

function storeStreamCookies(
  targetUrl: string,
  setCookieHeaders: Array<string | string[] | undefined>,
): void {
  try {
    const defaultHost = new URL(targetUrl).hostname.toLowerCase();
    for (const entry of setCookieHeaders) {
      if (!entry) continue;
      const list = Array.isArray(entry) ? entry : [String(entry)];
      for (const rawCookie of list) {
        const parts = String(rawCookie)
          .split(';')
          .map(p => p.trim());
        const first = parts[0] || '';
        const eqIdx = first.indexOf('=');
        if (eqIdx <= 0) continue;
        const name = first.slice(0, eqIdx).trim();
        const val = first.slice(eqIdx + 1).trim();
        if (!name) continue;
        let domain = defaultHost;
        for (const attr of parts.slice(1)) {
          const [ak, av] = attr.split('=');
          if (ak && ak.trim().toLowerCase() === 'domain' && av?.trim()) {
            const candidate = av.trim().replace(/^\.+/, '').toLowerCase();
            if (
              defaultHost === candidate ||
              defaultHost.endsWith(`.${candidate}`)
            ) {
              domain = candidate;
            }
          }
        }
        let domainEntry = streamCookieJar.get(domain);
        if (!domainEntry) {
          domainEntry = {updatedAt: Date.now(), cookies: new Map()};
          streamCookieJar.set(domain, domainEntry);
        }
        domainEntry.updatedAt = Date.now();
        if (!val) {
          domainEntry.cookies.delete(name);
        } else {
          domainEntry.cookies.set(name, val);
        }
        if (domainEntry.cookies.size > 20) {
          const firstKey = domainEntry.cookies.keys().next().value;
          if (firstKey) domainEntry.cookies.delete(firstKey);
        }
      }
    }
    if (streamCookieJar.size > 100) {
      const oldestKey = streamCookieJar.keys().next().value;
      if (oldestKey) streamCookieJar.delete(oldestKey);
    }
  } catch {
    // Ignore malformed URLs
  }
}

function getStreamCookiesForUrl(targetUrl: string): string {
  try {
    const host = new URL(targetUrl).hostname.toLowerCase();
    const now = Date.now();
    const matched = new Map<string, string>();
    for (const [domain, entry] of streamCookieJar.entries()) {
      if (now - entry.updatedAt > STREAM_COOKIE_TTL_MS) {
        streamCookieJar.delete(domain);
        continue;
      }
      if (host === domain || host.endsWith(`.${domain}`)) {
        for (const [k, v] of entry.cookies.entries()) {
          matched.set(k, v);
        }
      }
    }
    return Array.from(matched.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join('; ');
  } catch {
    return '';
  }
}

function mergeCookieStrings(primary?: string, fallback?: string): string {
  const merged = new Map<string, string>();
  const add = (str?: string) => {
    for (const part of String(str || '').split(';')) {
      const eq = part.indexOf('=');
      if (eq > 0) {
        const k = part.slice(0, eq).trim();
        const v = part.slice(eq + 1).trim();
        if (k) merged.set(k, v);
      }
    }
  };
  add(fallback);
  add(primary);
  return Array.from(merged.entries())
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

export function isKnownH2OrCdnHost(targetUrl: string): boolean {
  const lower = String(targetUrl || '').toLowerCase();
  return (
    lower.includes('hakunaymatata.com') ||
    lower.includes('aoneroom.com') ||
    lower.includes('bcdnxw') ||
    lower.includes('bcdnw') ||
    lower.includes('enacdn.net')
  );
}

const workingEdgeIpCache = new Map<string, {at: number; ip: string}>();
const alternateEdgeIpsCache = new Map<string, {at: number; ips: string[]}>();
const EDGE_CACHE_TTL_MS = 10 * 60 * 1000;
function resolveOptionalProxyUrl(raw?: string): string {
  const trimmed = String(raw || '').trim();
  if (!trimmed || /\s/.test(trimmed)) return '';
  try {
    const parsed = new URL(trimmed);
    if (
      parsed.protocol === 'http:' ||
      parsed.protocol === 'https:' ||
      parsed.protocol === 'socks:' ||
      parsed.protocol === 'socks4:' ||
      parsed.protocol === 'socks4a:' ||
      parsed.protocol === 'socks5:' ||
      parsed.protocol === 'socks5h:'
    ) {
      return trimmed;
    }
    return '';
  } catch {
    return '';
  }
}

const ENV_STREAM_PROXY_URL = resolveOptionalProxyUrl(
  process.env.STREAM_PROXY_URL ?? '',
);
const socksAgentCache = new Map<string, http.Agent>();

async function getSocksAgent(proxyUrl: string): Promise<http.Agent> {
  let agent = socksAgentCache.get(proxyUrl);
  if (!agent) {
    const {SocksProxyAgent} = await import('socks-proxy-agent');
    agent = new SocksProxyAgent(proxyUrl, {
      keepAlive: true,
    }) as unknown as http.Agent;
    socksAgentCache.set(proxyUrl, agent);
  }
  return agent;
}

function mergeCookiesFromSetCookie(
  existingCookie: string | undefined,
  setCookieHeader: string | string[] | undefined,
): string {
  const jar = new Map<string, string>();
  const addCookieString = (str: string) => {
    for (const part of String(str || '').split(';')) {
      const eq = part.indexOf('=');
      if (eq > 0) {
        const k = part.slice(0, eq).trim();
        const v = part.slice(eq + 1).trim();
        if (k) jar.set(k, v);
      }
    }
  };
  if (existingCookie) addCookieString(existingCookie);
  const rawList = Array.isArray(setCookieHeader)
    ? setCookieHeader
    : setCookieHeader
      ? [String(setCookieHeader)]
      : [];
  for (const sc of rawList) {
    const firstPart = String(sc).split(';')[0];
    const eq = firstPart.indexOf('=');
    if (eq > 0) {
      jar.set(firstPart.slice(0, eq).trim(), firstPart.slice(eq + 1).trim());
    }
  }
  return Array.from(jar.entries())
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

function createHostScopedLookup(targetHost: string, overrideIp: string) {
  return (hostname: string, options: any, callback: any) => {
    if (typeof options === 'function') {
      callback = options;
      options = {};
    }
    if (
      overrideIp &&
      String(hostname || '').toLowerCase() ===
        String(targetHost || '').toLowerCase()
    ) {
      if (options && options.all) {
        return callback(null, [{address: overrideIp, family: 4}]);
      }
      return callback(null, overrideIp, 4);
    }
    return dns.lookup(hostname, options, callback);
  };
}

const ipScopedHttpAgentCache = new Map<string, http.Agent>();
const ipScopedHttpsAgentCache = new Map<string, https.Agent>();
const MAX_IP_SCOPED_AGENTS = 128;

function createIpScopedHttpAgent(targetHost: string, overrideIp: string) {
  if (!overrideIp) return httpAgent;
  const cacheKey = `${targetHost.toLowerCase()}|${overrideIp}`;
  const existing = ipScopedHttpAgentCache.get(cacheKey);
  if (existing) return existing;
  const agent = new http.Agent({
    keepAlive: true,
    maxSockets: 16,
    maxFreeSockets: 4,
    lookup: createHostScopedLookup(targetHost, overrideIp) as any,
  });
  if (ipScopedHttpAgentCache.size >= MAX_IP_SCOPED_AGENTS) {
    const oldestKey = ipScopedHttpAgentCache.keys().next().value;
    if (oldestKey) {
      ipScopedHttpAgentCache.get(oldestKey)?.destroy();
      ipScopedHttpAgentCache.delete(oldestKey);
    }
  }
  ipScopedHttpAgentCache.set(cacheKey, agent);
  return agent;
}

function createIpScopedHttpsAgent(targetHost: string, overrideIp: string) {
  if (!overrideIp) return httpsAgent;
  const cacheKey = `${targetHost.toLowerCase()}|${overrideIp}`;
  const existing = ipScopedHttpsAgentCache.get(cacheKey);
  if (existing) return existing;
  const agent = new https.Agent({
    rejectUnauthorized: false,
    keepAlive: true,
    maxSockets: 16,
    maxFreeSockets: 4,
    lookup: createHostScopedLookup(targetHost, overrideIp) as any,
  });
  if (ipScopedHttpsAgentCache.size >= MAX_IP_SCOPED_AGENTS) {
    const oldestKey = ipScopedHttpsAgentCache.keys().next().value;
    if (oldestKey) {
      ipScopedHttpsAgentCache.get(oldestKey)?.destroy();
      ipScopedHttpsAgentCache.delete(oldestKey);
    }
  }
  ipScopedHttpsAgentCache.set(cacheKey, agent);
  return agent;
}

async function resolveAlternateEdgeIps(
  hostname: string,
  maxWaitMs = 2400,
): Promise<string[]> {
  const host = String(hostname || '').toLowerCase().trim();
  if (!host) return [];
  const cached = alternateEdgeIpsCache.get(host);
  if (cached && Date.now() - cached.at < EDGE_CACHE_TTL_MS) {
    return cached.ips;
  }

  const boundedDohTimeoutMs = Math.max(600, Math.min(2600, Math.floor(maxWaitMs)));

  const ecsSubnets = [
    '203.116.0.0/16',
    '103.21.244.0/24',
    '49.36.0.0/16',
    '185.220.100.0/24',
    '200.160.0.0/16',
  ];

  const fetchDohJson = async (dohUrl: string, headers: Record<string, string> = {}) => {
    const res = await nativeHttpRequestBuffer({
      url: dohUrl,
      method: 'GET',
      headers,
      timeoutMs: boundedDohTimeoutMs,
    });
    return JSON.parse(res.data.toString('utf8'));
  };

  const results = await Promise.allSettled([
    fetchDohJson(
      `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(host)}&type=A`,
      {Accept: 'application/dns-json'},
    ),
    fetchDohJson(
      `https://dns.alidns.com/resolve?name=${encodeURIComponent(host)}&type=1`,
    ),
    ...ecsSubnets.map(subnet =>
      fetchDohJson(
        `https://dns.google/resolve?name=${encodeURIComponent(host)}&type=A&edns_client_subnet=${encodeURIComponent(subnet)}`,
      ),
    ),
  ]);

  const buckets: string[][] = [];
  for (const r of results) {
    if (r.status !== 'fulfilled') continue;
    const answers = Array.isArray(r.value?.Answer) ? r.value.Answer : [];
    const list: string[] = [];
    for (const ans of answers) {
      if (ans?.type === 1 && typeof ans.data === 'string') {
        const ip = ans.data.trim();
        if (/^\d{1,3}(\.\d{1,3}){3}$/.test(ip) && !isDisallowedHostOrIp(ip)) {
          list.push(ip);
        }
      }
    }
    if (list.length > 0) buckets.push(list);
  }

  const seen = new Set<string>();
  const ips: string[] = [];
  const maxLen = Math.max(0, ...buckets.map(b => b.length));
  for (let i = 0; i < maxLen; i++) {
    for (const bucket of buckets) {
      const ip = bucket[i];
      if (ip && !seen.has(ip)) {
        seen.add(ip);
        ips.push(ip);
      }
    }
  }

  if (ips.length > 0) {
    alternateEdgeIpsCache.set(host, {at: Date.now(), ips});
  }
  return ips;
}

export interface ApiProxyRequestParams {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  bodyBase64?: string;
  redirect?: string;
}

export interface ApiProxyResponsePayload {
  status: number;
  statusText: string;
  url: string;
  headers: Record<string, string>;
  bodyBase64: string;
}

export async function executeApiProxy(
  params: ApiProxyRequestParams,
  options?: {overallBudgetMs?: number},
): Promise<ApiProxyResponsePayload> {
  const initialUrlObj = assertSafePublicHttpUrl(params.url);
  const url = initialUrlObj.toString();
  const method = String(params.method || 'GET').toUpperCase();
  const redirect = params.redirect === 'manual' ? 'manual' : 'follow';

  const outgoingHeaders: Record<string, string> = {
    'User-Agent': DEFAULT_USER_AGENT,
    Accept: '*/*',
    'Accept-Language': 'en-US,en;q=0.9',
  };

  if (params.headers && typeof params.headers === 'object') {
    for (const [k, v] of Object.entries(params.headers)) {
      if (v !== undefined && v !== null) {
        const lower = k.toLowerCase();
        const strVal = String(v);
        if (strVal.trim() === '' && !lower.startsWith('x-')) {
          continue;
        }
        if (
          lower === 'host' ||
          lower === 'content-length' ||
          lower === 'connection' ||
          lower === 'accept-encoding'
        ) {
          continue;
        }
        setHeaderCaseInsensitive(outgoingHeaders, k, strVal);
      }
    }
  }

  const bodyBuffer =
    typeof params.bodyBase64 === 'string' && params.bodyBase64.length > 0
      ? Buffer.from(params.bodyBase64, 'base64')
      : undefined;

  const isSmallRangeProbeReq = isSmallRangeRequestHeader(outgoingHeaders);
  if (!isSmallRangeProbeReq) {
    setHeaderCaseInsensitive(
      outgoingHeaders,
      'Accept-Encoding',
      'gzip, deflate, br',
    );
  }
  const PROXY_START = Date.now();
  const PROXY_OVERALL_BUDGET_MS = isSmallRangeProbeReq
    ? Math.min(options?.overallBudgetMs ?? 15000, 4000)
    : options?.overallBudgetMs ?? 15000;
  const remainingBudgetMs = () =>
    Math.max(0, PROXY_OVERALL_BUDGET_MS - (Date.now() - PROXY_START));
  const PROXY_DIRECT_TIMEOUT_MS = isSmallRangeProbeReq
    ? Math.min(3500, PROXY_OVERALL_BUDGET_MS)
    : Math.min(6000, Math.floor(PROXY_OVERALL_BUDGET_MS * 0.6));
  const PROXY_ALT_TIMEOUT_MS = 3200;
  const PROXY_TUNNEL_TIMEOUT_MS = 4500;

  const initialHostLower = initialUrlObj.hostname.toLowerCase();
  const logTarget = `${initialUrlObj.origin}${initialUrlObj.pathname}`;

  const isProxyChallengeOrBlocked = (resp: any): boolean => {
    if (!resp) return true;
    const st = Number(resp.status || 0);
    if (
      st === 0 ||
      st === 403 ||
      st === 426 ||
      st === 427 ||
      st === 428 ||
      st === 429 ||
      st >= 500
    ) {
      return true;
    }
    const cfMit = String(resp.headers?.['cf-mitigated'] || '').toLowerCase();
    if (cfMit.includes('challenge')) return true;
    const buf = Buffer.isBuffer(resp.data)
      ? resp.data
      : Buffer.from(resp.data || []);
    const preview = buf.slice(0, 2048).toString('utf8');
    return (
      preview.includes('<title>Just a moment...</title>') ||
      preview.includes('Attention Required! | Cloudflare') ||
      preview.includes('cf-browser-verification')
    );
  };

      const collectedSetCookies: Array<{url: string; values: string[]}> = [];

      const fetchProxyViaHttp2Internal = (
        targetUrl: string,
        reqMethod: string,
        reqHeaders: Record<string, string>,
        bodyBuf?: Buffer,
        redirectMode = 'follow',
        redirectsLeft = 8,
        overrideIp = '',
        timeoutMs = PROXY_DIRECT_TIMEOUT_MS,
      ): Promise<{
        status: number;
        statusText: string;
        headers: Record<string, string | string[]>;
        data: Buffer;
        finalUrl: string;
      }> =>
        new Promise((resolve, reject) => {
          let resolved = false;
          let client: http2.ClientHttp2Session | undefined;
          let h2Req: http2.ClientHttp2Stream | undefined;
          const timer = setTimeout(() => {
            if (!resolved) {
              resolved = true;
              try {
                h2Req?.destroy();
              } catch {}
              try {
                client?.destroy();
              } catch {}
              reject(new Error('HTTP/2 proxy timeout'));
            }
          }, timeoutMs);

          try {
            const parsed = assertSafePublicHttpUrl(targetUrl);
            if (parsed.protocol !== 'https:') {
              resolved = true;
              clearTimeout(timer);
              reject(new Error('HTTP/2 proxy requires HTTPS target'));
              return;
            }
            const scopedOverrideIp =
              parsed.hostname.toLowerCase() === initialHostLower
                ? overrideIp
                : '';
            const connectOpts: any = {
              rejectUnauthorized: false,
              ...(scopedOverrideIp
                ? {
                    lookup: createHostScopedLookup(
                      parsed.hostname,
                      scopedOverrideIp,
                    ),
                  }
                : {}),
            };
            client = http2.connect(parsed.origin, connectOpts);
            const failH2 = (err: Error) => {
              if (!resolved) {
                resolved = true;
                clearTimeout(timer);
                try {
                  h2Req?.destroy();
                } catch {}
                try {
                  client?.destroy();
                } catch {}
                reject(err);
              }
            };
            client.on('error', err => failH2(err));
            client.on('goaway', () => {
              if (!resolved) {
                failH2(new Error('HTTP/2 session received GOAWAY'));
              }
            });
            client.on('close', () => {
              if (!resolved) {
                failH2(new Error('HTTP/2 session closed before response completed'));
              }
            });

            const upperM = String(reqMethod).toUpperCase();
            const h2Headers: Record<string, string> = {
              ':method': upperM,
              ':scheme': parsed.protocol.replace(':', ''),
              ':authority': parsed.host,
              ':path': parsed.pathname + parsed.search,
            };

            for (const [k, v] of Object.entries(reqHeaders)) {
              const lower = k.toLowerCase();
              if (
                lower === 'host' ||
                lower === 'connection' ||
                lower === 'keep-alive' ||
                lower === 'transfer-encoding' ||
                lower === 'upgrade' ||
                lower === 'http2-settings' ||
                lower === 'accept-encoding'
              ) {
                continue;
              }
              h2Headers[lower] = String(v);
            }

            if (
              bodyBuf &&
              bodyBuf.length > 0 &&
              upperM !== 'GET' &&
              upperM !== 'HEAD'
            ) {
              h2Headers['content-length'] = String(bodyBuf.length);
            }

            h2Req = client.request(h2Headers);
            let respHeaders: Record<string, any> = {};
            const chunks: Buffer[] = [];
            let totalBytes = 0;
            const isSmallRangeProbe = isSmallRangeRequestHeader(reqHeaders);
            let capAtProbeLimit = isSmallRangeProbe;

            const finalizeH2Response = () => {
              if (resolved) return;
              resolved = true;
              clearTimeout(timer);
              try {
                h2Req?.close();
                client?.close();
              } catch {}
              const statusCode = Number(respHeaders[':status'] || 200);
              if (respHeaders['set-cookie']) {
                const rawList = Array.isArray(respHeaders['set-cookie'])
                  ? respHeaders['set-cookie'].map(String)
                  : [String(respHeaders['set-cookie'])];
                collectedSetCookies.push({url: targetUrl, values: rawList});
              }
              if (
                redirectMode !== 'manual' &&
                statusCode >= 300 &&
                statusCode < 400 &&
                respHeaders['location'] &&
                redirectsLeft > 0
              ) {
                const nextUrlObj = assertSafePublicHttpUrl(
                  new URL(
                    String(respHeaders['location']),
                    targetUrl,
                  ).toString(),
                );
                const nextUrl = nextUrlObj.toString();
                const nextMethod =
                  statusCode === 307 || statusCode === 308 ? upperM : 'GET';
                const nextBody =
                  statusCode === 307 || statusCode === 308
                    ? bodyBuf
                    : undefined;
                const mergedHeaders = {...reqHeaders};
                if (respHeaders['set-cookie']) {
                  const cookieKey =
                    Object.keys(mergedHeaders).find(
                      k => k.toLowerCase() === 'cookie',
                    ) || 'Cookie';
                  mergedHeaders[cookieKey] = mergeCookiesFromSetCookie(
                    mergedHeaders[cookieKey],
                    respHeaders['set-cookie'],
                  );
                }
                return resolve(
                  fetchProxyViaHttp2Internal(
                    nextUrl,
                    nextMethod,
                    mergedHeaders,
                    nextBody,
                    redirectMode,
                    redirectsLeft - 1,
                    nextUrlObj.hostname.toLowerCase() === initialHostLower
                      ? overrideIp
                      : '',
                    timeoutMs,
                  ),
                );
              }

              const cleanHeaders: Record<string, string | string[]> = {};
              for (const [hk, hv] of Object.entries(respHeaders)) {
                if (hk.startsWith(':') || hv === undefined) continue;
                cleanHeaders[hk.toLowerCase()] = hv as string | string[];
              }
              const finalHost = parsed.hostname.toLowerCase();
              const matchingCookies = collectedSetCookies.flatMap(entry => {
                try {
                  const eh = new URL(entry.url).hostname.toLowerCase();
                  return eh === finalHost || finalHost.endsWith(`.${eh}`)
                    ? entry.values
                    : [];
                } catch {
                  return [];
                }
              });
              if (matchingCookies.length > 0) {
                cleanHeaders['set-cookie'] = matchingCookies;
              }

              const rawData = Buffer.concat(chunks);
              let finalData: Buffer = capAtProbeLimit
                ? rawData.slice(0, MAX_BINARY_PROBE_BUFFER_BYTES)
                : rawData;
              if (!capAtProbeLimit) {
                const dec = maybeDecompressBuffer(
                  finalData,
                  cleanHeaders['content-encoding'],
                );
                if (dec.decompressed) {
                  finalData = dec.data;
                  delete cleanHeaders['content-encoding'];
                  delete cleanHeaders['content-length'];
                }
              }
              resolve({
                status: statusCode,
                statusText: '',
                headers: cleanHeaders,
                data: finalData,
                finalUrl: targetUrl,
              });
            };

            h2Req.on('response', h => {
              respHeaders = h;
              const statusCode = Number(h[':status'] || 200);
              if (statusCode < 300 && isBinaryMediaBufferResponse(h as Record<string, any>)) {
                capAtProbeLimit = true;
              }
            });
            h2Req.on('data', chunk => {
              if (resolved) return;
              const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
              if (
                chunks.length === 0 &&
                !capAtProbeLimit &&
                Number(respHeaders[':status'] || 200) < 300
              ) {
                capAtProbeLimit = isBinaryMediaBufferResponse(
                  respHeaders as Record<string, any>,
                  buf,
                );
              }
              chunks.push(buf);
              totalBytes += buf.length;
              if (capAtProbeLimit && totalBytes >= MAX_BINARY_PROBE_BUFFER_BYTES) {
                finalizeH2Response();
              }
            });
            h2Req.on('end', () => {
              finalizeH2Response();
            });
            h2Req.on('close', () => {
              if (resolved) return;
              if (chunks.length > 0 || respHeaders[':status']) {
                finalizeH2Response();
              } else {
                failH2(new Error('HTTP/2 stream closed without response'));
              }
            });
            h2Req.on('error', err => {
              failH2(err);
            });

            if (
              bodyBuf &&
              bodyBuf.length > 0 &&
              upperM !== 'GET' &&
              upperM !== 'HEAD'
            ) {
              h2Req.write(bodyBuf);
            }
            h2Req.end();
          } catch (err) {
            if (!resolved) {
              resolved = true;
              clearTimeout(timer);
              client?.close();
              reject(err);
            }
          }
        });

      const fetchProxyViaHttp2 = (
        targetUrl: string,
        reqMethod: string,
        reqHeaders: Record<string, string>,
        bodyBuf?: Buffer,
        redirectMode = 'follow',
        redirectsLeft = 8,
        overrideIp = '',
        timeoutMs = PROXY_DIRECT_TIMEOUT_MS,
      ) => {
        collectedSetCookies.length = 0;
        return fetchProxyViaHttp2Internal(
          targetUrl,
          reqMethod,
          reqHeaders,
          bodyBuf,
          redirectMode,
          redirectsLeft,
          overrideIp,
          timeoutMs,
        );
      };

      const fetchProxyViaHttp1 = async (
        overrideIp = '',
        proxyUrl = '',
        timeoutMs = PROXY_DIRECT_TIMEOUT_MS,
      ) => {
        let currentUrl = url;
        let currentMethod = method;
        let currentBody = bodyBuffer;
        const currentHeaders = {...outgoingHeaders};
        const maxHops = redirect === 'manual' ? 0 : 8;
        const hopCookies: Array<{url: string; values: string[]}> = [];

        for (let hop = 0; hop <= maxHops; hop++) {
          const parsed = assertSafePublicHttpUrl(currentUrl);
          const scopedOverrideIp =
            parsed.hostname.toLowerCase() === initialHostLower
              ? overrideIp
              : '';
          const agent = proxyUrl
            ? await getSocksAgent(proxyUrl)
            : parsed.protocol === 'https:'
              ? createIpScopedHttpsAgent(parsed.hostname, scopedOverrideIp)
              : createIpScopedHttpAgent(parsed.hostname, scopedOverrideIp);
          const resHop = await nativeHttpRequestBuffer({
            url: currentUrl,
            method: currentMethod,
            headers: currentHeaders,
            body: currentBody,
            timeoutMs,
            agent,
            decompress: true,
          });

          if (resHop.headers?.['set-cookie']) {
            const rawList = Array.isArray(resHop.headers['set-cookie'])
              ? resHop.headers['set-cookie'].map(String)
              : [String(resHop.headers['set-cookie'])];
            hopCookies.push({url: currentUrl, values: rawList});
          }

          if (
            redirect !== 'manual' &&
            resHop.status >= 300 &&
            resHop.status < 400 &&
            resHop.headers?.location &&
            hop < maxHops
          ) {
            if (resHop.headers['set-cookie']) {
              const cookieKey =
                Object.keys(currentHeaders).find(
                  k => k.toLowerCase() === 'cookie',
                ) || 'Cookie';
              currentHeaders[cookieKey] = mergeCookiesFromSetCookie(
                currentHeaders[cookieKey],
                resHop.headers['set-cookie'],
              );
            }
            currentUrl = assertSafePublicHttpUrl(
              new URL(String(resHop.headers.location), currentUrl).toString(),
            ).toString();
            if (resHop.status !== 307 && resHop.status !== 308) {
              currentMethod = 'GET';
              currentBody = undefined;
            }
            continue;
          }

          const finalHost = parsed.hostname.toLowerCase();
          const matchingCookies = hopCookies.flatMap(entry => {
            try {
              const eh = new URL(entry.url).hostname.toLowerCase();
              return eh === finalHost || finalHost.endsWith(`.${eh}`)
                ? entry.values
                : [];
            } catch {
              return [];
            }
          });
          if (matchingCookies.length > 0) {
            resHop.headers['set-cookie'] = matchingCookies;
          }

          (resHop as any).finalUrl = currentUrl;
          return resHop;
        }
        throw new Error('Too many redirects');
      };

  const targetHostLower = initialHostLower;
  const cachedIpEntry = workingEdgeIpCache.get(targetHostLower);
  const cachedIp =
    cachedIpEntry && Date.now() - cachedIpEntry.at < EDGE_CACHE_TTL_MS
      ? cachedIpEntry.ip
      : '';
  const isKnownH2Host = isKnownH2OrCdnHost(url);

  let response: any;
  let lastError: any;

  const keepPreferredResponse = (candidate: any) => {
    if (!candidate) return;
    if (!response) {
      response = candidate;
      return;
    }
    if (
      isProxyChallengeOrBlocked(response) &&
      !isProxyChallengeOrBlocked(candidate)
    ) {
      response = candidate;
      return;
    }
    const curSt = Number(response.status || 0);
    const newSt = Number(candidate.status || 0);
    if (
      (curSt === 426 || curSt === 427 || curSt === 428) &&
      newSt !== 426 &&
      newSt !== 427 &&
      newSt !== 428
    ) {
      response = candidate;
    }
  };

  const boundedTimeout = (preferredMs: number) =>
    Math.max(1200, Math.min(preferredMs, remainingBudgetMs()));

  if (cachedIp && remainingBudgetMs() > 1400) {
    try {
      const t = boundedTimeout(PROXY_DIRECT_TIMEOUT_MS);
      const cachedRes = isKnownH2Host
        ? await fetchProxyViaHttp2(
            url,
            method,
            outgoingHeaders,
            bodyBuffer,
            redirect,
            8,
            cachedIp,
            t,
          )
        : await fetchProxyViaHttp1(cachedIp, '', t);
      keepPreferredResponse(cachedRes);
    } catch (err) {
      lastError = err;
    }
    if (isProxyChallengeOrBlocked(response)) {
      workingEdgeIpCache.delete(targetHostLower);
      response = undefined;
    }
  }

  if (!response && isKnownH2Host && remainingBudgetMs() > 1400) {
    try {
      keepPreferredResponse(
        await fetchProxyViaHttp2(
          url,
          method,
          outgoingHeaders,
          bodyBuffer,
          redirect,
          8,
          '',
          boundedTimeout(PROXY_DIRECT_TIMEOUT_MS),
        ),
      );
    } catch (err) {
      lastError = err;
    }
  }

  if (isProxyChallengeOrBlocked(response) && remainingBudgetMs() > 1400) {
    try {
      const axiosRes = await fetchProxyViaHttp1(
        '',
        '',
        boundedTimeout(PROXY_DIRECT_TIMEOUT_MS),
      );
      keepPreferredResponse(axiosRes);
    } catch (err) {
      lastError = err;
    }
    if (
      !isKnownH2Host &&
      remainingBudgetMs() > 1800 &&
      (!response ||
        response.status === 426 ||
        response.status === 427 ||
        response.status === 428 ||
        isProxyChallengeOrBlocked(response))
    ) {
      try {
        const h2Fallback = await fetchProxyViaHttp2(
          url,
          method,
          outgoingHeaders,
          bodyBuffer,
          redirect,
          8,
          '',
          boundedTimeout(PROXY_DIRECT_TIMEOUT_MS),
        );
        keepPreferredResponse(h2Fallback);
      } catch (err) {
        lastError = err;
      }
    }
  }

  const isCfMitigatedChallenge = (resp: any): boolean => {
    if (!resp) return false;
    const cfMit = String(resp.headers?.['cf-mitigated'] || '').toLowerCase();
    if (cfMit.includes('challenge')) return true;
    const buf = Buffer.isBuffer(resp.data)
      ? resp.data
      : Buffer.from(resp.data || []);
    const preview = buf.slice(0, 2048).toString('utf8');
    return (
      preview.includes('<title>Just a moment...</title>') ||
      preview.includes('cf-chl-widget') ||
      preview.includes('_cf_chl_opt')
    );
  };

  if (
    isProxyChallengeOrBlocked(response) &&
    !isCfMitigatedChallenge(response) &&
    remainingBudgetMs() > 2600
  ) {
    const dohWaitMs = Math.min(2000, Math.max(700, remainingBudgetMs() - 1800));
    const altIps = await resolveAlternateEdgeIps(
      initialUrlObj.hostname,
      dohWaitMs,
    );
    for (const ip of altIps.slice(0, 2)) {
      if (remainingBudgetMs() < 1600) break;
      let candidate: any;
      try {
        candidate = await fetchProxyViaHttp1(
          ip,
          '',
          boundedTimeout(PROXY_ALT_TIMEOUT_MS),
        );
      } catch (err) {
        lastError = err;
        candidate = undefined;
      }
      if (
        remainingBudgetMs() > 1600 &&
        (!candidate ||
          candidate.status === 426 ||
          candidate.status === 427 ||
          candidate.status === 428)
      ) {
        try {
          const h2Candidate = await fetchProxyViaHttp2(
            url,
            method,
            outgoingHeaders,
            bodyBuffer,
            redirect,
            8,
            ip,
            boundedTimeout(PROXY_ALT_TIMEOUT_MS),
          );
          if (!candidate || !isProxyChallengeOrBlocked(h2Candidate)) {
            candidate = h2Candidate;
          }
        } catch (err) {
          lastError = err;
        }
      }
      keepPreferredResponse(candidate);
      if (candidate && !isProxyChallengeOrBlocked(candidate)) {
        workingEdgeIpCache.set(targetHostLower, {at: Date.now(), ip});
        break;
      }
    }
  }

  if (
    isProxyChallengeOrBlocked(response) &&
    ENV_STREAM_PROXY_URL &&
    remainingBudgetMs() > 2000
  ) {
    try {
      const envProxyCandidate = await fetchProxyViaHttp1(
        '',
        ENV_STREAM_PROXY_URL,
        boundedTimeout(PROXY_TUNNEL_TIMEOUT_MS),
      );
      keepPreferredResponse(envProxyCandidate);
    } catch (err) {
      lastError = err;
    }
  }

  const shouldTryPublicRelay =
    method === 'GET' &&
    isProxyChallengeOrBlocked(response) &&
    remainingBudgetMs() > 1500;

  if (shouldTryPublicRelay) {
    const relayTimeoutMs = Math.min(2400, Math.max(1000, remainingBudgetMs()));
    try {
      const relayPayload = await Promise.any([
        (async () => {
          const aoRes = await nativeGetWithRedirects(
            `https://api.allorigins.win/get?url=${encodeURIComponent(url)}`,
            {timeoutMs: relayTimeoutMs},
          );
          const aoJson =
            aoRes.status === 200
              ? JSON.parse(aoRes.data.toString('utf8'))
              : null;
          const contents = aoJson?.contents;
          const httpCode = Number(aoJson?.status?.http_code || 0);
          if (
            aoRes.status === 200 &&
            typeof contents === 'string' &&
            contents.length > 0 &&
            httpCode >= 200 &&
            httpCode < 400 &&
            !contents.includes('<title>Just a moment...</title>') &&
            !contents.includes('Attention Required! | Cloudflare')
          ) {
            return {
              status: httpCode,
              statusText: 'OK',
              url: aoJson?.status?.url || url,
              headers: {
                'content-type':
                  aoJson?.status?.content_type || 'text/html; charset=utf-8',
              },
              bodyBase64: Buffer.from(contents, 'utf8').toString('base64'),
            };
          }
          throw new Error(`AllOrigins HTTP ${httpCode || aoRes.status}`);
        })(),
        (async () => {
          const ctRes = await nativeGetWithRedirects(
            `https://api.codetabs.com/v1/proxy?quest=${encodeURIComponent(url)}`,
            {timeoutMs: relayTimeoutMs},
          );
          if (ctRes.status >= 200 && ctRes.status < 400 && ctRes.data) {
            const buf = ctRes.data;
            const preview = buf.slice(0, 1024).toString('utf8');
            if (
              !preview.includes('<title>Just a moment...</title>') &&
              !preview.includes('Attention Required! | Cloudflare')
            ) {
              return {
                status: ctRes.status,
                statusText: 'OK',
                url,
                headers: {
                  'content-type':
                    String(ctRes.headers['content-type'] || '') ||
                    'text/html; charset=utf-8',
                },
                bodyBase64: buf.toString('base64'),
              };
            }
          }
          throw new Error(`CodeTabs HTTP ${ctRes.status}`);
        })(),
      ]);
      console.info(
        `[Proxy] ${method} ${logTarget} -> relay ${relayPayload.status} (${Date.now() - PROXY_START}ms)`,
      );
      return relayPayload;
    } catch {
      // Return upstream response or throw lastError below
    }
  }

  if (!response) {
    throw (
      lastError ||
      new Error(`Upstream request timed out or failed for ${logTarget}`)
    );
  }

  const responseHeaders: Record<string, string> = {};
  for (const [key, val] of Object.entries(response.headers)) {
    if (val === undefined) continue;
    if (key.toLowerCase() === 'set-cookie') {
      responseHeaders['set-cookie'] = Array.isArray(val)
        ? val.join('\n')
        : String(val);
    } else if (Array.isArray(val)) {
      responseHeaders[key.toLowerCase()] = val.join(', ');
    } else {
      responseHeaders[key.toLowerCase()] = String(val);
    }
  }

  const finalUrl =
    response.finalUrl ||
    response.request?.res?.responseUrl ||
    response.config?.url ||
    url;
  const rawBuffer = Buffer.isBuffer(response.data)
    ? response.data
    : Buffer.from(response.data || []);

  const elapsedMs = Date.now() - PROXY_START;
  if (elapsedMs > 2500 || Number(response.status || 0) >= 400) {
    console.info(
      `[Proxy] ${method} ${logTarget} -> ${response.status} (${elapsedMs}ms)`,
    );
  }

  return {
    status: response.status,
    statusText: response.statusText || '',
    url: finalUrl,
    headers: responseHeaders,
    bodyBase64: rawBuffer.toString('base64'),
  };
}

const h2StreamSessionPool = new Map<
  string,
  {client: http2.ClientHttp2Session; lastUsedAt: number}
>();
const H2_SESSION_TTL_MS = 45_000;
const MAX_H2_SESSIONS = 48;

function getOrCreateH2StreamSession(
  origin: string,
  targetHost: string,
  overrideIp: string,
): {client: http2.ClientHttp2Session; isPooled: boolean} {
  const key = `${origin}|${overrideIp}`;
  const now = Date.now();
  const cached = h2StreamSessionPool.get(key);
  if (
    cached &&
    now - cached.lastUsedAt < H2_SESSION_TTL_MS &&
    !cached.client.closed &&
    !cached.client.destroyed
  ) {
    cached.lastUsedAt = now;
    return {client: cached.client, isPooled: true};
  }
  if (cached) {
    h2StreamSessionPool.delete(key);
    try {
      cached.client.close();
    } catch {}
  }

  const connectOpts: any = {
    rejectUnauthorized: false,
    ...(overrideIp
      ? {lookup: createHostScopedLookup(targetHost, overrideIp)}
      : {}),
  };
  const client = http2.connect(origin, connectOpts);

  const evict = () => {
    const cur = h2StreamSessionPool.get(key);
    if (cur && cur.client === client) {
      h2StreamSessionPool.delete(key);
    }
  };
  client.once('close', evict);
  client.once('goaway', evict);
  client.once('error', evict);
  client.setTimeout(H2_SESSION_TTL_MS, () => {
    evict();
    try {
      client.close();
    } catch {}
  });

  if (h2StreamSessionPool.size >= MAX_H2_SESSIONS) {
    const oldestKey = h2StreamSessionPool.keys().next().value;
    if (oldestKey) {
      const oldest = h2StreamSessionPool.get(oldestKey);
      h2StreamSessionPool.delete(oldestKey);
      try {
        oldest?.client.close();
      } catch {}
    }
  }
  h2StreamSessionPool.set(key, {client, lastUsedAt: now});
  return {client, isPooled: true};
}

export function openHttp2Stream(
  targetUrl: string,
  outgoingHeaders: Record<string, string>,
  method = 'GET',
  redirectsLeft = 5,
  overrideIp = '',
): Promise<any> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let client: http2.ClientHttp2Session | undefined;
    let h2Req: http2.ClientHttp2Stream | undefined;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        try {
          h2Req?.destroy();
        } catch {}
        reject(new Error('HTTP/2 stream timeout'));
      }
    }, 15000);

    try {
      const parsed = assertSafePublicHttpUrl(targetUrl);
      const pooled = getOrCreateH2StreamSession(
        parsed.origin,
        parsed.hostname,
        overrideIp,
      );
      client = pooled.client;

      const onClientError = (err: Error) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(err);
        }
      };
      client.once('error', onClientError);

      const h2Headers: Record<string, string> = {
        ':method': method === 'HEAD' ? 'HEAD' : 'GET',
        ':scheme': parsed.protocol.replace(':', ''),
        ':authority': parsed.host,
        ':path': parsed.pathname + parsed.search,
      };

      for (const [k, v] of Object.entries(outgoingHeaders)) {
        const lower = k.toLowerCase();
        if (
          lower === 'host' ||
          lower === 'connection' ||
          lower === 'keep-alive' ||
          lower === 'transfer-encoding' ||
          lower === 'upgrade' ||
          lower === 'http2-settings' ||
          lower === 'accept-encoding'
        ) {
          continue;
        }
        h2Headers[lower] = String(v);
      }
      h2Headers['accept-encoding'] = 'identity';

      h2Req = client.request(h2Headers);

      h2Req.on('response', respHeaders => {
        client?.removeListener('error', onClientError);
        if (settled) return;
        const statusCode = Number(respHeaders[':status'] || 200);
        if (respHeaders['set-cookie']) {
          storeStreamCookies(targetUrl, [respHeaders['set-cookie']]);
        }

        if (
          statusCode >= 300 &&
          statusCode < 400 &&
          respHeaders['location'] &&
          redirectsLeft > 0
        ) {
          settled = true;
          clearTimeout(timer);
          try {
            h2Req?.destroy();
          } catch {}
          const redirectUrl = assertSafePublicHttpUrl(
            new URL(String(respHeaders['location']), targetUrl).toString(),
          ).toString();
          const mergedHeaders = {...outgoingHeaders};
          if (respHeaders['set-cookie']) {
            const cookieKey =
              Object.keys(mergedHeaders).find(
                k => k.toLowerCase() === 'cookie',
              ) || 'Cookie';
            mergedHeaders[cookieKey] = mergeCookiesFromSetCookie(
              mergedHeaders[cookieKey],
              respHeaders['set-cookie'],
            );
          }
          openHttp2Stream(
            redirectUrl,
            mergedHeaders,
            method,
            redirectsLeft - 1,
            overrideIp,
          )
            .then(resolve)
            .catch(reject);
          return;
        }

        settled = true;
        clearTimeout(timer);

        const normalizedHeaders: Record<string, string> = {};
        for (const [hk, hv] of Object.entries(respHeaders)) {
          if (hk.startsWith(':') || hv === undefined) continue;
          if (hk.toLowerCase() === 'set-cookie') continue;
          normalizedHeaders[hk.toLowerCase()] = Array.isArray(hv)
            ? hv.join(', ')
            : String(hv);
        }

        resolve({
          protocol: 'h2',
          status: statusCode,
          headers: normalizedHeaders,
          finalUrl: targetUrl,
          stream: h2Req,
          destroy: () => {
            try {
              h2Req?.destroy();
            } catch {}
          },
        });
      });

      h2Req.on('error', err => {
        client?.removeListener('error', onClientError);
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(err);
        }
      });
    } catch (err) {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(err);
      }
    }
  });
}

export async function openHttp1Stream(
  targetUrl: string,
  outgoingHeaders: Record<string, string>,
  method = 'GET',
  overrideIp = '',
  proxyUrl = '',
) {
  let currentUrl = targetUrl;
  const currentHeaders: Record<string, string> = {
    ...outgoingHeaders,
    'Accept-Encoding': 'identity',
  };
  const maxHops = 8;

  for (let hop = 0; hop <= maxHops; hop++) {
    const parsed = assertSafePublicHttpUrl(currentUrl);
    const agent = proxyUrl
      ? await getSocksAgent(proxyUrl)
      : parsed.protocol === 'https:'
        ? createIpScopedHttpsAgent(parsed.hostname, overrideIp)
        : createIpScopedHttpAgent(parsed.hostname, overrideIp);
    const upstream = await nativeHttpRequestStream({
      url: currentUrl,
      method: method === 'HEAD' ? 'HEAD' : 'GET',
      headers: currentHeaders,
      timeoutMs: 15000,
      agent,
    });

    if (upstream.headers?.['set-cookie']) {
      storeStreamCookies(currentUrl, [upstream.headers['set-cookie']]);
    }

    if (
      upstream.status >= 300 &&
      upstream.status < 400 &&
      upstream.headers?.location &&
      hop < maxHops
    ) {
      try {
        upstream.stream.destroy();
      } catch {}
      if (upstream.headers['set-cookie']) {
        const cookieKey =
          Object.keys(currentHeaders).find(
            k => k.toLowerCase() === 'cookie',
          ) || 'Cookie';
        currentHeaders[cookieKey] = mergeCookiesFromSetCookie(
          currentHeaders[cookieKey],
          upstream.headers['set-cookie'],
        );
      }
      const loc = Array.isArray(upstream.headers.location)
        ? upstream.headers.location[0]
        : upstream.headers.location;
      currentUrl = assertSafePublicHttpUrl(
        new URL(String(loc), currentUrl).toString(),
      ).toString();
      continue;
    }

    const normalizedHeaders: Record<string, string> = {};
    for (const [hk, hv] of Object.entries(upstream.headers || {})) {
      if (hv === undefined) continue;
      if (hk.toLowerCase() === 'set-cookie') continue;
      normalizedHeaders[hk.toLowerCase()] = Array.isArray(hv)
        ? hv.join(', ')
        : String(hv);
    }

    return {
      protocol: 'h1',
      status: upstream.status,
      headers: normalizedHeaders,
      finalUrl: currentUrl,
      stream: upstream.stream,
      destroy: () => {
        try {
          if (upstream.stream && typeof upstream.stream.destroy === 'function') {
            upstream.stream.destroy();
          }
        } catch {}
      },
    };
  }
  throw new Error('Too many redirects');
}

function isRetryableStreamStatus(status: number, isH2Cdn: boolean): boolean {
  if (status === 426 || status === 427 || status === 428) return true;
  if (isH2Cdn && (status === 403 || status === 429)) return true;
  return false;
}

export async function openStreamWithBypass(
  targetUrl: string,
  outgoingHeaders: Record<string, string>,
  method: string,
  maxAltIpAttempts = 6,
) {
  const parsed = assertSafePublicHttpUrl(targetUrl);
  const hostLower = parsed.hostname.toLowerCase();
  const isH2Cdn = isKnownH2OrCdnHost(targetUrl);
  const cachedIpEntry = workingEdgeIpCache.get(hostLower);
  const cachedIp =
    cachedIpEntry && Date.now() - cachedIpEntry.at < EDGE_CACHE_TTL_MS
      ? cachedIpEntry.ip
      : '';

  let lastResult: any = null;
  const tryCandidate = async (proto: 'h1' | 'h2', overrideIp: string) => {
    try {
      const resObj =
        proto === 'h2'
          ? await openHttp2Stream(targetUrl, outgoingHeaders, method, 5, overrideIp)
          : await openHttp1Stream(targetUrl, outgoingHeaders, method, overrideIp);
      if (resObj.status >= 200 && resObj.status < 400) {
        if (overrideIp) {
          workingEdgeIpCache.set(hostLower, {at: Date.now(), ip: overrideIp});
        }
        return resObj;
      }
      if (lastResult) lastResult.destroy();
      lastResult = resObj;
      return null;
    } catch {
      return null;
    }
  };

  if (cachedIp) {
    const hit =
      (await tryCandidate('h1', cachedIp)) ||
      (await tryCandidate('h2', cachedIp));
    if (hit) return hit;
    workingEdgeIpCache.delete(hostLower);
  }

  if (isH2Cdn) {
    const h2Hit = await tryCandidate('h2', '');
    if (h2Hit) return h2Hit;
    const h1Hit = await tryCandidate('h1', '');
    if (h1Hit) return h1Hit;
  } else {
    const h1Hit = await tryCandidate('h1', '');
    if (h1Hit) return h1Hit;
    const h1CfChallenge = String(lastResult?.headers?.['cf-mitigated'] || '')
      .toLowerCase()
      .includes('challenge');
    if (
      !h1CfChallenge &&
      (!lastResult ||
        lastResult.status === 403 ||
        lastResult.status === 426 ||
        lastResult.status === 428)
    ) {
      const h2Hit = await tryCandidate('h2', '');
      if (h2Hit) return h2Hit;
    }
  }

  if (!lastResult || isRetryableStreamStatus(lastResult.status, isH2Cdn)) {
    const altIps = await resolveAlternateEdgeIps(parsed.hostname);
    for (const ip of altIps.slice(0, maxAltIpAttempts)) {
      const h1Alt = await tryCandidate('h1', ip);
      if (h1Alt) return h1Alt;
      const h2Alt = await tryCandidate('h2', ip);
      if (h2Alt) return h2Alt;
    }
  }

  if (
    ENV_STREAM_PROXY_URL &&
    (!lastResult ||
      lastResult.status === 403 ||
      lastResult.status === 429 ||
      lastResult.status === 503 ||
      isRetryableStreamStatus(lastResult.status, isH2Cdn))
  ) {
    try {
      const resObj = await openHttp1Stream(
        targetUrl,
        outgoingHeaders,
        method,
        '',
        ENV_STREAM_PROXY_URL,
      );
      if (resObj.status >= 200 && resObj.status < 400) {
        return resObj;
      }
      if (lastResult) lastResult.destroy();
      lastResult = resObj;
    } catch {
      // Ignore optional proxy failure
    }
  }

  return lastResult;
}

async function readStreamPreviewText(
  stream: NodeJS.ReadableStream,
  maxBytes = 4096,
): Promise<string> {
  const previewChunks: Buffer[] = [];
  let totalBytes = 0;
  try {
    for await (const chunk of stream) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      previewChunks.push(buf);
      totalBytes += buf.length;
      if (totalBytes >= maxBytes) break;
    }
  } catch {
    // Ignore preview read errors
  }
  return Buffer.concat(previewChunks).slice(0, maxBytes).toString('utf8');
}

function peekFirstStreamChunk(
  stream: NodeJS.ReadableStream,
  destroyOriginal: () => void,
): Promise<{
  firstChunk: Buffer | null;
  ended: boolean;
  wrapStream: () => NodeJS.ReadableStream;
}> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let streamEndedAfterFirstChunk = false;
    let streamErrorAfterFirstChunk: Error | null = null;
    let wrappedPt: PassThrough | null = null;

    const onLateEnd = () => {
      streamEndedAfterFirstChunk = true;
      if (wrappedPt && !wrappedPt.writableEnded) {
        wrappedPt.end();
      }
    };
    const onLateError = (err: Error) => {
      streamErrorAfterFirstChunk = err;
      if (wrappedPt && !wrappedPt.destroyed) {
        wrappedPt.destroy(err);
      }
    };

    const onData = (chunk: Buffer | Uint8Array | string) => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      (stream as any).pause?.();
      stream.once('end', onLateEnd);
      stream.once('error', onLateError);
      const firstBuf = Buffer.isBuffer(chunk)
        ? chunk
        : Buffer.from(chunk as any);
      resolve({
        firstChunk: firstBuf,
        ended: false,
        wrapStream: () => {
          const pt = new PassThrough();
          wrappedPt = pt;
          pt.write(firstBuf);
          if (streamErrorAfterFirstChunk) {
            pt.destroy(streamErrorAfterFirstChunk);
            return pt;
          }
          if (streamEndedAfterFirstChunk) {
            pt.end();
            return pt;
          }
          stream.removeListener('end', onLateEnd);
          stream.removeListener('error', onLateError);
          stream.on('error', err => pt.destroy(err));
          stream.pipe(pt);
          return pt;
        },
      });
    };
    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      resolve({
        firstChunk: null,
        ended: true,
        wrapStream: () => {
          const pt = new PassThrough();
          pt.end();
          return pt;
        },
      });
    };
    const onError = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      destroyOriginal();
      reject(err);
    };
    const cleanupListeners = () => {
      stream.removeListener('data', onData);
      stream.removeListener('end', onEnd);
      stream.removeListener('error', onError);
    };
    stream.on('data', onData);
    stream.on('end', onEnd);
    stream.on('error', onError);
  });
}

export type StreamProxyOutcome =
  | {
      kind: 'buffered';
      status: number;
      headers: Record<string, string>;
      body: Buffer | string;
    }
  | {
      kind: 'stream';
      status: number;
      headers: Record<string, string>;
      stream: NodeJS.ReadableStream;
      destroy: () => void;
    };

export async function prepareStreamProxyResponse(params: {
  targetUrl: string;
  encodedHeaders: string;
  isDownload: boolean;
  rangeHeader?: string;
  method: string;
  proxyOrigin: string;
  maxAltIpAttempts?: number;
}): Promise<StreamProxyOutcome> {
  const {
    targetUrl,
    encodedHeaders,
    isDownload,
    rangeHeader,
    method,
    proxyOrigin,
    maxAltIpAttempts = 6,
  } = params;

  assertSafePublicHttpUrl(targetUrl);

  const customHeaders = parseEncodedHeaders(encodedHeaders);
  const outgoingHeaders: Record<string, string> = {
    'User-Agent': DEFAULT_USER_AGENT,
    Accept: '*/*',
    'Accept-Language': 'en-US,en;q=0.9',
  };

  for (const [k, v] of Object.entries(customHeaders)) {
    const lower = k.toLowerCase();
    if (
      lower === 'host' ||
      lower === 'connection' ||
      lower === 'content-length' ||
      lower === 'accept-encoding'
    ) {
      continue;
    }
    setHeaderCaseInsensitive(outgoingHeaders, k, v);
  }

  const jarCookie = getStreamCookiesForUrl(targetUrl);
  if (jarCookie) {
    const existingCookieKey = Object.keys(outgoingHeaders).find(
      k => k.toLowerCase() === 'cookie',
    );
    const mergedCookie = mergeCookieStrings(
      existingCookieKey ? outgoingHeaders[existingCookieKey] : '',
      jarCookie,
    );
    if (mergedCookie) {
      setHeaderCaseInsensitive(outgoingHeaders, 'Cookie', mergedCookie);
    }
  }

  if (rangeHeader) {
    setHeaderCaseInsensitive(outgoingHeaders, 'Range', rangeHeader);
  }

  const normalizedMethod = method === 'HEAD' ? 'HEAD' : 'GET';
  const upstream = await openStreamWithBypass(
    targetUrl,
    outgoingHeaders,
    normalizedMethod,
    maxAltIpAttempts,
  );

  if (!upstream) {
    return {
      kind: 'buffered',
      status: 502,
      headers: {'Content-Type': 'text/plain; charset=utf-8'},
      body: 'Failed to connect to upstream media server',
    };
  }

  const finalUrl = upstream.finalUrl || targetUrl;
  const contentType = String(
    upstream.headers['content-type'] || '',
  ).toLowerCase();
  const cfMitigated = String(
    upstream.headers['cf-mitigated'] || '',
  ).toLowerCase();

  const lowerFinalPath = finalUrl.split('?')[0].toLowerCase();
  const lowerTargetPath = targetUrl.split('?')[0].toLowerCase();

  const isM3u8 =
    contentType.includes('mpegurl') ||
    contentType.includes('x-mpegurl') ||
    lowerFinalPath.endsWith('.m3u8') ||
    lowerTargetPath.endsWith('.m3u8');

  const isMpd =
    contentType.includes('dash+xml') ||
    lowerFinalPath.endsWith('.mpd') ||
    lowerTargetPath.endsWith('.mpd');

  const isTextSub =
    lowerFinalPath.endsWith('.vtt') ||
    lowerFinalPath.endsWith('.srt') ||
    lowerTargetPath.endsWith('.vtt') ||
    lowerTargetPath.endsWith('.srt') ||
    contentType.includes('subrip') ||
    contentType.includes('text/vtt');

  if (
    upstream.status === 403 ||
    upstream.status === 426 ||
    upstream.status === 429 ||
    upstream.status === 503
  ) {
    const cfFromHeader = cfMitigated.includes('challenge');
    const previewText =
      !cfFromHeader && normalizedMethod !== 'HEAD'
        ? await readStreamPreviewText(upstream.stream, 4096)
        : '';
    upstream.destroy();

    const blockKind = detectHtmlOrCloudflareBlock(
      previewText,
      contentType,
      cfMitigated,
    );
    if (blockKind === 'cloudflare-challenge') {
      return {
        kind: 'buffered',
        status: upstream.status,
        headers: {
          'Content-Type': 'text/plain; charset=utf-8',
          'X-Proxy-Blocked-Reason': 'cloudflare-challenge',
        },
        body: `Cloudflare verification challenge (HTTP ${upstream.status}) blocked the proxy server IP. Try switching server or opening in Vega Android / external player.`,
      };
    }
    if (upstream.status === 426) {
      return {
        kind: 'buffered',
        status: 426,
        headers: {
          'Content-Type': 'text/plain; charset=utf-8',
          'X-Proxy-Blocked-Reason': 'upstream-block',
        },
        body: 'Upstream media CDN rejected the proxy server request (HTTP 426). Try switching server or opening in Vega Android / external player.',
      };
    }
    return {
      kind: 'buffered',
      status: upstream.status,
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        ...(upstream.status === 403
          ? {'X-Proxy-Blocked-Reason': 'upstream-block'}
          : {}),
      },
      body: `Upstream returned HTTP ${upstream.status} (${contentType || 'error response'})`,
    };
  }

  if (
    upstream.status >= 200 &&
    upstream.status < 300 &&
    !isDownload &&
    !isM3u8 &&
    !isMpd &&
    !isTextSub &&
    contentType.includes('text/html')
  ) {
    const previewText =
      normalizedMethod !== 'HEAD'
        ? await readStreamPreviewText(upstream.stream, 4096)
        : '';
    upstream.destroy();
    const blockKind = detectHtmlOrCloudflareBlock(
      previewText,
      contentType,
      cfMitigated,
    );
    if (blockKind === 'cloudflare-challenge') {
      return {
        kind: 'buffered',
        status: 403,
        headers: {
          'Content-Type': 'text/plain; charset=utf-8',
          'X-Proxy-Blocked-Reason': 'cloudflare-challenge',
        },
        body: 'Cloudflare verification challenge blocked the proxy server IP. Try switching server or opening in Vega Android / external player.',
      };
    }
    return {
      kind: 'buffered',
      status: 415,
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        'X-Proxy-Blocked-Reason': 'html-response',
      },
      body: 'Upstream returned an HTML webpage instead of a media stream',
    };
  }

  if (
    isM3u8 &&
    upstream.status >= 200 &&
    upstream.status < 300 &&
    normalizedMethod !== 'HEAD'
  ) {
    const chunks: Buffer[] = [];
    for await (const chunk of upstream.stream) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    upstream.destroy();
    const rawBuffer = Buffer.concat(chunks);
    const rawText = rawBuffer.toString('utf8');
    if (rawText.trimStart().startsWith('#EXTM3U')) {
      const rewritten = rewriteM3u8Playlist(
        rawText,
        finalUrl,
        encodedHeaders,
        proxyOrigin,
      );
      return {
        kind: 'buffered',
        status: upstream.status,
        headers: {
          'Content-Type': 'application/vnd.apple.mpegurl',
          'Cache-Control': 'no-cache',
        },
        body: rewritten,
      };
    }
    const blockKind = detectHtmlOrCloudflareBlock(
      rawText.slice(0, 4096),
      contentType,
      cfMitigated,
    );
    if (blockKind === 'cloudflare-challenge') {
      return {
        kind: 'buffered',
        status: 403,
        headers: {
          'Content-Type': 'text/plain; charset=utf-8',
          'X-Proxy-Blocked-Reason': 'cloudflare-challenge',
        },
        body: 'Cloudflare verification challenge blocked the HLS playlist request on the proxy server IP.',
      };
    }
    if (blockKind === 'html-page') {
      return {
        kind: 'buffered',
        status: 415,
        headers: {
          'Content-Type': 'text/plain; charset=utf-8',
          'X-Proxy-Blocked-Reason': 'html-response',
        },
        body: 'Upstream returned an HTML webpage instead of an HLS (.m3u8) playlist',
      };
    }
    const headers: Record<string, string> = {};
    if (upstream.headers['content-type']) {
      headers['Content-Type'] = String(upstream.headers['content-type']);
    }
    return {
      kind: 'buffered',
      status: upstream.status,
      headers,
      body: rawBuffer,
    };
  }

  if (
    isMpd &&
    upstream.status >= 200 &&
    upstream.status < 300 &&
    normalizedMethod !== 'HEAD'
  ) {
    const chunks: Buffer[] = [];
    for await (const chunk of upstream.stream) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    upstream.destroy();
    const rawBuffer = Buffer.concat(chunks);
    const rawText = rawBuffer.toString('utf8');
    if (/<MPD[\s>]/i.test(rawText)) {
      const rewritten = rewriteMpdManifest(rawText, finalUrl);
      return {
        kind: 'buffered',
        status: upstream.status,
        headers: {
          'Content-Type': 'application/dash+xml',
          'Cache-Control': 'no-cache',
        },
        body: rewritten,
      };
    }
    const blockKind = detectHtmlOrCloudflareBlock(
      rawText.slice(0, 4096),
      contentType,
      cfMitigated,
    );
    if (blockKind === 'cloudflare-challenge') {
      return {
        kind: 'buffered',
        status: 403,
        headers: {
          'Content-Type': 'text/plain; charset=utf-8',
          'X-Proxy-Blocked-Reason': 'cloudflare-challenge',
        },
        body: 'Cloudflare verification challenge blocked the DASH manifest request on the proxy server IP.',
      };
    }
    if (blockKind === 'html-page') {
      return {
        kind: 'buffered',
        status: 415,
        headers: {
          'Content-Type': 'text/plain; charset=utf-8',
          'X-Proxy-Blocked-Reason': 'html-response',
        },
        body: 'Upstream returned an HTML webpage instead of a DASH (.mpd) manifest',
      };
    }
    return {
      kind: 'buffered',
      status: upstream.status,
      headers: {'Content-Type': 'application/dash+xml'},
      body: rawBuffer,
    };
  }

  const outHeaders: Record<string, string> = {};
  const upstreamEncoding = String(
    upstream.headers['content-encoding'] || '',
  )
    .trim()
    .toLowerCase();
  if (upstreamEncoding && upstreamEncoding !== 'identity') {
    outHeaders['content-encoding'] = upstreamEncoding;
  }

  const forwardHeaders = [
    'content-length',
    'content-range',
    'accept-ranges',
    'cache-control',
    'last-modified',
    'etag',
  ];
  for (const h of forwardHeaders) {
    const val = upstream.headers[h];
    if (val !== undefined) {
      outHeaders[h] = String(val);
    }
  }

  if (isDownload) {
    outHeaders['Content-Type'] = String(
      upstream.headers['content-type'] || 'application/octet-stream',
    );
  } else if (isMpd) {
    outHeaders['Content-Type'] = 'application/dash+xml';
  } else if (
    lowerFinalPath.endsWith('.vtt') ||
    lowerTargetPath.endsWith('.vtt') ||
    contentType.includes('text/vtt')
  ) {
    outHeaders['Content-Type'] = 'text/vtt; charset=utf-8';
  } else if (
    lowerFinalPath.endsWith('.srt') ||
    lowerTargetPath.endsWith('.srt') ||
    contentType.includes('subrip')
  ) {
    outHeaders['Content-Type'] = 'text/plain; charset=utf-8';
  } else if (
    !contentType ||
    contentType.includes('octet-stream') ||
    contentType.includes('matroska') ||
    contentType.includes('mkv')
  ) {
    outHeaders['Content-Type'] = 'video/mp4';
  } else if (upstream.headers['content-type']) {
    outHeaders['Content-Type'] = String(upstream.headers['content-type']);
  }

  const requestedRangeMatch = /^bytes=(\d+)-(\d*)/i.exec(
    String(rangeHeader || '').trim(),
  );
  const requestedRangeStart = requestedRangeMatch
    ? Number(requestedRangeMatch[1])
    : 0;
  const requestedNonZeroRange =
    Boolean(requestedRangeMatch) && requestedRangeStart > 0;
  const upstreamIgnoredRange =
    requestedNonZeroRange &&
    upstream.status === 200 &&
    !upstream.headers['content-range'];

  if (upstreamIgnoredRange) {
    outHeaders['accept-ranges'] = 'none';
    outHeaders['X-Proxy-Range-Ignored'] = '1';
  } else if (upstream.status === 206) {
    if (!outHeaders['accept-ranges']) {
      outHeaders['Accept-Ranges'] = 'bytes';
    }
  } else if (!outHeaders['accept-ranges'] && upstream.headers['content-range']) {
    outHeaders['Accept-Ranges'] = 'bytes';
  }

  if (normalizedMethod === 'HEAD') {
    upstream.destroy();
    return {
      kind: 'buffered',
      status: upstream.status,
      headers: outHeaders,
      body: Buffer.alloc(0),
    };
  }

  const isConfirmedBinarySegment =
    !isM3u8 &&
    !isMpd &&
    !isTextSub &&
    !cfMitigated.includes('challenge') &&
    (contentType.includes('video/mp2t') ||
      contentType.includes('video/iso.segment') ||
      contentType.includes('audio/mp4') ||
      contentType.includes('audio/aac') ||
      ((lowerFinalPath.endsWith('.ts') ||
        lowerFinalPath.endsWith('.m4s') ||
        lowerFinalPath.endsWith('.m4f') ||
        lowerFinalPath.endsWith('.cmfv') ||
        lowerFinalPath.endsWith('.cmfa') ||
        lowerTargetPath.endsWith('.ts') ||
        lowerTargetPath.endsWith('.m4s')) &&
        !contentType.includes('text/') &&
        !contentType.includes('html') &&
        !contentType.includes('json') &&
        !contentType.includes('zip')));

  // Peek first chunk on ambiguous/container 2xx streams so HTML challenge pages or ZIP archives never reach the player;
  // confirmed HLS/DASH binary segments stream zero-copy directly to avoid per-segment PassThrough latency.
  if (
    !isDownload &&
    !isConfirmedBinarySegment &&
    upstream.status >= 200 &&
    upstream.status < 300
  ) {
    const peeked = await peekFirstStreamChunk(upstream.stream, upstream.destroy);
    if (peeked.firstChunk && peeked.firstChunk.length > 0) {
      const sampleText = peeked.firstChunk.slice(0, 2048).toString('utf8');
      const blockKind = detectHtmlOrCloudflareBlock(
        sampleText,
        contentType,
        cfMitigated,
      );
      if (blockKind === 'cloudflare-challenge') {
        upstream.destroy();
        return {
          kind: 'buffered',
          status: 403,
          headers: {
            'Content-Type': 'text/plain; charset=utf-8',
            'X-Proxy-Blocked-Reason': 'cloudflare-challenge',
          },
          body: 'Cloudflare verification challenge blocked the proxy server IP while loading media.',
        };
      }
      if (blockKind === 'html-page') {
        upstream.destroy();
        return {
          kind: 'buffered',
          status: 415,
          headers: {
            'Content-Type': 'text/plain; charset=utf-8',
            'X-Proxy-Blocked-Reason': 'html-response',
          },
          body: 'Upstream returned an HTML webpage instead of a media stream',
        };
      }
      if (
        !isTextSub &&
        peeked.firstChunk.length >= 4 &&
        peeked.firstChunk[0] === 0x50 &&
        peeked.firstChunk[1] === 0x4b &&
        (peeked.firstChunk[2] === 0x03 || peeked.firstChunk[2] === 0x05) &&
        (peeked.firstChunk[3] === 0x04 || peeked.firstChunk[3] === 0x06)
      ) {
        upstream.destroy();
        return {
          kind: 'buffered',
          status: 415,
          headers: {
            'Content-Type': 'text/plain; charset=utf-8',
            'X-Proxy-Blocked-Reason': 'zip-archive',
          },
          body: 'Upstream returned a compressed ZIP archive instead of a direct video stream',
        };
      }
    }
    const wrapped = peeked.wrapStream();
    return {
      kind: 'stream',
      status: upstream.status,
      headers: outHeaders,
      stream: wrapped,
      destroy: () => {
        try {
          (wrapped as any).destroy?.();
        } catch {}
        upstream.destroy();
      },
    };
  }

  return {
    kind: 'stream',
    status: upstream.status,
    headers: outHeaders,
    stream: upstream.stream,
    destroy: upstream.destroy,
  };
}
