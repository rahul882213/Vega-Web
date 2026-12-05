import {mainStorage, cacheStorage} from './StorageService';

export interface ProviderSource {
  author: string;
  url: string;
  isDefault?: boolean;
  isPrivate?: boolean;
}

export interface ProviderExtension {
  value: string;
  display_name: string;
  version: string;
  icon?: string;
  disabled: boolean;
  type: string;
  category?: string;
  installed: boolean;
  source: ProviderSource;
  path?: string;
  installedAt?: number;
  lastUpdated?: number;
}

export interface ProviderModule {
  value: string;
  sourceAuthor: string;
  version: string;
  modules: {
    posts?: string;
    meta?: string;
    stream?: string;
    catalog?: string;
    episodes?: string;
    settings?: string;
  };
  cachedAt: number;
}

export enum ExtensionKeys {
  INSTALLED_PROVIDERS = 'installedProviders',
  AVAILABLE_PROVIDERS = 'availableProviders',
  PROVIDER_MODULES = 'providerModules',
  MANIFEST_CACHE = 'manifestCache',
  LAST_MANIFEST_FETCH = 'lastManifestFetch',
  PROVIDER_SOURCES = 'providerSources',
  DEFAULT_SOURCE_SEEDED = 'defaultZendaCrossSeeded',
}

export const ZENDA_CROSS_DEFAULT_SOURCE: ProviderSource = {
  author: 'Zenda-Cross',
  url: 'https://raw.githubusercontent.com/Zenda-Cross/vega-providers/refs/heads/main',
  isDefault: true,
  isPrivate: false,
};

export const isSameSource = (
  a?: ProviderSource,
  b?: ProviderSource,
): boolean => {
  if (!a || !b) {
    return false;
  }
  return a.author.toLowerCase() === b.author.toLowerCase();
};

const MODULE_DB_NAME = 'vega_provider_modules_db';
const MODULE_DB_VERSION = 1;
const MODULE_STORE_NAME = 'modules';

interface StoredProviderModule extends ProviderModule {
  id: string;
}

const makeModuleKey = (providerValue: string, sourceAuthor?: string): string =>
  `${(sourceAuthor || 'default').trim().toLowerCase()}::${providerValue.trim().toLowerCase()}`;

export class ExtensionStorage {
  private moduleCache = new Map<string, ProviderModule>();
  private dbPromise: Promise<IDBDatabase | null> | null = null;
  private readyPromise: Promise<void> | null = null;

  constructor() {
    this.ensureDefaultZendaCrossSource();
    this.hydrateLegacyModulesIntoMemory();
  }

  private hydrateLegacyModulesIntoMemory(): void {
    try {
      const legacy =
        cacheStorage.getArray<ProviderModule>(ExtensionKeys.PROVIDER_MODULES) ||
        [];
      for (const mod of legacy) {
        if (mod?.value) {
          this.moduleCache.set(
            makeModuleKey(mod.value, mod.sourceAuthor),
            mod,
          );
        }
      }
    } catch {
      // Ignore corrupt legacy cache
    }
  }

  private openModuleDb(): Promise<IDBDatabase | null> {
    if (this.dbPromise) {
      return this.dbPromise;
    }
    this.dbPromise = new Promise<IDBDatabase | null>(resolve => {
      if (typeof indexedDB === 'undefined') {
        resolve(null);
        return;
      }
      try {
        const req = indexedDB.open(MODULE_DB_NAME, MODULE_DB_VERSION);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(MODULE_STORE_NAME)) {
            db.createObjectStore(MODULE_STORE_NAME, {keyPath: 'id'});
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
    return this.dbPromise;
  }

  private async writeModuleToDb(moduleData: ProviderModule): Promise<void> {
    try {
      const db = await this.openModuleDb();
      if (!db) return;
      await new Promise<void>(resolve => {
        const tx = db.transaction(MODULE_STORE_NAME, 'readwrite');
        const store = tx.objectStore(MODULE_STORE_NAME);
        const record: StoredProviderModule = {
          ...moduleData,
          id: makeModuleKey(moduleData.value, moduleData.sourceAuthor),
        };
        store.put(record);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
        tx.onabort = () => resolve();
      });
    } catch {
      // Ignore IndexedDB write failures
    }
  }

  private async deleteModuleFromDb(
    providerValue: string,
    sourceAuthor?: string,
  ): Promise<void> {
    try {
      const db = await this.openModuleDb();
      if (!db) return;
      await new Promise<void>(resolve => {
        const tx = db.transaction(MODULE_STORE_NAME, 'readwrite');
        const store = tx.objectStore(MODULE_STORE_NAME);
        if (sourceAuthor) {
          store.delete(makeModuleKey(providerValue, sourceAuthor));
        } else {
          const req = store.getAllKeys();
          req.onsuccess = () => {
            const suffix = `::${providerValue.trim().toLowerCase()}`;
            for (const key of req.result || []) {
              if (typeof key === 'string' && key.endsWith(suffix)) {
                store.delete(key);
              }
            }
          };
        }
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
        tx.onabort = () => resolve();
      });
    } catch {
      // Ignore IndexedDB delete failures
    }
  }

  private async clearModuleDb(): Promise<void> {
    try {
      const db = await this.openModuleDb();
      if (!db) return;
      await new Promise<void>(resolve => {
        const tx = db.transaction(MODULE_STORE_NAME, 'readwrite');
        tx.objectStore(MODULE_STORE_NAME).clear();
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
        tx.onabort = () => resolve();
      });
    } catch {
      // Ignore IndexedDB clear failures
    }
  }

  ready(): Promise<void> {
    if (this.readyPromise) {
      return this.readyPromise;
    }
    this.readyPromise = (async () => {
      const db = await this.openModuleDb();
      if (db) {
        const records = await new Promise<StoredProviderModule[]>(resolve => {
          try {
            const tx = db.transaction(MODULE_STORE_NAME, 'readonly');
            const req = tx.objectStore(MODULE_STORE_NAME).getAll();
            req.onsuccess = () =>
              resolve(
                Array.isArray(req.result)
                  ? (req.result as StoredProviderModule[])
                  : [],
              );
            req.onerror = () => resolve([]);
          } catch {
            resolve([]);
          }
        });
        for (const rec of records) {
          if (rec?.value) {
            const key = makeModuleKey(rec.value, rec.sourceAuthor);
            const existing = this.moduleCache.get(key);
            if (!existing || (rec.cachedAt || 0) >= (existing.cachedAt || 0)) {
              const {id: _id, ...moduleOnly} = rec;
              this.moduleCache.set(key, moduleOnly);
            }
          }
        }
      }

      // Migrate any legacy modules from localStorage into IndexedDB and reclaim quota
      const legacy =
        cacheStorage.getArray<ProviderModule>(ExtensionKeys.PROVIDER_MODULES) ||
        [];
      if (legacy.length > 0) {
        await Promise.allSettled(
          legacy
            .filter(mod => mod?.value)
            .map(mod => {
              const key = makeModuleKey(mod.value, mod.sourceAuthor);
              if (!this.moduleCache.has(key)) {
                this.moduleCache.set(key, mod);
              }
              return this.writeModuleToDb(this.moduleCache.get(key) || mod);
            }),
        );
        cacheStorage.delete(ExtensionKeys.PROVIDER_MODULES);
      }
    })();
    return this.readyPromise;
  }

  constructorInitDone(): void {
    // Reserved helper
  }

  private ensureDefaultZendaCrossSource(): void {
    if (!mainStorage.getBool(ExtensionKeys.DEFAULT_SOURCE_SEEDED, false)) {
      mainStorage.setBool(ExtensionKeys.DEFAULT_SOURCE_SEEDED, true);
      const existing =
        mainStorage.getArray<ProviderSource>(ExtensionKeys.PROVIDER_SOURCES) ||
        [];
      if (existing.length === 0) {
        mainStorage.setArray(ExtensionKeys.PROVIDER_SOURCES, [
          ZENDA_CROSS_DEFAULT_SOURCE,
        ]);
      }
    }
  }

  getProviderSources(): ProviderSource[] {
    return (
      mainStorage.getArray<ProviderSource>(ExtensionKeys.PROVIDER_SOURCES) || []
    );
  }

  setProviderSources(sources: ProviderSource[]): void {
    mainStorage.setArray(ExtensionKeys.PROVIDER_SOURCES, sources);
  }

  addProviderSource(
    author: string,
    url: string,
    isPrivate: boolean = false,
  ): void {
    const trimmedAuthor = author.trim();
    const trimmedUrl = url.trim().replace(/\/+$/, '');
    if (!trimmedAuthor || !trimmedUrl) {
      return;
    }

    const sources = this.getProviderSources();
    const existingIndex = sources.findIndex(
      s => s.author.toLowerCase() === trimmedAuthor.toLowerCase(),
    );
    const shouldBeDefault = sources.length === 0;

    if (existingIndex >= 0) {
      sources[existingIndex] = {
        ...sources[existingIndex],
        author: trimmedAuthor,
        url: trimmedUrl,
        isPrivate: isPrivate ?? sources[existingIndex].isPrivate,
      };
    } else {
      sources.push({
        author: trimmedAuthor,
        url: trimmedUrl,
        isDefault: shouldBeDefault,
        isPrivate,
      });
    }

    this.setProviderSources(sources);
  }

  removeProviderSource(author: string): void {
    let sources = this.getProviderSources().filter(
      s => s.author.toLowerCase() !== author.toLowerCase(),
    );
    if (sources.length > 0 && !sources.some(s => s.isDefault)) {
      sources[0].isDefault = true;
    }
    this.setProviderSources(sources);
    mainStorage.delete(`${ExtensionKeys.AVAILABLE_PROVIDERS}_${author}`);
    cacheStorage.delete(`${ExtensionKeys.MANIFEST_CACHE}_${author}`);
  }

  setDefaultProviderSource(author: string): void {
    const sources = this.getProviderSources().map(source => ({
      ...source,
      isDefault: source.author.toLowerCase() === author.toLowerCase(),
    }));
    this.setProviderSources(sources);
  }

  getDefaultProviderSource(): ProviderSource | undefined {
    const sources = this.getProviderSources();
    return sources.find(s => s.isDefault) || sources[0];
  }

  getInstalledProviders(): ProviderExtension[] {
    return (
      mainStorage.getArray<ProviderExtension>(
        ExtensionKeys.INSTALLED_PROVIDERS,
      ) || []
    );
  }

  setInstalledProviders(providers: ProviderExtension[]): void {
    mainStorage.setArray(ExtensionKeys.INSTALLED_PROVIDERS, providers);
  }

  getAvailableProviders(sourceAuthor?: string): ProviderExtension[] {
    const targetAuthor =
      sourceAuthor || this.getDefaultProviderSource()?.author;
    if (!targetAuthor) {
      return [];
    }
    return (
      mainStorage.getArray<ProviderExtension>(
        `${ExtensionKeys.AVAILABLE_PROVIDERS}_${targetAuthor}`,
      ) || []
    );
  }

  setAvailableProviders(
    sourceAuthor: string,
    providers: ProviderExtension[],
  ): void {
    if (!sourceAuthor) {
      return;
    }
    mainStorage.setArray(
      `${ExtensionKeys.AVAILABLE_PROVIDERS}_${sourceAuthor}`,
      providers,
    );
  }

  installProvider(provider: ProviderExtension): void {
    const installed = this.getInstalledProviders();
    const existingIndex = installed.findIndex(
      p =>
        p.value === provider.value && isSameSource(p.source, provider.source),
    );

    const updatedProvider: ProviderExtension = {
      ...provider,
      installed: true,
      installedAt:
        existingIndex >= 0 ? installed[existingIndex].installedAt : Date.now(),
      lastUpdated: Date.now(),
    };

    if (existingIndex >= 0) {
      installed[existingIndex] = updatedProvider;
    } else {
      installed.push(updatedProvider);
    }

    this.setInstalledProviders(installed);
  }

  uninstallProvider(providerValue: string, sourceAuthor?: string): void {
    const installed = this.getInstalledProviders().filter(p => {
      if (p.value !== providerValue) {
        return true;
      }
      if (!sourceAuthor) {
        return false;
      }
      return p.source?.author?.toLowerCase() !== sourceAuthor.toLowerCase();
    });
    this.setInstalledProviders(installed);
    this.removeProviderModules(providerValue, sourceAuthor);
  }

  updateProviderVersion(
    providerValue: string,
    newVersion: string,
    sourceAuthor?: string,
  ): void {
    const installed = this.getInstalledProviders();
    const provider = installed.find(
      p =>
        p.value === providerValue &&
        (!sourceAuthor ||
          p.source?.author?.toLowerCase() === sourceAuthor.toLowerCase()),
    );

    if (provider) {
      provider.version = newVersion;
      provider.lastUpdated = Date.now();
      this.setInstalledProviders(installed);
    }
  }

  isProviderInstalled(providerValue: string, sourceAuthor?: string): boolean {
    const installed = this.getInstalledProviders();
    return installed.some(
      p =>
        p.value === providerValue &&
        p.installed &&
        (!sourceAuthor ||
          p.source?.author?.toLowerCase() === sourceAuthor.toLowerCase()),
    );
  }

  getProviderModules(
    providerValue: string,
    sourceAuthor?: string,
  ): ProviderModule | undefined {
    if (sourceAuthor) {
      const direct = this.moduleCache.get(
        makeModuleKey(providerValue, sourceAuthor),
      );
      if (direct) return direct;
    }
    const candidates = Array.from(this.moduleCache.values()).filter(
      m => m.value === providerValue,
    );
    if (candidates.length === 0) {
      return undefined;
    }
    if (sourceAuthor) {
      return candidates.find(
        m => m.sourceAuthor?.toLowerCase() === sourceAuthor.toLowerCase(),
      );
    }
    return candidates.sort((a, b) => b.cachedAt - a.cachedAt)[0];
  }

  getAllProviderModules(): ProviderModule[] {
    return Array.from(this.moduleCache.values());
  }

  cacheProviderModules(moduleData: ProviderModule): void {
    const key = makeModuleKey(moduleData.value, moduleData.sourceAuthor);
    this.moduleCache.set(key, moduleData);
    cacheStorage.delete(ExtensionKeys.PROVIDER_MODULES);
    void this.writeModuleToDb(moduleData);
  }

  removeProviderModules(providerValue: string, sourceAuthor?: string): void {
    for (const [key, mod] of Array.from(this.moduleCache.entries())) {
      if (mod.value !== providerValue) continue;
      if (
        !sourceAuthor ||
        mod.sourceAuthor?.toLowerCase() === sourceAuthor.toLowerCase()
      ) {
        this.moduleCache.delete(key);
      }
    }
    void this.deleteModuleFromDb(providerValue, sourceAuthor);
  }

  getManifestCache(sourceAuthor?: string): ProviderExtension[] {
    const targetAuthor =
      sourceAuthor || this.getDefaultProviderSource()?.author;
    if (!targetAuthor) {
      return [];
    }
    return (
      cacheStorage.getArray<ProviderExtension>(
        `${ExtensionKeys.MANIFEST_CACHE}_${targetAuthor}`,
      ) || []
    );
  }

  setManifestCache(
    sourceAuthor: string,
    manifest: ProviderExtension[],
  ): void {
    if (!sourceAuthor) {
      return;
    }
    cacheStorage.setArray(
      `${ExtensionKeys.MANIFEST_CACHE}_${sourceAuthor}`,
      manifest,
    );
    cacheStorage.setNumber(
      `${ExtensionKeys.LAST_MANIFEST_FETCH}_${sourceAuthor}`,
      Date.now(),
    );
  }

  getLastManifestFetch(sourceAuthor?: string): number {
    const targetAuthor =
      sourceAuthor || this.getDefaultProviderSource()?.author;
    if (!targetAuthor) {
      return 0;
    }
    return (
      cacheStorage.getNumber(
        `${ExtensionKeys.LAST_MANIFEST_FETCH}_${targetAuthor}`,
      ) || 0
    );
  }

  shouldRefreshManifest(sourceAuthor?: string): boolean {
    const lastFetch = this.getLastManifestFetch(sourceAuthor);
    const oneHour = 60 * 60 * 1000;
    return Date.now() - lastFetch > oneHour;
  }

  getProvidersNeedingUpdate(sourceAuthor?: string): ProviderExtension[] {
    const installed = this.getInstalledProviders();
    const sources = this.getProviderSources();
    const availablePool: ProviderExtension[] = [];

    if (sourceAuthor) {
      availablePool.push(...this.getAvailableProviders(sourceAuthor));
    } else {
      sources.forEach(source => {
        availablePool.push(...this.getAvailableProviders(source.author));
      });
    }

    return installed.filter(installedProvider => {
      if (
        sourceAuthor &&
        installedProvider.source?.author?.toLowerCase() !==
          sourceAuthor.toLowerCase()
      ) {
        return false;
      }
      const availableProvider = availablePool.find(
        p =>
          p.value === installedProvider.value &&
          isSameSource(p.source, installedProvider.source),
      );
      if (!availableProvider) {
        return false;
      }
      return availableProvider.version !== installedProvider.version;
    });
  }

  clearAll(): void {
    const sources = this.getProviderSources();
    sources.forEach(source => {
      mainStorage.delete(`${ExtensionKeys.AVAILABLE_PROVIDERS}_${source.author}`);
      cacheStorage.delete(`${ExtensionKeys.MANIFEST_CACHE}_${source.author}`);
      cacheStorage.delete(
        `${ExtensionKeys.LAST_MANIFEST_FETCH}_${source.author}`,
      );
    });
    mainStorage.delete(ExtensionKeys.INSTALLED_PROVIDERS);
    mainStorage.delete(ExtensionKeys.PROVIDER_SOURCES);
    cacheStorage.delete(ExtensionKeys.PROVIDER_MODULES);
    this.moduleCache.clear();
    void this.clearModuleDb();
  }
}

export const extensionStorage = new ExtensionStorage();
