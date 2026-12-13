import { randomUUID } from 'node:crypto';
import { Prisma, type YoutubeTracker, type YoutubeTrackedVideo } from '@prisma/client';
import db from '../prisma';
import { getValidAccessToken } from './connections';
import { createYoutubeWorker } from './worker';
import { YoutubeUserError, type YoutubeVideo } from './types';
import { DAY, MIN, cadence, counter, groups, pacificDay, seconds } from './observations';

const API = 'https://youtube.googleapis.com/youtube/v3/';
const caps = { batch: 8500, metadata: 4200, analytics: 7000, reporting: 800 };
export type Meter = keyof typeof caps;
export async function meter(category: Meter) {
  const day = pacificDay(new Date());
  const row = await db.youtubeMeter.upsert({
    where: { day_category: { day, category } },
    create: { day, category, calls: 1 },
    update: { calls: { increment: 1 } },
  });
  if (row.calls > caps[category])
    throw new YoutubeUserError('budget_' + category, 'Daily collector budget reached.');
}
export async function readGoogle(
  token: string,
  path: string,
  params: Record<string, string>,
  kind: Meter = 'metadata',
) {
  await meter(kind);
  const url = new URL(API + path);
  url.search = new URLSearchParams(params).toString();
  const res = await fetch(url, {
    headers: { Authorization: 'Bearer ' + token },
    cache: 'no-store',
    redirect: 'error',
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new YoutubeUserError('google_' + res.status, 'YouTube did not return this report.');
  return res.json();
}

export function checkedItems(items: YoutubeVideo[], ids: string[], channelId?: string) {
  const result = new Map<string, YoutubeVideo>();
  if (!Array.isArray(items)) throw new YoutubeUserError('missing_items', 'No video list returned.');
  for (const item of items) {
    if (
      !item.id ||
      !ids.includes(item.id) ||
      result.has(item.id) ||
      (channelId && item.snippet?.channelId !== channelId)
    )
      throw new YoutubeUserError('invalid_item', 'Unexpected channel or video.');
    result.set(item.id, item);
  }
  return result;
}
function instant(s?: string) {
  return s && Number.isFinite(Date.parse(s)) ? new Date(s) : null;
}
export function metadata(item: YoutubeVideo, old: YoutubeTrackedVideo | undefined, now: Date) {
  const visibility = item.status?.privacyStatus ?? 'unknown';
  const pub = visibility === 'public';
  const previous = old?.visibility;
  const stamp = instant(item.snippet?.publishedAt);
  const republished = !!(old?.firstPublicAt && previous !== 'public' && pub);
  const publishedAt = pub ? (stamp ?? old?.publishedAt ?? now) : (old?.publishedAt ?? null);
  return {
    visibility,
    uploadStatus: item.status?.uploadStatus ?? null,
    title: item.snippet?.title ?? item.id!,
    scheduledAt: instant(item.status?.publishAt) ?? old?.scheduledAt ?? null,
    uploadedAt: old?.uploadedAt ?? (!pub && !old?.firstPublicAt ? stamp : null),
    firstPublicAt: old?.firstPublicAt ?? (pub ? now : null),
    publishedAt,
    ambiguous: !!(
      old?.ambiguous ||
      republished ||
      (pub &&
        (!stamp ||
          stamp > now ||
          (previous === 'unlisted' && !old?.firstPublicAt) ||
          (old?.scheduledAt && stamp.getTime() < old.scheduledAt.getTime() - 2 * MIN)))
    ),
    seconds: seconds(item.contentDetails?.duration) ?? old?.seconds ?? null,
    preViews: !pub && !old?.firstPublicAt ? counter(item.statistics?.viewCount) : (old?.preViews ?? null),
    region: item.contentDetails?.regionRestriction ?? Prisma.DbNull,
    checkedAt: now,
    missingSince: null,
  };
}

async function discover(token: string, channelId: string, full: boolean) {
  const page = await readGoogle(token, 'channels', { mine: 'true', part: 'contentDetails' });
  const uploads = page.items?.find((r: { id: string }) => r.id === channelId)?.contentDetails?.relatedPlaylists
    ?.uploads;
  if (!uploads) throw new YoutubeUserError('channel_mismatch', 'Uploads unavailable.');
  const ids = new Set<string>(),
    seen = new Set<string>();
  let pageToken = '';
  do {
    if (seen.has(pageToken) || seen.size >= 100)
      throw new YoutubeUserError('incomplete', 'Cannot reconcile the playlist.');
    seen.add(pageToken);
    const r = await readGoogle(token, 'playlistItems', {
      part: 'contentDetails',
      playlistId: uploads,
      maxResults: '50',
      ...(pageToken ? { pageToken } : {}),
    });
    if (!Array.isArray(r.items)) throw new YoutubeUserError('incomplete', 'Missing uploads page.');
    for (const i of r.items) if (i.contentDetails?.videoId) ids.add(i.contentDetails.videoId);
    pageToken = r.nextPageToken;
  } while (full && pageToken);
  return ids;
}

async function scan(
  token: string,
  channelId: string,
  connectionId: string,
  ids: string[],
  prior: Map<string, YoutubeTrackedVideo>,
) {
  for (const batch of groups(ids)) {
    const data = await readGoogle(token, 'videos', {
      id: batch.join(','),
      part: 'snippet,contentDetails,statistics,status',
    });
    const byId = checkedItems(data.items, batch, channelId);
    const now = new Date();
    const writes = [];
    for (const videoId of batch) {
      const item = byId.get(videoId),
        old = prior.get(videoId);
      const key = { connectionId, videoId };
      if (!item) {
        if (old)
          writes.push(
            db.youtubeTrackedVideo.updateMany({ where: key, data: { missingSince: old.missingSince ?? now } }),
          );
        continue;
      }
      const fields = metadata(item, old, now);
      writes.push(
        db.youtubeTrackedVideo.upsert({
          where: { connectionId_videoId: key },
          create: { ...key, ...fields },
          update: fields,
        }),
      );
    }
    if (writes.length) await db.$transaction(writes);
  }
}

export function dueVideos(videos: YoutubeTrackedVideo[], now: number, last: number | null) {
  return videos
    .filter((v) => {
      if (v.visibility !== 'public' || v.missingSince || !v.publishedAt) return false;
      const step = cadence(v, now) * MIN;
      return !last || Math.floor(now / step) > Math.floor(last / step) || v.firstPublicAt!.getTime() > last;
    })
    .sort((a, b) => cadence(a, now) - cadence(b, now));
}

async function collect(tracker: YoutubeTracker, lease: string) {
  const { connectionId } = tracker;
  const owner = await db.youtubeConnection.findUniqueOrThrow({
    where: { id: connectionId },
    select: { channelId: true, userEmail: true, status: true, scopes: true },
  });
  if (!owner.scopes.split(/\s+/).includes('https://www.googleapis.com/auth/youtube.readonly'))
    throw new YoutubeUserError('reconnect_required', 'Reconnect YouTube.');
  const token = await getValidAccessToken(owner.userEmail, connectionId);
  const now = Date.now();
  const full = !tracker.fullScan || now - tracker.fullScan.getTime() >= DAY;
  const refresh = full || !tracker.lastScan || now - tracker.lastScan.getTime() >= 5 * MIN - 5000;
  const prior = await db.youtubeTrackedVideo.findMany({ where: { connectionId } });
  const ids = refresh ? await discover(token, owner.channelId, full) : new Set<string>();
  for (const v of prior)
    if (
      full ||
      (v.scheduledAt &&
        v.visibility !== 'public' &&
        v.scheduledAt.getTime() <= now + 10000 &&
        v.scheduledAt.getTime() > now - 10 * MIN)
    )
      ids.add(v.videoId);
  const byId = new Map(prior.map((v) => [v.videoId, v]));
  if (ids.size) {
    await scan(token, owner.channelId, connectionId, [...ids], byId);
    if (refresh)
      await db.youtubeTracker.updateMany({
        where: { connectionId, lease },
        data: { lastScan: new Date(), ...(full ? { fullScan: new Date() } : {}) },
      });
  }
  const videos = ids.size ? await db.youtubeTrackedVideo.findMany({ where: { connectionId } }) : prior;
  const due = dueVideos(videos, Date.now(), tracker.lastOk?.getTime() ?? null);
  let fallback = !!tracker.batchRetryAt && tracker.batchRetryAt.getTime() > Date.now();
  const missed: string[] = [];
  for (const batch of groups(due)) {
    const requested = batch.map((v) => v.videoId);
    const id = requested.join(',');
    let data;
    if (!fallback)
      try {
        data = await readGoogle(token, 'videos:batchGetStats', { id, part: 'id,statistics' }, 'batch');
      } catch (e) {
        if (
          !(e instanceof YoutubeUserError) ||
          !['google_400', 'google_404', 'google_403', 'google_501', 'budget_batch'].includes(e.code)
        )
          throw e;
        fallback = true;
        await db.youtubeTracker.updateMany({
          where: { connectionId, lease },
          data: { batchRetryAt: new Date(Date.now() + 6 * 3600000) },
        });
      }
    if (fallback) data = await readGoogle(token, 'videos', { id, part: 'snippet,status,statistics' });
    const stats = checkedItems(data.items, requested, fallback ? owner.channelId : undefined);
    const observedAt = new Date();
    const bucket = new Date(Math.floor(observedAt.getTime() / MIN) * MIN);
    const rows = batch.flatMap((v) => {
      const item = stats.get(v.videoId);
      if (!item?.statistics || (fallback && item.status?.privacyStatus !== 'public')) {
        missed.push(v.videoId);
        return [];
      }
      return [
        {
          connectionId,
          videoId: v.videoId,
          bucket,
          observedAt,
          source: fallback ? 'videos.list' : 'videos.batchGetStats',
          views: counter(item.statistics.viewCount),
          likes: counter(item.statistics.likeCount),
          comments: counter(item.statistics.commentCount),
        },
      ];
    });
    if (rows.length) await db.youtubeObservation.createMany({ data: rows, skipDuplicates: true });
  }
  if (missed.length) await scan(token, owner.channelId, connectionId, missed, byId);
  if (full) await prune(connectionId, now);
  return missed.length;
}
async function prune(connectionId: string, now: number) {
  const missing = await db.youtubeTrackedVideo.findMany({
    where: { connectionId, missingSince: { lt: new Date(now - DAY) } },
    select: { videoId: true },
  });
  if (missing.length) {
    const where = { connectionId, videoId: { in: missing.map((v) => v.videoId) } };
    await db.$transaction([
      db.youtubeReport.deleteMany({ where }),
      db.youtubeStudioEntry.deleteMany({ where }),
      db.youtubeTrackedVideo.deleteMany({ where }),
    ]);
  }
  await db.youtubeObservation.deleteMany({ where: { connectionId, bucket: { lt: new Date(now - 30 * DAY) } } });
  await db.youtubeReport.deleteMany({ where: { connectionId, observedAt: { lt: new Date(now - 30 * DAY) } } });
  await db.youtubeStudioEntry.deleteMany({
    where: { connectionId, capturedAt: { lt: new Date(now - 90 * DAY) } },
  });
  await db.youtubeMeter.deleteMany({ where: { day: { lt: pacificDay(new Date(now - 35 * DAY)) } } });
}
let lastCleanup = 0;
export async function tickCounters() {
  const now = new Date();
  // Disabled or disconnected collectors cannot refresh authorizations. Expire their analytics independently of any upload data.
  if (Date.now() - lastCleanup > 3600000) {
    await db.youtubeTracker.deleteMany({
      where: {
        OR: [
          { connection: { status: 'reconnect_required', updatedAt: { lt: new Date(Date.now() - 6 * DAY) } } },
          { enabled: false, heartbeat: { lt: new Date(Date.now() - 29 * DAY) } },
          {
            enabled: true,
            startedAt: { lt: new Date(Date.now() - 29 * DAY) },
            OR: [{ fullScan: null }, { fullScan: { lt: new Date(Date.now() - 29 * DAY) } }],
          },
        ],
      },
    });
    lastCleanup = Date.now();
  }
  const due = await db.youtubeTracker.findMany({
    where: { enabled: true, nextAt: { lte: now }, connection: { status: 'connected' } },
    take: 10,
    orderBy: { nextAt: 'asc' },
  });
  for (const t of due) {
    const connectionId = t.connectionId,
      lease = randomUUID();
    const result = await db.youtubeTracker.updateMany({
      where: {
        connectionId,
        enabled: true,
        nextAt: { lte: now },
        OR: [{ leaseUntil: null }, { leaseUntil: { lt: now } }],
      },
      data: { lease, heartbeat: now, leaseUntil: new Date(Date.now() + 120000) },
    });
    if (!result.count) continue;
    try {
      const missing = await collect(t, lease);
      await db.youtubeTracker.updateMany({
        where: { connectionId, lease },
        data: {
          lastOk: new Date(),
          nextAt: new Date((Math.floor(Date.now() / MIN) + 1) * MIN),
          failures: 0,
          error: missing ? 'missing_videos_' + missing : null,
          lease: null,
          leaseUntil: null,
        },
      });
    } catch (e) {
      const code = e instanceof YoutubeUserError ? e.code : 'collector_error';
      await db.youtubeTracker.updateMany({
        where: { connectionId, lease },
        data: {
          error: code,
          failures: { increment: 1 },
          lease: null,
          leaseUntil: null,
          nextAt: new Date(Date.now() + Math.min(900000, 15000 * Math.pow(2, Math.min(t.failures, 6)))),
        },
      });
    }
  }
}
const globalWorker = globalThis as typeof globalThis & {
  ytCounterWorker?: ReturnType<typeof createYoutubeWorker>;
};
export function startAnalytics() {
  if (
    globalWorker.ytCounterWorker ||
    process.env.NEXT_PHASE === 'phase-production-build' ||
    !process.env.DATABASE_URL
  )
    return;
  globalWorker.ytCounterWorker = createYoutubeWorker(
    tickCounters,
    () => console.error('YouTube observation tick unavailable'),
    10000,
  );
  globalWorker.ytCounterWorker.wake();
}
