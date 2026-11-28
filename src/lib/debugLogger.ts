const SENSITIVE_PARAM_PATTERN =
  /^(token|access_token|auth|authorization|apikey|api_key|key|secret|password|pat|session|cookie|sig|signature)$/i;

export function sanitizeUrlForLog(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    const sanitizedParams = new URLSearchParams();
    parsed.searchParams.forEach((value, key) => {
      if (SENSITIVE_PARAM_PATTERN.test(key)) {
        sanitizedParams.set(key, '***');
      } else {
        sanitizedParams.set(
          key,
          value.length > 60 ? `${value.slice(0, 57)}...` : value,
        );
      }
    });
    const qs = sanitizedParams.toString();
    return `${parsed.origin}${parsed.pathname}${qs ? `?${qs}` : ''}`;
  } catch {
    return String(rawUrl || '').slice(0, 120);
  }
}

export function debugLogStart(
  scope: string,
  target: string,
  meta?: Record<string, string | number | boolean | undefined>,
): number {
  const startedAt =
    typeof performance !== 'undefined' ? performance.now() : Date.now();
  const suffix = meta
    ? ' ' +
      Object.entries(meta)
        .filter(([, v]) => v !== undefined)
        .map(([k, v]) => `${k}=${v}`)
        .join(' ')
    : '';
  console.debug(`[VegaDebug] START ${scope} ${target}${suffix}`);
  return startedAt;
}

export function debugLogSuccess(
  scope: string,
  target: string,
  startedAt: number,
  meta?: Record<string, string | number | boolean | undefined>,
): void {
  const now =
    typeof performance !== 'undefined' ? performance.now() : Date.now();
  const durationMs = Math.max(0, Math.round(now - startedAt));
  const suffix = meta
    ? ' ' +
      Object.entries(meta)
        .filter(([, v]) => v !== undefined)
        .map(([k, v]) => `${k}=${v}`)
        .join(' ')
    : '';
  console.info(
    `[VegaDebug] OK ${scope} (${durationMs}ms) ${target}${suffix}`,
  );
}

export function debugLogFailure(
  scope: string,
  target: string,
  startedAt: number,
  error: unknown,
  meta?: Record<string, string | number | boolean | undefined>,
): void {
  const now =
    typeof performance !== 'undefined' ? performance.now() : Date.now();
  const durationMs = Math.max(0, Math.round(now - startedAt));
  const message =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : 'Unknown error';
  const suffix = meta
    ? ' ' +
      Object.entries(meta)
        .filter(([, v]) => v !== undefined)
        .map(([k, v]) => `${k}=${v}`)
        .join(' ')
    : '';
  console.error(
    `[VegaDebug] FAIL ${scope} (${durationMs}ms) ${target}${suffix} -> ${message}`,
  );
}
