import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dispatchMcp } from '../lib/mcp/protocol';
import { type YoutubeVideo } from '../lib/youtube/types';

const connectionId = 'connection_owner';
const channelId = 'UC' + 'x'.repeat(22);
const source = 'old_video01', target = 'new_video01';
const publishAt = '2098-01-02T04:24:00Z';
const cancel = { connectionId, expectedChannelId: channelId, videoId: source, expectedPublishAt: publishAt, cancellationIntent: true };
const plan = { connectionId, expectedChannelId: channelId, originalVideoId: source, replacementVideoId: target,
  cancellationIntent: true, publishAt, expiresAt: '2098-01-02T00:00:00Z' };
const request = { connectionId, videoId: target, publicationIntent: true, publishAt };
const cancelTool = 'youtube_video_cancel_schedule';
const scheduleTool = 'youtube_video_schedule';
const config = 'YOUTUBE_APPROVED_SLOT_SWAPS';
const writable = { privacyStatus: 'private', embeddable: false, license: 'youtube', publicStatsViewable: true,
  selfDeclaredMadeForKids: false, containsSyntheticMedia: true };
const fixture = (id: string, time?: string): YoutubeVideo => ({
  id, etag: id + '-v1', snippet: { channelId, title: 'Same title' },
  status: { ...writable, publishAt: time, uploadStatus: 'processed', madeForKids: false },
  processingDetails: { processingStatus: 'succeeded' },
});
const connection = (account: string, id: string) => {
  if (account !== 'owner' || id !== connectionId) throw new Error('Wrong account');
  return { id, connectionId, channelId, status: 'connected', channelTitle: 'Fixture' };
};
vi.mock('../lib/youtube/connections', async original => ({
  ...(await original<typeof import('../lib/youtube/connections')>()),
  requireOwnedConnection: vi.fn(async (account, id) => connection(account, id)),
  connectionStatus: vi.fn(async (account, id) => connection(account, id)),
  getValidAccessToken: vi.fn(async () => 'test-token'),
}));

async function call(name: string, args: Record<string, unknown>, accountId = 'owner', scope: 'lotlister.youtube' | 'lotlister.read' = 'lotlister.youtube') {
  const result = await dispatchMcp({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
    { accountId, scopes: [scope], clientId: 'test' });
  const data = result.body?.result as { isError: boolean; content: { text: string }[] };
  if (data.isError) throw new Error(data.content[0].text);
  return JSON.parse(data.content[0].text);
}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
let videos: Record<string, YoutubeVideo>;
let writes: { id: string; status: YoutubeVideo['status'] }[];
let mode: 'normal' | 'ordinary' | 'ignored' | 'rejected' | 'ackLost' | 'timeout' | 'wrongReadback' | 'edited' | 'stale' | 'newOccupant' | 'lag' | 'otherBooking';
beforeEach(() => {
  mode = 'normal';
  writes = [];
  videos = { [source]: fixture(source, publishAt), [target]: fixture(target) };
  const staleReads = new Map<string, YoutubeVideo>();
  vi.stubEnv(config, '');
  vi.stubGlobal('fetch', vi.fn(async (raw: string, options: RequestInit) => {
    const url = new URL(raw);
    if (options.method === 'PUT') {
      const body = JSON.parse(options.body as string);
      writes.push(body);
      const v = videos[body.id];
      expect(url.searchParams.get('part')).toBe('status');
      expect(new Headers(options.headers).get('if-match')).toBe(mode === 'ordinary' ? null : '"' + v.etag + '"');
      if (mode === 'stale') return json({ error: { status: 'conditionNotMet' } }, 412);
      if (body.id === target && mode === 'rejected') return json({ error: { errors: [{ reason: 'invalidPublishAt' }] } }, 400);
      if (body.id === target && mode === 'timeout') throw new Error('timed out');
      if (mode === 'lag') staleReads.set(body.id, structuredClone(v));
      if (mode !== 'ignored') {
        v.status = { uploadStatus: 'processed', ...body.status };
        v.etag += '-updated';
      }
      if (mode === 'wrongReadback') v.snippet!.channelId = 'other';
      if (mode === 'otherBooking') v.status!.publishAt = '2098-01-02T05:55:00Z';
      if (mode === 'edited') {
        videos[target].etag = 'another-version';
        videos[target].snippet!.title = 'A different edit';
      }
      if (mode === 'newOccupant') videos.third = fixture('third', publishAt);
      if (mode === 'ackLost' && body.id === target) throw new Error('ack lost');
      return json(v);
    }
    if (url.pathname.endsWith('/channels')) return json({ items: [{ id: channelId, contentDetails: { relatedPlaylists: { uploads: 'list' } } }] });
    if (url.pathname.endsWith('/playlistItems')) return json({ items: Object.keys(videos).map(videoId => ({ contentDetails: { videoId } })) });
    const ids = url.searchParams.get('id')!;
    if (staleReads.has(ids)) {
      const prior = staleReads.get(ids);
      staleReads.delete(ids);
      return json({ items: [prior] });
    }
    return json({ items: ids.split(',').map(id => videos[id]) });
  }));
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.clearAllMocks(); });

describe('private schedule cancellation', () => {
  it('preserves settings, omits publishAt, verifies both status fields and makes a repeat a no-op', async () => {
    const result = await call(cancelTool, { ...cancel, expectedPublishAt: '2098-01-01T23:24:00-05:00' });
    expect(result).toMatchObject({ cancelled: true, changed: true, previousPublishAt: publishAt,
      video: { youtubeVideoId: source, publishAt: null, privacyStatus: 'private' } });
    expect(await call(cancelTool, cancel)).toMatchObject({ changed: false, cancelled: true });
    expect(writes).toEqual([{ id: source, status: writable }]);
  });
  it('enforces scope, account, connection, intent, IDs, future time and current schedule', async () => {
    await expect(call(cancelTool, cancel, 'owner', 'lotlister.read')).rejects.toThrow();
    await expect(call(cancelTool, cancel, 'another')).rejects.toThrow();
    for (const change of [{ connectionId: 'other_account' }, { expectedChannelId: 'UC' + 'a'.repeat(22) },
      { cancellationIntent: false }, { videoId: 'short' }, { expectedPublishAt: '2001-01-01T00:00:00Z' },
      { expectedPublishAt: '2098-01-02T04:25:00Z' }, { expectedPublishAt: '2098-01-02T04:24:00' }, { visibility: 'unlisted' }]) {
      await expect(call(cancelTool, { ...cancel, ...change })).rejects.toThrow();
    }
    expect(writes).toHaveLength(0);
  });
  it.each(['public', 'unlisted', 'unknown'])('refuses %s videos', async value => {
    videos[source].status!.privacyStatus = value;
    await expect(call(cancelTool, cancel)).rejects.toThrow();
    expect(writes).toHaveLength(0);
  });
  it('refuses a mismatched video, mismatched channel or missing revision', async () => {
    for (const fields of [{ id: target }, { snippet: { channelId: 'other' } }, { etag: undefined }]) {
      videos[source] = { ...fixture(source, publishAt), ...fields };
      await expect(call(cancelTool, cancel)).rejects.toThrow();
    }
    expect(writes).toHaveLength(0);
  });
  it.each(['ignored', 'wrongReadback', 'stale'] as const)('reports no success on %s', async value => {
    mode = value;
    await expect(call(cancelTool, cancel)).rejects.toThrow();
    expect(writes).toHaveLength(1);
  });
});

describe('approved private replacements', () => {
  beforeEach(() => { vi.stubEnv(config, JSON.stringify([plan])); });
  it('exposes only the authenticated connection plan and verifies a single transfer on repeat', async () => {
    const status = await call('youtube_connection_status', { connectionId });
    expect(status.scheduleControls).toMatchObject({ privateCancellation: true, approvedReplacements: [plan] });
    expect(writes).toHaveLength(0);
    expect(await call(scheduleTool, request)).toMatchObject({ scheduled: true,
      replacement: { changed: true, original: { youtubeVideoId: source, privacyStatus: 'private', publishAt: null } },
      video: { youtubeVideoId: target, privacyStatus: 'private', publishAt: new Date(publishAt).toISOString() } });
    expect(await call(scheduleTool, request)).toMatchObject({ scheduled: true, replacement: { changed: false } });
    expect(writes).toEqual([{ id: source, status: writable }, { id: target, status: { ...writable, publishAt: new Date(publishAt).toISOString() } }]);
  });
  it('keeps ordinary scheduling independent when the feature is disabled', async () => {
    mode = 'ordinary';
    vi.stubEnv(config, '');
    delete videos[source].status!.publishAt;
    expect(await call(scheduleTool, request)).toMatchObject({ scheduled: true });
    expect(writes.map(w => w.id)).toEqual([target]);
  });
  it('refuses missing publication intent, stale requests, bad plans, failed processing, unrelated occupants and changed bookings', async () => {
    await expect(call(scheduleTool, { ...request, publicationIntent: false })).rejects.toThrow();
    await expect(call(scheduleTool, { ...request, publishAt: '2098-01-02T04:25:00Z' })).rejects.toThrow();
    for (const bad of [[plan, plan], [{ ...plan, expiresAt: '2000-01-01T00:00:00Z' }], [{ ...plan, cancellationIntent: false }],
      [{ ...plan, expectedChannelId: 'UC' + 'a'.repeat(22) }], [{ ...plan, originalVideoId: target }]]) {
      vi.stubEnv(config, JSON.stringify(bad));
      await expect(call(scheduleTool, request)).rejects.toThrow();
    }
    vi.stubEnv(config, JSON.stringify([plan]));
    videos[target].processingDetails!.processingStatus = 'processing';
    await expect(call(scheduleTool, request)).rejects.toThrow();
    videos[target] = fixture(target);
    videos.other = fixture('other', publishAt);
    await expect(call(scheduleTool, request)).rejects.toThrow();
    delete videos.other;
    delete videos[source].status!.publishAt;
    await expect(call(scheduleTool, request)).rejects.toThrow();
    expect(writes).toHaveLength(0);
  });
  it.each(['ignored', 'edited', 'newOccupant', 'wrongReadback'] as const)('stops before booking when %s', async value => {
    mode = value;
    await expect(call(scheduleTool, request)).rejects.toThrow();
    expect(writes.map(w => w.id)).toEqual([source]);
  });
  it('verifies recovery when the replacement was rejected', async () => {
    mode = 'rejected';
    await expect(call(scheduleTool, request)).rejects.toThrow(/original_restored/);
    expect(writes.map(w => w.id)).toEqual([source, target, source]);
    expect(videos[source].status?.publishAt).toBe(new Date(publishAt).toISOString());
    expect(videos[target].status?.publishAt).toBeUndefined();
  });
  it('resolves a lost acknowledgment with fresh reads', async () => {
    mode = 'ackLost';
    await expect(call(scheduleTool, request)).resolves.toMatchObject({ scheduled: true });
    expect(writes.map(w => w.id)).toEqual([source, target]);
  });
  it('never issues a blind retry or rollback on a timeout', async () => {
    mode = 'timeout';
    await expect(call(scheduleTool, request)).rejects.toThrow(/timed out/);
    expect(writes.map(w => w.id)).toEqual([source, target]);
  });
});

describe('direct booking controls without a deployment plan', () => {
  const transfer = { connectionId, expectedChannelId: channelId, originalVideoId: source, replacementVideoId: target,
    expectedPublishAt: publishAt, publicationIntent: true, cancellationIntent: true };
  const reserve = { ...request, expectedChannelId: channelId, expectedPublishAt: null };
  const replaceTool = 'youtube_video_replace_schedule', reserveTool = 'youtube_video_reserve_slot';
  it('transfers directly and enforces both explicit intents and account binding', async () => {
    await expect(call(replaceTool, { ...transfer, cancellationIntent: false })).rejects.toThrow();
    await expect(call(replaceTool, { ...transfer, publicationIntent: false })).rejects.toThrow();
    await expect(call(replaceTool, transfer, 'other')).rejects.toThrow();
    expect(writes).toHaveLength(0);
    await expect(call(replaceTool, transfer)).resolves.toMatchObject({ scheduled: true, changed: true,
      original: { youtubeVideoId: source, publishAt: null }, video: { youtubeVideoId: target } });
    await expect(call(replaceTool, transfer)).resolves.toMatchObject({ changed: false });
    expect(writes.map(w => w.id)).toEqual([source, target]);
  });
  it('waits for both delayed readbacks without repeating either write', async () => {
    mode = 'lag';
    await expect(call(replaceTool, transfer)).resolves.toMatchObject({ scheduled: true,
      original: { publishAt: null }, video: { publishAt: new Date(publishAt).toISOString() } });
    expect(writes.map(w => w.id)).toEqual([source, target]);
  });
  it('recovers the first stale read of a new booking without issuing another PUT', async () => {
    mode = 'lag';
    delete videos[source].status!.publishAt;
    await expect(call(reserveTool, reserve)).resolves.toMatchObject({ scheduled: true, changed: true });
    expect(writes.map(w => w.id)).toEqual([target]);
  });
  it('stops immediately when a different booking appears during cancellation', async () => {
    mode = 'otherBooking';
    await expect(call(replaceTool, transfer)).rejects.toThrow(/cancellation_unconfirmed/);
    expect(writes.map(w => w.id)).toEqual([source]);
    expect(videos[source].status?.publishAt).toBe('2098-01-02T05:55:00Z');
  });
  it('prevents collisions, recovers a verified empty slot and supports an exact move', async () => {
    await expect(call(reserveTool, reserve)).rejects.toThrow(/occupies/);
    delete videos[source].status!.publishAt;
    await expect(call(reserveTool, reserve)).resolves.toMatchObject({ scheduled: true, changed: true });
    await expect(call(reserveTool, reserve)).resolves.toMatchObject({ scheduled: true, changed: false });
    const move = { ...reserve, publishAt: '2098-01-02T05:24:00Z' };
    await expect(call(reserveTool, move)).rejects.toThrow(/expected/);
    await expect(call(reserveTool, { ...move, expectedPublishAt: publishAt })).resolves.toMatchObject({ scheduled: true,
      video: { publishAt: '2098-01-02T05:24:00.000Z' } });
    expect(writes.map(w => w.id)).toEqual([target, target]);
  });
  it('rejects changed processing, identities, missing expected states, or expired times', async () => {
    for (const patch of [{ expectedChannelId: 'UC' + 'z'.repeat(22) }, { publicationIntent: false },
      { expectedPublishAt: undefined }, { publishAt: '2000-01-01T00:00:00Z' }]) {
      await expect(call(reserveTool, { ...reserve, ...patch })).rejects.toThrow();
    }
    delete videos[source].status!.publishAt;
    videos[target].contentDetails = { regionRestriction: { blocked: ['US'] } };
    await expect(call(reserveTool, reserve)).rejects.toThrow(/unrestricted/);
    expect(writes).toHaveLength(0);
  });
});

describe('existing upload privacy', () => {
  const tool = 'youtube_videos_make_private';
  const input = { connectionId, expectedChannelId: channelId, videoIds: [source, target], privacyIntent: true };
  const setExisting = () => {
    videos[source].status = { ...writable, privacyStatus: 'public' };
    videos[target].status = { ...writable, privacyStatus: 'unlisted' };
  };
  it('makes public and unlisted uploads private, preserves status settings, and is idempotent', async () => {
    setExisting();
    expect(await call(tool, input)).toMatchObject({ complete: true, notAttempted: [],
      results: [{ videoId: source, status: 'made_private' }, { videoId: target, status: 'made_private' }] });
    expect(writes).toEqual([{ id: source, status: writable }, { id: target, status: writable }]);
    expect(await call(tool, input)).toMatchObject({ complete: true,
      results: [{ status: 'already_private' }, { status: 'already_private' }] });
    expect(writes).toHaveLength(2);
  });
  it('refuses a scheduled upload before modifying any selected uploads', async () => {
    setExisting();
    videos[target].status = { ...writable, publishAt };
    await expect(call(tool, input)).rejects.toThrow(/unscheduled/);
    expect(writes).toHaveLength(0);
  });
  it('requires the authorized account, exact channel and explicit intent', async () => {
    setExisting();
    await expect(call(tool, input, 'not-owner')).rejects.toThrow();
    await expect(call(tool, input, 'owner', 'lotlister.read')).rejects.toThrow();
    await expect(call(tool, { ...input, expectedChannelId: 'UC' + 'y'.repeat(22) })).rejects.toThrow();
    await expect(call(tool, { ...input, privacyIntent: false })).rejects.toThrow();
    await expect(call(tool, { ...input, videoIds: [source, source] })).rejects.toThrow();
    videos[target].snippet!.channelId = 'UC' + 'z'.repeat(22);
    await expect(call(tool, input)).rejects.toThrow();
    expect(writes).toHaveLength(0);
  });
  it('verifies the readback and stops without retrying or attempting subsequent writes', async () => {
    setExisting();
    mode = 'ignored';
    expect(await call(tool, input)).toMatchObject({ complete: false, notAttempted: [target],
      results: [{ videoId: source, status: 'unconfirmed' }] });
    expect(writes).toHaveLength(1);
  });
});
