import { z } from 'zod';
import db from '../prisma';
import { authorize, binding, videoKey } from './live';
import { DAY } from './observations';
import { studioEntry, validWindow, units, blank, currentLabel } from './studio-fields';
import { YoutubeUserError } from './types';

export const studioInput = binding.extend({
  videoId: videoKey.optional(),
  scope: z.enum(['all', 'channel']).optional(),
  window: validWindow.optional(),
  offset: z.number().int().min(0).max(10000).default(0),
});
export const importInput = binding.extend({ entries: z.array(studioEntry).min(1).max(500) });
export async function verifyLocal(connectionId: string, ids: string[]) {
  const rows = await db.youtubeTrackedVideo.findMany({
    where: {
      connectionId,
      missingSince: null,
      videoId: { in: ids },
      checkedAt: { gte: new Date(Date.now() - 30 * DAY) },
    },
    select: { videoId: true },
  });
  if (rows.length !== new Set(ids).size)
    throw new YoutubeUserError('not_found', 'A video has not been verified on this channel.');
}
export async function saveStudio(account: string, b: z.infer<typeof importInput>) {
  await authorize(account, b);
  const { connectionId, entries } = b;
  const tracker = await db.youtubeTracker.findUnique({ where: { connectionId } });
  if (!tracker?.enabled) throw new YoutubeUserError('disabled', 'Enable collection for this channel first.');
  await verifyLocal(connectionId, [...new Set(entries.map((r) => r.videoId).filter(Boolean))]);
  const data = entries.map((row) => ({
    ...row,
    connectionId,
    capturedAt: new Date(row.capturedAt),
    payload: { ...blank, ...row.payload },
  }));
  const keys = new Map<string, string>();
  for (const row of data) {
    const key = [row.videoId, row.window, row.capturedAt.getTime()].join('/');
    if (keys.has(key) && keys.get(key) !== JSON.stringify(row.payload))
      throw new YoutubeUserError(
        'conflict',
        'Two rows contain different values for the same video, window and capture.',
      );
    keys.set(key, JSON.stringify(row.payload));
  }
  const { count } = await db.youtubeStudioEntry.createMany({ data, skipDuplicates: true });
  return { imported: count, skipped: data.length - count };
}
export async function studioRead(account: string, b: z.infer<typeof studioInput>) {
  await authorize(account, b);
  const { connectionId, window, videoId, offset } = b;
  if (videoId && b.scope === 'channel')
    throw new YoutubeUserError('invalid_scope', 'Choose a channel or one video.');
  if (videoId) await verifyLocal(connectionId, [videoId]);
  const verified = videoId
    ? [videoId]
    : b.scope === 'channel'
      ? []
      : (
          await db.youtubeTrackedVideo.findMany({
            where: { connectionId, missingSince: null, checkedAt: { gte: new Date(Date.now() - 30 * DAY) } },
            select: { videoId: true },
          })
        ).map((v) => v.videoId);
  const entries = await db.youtubeStudioEntry.findMany({
    where: { connectionId, window, videoId: { in: videoId ? verified : ['', ...verified] } },
    take: 51,
    skip: offset,
    orderBy: [{ capturedAt: 'desc' }, { videoId: 'asc' }, { window: 'asc' }],
  });
  const rows = entries
    .slice(0, 50)
    .map(({ videoId, window, source, capturedAt, zone, payload }) => ({
      videoId: videoId || null,
      window,
      method: source,
      capturedAt,
      zone,
      freshness: currentLabel(window, capturedAt),
      values: { ...blank, ...(payload as object) } as Record<keyof typeof units, string | number | null>,
    }));
  return {
    channelId: b.expectedChannelId,
    source: 'studio_import',
    units,
    requestedWindow: window ?? 'all',
    observedAt: rows[0]?.capturedAt ?? null,
    coverage: { returned: rows.length },
    state: rows.length ? 'available' : 'studio_data_needed',
    nextOffset: entries.length > 50 ? offset + 50 : null,
    rows,
  };
}
