import { parse } from 'csv-parse/sync';
import db from '../prisma';
import { meter, readGoogle } from './collector';
import { getValidAccessToken } from './connections';
import { DAY, MIN } from './observations';
import { YoutubeUserError } from './types';
import { YOUTUBE_ANALYTICS_SCOPE } from './config';
import { createYoutubeWorker } from './worker';

const HOST = 'https://youtubereporting.googleapis.com';
const supported = ['channel_basic', 'channel_playback_location', 'channel_traffic_source', 'channel_reach_basic'];
type RecordInfo = { id: string; startTime: string; endTime: string; createTime: string; downloadUrl: string };
type Job = { id: string; reportTypeId: string; expireTime?: string };
export function preferredTypes(ids: string[]) {
  return supported.flatMap((prefix) =>
    ids
      .filter((id) => new RegExp('^' + prefix + '_a[0-9]+$').test(id))
      .sort((a, b) => Number(b.split('_a').at(-1)) - Number(a.split('_a').at(-1)))
      .slice(0, 1),
  );
}
export function corrected(files: RecordInfo[]) {
  const map = new Map<string, RecordInfo>();
  for (const f of files) {
    if (![f.createTime, f.startTime, f.endTime].every((s) => Number.isFinite(Date.parse(s)))) continue;
    const key = f.startTime + '/' + f.endTime,
      prev = map.get(key);
    if (!prev || Date.parse(f.createTime) > Date.parse(prev.createTime)) map.set(key, f);
  }
  return [...map.values()].sort((a, b) => Date.parse(b.startTime) - Date.parse(a.startTime));
}
export function dailyCsv(text: string, channelId: string) {
  const records: Record<string, string>[] = parse(text, {
    columns: true,
    bom: true,
    skip_empty_lines: true,
    max_record_size: 65536,
  });
  const result = new Map<string, Record<string, string | number | null>>();
  const counts = [
    'views',
    'engaged_views',
    'watch_time_minutes',
    'likes',
    'shares',
    'comments',
    'subscribers_gained',
    'subscribers_lost',
    'video_thumbnail_impressions',
  ];
  for (const r of records) {
    if (r.channel_id !== channelId || !/^\d{8}$/.test(r.date))
      throw new YoutubeUserError('invalid_file', 'Wrong reporting channel or date.');
    if (!/^[\w-]{11}$/.test(r.video_id)) continue;
    const id = [r.date, r.video_id, r.playback_location_type, r.traffic_source_type].join('/');
    const row = result.get(id) ?? {
      date: r.date,
      video_id: r.video_id,
      playback_location_type: r.playback_location_type || null,
      traffic_source_type: r.traffic_source_type || null,
    };
    for (const k of counts) {
      if (!(k in r)) continue;
      if (r[k] === '' || !Number.isFinite(+r[k]) || row[k] === null) row[k] = null;
      else row[k] = Number(row[k] ?? 0) + Number(r[k]);
    }
    // Reach basic is already grouped by video/day. Never average or sum rates.
    if ('video_thumbnail_impressions_ctr' in r)
      row.video_thumbnail_impressions_ctr =
        !result.has(id) && r.video_thumbnail_impressions_ctr && Number.isFinite(+r.video_thumbnail_impressions_ctr)
          ? +r.video_thumbnail_impressions_ctr
          : null;
    result.set(id, row);
  }
  return [...result.values()];
}
async function request(token: string, url: string, body?: object) {
  const address = new URL(url);
  if (address.origin !== HOST || address.username || address.password)
    throw new YoutubeUserError('untrusted_url', 'Unexpected report location.');
  await meter('reporting');
  const response = await fetch(address, {
    headers: { Authorization: 'Bearer ' + token, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
    redirect: 'error',
    cache: 'no-store',
    signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) throw new YoutubeUserError('reporting_' + response.status, 'Reporting API unavailable.');
  return response;
}
async function pages<T>(token: string, path: string, key: string) {
  let next = '';
  const items: T[] = [];
  for (let i = 0; i < 20; i++) {
    const url = new URL(HOST + '/v1/' + path);
    if (next) url.searchParams.set('pageToken', next);
    const body = await (await request(token, url.href)).json();
    items.push(...(body[key] ?? []));
    next = body.nextPageToken;
    if (!next) return items;
  }
  throw new YoutubeUserError('incomplete', 'Incomplete Reporting API list.');
}
async function smallFile(response: Response) {
  const reader = response.body?.getReader();
  if (!reader) throw Error('Empty response');
  const decoder = new TextDecoder();
  let size = 0,
    text = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > 16 * 1024 * 1024) {
      await reader.cancel();
      throw new YoutubeUserError('large_file', 'Daily CSV exceeds the import size limit.');
    }
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}
async function run(connectionId: string, account: string, channelId: string) {
  const token = await getValidAccessToken(account, connectionId);
  const owner = await readGoogle(token, 'channels', { part: 'id', mine: 'true' });
  if (owner.items?.length !== 1 || owner.items[0].id !== channelId)
    throw new YoutubeUserError('channel_mismatch', 'Check authorized channel.');
  const types = await pages<{ id: string; deprecateTime?: string }>(token, 'reportTypes', 'reportTypes');
  const jobs = await pages<Job>(token, 'jobs', 'jobs');
  const selected = preferredTypes(types.filter((t) => !t.deprecateTime).map((t) => t.id));
  const since = encodeURIComponent(new Date(Date.now() - 29 * DAY).toISOString());
  let pending = false;
  const videos = await db.youtubeTrackedVideo.findMany({
    where: { connectionId, missingSince: null },
    select: { videoId: true },
  });
  const allowed = new Set(videos.map((v) => v.videoId));
  for (const report of selected) {
    const current = await db.youtubeTracker.findUnique({
      where: { connectionId },
      select: { bulk: true, enabled: true },
    });
    if (!current?.bulk || !current.enabled) return { pending: false, selected: [] };
    const job = jobs.find((j) => j.reportTypeId === report && !j.expireTime);
    if (!job) {
      await request(token, HOST + '/v1/jobs', { name: 'LotLister ' + report, reportTypeId: report });
      continue;
    }
    const files = corrected(
      await pages<RecordInfo>(
        token,
        'jobs/' + encodeURIComponent(job.id) + '/reports?startTimeAtOrAfter=' + since,
        'reports',
      ),
    );
    let fetched = 0;
    for (const file of files) {
      const period = file.startTime + '/' + file.endTime;
      const key = { connectionId, report, period, videoId: '' };
      const where = { connectionId_videoId_report_period: key };
      const old = await db.youtubeReport.findUnique({ where, select: { observedAt: true } });
      if (old && old.observedAt.getTime() >= Date.parse(file.createTime)) continue;
      if (fetched++ >= 3) {
        pending = true;
        break;
      }
      const csv = await smallFile(await request(token, file.downloadUrl));
      const rows = dailyCsv(csv, channelId).filter((r) => allowed.has(String(r.video_id)));
      const payload = {
        source: 'reporting_api',
        created: file.createTime,
        start: file.startTime,
        end: file.endTime,
        rows,
      };
      const observedAt = new Date(file.createTime);
      await db.youtubeReport.upsert({
        where,
        create: { ...key, payload, observedAt },
        update: { payload, observedAt },
      });
    }
  }
  return { pending, selected };
}
export async function tickBulk() {
  const eligible = await db.youtubeTracker.findMany({
    where: {
      bulk: true,
      enabled: true,
      fullScan: { gte: new Date(Date.now() - 30 * DAY) },
      connection: { status: 'connected', scopes: { contains: YOUTUBE_ANALYTICS_SCOPE } },
    },
    select: { connectionId: true, connection: { select: { userEmail: true, channelId: true } } },
  });
  for (const { connectionId, connection } of eligible) {
    const key = { connectionId, report: 'bulk_status', period: 'control', videoId: '' };
    const where = { connectionId_videoId_report_period: key };
    await db.youtubeReport.createMany({
      data: [{ ...key, payload: {}, observedAt: new Date(0) }],
      skipDuplicates: true,
    });
    const claim = new Date(Date.now() + 20 * MIN);
    const lease = await db.youtubeReport.updateMany({
      where: { ...key, observedAt: { lt: new Date() } },
      data: { observedAt: claim },
    });
    if (!lease.count) continue;
    try {
      const { selected, pending } = await run(connectionId, connection.userEmail, connection.channelId);
      await db.youtubeReport.updateMany({
        where: { ...key, observedAt: claim },
        data: {
          observedAt: new Date(Date.now() + (pending ? MIN : 6 * 60 * MIN)),
          payload: {
            state: selected.length ? 'ready' : 'no_types',
            types: selected,
            checkedAt: new Date().toISOString(),
          },
        },
      });
    } catch (e) {
      await db.youtubeReport.updateMany({
        where: { ...key, observedAt: claim },
        data: {
          observedAt: new Date(Date.now() + 60 * MIN),
          payload: {
            state: 'error',
            code: e instanceof YoutubeUserError ? e.code : 'unavailable',
            checkedAt: new Date().toISOString(),
          },
        },
      });
    }
  }
}
const worker = globalThis as typeof globalThis & { ytBulkWorker?: ReturnType<typeof createYoutubeWorker> };
export function startBulk() {
  if (worker.ytBulkWorker || process.env.NEXT_PHASE === 'phase-production-build' || !process.env.DATABASE_URL)
    return;
  worker.ytBulkWorker = createYoutubeWorker(
    tickBulk,
    () => console.error('YouTube bulk report tick unavailable'),
    MIN,
  );
  worker.ytBulkWorker.wake();
}
