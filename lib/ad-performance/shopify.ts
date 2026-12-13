import { resolveShopifyConfig, type ShopifyApiConfig } from '@/lib/shopify/config';
import {
  check,
  numeric,
  readJson,
  ReportError,
  required,
  usd,
  validateAccount,
  validateSnapshot,
} from './http';
import { storeTimezone, type Snapshot } from './report';

export function reportQuery(feed: 'shop' | 'net', days: string[]) {
  const select =
    feed === 'shop'
      ? 'FROM shop_campaign_insights SHOW shop_campaign_ad_spend, shop_campaign_orders, shop_campaign_sales GROUP BY day, shop_campaign_handle, shop_campaign_name'
      : 'FROM sales SHOW net_sales GROUP BY day';
  return select + ' SINCE ' + days[0] + ' UNTIL ' + days[days.length - 1] + ' ORDER BY day ASC';
}

export async function shopReport(feed: 'shop' | 'net', days: string[], cfg: ShopifyApiConfig | null) {
  if (!cfg || !/^[-a-z0-9]+\.myshopify\.com$/i.test(cfg.shop)) throw new ReportError('config');
  // Pin just these reports, leaving the order/fulfillment client's version alone.
  const url = 'https://' + cfg.shop + '/admin/api/2026-10/graphql.json';
  const read = async (query: string) => {
    const body = await readJson(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Shopify-Access-Token': cfg.token },
      body: JSON.stringify({ query }),
    });
    if (body.errors?.some((e: { extensions?: { code?: string } }) => e.extensions?.code === 'ACCESS_DENIED'))
      throw new ReportError('scope');
    check(!body.errors?.length && body.data);
    return body.data;
  };
  const meta = await read(
    'query AdAccess { shop { ianaTimezone currencyCode } currentAppInstallation { accessScopes { handle } } }',
  );
  if (
    !meta.currentAppInstallation?.accessScopes?.some((s: { handle: string }) => s.handle === 'read_reports')
  )
    throw new ReportError('scope');
  const zone = validateAccount(meta.shop.ianaTimezone, meta.shop.currencyCode, days);
  if (zone !== storeTimezone) throw new ReportError('timezone');
  const result: Snapshot = { zone, rows: [], net: {} };
  async function page(range: string[]): Promise<void> {
    const q = reportQuery(feed, range);
    const { shopifyqlQuery: report } = await read(
      'query AdReport { shopifyqlQuery(query: ' +
        JSON.stringify(q) +
        ') { parseErrors tableData { columns { name dataType } rows } } }',
    );
    check(report && !report.parseErrors?.length && Array.isArray(report.tableData?.rows));
    const rows = report.tableData.rows;
    if (rows.length >= 1000) {
      check(range.length > 1);
      const half = Math.ceil(range.length / 2);
      await page(range.slice(0, half));
      await page(range.slice(half));
      return;
    }
    for (const r of rows) {
      const day = required(r.day);
      check(range.includes(day));
      if (feed === 'net') {
        check(!(day in result.net));
        result.net[day] = usd(r.net_sales);
      } else {
        result.rows.push({
          day,
          id: required(r.shop_campaign_handle),
          name: required(r.shop_campaign_name),
          spend: usd(r.shop_campaign_ad_spend),
          purchases: numeric(r.shop_campaign_orders),
          sales: usd(r.shop_campaign_sales),
        });
      }
    }
  }
  await page(days);
  return validateSnapshot(result, days);
}

export async function connectedShop() {
  return await resolveShopifyConfig();
}
