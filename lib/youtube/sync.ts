import { Prisma } from '@prisma/client';
import db from '../prisma';
import {
  analyticsCoverage,
  analyticsDateRange,
  readMcpYoutubeAnalytics,
  type AnalyticsRow,
  type ReportName,
} from './analytics';
import { meter } from './collector';
import { YOUTUBE_ANALYTICS_SCOPE } from './config';
import { DAY, MIN } from './observations';
import { YoutubeUserError } from './types';
import { createYoutubeWorker } from './worker';

const core: ReportName[] = ['daily', 'playback_locations', 'traffic_sources', 'content_types'];
const audience: ReportName[] = ['device', 'country', 'subscribed', 'demographics', 'search_terms'];
type Task = { videoId: string; report: ReportName };
type Owner = { userEmail: string; channelId: string };
export type StoredReport = {
  startDate: string;
  endDate: string;
  latestReturnedDate: string | null;
  coverage: ReturnType<typeof analyticsCoverage>['coverage'];
  rows: AnalyticsRow[];
  source: string;
  state: string;
};
const keyOf = (task: Task) => task.videoId + '/' + task.report;
const failCode = (error: unknown) =>
  error instanceof YoutubeUserError && /^[a-z0-9_]{2,50}$/.test(error.code) ? error.code : 'report_unavailable';

async function fetchAll(connectionId: string, owner: Owner, task: Task): Promise<StoredReport> {
  const { startDate, endDate } = analyticsDateRange(90);
  const { videoId, report } = task;
  const input = {
    connectionId,
    expectedChannelId: owner.channelId,
    report,
    startDate,
    endDate,
    videoIds: videoId ? [videoId] : [],
  };
  const rows: AnalyticsRow[] = [];
  let startIndex: number | null = 1;
  for (let page = 0; startIndex !== null && page < 14; page++) {
    await meter('analytics');
    const response: Awaited<ReturnType<typeof readMcpYoutubeAnalytics>> = await readMcpYoutubeAnalytics(
      owner.userEmail,
      { ...input, startIndex },
      true,
    );
    if (!('rows' in response)) throw new YoutubeUserError('analytics_scope', 'Check reporting permission.');
    rows.push(...response.rows);
    startIndex = response.nextStartIndex;
  }
  if (startIndex !== null) throw new YoutubeUserError('page_limit', 'Report exceeded the refresh limit.');
  const info = analyticsCoverage(rows, startDate, endDate, core.includes(report));
  return {
    source: 'analytics_api',
    startDate,
    endDate,
    ...info,
    state: !rows.length ? 'no_data' : info.coverage.state === 'partial' ? 'partial' : 'ready',
    rows,
  };
}

// One replacement is the complete set of dimensions for this rolling window.
// A failed page or regressed coverage cannot overwrite a useful result.
async function syncOne(connectionId: string, owner: Owner, task: Task) {
  const { videoId, report } = task;
  const key = { connectionId, videoId, report };
  const unique = { ...key, period: '90d' };
  const attempt = { ...key, period: 'attempt' };
  const where = { connectionId_videoId_report_period: unique };
  try {
    const reportData = await fetchAll(connectionId, owner, task);
    const prior = (await db.youtubeReport.findUnique({ where }))?.payload as StoredReport | undefined;
    const observedAt = new Date();
    if (
      prior?.rows?.length &&
      (!reportData.rows.length ||
        (prior.latestReturnedDate && prior.latestReturnedDate > (reportData.latestReturnedDate ?? '')))
    ) {
      throw new YoutubeUserError('coverage_regressed', 'The new report is missing earlier coverage.');
    }
    const payload = reportData as Prisma.InputJsonValue;
    const entries: Prisma.PrismaPromise<unknown>[] = [
      db.youtubeReport.upsert({
        where,
        create: { ...unique, observedAt, payload },
        update: { observedAt, payload },
      }),
      db.youtubeReport.deleteMany({ where: attempt }),
    ];
    if (videoId && report === 'content_types') {
      const types = [...new Set(reportData.rows.map((r) => r.creatorContentType).filter(Boolean))];
      if (types.length === 1)
        entries.push(
          db.youtubeTrackedVideo.updateMany({
            where: { connectionId, videoId, missingSince: null },
            data: { contentType: String(types[0]) },
          }),
        );
    }
    await db.$transaction(entries);
    return null;
  } catch (error) {
    const code = failCode(error),
      observedAt = new Date();
    const previous = await db.youtubeReport.findUnique({
      where: { connectionId_videoId_report_period: attempt },
      select: { payload: true },
    });
    const tries = Number((previous?.payload as { tries?: number } | null)?.tries ?? 1) + Number(!!previous);
    const payload = { code, tries };
    await db.youtubeReport.upsert({
      where: { connectionId_videoId_report_period: attempt },
      create: { ...attempt, payload, observedAt },
      update: { payload, observedAt },
    });
    return report + '_' + code;
  }
}
// A transient server failure should not hold a video back for an entire reporting cycle.
export function retryMinutes(code: string, tries: number) {
  return /^analytics_(http_5\d\d|unavailable)$/.test(code)
    ? Math.min(60, 2 * 2 ** Math.min(5, Math.max(0, tries - 1)))
    : 45;
}
async function work(connectionId: string, owner: Owner) {
  const [videos, done, failed] = await Promise.all([
    db.youtubeTrackedVideo.findMany({
      where: {
        connectionId,
        visibility: 'public',
        missingSince: null,
        checkedAt: { gt: new Date(Date.now() - 30 * DAY) },
      },
      orderBy: { publishedAt: 'desc' },
      select: { videoId: true, publishedAt: true },
    }),
    db.youtubeReport.findMany({
      where: { connectionId, period: '90d' },
      select: { report: true, videoId: true, period: true, observedAt: true },
    }),
    db.youtubeReport.findMany({
      where: { connectionId, period: 'attempt' },
      select: { videoId: true, report: true, observedAt: true, payload: true },
    }),
  ]);
  const retryAfter = new Map(
    failed.map((f) => {
      const failure = f.payload as { code: string; tries?: number };
      return [
        f.videoId + '/' + f.report,
        f.observedAt.getTime() + retryMinutes(failure.code, failure.tries ?? 1) * MIN,
      ];
    }),
  );
  const last = new Map(done.map((r) => [r.videoId + '/' + r.report + '/' + r.period, r.observedAt.getTime()]));
  const tasks: Task[] = [];
  const enqueue = (videoId: string, report: ReportName, age: number) => {
    const key = keyOf({ videoId, report });
    if (Date.now() - (last.get(key + '/90d') ?? 0) > age && Date.now() >= (retryAfter.get(key) ?? 0))
      tasks.push({ videoId, report });
  };
  for (const name of [...core, ...audience]) enqueue('', name, 6 * 60 * MIN);
  for (const { videoId, publishedAt } of videos) {
    // Recheck newest releases every six hours. Refresh quiet catalog daily.
    const age = publishedAt && Date.now() - publishedAt.getTime() < 7 * DAY ? 360 * MIN : DAY;
    for (const name of [...core, 'retention_detail'] as ReportName[]) enqueue(videoId, name, age);
    if (tasks.length >= 5) break;
  }
  if (!tasks.length) return { pause: failed.length ? MIN : 5 * MIN, error: null, completed: false };
  const errors = await Promise.all(tasks.slice(0, 5).map((t) => syncOne(connectionId, owner, t)));
  const throttle = errors.some((x) => x && /budget_|429|scope|reconnect|disabled/.test(x));
  return { pause: throttle ? 15 * MIN : 0, error: errors.find(Boolean) ?? null, completed: errors.includes(null) };
}
export async function tickReports() {
  const now = new Date();
  const where = {
    enabled: true,
    fullScan: { gt: new Date(Date.now() - 30 * DAY) },
    connection: { status: 'connected', scopes: { contains: YOUTUBE_ANALYTICS_SCOPE } },
    OR: [{ reportsLease: null }, { reportsLease: { lt: now } }],
  };
  const current = await db.youtubeTracker.findFirst({
    where,
    orderBy: { reportsLease: { sort: 'asc', nulls: 'first' } },
    select: { connectionId: true, connection: { select: { userEmail: true, channelId: true } } },
  });
  if (!current) return;
  const { connectionId } = current,
    reportsLease = new Date(Date.now() + 5 * MIN);
  if (!(await db.youtubeTracker.updateMany({ where: { ...where, connectionId }, data: { reportsLease } })).count)
    return;
  try {
    const { pause, error, completed } = await work(connectionId, current.connection);
    await db.youtubeTracker.updateMany({
      where: { connectionId, reportsLease },
      data: {
        reportsLease: new Date(Date.now() + pause),
        ...(completed ? { reportsAt: new Date() } : {}),
        reportError: error,
      },
    });
  } catch (error) {
    await db.youtubeTracker.updateMany({
      where: { connectionId, reportsLease },
      data: { reportsLease: new Date(Date.now() + 5 * MIN), reportError: failCode(error) },
    });
  }
}
export function retentionAt(rows: AnalyticsRow[], seconds: number | null, time: number) {
  if (!seconds || time > seconds) return null;
  const matches = rows.filter(
    (r) =>
      typeof r.elapsedVideoTimeRatio === 'number' &&
      Math.abs(Number(r.elapsedVideoTimeRatio) * seconds - time) <= seconds * 0.011,
  );
  const row = matches.sort(
    (a, b) =>
      Math.abs(Number(a.elapsedVideoTimeRatio) * seconds - time) -
      Math.abs(Number(b.elapsedVideoTimeRatio) * seconds - time),
  )[0];
  return !row
    ? null
    : {
        second: +(Number(row.elapsedVideoTimeRatio) * seconds).toFixed(2),
        watchRatio: row.audienceWatchRatio ?? null,
        relative: row.relativeRetentionPerformance ?? null,
      };
}
export async function processedSummary(connectionId: string, videoId: string, seconds: number | null) {
  const all = await db.youtubeReport.findMany({
    where: { connectionId, videoId, period: '90d', report: { in: [...core, 'retention_detail'] } },
  });
  const items = Object.fromEntries(
    all.map((r) => [r.report, { ...(r.payload as StoredReport), observedAt: r.observedAt }]),
  );
  const daily = items.daily,
    plays = items.playback_locations,
    traffic = items.traffic_sources,
    retention = items.retention_detail;
  const day = daily?.latestReturnedDate ?? null;
  const shots = retention?.rows ?? [];
  return {
    source: 'analytics_api',
    state: daily?.state ?? 'pending',
    latestReturnedDate: day,
    coverage: Object.fromEntries(
      Object.entries(items).map(([name, v]) => [
        name,
        {
          start: v.startDate,
          requestedEnd: v.endDate,
          latestReturnedDate: v.latestReturnedDate,
          observedAt: v.observedAt,
          state: v.state,
        },
      ]),
    ),
    latestDay: day ? (daily.rows.find((r) => r.day === day) ?? null) : null,
    feedPlays: day
      ? (plays?.rows.find((r) => r.day === day && r.insightPlaybackLocationType === 'SHORTS_FEED')?.views ?? null)
      : null,
    swipeReferrals: day
      ? (traffic?.rows.find((r) => r.day === day && r.insightTrafficSourceType === 'SHORTS')?.views ?? null)
      : null,
    retention: {
      from: retention?.startDate ?? null,
      to: retention?.endDate ?? null,
      at4: retentionAt(shots, seconds, 4),
      at7: retentionAt(shots, seconds, 7),
      ending: seconds ? retentionAt(shots, seconds, seconds) : null,
    },
  };
}
const workers = globalThis as typeof globalThis & { ytReportWorker?: ReturnType<typeof createYoutubeWorker> };
export function startReports() {
  if (workers.ytReportWorker || process.env.NEXT_PHASE === 'phase-production-build' || !process.env.DATABASE_URL)
    return;
  workers.ytReportWorker = createYoutubeWorker(
    tickReports,
    () => console.error('YouTube reporting tick unavailable'),
    4000,
  );
  workers.ytReportWorker.wake();
}
