import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ShopifyClient } from '../lib/shopify/client';
import { listLowStockItems } from '../lib/queries/ops';
import type { PrismaClient } from '@prisma/client';

vi.mock('../lib/shopify/config', () => ({
  resolveShopifyConfig: async () => ({ shop: 'sample.myshopify.com', token: 'fixture', version: '2026-04' }),
  invalidateShopifyConfigCache: vi.fn(),
}));
vi.mock('../lib/queries/app-settings', () => ({ getAppSettings: async () => null }));
vi.mock('../lib/logger', () => ({ log: { warn: vi.fn() } }));

const denied = { message: 'Access denied for fulfillmentOrders', extensions: { code: 'ACCESS_DENIED' } };
const fixture = (nodes: unknown[], next = false) => ({
  data: { orders: { nodes, pageInfo: { hasNextPage: next, endCursor: next ? 'next' : null } } },
});
const due = '2026-12-16T17:00:00Z';
const order = {
  id: 'order1',
  name: '#1',
  createdAt: '2026-12-12T12:00:00Z',
  displayFinancialStatus: 'PAID',
  displayFulfillmentStatus: 'UNFULFILLED',
  tags: [],
  lineItems: {
    nodes: [{ id: 'line1', title: 'Caddy', requiresShipping: true, unfulfilledQuantity: 1 }],
    pageInfo: { hasNextPage: false },
  },
};
const dated = {
  ...order,
  fulfillmentOrders: {
    nodes: [
      {
        id: 'fo1',
        status: 'OPEN',
        fulfillBy: due,
        lineItems: {
          nodes: [{ lineItem: { id: 'line1' }, remainingQuantity: 1 }],
          pageInfo: { hasNextPage: false },
        },
      },
    ],
    pageInfo: { hasNextPage: false },
  },
};
let calls: string[];
let responses: unknown[];
beforeEach(() => {
  calls = [];
  responses = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url, init) => {
      const query = JSON.parse(init.body).query;
      calls.push(query);
      if (!responses.length) throw new Error('Unexpected request');
      return Response.json(responses.shift());
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());
describe('Shopify reconnect', () => {
  it('skips inaccessible fields only for the current sync and checks again without a restart', async () => {
    const client = new ShopifyClient();
    responses = [{ errors: [denied] }, fixture([order], true), fixture([order]), fixture([dated])];
    for await (const _ of client.paginateOrders(undefined)) {
      /* drain every page */
    }
    const fresh = await client.paginateOrders(undefined).next();
    expect(calls.map((q) => q.includes('fulfillmentOrders('))).toEqual([true, false, false, true]);
    expect(fresh.value?.nodes[0].fulfillmentOrders?.nodes[0].fulfillBy).toBe(due);
  });
  it('preserves partial order quantities and retries dates on the next production refresh', async () => {
    const client = new ShopifyClient();
    responses = [{ ...fixture([order]), errors: [denied] }, fixture([dated])];
    const partial = await client.pendingProduction();
    expect(partial.orders[0].lines[0].qty).toBe(1);
    expect(partial.warnings.join(' ')).toMatch(/fulfillment dates unavailable/);
    const fresh = await client.pendingProduction();
    expect(calls.map((q) => q.includes('fulfillmentOrders('))).toEqual([true, true]);
    expect(fresh.warnings).toEqual([]);
    expect(fresh.orders[0].lines[0].due).toBe('2026-12-16');
  });
  it('does not hide an unrelated query error behind the fallback', async () => {
    responses = [{ errors: [denied, { message: 'Invalid other field' }] }];
    await expect(new ShopifyClient().pendingProduction()).rejects.toThrow('Invalid other field');
    expect(calls).toHaveLength(1);
  });
  it('checks the connection without asking the Admin API for Shop.brand', async () => {
    responses = [{ data: { shop: { name: 'Sample', myshopifyDomain: 'sample.myshopify.com' } } }];
    expect((await new ShopifyClient().testConnection()).shopName).toBe('Sample');
    expect(calls[0]).not.toMatch(/\bbrand\b/);
  });
  it('serializes the low-stock threshold when Prisma returns a bigint', async () => {
    const db = {
      $queryRaw: async () => [{ id: 'item', threshold: BigInt(5), available: 1, costBasis: null }],
    } as unknown as PrismaClient;
    const rows = await listLowStockItems(db);
    expect(JSON.parse(JSON.stringify(rows))[0].threshold).toBe(5);
  });
});
