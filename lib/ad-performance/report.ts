import { addCalendarDays } from '@/lib/ad-budget';

export const platforms = ['x', 'meta', 'shop'] as const;
export const feeds = [...platforms, 'net'] as const;
export type Platform = (typeof platforms)[number];
export type Feed = (typeof feeds)[number];
export const names = { x: 'X Ads', meta: 'Meta', shop: 'Shop Campaigns', net: 'Shopify net sales' };
export const storeTimezone = 'America/New_York';
export const windowDays = 30;
export type Value = number | null;
export type Measures = { spend: Value; purchases: Value; sales: Value };
export type AdContext = {
  campaignId: string;
  campaignName: string;
  groupId: string;
  groupName: string;
  postId?: string;
};
export type DailyRow = Measures & { id: string; name: string; day: string; parent?: AdContext };
export type Snapshot = {
  zone: string;
  rows: DailyRow[];
  net: Record<string, Value>;
  // Detail is a second view of the same delivery. Never fold it into rows.
  ads?: DailyRow[];
  adsRetryAt?: number;
};
export type Result = { data: Snapshot | null; at: string | null; issue: string | null; stale: boolean };
export type Performance = { days: string[]; sources: Record<Feed, Result> };
export const empty: Measures = { spend: null, purchases: null, sales: null };

export function datesEnding(end: string, count: number) {
  return Array.from({ length: count }, (_, i) => addCalendarDays(end, 1 - count + i));
}

// Money stays in integer millionths until display. A missing component invalidates
// just that metric. An empty set and an explicit zero have different meanings.
export function sum(values: Value[]): Value {
  if (!values.length || values.some((n) => n === null)) return null;
  const total = values.reduce<number>((s, v) => s + v!, 0);
  return Number.isFinite(total) && Math.abs(total) <= Number.MAX_SAFE_INTEGER ? total : null;
}
export function aggregate(rows: Measures[]): Measures {
  return {
    spend: sum(rows.map((r) => r.spend)),
    purchases: sum(rows.map((r) => r.purchases)),
    sales: sum(rows.map((r) => r.sales)),
  };
}
export function rates({ spend, purchases, sales }: Measures) {
  return {
    cpa: spend !== null && purchases !== null && purchases > 0 ? spend / purchases : null,
    roas: sales !== null && spend !== null && spend > 0 ? sales / spend : null,
  };
}
export function platformDay(source: Result, day: string) {
  return aggregate(source.data?.rows.filter((r) => r.day === day) || []);
}
export function byPlatform(source: Result, days: string[]) {
  return aggregate(days.map((day) => platformDay(source, day)));
}
export function byEntity(source: Result, days: string[], level: 'campaign' | 'ad') {
  const byId = new Map<string, DailyRow[]>();
  const entries = level === 'ad' ? source.data?.ads : source.data?.rows;
  for (const row of entries || []) {
    if (!days.includes(row.day)) continue;
    const rows = byId.get(row.id) || [];
    rows.push(row);
    byId.set(row.id, rows);
  }
  return Array.from(byId, ([id, rows]) => {
    rows.sort((a, b) => a.day.localeCompare(b.day));
    const { name, parent } = rows[rows.length - 1];
    return { id, name, parent, rows, ...aggregate(rows) };
  }).sort((a, b) => (b.spend ?? -1) - (a.spend ?? -1));
}

// An account can contain spend outside the available ad breakdown. Show a
// coverage warning instead of inventing rows or allocating that spend to ads.
export function adCoverage(source: Result, days: string[]) {
  if (source.stale) return 'Stale';
  const ads = source.data?.ads?.filter((r) => days.includes(r.day));
  if (!ads?.length) return 'Missing';
  const groups = new Map<string, Value[]>();
  for (const row of ads) {
    const key = row.day + '/' + row.parent?.campaignId;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(row.spend);
  }
  const reported = new Set<string>();
  for (const row of source.data!.rows) {
    if (!days.includes(row.day)) continue;
    const key = row.day + '/' + row.id;
    const spend = sum(groups.get(key) ?? []);
    if (spend === null || row.spend === null || Math.round(spend / 10_000) !== Math.round(row.spend / 10_000))
      return 'Partial';
    groups.delete(key);
    reported.add(row.day);
  }
  return groups.size || reported.size < days.length ? 'Partial' : 'Current';
}
export type SortMetric = keyof Measures | 'cpa' | 'roas';
export function sortMetric(metric: SortMetric) {
  const get = (row: Measures) => (metric === 'cpa' || metric === 'roas' ? rates(row)[metric] : row[metric]);
  return (left: Measures, right: Measures) => {
    const a = get(left),
      b = get(right);
    if (a === null || b === null) return Number(a === null) - Number(b === null);
    return metric === 'cpa' ? a - b : b - a;
  };
}

// This is the only cross-network calculation. Never combine purchase claims,
// attribution values, CPA or ROAS. Net sales comes exclusively from FROM sales.
export function overview({ sources }: Performance, days: string[]) {
  const spend = sum(platforms.map((k) => (sources[k].stale ? null : byPlatform(sources[k], days).spend)));
  const net = sources.net.stale ? null : sum(days.map((d) => sources.net.data?.net[d] ?? null));
  return { spend, net };
}

export function money(value: Value, truncate = false) {
  if (value === null) return '—';
  // Shopify Analytics truncates sub-cent Shop Campaign sales AFTER aggregation.
  const dollars = truncate ? Math.trunc(value / 10_000) / 100 : value / 1_000_000;
  return dollars.toLocaleString('en-US', { style: 'currency', currency: 'USD' });
}
export function dayLabel(day: string) {
  return new Date(day + 'T12:00:00Z').toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  });
}
