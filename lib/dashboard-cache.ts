/**
 * Lightweight in-memory stale-while-revalidate cache for dashboard and operations feeds.
 * Keeps Render's 512MB container memory bounded while eliminating redundant live
 * Shopify / eBay / Etsy calls on refreshes and tab switches.
 */

interface CacheEntry<T> {
  value: T;
  storedAt: number;
  freshUntil: number;
  staleUntil: number;
}

const MAX_ENTRIES = 200;
const store = new Map<string, CacheEntry<unknown>>();
const inflight = new Map<string, Promise<unknown>>();

function evictIfNeeded() {
  if (store.size <= MAX_ENTRIES) return;
  const now = Date.now();
  for (const [key, entry] of store) {
    if (entry.staleUntil <= now) store.delete(key);
  }
  while (store.size > MAX_ENTRIES) {
    const oldest = store.keys().next().value;
    if (oldest === undefined) break;
    store.delete(oldest);
  }
}

export interface CachedSWRParams<T> {
  key: string;
  ttlMs: number;
  staleMs: number;
  forceRefresh?: boolean;
  shouldCache?: (value: T) => boolean;
  loader: () => Promise<T>;
}

export async function cachedSWR<T>({
  key,
  ttlMs,
  staleMs,
  forceRefresh = false,
  shouldCache = () => true,
  loader,
}: CachedSWRParams<T>): Promise<T> {
  const now = Date.now();
  const existing = store.get(key) as CacheEntry<T> | undefined;

  if (!forceRefresh && existing && now < existing.freshUntil) {
    return existing.value;
  }

  const runLoader = (): Promise<T> => {
    const pending = inflight.get(key) as Promise<T> | undefined;
    if (pending) return pending;

    const promise = loader()
      .then((value) => {
        if (shouldCache(value)) {
          const ts = Date.now();
          store.set(key, {
            value,
            storedAt: ts,
            freshUntil: ts + ttlMs,
            staleUntil: ts + ttlMs + staleMs,
          });
          evictIfNeeded();
        }
        return value;
      })
      .finally(() => {
        if (inflight.get(key) === promise) {
          inflight.delete(key);
        }
      });

    inflight.set(key, promise);
    return promise;
  };

  if (!forceRefresh && existing && now < existing.staleUntil) {
    void runLoader().catch(() => undefined);
    return existing.value;
  }

  return runLoader();
}

export function invalidateDashboardCache(prefix?: string): void {
  if (!prefix) {
    store.clear();
    return;
  }
  for (const key of store.keys()) {
    if (key.startsWith(prefix)) store.delete(key);
  }
}
