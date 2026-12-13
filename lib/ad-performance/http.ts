import { formatInTimeZone } from 'date-fns-tz';
import type { DailyRow, Snapshot, Value } from './report';

export class ReportError extends Error {
  constructor(
    public code:
      'access' | 'scope' | 'config' | 'currency' | 'timezone' | 'incomplete' | 'rate' | 'unavailable',
    public retryAt = 0,
  ) {
    super(code);
  }
}
export function check(ok: unknown): asserts ok {
  if (!ok) throw new ReportError('incomplete');
}
export function required(v: unknown): string {
  check(typeof v === 'string' && v.trim());
  return v;
}
export function numeric(v: unknown, scale = 1): Value {
  if (v === undefined || v === null || v === '') return null;
  check(typeof v === 'number' || (typeof v === 'string' && /^-?\d+(\.\d+)?$/.test(v)));
  const n = Number(v) * scale;
  check(Number.isFinite(n) && Math.abs(n) <= Number.MAX_SAFE_INTEGER);
  return scale === 1 ? n : Math.round(n);
}
export const usd = (v: unknown) => numeric(v, 1_000_000);

export function validateAccount(zone: unknown, currency: unknown, days: string[]) {
  if (currency !== 'USD') throw new ReportError('currency');
  if (typeof zone !== 'string' || !zone || !days.length) throw new ReportError('timezone');
  try {
    if (days[days.length - 1] >= formatInTimeZone(new Date(), zone, 'yyyy-MM-dd'))
      throw new ReportError('timezone');
  } catch {
    throw new ReportError('timezone');
  }
  return zone;
}

export function validateSnapshot(snapshot: Snapshot, days: string[]) {
  const seen = new Set<string>();
  for (const row of snapshot.rows) {
    const key = row.day + '/' + required(row.id);
    check(days.includes(row.day) && !seen.has(key));
    seen.add(key);
    required(row.name);
    check(row.spend === null || Number.isSafeInteger(row.spend));
    check(row.sales === null || Number.isSafeInteger(row.sales));
    check(row.purchases === null || (Number.isFinite(row.purchases) && row.purchases >= 0));
  }
  check(Object.keys(snapshot.net).every((d) => days.includes(d)));
  return snapshot;
}

// Campaigns remain authoritative even if a more detailed request fails.
// Discard incomplete pages, avoid exposing upstream errors and retry the detail.
export async function withAds(snapshot: Snapshot, days: string[], read: () => Promise<DailyRow[]>) {
  validateSnapshot(snapshot, days);
  try {
    const ads = await read();
    check(ads.length > 0 || !snapshot.rows.length);
    validateSnapshot({ zone: snapshot.zone, rows: ads, net: {} }, days);
    for (const ad of ads) {
      required(ad.parent?.campaignId);
      required(ad.parent?.campaignName);
      required(ad.parent?.groupId);
      required(ad.parent?.groupName);
    }
    snapshot.ads = ads;
  } catch (error) {
    snapshot.adsRetryAt = Math.max(
      Date.now() + 60 * 60_000,
      error instanceof ReportError ? error.retryAt : 0,
    );
  }
  return snapshot;
}

// Do not follow provider links with credentials or expose response bodies, URLs
// or provider-supplied error messages to the browser, worker logs or database.
export async function readJson(url: string, init: RequestInit) {
  const response = await fetch(url, {
    ...init,
    cache: 'no-store',
    redirect: 'error',
    signal: AbortSignal.timeout(25_000),
  });
  if (response.status === 429) {
    const reset = Number(response.headers.get('x-rate-limit-reset')) * 1000;
    const delay = response.headers.get('retry-after');
    const until = delay && !/^\d+$/.test(delay) ? Date.parse(delay) : Date.now() + Number(delay) * 1000;
    throw new ReportError('rate', Math.max(reset || 0, until || 0));
  }
  if ([401, 403].includes(response.status)) throw new ReportError('access');
  const body = await response.json();
  if (body?.error?.code === 190 || body?.error?.code === 10 || body?.error === 'invalid_grant')
    throw new ReportError('access');
  if (!response.ok || body?.error) throw new ReportError('unavailable');
  check(body && typeof body === 'object');
  return body;
}
