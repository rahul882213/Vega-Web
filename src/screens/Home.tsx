import React, {useEffect} from 'react';
import {AlertTriangle, RefreshCw, Server} from 'lucide-react';
import {useM3Colors} from '../theme/M3PaletteContext';
import {useVegaNavigation} from '../NavigationContext';
import useContentStore from '../lib/zustand/contentStore';
import useHeroStore from '../lib/zustand/herostore';
import useNavigationPreferencesStore from '../lib/zustand/navigationPreferencesStore';
import {useHomePageData} from '../lib/hooks/useHomePageData';
import {Hero} from '../components/Hero';
import {ContinueWatching} from '../components/ContinueWatching';
import {Slider} from '../components/Slider';
import {Tutorial} from '../components/Tutorial';
import {getRemoteBackendDiagnosticState} from '../lib/sandbox/sandboxRuntime';
import {isStaticOrGitHubPagesHost} from '../lib/storage';
import {
  useBackendStatusStore,
  getBackendStatusLabel,
} from '../lib/zustand/backendStatusStore';
import {retryBackendConnection} from '../lib/services/backendWakeup';

export const Home: React.FC = () => {
  const colors = useM3Colors();
  const {setActiveTab} = useVegaNavigation();
  const {provider, installedProviders} = useContentStore();
  const {setHeroes} = useHeroStore();
  const showContinueWatching = useNavigationPreferencesStore(
    state => state.showContinueWatching,
  );
  const backendStatus = useBackendStatusStore(state => state.status);
  const backendEndpoint = useBackendStatusStore(state => state.endpoint);
  const backendAttempt = useBackendStatusStore(state => state.attempt);
  const backendMaxAttempts = useBackendStatusStore(state => state.maxAttempts);

  const hasInstalledProviders =
    installedProviders && installedProviders.length > 0 && !!provider?.value;

  const {
    sections,
    heroPosts,
    isCatalogLoading,
    isAnySectionLoading,
    isRefetching,
    error,
    refetch,
  } = useHomePageData({
    provider,
    enabled: hasInstalledProviders,
  });

  useEffect(() => {
    setHeroes(heroPosts, provider.value);
  }, [heroPosts, provider.value, setHeroes]);

  // Automatically refetch active home catalog once backend transitions to connected if sections had failed while waking
  useEffect(() => {
    if (
      backendStatus === 'connected' &&
      hasInstalledProviders &&
      (error ||
        (sections.length > 0 &&
          sections.every(s => !s.isLoading && Boolean(s.error) && s.posts.length === 0)))
    ) {
      void refetch();
    }
  }, [backendStatus]);

  if (!hasInstalledProviders) {
    return <Tutorial />;
  }

  const skeletonCatalog = [
    {title: 'Trending', filter: 'trending'},
    {title: 'Latest Releases', filter: 'latest'},
    {title: 'Popular Movies', filter: 'popular-movies'},
    {title: 'Popular TV Shows', filter: 'popular-tv'},
  ];

  const isHeroLoading =
    heroPosts.length === 0 && (isCatalogLoading || isAnySectionLoading);

  const allSectionsFailed =
    !isCatalogLoading &&
    sections.length > 0 &&
    sections.every(s => !s.isLoading && Boolean(s.error) && s.posts.length === 0);

  const staticHostBackend = isStaticOrGitHubPagesHost()
    ? getRemoteBackendDiagnosticState()
    : null;

  const showStaticBackendBanner =
    Boolean(staticHostBackend) &&
    (backendStatus === 'unavailable' ||
      staticHostBackend!.status === 'unconfigured') &&
    (allSectionsFailed || Boolean(error));

  const backendStatusLabel = getBackendStatusLabel(backendStatus);
  const statusColor =
    backendStatus === 'connected'
      ? '#22c55e'
      : backendStatus === 'waking' || backendStatus === 'connecting'
        ? '#f59e0b'
        : colors.error;

  return (
    <div
      className="flex-1 min-h-screen pb-24 sm:pb-12 overflow-y-auto"
      style={{backgroundColor: colors.background}}>
      <Hero isLoading={isHeroLoading} />

      {/* Active Provider Pill, Backend Status & Refresh Button */}
      <div className="px-4 pt-2 flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span
            className="text-xs font-medium px-2.5 py-1 rounded-full border"
            style={{
              backgroundColor: colors.surfaceContainerLow,
              borderColor: colors.outlineVariant,
              color: colors.onSurfaceVariant,
            }}>
            Source:{' '}
            <strong style={{color: colors.onSurface}}>
              {provider.display_name}
            </strong>
          </span>

          {(Boolean(backendEndpoint) || isStaticOrGitHubPagesHost() || backendStatus !== 'connected') &&
            backendStatus !== 'idle' && (
              <button
                type="button"
                onClick={() => {
                  if (backendStatus === 'unavailable') {
                    void retryBackendConnection();
                  } else {
                    setActiveTab('Settings');
                  }
                }}
                title={
                  backendStatus === 'unavailable'
                    ? 'Click to retry backend connection'
                    : 'View backend settings'
                }
                className="text-[11px] font-medium px-2.5 py-1 rounded-full border inline-flex items-center gap-1.5 cursor-pointer hover:bg-white/5 transition-colors"
                style={{
                  backgroundColor: colors.surfaceContainerLow,
                  borderColor: colors.outlineVariant,
                  color: colors.onSurfaceVariant,
                }}>
                <span
                  className={`w-2 h-2 rounded-full shrink-0 ${
                    backendStatus === 'waking' || backendStatus === 'connecting'
                      ? 'animate-pulse'
                      : ''
                  }`}
                  style={{backgroundColor: statusColor}}
                />
                <span>
                  Backend: {backendStatusLabel}
                  {(backendStatus === 'waking' || backendStatus === 'connecting') &&
                  backendMaxAttempts > 1
                    ? ` (${backendAttempt}/${backendMaxAttempts})`
                    : ''}
                </span>
              </button>
            )}
        </div>

        <button
          onClick={() => refetch()}
          disabled={isCatalogLoading || isRefetching}
          className="px-3 py-1 rounded-full flex items-center gap-1.5 text-xs font-medium hover:bg-white/5 transition-colors cursor-pointer disabled:opacity-50"
          style={{color: colors.onSurfaceVariant}}>
          <RefreshCw
            size={13}
            className={
              isCatalogLoading || isAnySectionLoading || isRefetching
                ? 'animate-spin'
                : ''
            }
          />
          <span>Refresh</span>
        </button>
      </div>

      {showStaticBackendBanner && (
        <div
          className="mx-4 mt-3 p-3.5 rounded-2xl border flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3"
          style={{
            backgroundColor: colors.surfaceContainerLow,
            borderColor: colors.outlineVariant,
          }}>
          <div className="flex items-start gap-2.5 min-w-0">
            <Server
              size={17}
              className="shrink-0 mt-0.5"
              style={{color: colors.primary}}
            />
            <div className="min-w-0">
              <p
                className="text-xs font-semibold"
                style={{color: colors.onSurface}}>
                {staticHostBackend?.status === 'unconfigured'
                  ? 'Remote proxy backend required for this provider'
                  : 'Remote proxy backend is currently unavailable'}
              </p>
              <p
                className="text-[11px] mt-0.5"
                style={{color: colors.onSurfaceVariant}}>
                Continue Watching, Library, navigation, and CORS-capable sources keep working directly. For providers requiring server proxying, retry the backend connection or switch to a CORS-friendly provider like AutoEmbed.
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              onClick={() => setActiveTab('Settings')}
              className="px-3.5 py-1.5 rounded-full text-xs font-semibold cursor-pointer"
              style={{
                backgroundColor: colors.primary,
                color: colors.onPrimary,
              }}>
              Backend Settings
            </button>
            <button
              onClick={async () => {
                await retryBackendConnection();
                await refetch();
              }}
              className="px-3 py-1.5 rounded-full text-xs font-semibold border cursor-pointer"
              style={{
                borderColor: colors.outlineVariant,
                color: colors.onSurface,
              }}>
              Retry
            </button>
          </div>
        </div>
      )}

      {showContinueWatching && <ContinueWatching />}

      <div className="mt-1 space-y-1">
        {isCatalogLoading ? (
          skeletonCatalog.map((item, index) => (
            <Slider
              key={`${item.filter}-${index}`}
              title={item.title}
              posts={[]}
              filter={item.filter}
              isLoading={true}
            />
          ))
        ) : error || sections.length === 0 ? (
          <div className="px-4 py-10 text-center">
            <AlertTriangle
              size={28}
              className="mx-auto mb-2"
              style={{color: colors.error}}
            />
            <p
              className="text-sm font-semibold mb-1"
              style={{color: colors.onSurface}}>
              Failed to load content from {provider.display_name}
            </p>
            <p
              className="text-xs mb-4 max-w-md mx-auto"
              style={{color: colors.onSurfaceVariant}}>
              {error?.message ||
                'No catalog categories were returned by this provider.'}
            </p>
            <button
              onClick={() => refetch()}
              className="px-4 py-2 rounded-full text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer"
              style={{
                backgroundColor: colors.primary,
                color: colors.onPrimary,
              }}>
              <RefreshCw size={13} />
              <span>Retry</span>
            </button>
          </div>
        ) : (
          sections.map((section, index) => (
            <Slider
              key={`${provider.value}-${section.filter}-${index}`}
              title={section.title}
              posts={section.posts}
              filter={section.filter}
              isLoading={section.isLoading}
              error={section.error?.message || null}
              onRetry={() => section.refetch()}
            />
          ))
        )}
      </div>
    </div>
  );
};
