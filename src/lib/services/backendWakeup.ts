import {
  isStaticOrGitHubPagesHost,
  normalizeRemoteBackendUrl,
  settingsStorage,
} from '../storage/SettingsStorage';
import {
  BackendConnectionStatus,
  useBackendStatusStore,
} from '../zustand/backendStatusStore';

const MAX_WAKE_ATTEMPTS = 8;
const MAX_NETWORK_RETRIES = 3;
const WAKE_POLL_DELAYS_MS = [5000, 6000, 7000, 8000, 9000, 10000, 10000];
const NETWORK_RETRY_DELAYS_MS = [2500, 4500];
const HEALTH_REQUEST_TIMEOUT_MS = 6500;

interface BackendTarget {
  isStaticHost: boolean;
  endpoint: string;
  isSameOrigin: boolean;
  configured: boolean;
}

export function getResolvedBackendTarget(): BackendTarget {
  const isStaticHost = isStaticOrGitHubPagesHost();
  const rawRemote = settingsStorage.getRemoteBackendUrl();
  const remoteUrl = normalizeRemoteBackendUrl(rawRemote, !isStaticHost);

  if (remoteUrl) {
    return {
      isStaticHost,
      endpoint: remoteUrl,
      isSameOrigin: false,
      configured: true,
    };
  }

  if (isStaticHost) {
    return {
      isStaticHost: true,
      endpoint: '',
      isSameOrigin: false,
      configured: false,
    };
  }

  return {
    isStaticHost: false,
    endpoint: '',
    isSameOrigin: true,
    configured: true,
  };
}

function parseSnapDeployInfo(
  endpoint: string,
): {subdomain: string; wakeOrigin: string} | null {
  if (!endpoint) return null;
  try {
    const parsed = new URL(endpoint);
    const host = parsed.hostname.toLowerCase();
    const match = host.match(
      /^([a-z0-9-]+)\.containers\.(snapdeploy\.app|snapdeploy\.dev|somdip\.dev)$/i,
    );
    if (!match) return null;
    const subdomain = match[1];
    const isDev =
      host.includes('containers.somdip.dev') ||
      host.includes('containers-dev.snapdeploy.app');
    const wakeOrigin = `https://${isDev ? 'containers.somdip.dev' : 'snapdeploy.dev'}`;
    return {subdomain, wakeOrigin};
  } catch {
    return null;
  }
}

async function triggerSnapDeployWakeIfNeeded(
  endpoint: string,
  signal?: AbortSignal,
): Promise<boolean> {
  const info = parseSnapDeployInfo(endpoint);
  if (!info) return false;
  try {
    const res = await fetch(
      `${info.wakeOrigin}/api/public/wake/${encodeURIComponent(info.subdomain)}`,
      {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        signal,
      },
    );
    return res.ok;
  } catch {
    return false;
  }
}

function delayWithAbort(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise(resolve => {
    const timer = globalThis.setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    const onAbort = () => {
      globalThis.clearTimeout(timer);
      resolve(false);
    };
    signal?.addEventListener('abort', onAbort, {once: true});
  });
}

let activeWakeController: AbortController | null = null;
let activeWakePromise: Promise<boolean> | null = null;
let activeWakeEndpoint = '';

export interface HealthProbeOutcome {
  ok: boolean;
  status: number;
  wakingContainer: boolean;
  suspended: boolean;
  ffmpegAvailable: boolean;
  ffprobeAvailable: boolean;
  service: string;
  runtime: string;
  error?: string;
}

async function probeHealthOnce(
  endpoint: string,
  signal?: AbortSignal,
): Promise<HealthProbeOutcome> {
  const healthUrl = `${endpoint}/api/health`;
  const controller = new AbortController();
  const onParentAbort = () => controller.abort();
  signal?.addEventListener('abort', onParentAbort, {once: true});
  const timer = globalThis.setTimeout(
    () => controller.abort(),
    HEALTH_REQUEST_TIMEOUT_MS,
  );

  try {
    const res = await fetch(healthUrl, {
      method: 'GET',
      cache: 'no-store',
      signal: controller.signal,
    });
    const contentType = (res.headers.get('content-type') || '').toLowerCase();
    const rawText = await res.text().catch(() => '');

    if (res.ok && contentType.includes('application/json')) {
      try {
        const data = JSON.parse(rawText);
        if (data && data.ok === true) {
          return {
            ok: true,
            status: res.status,
            wakingContainer: false,
            suspended: false,
            ffmpegAvailable: data.ffmpegAvailable !== false,
            ffprobeAvailable: data.ffprobeAvailable !== false,
            service: String(data.service || ''),
            runtime: String(data.runtime || ''),
          };
        }
      } catch {
        // Fall through to invalid response error
      }
    }

    const lowerText = rawText.toLowerCase();
    const wakingContainer =
      res.status === 503 ||
      lowerText.includes('waking up your container') ||
      lowerText.includes('container is starting up');
    const suspended = res.status === 503 && /suspend/i.test(rawText);

    return {
      ok: false,
      status: res.status,
      wakingContainer,
      suspended,
      ffmpegAvailable: false,
      ffprobeAvailable: false,
      service: '',
      runtime: '',
      error: wakingContainer
        ? 'Backend container is waking up (HTTP 503)'
        : `Backend health check returned HTTP ${res.status}`,
    };
  } catch (err: any) {
    const isAbort = err?.name === 'AbortError';
    return {
      ok: false,
      status: 0,
      wakingContainer: false,
      suspended: false,
      ffmpegAvailable: false,
      ffprobeAvailable: false,
      service: '',
      runtime: '',
      error: isAbort
        ? 'Backend health check timed out'
        : err?.message || 'Backend network error',
    };
  } finally {
    globalThis.clearTimeout(timer);
    signal?.removeEventListener('abort', onParentAbort);
  }
}

export function syncBackendHealthOk(
  endpoint: string,
  info?: {
    ffmpegAvailable?: boolean;
    ffprobeAvailable?: boolean;
    service?: string;
    runtime?: string;
  },
): void {
  const target = getResolvedBackendTarget();
  const normalized = endpoint || target.endpoint;
  useBackendStatusStore.getState().setBackendState({
    status: 'connected',
    endpoint: normalized,
    isSameOrigin: !normalized && target.isSameOrigin,
    ffmpegAvailable: info?.ffmpegAvailable ?? true,
    ffprobeAvailable: info?.ffprobeAvailable ?? true,
    service: info?.service || 'vega-web-server',
    runtime: info?.runtime || '',
    lastError: null,
    lastCheckedAt: Date.now(),
  });
}

export function syncBackendUnavailable(
  endpoint: string,
  errorMessage: string,
  status: BackendConnectionStatus = 'unavailable',
): void {
  const target = getResolvedBackendTarget();
  useBackendStatusStore.getState().setBackendState({
    status,
    endpoint: endpoint || target.endpoint,
    isSameOrigin: !(endpoint || target.endpoint) && target.isSameOrigin,
    ffmpegAvailable: false,
    ffprobeAvailable: false,
    lastError: errorMessage,
    lastCheckedAt: Date.now(),
  });
}

async function runBoundedWakeSequence(forceRestart: boolean): Promise<boolean> {
  const target = getResolvedBackendTarget();
  const store = useBackendStatusStore.getState();

  if (!target.configured) {
    store.setBackendState({
      status: 'unavailable',
      endpoint: '',
      isSameOrigin: false,
      attempt: 0,
      maxAttempts: 0,
      ffmpegAvailable: false,
      ffprobeAvailable: false,
      lastError: 'No remote backend configured for this static host.',
      lastCheckedAt: Date.now(),
    });
    return false;
  }

  if (
    !forceRestart &&
    activeWakePromise &&
    activeWakeEndpoint === target.endpoint
  ) {
    return activeWakePromise;
  }

  if (activeWakeController) {
    activeWakeController.abort();
    activeWakeController = null;
  }

  const controller = new AbortController();
  activeWakeController = controller;
  activeWakeEndpoint = target.endpoint;

  const task = (async (): Promise<boolean> => {
    let wakeSignalSent = false;
    let wakeConfirmedBySnapDeploy = false;
    let maxAttempts = MAX_NETWORK_RETRIES;
    const isSnapDeploy = Boolean(parseSnapDeployInfo(target.endpoint));

    useBackendStatusStore.getState().setBackendState({
      status: 'connecting',
      endpoint: target.endpoint,
      isSameOrigin: target.isSameOrigin,
      attempt: 1,
      maxAttempts,
      lastError: null,
    });

    for (let attempt = 1; attempt <= MAX_WAKE_ATTEMPTS; attempt++) {
      if (controller.signal.aborted) return false;

      const outcome = await probeHealthOnce(target.endpoint, controller.signal);
      if (controller.signal.aborted) return false;

      if (outcome.ok) {
        syncBackendHealthOk(target.endpoint, outcome);
        useBackendStatusStore.getState().setBackendState({
          attempt,
          maxAttempts: attempt,
        });
        return true;
      }

      const shouldAttemptSnapDeployWake =
        isSnapDeploy &&
        !wakeSignalSent &&
        (outcome.wakingContainer ||
          outcome.status === 502 ||
          outcome.status === 504 ||
          outcome.status === 0);

      if (shouldAttemptSnapDeployWake) {
        wakeSignalSent = true;
        useBackendStatusStore.getState().setBackendState({
          status: outcome.wakingContainer ? 'waking' : 'connecting',
          endpoint: target.endpoint,
          isSameOrigin: target.isSameOrigin,
          attempt,
          maxAttempts,
          lastError: outcome.error || null,
          lastCheckedAt: Date.now(),
        });
        wakeConfirmedBySnapDeploy = await triggerSnapDeployWakeIfNeeded(
          target.endpoint,
          controller.signal,
        );
      }

      const isWaking = outcome.wakingContainer || wakeConfirmedBySnapDeploy;
      if (isWaking && maxAttempts < MAX_WAKE_ATTEMPTS) {
        maxAttempts = MAX_WAKE_ATTEMPTS;
      }

      const cap = isWaking ? MAX_WAKE_ATTEMPTS : MAX_NETWORK_RETRIES;

      if (attempt >= cap) {
        syncBackendUnavailable(
          target.endpoint,
          outcome.error || 'Backend server did not respond in time.',
          'unavailable',
        );
        useBackendStatusStore.getState().setBackendState({
          attempt,
          maxAttempts: cap,
        });
        return false;
      }

      const delays = isWaking ? WAKE_POLL_DELAYS_MS : NETWORK_RETRY_DELAYS_MS;
      const waitMs = delays[Math.min(attempt - 1, delays.length - 1)];

      useBackendStatusStore.getState().setBackendState({
        status: isWaking ? 'waking' : 'connecting',
        endpoint: target.endpoint,
        isSameOrigin: target.isSameOrigin,
        attempt: attempt + 1,
        maxAttempts: cap,
        lastError: outcome.error || null,
        lastCheckedAt: Date.now(),
      });

      const okToContinue = await delayWithAbort(waitMs, controller.signal);
      if (!okToContinue) return false;
    }

    return false;
  })().finally(() => {
    if (activeWakeController === controller) {
      activeWakeController = null;
      activeWakePromise = null;
    }
  });

  activeWakePromise = task;
  return task;
}

export function wakeBackendOnStartup(): Promise<boolean> {
  const current = useBackendStatusStore.getState();
  const target = getResolvedBackendTarget();
  if (
    current.status === 'connected' &&
    current.endpoint === target.endpoint &&
    current.lastCheckedAt &&
    Date.now() - current.lastCheckedAt < 30000
  ) {
    return Promise.resolve(true);
  }
  return runBoundedWakeSequence(false);
}

export function retryBackendConnection(): Promise<boolean> {
  return runBoundedWakeSequence(true);
}

export async function ensureBackendAwakeForFeature(
  waitBudgetMs = 15000,
): Promise<boolean> {
  const current = useBackendStatusStore.getState();
  const target = getResolvedBackendTarget();
  if (!target.configured) return false;
  if (current.status === 'connected' && current.endpoint === target.endpoint) {
    return true;
  }

  const wakePromise =
    activeWakePromise && activeWakeEndpoint === target.endpoint
      ? activeWakePromise
      : current.status === 'unavailable'
        ? runBoundedWakeSequence(true)
        : wakeBackendOnStartup();

  if (waitBudgetMs <= 0) {
    return false;
  }

  return await Promise.race([
    wakePromise,
    new Promise<boolean>(resolve =>
      globalThis.setTimeout(() => resolve(false), waitBudgetMs),
    ),
  ]);
}

export function notifyBackendWakingDetected(
  endpoint: string,
  isWakingPage: boolean,
): void {
  const state = useBackendStatusStore.getState();
  if (
    state.status === 'waking' ||
    state.status === 'connecting' ||
    activeWakePromise
  ) {
    return;
  }
  if (isWakingPage) {
    // Trigger one bounded wake-up cycle if we hit a sleeping 503 mid-session
    void runBoundedWakeSequence(false);
  } else if (state.status !== 'unavailable') {
    syncBackendUnavailable(
      endpoint,
      'Remote backend returned an error or was unreachable.',
      'unavailable',
    );
  }
}

export function isRemoteBackendBlockedOrSleeping(): boolean {
  const target = getResolvedBackendTarget();
  if (!target.isStaticHost) return false;
  const status = useBackendStatusStore.getState().status;
  return status === 'waking' || status === 'unavailable';
}
