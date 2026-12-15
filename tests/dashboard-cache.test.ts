import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cachedSWR, invalidateDashboardCache } from '../lib/dashboard-cache';

describe('dashboard SWR cache', () => {
  beforeEach(() => {
    invalidateDashboardCache();
  });

  it('serves fresh values from cache and deduplicates concurrent loads', async () => {
    let calls = 0;
    const loader = vi.fn(async () => {
      calls += 1;
      await Promise.resolve();
      return { value: calls };
    });

    const [a, b] = await Promise.all([
      cachedSWR({ key: 'shopify:1d', ttlMs: 30_000, staleMs: 60_000, loader }),
      cachedSWR({ key: 'shopify:1d', ttlMs: 30_000, staleMs: 60_000, loader }),
    ]);

    expect(a).toEqual({ value: 1 });
    expect(b).toEqual({ value: 1 });
    expect(loader).toHaveBeenCalledTimes(1);

    const c = await cachedSWR({ key: 'shopify:1d', ttlMs: 30_000, staleMs: 60_000, loader });
    expect(c).toEqual({ value: 1 });
    expect(loader).toHaveBeenCalledTimes(1);
  });

  it('bypasses cache on forceRefresh and clears entries by prefix', async () => {
    let count = 0;
    const loader = vi.fn(async () => ++count);

    expect(await cachedSWR({ key: 'shopify:1d', ttlMs: 30_000, staleMs: 60_000, loader })).toBe(1);
    expect(await cachedSWR({ key: 'ebay:1d', ttlMs: 30_000, staleMs: 60_000, loader })).toBe(2);

    expect(await cachedSWR({ key: 'shopify:1d', ttlMs: 30_000, staleMs: 60_000, forceRefresh: true, loader })).toBe(3);

    invalidateDashboardCache('shopify:');
    expect(await cachedSWR({ key: 'shopify:1d', ttlMs: 30_000, staleMs: 60_000, loader })).toBe(4);
    expect(await cachedSWR({ key: 'ebay:1d', ttlMs: 30_000, staleMs: 60_000, loader })).toBe(2);
  });

  it('does not cache values rejected by shouldCache', async () => {
    let count = 0;
    const loader = vi.fn(async () => ({ status: count++ === 0 ? 'error' : 'ok', n: count }));

    const first = await cachedSWR({
      key: 'etsy:1d',
      ttlMs: 30_000,
      staleMs: 60_000,
      shouldCache: (v) => v.status === 'ok',
      loader,
    });
    const second = await cachedSWR({
      key: 'etsy:1d',
      ttlMs: 30_000,
      staleMs: 60_000,
      shouldCache: (v) => v.status === 'ok',
      loader,
    });

    expect(first.status).toBe('error');
    expect(second.status).toBe('ok');
    expect(loader).toHaveBeenCalledTimes(2);
  });
});
