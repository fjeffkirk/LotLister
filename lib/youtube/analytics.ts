import { pacificDay } from './observations';
import { YOUTUBE_ANALYTICS_SCOPE, hasAnalyticsScope } from './config';
import { connectionStatus, getValidAccessToken, listConnections, type PublicConnection } from './connections';
import { assertSameChannel, parseGoogleError, redactSecrets } from './policy';
import { YoutubeUserError } from './types';

const ANALYTICS_API = 'https://youtubeanalytics.googleapis.com/v2/reports';
const DATA_API = 'https://www.googleapis.com/youtube/v3';

export const ANALYTICS_RANGES = [7, 28, 90] as const;
export type AnalyticsRange = (typeof ANALYTICS_RANGES)[number];

const TOTAL_METRICS = 'views,estimatedMinutesWatched,averageViewDuration,averageViewPercentage,likes,comments,subscribersGained,subscribersLost';
const DAILY_METRICS = 'views,estimatedMinutesWatched,subscribersGained';
const VIDEO_METRICS = 'views,estimatedMinutesWatched,averageViewDuration,likes';
const COUNTRY_METRICS = 'views,estimatedMinutesWatched';

const CHANNEL_ID = /^UC[0-9A-Za-z_-]{16,32}$/;

export interface AnalyticsDateRange {
  startDate: string;
  endDate: string;
  days: AnalyticsRange;
}

export interface AnalyticsReport {
  range: AnalyticsDateRange;
  observedAt: string;
  latestReturnedDate: string | null;
  missingDates: string[];
  totals: {
    views: number | null;
    watchTimeMinutes: number | null;
    averageViewDurationSeconds: number | null;
    averageViewPercentage: number | null;
    likes: number | null;
    comments: number | null;
    subscribersGained: number | null;
    subscribersLost: number | null;
    netSubscribers: number | null;
  };
  daily: Array<{ date: string; views: number | null; watchTimeMinutes: number | null; subscribersGained: number | null }>;
  videos: Array<{
    videoId: string;
    title: string;
    views: number | null;
    watchTimeMinutes: number | null;
    averageViewDurationSeconds: number | null;
    likes: number | null;
  }>;
  countries: Array<{ country: string; countryName: string; views: number | null; watchTimeMinutes: number | null }>;
}

export type AnalyticsView =
  | { state: 'empty'; connections: PublicConnection[] }
  | { state: 'reconnect'; connection: PublicConnection; connections: PublicConnection[]; message: string }
  | { state: 'needs_scope'; connection: PublicConnection; connections: PublicConnection[] }
  | { state: 'unavailable'; connection: PublicConnection; connections: PublicConnection[]; message: string }
  | { state: 'ready'; connection: PublicConnection; connections: PublicConnection[]; report: AnalyticsReport };

interface ResultTable {
  columnHeaders?: Array<{ name?: string }>;
  rows?: unknown[][];
}

export function analyticsDateRange(days: number, now = new Date()): AnalyticsDateRange {
  if (!ANALYTICS_RANGES.includes(days as AnalyticsRange)) {
    throw new YoutubeUserError('invalid_range', 'Choose 7, 28, or 90 days.');
  }
  const end = new Date(pacificDay(now) + 'T00:00:00Z');
  end.setUTCDate(end.getUTCDate() - 1);
  const start = new Date(end);
  start.setUTCDate(start.getUTCDate() - (days - 1));
  return {
    startDate: isoDate(start),
    endDate: isoDate(end),
    days: days as AnalyticsRange,
  };
}

function isoDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

export function assertAnalyticsChannelId(channelId: string): string {
  if (!CHANNEL_ID.test(channelId)) {
    throw new YoutubeUserError('invalid_channel', 'This connection does not have a usable YouTube channel id.');
  }
  return channelId;
}

export function analyticsQueries(channelId: string, range: AnalyticsDateRange): Record<'totals' | 'daily' | 'videos' | 'countries', Record<string, string>> {
  const ids = `channel==${assertAnalyticsChannelId(channelId)}`;
  const window = { ids, startDate: range.startDate, endDate: range.endDate };
  return {
    totals: { ...window, metrics: TOTAL_METRICS },
    daily: { ...window, metrics: DAILY_METRICS, dimensions: 'day', sort: 'day' },
    videos: { ...window, metrics: VIDEO_METRICS, dimensions: 'video', sort: '-views', maxResults: '10' },
    countries: { ...window, metrics: COUNTRY_METRICS, dimensions: 'country', sort: '-views', maxResults: '8' },
  };
}

export function tableRows(table: ResultTable | null | undefined): Array<Record<string, string | number | null>> {
  const headers = (table?.columnHeaders ?? []).map((header) => header.name || '');
  return (table?.rows ?? []).map((row) => {
    const record: Record<string, string | number | null> = {};
    headers.forEach((name, index) => {
      if (!name) return;
      const value = row[index];
      if (typeof value === 'number' && Number.isFinite(value)) record[name] = value;
      else if (typeof value === 'string') record[name] = value;
      else record[name] = null;
    });
    return record;
  });
}

function num(row: Record<string, string | number | null> | undefined, key: string): number | null {
  const value = row?.[key];
  if (value == null || value === '') return null;
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function countryName(code: string): string {
  try {
    return new Intl.DisplayNames(['en'], { type: 'region' }).of(code) || code;
  } catch {
    return code;
  }
}

export function eachDate(startDate: string, endDate: string): string[] {
  const dates: string[] = [];
  const cursor = new Date(`${startDate}T00:00:00.000Z`);
  const end = new Date(`${endDate}T00:00:00.000Z`);
  if (Number.isNaN(cursor.getTime()) || Number.isNaN(end.getTime()) || cursor > end) return dates;
  while (cursor <= end && dates.length < 400) {
    dates.push(isoDate(cursor));
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return dates;
}

export function buildAnalyticsReport(input: {
  range: AnalyticsDateRange;
  totals: ResultTable;
  daily: ResultTable;
  videos: ResultTable;
  countries: ResultTable;
  titles: Record<string, string>;
}): AnalyticsReport {
  const total = tableRows(input.totals)[0];
  const gained = num(total, 'subscribersGained');
  const lost = num(total, 'subscribersLost');
  const byDay = new Map(tableRows(input.daily).map((row) => [String(row.day ?? ''), row]));
  const daily = eachDate(input.range.startDate, input.range.endDate).map((date) => {
    const row = byDay.get(date);
    return {
      date,
      views: num(row, 'views'),
      watchTimeMinutes: num(row, 'estimatedMinutesWatched'),
      subscribersGained: num(row, 'subscribersGained'),
    };
  });
  const videos = tableRows(input.videos).map((row) => {
    const videoId = String(row.video ?? '');
    return {
      videoId,
      title: input.titles[videoId] || videoId,
      views: num(row, 'views'),
      watchTimeMinutes: num(row, 'estimatedMinutesWatched'),
      averageViewDurationSeconds: num(row, 'averageViewDuration'),
      likes: num(row, 'likes'),
    };
  }).filter((video) => video.videoId);
  const countries = tableRows(input.countries).map((row) => {
    const country = String(row.country ?? '');
    return {
      country,
      countryName: countryName(country),
      views: num(row, 'views'),
      watchTimeMinutes: num(row, 'estimatedMinutesWatched'),
    };
  }).filter((country) => country.country);
  return {
    range: input.range,
    observedAt: new Date().toISOString(),
    latestReturnedDate: [...byDay.keys()].filter(Boolean).sort().at(-1) ?? null,
    missingDates: daily.filter(d => !byDay.has(d.date)).map(d => d.date),
    totals: {
      views: num(total, 'views'),
      watchTimeMinutes: num(total, 'estimatedMinutesWatched'),
      averageViewDurationSeconds: num(total, 'averageViewDuration'),
      averageViewPercentage: num(total, 'averageViewPercentage'),
      likes: num(total, 'likes'),
      comments: num(total, 'comments'),
      subscribersGained: gained,
      subscribersLost: lost,
      netSubscribers: gained == null || lost == null ? null : gained - lost,
    },
    daily,
    videos,
    countries,
  };
}

export function explainAnalyticsHttp(status: number, body: string): YoutubeUserError {
  const parsed = parseGoogleError(status, body);
  const raw = `${parsed.reason} ${body}`.toLowerCase();
  if (status === 401 || parsed.kind === 'reconnect_required') {
    return new YoutubeUserError('reconnect_required', 'YouTube refused the access token. Reconnect this channel in settings.');
  }
  if (raw.includes('accessnotconfigured') || raw.includes('service_disabled') || raw.includes('youtubeanalytics.googleapis.com')) {
    return new YoutubeUserError(
      'analytics_api_disabled',
      'Enable the YouTube Analytics API on the same Google Cloud project as the OAuth client, then reload this tab.',
    );
  }
  if (status === 403 || raw.includes('insufficient') || raw.includes('access_token_scope')) {
    return new YoutubeUserError(
      'analytics_scope_required',
      `Reconnect this channel and accept ${YOUTUBE_ANALYTICS_SCOPE}. The current connection can upload, and it cannot read Analytics yet.`,
    );
  }
  return new YoutubeUserError(parsed.reason || 'youtube_error', redactSecrets(parsed.message));
}

async function authed(url: string, token: string): Promise<Response> {
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` },
    redirect: 'manual',
    cache: 'no-store',
  });
  if (response.status >= 300 && response.status < 400) {
    throw new YoutubeUserError('upstream_redirect', 'YouTube returned a redirect. The access token was not forwarded.');
  }
  return response;
}

async function queryReport(token: string, params: Record<string, string>): Promise<ResultTable> {
  const url = new URL(ANALYTICS_API);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  const response = await authed(url.toString(), token);
  const text = await response.text();
  if (!response.ok) throw explainAnalyticsHttp(response.status, text);
  return JSON.parse(text) as ResultTable;
}

async function videoTitles(token: string, videoIds: string[]): Promise<Record<string, string>> {
  const ids = videoIds.filter((id) => /^[\w-]{6,20}$/.test(id));
  if (ids.length === 0) return {};
  const url = `${DATA_API}/videos?part=snippet&id=${encodeURIComponent(ids.join(','))}`;
  const response = await authed(url, token);
  if (!response.ok) return {};
  const body = await response.json() as { items?: Array<{ id?: string; snippet?: { title?: string } }> };
  const titles: Record<string, string> = {};
  for (const item of body.items ?? []) {
    if (item.id && item.snippet?.title) titles[item.id] = item.snippet.title;
  }
  return titles;
}

export async function loadYoutubeAnalytics(accountId: string, connectionId: string | null, days: number, now = new Date()): Promise<AnalyticsView> {
  const connections = await listConnections(accountId);
  if (!connectionId && connections.length === 0) return { state: 'empty', connections };
  const requested = connectionId
    ? connections.find((connection) => connection.connectionId === connectionId)
    : undefined;
  if (connectionId && !requested) throw new YoutubeUserError('not_found', 'Select a connected YouTube channel.');
  const selected = requested
    ?? connections.find((connection) => connection.status === 'connected')
    ?? connections[0];
  if (!selected) {
    throw new YoutubeUserError('not_found', 'No YouTube connection with that id belongs to this account.');
  }
  if (selected.status !== 'connected') {
    return {
      state: 'reconnect',
      connection: selected,
      connections,
      message: selected.statusDetail || 'Reconnect this YouTube channel in settings.',
    };
  }
  if (!hasAnalyticsScope(selected.scopes.join(' '))) {
    return { state: 'needs_scope', connection: selected, connections };
  }

  const range = analyticsDateRange(days, now);
  const queries = analyticsQueries(selected.channelId, range);
  try {
    const token = await getValidAccessToken(accountId, selected.connectionId);
    const [totals, daily, videos, countries] = await Promise.all([
      queryReport(token, queries.totals),
      queryReport(token, queries.daily),
      queryReport(token, queries.videos),
      queryReport(token, queries.countries),
    ]);
    const ids = tableRows(videos).map((row) => String(row.video ?? '')).filter(Boolean);
    const titles = await videoTitles(token, ids);
    return {
      state: 'ready',
      connection: selected,
      connections,
      report: buildAnalyticsReport({ range, totals, daily, videos, countries, titles }),
    };
  } catch (error) {
    if (error instanceof YoutubeUserError && error.code === 'analytics_scope_required') {
      return { state: 'needs_scope', connection: selected, connections };
    }
    if (error instanceof YoutubeUserError && error.code === 'analytics_api_disabled') {
      return { state: 'unavailable', connection: selected, connections, message: error.message };
    }
    if (error instanceof YoutubeUserError && error.code === 'reconnect_required') {
      return { state: 'reconnect', connection: selected, connections, message: error.message };
    }
    throw error;
  }
}

// Studio-only feed exposure/swipe metrics are not inferred from playback counts.
const MCP_WATCH_METRICS = 'views,engagedViews,estimatedMinutesWatched,averageViewDuration,averageViewPercentage,subscribersGained,subscribersLost,likes,comments,shares';
const MCP_RETENTION_METRICS = 'audienceWatchRatio,relativeRetentionPerformance';
const DAY_MS = 86400000;

export type YoutubeAnalyticsInput = {
  connectionId: string;
  expectedChannelId: string;
  startDate: string;
  endDate: string;
  report: 'videos' | 'daily' | 'retention';
  videoIds?: string[];
};

export function mcpAnalyticsQuery(input: YoutubeAnalyticsInput, now = new Date()): Record<string, string> {
  const { expectedChannelId, startDate, endDate, report, videoIds = [] } = input;
  const dates = [startDate, endDate].map((date) => {
    const value = new Date(date + 'T00:00:00Z');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(value.getTime()) || isoDate(value) !== date) {
      throw new YoutubeUserError('invalid_range', 'Use valid calendar dates in YYYY-MM-DD format.');
    }
    return value.getTime();
  });
  const today = pacificDay(now);
  if (dates[0] > dates[1] || dates[1] - dates[0] >= 90 * DAY_MS || endDate >= today) {
    throw new YoutubeUserError('invalid_range', 'Use an ordered window of at most 90 completed Pacific calendar days.');
  }
  if (videoIds.length > 25 || videoIds.some((id) => !/^[A-Za-z0-9_-]{11}$/.test(id))
      || new Set(videoIds).size !== videoIds.length
      || (report === 'retention' && videoIds.length !== 1)
      || (report === 'daily' && videoIds.length > 1)) {
    throw new YoutubeUserError('invalid_videos', 'Videos supports up to 25 unique IDs; daily supports one or none; retention requires exactly one.');
  }
  const query: Record<string, string> = {
    ids: `channel==${assertAnalyticsChannelId(expectedChannelId)}`,
    startDate,
    endDate,
    metrics: report === 'retention' ? MCP_RETENTION_METRICS : MCP_WATCH_METRICS,
    dimensions: report === 'retention' ? 'elapsedVideoTimeRatio' : report === 'daily' ? 'day' : 'video',
    sort: report === 'retention' ? 'elapsedVideoTimeRatio' : report === 'daily' ? 'day' : '-views',
  };
  if (videoIds.length) query.filters = `video==${videoIds.join(',')}`;
  if (report === 'videos') query.maxResults = '25';
  return query;
}

export async function readMcpYoutubeAnalytics(accountId: string, input: YoutubeAnalyticsInput) {
  const params = mcpAnalyticsQuery(input);
  const connection = await connectionStatus(accountId, input.connectionId);
  assertSameChannel(connection.channelId, input.expectedChannelId);
  const base = {
    connectionId: connection.connectionId,
    channelId: connection.channelId,
    report: input.report,
    startDate: input.startDate,
    endDate: input.endDate,
    dateTimeZone: 'America/Los_Angeles',
    videoIds: input.videoIds ?? [],
  };
  if (connection.status !== 'connected' || !hasAnalyticsScope(connection.scopes.join(' '))) {
    return { ...base, state: 'reconnect_required', message: 'Reconnect this channel in LotLister Settings → YouTube and accept read-only YouTube Analytics access.' };
  }
  const token = await getValidAccessToken(accountId, input.connectionId);
  const result = await queryReport(token, params);
  const fields = new Set([...params.metrics.split(','), params.dimensions]);
  const rows = (result.rows ?? []).map(row => Object.fromEntries(
    (result.columnHeaders ?? []).flatMap(({ name }, i) => {
      if (!name || !fields.has(name)) return [];
      const value = row[i];
      return [[name, (typeof value === 'number' && Number.isFinite(value)) || typeof value === 'string' ? value : null]];
    }),
  ));
  return {
    ...base, state: rows.length ? 'ready' : 'no_data', asOf: new Date().toISOString(),
    latestReturnedDate: input.report === 'daily' ? rows.at(-1)?.day ?? null : null,
    rows,
    notes: [
      'Google may delay or omit rows. Missing rows are not zero and requested endDate is not proof of data freshness.',
      'Video report returns at most 25 rows. Without explicit IDs it is ranked by views, not upload time.',
      'This API does not return Studio stayed-to-watch, swipe-away, shown-in-feed, or revenue in this tool. Do not infer them.',
    ],
  };
}
