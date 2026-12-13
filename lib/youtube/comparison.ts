import { z } from 'zod';
import type { YoutubeTrackedVideo as Video, YoutubeObservation } from '@prisma/client';
import db from '../prisma';
import { authorize, binding, videoKey } from './live';
import { observedVideo, DAY, MIN, nearest } from './observations';
import { processedSummary } from './sync';
import { studioRead } from './studio';
import { YoutubeUserError } from './types';
import { YOUTUBE_ANALYTICS_SCOPE } from './config';

export const checkpoints = {
  '15m': 15,
  '1h': 60,
  '3h': 180,
  '6h': 360,
  '24h': 1440,
  '48h': 2880,
  '72h': 4320,
  '7d': 10080,
} as const;
export const compareInput = binding.extend({ videoId: videoKey });
type Mark = keyof typeof checkpoints;
const marks = Object.keys(checkpoints) as Mark[];
import { classification, duration } from './classification';
function reason(v: Video, target: Video) {
  if (v.visibility !== 'public' || !v.firstPublicAt || !v.publishedAt || v.ambiguous) return 'unverified_release';
  if (v.preViews != null && v.preViews > BigInt(0)) return 'pre_public_views';
  if (['recap', 'other'].includes(classification(v))) return 'other_format';
  if (
    !duration(v) ||
    !duration(target) ||
    Math.abs(duration(v)! - duration(target)!) > Math.max(3, duration(target)! * 0.25)
  )
    return 'duration';
  if (!target.topic || v.topic?.toLowerCase() !== target.topic.toLowerCase()) return 'subject_not_matched';
  if (target.format && v.format?.toLowerCase() !== target.format.toLowerCase()) return 'manual_format';
  return null;
}
export function checkpoint(
  v: Video,
  mark: Mark,
  samples: Pick<YoutubeObservation, 'observedAt' | 'views'>[],
  now = Date.now(),
) {
  const age = checkpoints[mark],
    time = (v.publishedAt?.getTime() ?? 0) + age * MIN;
  const status =
    !v.firstPublicAt || v.visibility !== 'public' || !v.publishedAt || v.ambiguous
      ? 'unverified_release'
      : time > now
        ? 'upcoming'
        : null;
  const sample = status
    ? undefined
    : nearest(
        samples.filter((s) => s.views != null && s.observedAt >= v.firstPublicAt!),
        time,
        (age >= 4320 ? 3 : 1) * MIN,
      );
  return {
    state: status ?? (sample ? 'observed' : 'missed'),
    views: sample?.views?.toString() ?? null,
    at: sample?.observedAt ?? null,
    actualAgeSeconds: sample ? Math.round((sample.observedAt.getTime() - v.publishedAt!.getTime()) / 1000) : null,
  };
}
function median(values: string[]) {
  const vals = values.map((n) => BigInt(n)).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (!vals.length) return null;
  const center = vals.length >> 1;
  if (vals.length % 2) return String(vals[center]);
  const sum = vals[center - 1] + vals[center];
  return String(sum / BigInt(2)) + (sum % BigInt(2) ? '.5' : '');
}
export async function compare(account: string, b: z.infer<typeof compareInput>) {
  const c = await authorize(account, b);
  const { connectionId, videoId } = b;
  const all = await db.youtubeTrackedVideo.findMany({
    where: {
      connectionId,
      tracker: { enabled: true },
      missingSince: null,
      checkedAt: { gt: new Date(Date.now() - 30 * DAY) },
    },
    orderBy: { publishedAt: 'desc' },
  });
  const target = all.find((v) => v.videoId === videoId);
  if (!target) throw new YoutubeUserError('not_found', 'Verify this video on the selected channel.');
  const skipped: Record<string, number> = {},
    pool: Video[] = [target];
  const blocked = reason(target, target);
  if (!blocked)
    for (const v of all) {
      if (!v.publishedAt || !target.publishedAt || v.publishedAt >= target.publishedAt) continue;
      const why = reason(v, target);
      if (why) skipped[why] = (skipped[why] ?? 0) + 1;
      else if (pool.length < 11) pool.push(v);
    }
  const now = Date.now();
  const rows = await Promise.all(
    pool.map(async (v) => {
      const times = marks
        .map((mark) => (v.publishedAt?.getTime() ?? 0) + checkpoints[mark] * MIN)
        .filter((t) => t <= now && t >= now - 31 * DAY);
      const samples = times.length
        ? await db.youtubeObservation.findMany({
            where: {
              connectionId,
              videoId: v.videoId,
              OR: times.map((t) => ({ observedAt: { gte: new Date(t - 3 * MIN), lte: new Date(t + 3 * MIN) } })),
            },
            select: { observedAt: true, views: true },
          })
        : [];
      return {
        ...observedVideo(v),
        classification: classification(v),
        publicAgeSeconds:
          v.visibility === 'public' && v.publishedAt && !v.ambiguous
            ? Math.floor((now - v.publishedAt.getTime()) / 1000)
            : null,
        checkpoints: Object.fromEntries(marks.map((mark) => [mark, checkpoint(v, mark, samples, now)])),
      };
    }),
  );
  const benchmarks = Object.fromEntries(
    marks.map((mark) => {
      const values = rows
        .slice(1)
        .map((r) => r.checkpoints[mark].views)
        .filter((s): s is string => s != null);
      return [
        mark,
        {
          n: values.length,
          median: median(values),
          missed: rows.slice(1).filter((r) => r.checkpoints[mark].state === 'missed').length,
        },
      ];
    }),
  );
  const [studio, processed] = await Promise.all([
    studioRead(account, { ...b, offset: 0 }),
    c.scopes.includes(YOUTUBE_ANALYTICS_SCOPE) ? processedSummary(connectionId, videoId, duration(target)) : null,
  ]);
  const evidence = studio.rows.find(
    (r) => r.values.shownInFeed != null || r.values.stayed != null || r.values.swiped != null,
  );
  return {
    channelId: b.expectedChannelId,
    source: 'data_api_snapshot',
    observedAt:
      rows
        .flatMap((r) => Object.values(r.checkpoints).map((o) => o.at?.toISOString()))
        .filter(Boolean)
        .sort()
        .at(-1) ?? null,
    checkedAt: new Date(now),
    state: blocked ? 'limited' : 'available',
    target: rows[0],
    previous: rows.slice(1),
    benchmarks,
    excluded: skipped,
    blocked,
    rule: 'Previous ten public Shorts within 25% or 3 seconds, matching manual subject and format if specified. Unconfirmed short videos are provisional. Missed samples are excluded.',
    processed,
    studioEvidence: evidence ?? null,
    exposure: evidence?.values.shownInFeed == null ? 'unknown' : 'imported',
    studioUrl: 'https://studio.youtube.com/video/' + videoId + '/analytics/tab-overview/period-default',
  };
}
