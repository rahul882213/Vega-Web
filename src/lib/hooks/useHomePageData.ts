import {useQueries, useQuery} from '@tanstack/react-query';
import {useCallback, useMemo, useRef} from 'react';
import {
  fetchProviderCatalog,
  fetchProviderCategoryPosts,
  HomePageData,
} from '../getHomepagedata';
import {ProviderExtension} from '../storage/extensionStorage';
import {Catalog, Post} from '../providers/types';
import {resetRemoteBackendDiagnosticState} from '../sandbox/sandboxRuntime';

const MAX_HERO_CANDIDATES = 12;
const EMPTY_CATALOG: Catalog[] = [];
const EMPTY_POSTS: Post[] = [];

export const selectHeroPosts = (categories?: HomePageData[]): Post[] => {
  if (!categories || categories.length === 0) {
    return EMPTY_POSTS;
  }

  for (let i = categories.length - 1; i >= 0; i--) {
    const posts = categories[i]?.Posts;
    if (!posts || posts.length === 0) {
      continue;
    }
    const seen = new Set<string>();
    const unique: Post[] = [];
    for (const post of posts) {
      if (!post?.link || !post.image || seen.has(post.link)) {
        continue;
      }
      seen.add(post.link);
      unique.push(post);
      if (unique.length >= MAX_HERO_CANDIDATES) {
        break;
      }
    }
    if (unique.length > 0) {
      return unique;
    }
  }
  return EMPTY_POSTS;
};

export interface HomeSectionState {
  title: string;
  filter: string;
  posts: Post[];
  isLoading: boolean;
  isRefetching: boolean;
  error: Error | null;
  refetch: () => Promise<unknown>;
}

interface UseHomePageDataOptions {
  provider: ProviderExtension;
  enabled?: boolean;
}

export const useHomePageData = ({
  provider,
  enabled = true,
}: UseHomePageDataOptions) => {
  const isEnabled = enabled && !!provider?.value;
  const sourceAuthor = provider.source?.author || '';

  const catalogQuery = useQuery<Catalog[], Error>({
    queryKey: ['homeCatalog', provider.value, sourceAuthor, provider.version],
    queryFn: async ({signal}) => {
      return await fetchProviderCatalog(provider, signal);
    },
    enabled: isEnabled,
    staleTime: 10 * 60 * 1000,
    gcTime: 30 * 60 * 1000,
    retry: (failureCount, err) => {
      const msg = String(err?.message || '').toLowerCase();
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
    retryDelay: 500,
    refetchOnReconnect: true,
    refetchOnWindowFocus: false,
  });

  const catalog = catalogQuery.data ?? EMPTY_CATALOG;

  const categoryQueries = useQueries({
    queries: catalog.map((item, idx) => ({
      queryKey: [
        'homeCategory',
        provider.value,
        sourceAuthor,
        provider.version,
        item.filter,
        item.title,
        idx,
      ],
      queryFn: async ({signal}: {signal: AbortSignal}) => {
        return await fetchProviderCategoryPosts(provider, item, signal);
      },
      enabled: isEnabled && catalog.length > 0,
      staleTime: 5 * 60 * 1000,
      gcTime: 30 * 60 * 1000,
      retry: (failureCount: number, err: Error) => {
        const msg = String(err?.message || '').toLowerCase();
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
      retryDelay: 600,
      refetchOnReconnect: true,
      refetchOnWindowFocus: false,
    })),
  });

  const categoryQueriesRef = useRef(categoryQueries);
  categoryQueriesRef.current = categoryQueries;

  const sectionsSignature = categoryQueries
    .map(
      q =>
        `${q.status}:${q.fetchStatus}:${q.dataUpdatedAt}:${q.errorUpdatedAt}:${q.data?.Posts?.length ?? 0}`,
    )
    .join('|');

  const sections: HomeSectionState[] = useMemo(() => {
    if (catalog.length === 0) return [];
    return catalog.map((item, idx) => {
      const q = categoryQueriesRef.current[idx];
      return {
        title: item.title,
        filter: item.filter,
        posts: q?.data?.Posts ?? EMPTY_POSTS,
        isLoading: Boolean(q?.isLoading),
        isRefetching: Boolean(q?.isFetching && !q?.isLoading),
        error: (q?.error as Error | null) ?? null,
        refetch: () => {
          resetRemoteBackendDiagnosticState();
          const current = categoryQueriesRef.current[idx];
          return current ? current.refetch() : Promise.resolve();
        },
      };
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [catalog, sectionsSignature]);

  const categories: HomePageData[] = useMemo(() => {
    if (sections.length === 0) return [];
    return sections.map(s => ({
      title: s.title,
      filter: s.filter,
      Posts: s.posts,
      error: s.error?.message,
    }));
  }, [sections]);

  const lastHeroRef = useRef<{sig: string; posts: Post[]}>({
    sig: '',
    posts: EMPTY_POSTS,
  });

  const heroPosts = useMemo(() => {
    const selected = selectHeroPosts(categories);
    const sig = selected.map(p => p.link).join('|');
    if (sig === lastHeroRef.current.sig) {
      return lastHeroRef.current.posts;
    }
    lastHeroRef.current = {sig, posts: selected};
    return selected;
  }, [categories]);

  const isCatalogLoading = catalogQuery.isLoading;
  const isAnySectionLoading = sections.some(s => s.isLoading);
  const isRefetching =
    catalogQuery.isRefetching || sections.some(s => s.isRefetching);

  const refetchCatalog = catalogQuery.refetch;
  const refetch = useCallback(async () => {
    resetRemoteBackendDiagnosticState();
    const catRes = await refetchCatalog();
    if (catRes.data && catRes.data.length > 0) {
      await Promise.allSettled(
        categoryQueriesRef.current.map(q => q.refetch()),
      );
    }
  }, [refetchCatalog]);

  return {
    catalog,
    sections,
    categories,
    heroPosts,
    heroPost: heroPosts[0] ?? null,
    isCatalogLoading,
    isLoading:
      isCatalogLoading ||
      (sections.length > 0 && sections.every(s => s.isLoading)),
    isAnySectionLoading,
    isRefetching,
    error: catalogQuery.error ?? null,
    refetch,
  };
};
