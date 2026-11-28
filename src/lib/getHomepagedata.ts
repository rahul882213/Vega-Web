import {Catalog, Post} from './providers/types';
import {ProviderExtension} from './storage/extensionStorage';
import {providerManager} from './services/ProviderManager';
import {debugLogFailure, debugLogStart, debugLogSuccess} from './debugLogger';

export interface HomePageData {
  title: string;
  Posts: Post[];
  filter: string;
  error?: string;
}

export const fetchProviderCatalog = async (
  activeProvider: ProviderExtension,
  signal?: AbortSignal,
): Promise<Catalog[]> => {
  const startedAt = debugLogStart('homeCatalog', activeProvider.value, {
    author: activeProvider.source?.author,
  });
  try {
    const catalog = await providerManager.getCatalogAsync({
      providerValue: activeProvider.value,
      sourceAuthor: activeProvider.source?.author,
      signal,
    });
    if (!catalog || catalog.length === 0) {
      throw new Error(
        `No categories found for ${activeProvider.display_name || activeProvider.value}`,
      );
    }
    debugLogSuccess('homeCatalog', activeProvider.value, startedAt, {
      categories: catalog.length,
    });
    return catalog;
  } catch (err) {
    debugLogFailure('homeCatalog', activeProvider.value, startedAt, err);
    throw err;
  }
};

export const fetchProviderCategoryPosts = async (
  activeProvider: ProviderExtension,
  item: Catalog,
  signal: AbortSignal,
): Promise<HomePageData> => {
  const startedAt = debugLogStart('homeSection', activeProvider.value, {
    section: item.title,
    filter: item.filter,
  });
  let lastError: unknown;

  for (let attempt = 0; attempt < 2; attempt++) {
    if (signal.aborted) {
      throw new Error('Request aborted');
    }
    try {
      const data = await providerManager.getPosts({
        filter: item.filter,
        page: 1,
        providerValue: activeProvider.value,
        sourceAuthor: activeProvider.source?.author,
        signal,
      });
      const posts = Array.isArray(data) ? data : [];
      if (posts.length > 0 || attempt === 1) {
        debugLogSuccess('homeSection', activeProvider.value, startedAt, {
          section: item.title,
          posts: posts.length,
        });
        return {
          title: item.title,
          Posts: posts,
          filter: item.filter,
        };
      }
    } catch (error) {
      lastError = error;
      const errMsg = String(
        error instanceof Error ? error.message : error || '',
      ).toLowerCase();
      const nonRetryable =
        signal.aborted ||
        errMsg.includes('timed out') ||
        errMsg.includes('timeout') ||
        errMsg.includes('aborted') ||
        errMsg.includes('suspended') ||
        errMsg.includes('503');
      if (nonRetryable || attempt === 1) {
        debugLogFailure('homeSection', activeProvider.value, startedAt, error, {
          section: item.title,
        });
        throw error instanceof Error ? error : new Error('Failed to load section');
      }
    }
    await new Promise(resolve => globalThis.setTimeout(resolve, 250));
  }

  if (lastError) {
    throw lastError instanceof Error ? lastError : new Error('Failed to load section');
  }
  return {title: item.title, Posts: [], filter: item.filter};
};

export const getHomePageData = async (
  activeProvider: ProviderExtension,
  signal: AbortSignal,
): Promise<HomePageData[]> => {
  const catalog = await fetchProviderCatalog(activeProvider, signal);
  if (catalog.length === 0 || signal.aborted) {
    return [];
  }

  const results: HomePageData[] = new Array(catalog.length);
  const concurrency = 4;
  let nextIdx = 0;

  const workers = Array.from(
    {length: Math.min(concurrency, catalog.length)},
    async () => {
      while (nextIdx < catalog.length && !signal.aborted) {
        const current = nextIdx++;
        const item = catalog[current];
        try {
          results[current] = await fetchProviderCategoryPosts(
            activeProvider,
            item,
            signal,
          );
        } catch (error) {
          results[current] = {
            title: item.title,
            Posts: [],
            filter: item.filter,
            error: error instanceof Error ? error.message : 'Failed to load',
          };
        }
      }
    },
  );

  await Promise.all(workers);
  const finalResults = results.filter(Boolean);
  const allEmptyWithErrors =
    finalResults.length > 0 &&
    finalResults.every(cat => cat.Posts.length === 0 && Boolean(cat.error));
  if (allEmptyWithErrors) {
    throw new Error(
      finalResults.find(cat => cat.error)?.error ||
        'Failed to load content from provider',
    );
  }
  return finalResults;
};
