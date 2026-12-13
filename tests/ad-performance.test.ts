import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import {
  aggregate,
  byCampaign,
  byPlatform,
  datesEnding,
  money,
  overview,
  rates,
  type Performance,
  type Result,
  type Snapshot,
} from '@/lib/ad-performance/report';
import { comparison, differences } from '@/lib/ad-performance/compare';
import { getXAccess, pkce, exchange } from '@/lib/ad-performance/grant';
import { shopReport } from '@/lib/ad-performance/shopify';
import { metaReport, purchasePair } from '@/lib/ad-performance/meta';
import { xReport, xRange, xMetrics } from '@/lib/ad-performance/x';
import { canView, collect, present, schedule } from '@/lib/ad-performance/sync';
import { buildAuthorizeUrl } from '@/lib/shopify/oauth';
import { env } from '@/lib/env';
import prisma from '@/lib/prisma';

const days = datesEnding('2026-01-03', 3);
const zone = 'America/New_York';
const data: Snapshot = {
  zone,
  net: {},
  rows: days.map((day, i) => ({
    day,
    id: 'ad',
    name: 'Winter',
    spend: (i + 1) * 10_000_000,
    purchases: 2,
    sales: 50_000_000,
  })),
};
const result = (): Result => ({
  stale: false,
  data: structuredClone(data),
  at: '2026-01-04T12:00:00Z',
  issue: null,
});
const response = (body: unknown) => Response.json(body);
const fetcher = vi.fn();
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-02-01T12:00:00Z'));
  vi.stubGlobal('fetch', fetcher.mockReset());
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('read-only performance', () => {
  it('computes weighted CPA and ROAS without dividing by zero', () => {
    const total = byPlatform(result(), days);
    expect(rates(total)).toEqual({ cpa: 10_000_000, roas: 2.5 });
    expect(rates({ spend: 0, purchases: 0, sales: 0 })).toEqual({ cpa: null, roas: null });
    expect(money(12_349_900, true)).toBe('$12.34');
    expect(money(12_349_900)).toBe('$12.35');
  });
  it('only combines spend, leaves net independent, preserves explicit zero and fails closed on gaps', () => {
    const report: Performance = {
      days,
      sources: { x: result(), meta: result(), shop: result(), net: result() },
    };
    const { x, meta, net } = report.sources;
    net.data!.net = { [days[0]]: 25_000_000, [days[1]]: -10_000_000, [days[2]]: 0 };
    expect(overview(report, days)).toEqual({ spend: 180_000_000, net: 15_000_000 });
    x.data!.rows[0].sales = null;
    expect(overview(report, days).spend).toBe(180_000_000);
    expect(byPlatform(x, days).sales).toBeNull();
    meta.stale = true;
    expect(overview(report, days)).toEqual({ spend: null, net: 15_000_000 });
    meta.stale = false;
    meta.data!.rows.pop();
    expect(overview(report, days).spend).toBeNull();
    net.stale = true;
    expect(overview(report, days.slice(0, 1))).toEqual({ spend: 30_000_000, net: null });
    expect(aggregate([]).spend).toBeNull();
  });
  it('keeps campaigns apart by id across renames and repeated names', () => {
    const r = result();
    r.data!.rows[2].name = 'Updated';
    r.data!.rows.push({ ...data.rows[0], id: 'other' });
    expect(byCampaign(r, days).map((c) => [c.name, c.rows.length])).toEqual([
      ['Updated', 3],
      ['Winter', 1],
    ]);
  });
  it('restricts the install to its one reporting owner', () => {
    vi.stubEnv('EBAY_ALLOWED_USERS', 'seller,other');
    vi.stubEnv('AD_REPORT_OWNER', '');
    expect(canView({ username: 'seller', accountId: 'user' })).toBe(false);
    vi.stubEnv('AD_REPORT_OWNER', 'user');
    expect(canView({ username: 'seller', accountId: 'user' })).toBe(true);
    expect(canView({ username: 'other', accountId: 'second' })).toBe(false);
    expect(fetcher).not.toHaveBeenCalled();
  });
  it('uses completed Eastern calendar days across spring and fall clock changes', () => {
    const run = schedule(new Date('2026-03-08T10:05:00Z'));
    expect(run.start.toISOString()).toBe('2026-03-08T10:00:00.000Z');
    expect(run.days.at(-1)).toBe('2026-03-07');
    expect(schedule(new Date('2026-11-01T10:59:00Z')).due.toISOString()).toBe('2026-10-31T10:00:00.000Z');
    expect(xRange(['2026-11-01'], zone)).toEqual({
      start_time: '2026-11-01T04:00:00Z',
      end_time: '2026-11-02T05:00:00Z',
    });
    expect(xRange(['2026-03-08'], zone).end_time).toBe('2026-03-09T04:00:00Z');
  });
  it('keeps last good data visible but stale on age or a later failed attempt', () => {
    const row = {
      workspace: 'user',
      account: '1',
      source: 'x',
      snapshot: data,
      successAt: new Date('2026-01-04T12:00:00Z'),
      triedAt: null,
      error: null,
      lease: null,
      nextTry: new Date(),
    };
    expect(present(row, new Date('2026-01-04T10:00:00Z')).stale).toBe(false);
    expect(present(row, new Date('2026-01-05T10:00:00Z')).stale).toBe(true);
    const display = present({ ...row, error: 'server-private-message' }, new Date(1));
    expect(display.stale).toBe(true);
    expect(display.data).toEqual(data);
    expect(display.issue).not.toContain('private');
  });
  it('skips a claimed run and never replaces the good window with an empty response', async () => {
    vi.spyOn(prisma.adReport, 'createMany').mockResolvedValue({ count: 1 });
    const writes = vi
      .spyOn(prisma.adReport, 'updateMany')
      .mockResolvedValueOnce({ count: 0 })
      .mockResolvedValue({ count: 1 });
    const pull = vi.fn().mockResolvedValue({ zone, net: {}, rows: [] });
    const key = { source: 'x' as const, account: 'test', workspace: 'seller' };
    await collect(key, new Date(), new Date(), pull);
    expect(pull).not.toHaveBeenCalled();
    await collect(key, new Date(), new Date(), pull);
    const last = writes.mock.calls.at(-1)?.[0]?.data;
    expect(last).not.toHaveProperty('snapshot');
    expect(last).toMatchObject({ error: 'incomplete', lease: null });
  });
});

describe('provider contracts', () => {
  it('selects one purchase aggregate without summing aliases or assuming missing actions are zero', () => {
    const actions = ['omni_purchase', 'purchase', 'offsite_conversion.fb_pixel_purchase'].map(
      (action_type, i) => ({ action_type, value: String(i + 2) }),
    );
    expect(purchasePair(actions, actions)).toEqual({ purchases: 2, sales: 2_000_000 });
    expect(purchasePair([])).toEqual({ purchases: null, sales: null });
    expect(purchasePair([{ action_type: 'purchase', value: 0 }])).toEqual({ purchases: 0, sales: null });
  });
  it('pages Meta with an opaque cursor on the same origin and checks all daily IDs', async () => {
    const row = (d: string) => ({
      account_id: '55',
      date_start: d,
      date_stop: d,
      campaign_id: 'c',
      campaign_name: 'C',
      spend: '11.01',
    });
    fetcher
      .mockResolvedValueOnce(response({ account_id: '55', timezone_name: zone, currency: 'USD' }))
      .mockResolvedValueOnce(
        response({
          data: [row(days[0])],
          paging: { next: 'https://example.invalid/leak', cursors: { after: 'cursor' } },
        }),
      )
      .mockResolvedValueOnce(response({ data: [row(days[1])] }));
    const result = await metaReport(days, '55', 'fake-authorization');
    expect(result.rows).toHaveLength(2);
    expect(result.rows[0].spend).toBe(11_010_000);
    const url = new URL(fetcher.mock.calls[2][0]);
    expect(url.host).toBe('graph.facebook.com');
    expect(url.searchParams.get('after')).toBe('cursor');
    expect(url.searchParams.get('time_increment')).toBe('1');
    expect(url.searchParams.get('level')).toBe('campaign');
    expect(url.toString()).not.toContain('fake-authorization');
    expect(fetcher.mock.calls.every(([, args]) => !args.method && args.redirect === 'error')).toBe(true);
  });
  it('rejects currency mismatches and incomplete pagination', async () => {
    fetcher.mockResolvedValueOnce(response({ account_id: '55', timezone_name: zone, currency: 'EUR' }));
    await expect(metaReport(days, '55', 'token')).rejects.toMatchObject({ code: 'currency' });
    fetcher
      .mockResolvedValueOnce(response({ account_id: '55', timezone_name: zone, currency: 'USD' }))
      .mockResolvedValueOnce(response({ data: [], paging: { next: 'more' } }));
    await expect(metaReport(days, '55', 'token')).rejects.toMatchObject({ code: 'incomplete' });
  });
  it('decodes X purchase events, not item quantity, and preserves null sale amounts', () => {
    const metrics = {
      billed_charge_local_micro: [1234567, 0],
      conversion_purchases: {
        metric: [3, 0],
        post_engagement: [12, 0],
        post_view: [5, 0],
        order_quantity: [25, 0],
        sale_amount: [12.99, null],
      },
    };
    expect(xMetrics(metrics, 0, 2)).toEqual({ spend: 1234567, purchases: 3, sales: 12990000 });
    expect(xMetrics(metrics, 1, 2)).toEqual({ spend: 0, purchases: 0, sales: null });
    expect(() => xMetrics(metrics, 0, 1)).toThrow();
  });
  it('reads X in bounded campaign batches for every returned placement with no write calls', async () => {
    const ids = Array.from({ length: 21 }, (_, i) => 'id' + i);
    fetcher.mockImplementation(async (url: string) => {
      const { pathname, searchParams: q } = new URL(url);
      if (pathname.endsWith('active_entities'))
        return response({
          data: ids.map((entity_id) => ({ entity_id, placements: ['ALL_ON_TWITTER', 'SPOTLIGHT'] })),
        });
      if (pathname.endsWith('campaigns'))
        return response({
          data: q
            .get('campaign_ids')!
            .split(',')
            .map((id) => ({ id, name: id, currency: 'USD' })),
        });
      if (pathname.startsWith('/12/stats/')) {
        const batch = q.get('entity_ids')!.split(',');
        expect(batch.length).toBeLessThanOrEqual(20);
        return response({
          time_series_length: 3,
          data: batch.map((id) => ({
            id,
            id_data: [{ segment: null, metrics: { billed_charge_local_micro: [123, 234, 345] } }],
          })),
        });
      }
      return response({ data: { id: 'abc', timezone: zone } });
    });
    const snapshot = await xReport(days, 'abc', 'token');
    expect(snapshot.rows).toHaveLength(63);
    expect(snapshot.rows[0].spend).toBe(246);
    expect(
      fetcher.mock.calls.every(([url, args]) => url.startsWith('https://ads-api.x.com/12/') && !args.method),
    ).toBe(true);
  });
  it('requests only ads.read and offline.access and rotates encrypted single-use grants', async () => {
    vi.stubEnv('X_ADS_CLIENT_ID', 'id');
    vi.stubEnv('X_ADS_CLIENT_SECRET', 'secret');
    vi.stubEnv('X_ADS_ACCOUNT_ID', 'account');
    const auth = new URL(pkce().url);
    expect(auth.searchParams.get('scope')).toBe('ads.read offline.access');
    expect(auth.searchParams.get('code_challenge_method')).toBe('S256');
    const grant = {
      scope: 'ads.read offline.access',
      access_token: 'first-access',
      refresh_token: 'private-refresh',
      expires_in: 600,
    };
    fetcher
      .mockResolvedValueOnce(response(grant))
      .mockResolvedValueOnce(
        response({ ...grant, access_token: 'next-access', refresh_token: 'next-refresh' }),
      );
    const { sealed } = await exchange({});
    expect(sealed).not.toContain('private-refresh');
    const save = vi.fn().mockResolvedValue(undefined);
    expect(await getXAccess(sealed, save)).toBe('first-access');
    vi.setSystemTime(Date.now() + 600_000);
    expect(await getXAccess(sealed, save)).toBe('next-access');
    expect(save).toHaveBeenCalledOnce();
    expect(await getXAccess(save.mock.calls[0][0], save)).toBe('next-access');
    fetcher.mockResolvedValueOnce(response({ ...grant, scope: grant.scope + ' ads.write' }));
    await expect(exchange({})).rejects.toMatchObject({ code: 'access' });
  });
  it('preserves custom Shopify scopes and appends reporting access once', () => {
    const old = { scopes: env.SHOPIFY_SCOPES, id: env.SHOPIFY_CLIENT_ID };
    try {
      env.SHOPIFY_CLIENT_ID = 'test';
      env.SHOPIFY_SCOPES = 'read_orders,read_reports,read_analytics';
      const params = new URL(buildAuthorizeUrl('demo', 'state')).searchParams;
      expect(params.get('scope')).toBe(env.SHOPIFY_SCOPES);
      env.SHOPIFY_SCOPES = 'read_orders';
      expect(new URL(buildAuthorizeUrl('demo', 'state')).searchParams.get('scope')).toBe(
        'read_orders,read_reports',
      );
    } finally {
      env.SHOPIFY_CLIENT_ID = old.id;
      env.SHOPIFY_SCOPES = old.scopes;
    }
  });
  it('checks the actual Shopify installation and never treats denials or parse errors as data', async () => {
    const cfg = { shop: 'demo.myshopify.com', token: 'test', version: '2024-10' };
    const access = (handle: string) =>
      response({
        data: {
          shop: { ianaTimezone: zone, currencyCode: 'USD' },
          currentAppInstallation: { accessScopes: [{ handle }] },
        },
      });
    fetcher.mockResolvedValueOnce(access('read_analytics'));
    await expect(shopReport('net', days, cfg)).rejects.toMatchObject({ code: 'scope' });
    fetcher
      .mockResolvedValueOnce(access('read_reports'))
      .mockResolvedValueOnce(
        response({ data: { shopifyqlQuery: { parseErrors: ['no'], tableData: { rows: [] } } } }),
      );
    await expect(shopReport('shop', days, cfg)).rejects.toMatchObject({ code: 'incomplete' });
    fetcher
      .mockResolvedValueOnce(access('read_reports'))
      .mockResolvedValueOnce(
        response({
          data: {
            shopifyqlQuery: { parseErrors: [], tableData: { rows: [{ day: days[0], net_sales: '-4.25' }] } },
          },
        }),
      );
    const actual = await shopReport('net', days, cfg);
    expect(actual.net[days[0]]).toBe(-4250000);
    expect(fetcher.mock.calls[2][1].body).toContain('FROM shop_campaign_insights');
    expect(fetcher.mock.calls[4][1].body).toContain('FROM sales SHOW net_sales');
    expect(fetcher.mock.calls.every(([, args]) => JSON.parse(args.body).query.startsWith('query '))).toBe(
      true,
    );
  });
});

it('fails reconciliation on inconsistent dates, missing campaigns, account mismatch or a one-cent discrepancy', () => {
  const totals = (i: number) => ({
    spend: (i + 1) * 10,
    purchases: 2,
    sales: 50,
    cpa: (i + 1) * 5,
    roas: Number((5 / (i + 1)).toFixed(2)),
  });
  const network = {
    account: 'test',
    zone,
    days: Object.fromEntries(days.map((day, i) => [day, { ...totals(i), campaigns: { ad: totals(i) } }])),
  };
  const raw = { x: network, meta: network, shop: network, net: Object.fromEntries(days.map((d) => [d, 1])) };
  const ref = comparison(raw);
  expect(differences(ref, 'x', 'test', data)).toEqual([]);
  expect(differences(ref, 'x', 'other', data)).toHaveLength(1);
  ref.data.x.days[days[1]].spend += 0.01;
  expect(differences(ref, 'x', 'test', data)).toEqual([days[1] + ' spend']);
  ref.data.x.days[days[0]].campaigns = {};
  expect(differences(ref, 'x', 'test', data).length).toBeGreaterThan(1);
  expect(() => comparison({ ...raw, net: {} })).toThrow();
  expect(() => comparison({ ...raw, shop: { ...network, days: {} } })).toThrow();
});
