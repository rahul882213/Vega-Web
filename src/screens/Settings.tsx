import React, {useRef, useState} from 'react';
import {
  Layers,
  Palette,
  Sliders,
  PlayCircle,
  Subtitles,
  Info,
  Trash2,
  Download,
  Upload,
  ChevronRight,
  Film,
  RotateCcw,
  GitBranch,
  ExternalLink,
  Loader2,
  Check,
  Server,
} from 'lucide-react';
import {useM3Colors} from '../theme/M3PaletteContext';
import {useVegaNavigation} from '../NavigationContext';
import useContentStore from '../lib/zustand/contentStore';
import useWatchListStore from '../lib/zustand/watchListStore';
import useContinueWatchingStore from '../lib/zustand/continueWatchingStore';
import {
  cacheStorage,
  cacheStorageService,
  clearAllMMKVStorage,
  mainStorage,
  extensionStorage,
  settingsStorage,
  getEffectiveApiBaseUrl,
  getDefaultRemoteBackendUrl,
  isDisallowedRemoteBackendHost,
  isStaticOrGitHubPagesHost,
  normalizeRemoteBackendUrl,
} from '../lib/storage';
import {showAppDialog} from '../lib/zustand/appDialogStore';
import {resetRemoteBackendDiagnosticState} from '../lib/sandbox/sandboxRuntime';
import {
  useBackendStatusStore,
  getBackendStatusLabel,
} from '../lib/zustand/backendStatusStore';
import {
  retryBackendConnection,
  syncBackendHealthOk,
  notifyBackendWakingDetected,
} from '../lib/services/backendWakeup';

export const Settings: React.FC = () => {
  const colors = useM3Colors();
  const {navigate} = useVegaNavigation();
  const {provider, setProvider, installedProviders} = useContentStore();
  const {watchList} = useWatchListStore();
  const {items: continueWatchingItems} = useContinueWatchingStore();
  const backendStatus = useBackendStatusStore(state => state.status);
  const backendAttempt = useBackendStatusStore(state => state.attempt);
  const backendMaxAttempts = useBackendStatusStore(state => state.maxAttempts);
  const backupInputRef = useRef<HTMLInputElement>(null);

  const [githubOwner, setGithubOwner] = useState('rahul882213');
  const [githubRepo, setGithubRepo] = useState('Vega-Web');
  const [githubToken, setGithubToken] = useState('');
  const [githubPushing, setGithubPushing] = useState(false);
  const [pushedRepoUrl, setPushedRepoUrl] = useState<string | null>(null);
  const [pushedCommitInfo, setPushedCommitInfo] = useState<{
    commitSha: string;
    commitUrl: string;
    noNewMainChanges?: boolean;
  } | null>(null);

  const [remoteBackendUrl, setRemoteBackendUrlState] = useState(() =>
    settingsStorage.getRemoteBackendUrl(),
  );
  const [testingBackend, setTestingBackend] = useState(false);

  const clearCachedBaseUrls = async () => {
    try {
      const keys = await cacheStorage.getKeys();
      for (const k of keys) {
        if (k.startsWith('CacheBaseUrl:')) {
          cacheStorage.delete(k);
        }
      }
    } catch {
      // Ignore cache cleanup errors
    }
  };

  const getDisallowedUrlReason = (rawInput: string): string | null => {
    if (!rawInput) return null;
    try {
      const parsed = new URL(rawInput);
      if (isDisallowedRemoteBackendHost(parsed.hostname)) {
        return `Obsolete or static-site host (${parsed.hostname}) cannot be used as a Vega backend. Use https://vega-web-5c365.containers.snapdeploy.app.`;
      }
    } catch {
      // Fall through to standard URL validation
    }
    return null;
  };

  const readApiResponseSafely = async <T = any>(
    res: Response,
  ): Promise<{
    status: number;
    ok: boolean;
    contentType: string;
    isHtml: boolean;
    htmlTitle: string;
    rawText: string;
    data: T | null;
  }> => {
    const contentType = (res.headers.get('content-type') || '').toLowerCase();
    const rawText = await res.text().catch(() => '');
    const trimmed = rawText.trim();
    const isHtml =
      contentType.includes('text/html') ||
      /^\s*<(?:!doctype\s+html|html)\b/i.test(trimmed);
    const titleMatch = isHtml
      ? /<title[^>]*>([^<]+)<\/title>/i.exec(rawText)
      : null;
    const htmlTitle = titleMatch ? titleMatch[1].trim() : '';

    let data: T | null = null;
    if (
      !isHtml &&
      trimmed &&
      (contentType.includes('application/json') ||
        contentType.includes('+json') ||
        trimmed.startsWith('{') ||
        trimmed.startsWith('['))
    ) {
      try {
        data = JSON.parse(trimmed) as T;
      } catch {
        data = null;
      }
    }

    return {
      status: res.status,
      ok: res.ok,
      contentType,
      isHtml,
      htmlTitle,
      rawText,
      data,
    };
  };

  const handleTestBackend = async () => {
    if (testingBackend) return;
    setTestingBackend(true);
    const rawTrimmed = remoteBackendUrl.trim();
    const disallowedReason = getDisallowedUrlReason(rawTrimmed);
    if (disallowedReason) {
      setTestingBackend(false);
      showAppDialog({
        title: 'Unsupported Backend URL',
        message: disallowedReason,
        variant: 'warning',
      });
      return;
    }
    const allowLocal = !isStaticOrGitHubPagesHost();
    if (rawTrimmed && !normalizeRemoteBackendUrl(rawTrimmed, allowLocal)) {
      setTestingBackend(false);
      showAppDialog({
        title: 'Invalid Backend URL',
        message: allowLocal
          ? 'Please enter a valid http:// or https:// backend URL (for example, https://vega-web-5c365.containers.snapdeploy.app).'
          : 'Please enter a valid public https:// backend URL (localhost cannot be used on static hosts).',
        variant: 'warning',
      });
      return;
    }

    const baseTarget =
      normalizeRemoteBackendUrl(rawTrimmed, allowLocal) ||
      getEffectiveApiBaseUrl();
    if (isStaticOrGitHubPagesHost() && !baseTarget) {
      setTestingBackend(false);
      showAppDialog({
        title: 'No Remote Backend Configured',
        message:
          'Deploy Vega-Web on SnapDeploy (https://vega-web-5c365.containers.snapdeploy.app) and paste your https:// backend URL here before testing.',
        variant: 'warning',
      });
      return;
    }
    const healthUrl = baseTarget ? `${baseTarget}/api/health` : '/api/health';
    const proxyCheckUrl = baseTarget ? `${baseTarget}/api/proxy` : '/api/proxy';

    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 7000);
    try {
      const started = performance.now();
      const res = await fetch(healthUrl, {
        method: 'GET',
        signal: controller.signal,
      });
      const elapsed = Math.round(performance.now() - started);
      const parsedHealth = await readApiResponseSafely<{
        runtime?: string;
        ffmpegAvailable?: boolean;
        error?: string;
      }>(res);
      if (!parsedHealth.ok) {
        const isWakingHtml =
          parsedHealth.status === 503 ||
          parsedHealth.htmlTitle.toLowerCase().includes('waking up');
        if (isWakingHtml) {
          notifyBackendWakingDetected(baseTarget, true);
        }
        const detail =
          parsedHealth.status === 503
            ? 'Remote backend container is currently waking up (HTTP 503). Automatic wake-up has been triggered in the background.'
            : parsedHealth.isHtml
              ? `Backend returned HTML (${parsedHealth.htmlTitle || `HTTP ${parsedHealth.status}`}) instead of JSON.`
              : parsedHealth.data?.error || `Backend returned HTTP ${parsedHealth.status}.`;
        showAppDialog({
          title: isWakingHtml ? 'Backend Waking Up' : 'Backend Unavailable',
          message: detail,
          variant: 'warning',
        });
        return;
      }
      if (parsedHealth.isHtml || !parsedHealth.data) {
        showAppDialog({
          title: 'Backend Health Invalid',
          message: `${healthUrl} returned ${parsedHealth.isHtml ? 'HTML' : 'non-JSON'} instead of backend JSON.`,
          variant: 'warning',
        });
        return;
      }
      const healthData = parsedHealth.data;

      const proxyCheckRes = await fetch(proxyCheckUrl, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({}),
        signal: controller.signal,
      });
      const proxyContentType = (
        proxyCheckRes.headers.get('content-type') || ''
      ).toLowerCase();
      if (
        proxyCheckRes.status === 405 ||
        proxyCheckRes.status === 404 ||
        !proxyContentType.includes('application/json')
      ) {
        showAppDialog({
          title: 'Proxy Endpoint Error',
          message: `Health succeeded, but POST ${proxyCheckUrl} returned HTTP ${proxyCheckRes.status}. Verify the Vega-Web backend is deployed at this URL.`,
          variant: 'error',
        });
        return;
      }

      resetRemoteBackendDiagnosticState();
      syncBackendHealthOk(baseTarget, {
        ffmpegAvailable: healthData?.ffmpegAvailable !== false,
        ffprobeAvailable: (healthData as any)?.ffprobeAvailable !== false,
        service: (healthData as any)?.service,
        runtime: healthData?.runtime,
      });
      const runtimeLabel = healthData?.runtime || 'server';
      const ffmpegLabel = healthData?.ffmpegAvailable ? 'FFmpeg ready' : 'Direct/HLS/DASH mode';
      showAppDialog({
        title: 'Backend Healthy',
        message: `${baseTarget || 'Same-origin /api'} passed /api/health (${runtimeLabel}, ${ffmpegLabel}) and POST /api/proxy in ${elapsed}ms.`,
        variant: 'success',
      });
    } catch (err) {
      showAppDialog({
        title: 'Backend Unreachable',
        message:
          err instanceof Error && err.name === 'AbortError'
            ? 'Health check timed out after 7 seconds.'
            : err instanceof Error
              ? err.message
              : 'Could not reach backend server.',
        variant: 'error',
      });
    } finally {
      window.clearTimeout(timer);
      setTestingBackend(false);
    }
  };

  const handlePushToGithub = async () => {
    if (!githubToken.trim()) {
      showAppDialog({
        title: 'GitHub Token Required',
        message:
          'Please paste a GitHub Personal Access Token (with "repo" and "workflow" scopes) to push updates to https://github.com/rahul882213/Vega-Web.',
        variant: 'warning',
      });
      return;
    }

    setGithubPushing(true);
    setPushedRepoUrl(null);
    setPushedCommitInfo(null);
    try {
      const apiPrefix = getEffectiveApiBaseUrl();
      const pushEndpoint = isStaticOrGitHubPagesHost()
        ? `${apiPrefix}/api/github/push`
        : '/api/github/push';
      const validatedProdBackend = normalizeRemoteBackendUrl(
        remoteBackendUrl.trim() || settingsStorage.getRemoteBackendUrl(),
        false,
      );
      const res = await fetch(pushEndpoint, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({
          token: githubToken.trim(),
          owner: githubOwner.trim() || 'rahul882213',
          repoName: githubRepo.trim() || 'Vega-Web',
          remoteBackendUrl: validatedProdBackend,
        }),
      });
      const parsed = await readApiResponseSafely<{
        success?: boolean;
        needsReconnect?: boolean;
        error?: string;
        repoUrl?: string;
        commitSha?: string;
        commitUrl?: string;
        noNewMainChanges?: boolean;
        filesPushed?: number;
        skippedWorkflowFiles?: string[];
        pagesEnabled?: boolean;
        pagesUrl?: string;
        pagesError?: string;
      }>(res);

      if (parsed.isHtml) {
        const htmlSummary = parsed.htmlTitle
          ? ` (${parsed.htmlTitle})`
          : '';
        throw new Error(
          `Server returned an HTML page instead of JSON (HTTP ${parsed.status}${htmlSummary}) from ${pushEndpoint}. This usually means a gateway/proxy error, a static host returned its HTML fallback, or your workspace session expired—reload the workspace preview and try again.`,
        );
      }

      const data = parsed.data;
      if (parsed.status === 404 && !data?.needsReconnect) {
        const msg404 =
          data?.error ||
          'GitHub source push is only available when running the Vega-Web Express workspace server.';
        if (String(msg404).includes('API route not found')) {
          throw new Error(
            'GitHub source push requires running the Vega-Web workspace server (`npm run dev`), as static/serverless hosts do not contain the workspace source files.',
          );
        }
        throw new Error(msg404);
      }

      if (!data) {
        const snippet = parsed.rawText.trim().slice(0, 180);
        throw new Error(
          `Server returned non-JSON response (HTTP ${parsed.status}, ${parsed.contentType || 'unknown content type'})${snippet ? `: ${snippet}` : '.'}`,
        );
      }

      if (!parsed.ok || !data.success) {
        if (parsed.status === 429) {
          throw new Error(
            data.error ||
              'GitHub API rate limit reached (HTTP 429). Please wait a few minutes and try again.',
          );
        }
        if (data.needsReconnect || parsed.status === 401 || parsed.status === 403) {
          showAppDialog({
            title: 'Reconnect GitHub Token Required',
            message:
              data.error ||
              'Your GitHub token is invalid or lacks permissions ("repo" + "workflow" scopes). Click "Get Token" in Settings to generate a new token and try again.',
            variant: 'warning',
          });
          return;
        }
        throw new Error(
          data.error || `Failed to push updates to GitHub (HTTP ${parsed.status})`,
        );
      }

      if (!data.commitSha || !data.commitUrl) {
        throw new Error(
          'GitHub did not return a confirmed commit SHA. Please verify your repository and try again.',
        );
      }
      setPushedRepoUrl(data.repoUrl || `https://github.com/${githubOwner.trim() || 'rahul882213'}/${githubRepo.trim() || 'Vega-Web'}`);
      setPushedCommitInfo({
        commitSha: data.commitSha,
        commitUrl: data.commitUrl,
        noNewMainChanges: Boolean(data.noNewMainChanges),
      });
      const mainSummary = data.noNewMainChanges
        ? `main is already up to date at commit ${data.commitSha.slice(0, 7)} (${data.commitUrl}).`
        : `Pushed ${data.filesPushed || ''} updated files to ${data.repoUrl} (main @ ${data.commitSha.slice(0, 7)}).`;
      const workflowNote =
        Array.isArray(data.skippedWorkflowFiles) &&
        data.skippedWorkflowFiles.length > 0
          ? ` Skipped ${data.skippedWorkflowFiles.join(', ')} (requires "workflow" token scope).`
          : '';
      showAppDialog({
        title: data.noNewMainChanges ? 'Repository Already Synced' : 'Pushed to GitHub!',
        message: data.pagesEnabled
          ? `${mainSummary} GitHub Pages updated at ${data.pagesUrl}.${workflowNote}`
          : `${mainSummary}${data.pagesError ? ` (GitHub Pages warning: ${data.pagesError})` : ''}${workflowNote}`,
        variant: 'success',
      });
    } catch (err) {
      showAppDialog({
        title: 'GitHub Push Failed',
        message:
          err instanceof Error
            ? err.message
            : 'Could not push to GitHub repository.',
        variant: 'error',
      });
    } finally {
      setGithubPushing(false);
    }
  };

  const handleClearCache = () => {
    cacheStorageService.clearAll();
    showAppDialog({
      title: 'Cache Cleared',
      message: 'Temporary cache has been cleared.',
      variant: 'success',
    });
  };

  const handleExportBackup = () => {
    const payload = {
      version: 1,
      exportedAt: new Date().toISOString(),
      providerSources: extensionStorage.getProviderSources(),
      installedProviders: extensionStorage.getInstalledProviders(),
      watchList,
      continueWatching: continueWatchingItems,
      collections: mainStorage.getArray('library-collections') || [],
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], {
      type: 'application/json',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `vega-backup-${new Date().toISOString().slice(0, 10)}.json`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  const handleImportBackup = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      if (Array.isArray(parsed.providerSources)) {
        extensionStorage.setProviderSources(parsed.providerSources);
      }
      if (Array.isArray(parsed.WatchList || parsed.watchList)) {
        mainStorage.setArray(
          'watchlist',
          parsed.WatchList || parsed.watchList,
        );
      }
      showAppDialog({
        title: 'Backup Imported',
        message: 'Backup restored. Reloading Vega state...',
        variant: 'success',
        actions: [
          {
            label: 'Reload',
            variant: 'primary',
            onPress: () => window.location.reload(),
          },
        ],
      });
    } catch (err) {
      showAppDialog({
        title: 'Import Failed',
        message:
          err instanceof Error ? err.message : 'Invalid backup JSON file.',
        variant: 'error',
      });
    }
  };

  const handleEraseAllData = () => {
    showAppDialog({
      title: 'Erase All Data',
      message:
        'This will clear all installed providers, library items, playback history, and settings. Continue?',
      variant: 'warning',
      actions: [
        {label: 'Cancel', variant: 'secondary'},
        {
          label: 'Erase All',
          variant: 'destructive',
          onPress: () => {
            clearAllMMKVStorage();
            window.location.reload();
          },
        },
      ],
    });
  };

  return (
    <div
      className="flex-1 min-h-screen px-4 pt-6 pb-24 sm:pb-12 overflow-y-auto select-none"
      style={{backgroundColor: colors.background}}>
      <div className="max-w-3xl mx-auto space-y-6">
        <h1
          className="text-2xl font-bold tracking-tight"
          style={{color: colors.onSurface}}>
          Settings
        </h1>

        {/* Active Content Provider Strip + Provider Manager */}
        <section>
          <p
            className="text-xs font-bold uppercase tracking-wider mb-2.5 px-1"
            style={{color: colors.primary}}>
            Content Provider
          </p>
          <div
            className="rounded-2xl border overflow-hidden"
            style={{
              backgroundColor: colors.surfaceContainerLow,
              borderColor: colors.outlineVariant,
            }}>
            <div className="p-3.5 border-b" style={{borderColor: colors.outlineVariant}}>
              {installedProviders.length === 0 ? (
                <p
                  className="text-xs py-2"
                  style={{color: colors.onSurfaceVariant}}>
                  No providers installed. Open Provider Manager below to install
                  providers.
                </p>
              ) : (
                <div className="flex items-center gap-2.5 overflow-x-auto pb-1 no-scrollbar">
                  {installedProviders.map(item => {
                    const isSelected = provider.value === item.value;
                    return (
                      <button
                        key={`${item.source?.author}:${item.value}`}
                        onClick={() => setProvider(item)}
                        className="px-3.5 py-2 rounded-xl border flex items-center gap-2.5 shrink-0 cursor-pointer transition-colors"
                        style={{
                          backgroundColor: isSelected
                            ? colors.secondaryContainer
                            : colors.surfaceContainerHigh,
                          borderColor: isSelected
                            ? colors.primary
                            : colors.outlineVariant,
                          color: isSelected
                            ? colors.onSecondaryContainer
                            : colors.onSurface,
                        }}>
                        {item.icon ? (
                          <img
                            src={item.icon}
                            alt={item.display_name}
                            className="w-6 h-6 rounded-md object-cover bg-black/30"
                          />
                        ) : (
                          <Film size={15} />
                        )}
                        <span className="text-xs font-semibold">
                          {item.display_name}
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            <button
              onClick={() => navigate({name: 'Extensions'})}
              className="w-full px-4 py-3.5 flex items-center justify-between hover:bg-white/[0.03] transition-colors cursor-pointer">
              <div className="flex items-center gap-3">
                <Layers size={19} style={{color: colors.primary}} />
                <div className="text-left">
                  <p
                    className="text-sm font-semibold"
                    style={{color: colors.onSurface}}>
                    Provider Manager
                  </p>
                  <p
                    className="text-xs"
                    style={{color: colors.onSurfaceVariant}}>
                    Add sources, install, update, and test providers
                  </p>
                </div>
              </div>
              <ChevronRight size={18} style={{color: colors.onSurfaceVariant}} />
            </button>
          </div>
        </section>

        {/* GitHub Repository Push Section (rahul882213 / Vega-Web) */}
        <section>
          <p
            className="text-xs font-bold uppercase tracking-wider mb-2.5 px-1"
            style={{color: colors.primary}}>
            GitHub Repository Sync
          </p>
          <div
            className="rounded-2xl border p-4 space-y-3"
            style={{
              backgroundColor: colors.surfaceContainerLow,
              borderColor: colors.outlineVariant,
            }}>
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-3">
                <GitBranch size={19} style={{color: colors.primary}} />
                <div>
                  <p
                    className="text-sm font-semibold"
                    style={{color: colors.onSurface}}>
                    Push Updates to GitHub ({githubOwner}/{githubRepo})
                  </p>
                  <p
                    className="text-xs"
                    style={{color: colors.onSurfaceVariant}}>
                    Pushes modified workspace files directly to existing branch main on github.com/{githubOwner}/{githubRepo} without deleting existing files (requires repo + workflow scopes)
                  </p>
                </div>
              </div>
              <a
                href="https://github.com/settings/tokens/new?description=Vega-Web&scopes=repo,workflow"
                target="_blank"
                rel="noopener noreferrer"
                className="px-3 py-1.5 rounded-full text-xs font-semibold flex items-center gap-1 shrink-0"
                style={{
                  backgroundColor: colors.surfaceContainerHigh,
                  color: colors.primary,
                }}>
                <span>Get Token</span>
                <ExternalLink size={12} />
              </a>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <input
                type="text"
                value={githubOwner}
                onChange={e => setGithubOwner(e.target.value)}
                placeholder="GitHub Username (rahul882213)"
                className="h-9 px-3 rounded-xl border text-xs outline-none"
                style={{
                  backgroundColor: colors.surfaceContainerHigh,
                  borderColor: colors.outlineVariant,
                  color: colors.onSurface,
                }}
              />
              <input
                type="text"
                value={githubRepo}
                onChange={e => setGithubRepo(e.target.value)}
                placeholder="Repository Name (Vega-Web)"
                className="h-9 px-3 rounded-xl border text-xs outline-none"
                style={{
                  backgroundColor: colors.surfaceContainerHigh,
                  borderColor: colors.outlineVariant,
                  color: colors.onSurface,
                }}
              />
            </div>

            <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2.5">
              <input
                type="password"
                value={githubToken}
                onChange={e => setGithubToken(e.target.value)}
                placeholder="Paste GitHub Personal Access Token (ghp_...)"
                className="flex-1 h-9 px-3 rounded-xl border text-xs outline-none"
                style={{
                  backgroundColor: colors.surfaceContainerHigh,
                  borderColor: colors.outlineVariant,
                  color: colors.onSurface,
                }}
              />
              <button
                onClick={handlePushToGithub}
                disabled={githubPushing}
                className="h-9 px-5 rounded-full text-xs font-bold flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50 shrink-0"
                style={{
                  backgroundColor: colors.primary,
                  color: colors.onPrimary,
                }}>
                {githubPushing ? (
                  <>
                    <Loader2 size={14} className="animate-spin" />
                    <span>Pushing...</span>
                  </>
                ) : (
                  <>
                    <GitBranch size={14} />
                    <span>Push to main</span>
                  </>
                )}
              </button>
            </div>

            {pushedRepoUrl && pushedCommitInfo && (
              <div
                className="p-3 rounded-xl border flex flex-col sm:flex-row sm:items-center justify-between gap-2"
                style={{
                  backgroundColor: colors.secondaryContainer,
                  borderColor: colors.primary,
                }}>
                <div className="flex items-center gap-2 min-w-0">
                  <Check
                    size={16}
                    className="shrink-0"
                    style={{color: colors.onSecondaryContainer}}
                  />
                  <span
                    className="text-xs font-semibold truncate"
                    style={{color: colors.onSecondaryContainer}}>
                    {pushedCommitInfo.noNewMainChanges ? 'Synced' : 'Committed'} on main ({pushedCommitInfo.commitSha.slice(0, 7)}): {pushedCommitInfo.commitSha}
                  </span>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <a
                    href={pushedCommitInfo.commitUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="px-3 py-1 rounded-full text-xs font-bold flex items-center gap-1"
                    style={{
                      backgroundColor: colors.primary,
                      color: colors.onPrimary,
                    }}>
                    <span>View Commit</span>
                    <ExternalLink size={12} />
                  </a>
                  <a
                    href={pushedRepoUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="px-3 py-1 rounded-full text-xs font-bold flex items-center gap-1"
                    style={{
                      backgroundColor: colors.surfaceContainerHigh,
                      color: colors.onSurface,
                    }}>
                    <span>Open Repo</span>
                    <ExternalLink size={12} />
                  </a>
                </div>
              </div>
            )}
          </div>
        </section>

        {/* Remote Backend & Proxy Server (For GitHub Pages & Static Hosts) */}
        <section>
          <p
            className="text-xs font-bold uppercase tracking-wider mb-2.5 px-1"
            style={{color: colors.primary}}>
            API & Stream Backend
          </p>
          <div
            className="rounded-2xl border p-4 space-y-3"
            style={{
              backgroundColor: colors.surfaceContainerLow,
              borderColor: colors.outlineVariant,
            }}>
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="flex items-center gap-3">
                <Server size={19} style={{color: colors.primary}} />
                <div>
                  <p
                    className="text-sm font-semibold"
                    style={{color: colors.onSurface}}>
                    Optional Stream Backend (SnapDeploy / Docker)
                  </p>
                  <p
                    className="text-xs"
                    style={{color: colors.onSurfaceVariant}}>
                    {isStaticOrGitHubPagesHost()
                      ? `Used only for BollyFlix stream proxy & FFmpeg/FFprobe (${getEffectiveApiBaseUrl() || 'https://vega-web-5c365.containers.snapdeploy.app'}). Core browsing runs independently.`
                      : getEffectiveApiBaseUrl()
                        ? `Optional backend configured: ${getEffectiveApiBaseUrl()}`
                        : `Active backend: Same-origin /api (${typeof window !== 'undefined' ? window.location.origin : ''}) · Optionally set a SnapDeploy backend URL for server-side FFmpeg`}
                  </p>
                </div>
              </div>
              <div className="flex items-center gap-2">
                <span
                  className="text-[11px] font-semibold px-2.5 py-1 rounded-full border inline-flex items-center gap-1.5"
                  style={{
                    backgroundColor: colors.surfaceContainerHigh,
                    borderColor: colors.outlineVariant,
                    color: colors.onSurface,
                  }}>
                  <span
                    className={`w-2 h-2 rounded-full ${
                      backendStatus === 'waking' || backendStatus === 'connecting'
                        ? 'animate-pulse'
                        : ''
                    }`}
                    style={{
                      backgroundColor:
                        backendStatus === 'connected'
                          ? '#22c55e'
                          : backendStatus === 'waking' || backendStatus === 'connecting'
                            ? '#f59e0b'
                            : colors.error,
                    }}
                  />
                  <span>
                    {getBackendStatusLabel(backendStatus)}
                    {(backendStatus === 'waking' || backendStatus === 'connecting') &&
                    backendMaxAttempts > 1
                      ? ` (${backendAttempt}/${backendMaxAttempts})`
                      : ''}
                  </span>
                </span>
                {backendStatus === 'unavailable' && (
                  <button
                    type="button"
                    onClick={() => void retryBackendConnection()}
                    className="px-2.5 py-1 rounded-full text-[11px] font-bold cursor-pointer"
                    style={{
                      backgroundColor: colors.secondaryContainer,
                      color: colors.onSecondaryContainer,
                    }}>
                    Wake / Retry
                  </button>
                )}
              </div>
            </div>

            <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2.5">
              <input
                type="text"
                value={remoteBackendUrl}
                onChange={e => setRemoteBackendUrlState(e.target.value)}
                placeholder={
                  isStaticOrGitHubPagesHost()
                    ? 'https://vega-web-5c365.containers.snapdeploy.app'
                    : 'https://vega-web-5c365.containers.snapdeploy.app (blank = same-origin /api)'
                }
                className="flex-1 h-9 px-3 rounded-xl border text-xs outline-none"
                style={{
                  backgroundColor: colors.surfaceContainerHigh,
                  borderColor: colors.outlineVariant,
                  color: colors.onSurface,
                }}
              />
              <div className="flex items-center gap-2">
                <button
                  onClick={async () => {
                    const rawInput = remoteBackendUrl.trim();
                    const disallowedReason = getDisallowedUrlReason(rawInput);
                    if (disallowedReason) {
                      showAppDialog({
                        title: 'Unsupported Backend URL',
                        message: disallowedReason,
                        variant: 'warning',
                      });
                      return;
                    }
                    const allowLocal = !isStaticOrGitHubPagesHost();
                    const normalizedInput = normalizeRemoteBackendUrl(
                      rawInput,
                      allowLocal,
                    );
                    if (rawInput && !normalizedInput) {
                      showAppDialog({
                        title: 'Invalid Backend URL',
                        message: allowLocal
                          ? 'Please enter a full http:// or https:// URL (e.g. https://vega-web-5c365.containers.snapdeploy.app) or leave blank for same-origin /api.'
                          : 'Please enter a full public https:// URL (localhost is not allowed on static hosts).',
                        variant: 'warning',
                      });
                      return;
                    }

                    if (!rawInput) {
                      settingsStorage.clearRemoteBackendUrl();
                    } else {
                      settingsStorage.setRemoteBackendUrl(normalizedInput);
                    }
                    await clearCachedBaseUrls();
                    resetRemoteBackendDiagnosticState();
                    void retryBackendConnection();
                    const updated = settingsStorage.getRemoteBackendUrl();
                    setRemoteBackendUrlState(updated);
                    showAppDialog({
                      title: updated ? 'Backend Saved' : 'Using Same-Origin /api',
                      message: updated
                        ? `Remote backend set to: ${updated}`
                        : 'Using this site’s built-in /api backend automatically.',
                      variant: 'success',
                    });
                  }}
                  className="h-9 px-4 rounded-full text-xs font-bold cursor-pointer shrink-0"
                  style={{
                    backgroundColor: colors.primary,
                    color: colors.onPrimary,
                  }}>
                  Save
                </button>
                <button
                  onClick={handleTestBackend}
                  disabled={testingBackend}
                  className="h-9 px-3.5 rounded-full text-xs font-semibold cursor-pointer shrink-0 disabled:opacity-50 inline-flex items-center gap-1.5"
                  style={{
                    backgroundColor: colors.secondaryContainer,
                    color: colors.onSecondaryContainer,
                  }}>
                  {testingBackend && <Loader2 size={12} className="animate-spin" />}
                  <span>{testingBackend ? 'Testing...' : 'Test'}</span>
                </button>
                <button
                  onClick={async () => {
                    settingsStorage.clearRemoteBackendUrl();
                    await clearCachedBaseUrls();
                    resetRemoteBackendDiagnosticState();
                    void retryBackendConnection();
                    const defaultUrl = getDefaultRemoteBackendUrl();
                    setRemoteBackendUrlState(defaultUrl);
                    showAppDialog({
                      title: 'Reset to Default',
                      message: defaultUrl
                        ? `Reset remote backend to default: ${defaultUrl}`
                        : 'Cleared custom remote backend URL. Using same-origin /api endpoints automatically.',
                      variant: 'default',
                    });
                  }}
                  className="h-9 px-3 rounded-full text-xs font-semibold cursor-pointer shrink-0"
                  style={{
                    backgroundColor: colors.surfaceContainerHigh,
                    color: colors.onSurface,
                  }}>
                  Reset
                </button>
              </div>
            </div>
          </div>
        </section>

        {/* Options Section */}
        <section>
          <p
            className="text-xs font-bold uppercase tracking-wider mb-2.5 px-1"
            style={{color: colors.primary}}>
            Options
          </p>
          <div
            className="rounded-2xl border divide-y overflow-hidden"
            style={{
              backgroundColor: colors.surfaceContainerLow,
              borderColor: colors.outlineVariant,
            }}>
            {[
              {
                name: 'Appearance' as const,
                title: 'Appearance',
                subtitle: 'Material 3 seed colors, dynamic accent, tab labels',
                icon: Palette,
              },
              {
                name: 'PlayerSettings' as const,
                title: 'Player',
                subtitle: 'Seek interval, default speed, auto-play next episode',
                icon: PlayCircle,
              },
              {
                name: 'SubtitleSettings' as const,
                title: 'Subtitles',
                subtitle: 'Font size, background opacity, edge style',
                icon: Subtitles,
              },
              {
                name: 'Preferences' as const,
                title: 'Preferences',
                subtitle: 'Continue watching row, navigation tabs, provider auto-update',
                icon: Sliders,
              },
            ].map(row => {
              const Icon = row.icon;
              return (
                <button
                  key={row.name}
                  onClick={() => navigate({name: row.name})}
                  className="w-full px-4 py-3.5 flex items-center justify-between hover:bg-white/[0.03] transition-colors cursor-pointer"
                  style={{borderColor: colors.outlineVariant}}>
                  <div className="flex items-center gap-3">
                    <Icon size={19} style={{color: colors.primary}} />
                    <div className="text-left">
                      <p
                        className="text-sm font-semibold"
                        style={{color: colors.onSurface}}>
                        {row.title}
                      </p>
                      <p
                        className="text-xs"
                        style={{color: colors.onSurfaceVariant}}>
                        {row.subtitle}
                      </p>
                    </div>
                  </div>
                  <ChevronRight
                    size={18}
                    style={{color: colors.onSurfaceVariant}}
                  />
                </button>
              );
            })}
          </div>
        </section>

        {/* Data Management */}
        <section>
          <p
            className="text-xs font-bold uppercase tracking-wider mb-2.5 px-1"
            style={{color: colors.primary}}>
            Data Management
          </p>
          <div
            className="rounded-2xl border divide-y overflow-hidden"
            style={{
              backgroundColor: colors.surfaceContainerLow,
              borderColor: colors.outlineVariant,
            }}>
            <div
              className="px-4 py-3.5 flex items-center justify-between"
              style={{borderColor: colors.outlineVariant}}>
              <div className="flex items-center gap-3">
                <RotateCcw size={18} style={{color: colors.primary}} />
                <div>
                  <p
                    className="text-sm font-semibold"
                    style={{color: colors.onSurface}}>
                    Clear Cache
                  </p>
                  <p
                    className="text-xs"
                    style={{color: colors.onSurfaceVariant}}>
                    Clears temporary cached responses and base URLs
                  </p>
                </div>
              </div>
              <button
                onClick={handleClearCache}
                className="px-4 py-1.5 rounded-full text-xs font-bold cursor-pointer"
                style={{
                  backgroundColor: colors.secondaryContainer,
                  color: colors.onSecondaryContainer,
                }}>
                Clear
              </button>
            </div>

            <div
              className="px-4 py-3.5 flex items-center justify-between"
              style={{borderColor: colors.outlineVariant}}>
              <div>
                <p
                  className="text-sm font-semibold"
                  style={{color: colors.onSurface}}>
                  Backup & Restore
                </p>
                <p
                  className="text-xs"
                  style={{color: colors.onSurfaceVariant}}>
                  Export or import your providers, library, and watch history
                </p>
              </div>
              <div className="flex items-center gap-2">
                <button
                  onClick={handleExportBackup}
                  className="px-3.5 py-1.5 rounded-full text-xs font-bold flex items-center gap-1 cursor-pointer"
                  style={{
                    backgroundColor: colors.secondaryContainer,
                    color: colors.onSecondaryContainer,
                  }}>
                  <Download size={13} />
                  <span>Export</span>
                </button>
                <button
                  onClick={() => backupInputRef.current?.click()}
                  className="px-3.5 py-1.5 rounded-full text-xs font-bold flex items-center gap-1 cursor-pointer"
                  style={{
                    backgroundColor: colors.secondaryContainer,
                    color: colors.onSecondaryContainer,
                  }}>
                  <Upload size={13} />
                  <span>Import</span>
                </button>
                <input
                  ref={backupInputRef}
                  type="file"
                  accept=".json"
                  className="hidden"
                  onChange={handleImportBackup}
                />
              </div>
            </div>

            <div
              className="px-4 py-3.5 flex items-center justify-between"
              style={{borderColor: colors.outlineVariant}}>
              <div className="flex items-center gap-3">
                <Trash2 size={18} style={{color: colors.error}} />
                <div>
                  <p
                    className="text-sm font-semibold"
                    style={{color: colors.onSurface}}>
                    Erase All Data
                  </p>
                  <p
                    className="text-xs"
                    style={{color: colors.onSurfaceVariant}}>
                    Resets Vega Web to a clean state
                  </p>
                </div>
              </div>
              <button
                onClick={handleEraseAllData}
                className="px-4 py-1.5 rounded-full text-xs font-bold cursor-pointer"
                style={{
                  backgroundColor: colors.errorContainer,
                  color: colors.onErrorContainer,
                }}>
                Erase
              </button>
            </div>
          </div>
        </section>

        {/* About */}
        <section>
          <p
            className="text-xs font-bold uppercase tracking-wider mb-2.5 px-1"
            style={{color: colors.primary}}>
            Support & Info
          </p>
          <div
            className="rounded-2xl border overflow-hidden"
            style={{
              backgroundColor: colors.surfaceContainerLow,
              borderColor: colors.outlineVariant,
            }}>
            <button
              onClick={() => navigate({name: 'About'})}
              className="w-full px-4 py-3.5 flex items-center justify-between hover:bg-white/[0.03] transition-colors cursor-pointer">
              <div className="flex items-center gap-3">
                <Info size={19} style={{color: colors.primary}} />
                <span
                  className="text-sm font-semibold"
                  style={{color: colors.onSurface}}>
                  About Vega
                </span>
              </div>
              <ChevronRight size={18} style={{color: colors.onSurfaceVariant}} />
            </button>
          </div>
        </section>
      </div>
    </div>
  );
};

