import { afterEach, describe, expect, it, vi } from 'vitest';
import { dispatchMcp } from '../lib/mcp/protocol';
import { mcpAnalyticsQuery } from '../lib/youtube/analytics';
import { YOUTUBE_ANALYTICS_SCOPE } from '../lib/youtube/config';

const id = 'test-owned-connection';
const channel = 'UClH7BAXMtV2jscdCtFLDptw';
const video = 'ldQPtedIOX4';
const base = {
  connectionId: id,
  expectedChannelId: channel,
  startDate: '2026-11-01',
  endDate: '2026-11-07',
  report: 'videos' as const,
};
vi.mock('../lib/youtube/companion', () => ({ dailyCompanion: vi.fn(async () => undefined) }));
vi.mock('../lib/youtube/ownership', () => ({ verifiedAnalyticsIds: vi.fn(async () => {}) }));
const enabled = vi.hoisted(() => ({ analytics: true }));

vi.mock('../lib/youtube/connections', async (original) => ({
  ...(await original<typeof import('../lib/youtube/connections')>()),
  connectionStatus: vi.fn(async (accountId: string, connectionId: string) => {
    if (accountId !== 'owner' || connectionId !== id) throw new Error('Connection not found');
    return {
      channelId: channel,
      connectionId: id,
      status: 'connected',
      scopes: enabled.analytics
        ? [YOUTUBE_ANALYTICS_SCOPE, 'https://www.googleapis.com/auth/youtube.readonly']
        : [],
    };
  }),
  getValidAccessToken: vi.fn(async () => 'fixture-token'),
}));

const call = (
  args: Record<string, unknown>,
  scopes: ['lotlister.youtube'] | ['lotlister.read'] = ['lotlister.youtube'],
  accountId = 'owner',
) =>
  dispatchMcp(
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'youtube_analytics_get', arguments: args } },
    { accountId, scopes, clientId: 'chatgpt' },
  );
afterEach(() => {
  vi.unstubAllGlobals();
  enabled.analytics = true;
});

describe('read-only YouTube Analytics MCP', () => {
  it('returns the exact named video metrics without filling missing data or exposing credentials', async () => {
    const fetcher = vi.fn(async (_url: string, _init: RequestInit) =>
      Response.json({
        columnHeaders: [
          { name: 'video' },
          { name: 'engagedViews' },
          { name: 'averageViewPercentage' },
          { name: 'views' },
        ],
        rows: [[video, 0, 118.5, null]],
      }),
    );
    vi.stubGlobal('fetch', fetcher);
    const result = await call({ ...base, videoIds: [video] });
    const payload = JSON.stringify(result.body);
    expect(payload).toContain('118.5');
    expect(payload).toContain('engagedViews');
    expect(payload).toContain('null');
    expect(payload).not.toContain('fixture-token');
    expect(fetcher).toHaveBeenCalledTimes(1);
    const [url, request] = fetcher.mock.calls[0];
    const query = new URL(url);
    expect(query.origin).toBe('https://youtubeanalytics.googleapis.com');
    expect(query.searchParams.get('ids')).toBe('channel==' + channel);
    expect(query.searchParams.get('filters')).toBe('video==' + video);
    expect(request.redirect).toBe('manual');
    expect(request.method).toBeUndefined();
  });

  it('requires the YouTube MCP grant, rejects account/channel mismatches and does not query upstream', async () => {
    const fetcher = vi.fn();
    vi.stubGlobal('fetch', fetcher);
    const unauthorized = await call(base, ['lotlister.read']);
    const wrongAccount = await call(base, ['lotlister.youtube'], 'another');
    const wrongChannel = await call({ ...base, expectedChannelId: 'UCEMhx0sbB4cfuIYxaWHXhrw' });
    for (const result of [unauthorized, wrongAccount, wrongChannel])
      expect(result.body?.result).toMatchObject({ isError: true });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('returns a reconnect step for old OAuth grants without using upstream tokens', async () => {
    enabled.analytics = false;
    const fetcher = vi.fn();
    vi.stubGlobal('fetch', fetcher);
    expect(JSON.stringify((await call(base)).body)).toContain('reconnect_required');
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('supports Pacific calendar dates, daily rows and single-video retention', () => {
    const now = new Date('2026-11-08T02:50:00Z'); // still November 7 in Pacific time
    expect(() => mcpAnalyticsQuery(base, now)).toThrow(/completed Pacific/);
    expect(() => mcpAnalyticsQuery({ ...base, endDate: '2026-11-31' }, now)).toThrow(/valid calendar/);
    const window = { ...base, endDate: '2026-11-06' };
    expect(mcpAnalyticsQuery({ ...window, report: 'daily', videoIds: [video] }, now)).toMatchObject({
      dimensions: 'day',
      filters: 'video==' + video,
    });
    expect(mcpAnalyticsQuery({ ...window, report: 'retention', videoIds: [video] }, now)).toMatchObject({
      dimensions: 'elapsedVideoTimeRatio',
      metrics: 'audienceWatchRatio,relativeRetentionPerformance',
    });
    expect(() => mcpAnalyticsQuery({ ...window, report: 'retention' }, now)).toThrow(/exactly one/);
  });

  it('does not zero-fill dates missing from a daily report', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ rows: [] })),
    );
    const result = await call({ ...base, report: 'daily' });
    const body = JSON.stringify(result.body);
    expect(body).toContain('no_data');
    expect(body).not.toContain('2026-11-03');
  });
});

describe('extended reports', () => {
  it('retains both dimensions, explicit zero and a missing date with reordered headers', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        expect(new URL(url).searchParams.get('dimensions')).toBe('day,insightPlaybackLocationType');
        return Response.json({
          columnHeaders: ['engagedViews', 'insightPlaybackLocationType', 'views', 'day'].map((name) => ({ name })),
          rows: [
            [0, 'SHORTS_FEED', 5, '2026-11-02'],
            [2, 'WATCH', 4, '2026-11-01'],
          ],
        });
      }),
    );
    const response = await call({ ...base, report: 'playback_locations', videoIds: [video] });
    const parsed = JSON.parse((response.body?.result as { content: { text: string }[] }).content[0].text);
    expect(parsed).toMatchObject({ latestReturnedDate: '2026-11-02', state: 'partial', source: 'analytics_api' });
    expect(parsed.rows[0]).toMatchObject({
      day: '2026-11-02',
      views: 5,
      engagedViews: 0,
      insightPlaybackLocationType: 'SHORTS_FEED',
      estimatedMinutesWatched: null,
    });
    expect(parsed.coverage.missingDates).toHaveLength(5);
  });
  it('supports source, search, content and audience separately and limits aggregations', async () => {
    for (const report of [
      'traffic_sources',
      'content_types',
      'device',
      'country',
      'subscribed',
      'demographics',
      'playback_locations',
      'retention_detail',
      'search_terms',
    ] as const) {
      expect(() => mcpAnalyticsQuery({ ...base, report, videoIds: [video, 'ZxiMQz_FZMU'] })).toThrow();
      expect(mcpAnalyticsQuery({ ...base, report, videoIds: [video] }).filters).toContain('video==' + video);
    }
    expect(mcpAnalyticsQuery({ ...base, report: 'search_terms' })).toMatchObject({
      filters: 'insightTrafficSourceType==YT_SEARCH',
      maxResults: '25',
    });
    expect(mcpAnalyticsQuery({ ...base, report: 'traffic_sources', startIndex: 201 })).toMatchObject({
      startIndex: '201',
      dimensions: 'day,insightTrafficSourceType',
    });
    const fetcher = vi.fn();
    vi.stubGlobal('fetch', fetcher);
    expect(JSON.stringify((await call({ ...base, report: 'revenue' })).body)).toContain('reconnect_required');
    expect(fetcher).not.toHaveBeenCalled();
  });
});
