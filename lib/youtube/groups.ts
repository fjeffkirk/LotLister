import db from '../prisma';
import { DAY, MIN, cadence, type WindowKey, windows } from './observations';
import { classification, publicDay } from './classification';
import { type Binding } from './live';

// Two bounded index lookups per video. Do not pull 48 hours of minute rows for the catalog.
export async function groupedCounts({ connectionId }: Binding, window: WindowKey) {
  const now = Date.now(),
    today = publicDay(new Date(now)),
    span = windows[window] * MIN;
  type Pair = {
    videoId: string;
    first: Date | null;
    last: Date | null;
    before: bigint | null;
    after: bigint | null;
  };
  const [videos, pairs] = await Promise.all([
    db.youtubeTrackedVideo.findMany({
      where: {
        connectionId,
        visibility: 'public',
        missingSince: null,
        checkedAt: { gt: new Date(now - 30 * DAY) },
      },
    }),
    db.$queryRaw<Pair[]>`
  SELECT v."videoId", s."observedAt" AS first,e."observedAt" AS last,s.views AS before,e.views AS after
  FROM "YoutubeTrackedVideo" v
  LEFT JOIN LATERAL (
    SELECT "observedAt",views FROM "YoutubeObservation" o WHERE o."connectionId"=v."connectionId" AND o."videoId"=v."videoId"
    ORDER BY o."observedAt" DESC LIMIT 1
  ) e ON TRUE
  LEFT JOIN LATERAL (
    SELECT "observedAt",views FROM "YoutubeObservation" o WHERE o."connectionId"=v."connectionId" AND o."videoId"=v."videoId"
    AND o."observedAt" BETWEEN e."observedAt"-(${span}::bigint * interval '1 millisecond')-interval '10 minutes'
    AND e."observedAt"-(${span}::bigint * interval '1 millisecond')+interval '10 minutes'
    ORDER BY abs(extract(epoch from (e."observedAt"-o."observedAt"))*1000-${span}::bigint),o."observedAt" DESC LIMIT 1
  ) s ON TRUE
  WHERE v."connectionId"=${connectionId} AND v.visibility='public' AND v."missingSince" IS NULL`,
  ]);
  const byId = new Map(pairs.map((p) => [p.videoId, p]));
  const labels = ['today', 'olderShorts', 'other', 'catalog'] as const;
  const groups = labels.map((name) => ({
    name,
    eligible: 0,
    covered: 0,
    from: [] as number[],
    to: [] as number[],
    total: BigInt(0),
    provisional: 0,
  }));
  for (const v of videos) {
    const pair = byId.get(v.videoId),
      period = cadence(v, now);
    const type = classification(v);
    const label =
      v.publishedAt && publicDay(v.publishedAt) === today
        ? 'today'
        : ['provisional', 'short'].includes(type)
          ? 'olderShorts'
          : 'other';
    for (const group of groups.filter((g) => g.name === label || g.name === 'catalog')) {
      group.eligible++;
      if (type === 'provisional') group.provisional++;
      if (!pair?.first || !pair.last || pair.before == null || pair.after == null) continue;
      const end = pair.last.getTime(),
        start = pair.first.getTime();
      if (
        now - end > (2 * period + 0.5) * MIN ||
        Math.abs(end - start - span) > Math.min(period * 0.65 * MIN, span * 0.3)
      )
        continue;
      group.from.push(start);
      group.to.push(end);
      group.total += pair.after - pair.before;
      group.covered++;
    }
  }
  return groups.map(({ total, from, to, ...g }) => ({
    ...g,
    change: g.covered ? String(total) : null,
    earliestFrom: from.length ? new Date(Math.min(...from)) : null,
    latestTo: to.length ? new Date(Math.max(...to)) : null,
    coverage: !g.covered ? 'unavailable' : g.eligible === g.covered ? 'observed_catalog' : 'partial',
  }));
}
