import { groupedCounts } from './groups';
import type { YoutubeObservation } from '@prisma/client';
import { processedSummary } from './sync';
import { z } from 'zod';
import db from '../prisma';
import { connectionStatus } from './connections';
import { assertSameChannel } from './policy';
import { YoutubeUserError } from './types';
import { cadence, DAY, MIN, observedVideo, pacificDay, sampleSummary, windows } from './observations';

export const binding = z
  .object({
    connectionId: z.string().min(8).max(40),
    expectedChannelId: z.string().regex(/^UC[A-Za-z0-9_-]{22}$/),
  })
  .strict();
export const videoKey = z.string().regex(/^[A-Za-z0-9_-]{11}$/);
export const liveInput = binding.extend({
  window: z.enum(['15m', '60m', '24h', '48h']).default('60m'),
  videoIds: z
    .array(videoKey)
    .min(1)
    .max(50)
    .refine((ids) => new Set(ids).size === ids.length)
    .optional(),
  mode: z.enum(['recent', 'catalog']).default('recent'),
  offset: z.number().int().min(0).max(10000).default(0),
});
export type Binding = z.infer<typeof binding>;

export async function authorize(account: string, b: Binding) {
  const c = await connectionStatus(account, b.connectionId);
  assertSameChannel(c.channelId, b.expectedChannelId);
  if (c.status !== 'connected' || !c.scopes.includes('https://www.googleapis.com/auth/youtube.readonly'))
    throw new YoutubeUserError('reconnect_required', 'Reconnect the selected YouTube channel.');
  return c;
}
export async function trackingHealth(account: string, b: Binding) {
  const c = await connectionStatus(account, b.connectionId);
  assertSameChannel(c.channelId, b.expectedChannelId);
  if (c.status !== 'connected' || !c.scopes.includes('https://www.googleapis.com/auth/youtube.readonly'))
    return { state: 'reconnect_required' as const, channelId: b.expectedChannelId };
  const { connectionId } = b;
  const day = pacificDay(new Date());
  const [tracker, quota, publicVideos, latest, coverage, gaps, bulkState, failures] = await Promise.all([
    db.youtubeTracker.findUnique({ where: { connectionId } }),
    db.youtubeMeter.findMany({ where: { day } }),
    db.youtubeTrackedVideo.count({ where: { connectionId, visibility: 'public', missingSince: null } }),
    db.youtubeObservation.findFirst({
      where: { connectionId },
      orderBy: { observedAt: 'desc' },
      select: { observedAt: true },
    }),
    db.youtubeReport.groupBy({
      by: ['report', 'period'],
      where: { connectionId, period: { in: ['90d', 'attempt'] } },
      _max: { observedAt: true },
      _count: true,
    }),
    db.$queryRaw<{ videoId: string; minutes: number }[]>`
      SELECT v."videoId", GREATEST(0,15-count(o.bucket))::int AS minutes FROM "YoutubeTrackedVideo" v
      LEFT JOIN "YoutubeObservation" o ON o."connectionId"=v."connectionId" AND o."videoId"=v."videoId"
      AND o.bucket>=date_trunc('minute',CURRENT_TIMESTAMP AT TIME ZONE 'UTC')-interval '15 minutes'
      AND o.bucket<date_trunc('minute',CURRENT_TIMESTAMP AT TIME ZONE 'UTC')
      WHERE v."connectionId"=${connectionId} AND v.visibility='public'
      AND v."publishedAt">now()-interval '72 hours' AND v."firstPublicAt"<now()-interval '16 minutes' AND v."missingSince" IS NULL
      GROUP BY 1 HAVING count(o.bucket)<15 LIMIT 30`,
    db.youtubeReport.findFirst({ where: { connectionId, report: 'bulk_status' }, select: { payload: true } }),
    db.youtubeReport.findMany({
      where: { connectionId, period: 'attempt' },
      take: 5,
      orderBy: { observedAt: 'desc' },
      select: { report: true, observedAt: true, payload: true },
    }),
  ]);
  return {
    missingMinutesLast15: gaps,
    bulkStatus: bulkState?.payload ?? null,
    recentReportFailures: failures,
    channelId: b.expectedChannelId,
    source: 'data_api_snapshot',
    enabled: tracker?.enabled ?? false,
    bulk: tracker?.bulk ?? false,
    heartbeat: tracker?.heartbeat ?? null,
    lastSuccessfulFetchAt: tracker?.lastOk ?? null,
    observedAt: latest?.observedAt ?? null,
    lastDiscovery: tracker?.lastScan ?? null,
    lastFullScan: tracker?.fullScan ?? null,
    state: !tracker?.enabled
      ? 'disabled'
      : tracker.error
        ? 'error'
        : !tracker.lastOk
          ? 'starting'
          : Date.now() - tracker.lastOk.getTime() > 150000
            ? 'stale'
            : 'ready',
    reportsAt: tracker?.reportsAt ?? null,
    publicVideos,
    collectorError: tracker?.error ?? null,
    reportError: tracker?.reportError ?? null,
    projectCollectorCalls: quota,
    reportCoverage: coverage,
    checkedAt: new Date().toISOString(),
  };
}

async function querySamples(connectionId: string, ids: string[], span: number) {
  const rows = await db.youtubeObservation.findMany({
    where: { connectionId, videoId: { in: ids }, observedAt: { gte: new Date(Date.now() - (span + 35) * MIN) } },
    orderBy: { observedAt: 'asc' },
  });
  const map = new Map<string, YoutubeObservation[]>();
  for (const r of rows) {
    if (!map.has(r.videoId)) map.set(r.videoId, []);
    map.get(r.videoId)!.push(r);
  }
  return map;
}

export async function liveRead(account: string, b: z.infer<typeof liveInput>) {
  await authorize(account, b);
  const { connectionId, window, mode, videoIds, offset } = b;
  const tracker = await db.youtubeTracker.findUnique({ where: { connectionId } });
  if (!tracker?.enabled) return { state: 'disabled' as const, channelId: b.expectedChannelId, rows: [] };
  const now = Date.now();
  const available = await db.youtubeTrackedVideo.findMany({
    where: {
      connectionId,
      missingSince: null,
      checkedAt: { gt: new Date(Date.now() - 30 * DAY) },
      ...(videoIds
        ? { videoId: { in: videoIds } }
        : {
            visibility: 'public',
            ...(mode === 'recent' ? { publishedAt: { gte: new Date(now - 3 * DAY) } } : {}),
          }),
    },
    orderBy: [{ publishedAt: 'desc' }, { videoId: 'asc' }],
  });
  if (videoIds && available.length !== videoIds.length)
    throw new YoutubeUserError('not_found', 'Video has not been verified on this channel.');
  const selection = available.slice(offset, offset + 50);
  const span = windows[window],
    rows = [];
  for (let i = 0; i < selection.length; i += 10) {
    const page = selection.slice(i, i + 10);
    const map = await querySamples(
      connectionId,
      page.map((v) => v.videoId),
      span,
    );
    for (const v of page) {
      const period = cadence(v, now);
      const samples = (v.visibility === 'public' ? (map.get(v.videoId) ?? []) : []).filter(
        (s) => s.observedAt.getTime() >= now - (span + period * 3) * MIN,
      );
      const summary = sampleSummary(samples, window, period, now);
      const timeline =
        videoIds?.length === 1
          ? samples
              .slice(-summary.coverage.samples)
              .filter((s, j, arr) => j % Math.ceil(arr.length / 180) === 0 || j === arr.length - 1)
              .map((s) => ({
                at: s.observedAt,
                views: s.views?.toString() ?? null,
                likes: s.likes?.toString() ?? null,
                comments: s.comments?.toString() ?? null,
              }))
          : undefined;
      rows.push({ ...observedVideo(v), ...summary, timeline });
    }
  }
  const covered = rows.filter((r) => r.change.views != null);
  const complete = !!tracker.fullScan && available.length > 0 && covered.length === available.length;
  return {
    channelId: b.expectedChannelId,
    source: 'data_api_snapshot',
    mode: videoIds ? 'selection' : mode,
    state: !rows.length
      ? 'no_data'
      : rows.some((r) => r.state === 'stale')
        ? 'stale'
        : complete && rows.every((r) => r.state === 'ready')
          ? 'ready'
          : 'partial',
    groups: !videoIds && offset === 0 ? await groupedCounts(b, window) : undefined,
    requestedWindow: window,
    asOf: new Date(now),
    lastSuccessfulFetchAt: tracker.lastOk,
    observedAt:
      rows
        .map((r) => r.observedAt)
        .filter(Boolean)
        .sort()
        .at(-1) ?? null,
    coverage: {
      matching: available.length,
      returned: rows.length,
      hasEndpoints: covered.length,
      fullScanAt: tracker.fullScan,
    },
    nextOffset: offset + rows.length < available.length ? offset + rows.length : null,
    observedGroupChange: complete
      ? String(covered.reduce((sum, r) => sum + BigInt(r.change.views!), BigInt(0)))
      : null,
    note: 'Observed changes in cumulative YouTube counters. Figures may be revised. Studio Realtime estimates are separate.',
    rows,
  };
}

// Older connected clients can read narrow, verified observations in youtube_video_get.
export async function videoSnapshot(connectionId: string, videoId: string, analytics = false) {
  const video = await db.youtubeTrackedVideo.findUnique({
    where: { connectionId_videoId: { connectionId, videoId } },
    include: { tracker: { select: { enabled: true, lastOk: true } } },
  });
  if (
    !video?.tracker.enabled ||
    video.missingSince ||
    Date.now() - video.checkedAt.getTime() > 30 * DAY ||
    video.visibility !== 'public'
  )
    return null;
  const now = Date.now(),
    period = cadence(video, now);
  const samples = (await querySamples(connectionId, [videoId], 60)).get(videoId) ?? [];
  return {
    lastSuccessfulFetchAt: video.tracker.lastOk,
    ...sampleSummary(samples, '60m', period, now),
    last15: sampleSummary(samples, '15m', period, now),
    processed: analytics
      ? await processedSummary(connectionId, videoId, video.editSeconds ?? video.seconds)
      : undefined,
    readings: samples.slice(-12).map((r) => ({
      at: r.observedAt,
      views: r.views?.toString() ?? null,
      likes: r.likes?.toString() ?? null,
      comments: r.comments?.toString() ?? null,
    })),
  };
}
