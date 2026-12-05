import React, {useState, useEffect, useMemo, useCallback, useRef} from 'react';
import {
  ArrowLeft,
  RefreshCw,
  ChevronDown,
  ChevronUp,
  AlertTriangle,
} from 'lucide-react';
import {useM3Colors} from '../theme/M3PaletteContext';
import {useVegaNavigation, SearchResultsRouteParams} from '../NavigationContext';
import useContentStore from '../lib/zustand/contentStore';
import {providerManager} from '../lib/services/ProviderManager';
import {extensionManager} from '../lib/services/ExtensionManager';
import {formatProviderErrorMessage} from '../lib/sandbox/sandboxRuntime';
import {ProviderExtension} from '../lib/storage';
import {Post} from '../lib/providers/types';
import {Slider} from '../components/Slider';
import {
  debugLogFailure,
  debugLogStart,
  debugLogSuccess,
} from '../lib/debugLogger';

interface ProviderSearchState {
  posts: Post[];
  loading: boolean;
  error: string | null;
}

const getProviderKey = (item: ProviderExtension): string =>
  `${(item.source?.author || 'default').toLowerCase()}::${item.value}`;

export const SearchResults: React.FC<{
  routeParams: SearchResultsRouteParams;
}> = ({routeParams}) => {
  const colors = useM3Colors();
  const {goBack} = useVegaNavigation();
  const {installedProviders, provider: activeProvider} = useContentStore();

  const orderedProviders = useMemo(() => {
    if (!installedProviders?.length) return [];
    const active = installedProviders.filter(
      item =>
        item.value === activeProvider?.value &&
        (item.source?.author || '') === (activeProvider?.source?.author || ''),
    );
    const rest = installedProviders.filter(
      item =>
        !(
          item.value === activeProvider?.value &&
          (item.source?.author || '') === (activeProvider?.source?.author || '')
        ),
    );
    return [...active, ...rest];
  }, [
    installedProviders,
    activeProvider?.value,
    activeProvider?.source?.author,
  ]);

  const [resultsByProvider, setResultsByProvider] = useState<
    Record<string, ProviderSearchState>
  >({});
  const [showEmpty, setShowEmpty] = useState(false);
  const [showErrors, setShowErrors] = useState(false);
  const controllersRef = useRef<Record<string, AbortController>>({});
  const searchSessionRef = useRef(0);

  const runProviderSearch = useCallback(
    async (item: ProviderExtension, sessionId = searchSessionRef.current) => {
      const providerKey = getProviderKey(item);
      controllersRef.current[providerKey]?.abort();
      const controller = new AbortController();
      controllersRef.current[providerKey] = controller;

      const startedAt = debugLogStart('search.provider', routeParams.filter, {
        provider: item.value,
      });

      setResultsByProvider(prev => ({
        ...prev,
        [providerKey]: {
          posts: prev[providerKey]?.posts ?? [],
          loading: true,
          error: null,
        },
      }));

      let timeoutId: number | undefined;
      try {
        // Ensure module scripts are ready in storage before counting search timeout budget
        const loaded = await extensionManager.ensureProviderLoaded(
          item.value,
          item.source?.author,
        );
        if (controller.signal.aborted || sessionId !== searchSessionRef.current) {
          return;
        }
        if (!loaded) {
          throw new Error(
            `Provider module for ${item.display_name || item.value} failed to download.`,
          );
        }

        timeoutId = window.setTimeout(() => controller.abort(), 24000);
        const data = await providerManager.getSearchPosts({
          searchQuery: routeParams.filter,
          page: 1,
          providerValue: item.value,
          sourceAuthor: item.source?.author,
          signal: controller.signal,
        });
        window.clearTimeout(timeoutId);
        if (controller.signal.aborted || sessionId !== searchSessionRef.current) {
          return;
        }
        const list = Array.isArray(data) ? data : [];
        debugLogSuccess('search.provider', routeParams.filter, startedAt, {
          provider: item.value,
          count: list.length,
        });
        setResultsByProvider(prev => ({
          ...prev,
          [providerKey]: {
            posts: list,
            loading: false,
            error: null,
          },
        }));
      } catch (err) {
        if (timeoutId !== undefined) {
          window.clearTimeout(timeoutId);
        }
        debugLogFailure('search.provider', routeParams.filter, startedAt, err, {
          provider: item.value,
        });
        if (
          controllersRef.current[providerKey] !== controller ||
          sessionId !== searchSessionRef.current
        ) {
          return;
        }
        setResultsByProvider(prev => ({
          ...prev,
          [providerKey]: {
            posts: prev[providerKey]?.posts ?? [],
            loading: false,
            error: formatProviderErrorMessage(err),
          },
        }));
      }
    },
    [routeParams.filter],
  );

  useEffect(() => {
    const sessionId = ++searchSessionRef.current;
    setResultsByProvider({});
    setShowEmpty(false);
    setShowErrors(false);
    if (orderedProviders.length === 0) return;

    let cancelled = false;
    const concurrency = 6;
    let nextIdx = 0;

    void (async () => {
      // Hydrate IndexedDB cache first so cached modules start immediately
      await extensionManager.initialize().catch(() => {});
      if (cancelled || sessionId !== searchSessionRef.current) return;

      const workers = Array.from(
        {length: Math.min(concurrency, orderedProviders.length)},
        async () => {
          while (!cancelled && nextIdx < orderedProviders.length) {
            const item = orderedProviders[nextIdx++];
            await runProviderSearch(item, sessionId);
          }
        },
      );

      await Promise.allSettled(workers);
    })();

    return () => {
      cancelled = true;
      Object.values(controllersRef.current).forEach(c => c.abort());
      controllersRef.current = {};
    };
  }, [orderedProviders, runProviderSearch]);

  const {
    visibleProviders,
    emptyProviders,
    erroredProviders,
    completedCount,
    withResultsCount,
  } = useMemo(() => {
    const visible: ProviderExtension[] = [];
    const empty: ProviderExtension[] = [];
    const errored: ProviderExtension[] = [];
    let completed = 0;
    let withResults = 0;

    for (const item of orderedProviders) {
      const state = resultsByProvider[getProviderKey(item)];
      if (state && !state.loading) {
        completed++;
      }
      if (!state || state.loading || state.posts.length > 0) {
        visible.push(item);
        if (state && state.posts.length > 0) {
          withResults++;
        }
      } else if (state.error) {
        errored.push(item);
      } else {
        empty.push(item);
      }
    }
    return {
      visibleProviders: visible,
      emptyProviders: empty,
      erroredProviders: errored,
      completedCount: completed,
      withResultsCount: withResults,
    };
  }, [orderedProviders, resultsByProvider]);

  const searchFinished =
    orderedProviders.length > 0 && completedCount === orderedProviders.length;
  const shouldShowErrors =
    showErrors || (searchFinished && withResultsCount === 0 && erroredProviders.length > 0);

  return (
    <div
      className="flex-1 min-h-screen pb-24 sm:pb-12 overflow-y-auto select-none"
      style={{backgroundColor: colors.background}}>
      {/* Header */}
      <div
        className="sticky top-0 z-20 px-4 py-3.5 border-b flex items-center justify-between gap-3"
        style={{
          backgroundColor: colors.background,
          borderColor: colors.outlineVariant,
        }}>
        <div className="flex items-center gap-3 min-w-0">
          <button
            onClick={goBack}
            className="p-2 rounded-full hover:bg-white/10 transition-colors cursor-pointer"
            style={{color: colors.onSurface}}>
            <ArrowLeft size={20} />
          </button>
          <div className="min-w-0">
            <p
              className="text-[11px] uppercase tracking-wider font-semibold"
              style={{color: colors.onSurfaceVariant}}>
              {orderedProviders.length > 0 &&
              completedCount < orderedProviders.length
                ? `Searching (${completedCount}/${orderedProviders.length})`
                : `Search Results · ${withResultsCount} sources matched`}
            </p>
            <h1
              className="text-lg font-bold truncate"
              style={{color: colors.onSurface}}>
              "{routeParams.filter}"
            </h1>
          </div>
        </div>
      </div>

      {/* Results List */}
      <div className="pt-2 space-y-2">
        {erroredProviders.length > 0 && (
          <div className="px-4 pt-1 pb-2 flex flex-wrap items-center gap-2">
            <button
              onClick={() =>
                erroredProviders.forEach(p => runProviderSearch(p))
              }
              className="px-4 py-2 rounded-full flex items-center gap-2 text-xs font-semibold cursor-pointer"
              style={{
                backgroundColor: colors.surfaceContainerHigh,
                color: colors.onSurface,
              }}>
              <RefreshCw size={13} />
              <span>Retry failed ({erroredProviders.length})</span>
            </button>
            <button
              onClick={() => setShowErrors(prev => !prev)}
              className="px-4 py-2 rounded-full border flex items-center gap-1.5 text-xs font-semibold cursor-pointer"
              style={{
                backgroundColor: colors.surfaceContainerLow,
                borderColor: colors.outlineVariant,
                color: colors.onSurfaceVariant,
              }}>
              <AlertTriangle size={13} style={{color: colors.error}} />
              <span>
                {shouldShowErrors
                  ? `Hide failed (${erroredProviders.length})`
                  : `Show failed (${erroredProviders.length})`}
              </span>
            </button>
          </div>
        )}

        {orderedProviders.length === 0 ? (
          <div className="py-16 text-center px-6">
            <p className="text-sm" style={{color: colors.onSurfaceVariant}}>
              No providers installed. Install a provider in Settings → Provider
              Manager to search.
            </p>
          </div>
        ) : (
          <>
            {visibleProviders.map(item => {
              const key = getProviderKey(item);
              const state = resultsByProvider[key];
              return (
                <Slider
                  key={key}
                  title={item.display_name}
                  posts={state?.posts ?? []}
                  filter={routeParams.filter}
                  providerValue={item.value}
                  isLoading={state ? state.loading : true}
                  isSearch={true}
                  error={state?.error ?? null}
                  onRetry={() => runProviderSearch(item)}
                />
              );
            })}

            {searchFinished &&
              withResultsCount === 0 &&
              erroredProviders.length === 0 &&
              emptyProviders.length > 0 && (
                <div className="py-10 text-center px-6">
                  <p className="text-sm" style={{color: colors.onSurfaceVariant}}>
                    No matching results found for "{routeParams.filter}" across{' '}
                    {emptyProviders.length} providers.
                  </p>
                </div>
              )}

            {shouldShowErrors &&
              erroredProviders.map(item => {
                const key = getProviderKey(item);
                const state = resultsByProvider[key];
                return (
                  <Slider
                    key={key}
                    title={item.display_name}
                    posts={state?.posts ?? []}
                    filter={routeParams.filter}
                    providerValue={item.value}
                    isLoading={false}
                    isSearch={true}
                    error={
                      state?.error ||
                      'Provider request failed to complete.'
                    }
                    onRetry={() => runProviderSearch(item)}
                  />
                );
              })}

            {showEmpty &&
              emptyProviders.map(item => {
                const key = getProviderKey(item);
                const state = resultsByProvider[key];
                return (
                  <Slider
                    key={key}
                    title={item.display_name}
                    posts={state?.posts ?? []}
                    filter={routeParams.filter}
                    providerValue={item.value}
                    isLoading={false}
                    isSearch={true}
                    error={null}
                    onRetry={() => runProviderSearch(item)}
                  />
                );
              })}
          </>
        )}

        {/* Empty / Failed Providers Footer */}
        {(emptyProviders.length > 0 || erroredProviders.length > 0) && (
          <div className="px-4 py-6 flex flex-wrap items-center justify-center gap-2.5">
            {emptyProviders.length > 0 && (
              <button
                onClick={() => setShowEmpty(prev => !prev)}
                className="px-4 py-2 rounded-full border flex items-center gap-2 text-xs font-semibold cursor-pointer"
                style={{
                  backgroundColor: colors.surfaceContainerHigh,
                  borderColor: colors.outlineVariant,
                  color: colors.onSurfaceVariant,
                }}>
                {showEmpty ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
                <span>
                  {showEmpty
                    ? 'Hide empty results'
                    : `Show empty results (${emptyProviders.length})`}
                </span>
              </button>
            )}

            {erroredProviders.length > 0 && (
              <button
                onClick={() =>
                  erroredProviders.forEach(p => runProviderSearch(p))
                }
                className="px-4 py-2 rounded-full flex items-center gap-2 text-xs font-semibold cursor-pointer"
                style={{
                  backgroundColor: colors.secondaryContainer,
                  color: colors.onSecondaryContainer,
                }}>
                <RefreshCw size={14} />
                <span>Retry failed ({erroredProviders.length})</span>
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
