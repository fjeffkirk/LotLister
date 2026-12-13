import { randomUUID } from 'node:crypto';
import { formatInTimeZone, fromZonedTime } from 'date-fns-tz';
import type { AdReport } from '@prisma/client';
import prisma from '@/lib/prisma';
import { addCalendarDays } from '@/lib/ad-budget';
import {
  datesEnding,
  feeds,
  storeTimezone,
  windowDays,
  type Feed,
  type Result,
  type Performance,
  type Snapshot,
} from './report';
import { ReportError } from './http';
import { connectedShop, shopReport } from './shopify';
import { metaReport } from './meta';
import { xReport } from './x';
import { getXAccess, grantIdentity } from './grant';

export function owner(env = process.env) {
  const allowed = (env.EBAY_ALLOWED_USERS || '')
    .split(',')
    .map((v) => v.trim().toLowerCase())
    .filter(Boolean);
  return env.AD_REPORT_OWNER?.trim().toLowerCase() || (allowed.length === 1 ? allowed[0] : '');
}
export function canView(user: { accountId: string; username: string }) {
  const key = owner();
  return !!key && [user.accountId.toLowerCase(), user.username.toLowerCase()].includes(key);
}

export function schedule(now: Date) {
  const today = formatInTimeZone(now, storeTimezone, 'yyyy-MM-dd');
  const at = (offset: number) => fromZonedTime(addCalendarDays(today, offset) + 'T06:00:00', storeTimezone);
  return {
    days: datesEnding(addCalendarDays(today, -1), windowDays),
    start: at(0),
    next: at(1),
    due: now >= at(0) ? at(0) : at(-1),
  };
}

const messages: Record<string, string> = {
  scope: 'Reconnect Shopify with read_reports.',
  config: 'Reporting access needed.',
  access: 'Authorization expired or denied.',
  timezone: 'Reporting day or time zone unavailable.',
  currency: 'Currency differs from USD.',
  incomplete: 'Incomplete response. Check reporting access.',
  rate: 'Rate limited. Retry scheduled.',
  unavailable: 'Sync failed. Retry scheduled.',
};
export function present(record: AdReport | undefined, due: Date): Result {
  const at = record?.successAt;
  const problem = record?.error;
  const data = (record?.snapshot as Snapshot | null) ?? null;
  return {
    data,
    at: at?.toISOString() ?? null,
    issue: problem ? messages[problem] || messages.unavailable : null,
    stale: !!data && (!at || at < due || !!problem),
  };
}

async function accounts() {
  const shop = await connectedShop();
  return {
    shop,
    ids: {
      x: process.env.X_ADS_ACCOUNT_ID?.trim() || '',
      meta: process.env.META_AD_ACCOUNT_ID?.trim().replace(/^act_/, '') || '',
      shop: shop?.shop || '',
      net: shop?.shop || '',
    },
  };
}

// Read paths only touch cached data. A page refresh never triggers API work.
export async function readPerformance(now = new Date()): Promise<Performance> {
  const workspace = owner();
  const { days, due } = schedule(now);
  const { ids } = await accounts();
  const records = await prisma.adReport.findMany({
    where: { workspace, OR: feeds.map((source) => ({ source, account: ids[source] })) },
  });
  const result = {} as Performance['sources'];
  for (const feed of feeds) {
    const current = records.find((r) => r.source === feed && r.account === ids[feed]);
    const status = present(current, due);
    if (!ids[feed]) status.issue = messages.config;
    else if (!status.at && !status.issue) status.issue = 'Awaiting first sync.';
    result[feed] = status;
  }
  return { days, sources: result };
}

async function access() {
  const initial = process.env.X_ADS_GRANT?.trim();
  if (!initial) throw new ReportError('config');
  const identity = grantIdentity(initial);
  const current = await prisma.adGrant.findUnique({ where: { identity } });
  return getXAccess(current?.sealed ?? initial, async (sealed) => {
    await prisma.adGrant.upsert({ where: { identity }, create: { identity, sealed }, update: { sealed } });
  });
}

type Key = { workspace: string; source: Feed; account: string };
export async function collect(key: Key, now: Date, next: Date, pull: () => Promise<Snapshot>) {
  const lease = randomUUID();
  await prisma.adReport.createMany({ data: [{ ...key, nextTry: now }], skipDuplicates: true });
  // Atomically claim the due feed. Crash recovery is bounded and a delayed
  // earlier run cannot overwrite the results of a newer run.
  const claimed = await prisma.adReport.updateMany({
    where: { ...key, nextTry: { lte: now } },
    data: { lease, triedAt: now, nextTry: new Date(now.getTime() + 30 * 60_000) },
  });
  if (!claimed.count) return;
  try {
    const snapshot = await pull();
    if (!snapshot.rows.length && !Object.keys(snapshot.net).length) throw new ReportError('incomplete');
    await prisma.adReport.updateMany({
      where: { ...key, lease },
      data: {
        snapshot,
        successAt: now,
        nextTry: snapshot.adsRetryAt ? new Date(snapshot.adsRetryAt) : next,
        lease: null,
        error: null,
      },
    });
  } catch (error) {
    const reason = error instanceof ReportError ? error : new ReportError('unavailable');
    const nextTry = new Date(Math.max(now.getTime() + 60 * 60_000, reason.retryAt));
    await prisma.adReport.updateMany({
      where: { ...key, lease },
      data: { lease: null, error: reason.code, nextTry },
    });
  }
}

export async function syncReports(now = new Date()) {
  const workspace = owner();
  const { days, start, next } = schedule(now);
  if (!workspace || now < start) return;
  const { ids, shop } = await accounts();
  const pull = async (source: Feed) => {
    switch (source) {
      case 'x':
        return xReport(days, ids.x, await access());
      case 'meta':
        return metaReport(days, ids.meta, process.env.META_ADS_READ_TOKEN?.trim());
      default:
        return shopReport(source, days, shop);
    }
  };
  const runs = await Promise.allSettled(
    feeds
      .filter((s) => ids[s])
      .map((source) => collect({ workspace, source, account: ids[source] }, now, next, () => pull(source))),
  );
  if (runs.some((r) => r.status === 'rejected')) throw new Error('Report storage unavailable');
}
const state = globalThis as typeof globalThis & { adReportsStarted?: boolean };
export function startAdReports() {
  if (
    state.adReportsStarted ||
    !process.env.DATABASE_URL ||
    process.env.NODE_ENV !== 'production' ||
    process.env.NEXT_PHASE === 'phase-production-build' ||
    process.env.AD_REPORT_SYNC === 'off'
  )
    return;
  state.adReportsStarted = true;
  const tick = () => void syncReports().catch(() => console.error('Ad report sync unavailable. Will retry.'));
  setInterval(tick, 10 * 60_000).unref();
  tick();
}
