import React, {useEffect} from 'react';
import {AlertTriangle, RefreshCw} from 'lucide-react';
import {useM3Colors} from '../theme/M3PaletteContext';
import useContentStore from '../lib/zustand/contentStore';
import useHeroStore from '../lib/zustand/herostore';
import useNavigationPreferencesStore from '../lib/zustand/navigationPreferencesStore';
import {useHomePageData} from '../lib/hooks/useHomePageData';
import {Hero} from '../components/Hero';
import {ContinueWatching} from '../components/ContinueWatching';
import {Slider} from '../components/Slider';
import {Tutorial} from '../components/Tutorial';
import {useBackendStatusStore} from '../lib/zustand/backendStatusStore';

export const Home: React.FC = () => {
  const colors = useM3Colors();
  const {provider, installedProviders} = useContentStore();
  const {setHeroes} = useHeroStore();
  const showContinueWatching = useNavigationPreferencesStore(
    state => state.showContinueWatching,
  );
  const backendStatus = useBackendStatusStore(state => state.status);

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

  // Quietly refetch active home catalog once optional backend connects if any sections had previously failed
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

  return (
    <div
      className="flex-1 min-h-screen pb-24 sm:pb-12 overflow-y-auto"
      style={{backgroundColor: colors.background}}>
      <Hero isLoading={isHeroLoading} />

      {/* Active Provider Pill & Refresh Button */}
      <div className="px-4 pt-2 flex flex-wrap items-center justify-between gap-2">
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
