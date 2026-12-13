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
export type Campaign = Measures & { id: string; name: string; day: string };
export type Snapshot = { zone: string; rows: Campaign[]; net: Record<string, Value> };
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
export function byCampaign(source: Result, days: string[]) {
  const byId = new Map<string, Campaign[]>();
  for (const row of source.data?.rows || []) {
    if (!days.includes(row.day)) continue;
    const rows = byId.get(row.id) || [];
    rows.push(row);
    byId.set(row.id, rows);
  }
  return Array.from(byId, ([id, rows]) => {
    rows.sort((a, b) => a.day.localeCompare(b.day));
    return { id, name: rows[rows.length - 1].name, rows, ...aggregate(rows) };
  }).sort((a, b) => (b.spend ?? -1) - (a.spend ?? -1));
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
