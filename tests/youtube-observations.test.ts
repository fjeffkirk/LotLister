import { describe, it, expect } from 'vitest';
import type { YoutubeTrackedVideo } from '@prisma/client';
import { checkpoint } from '../lib/youtube/comparison';
import { classification } from '../lib/youtube/classification';
import { MIN } from '../lib/youtube/observations';
import { studioEntry, parseStudioValue, currentLabel, validWindow } from '../lib/youtube/studio-fields';
import { corrected, dailyCsv, preferredTypes } from '../lib/youtube/bulk';
import { analyticsCoverage } from '../lib/youtube/analytics';
import { retentionAt, retryMinutes } from '../lib/youtube/sync';
import { buildAuthorizeUrl } from '../lib/youtube/oauth';
import { listTools } from '../lib/mcp/tools';
describe('Shorts and studio evidence', () => {
  it('backs off transient upstream errors separately from permission failures', () => {
    expect([1, 2, 3, 10].map((n) => retryMinutes('analytics_http_500', n))).toEqual([2, 4, 8, 60]);
    expect(retryMinutes('analytics_scope_required', 1)).toBe(45);
  });
  const now = Date.now();
  const video = {
    publishedAt: new Date(now - 61 * MIN),
    firstPublicAt: new Date(now - 60 * MIN),
    visibility: 'public',
    seconds: 20,
    title: 'Test Short',
  } as YoutubeTrackedVideo;
  const sample = { views: BigInt(0), observedAt: new Date(now - MIN + 4000) };
  it('reads an actual one-hour sample using public time and excludes missed ages', () => {
    expect(checkpoint(video, '1h', [sample], now)).toMatchObject({
      actualAgeSeconds: 3604,
      views: '0',
      state: 'observed',
    });
    expect(checkpoint(video, '15m', [sample], now).state).toBe('missed');
    expect(checkpoint(video, '3h', [sample], now).state).toBe('upcoming');
    expect(checkpoint({ ...video, visibility: 'private' }, '1h', [sample], now).views).toBeNull();
    expect(checkpoint({ ...video, ambiguous: true }, '1h', [sample], now).views).toBeNull();
    expect(classification(video)).toBe('provisional');
    expect(classification({ ...video, title: 'Best Clips of the Week #3' })).toBe('recap');
    expect(classification({ ...video, contentType: 'SHORTS' })).toBe('short');
    expect(classification({ ...video, contentType: 'shorts' })).toBe('short');
    expect(classification({ ...video, contentType: 'videoOnDemand' })).toBe('other');
  });
  it('honors missing fields and rejects incompatible or ambiguous imports', () => {
    const row = {
      videoId: '0'.repeat(11),
      capturedAt: new Date().toISOString(),
      zone: 'America/New_York',
      source: 'csv',
      window: 'lifetime',
      payload: { shownInFeed: 0 },
    };
    expect(studioEntry.parse(row).payload).toEqual({ shownInFeed: 0 });
    for (const change of [
      { window: 'last60m' },
      { zone: 'bad' },
      { capturedAt: '' },
      { payload: {} },
      { payload: { stayed: 101 } },
      { payload: { stayed: 90, swiped: 50 } },
      { payload: { first24: 1 } },
    ])
      expect(studioEntry.safeParse({ ...row, ...change }).success).toBe(false);
    expect(studioEntry.safeParse({ ...row, window: 'last48h', payload: { realtime48h: 0 } }).success).toBe(true);
    expect(validWindow.safeParse('2026-02-31/2026-03-04').success).toBe(false);
    expect(parseStudioValue('stayed', '98.5%')).toEqual(98.5);
    expect(parseStudioValue('shownInFeed', '1,031')).toEqual(1031);
    expect(parseStudioValue('stayed', '')).toBeNull();
    expect(() => parseStudioValue('swiped', '1,5')).toThrow();
    expect(currentLabel('last60m', new Date(now - 10 * MIN), now)).toBe('historical');
  });
  it('separates partial date ranges, undated coverage and replays', () => {
    const rows = Array.from({ length: 7 }, (_, i) => ({ day: '2026-11-0' + (i + 1) }));
    const cover = (n: number) => analyticsCoverage(rows.slice(0, n), '2026-11-01', '2026-11-07', true).coverage;
    expect(cover(5).missingDates).toEqual(['2026-11-06', '2026-11-07']);
    expect(cover(7).missingDates).toEqual([]);
    expect(analyticsCoverage([], '2026-11-01', '2026-11-07', false).coverage.state).toBe('unknown');
    expect(retentionAt([{ elapsedVideoTimeRatio: 0.2, audienceWatchRatio: 1.25 }], 20, 4)?.watchRatio).toBe(1.25);
  });
  it('keeps optional bulk and revenue evidence isolated', () => {
    expect(preferredTypes(['channel_basic_a1', 'channel_basic_a3', 'channel_combined_a3'])).toEqual([
      'channel_basic_a3',
    ]);
    const file = {
      id: 'old',
      startTime: '2026-10-01',
      endTime: '2026-10-02',
      createTime: '2026-10-03',
      downloadUrl: '',
    };
    expect(corrected([file, { ...file, id: 'revised', createTime: '2026-10-05' }]).map((f) => f.id)).toEqual([
      'revised',
    ]);
    const csv =
      'date,channel_id,video_id,views,engaged_views\n20261101,mychannel,00000000000,0,\n20261101,mychannel,00000000000,4,3';
    expect(dailyCsv(csv, 'mychannel')[0]).toMatchObject({ views: 4, engaged_views: null });
    expect(() => dailyCsv(csv, 'wrong')).toThrow();
    const oauth = { clientId: 'id', redirectUri: 'https://example.org', state: 'test', codeChallenge: 'test' };
    expect(String(buildAuthorizeUrl(oauth))).not.toContain('monetary');
    expect(String(buildAuthorizeUrl({ ...oauth, revenue: true }))).toContain('monetary');
  });
  it('discovers the five read-only analytics tools only under the YouTube permission', () => {
    for (const name of [
      'youtube_analytics_get',
      'youtube_realtime_get',
      'youtube_short_comparison_get',
      'youtube_studio_metrics_get',
      'youtube_analytics_health_get',
    ]) {
      expect(listTools(['lotlister.youtube']).find((t) => t.name === name)).toMatchObject({
        readOnly: true,
        inputSchema: { required: expect.arrayContaining(['connectionId', 'expectedChannelId']) },
      });
      expect(listTools(['lotlister.read']).some((t) => t.name === name)).toBe(false);
    }
  });
});
