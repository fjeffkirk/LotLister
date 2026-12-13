import { formatInTimeZone } from 'date-fns-tz';
import { z } from 'zod';
import {
  aggregate,
  datesEnding,
  rates,
  storeTimezone,
  type Feed,
  type Measures,
  type Snapshot,
  type Value,
} from './report';

const decimal = z.number().finite();
const totals = z
  .object({
    spend: decimal,
    purchases: decimal,
    sales: decimal,
    cpa: decimal.nullable(),
    roas: decimal.nullable(),
  })
  .strict();
const adTotals = totals
  .extend({
    campaignId: z.string().min(1),
    // Some ads have no reported conversion values. An explicitly blank
    // dashboard cell must match a missing metric, never a numeric zero.
    purchases: decimal.nullable(),
    sales: decimal.nullable(),
  })
  .strict();
const network = z
  .object({
    account: z.string().min(1),
    zone: z.string().min(1),
    days: z.record(
      totals.extend({ campaigns: z.record(totals), ads: z.record(adTotals).optional() }).strict(),
    ),
  })
  .strict();
const dashboard = z
  .object({
    x: network,
    meta: network,
    shop: network,
    net: z.record(decimal),
  })
  .strict();

export function comparison(input: unknown, now = new Date()) {
  const data = dashboard.parse(input);
  const days = Object.keys(data.net).sort();
  if (
    days.length !== 3 ||
    !/^\d{4}-\d{2}-\d{2}$/.test(days[2]) ||
    days.join() !== datesEnding(days[2], 3).join() ||
    days[2] >= formatInTimeZone(now, storeTimezone, 'yyyy-MM-dd')
  )
    throw new Error('Expected three consecutive completed days.');
  for (const k of ['x', 'meta', 'shop'] as const) {
    if (
      Object.keys(data[k].days).sort().join() !== days.join() ||
      days[2] >= formatInTimeZone(now, data[k].zone, 'yyyy-MM-dd')
    )
      throw new Error('Check the account date boundaries.');
  }
  return { data, days };
}
function rounded(value: Value, places: number) {
  return value === null ? null : Number(value.toFixed(places));
}
// Compare to displayed dashboard precision. Counts must match exactly. Dollar
// values use the native dashboard's cent formatting. Undefined rates are null.
export function differences(
  reference: ReturnType<typeof comparison>,
  source: Feed,
  account: string,
  snapshot: Snapshot,
) {
  const { data, days } = reference;
  const issues: string[] = [];
  const expected = source === 'net' ? data.shop : data[source];
  if (expected.account !== account || expected.zone !== snapshot.zone)
    issues.push(source + ' account or timezone');
  function checkMetrics(day: string, row: Measures, ref: z.infer<typeof totals> | z.infer<typeof adTotals>) {
    const { cpa, roas } = rates(row);
    const dollars = (n: Value) => (n === null ? null : Math.round(n / 10_000) / 100);
    const actual = {
      spend: dollars(row.spend),
      purchases: row.purchases,
      sales:
        source === 'shop' && row.sales !== null ? Math.trunc(row.sales / 10_000) / 100 : dollars(row.sales),
      cpa: dollars(cpa),
      roas: rounded(roas, 2),
    };
    for (const key of Object.keys(actual) as (keyof typeof actual)[]) {
      if (actual[key] !== ref[key]) issues.push(day + ' ' + key);
    }
  }
  for (const day of days) {
    if (source === 'net') {
      const value = snapshot.net[day];
      if (value == null || Math.round(value / 10_000) / 100 !== data.net[day])
        issues.push(day + ' net sales');
      continue;
    }
    const dayRef = data[source].days[day];
    const rows = snapshot.rows.filter((r) => r.day === day);
    checkMetrics(day, aggregate(rows), dayRef);
    if (!rows.length || rows.length !== Object.keys(dayRef.campaigns).length)
      issues.push(day + ' campaign count');
    for (const row of rows) {
      const campaign = Object.hasOwn(dayRef.campaigns, row.id) ? dayRef.campaigns[row.id] : undefined;
      if (!campaign) issues.push(day + ' unmatched campaign ' + row.id);
      else checkMetrics(day + ' ' + row.id, row, campaign);
    }
    if (source === 'shop') continue;
    const ads = snapshot.ads?.filter((row) => row.day === day) ?? [];
    const expectedAds = dayRef.ads ?? {};
    if (!ads.length || ads.length !== Object.keys(expectedAds).length) issues.push(day + ' ad count');
    for (const ad of ads) {
      const ref = Object.hasOwn(expectedAds, ad.id) ? expectedAds[ad.id] : undefined;
      if (
        !ref ||
        ref.campaignId !== ad.parent?.campaignId ||
        !Object.hasOwn(dayRef.campaigns, ref.campaignId)
      ) {
        issues.push(day + ' unmatched ad ' + ad.id);
      } else checkMetrics(day + ' ad ' + ad.id, ad, ref);
    }
  }
  return issues;
}
