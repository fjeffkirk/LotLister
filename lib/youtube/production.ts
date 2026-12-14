import { z } from 'zod';
import prisma from '../prisma';
import { listChannelVideos } from './api';
import { rankVideos } from './cleanup';
import { getValidAccessToken, requireOwnedConnection } from './connections';
import { assertSameChannel, resolvePublishInstant } from './policy';
import { type YoutubeVideo, YoutubeUserError } from './types';
import { youtubeConfigured } from './config';

const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const grid = z.object({
  timeZone: z.string().min(1).max(80),
  times: z.array(hhmm).min(1).max(48).refine(a => new Set(a).size === a.length),
}).strict();
export const channelBinding = z.object({
  connectionId: z.string().min(8).max(40), expectedChannelId: z.string().regex(/^UC[A-Za-z0-9_-]{22}$/),
}).strict();
export const operationsInput = channelBinding.extend({ grid: grid.optional() });
type Channel = z.infer<typeof channelBinding>;
type Grid = z.infer<typeof grid>;

function channelGrid(b: Channel) {
  const raw = process.env.YOUTUBE_CHANNEL_GRIDS?.trim();
  if (!raw) return undefined;
  const configs = z.array(channelBinding.extend({ grid })).max(50).parse(JSON.parse(raw));
  const matching = configs.filter(c => c.connectionId === b.connectionId && c.expectedChannelId === b.expectedChannelId);
  if (matching.length > 1) throw new Error('Multiple grids for one channel.');
  return matching[0]?.grid;
}

const hour = 3_600_000;

export function scheduleAudit(videos: YoutubeVideo[], now: Date, spec?: Grid) {
  const booked = videos.filter(v => v.status?.publishAt != null);
  const byTime = new Map<number, YoutubeVideo[]>();
  const issues: { videoId?: string; reason: string }[] = [];
  for (const v of booked) {
    const ms = Date.parse(v.status!.publishAt!);
    if (!Number.isFinite(ms)) { issues.push({ videoId: v.id, reason: 'invalid_time' }); continue; }
    byTime.set(ms, [...(byTime.get(ms) ?? []), v]);
    for (const [bad, reason] of [
      [ms <= now.getTime(), 'past_time'],
      [v.status?.privacyStatus !== 'private', 'unexpected_visibility'],
      [v.status?.uploadStatus !== 'processed' || v.status?.failureReason || v.status?.rejectionReason, 'check_processing'],
      [v.contentDetails?.regionRestriction, 'region_restriction'],
    ] as const) if (bad) issues.push({ videoId: v.id, reason });
  }
  const schedule = [...byTime.entries()].sort(([a], [b]) => a - b).map(([ms, entries]) => ({
    publishAt: new Date(ms).toISOString(), videoIds: entries.map(v => v.id),
  }));
  const conflicts = schedule.filter(s => s.videoIds.length > 1);
  const base = { scheduledCount: booked.length, schedule, conflicts, issues };
  if (!spec) return { ...base, coverage: null };
  const clock = new Intl.DateTimeFormat('sv-SE', { timeZone: spec.timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
  const today = Date.parse(clock.format(now) + 'T00:00:00Z');
  const slots: { publishAt: string; local: string; videoIds: (string | undefined)[]; state: string }[] = [];
  const limit = now.getTime() + 48 * hour;
  for (let i = 0; i < 4; i++) {
    const day = new Date(today + i * 24 * hour).toISOString().slice(0, 10);
    for (const t of [...spec.times].sort()) {
      const local = day + 'T' + t;
      // Match the scheduler's daylight-saving rules, including gaps and ambiguous times.
      const instant = resolvePublishInstant(local + ':00', spec.timeZone, new Date(0));
      if (instant <= now || instant.getTime() > limit) continue;
      const videoIds = (byTime.get(instant.getTime()) ?? []).map(v => v.id);
      const state = !videoIds.length ? 'open' : videoIds.length > 1 ? 'conflict'
        : issues.some(x => x.videoId === videoIds[0]) ? 'review' : 'booked';
      slots.push({ publishAt: instant.toISOString(), local, videoIds, state });
    }
  }
  const dayOne = slots.filter(s => Date.parse(s.publishAt) <= now.getTime() + 24 * hour);
  const offGrid = schedule.filter(s => Date.parse(s.publishAt) > now.getTime() && Date.parse(s.publishAt) <= limit &&
    !slots.some(t => t.publishAt === s.publishAt));
  return { ...base, coverage: { timeZone: spec.timeZone, slots, offGrid,
    next24h: { expected: dayOne.length, booked: dayOne.filter(s => s.state === 'booked').length },
    firstOpen: slots.find(s => s.state === 'open')?.publishAt ?? null,
    verification: 'Confirm each upcoming ID with youtube_video_get. A processed upload alone does not verify editorial approval.' } };
}

async function queue(accountId: string, b: Channel, now: Date) {
  const rows = await prisma.youtubeUploadJob.findMany({
    where: { userEmail: accountId, connectionId: b.connectionId, channelId: b.expectedChannelId,
      OR: [
        { status: { in: ['waiting_media', 'queued', 'uploading', 'uploaded', 'processing', 'uncertain'] } },
        { completionUncertain: true },
        { updatedAt: { gte: new Date(now.getTime() - 7 * 24 * hour) },
          OR: [{ status: { in: ['held', 'failed', 'rejected'] } }, { thumbnailStatus: 'failed' }] },
      ] },
    select: { id: true, youtubeVideoId: true, status: true, errorCode: true, nextAttemptAt: true,
      updatedAt: true, completionUncertain: true, thumbnailStatus: true, publishAt: true, progressBytes: true, byteSize: true },
    orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }], take: 51,
  });
  const jobs = rows.slice(0, 50).map(r => {
    const inactive = now.getTime() - r.updatedAt.getTime() > 15 * 60_000;
    const action = r.completionUncertain || r.status === 'uncertain' ? 'reconcile_before_retry'
      : r.status === 'held' ? 'respect_hold'
      : r.errorCode === 'reconnect_required' ? 'reconnect'
      : ['failed', 'rejected'].includes(r.status) ? 'inspect_failure'
      : r.thumbnailStatus === 'failed' ? 'inspect_thumbnail'
      : r.nextAttemptAt && r.nextAttemptAt > now ? 'wait_for_retry'
      : inactive ? 'check_stalled_job' : 'monitor';
    return { jobId: r.id, videoId: r.youtubeVideoId, status: r.status, action,
      errorCode: r.errorCode, updatedAt: r.updatedAt, nextAttemptAt: r.nextAttemptAt, requestedPublishAt: r.publishAt,
      progressBytes: r.progressBytes.toString(), totalBytes: r.byteSize.toString() };
  });
  return { workerEnabled: youtubeConfigured() && process.env.YOUTUBE_WORKER_ENABLED !== 'false',
    jobs, truncated: rows.length > 50, historyDays: 7 };
}

// Called only after a verified owner inventory. Errors must not hide that inventory
// or turn an unavailable queue/grid into a false all-clear.
export async function productionSnapshot(accountId: string, b: Channel, videos: YoutubeVideo[], override?: Grid) {
  const now = new Date();
  let audit;
  try { audit = scheduleAudit(videos, now, override ?? channelGrid(b)); }
  catch { audit = { ...scheduleAudit(videos, now), coverage: null, gridError: 'Check the channel grid and timezone.' }; }
  const uploads = await queue(accountId, b, now).catch(() => ({ unavailable: true }));
  return { checkedAt: now.toISOString(), ...audit, uploads };
}

export async function channelOperations(accountId: string, args: unknown, includeInventory = false) {
  const p = operationsInput.parse(args);
  const c = await requireOwnedConnection(accountId, p.connectionId);
  assertSameChannel(c.channelId, p.expectedChannelId);
  if (c.status !== 'connected') throw new YoutubeUserError('reconnect_required', 'Reconnect the selected channel.');
  const token = await getValidAccessToken(accountId, p.connectionId);
  const videos = await listChannelVideos(token, c.channelId);
  const report = { connectionId: c.id, channelId: c.channelId, total: videos.length, complete: true,
    retrievedAt: new Date().toISOString(), production: await productionSnapshot(accountId, p, videos, p.grid) };
  if (!includeInventory) return report;
  // Retain the inventory's ranking and public response fields without a second channel scan.
  const ranking = rankVideos(videos);
  return { ...report, rankingMetric: 'lifetime_view_count', tieBreak: 'video_id_ascending',
    protectedVideoIds: ranking.slice(0, 5).map(v => v.id),
    videos: ranking.map((v, i) => ({ rank: i + 1, videoId: v.id, title: v.snippet?.title,
      statistics: v.statistics, visibility: v.status?.privacyStatus, publishAt: v.status?.publishAt ?? null,
      watchUrl: 'https://www.youtube.com/watch?v=' + v.id })),
  };
}
