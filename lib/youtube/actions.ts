import { z } from 'zod';
import db from '../prisma';
import { authorize, binding, liveInput, liveRead, trackingHealth, videoKey } from './live';
import { compare, compareInput } from './comparison';
import { classification, publicDay } from './classification';
import { importInput, saveStudio, studioInput, studioRead, verifyLocal } from './studio';
import { analyticsDateRange, readMcpYoutubeAnalytics, reportNames, type AnalyticsRow } from './analytics';
import { type StoredReport } from './sync';
import { DAY, observedVideo } from './observations';
import { revenueScope, YOUTUBE_ANALYTICS_SCOPE } from './config';
import { YoutubeUserError } from './types';

const operations = z.enum([
  'index',
  'health',
  'live',
  'compare',
  'studio',
  'import',
  'tag',
  'tracking',
  'purge',
  'bulk',
  'reports',
  'bulk_files',
]);
const tag = binding.extend({
  videoId: videoKey,
  topic: z.string().trim().max(60),
  format: z.string().trim().max(60),
  editSeconds: z.number().positive().max(86400).nullable(),
  pinned: z.boolean(),
});
const detail = binding.extend({
  report: z.enum(reportNames),
  videoId: videoKey.optional(),
  startIndex: z.number().int().min(1).max(10000).default(1),
  days: z.union([z.literal(7), z.literal(28), z.literal(90)]).default(90),
});
const switchInput = binding.extend({ enabled: z.boolean() });
export async function observationAction(account: string, input: unknown) {
  const { action, ...args } = z.object({ action: operations }).passthrough().parse(input);
  const b = binding.parse({ connectionId: args.connectionId, expectedChannelId: args.expectedChannelId });
  const { connectionId } = b;
  if (action === 'health') return trackingHealth(account, b);
  if (action === 'live') return liveRead(account, liveInput.parse(args));
  if (action === 'compare') return compare(account, compareInput.parse(args));
  if (action === 'studio') return studioRead(account, studioInput.parse(args));
  if (action === 'import') return saveStudio(account, importInput.parse(args));
  const owner = await authorize(account, b);
  const reports = owner.scopes.includes(YOUTUBE_ANALYTICS_SCOPE);
  if (action === 'tracking') {
    const { enabled } = switchInput.parse(args);
    const tracker = await db.youtubeTracker.upsert({
      where: { connectionId },
      create: { connectionId, enabled },
      update: {
        enabled,
        nextAt: new Date(),
        ...(!enabled ? { bulk: false, heartbeat: new Date() } : { lastScan: null, fullScan: null }),
      },
      select: { enabled: true },
    });
    return tracker;
  }
  if (action === 'purge') {
    const { confirm } = binding.extend({ confirm: z.literal('ERASE OBSERVATIONS') }).parse(args);
    if (confirm) await db.youtubeTracker.deleteMany({ where: { connectionId } });
    return { erased: true };
  }
  if (action === 'bulk') {
    const { enabled } = switchInput.parse(args);
    if (!reports) throw new YoutubeUserError('needs_scope', 'Reconnect with Analytics permission.');
    await db.youtubeTracker.updateMany({ where: { connectionId, enabled: true }, data: { bulk: enabled } });
    return { bulk: enabled };
  }
  if (action === 'index') {
    const videos = await db.youtubeTrackedVideo.findMany({
      where: { connectionId, missingSince: null, checkedAt: { gte: new Date(Date.now() - 30 * DAY) } },
      orderBy: [{ publishedAt: { sort: 'desc', nulls: 'last' } }, { scheduledAt: 'asc' }],
    });
    const studio = await db.youtubeStudioEntry.findMany({
      where: { connectionId },
      select: { videoId: true, payload: true },
      orderBy: { capturedAt: 'desc' },
      take: 5000,
    });
    const supplied = new Set(
      studio
        .filter((e) => {
          const f = e.payload as AnalyticsRow;
          return f.shownInFeed != null || f.stayed != null || f.swiped != null;
        })
        .map((e) => e.videoId),
    );
    return {
      health: await trackingHealth(account, b),
      reports,
      monetary: owner.scopes.includes(revenueScope),
      videos: videos.map((v) => ({
        ...observedVideo(v),
        editSeconds: v.editSeconds,
        kind: classification(v),
        today: v.visibility === 'public' && v.publishedAt && publicDay(v.publishedAt) === publicDay(new Date()),
        hasStudio: supplied.has(v.videoId),
      })),
    };
  }
  if (action === 'tag') {
    const { videoId, topic, format, pinned, editSeconds } = tag.parse(args);
    await verifyLocal(connectionId, [videoId]);
    await db.youtubeTrackedVideo.update({
      where: { connectionId_videoId: { connectionId, videoId } },
      data: { topic: topic || null, format: format || null, pinned, editSeconds },
    });
    return { saved: true };
  }
  if (!reports) throw new YoutubeUserError('needs_scope', 'Reconnect with Analytics permission.');
  if (action === 'bulk_files') {
    const { videoId } = binding.extend({ videoId: videoKey.optional() }).parse(args);
    if (videoId) await verifyLocal(connectionId, [videoId]);
    const files = await db.youtubeReport.findMany({
      where: { connectionId, report: { startsWith: 'channel_' } },
      take: 120,
      orderBy: { observedAt: 'desc' },
      select: { report: true, period: true, observedAt: true },
    });
    if (!videoId) return { source: 'reporting_api', rows: files };
    const matches = await db.$queryRaw<{ report: string; period: string; observedAt: Date; data: AnalyticsRow }[]>`
     SELECT r.report,r.period,r."observedAt",x AS data FROM "YoutubeReport" r
     JOIN LATERAL jsonb_array_elements(r.payload->'rows') x ON true
     WHERE r."connectionId"=${connectionId} AND r.report LIKE 'channel_%' AND x->>'video_id'=${videoId}
     ORDER BY r.period DESC LIMIT 500`;
    return { source: 'reporting_api', rows: matches.map((r) => ({ report: r.report, ...r.data })) };
  }
  const { videoId, report, startIndex, days } = detail.parse(args);
  if (videoId) await verifyLocal(connectionId, [videoId]);
  const { startDate, endDate } = analyticsDateRange(days);
  const cached = await db.youtubeReport.findUnique({
    where: { connectionId_videoId_report_period: { connectionId, videoId: videoId ?? '', period: '90d', report } },
  });
  if (cached && days === 90 && startIndex === 1) {
    const data = cached.payload as StoredReport;
    return {
      ...data,
      observedAt: cached.observedAt,
      stale: Date.now() - cached.observedAt.getTime() > 26 * 3600000,
    };
  }
  if (
    days === 90 &&
    ['daily', 'content_types', 'traffic_sources', 'playback_locations', 'retention_detail'].includes(report)
  ) {
    return { state: 'pending', rows: [], source: 'analytics_api', startDate, endDate };
  }
  return readMcpYoutubeAnalytics(account, {
    ...b,
    report,
    videoIds: videoId ? [videoId] : [],
    startIndex,
    startDate,
    endDate,
  });
}
