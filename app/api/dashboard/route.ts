import { ShopifyClient } from '@/lib/shopify/client';
import { getAllAdBudgetData } from '@/lib/queries/ad-budget';
import { dateKey, reportedSpend } from '@/lib/operations';
import { NextRequest, NextResponse } from 'next/server';
import { fromZonedTime } from 'date-fns-tz';
import { getUserEmail } from '../../../lib/auth';
import { cachedSWR } from '../../../lib/dashboard-cache';
import { DateRangeKey, rangeToDates } from '../../../lib/dates';
import { getDashboardData } from '../../../lib/ebay-dashboard';
import { getEtsyDashboard } from '../../../lib/etsy';
import { getShopifyDashboard } from '../../../lib/shopify-dashboard';

async function adBreakdown(from:Date,to:Date) {
  const q = 'FROM shop_campaign_insights SHOW shop_campaign_ad_spend TIMESERIES day SINCE '+dateKey(from)+' UNTIL '+dateKey(to);
  const [report,budget]=await Promise.all([
    new ShopifyClient().shopifyqlQuery(q),
    getAllAdBudgetData(from,to,from,to)
  ]);
  const daily=reportedSpend(report?.rows);
  return {
    shop:daily,
    estimate:budget.dailyBudget==null?null:budget.dailySpend
  };
}

export const dynamic = 'force-dynamic';

const PRESETS = new Set(['1d', 'yesterday', '7d', '30d', '90d']);
const CHANNELS = new Set(['all', 'shopify', 'ebay', 'etsy']);
const NY = 'America/New_York';
const DAY = 24 * 60 * 60 * 1000;

const SHOPIFY_TTL_MS = 30 * 1000;
const SHOPIFY_STALE_MS = 5 * 60 * 1000;
const MARKETPLACE_TTL_MS = 60 * 1000;
const MARKETPLACE_STALE_MS = 10 * 60 * 1000;
const EBAY_LISTINGS_TTL_MS = 10 * 60 * 1000;
const EBAY_LISTINGS_STALE_MS = 30 * 60 * 1000;

function dashboardWindow(request: NextRequest): { from: Date; to: Date; key: DateRangeKey | null; cacheKey: string } {
  const fromParam = request.nextUrl.searchParams.get('from');
  const toParam = request.nextUrl.searchParams.get('to');
  const dated = /^\d{4}-\d{2}-\d{2}$/;
  if (fromParam && toParam && dated.test(fromParam) && dated.test(toParam)) {
    const startDay = fromParam <= toParam ? fromParam : toParam;
    const endDay = fromParam <= toParam ? toParam : fromParam;
    let from = fromZonedTime(`${startDay}T00:00:00`, NY);
    const to = fromZonedTime(`${endDay}T23:59:59.999`, NY);
    if (to.getTime() - from.getTime() > 366 * DAY) from = new Date(to.getTime() - 366 * DAY);
    return { from, to, key: null, cacheKey: `${startDay}:${endDay}` };
  }
  const raw = request.nextUrl.searchParams.get('range') ?? '1d';
  const key = (PRESETS.has(raw) ? raw : '1d') as DateRangeKey;
  return { ...rangeToDates(key), key, cacheKey: key };
}

// GET /api/dashboard?channel=shopify|ebay|etsy|all&range=1d|yesterday|7d|30d|90d or ?from=&to=
export async function GET(request: NextRequest) {
  const userEmail = await getUserEmail();
  if (!userEmail) {
    return NextResponse.json({ success: false, error: 'Not signed in' }, { status: 401 });
  }

  const tz = Number.parseInt(request.nextUrl.searchParams.get('tz') ?? '0', 10);
  const tzOffsetMinutes = Number.isFinite(tz) && Math.abs(tz) <= 14 * 60 ? tz : 0;
  const rawChannel = request.nextUrl.searchParams.get('channel') ?? 'all';
  const channel = CHANNELS.has(rawChannel) ? rawChannel : 'all';
  const forceRefresh = request.nextUrl.searchParams.get('refresh') === '1';
  const wantsAds = request.nextUrl.searchParams.get('ads') === '1';
  const window = dashboardWindow(request);

  const loadShopify = () =>
    cachedSWR({
      key: `shopify:${window.cacheKey}`,
      ttlMs: SHOPIFY_TTL_MS,
      staleMs: SHOPIFY_STALE_MS,
      forceRefresh,
      shouldCache: (section) => section.status === 'ok',
      loader: () => getShopifyDashboard(window),
    });

  const loadEbay = () =>
    cachedSWR({
      key: `ebay:${userEmail}:${tzOffsetMinutes}:${window.cacheKey}`,
      ttlMs: MARKETPLACE_TTL_MS,
      staleMs: MARKETPLACE_STALE_MS,
      forceRefresh,
      shouldCache: (data) => data.state === 'ok' && data.sales.status === 'ok',
      loader: () =>
        getDashboardData(userEmail, tzOffsetMinutes, window, {
          deferPlayerLookups: true,
          loadListings: (fetchActiveListings) =>
            cachedSWR({
              key: `ebay-listings:${userEmail}`,
              ttlMs: EBAY_LISTINGS_TTL_MS,
              staleMs: EBAY_LISTINGS_STALE_MS,
              forceRefresh,
              loader: fetchActiveListings,
            }),
        }),
    });

  const loadEtsy = () =>
    cachedSWR({
      key: `etsy:${userEmail}:${window.cacheKey}`,
      ttlMs: MARKETPLACE_TTL_MS,
      staleMs: MARKETPLACE_STALE_MS,
      forceRefresh,
      shouldCache: (section) => section.status === 'ok',
      loader: () => getEtsyDashboard(userEmail, window),
    });

  const loadAds = () =>
    wantsAds
      ? cachedSWR({
          key: `shopify:ads:${window.cacheKey}`,
          ttlMs: MARKETPLACE_TTL_MS,
          staleMs: MARKETPLACE_STALE_MS,
          forceRefresh,
          loader: () => adBreakdown(window.from, window.to).catch(() => null),
        })
      : Promise.resolve(undefined);

  try {
    if (channel === 'shopify') {
      const [shopify, spend] = await Promise.all([loadShopify(), loadAds()]);
      return NextResponse.json(
        { success: true, data: { fetchedAt: new Date().toISOString(), shopify, spend } },
        { headers: { 'Cache-Control': 'no-store' } }
      );
    }

    if (channel === 'ebay') {
      const ebay = await loadEbay();
      return NextResponse.json(
        { success: true, data: ebay },
        { headers: { 'Cache-Control': 'no-store' } }
      );
    }

    if (channel === 'etsy') {
      const etsy = await loadEtsy();
      return NextResponse.json(
        { success: true, data: { fetchedAt: new Date().toISOString(), etsy } },
        { headers: { 'Cache-Control': 'no-store' } }
      );
    }

    const [ebay, shopify, etsy, spend] = await Promise.all([loadEbay(), loadShopify(), loadEtsy(), loadAds()]);
    return NextResponse.json(
      { success: true, data: { ...ebay, shopify, etsy, spend } },
      { headers: { 'Cache-Control': 'no-store' } }
    );
  } catch (error) {
    console.error('Dashboard load failed:', error instanceof Error ? error.message : 'unknown error');
    return NextResponse.json({ success: false, error: 'Could not load dashboard data' }, { status: 500 });
  }
}
