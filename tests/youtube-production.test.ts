import { afterEach, describe, expect, it, vi } from 'vitest';
import { channelOperations, productionSnapshot, scheduleAudit } from '../lib/youtube/production';

const mocks = vi.hoisted(() => ({ jobs: vi.fn(), owner: vi.fn(), token: vi.fn(), inventory: vi.fn() }));
vi.mock('../lib/prisma', () => ({ default: { youtubeUploadJob: { findMany: mocks.jobs } } }));
vi.mock('../lib/youtube/connections', () => ({ requireOwnedConnection: mocks.owner, getValidAccessToken: mocks.token }));
vi.mock('../lib/youtube/api', () => ({ listChannelVideos: mocks.inventory }));
const channel = { connectionId: 'owner_connection', expectedChannelId: 'UC' + 'o'.repeat(22) };
const spec = { timeZone: 'America/New_York', times: ['09:00', '10:12', '11:24', '13:48', '15:00', '16:12', '18:36', '19:48', '21:00', '23:24'] };
const now = new Date('2026-12-14T01:10:00Z');
const video = (id: string, publishAt: string, uploadStatus = 'processed') =>
  ({ id, status: { privacyStatus: 'private', publishAt, uploadStatus } });
afterEach(() => { vi.resetAllMocks(); vi.unstubAllEnvs(); });

describe('production planning', () => {
  it('checks two full days, exact instants, overlapping slots, delayed processing and off-grid releases', () => {
    const result = scheduleAudit([
      video('ok', '2026-12-14T02:00:00Z'), video('one', '2026-12-14T04:24:00Z'),
      video('two', '2026-12-13T23:24:00-05:00'), video('slow', '2026-12-14T14:00:00Z', 'uploaded'),
      video('extra', '2026-12-14T14:01:00Z'), video('invalid', 'bad'), video('late', '2026-12-13T23:00:00Z'),
    ], now, spec);
    expect(result.coverage?.slots).toHaveLength(20);
    expect(result.coverage?.next24h).toEqual({ booked: 1, expected: 10 });
    expect(result.coverage?.slots.slice(0, 4).map(x => x.state)).toEqual(['booked','conflict','review','open']);
    expect(result.coverage?.firstOpen).toBe('2026-12-14T15:12:00.000Z');
    expect(result.coverage?.offGrid[0].videoIds).toEqual(['extra']);
    expect(result.conflicts[0].videoIds).toEqual(['one', 'two']);
    expect(result.issues.map(x => x.reason)).toEqual(['check_processing','invalid_time','past_time']);
  });
  it('uses local wall times across the spring clock change', () => {
    const r = scheduleAudit([], new Date('2027-03-13T13:00:00Z'), { timeZone: spec.timeZone, times: ['09:00'] });
    // The third 9 a.m. is exactly at the inclusive 48-hour boundary.
    expect(r.coverage?.slots.map(s => s.publishAt)).toEqual([
      '2027-03-13T14:00:00.000Z', '2027-03-14T13:00:00.000Z', '2027-03-15T13:00:00.000Z',
    ]);
    expect(scheduleAudit([], now).coverage).toBeNull();
  });
  it('checks ownership and refuses a different channel without loading jobs or contacting YouTube', async () => {
    mocks.owner.mockResolvedValue({ channelId: 'other', status: 'connected' });
    await expect(channelOperations('owner', channel)).rejects.toThrow();
    expect(mocks.token).not.toHaveBeenCalled();
    expect(mocks.jobs).not.toHaveBeenCalled();
  });
  it('scopes the read to the owned channel, protects private fields and separates retry waits from uncertainty', async () => {
    vi.stubEnv('YOUTUBE_CHANNEL_GRIDS', JSON.stringify([{ ...channel, grid: spec }]));
    const row = { id: 'job', updatedAt: new Date(Date.now() - 3600_000), status: 'uploading',
      progressBytes: BigInt(120), byteSize: BigInt(3333333333), metadataJson: 'not-public', resumableSessionEnc: 'secret' };
    mocks.jobs.mockResolvedValue([row, { ...row, nextAttemptAt: new Date(Date.now() + 3600_000) },
      { ...row, completionUncertain: true }, { ...row, status: 'failed' }, { ...row, status: 'held' }]);
    const report = await productionSnapshot('owner', channel, []);
    const data = JSON.parse(JSON.stringify(report));
    expect(mocks.jobs.mock.calls[0][0].where).toMatchObject({ userEmail: 'owner', connectionId: channel.connectionId, channelId: channel.expectedChannelId });
    expect(data.uploads.jobs.map((j: {action: string}) => j.action)).toEqual(
      ['check_stalled_job','wait_for_retry','reconcile_before_retry','inspect_failure','respect_hold']);
    expect(data.coverage.timeZone).toBe(spec.timeZone);
    expect(data.uploads.jobs[0].totalBytes).toBe('3333333333');
    expect(JSON.stringify(data)).not.toMatch(/secret|not-public/);
    expect((await productionSnapshot('another', { ...channel, connectionId: 'another_connection' }, [])).coverage).toBeNull();
  });
  it('preserves the complete ranked inventory while adding the coverage report in one pass', async () => {
    mocks.owner.mockResolvedValue({ id: channel.connectionId, channelId: channel.expectedChannelId, status: 'connected' });
    mocks.token.mockResolvedValue('fixture');
    mocks.inventory.mockResolvedValue([{ ...video('one', '2098-01-01T00:00:00Z'), statistics: { viewCount: '1' } },
      { ...video('two', '2098-01-02T00:00:00Z'), statistics: { viewCount: '2' } }]);
    mocks.jobs.mockResolvedValue([]);
    const result = await channelOperations('owner', channel, true);
    expect(result).toMatchObject({ complete: true, total: 2, protectedVideoIds: ['two', 'one'],
      videos: [{ videoId: 'two', rank: 1 }, { videoId: 'one', rank: 2 }], production: { scheduledCount: 2 } });
    expect(mocks.inventory).toHaveBeenCalledOnce();
  });

  it('preserves the schedule if a queue or grid is unavailable', async () => {
    vi.stubEnv('YOUTUBE_CHANNEL_GRIDS', 'malformed');
    mocks.jobs.mockRejectedValue(new Error('database details'));
    const report = await productionSnapshot('owner', channel, [video('ok', '2099-12-14T16:24:00Z')]);
    expect(report).toMatchObject({ scheduledCount: 1, uploads: { unavailable: true }, coverage: null, gridError: expect.any(String) });
    expect(JSON.stringify(report)).not.toContain('database details');
  });
});
