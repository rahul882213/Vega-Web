import {
  buildCorsHeaders,
  computeCryptoDigest,
  executeApiProxy,
  fetchModflixBaseUrls,
  prepareStreamProxyResponse,
} from '../../server/proxyCore';

function normalizeApiRoute(pathname: string): string {
  let clean = pathname || '/';
  if (clean.startsWith('/.netlify/functions/api')) {
    clean = clean.slice('/.netlify/functions/api'.length) || '/';
  } else if (clean.startsWith('/api')) {
    clean = clean.slice('/api'.length) || '/';
  }
  if (!clean.startsWith('/')) {
    clean = `/${clean}`;
  }
  if (clean.length > 1 && clean.endsWith('/')) {
    clean = clean.slice(0, -1);
  }
  return clean;
}

function getProxyOriginFromRequest(req: Request, urlObj: URL): string {
  const proto =
    (req.headers.get('x-forwarded-proto') || urlObj.protocol.replace(':', '') || 'https')
      .split(',')[0]
      .trim();
  const host = (
    req.headers.get('x-forwarded-host') ||
    req.headers.get('host') ||
    urlObj.host ||
    ''
  ).trim();
  return host ? `${proto}://${host}` : urlObj.origin;
}

function nodeStreamToWebReadable(
  nodeStream: NodeJS.ReadableStream,
  destroyStream: () => void,
): ReadableStream<Uint8Array> {
  let cleanedUp = false;
  const cleanup = () => {
    if (!cleanedUp) {
      cleanedUp = true;
      try {
        destroyStream();
      } catch {
        // Ignore cleanup errors
      }
    }
  };

  return new ReadableStream<Uint8Array>({
    start(controller) {
      nodeStream.on('data', (chunk: Buffer | Uint8Array | string) => {
        try {
          const bytes =
            typeof chunk === 'string'
              ? Buffer.from(chunk)
              : chunk instanceof Uint8Array
                ? chunk
                : Buffer.from(chunk);
          controller.enqueue(bytes);
        } catch {
          cleanup();
        }
      });

      nodeStream.on('end', () => {
        cleanup();
        try {
          controller.close();
        } catch {
          // Stream already closed
        }
      });

      nodeStream.on('error', err => {
        cleanup();
        try {
          controller.error(err);
        } catch {
          // Stream already errored
        }
      });
    },
    cancel() {
      cleanup();
    },
  });
}

function jsonResponse(
  data: unknown,
  status = 200,
  corsHeaders: Record<string, string>,
): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...corsHeaders,
    },
  });
}

export default async function handler(req: Request): Promise<Response> {
  const urlObj = new URL(req.url);
  const route = normalizeApiRoute(urlObj.pathname);
  const corsHeaders = buildCorsHeaders(
    req.headers.get('origin'),
    req.headers.get('access-control-request-headers'),
  );

  if (req.method === 'OPTIONS') {
    return new Response(null, {status: 204, headers: corsHeaders});
  }

  // Health check
  if (route === '/health') {
    return jsonResponse(
      {
        ok: true,
        status: 'healthy',
        service: 'vega-web-netlify',
        runtime: 'netlify-functions',
        ffmpegAvailable: false,
        ffprobeAvailable: false,
        transcodeSupported: false,
        uptime: Math.floor(process.uptime()),
        timestamp: new Date().toISOString(),
      },
      200,
      corsHeaders,
    );
  }

  // Provider & API HTTP Proxy
  if (route === '/proxy' || route === '/edge-proxy') {
    let targetUrlForLog = 'missing-url';
    let methodForLog = req.method || 'GET';
    const startedAt = Date.now();
    try {
      let bodyJson: Record<string, any> = {};
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        const rawBody = await req.text();
        if (rawBody && rawBody.trim()) {
          try {
            bodyJson = JSON.parse(rawBody);
          } catch {
            return jsonResponse(
              {error: 'Invalid JSON request body'},
              400,
              corsHeaders,
            );
          }
        }
      }

      const isQueryMode =
        req.method === 'GET' ||
        req.method === 'HEAD' ||
        (!bodyJson?.url && urlObj.searchParams.has('url'));

      let parsedQueryHeaders: Record<string, string> = {};
      const queryHeadersRaw = urlObj.searchParams.get('headers');
      if (isQueryMode && queryHeadersRaw && queryHeadersRaw.trim()) {
        try {
          parsedQueryHeaders = JSON.parse(queryHeadersRaw);
        } catch {
          parsedQueryHeaders = {};
        }
      }

      const targetUrl = isQueryMode
        ? urlObj.searchParams.get('url') || ''
        : String(bodyJson.url || '');
      const method = isQueryMode
        ? urlObj.searchParams.get('method') ||
          (req.method === 'HEAD' ? 'HEAD' : 'GET')
        : String(bodyJson.method || 'GET');
      const headers = isQueryMode
        ? parsedQueryHeaders
        : bodyJson.headers && typeof bodyJson.headers === 'object'
          ? bodyJson.headers
          : {};
      const bodyBase64 = isQueryMode
        ? urlObj.searchParams.get('bodyBase64') || undefined
        : bodyJson.bodyBase64;
      const redirect = isQueryMode
        ? urlObj.searchParams.get('redirect') === 'manual'
          ? 'manual'
          : 'follow'
        : bodyJson.redirect === 'manual'
          ? 'manual'
          : 'follow';

      methodForLog = method;
      if (targetUrl) {
        try {
          const parsedLog = new URL(targetUrl);
          targetUrlForLog = `${parsedLog.origin}${parsedLog.pathname}`;
        } catch {
          targetUrlForLog = 'invalid-url';
        }
      }

      if (!targetUrl || !/^https?:\/\//i.test(targetUrl.trim())) {
        return jsonResponse(
          {
            error:
              'Missing or invalid url (must start with http:// or https://)',
          },
          400,
          corsHeaders,
        );
      }

      const payload = await executeApiProxy(
        {
          url: targetUrl,
          method,
          headers,
          bodyBase64,
          redirect,
        },
        {overallBudgetMs: 8200},
      );

      return jsonResponse(payload, 200, corsHeaders);
    } catch (error: any) {
      const msg = error?.message || 'Proxy request failed';
      const isValidationError =
        msg.includes('Missing or invalid url') ||
        msg.includes('Malformed target URL') ||
        msg.includes('Unsupported URL protocol') ||
        msg.includes('Target host is not permitted');
      const isTimeoutError = /timeout|timed out/i.test(msg);
      console.warn(
        `[NetlifyProxy] FAIL ${String(methodForLog).toUpperCase()} ${targetUrlForLog} (${Date.now() - startedAt}ms) -> ${msg}`,
      );
      return jsonResponse(
        {error: msg},
        isValidationError ? 400 : isTimeoutError ? 504 : 502,
        corsHeaders,
      );
    }
  }

  // Dynamic Provider Base URL Resolution
  if (route === '/base-url') {
    try {
      const providerValue = (urlObj.searchParams.get('provider') || '').trim();
      const map = await fetchModflixBaseUrls();
      if (!providerValue) {
        return jsonResponse(map, 200, corsHeaders);
      }
      const entry =
        map[providerValue] ||
        Object.entries(map).find(
          ([k]) => k.toLowerCase() === providerValue.toLowerCase(),
        )?.[1];
      return jsonResponse(
        {
          provider: providerValue,
          url: entry?.url || '',
          name: entry?.name || providerValue,
        },
        200,
        corsHeaders,
      );
    } catch (error: any) {
      return jsonResponse(
        {error: error?.message || 'Failed to resolve base URL'},
        500,
        corsHeaders,
      );
    }
  }

  // Hash Digest Utility
  if (route === '/crypto/digest') {
    if (req.method !== 'POST') {
      return jsonResponse({error: 'Method not allowed'}, 405, corsHeaders);
    }
    try {
      const body = await req.json();
      const {
        algorithm = 'SHA-256',
        data = '',
        encoding = 'hex',
      } = body || {};
      const digest = computeCryptoDigest(algorithm, data, encoding);
      return jsonResponse({digest}, 200, corsHeaders);
    } catch (err: any) {
      return jsonResponse(
        {error: err?.message || 'Crypto digest failed'},
        400,
        corsHeaders,
      );
    }
  }

  // Media, Subtitle, DASH, and HLS Stream Proxy
  if (route === '/stream-proxy') {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return new Response('Method not allowed', {
        status: 405,
        headers: corsHeaders,
      });
    }
    try {
      const targetUrl = (urlObj.searchParams.get('url') || '').trim();
      const encodedHeaders = (urlObj.searchParams.get('headers') || '').trim();
      const isDownload = urlObj.searchParams.get('download') === '1';

      if (!targetUrl) {
        return new Response('Missing url query parameter', {
          status: 400,
          headers: corsHeaders,
        });
      }

      const outcome = await prepareStreamProxyResponse({
        targetUrl,
        encodedHeaders,
        isDownload,
        rangeHeader: req.headers.get('range') || undefined,
        method: req.method,
        proxyOrigin: getProxyOriginFromRequest(req, urlObj),
        maxAltIpAttempts: 3,
      });

      const mergedHeaders: Record<string, string> = {
        ...corsHeaders,
        ...outcome.headers,
      };

      if (outcome.kind === 'buffered') {
        const bodyInit: BodyInit = Buffer.isBuffer(outcome.body)
          ? new Uint8Array(outcome.body)
          : outcome.body;
        return new Response(bodyInit, {
          status: outcome.status,
          headers: mergedHeaders,
        });
      }

      const webStream = nodeStreamToWebReadable(
        outcome.stream,
        outcome.destroy,
      );
      return new Response(webStream, {
        status: outcome.status,
        headers: mergedHeaders,
      });
    } catch (err: any) {
      const msg = err?.message || 'Stream proxy error';
      const isValidationError =
        msg.includes('Missing or invalid url') ||
        msg.includes('Malformed target URL') ||
        msg.includes('Unsupported URL protocol') ||
        msg.includes('Target host is not permitted');
      return new Response(msg, {
        status: isValidationError ? 400 : 502,
        headers: corsHeaders,
      });
    }
  }

  // Graceful Serverless Fallback for FFprobe/FFmpeg Endpoints
  if (route === '/probe-stream') {
    const targetUrl = (urlObj.searchParams.get('url') || '').trim();
    if (!targetUrl) {
      return jsonResponse({error: 'Missing url parameter'}, 400, corsHeaders);
    }
    return jsonResponse(
      {
        duration: 0,
        formatName: '',
        videoCodec: '',
        width: 0,
        height: 0,
        audioTracks: [],
        subtitleTracks: [],
        ffmpegAvailable: false,
        ffprobeAvailable: false,
        transcodeSupported: false,
        serverless: true,
        error:
          'FFprobe is unavailable in Netlify Functions; using direct/HLS/DASH browser playback.',
      },
      200,
      corsHeaders,
    );
  }

  if (route === '/resolve-keyframe') {
    const targetSec = Math.max(
      0,
      parseFloat(urlObj.searchParams.get('start') || '0') || 0,
    );
    return jsonResponse(
      {keyframeSec: targetSec, serverless: true},
      200,
      corsHeaders,
    );
  }

  if (route === '/subtitle-extract' || route === '/transcode-stream') {
    return jsonResponse(
      {
        error:
          'FFmpeg server-side transcoding and embedded subtitle extraction are not supported on Netlify serverless functions due to binary size and execution timeout limits.',
        ffmpegAvailable: false,
        serverless: true,
      },
      501,
      corsHeaders,
    );
  }

  return jsonResponse(
    {error: `API route not found: ${req.method} ${urlObj.pathname}`},
    404,
    corsHeaders,
  );
}
