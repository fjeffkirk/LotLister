import type { YoutubeObservation, YoutubeTrackedVideo } from '@prisma/client';

export const MIN = 60000;
export const DAY = 1440 * MIN;
export const windows = { '15m': 15, '60m': 60, '24h': 1440, '48h': 2880 } as const;
export type WindowKey = keyof typeof windows;

export function pacificDay(date: Date) {
  return new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}

export function seconds(s?: string) {
  if (!s) return null;
  if (/^\d+(?:\.\d+)?s$/.test(s)) return Number(s.slice(0, -1)) || null;
  const m = /^P(?:(\d+)D)?T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?$/.exec(s);
  return m ? (+m[1] || 0) * 86400 + (+m[2] || 0) * 3600 + (+m[3] || 0) * 60 + (+m[4] || 0) || null : null;
}

export function counter(value?: string) {
  if (typeof value !== 'string' || !/^\d{1,19}$/.test(value)) return null;
  const n = BigInt(value);
  return n <= BigInt('9223372036854775807') ? n : null;
}
export const cadence = (v: Pick<YoutubeTrackedVideo, 'publishedAt' | 'pinned'>, now: number) => {
  const age = now - (v.publishedAt?.getTime() ?? now);
  return v.pinned || age <= 3 * DAY ? 1 : age <= 7 * DAY ? 5 : 15;
};
export function groups<T>(items: T[], n = 50) {
  const result: T[][] = [];
  for (let i = 0; i < items.length; i += n) result.push(items.slice(i, i + n));
  return result;
}
export function sampleSummary(samples: YoutubeObservation[], window: WindowKey, period: number, now = Date.now()) {
  // Observations are ascending. Never convert an absent endpoint to zero.
  const end = samples.at(-1);
  const at = end?.observedAt.getTime();
  const target = at == null ? null : at - windows[window] * MIN;
  const start =
    target == null
      ? undefined
      : nearest(samples, target, Math.min(period * MIN * 0.65, windows[window] * MIN * 0.3));
  const stale = at == null || now - at > (period * 2 + 0.5) * MIN;
  const elapsed = end && start ? end.observedAt.getTime() - start.observedAt.getTime() : null;
  const exact = !!(start && end && start !== end && start.views != null && end.views != null && !stale);
  const from = start?.observedAt.getTime() ?? target ?? 0;
  const interval = samples.filter((s) => s.observedAt.getTime() >= from);
  let gaps = 0;
  for (let i = 1; i < interval.length; i++) {
    const dt = interval[i].observedAt.getTime() - interval[i - 1].observedAt.getTime();
    gaps += Math.max(0, Math.round(dt / (MIN * period)) - 1);
  }
  const delta = (key: 'views' | 'likes' | 'comments') => {
    const a = start?.[key],
      b = end?.[key];
    return exact && a != null && b != null ? String(b - a) : null;
  };
  return {
    source: 'data_api_snapshot',
    method: end?.source ?? null,
    observedAt: end?.observedAt.toISOString() ?? null,
    expectedMinutes: period,
    state: !end ? 'pending' : stale ? 'stale' : !exact ? 'partial' : gaps ? 'gaps' : 'ready',
    views: end?.views?.toString() ?? null,
    likes: end?.likes?.toString() ?? null,
    comments: end?.comments?.toString() ?? null,
    requestedWindow: window,
    actualWindow: {
      from: start?.observedAt.toISOString() ?? null,
      to: end?.observedAt.toISOString() ?? null,
      seconds: elapsed == null ? null : Math.round(elapsed / 1000),
    },
    coverage: { samples: interval.length, estimatedMissed: gaps, hasEndpoints: exact },
    change: { views: delta('views'), likes: delta('likes'), comments: delta('comments') },
  };
}
export function nearest<T extends { observedAt: Date }>(samples: T[], target: number, maxDistance: number) {
  let best: T | undefined;
  for (const sample of samples) {
    const d = Math.abs(sample.observedAt.getTime() - target);
    if (d <= maxDistance) {
      best = sample;
      maxDistance = d;
    }
  }
  return best;
}
export function observedVideo(v: YoutubeTrackedVideo) {
  return {
    videoId: v.videoId,
    title: v.title,
    publishedAt: v.publishedAt,
    scheduledAt: v.scheduledAt,
    uploadedAt: v.uploadedAt,
    firstPublicAt: v.firstPublicAt,
    ambiguous: v.ambiguous,
    visibility: v.visibility,
    uploadStatus: v.uploadStatus,
    region: v.region,
    seconds: v.editSeconds ?? v.seconds,
    prePublicViews: v.preViews?.toString() ?? null,
    contentType: v.contentType,
    topic: v.topic,
    format: v.format,
    pinned: v.pinned,
    checkedAt: v.checkedAt,
  };
}
