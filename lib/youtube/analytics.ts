import {verifiedAnalyticsIds} from './ownership';
import { pacificDay } from './observations';
import { revenueScope, YOUTUBE_ANALYTICS_SCOPE, hasAnalyticsScope } from './config';
import { connectionStatus, getValidAccessToken, listConnections, type PublicConnection } from './connections';
import { assertSameChannel, parseGoogleError } from './policy';
import { YoutubeUserError } from './types';

const ANALYTICS_API = 'https://youtubeanalytics.googleapis.com/v2/reports';
const DATA_API = 'https://www.googleapis.com/youtube/v3';

export const ANALYTICS_RANGES = [7, 28, 90] as const;
export type AnalyticsRange = (typeof ANALYTICS_RANGES)[number];

const TOTAL_METRICS =
  'views,estimatedMinutesWatched,averageViewDuration,averageViewPercentage,likes,comments,subscribersGained,subscribersLost';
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
  daily: Array<{
    date: string;
    views: number | null;
    watchTimeMinutes: number | null;
    subscribersGained: number | null;
  }>;
  videos: Array<{
    videoId: string;
    title: string;
    views: number | null;
    watchTimeMinutes: number | null;
    averageViewDurationSeconds: number | null;
    likes: number | null;
  }>;
  countries: Array<{
    country: string;
    countryName: string;
    views: number | null;
    watchTimeMinutes: number | null;
  }>;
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

export function analyticsQueries(
  channelId: string,
  range: AnalyticsDateRange,
): Record<'totals' | 'daily' | 'videos' | 'countries', Record<string, string>> {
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
  const videos = tableRows(input.videos)
    .map((row) => {
      const videoId = String(row.video ?? '');
      return {
        videoId,
        title: input.titles[videoId] || videoId,
        views: num(row, 'views'),
        watchTimeMinutes: num(row, 'estimatedMinutesWatched'),
        averageViewDurationSeconds: num(row, 'averageViewDuration'),
        likes: num(row, 'likes'),
      };
    })
    .filter((video) => video.videoId);
  const countries = tableRows(input.countries)
    .map((row) => {
      const country = String(row.country ?? '');
      return {
        country,
        countryName: countryName(country),
        views: num(row, 'views'),
        watchTimeMinutes: num(row, 'estimatedMinutesWatched'),
      };
    })
    .filter((country) => country.country);
  return {
    range: input.range,
    observedAt: new Date().toISOString(),
    latestReturnedDate: [...byDay.keys()].filter(Boolean).sort().at(-1) ?? null,
    missingDates: daily.filter((d) => !byDay.has(d.date)).map((d) => d.date),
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
    return new YoutubeUserError(
      'reconnect_required',
      'YouTube refused the access token. Reconnect this channel in settings.',
    );
  }
  if (
    raw.includes('accessnotconfigured') ||
    raw.includes('service_disabled') ||
    raw.includes('youtubeanalytics.googleapis.com')
  ) {
    return new YoutubeUserError(
      'analytics_api_disabled',
      'Enable the YouTube Analytics API on the same Google Cloud project as the OAuth client, then reload this tab.',
    );
  }
  if (status === 429 || raw.includes('quotaexceeded') || raw.includes('ratelimitexceeded'))
    return new YoutubeUserError('analytics_http_429', 'YouTube report requests are limited. Try later.');
  if (status === 403 || raw.includes('insufficient') || raw.includes('access_token_scope')) {
    return new YoutubeUserError(
      'analytics_scope_required',
      `Reconnect this channel and accept ${YOUTUBE_ANALYTICS_SCOPE}. The current connection can upload, and it cannot read Analytics yet.`,
    );
  }
  return new YoutubeUserError(
    'analytics_http_' + status,
    'YouTube did not return the requested report. Check the selected filters and access.',
  );
}

async function authed(url: string, token: string): Promise<Response> {
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` },
    redirect: 'manual',
    signal: AbortSignal.timeout(15000),
    cache: 'no-store',
  });
  if (response.status >= 300 && response.status < 400) {
    throw new YoutubeUserError(
      'upstream_redirect',
      'YouTube returned a redirect. The access token was not forwarded.',
    );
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
  const body = (await response.json()) as { items?: Array<{ id?: string; snippet?: { title?: string } }> };
  const titles: Record<string, string> = {};
  for (const item of body.items ?? []) {
    if (item.id && item.snippet?.title) titles[item.id] = item.snippet.title;
  }
  return titles;
}

export async function loadYoutubeAnalytics(
  accountId: string,
  connectionId: string | null,
  days: number,
  now = new Date(),
): Promise<AnalyticsView> {
  const connections = await listConnections(accountId);
  if (!connectionId && connections.length === 0) return { state: 'empty', connections };
  const requested = connectionId
    ? connections.find((connection) => connection.connectionId === connectionId)
    : undefined;
  if (connectionId && !requested) throw new YoutubeUserError('not_found', 'Select a connected YouTube channel.');
  const selected =
    requested ?? connections.find((connection) => connection.status === 'connected') ?? connections[0];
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
    const ids = tableRows(videos)
      .map((row) => String(row.video ?? ''))
      .filter(Boolean);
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
const MCP_WATCH_METRICS =
  'views,engagedViews,estimatedMinutesWatched,averageViewDuration,averageViewPercentage,subscribersGained,subscribersLost,likes,comments,shares';
const MCP_RETENTION_METRICS = 'audienceWatchRatio,relativeRetentionPerformance';
export const reportNames = [
  'videos',
  'daily',
  'retention',
  'playback_locations',
  'traffic_sources',
  'content_types',
  'device',
  'country',
  'subscribed',
  'demographics',
  'search_terms',
  'retention_detail',
  'revenue',
] as const;
export type ReportName = (typeof reportNames)[number];

const WATCH = 'views,engagedViews,estimatedMinutesWatched';
const reports: Record<ReportName, [string, string, string?]> = {
  videos: ['video', MCP_WATCH_METRICS, '-views'],
  daily: ['day', MCP_WATCH_METRICS, 'day'],
  retention: ['elapsedVideoTimeRatio', MCP_RETENTION_METRICS, 'elapsedVideoTimeRatio'],
  retention_detail: [
    'elapsedVideoTimeRatio',
    MCP_RETENTION_METRICS + ',startedWatching,stoppedWatching,totalSegmentImpressions',
    'elapsedVideoTimeRatio',
  ],
  playback_locations: ['day,insightPlaybackLocationType', WATCH, 'day,insightPlaybackLocationType'],
  traffic_sources: ['day,insightTrafficSourceType', WATCH, 'day,insightTrafficSourceType'],
  content_types: ['day,creatorContentType', WATCH, 'day,creatorContentType'],
  device: ['deviceType', WATCH, '-views'],
  country: ['country', WATCH, '-views'],
  subscribed: ['subscribedStatus', WATCH, '-views'],
  demographics: ['ageGroup,gender', 'viewerPercentage'],
  search_terms: ['insightTrafficSourceDetail', WATCH, '-views'],
  revenue: ['day', 'estimatedRevenue,monetizedPlaybacks', 'day'],
};
const DAY_MS = 86400000;

export type YoutubeAnalyticsInput = {
  connectionId: string;
  expectedChannelId: string;
  startDate: string;
  endDate: string;
  report: ReportName;
  startIndex?: number;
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
    throw new YoutubeUserError(
      'invalid_range',
      'Use an ordered window of at most 90 completed Pacific calendar days.',
    );
  }
  if (
    videoIds.length > 25 ||
    videoIds.some((id) => !/^[A-Za-z0-9_-]{11}$/.test(id)) ||
    new Set(videoIds).size !== videoIds.length ||
    (report.startsWith('retention') && videoIds.length !== 1) ||
    (report !== 'videos' && videoIds.length > 1)
  ) {
    throw new YoutubeUserError(
      'invalid_videos',
      'Use up to 25 unique IDs for videos, exactly one for retention and at most one for other reports.',
    );
  }
  const [dimensions, metrics, sort] = reports[report];
  const query: Record<string, string> = {
    ids: 'channel==' + assertAnalyticsChannelId(expectedChannelId),
    startDate,
    endDate,
    dimensions,
    metrics,
  };
  if (sort) query.sort = sort;
  const filters = [];
  if (videoIds.length) filters.push('video==' + videoIds.join(','));
  if (report === 'search_terms') filters.push('insightTrafficSourceType==YT_SEARCH');
  if (filters.length) query.filters = filters.join(';');
  if (report === 'revenue') query.currency = 'USD';
  if (report === 'videos' || report === 'search_terms') query.maxResults = '25';
  else if (['country', 'playback_locations', 'traffic_sources', 'content_types'].includes(report))
    query.maxResults = '200';
  if ((input.startIndex ?? 1) > 1) {
    if (!query.maxResults || report === 'search_terms')
      throw new YoutubeUserError('invalid_page', 'This report has a single page.');
    query.startIndex = String(input.startIndex);
  }
  return query;
}
export type AnalyticsRow = Record<string, string | number | null>;
export function analyticsCoverage(rows: AnalyticsRow[], start: string, end: string, dated: boolean) {
  const days = [
    ...new Set(rows.map((r) => r.day).filter((x): x is string => typeof x === 'string' && x >= start && x <= end)),
  ].sort();
  const missing: string[] = [];
  if (dated && days.length)
    for (let d = Date.parse(start); d <= Date.parse(end); d += DAY_MS) {
      const date = isoDate(new Date(d));
      if (!days.includes(date)) missing.push(date);
    }
  return {
    latestReturnedDate: days.at(-1) ?? null,
    coverage: {
      firstDate: days[0] ?? null,
      returnedDays: days.length,
      requestedDays: dated ? 1 + (Date.parse(end) - Date.parse(start)) / DAY_MS : null,
      missingDates: days.length ? missing : null,
      state: !dated ? 'unknown' : !days.length ? 'no_data' : missing.length ? 'partial' : 'dates_returned',
    },
  };
}
export async function readMcpYoutubeAnalytics(accountId: string, input: YoutubeAnalyticsInput, internal = false) {
  const params = mcpAnalyticsQuery(input);
  const connection = await connectionStatus(accountId, input.connectionId);
  assertSameChannel(connection.channelId, input.expectedChannelId);
  const { report, startDate, endDate, startIndex = 1, videoIds = [] } = input;
  const base = {
    connectionId: connection.connectionId,
    channelId: connection.channelId,
    report,
    startDate,
    endDate,
    dateTimeZone: 'America/Los_Angeles',
    videoIds,
    source: 'analytics_api',
    requestedWindow: { startDate, endDate },
  };
  if (
    connection.status !== 'connected' ||
    !connection.scopes.includes('https://www.googleapis.com/auth/youtube.readonly') ||
    !hasAnalyticsScope(connection.scopes.join(' ')) ||
    (report === 'revenue' && !connection.scopes.includes(revenueScope))
  ) {
    return {
      ...base,
      state: 'reconnect_required',
      message:
        report === 'revenue'
          ? 'Partner channels require separate revenue consent.'
          : 'Reconnect this channel with read-only Analytics access.',
    } as const;
  }
  if (videoIds.length && !internal) {
    await verifiedAnalyticsIds(accountId, input.connectionId, connection.channelId, videoIds);
  }
  const token = await getValidAccessToken(accountId, input.connectionId);
  // Google scopes the live query by channel and video. Reject unexpected responses as well.
  const result = await queryReport(token, params).catch((error) => {
    if (error instanceof YoutubeUserError) throw error;
    throw new YoutubeUserError('analytics_unavailable', 'YouTube could not complete this report.');
  });
  const fields = new Set([...params.metrics.split(','), ...params.dimensions.split(',')]);
  const rows: AnalyticsRow[] = (result.rows ?? []).map((row) => {
    const data: AnalyticsRow = Object.fromEntries([...fields].map((key) => [key, null]));
    (result.columnHeaders ?? []).forEach(({ name }, i) => {
      if (!name || !fields.has(name)) return;
      const v = row[i];
      data[name] = (typeof v === 'number' && Number.isFinite(v)) || typeof v === 'string' ? v : null;
    });
    if (data.video && videoIds.length && !videoIds.includes(String(data.video)))
      throw new YoutubeUserError('invalid_item', 'Unexpected video.');
    if (report === 'daily' || report === 'videos')
      data.netSubscribers =
        typeof data.subscribersGained === 'number' && typeof data.subscribersLost === 'number'
          ? data.subscribersGained - data.subscribersLost
          : null;
    return data;
  });
  const observedAt = new Date().toISOString();
  const info = analyticsCoverage(rows, startDate, endDate, params.dimensions.split(',').includes('day'));
  const next =
    report !== 'search_terms' && params.maxResults && rows.length === Number(params.maxResults)
      ? startIndex + rows.length
      : null;
  return {
    ...base,
    ...info,
    state: !rows.length ? 'no_data' : next || info.coverage.state === 'partial' ? 'partial' : 'ready',
    actualWindow: { from: info.coverage.firstDate, to: info.latestReturnedDate },
    observedAt,
    lastSuccessfulFetchAt: observedAt,
    asOf: observedAt,
    startIndex,
    nextStartIndex: next,
    rows,
    notes: [
      'Dates are Pacific. Delayed or omitted rows stay unknown. Date coverage describes this page only.',
      ...(report === 'videos' ? ['Without video IDs results are ranked by views.'] : []),
      ...(report === 'revenue' ? ['Estimated USD, subject to revision.'] : []),
      'SHORTS_FEED counts playback location. SHORTS counts swipe referrals. Never add them or infer Studio exposure or swipe percentages.',
    ],
  };
}
