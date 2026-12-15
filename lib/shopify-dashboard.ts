import { DashboardSection, ShopifyData, ShopifyRangeStats } from './dashboard-types';
import { DateRangeKey, getComparisonDates, rangeToDates, fillDaySeries } from './dates';
import { tryPrisma, safeQuery } from './db';
import { getAllAdBudgetData } from './queries/ad-budget';
import {
  countLowStockItems,
  getAllTopProducts,
  getDashboardKpis,
  getOverdueFulfillmentAlert,
  getRecentOrders,
} from './queries/dashboard';
import { getAppSettings } from './queries/app-settings';
import { freeShippingCostTotal, FREE_SHIPPING_THRESHOLD_USD, itemCostFromMargins, salesProfit } from './profit';
import { shopifyAdminUrl } from './shopify/admin-url';
import { isShopifyApiReady } from './shopify/config';

const flatChange = { pct: 0, direction: 'flat' as const };

const emptyRange = (): ShopifyRangeStats => ({
  revenue: 0,
  net: 0,
  adSpend: 0,
  orders: 0,
  units: 0,
  aov: 0,
  shipping: 0,
  itemCost: 0,
  postage: 0,
  daily: [],
  dailyProfit: [],
  change: { revenue: flatChange, net: flatChange, orders: flatChange, units: flatChange },
});

function emptyShopify(shop: string | null = null): ShopifyData {
  return {
    state: 'not_configured',
    shop,
    lastSync: null,
    ranges: { '7': emptyRange(), '30': emptyRange(), '90': emptyRange() },
    focus: emptyRange(),
    dailyBudget: null,
    adEntries: [],
    unfulfilled: 0,
    overdue: 0,
    lowStock: 0,
    products: { '7': [], '30': [], '90': [] },
    focusProducts: [],
    recent: [],
  };
}

// Align all stores to Eastern calendar dates, including days with no orders.
async function dailyMetrics(
  from: Date,
  to: Date,
  marginPercent: number,
  freeShipEach: number,
  dailyAds: { name: string; value: number }[]
) {
  const margin = Math.max(0, Math.min(100, marginPercent)) / 100;
  const threshold = FREE_SHIPPING_THRESHOLD_USD;
  const [orderRows, lineRows] = await Promise.all([
    safeQuery([], (db) => db.$queryRaw<{ d: string; gross: string; merch: string; orders: number; free_ship: number }[]>`
      SELECT to_char(o."orderDate" AT TIME ZONE 'UTC' AT TIME ZONE 'America/New_York', 'YYYY-MM-DD') AS d,
        SUM(o.total - COALESCE(o.tax, 0))::text AS gross,
        SUM(o.total - COALESCE(o.tax, 0) - COALESCE(o."shippingCollected", 0))::text AS merch,
        COUNT(*)::int AS orders,
        SUM(CASE WHEN COALESCE(o."shippingCollected", 0) < 0.01
                  AND (o.total - COALESCE(o.tax, 0) - COALESCE(o."shippingCollected", 0)) >= ${threshold}
                 THEN 1 ELSE 0 END)::int AS free_ship
      FROM "Order" o
      WHERE o."orderDate" >= ${from} AND o."orderDate" <= ${to}
        AND o."sourceChannel" IS DISTINCT FROM 'draft_orders'
      GROUP BY 1 ORDER BY 1`),
    safeQuery([], (db) => db.$queryRaw<{ d: string; units: number; line_rev: string; weighted_cost: string }[]>`
      SELECT to_char(o."orderDate" AT TIME ZONE 'UTC' AT TIME ZONE 'America/New_York', 'YYYY-MM-DD') AS d,
        COALESCE(SUM(l.quantity), 0)::int AS units,
        COALESCE(SUM(l."lineRevenue"), 0)::text AS line_rev,
        COALESCE(SUM(l."lineRevenue" * (1 - COALESCE(c."marginPercentOverride" / 100.0, ${margin}))), 0)::text AS weighted_cost
      FROM "OrderLineItem" l
      JOIN "Order" o ON o.id = l."orderId"
      LEFT JOIN "CatalogItem" c ON c.id = l."catalogItemId"
      WHERE o."orderDate" >= ${from} AND o."orderDate" <= ${to}
        AND o."sourceChannel" IS DISTINCT FROM 'draft_orders'
      GROUP BY 1 ORDER BY 1`),
  ]);

  const byOrderDay = new Map(orderRows.map((r) => [r.d, r]));
  const byLineDay = new Map(lineRows.map((r) => [r.d, r]));
  const adByDay = new Map(dailyAds.map((d) => [d.name, d.value]));

  const days = fillDaySeries(from, to, orderRows.map((r) => ({ name: r.d, value: Number(r.gross) })));
  const daily = days.map((p) => p.value);
  const dailyOrders = days.map((p) => byOrderDay.get(p.name)?.orders ?? 0);
  const dailyUnits = days.map((p) => byLineDay.get(p.name)?.units ?? 0);
  const dailyProfit = days.map((p) => {
    const o = byOrderDay.get(p.name);
    const l = byLineDay.get(p.name);
    const merch = o ? parseFloat(o.merch) || 0 : 0;
    const lineRev = l ? parseFloat(l.line_rev) || 0 : 0;
    const weightedCost = l ? parseFloat(l.weighted_cost) || 0 : 0;
    const itemCost = itemCostFromMargins(merch, lineRev, weightedCost, margin);
    const postage = freeShippingCostTotal(o?.free_ship ?? 0, freeShipEach);
    const ads = adByDay.get(p.name) ?? 0;
    return salesProfit(merch, itemCost, ads, postage);
  });

  return { daily, dailyOrders, dailyUnits, dailyProfit };
}

export async function getShopifyDashboard(window?: {
  from: Date;
  to: Date;
  key: DateRangeKey | null;
}): Promise<DashboardSection<ShopifyData>> {
  try {
    const [ready, settings] = await Promise.all([isShopifyApiReady(), getAppSettings()]);
    const shop = settings?.shopifyShopName || settings?.shopifyShopDomain || null;

    if (!ready) {
      const hasOrder = await tryPrisma((db) => db.order.findFirst({ select: { id: true } }));
      if (!hasOrder) {
        return { status: 'ok', data: emptyShopify(shop) };
      }
    }

    const margin = settings?.defaultMarginPercent ?? 35;
    const freeShip = settings?.averageFreeShippingCost ?? 15;
    const selected = window ?? { ...rangeToDates('1d'), key: '1d' as const };
    const comparison = getComparisonDates(selected.key, selected.from, selected.to);

    const adData = await getAllAdBudgetData(comparison.prevFrom, comparison.prevTo, selected.from, selected.to, 14);

    const [daily, previous, kpis, tops, recent, ops] = await Promise.all([
      dailyMetrics(selected.from, selected.to, margin, freeShip, adData.dailySpend),
      dailyMetrics(comparison.prevFrom, comparison.prevTo, margin, freeShip, adData.prevDailySpend),
      getDashboardKpis(
        selected.from,
        selected.to,
        margin,
        comparison,
        { current: adData.currentSpend, prev: adData.prevSpend },
        freeShip
      ),
      getAllTopProducts(selected.from, selected.to, margin),
      getRecentOrders(8),
      tryPrisma(async (db) => {
        const [lowStock, overdue] = await Promise.all([
          countLowStockItems(db, settings?.lowStockDefaultThreshold),
          getOverdueFulfillmentAlert(db),
        ]);
        return { lowStock, overdue: overdue.count };
      }),
    ]);

    const focus: ShopifyRangeStats = {
      revenue: kpis.revenue,
      net: kpis.estProfit,
      adSpend: adData.currentSpend || kpis.adSpend,
      orders: kpis.orderCount,
      units: kpis.itemCount,
      aov: kpis.aov,
      shipping: kpis.shipping,
      itemCost: kpis.itemCost,
      postage: kpis.postage,
      ...daily,
      prior: {
        ...previous,
        revenue: kpis.prior.revenue,
        net: kpis.prior.estProfit,
        orders: kpis.prior.orderCount,
        units: kpis.prior.itemCount,
      },
      change: {
        revenue: kpis.trends.revenue,
        net: kpis.trends.estProfit,
        orders: kpis.trends.orderCount,
        units: kpis.trends.itemCount,
      },
    };

    const focusProducts = tops.byUnits.slice(0, 10).map((row) => ({ name: row.title, units: row.units, revenue: row.revenue }));

    return {
      status: 'ok',
      data: {
        state: 'ok',
        shop,
        lastSync: settings?.lastSuccessfulSyncAt?.toISOString() ?? null,
        ranges: { '7': focus, '30': focus, '90': focus },
        focus,
        dailyBudget: adData.dailyBudget,
        adEntries: adData.recentEntries.map((entry) => ({
          date: entry.date.slice(0, 10),
          amount: Number(entry.amount) || 0,
        })),
        unfulfilled: kpis.unfulfilledOrders,
        overdue: ops?.overdue ?? 0,
        lowStock: ops?.lowStock ?? 0,
        products: { '7': focusProducts, '30': focusProducts, '90': focusProducts },
        focusProducts,
        recent: recent.map((order) => ({
          id: order.id,
          name: order.orderName || 'Shopify order',
          customer: order.customerName,
          total: Number(order.total),
          soldAt: order.orderDate.toISOString(),
          href: shopifyAdminUrl(settings?.shopifyShopDomain, 'orders', order.shopifyOrderId),
        })),
      },
    };
  } catch (error) {
    return {
      status: 'error',
      message: error instanceof Error && error.message ? error.message : 'Could not load Shopify data',
    };
  }
}
