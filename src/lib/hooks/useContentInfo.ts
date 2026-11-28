import {useQuery} from '@tanstack/react-query';
import {providerManager} from '../services/ProviderManager';
import {proxyFetch} from '../sandbox/sandboxRuntime';
import {Info} from '../providers/types';
import {
  debugLogFailure,
  debugLogStart,
  debugLogSuccess,
  sanitizeUrlForLog,
} from '../debugLogger';

export const useContentDetails = (
  link: string,
  providerValue: string,
  sourceAuthor?: string,
) => {
  const {
    data: info,
    isLoading: infoLoading,
    error: infoError,
    refetch: refetchInfo,
  } = useQuery<Info>({
    queryKey: ['contentMeta', link, providerValue, sourceAuthor || ''],
    queryFn: async ({signal}) => {
      const startedAt = debugLogStart(
        'info.getMeta',
        sanitizeUrlForLog(link),
        {provider: providerValue},
      );
      try {
        const result = await providerManager.getMeta({
          link,
          provider: providerValue,
          sourceAuthor,
          signal,
        });
        debugLogSuccess('info.getMeta', sanitizeUrlForLog(link), startedAt, {
          provider: providerValue,
          links: result?.linkList?.length ?? 0,
        });
        return result;
      } catch (err) {
        debugLogFailure('info.getMeta', sanitizeUrlForLog(link), startedAt, err, {
          provider: providerValue,
        });
        throw err;
      }
    },
    enabled: Boolean(link && providerValue),
    staleTime: 10 * 60 * 1000,
    gcTime: 60 * 60 * 1000,
    retry: (failureCount, err) => {
      const msg = String((err as Error)?.message || '').toLowerCase();
      if (
        msg.includes('timed out') ||
        msg.includes('timeout') ||
        msg.includes('aborted') ||
        msg.includes('suspended') ||
        msg.includes('503')
      ) {
        return false;
      }
      return failureCount < 1;
    },
  });

  const shouldFetchCinemeta =
    Boolean(info?.imdbId) && info?.populateMeta !== false;

  const {
    data: meta,
    isLoading: metaLoading,
    error: metaError,
    refetch: refetchMeta,
  } = useQuery({
    queryKey: ['cinemeta', info?.imdbId, info?.type],
    queryFn: async ({signal}) => {
      const type = info?.type === 'series' ? 'series' : 'movie';
      const url = `https://v3-cinemeta.strem.io/meta/${type}/${info!.imdbId}.json`;
      const startedAt = debugLogStart('info.cinemeta', sanitizeUrlForLog(url), {
        imdbId: info?.imdbId,
      });
      try {
        const res = await proxyFetch('cinemeta', url, {method: 'GET', signal});
        if (res.status >= 200 && res.status < 300 && res.bodyText) {
          const parsed = JSON.parse(res.bodyText);
          debugLogSuccess(
            'info.cinemeta',
            sanitizeUrlForLog(url),
            startedAt,
            {status: res.status},
          );
          return parsed?.meta || null;
        }
        debugLogFailure(
          'info.cinemeta',
          sanitizeUrlForLog(url),
          startedAt,
          `HTTP ${res.status}`,
        );
        return null;
      } catch (err) {
        debugLogFailure('info.cinemeta', sanitizeUrlForLog(url), startedAt, err);
        return null;
      }
    },
    enabled: shouldFetchCinemeta,
    staleTime: 30 * 60 * 1000,
    gcTime: 2 * 60 * 60 * 1000,
    retry: 0,
  });

  return {
    info,
    meta,
    // Render provider info immediately; Cinemeta enriches asynchronously without blocking the page
    isLoading: infoLoading,
    isMetaLoading: shouldFetchCinemeta && metaLoading,
    error: infoError,
    metaError,
    refetch: async () => {
      await Promise.all([
        refetchInfo(),
        ...(shouldFetchCinemeta ? [refetchMeta()] : []),
      ]);
    },
  };
};
