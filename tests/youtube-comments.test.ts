import { afterEach, describe, expect, it, vi } from 'vitest';
import { listPublicChannelComments, replyToPublicComment } from '../lib/youtube/comments';
import { dispatchMcp } from '../lib/mcp/protocol';
import '../lib/mcp/tools';

const channel = 'UClH7BAXMtV2jscdCtFLDptw';
const other = 'UCEMhx0sbB4cfuIYxaWHXhrw';
const connectionId = 'fixture-brain-pickle';
const videoId = 'g8lfo6T6GTQ';
const updatedAt = '2026-12-11T22:05:00Z';
const target = { connectionId, expectedChannelId: channel };
const input = { ...target, threadId: 'thread1', expectedCommentId: 'parent1', expectedVideoId: videoId, expectedUpdatedAt: updatedAt, text: 'Look at the tree on the left.', replyIntent: true as const };

vi.mock('../lib/youtube/connections', async (importOriginal) => ({
  ...await importOriginal<typeof import('../lib/youtube/connections')>(),
  requireOwnedConnection: vi.fn(async (account: string, connection: string) => {
    if (account !== 'owner' || connection !== connectionId) throw Error('Connection not found');
    return { channelId: channel, id: connectionId };
  }),
  getValidAccessToken: vi.fn(async () => 'test-fixture-token'),
}));

function comment(id: string, author: string, extra: object = {}) {
  return { id, snippet: { authorChannelId: { value: author }, authorDisplayName: 'Viewer', textDisplay: 'What happened next?', publishedAt: updatedAt, updatedAt, ...extra } };
}

function setup(opts: { identity?: string; parentUpdatedAt?: string; videoOwner?: string; videoVisibility?: string; prior?: boolean; ambiguous?: boolean; replyStatus?: number; contentChannel?: string } = {}) {
  const thread = { id: 'thread1', snippet: {
    channelId: opts.contentChannel ?? channel, videoId, isPublic: true, canReply: true,
    totalReplyCount: opts.prior ? 1 : 0,
    topLevelComment: comment('parent1', other, { updatedAt: opts.parentUpdatedAt ?? updatedAt }),
  } };
  const fetcher = vi.fn(async (raw: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(raw));
    if (url.pathname.endsWith('/channels')) return Response.json({ items: [{ id: opts.identity ?? channel, snippet: { title: 'Brain Pickle' } }] });
    if (url.pathname.endsWith('/videos')) return Response.json({ items: [{ id: videoId, snippet: { channelId: opts.videoOwner ?? channel }, status: { privacyStatus: opts.videoVisibility ?? 'public' } }] });
    if (url.pathname.endsWith('/commentThreads')) return Response.json({ items: [thread], nextPageToken: 'next' });
    if (init?.method === 'POST') {
      if (opts.ambiguous) throw Error('connection dropped');
      if (opts.replyStatus) return Response.json({ error: { message: 'rejected' } }, { status: opts.replyStatus });
      return Response.json(comment('reply1', channel, { parentId: 'parent1' }));
    }
    return Response.json({ items: opts.prior ? [comment('previous', channel, { parentId: 'parent1' })] : [] });
  });
  vi.stubGlobal('fetch', fetcher);
  return { fetcher, sends: () => fetcher.mock.calls.filter(([, req]) => req?.method === 'POST') };
}

afterEach(() => vi.unstubAllGlobals());

describe('YouTube comment workflow', () => {
  it('returns exact public comment links and pages without posting', async () => {
    const f = setup();
    const x = await listPublicChannelComments('owner', { ...target, limit: 30, pageToken: 'cursor' });
    expect(x.comments).toEqual([expect.objectContaining({ threadId: 'thread1', commentId: 'parent1', creatorHasReplied: false, url: expect.stringContaining('&lc=parent1') })]);
    expect(x.nextPageToken).toBe('next');
    expect(f.fetcher.mock.calls[1][0]).toContain('allThreadsRelatedToChannelId=' + channel);
    expect(f.fetcher.mock.calls[1][0]).toContain('pageToken=cursor');
    expect(f.sends()).toHaveLength(0);
  });

  it('never returns a different channel’s comment', async () => {
    setup({ contentChannel: other });
    expect((await listPublicChannelComments('owner', { ...target, limit: 1 })).comments).toEqual([]);
  });

  it('omits comments on an unlisted video', async () => {
    setup({ videoVisibility: 'unlisted' });
    expect((await listPublicChannelComments('owner', { ...target, limit: 1 })).comments).toEqual([]);
  });

  it.each([
    ['cross-account', 'other-account', {}, input],
    ['different connected channel', 'owner', {}, { ...input, expectedChannelId: other }],
    ['different Google identity', 'owner', { identity: other }, input],
    ['edited parent', 'owner', { parentUpdatedAt: '2026-12-11T22:06:00Z' }, input],
    ['video not owned', 'owner', { videoOwner: other }, input],
    ['no reply intent', 'owner', {}, { ...input, replyIntent: false as unknown as true }],
  ] as const)('refuses %s and does not POST', async (_, account, opts, args) => {
    const f = setup(opts);
    await expect(replyToPublicComment(account, args)).rejects.toThrow();
    expect(f.sends()).toHaveLength(0);
  });

  it('finds a prior owner reply off the inline list and never repeats it', async () => {
    const f = setup({ prior: true });
    await expect(replyToPublicComment('owner', input)).resolves.toMatchObject({ status: 'already_replied', replyId: 'previous', posted: false });
    expect(f.sends()).toHaveLength(0);
  });

  it('verifies the exact approved text and parent on a successful reply', async () => {
    const f = setup();
    await expect(replyToPublicComment('owner', input)).resolves.toMatchObject({ status: 'posted', replyId: 'reply1', posted: true });
    expect(f.sends()).toHaveLength(1);
    expect(JSON.parse(String(f.sends()[0][1]?.body))).toEqual({ snippet: { parentId: 'parent1', textOriginal: input.text } });
  });

  it('reports a transport ambiguity without auto retry', async () => {
    const f = setup({ ambiguous: true });
    await expect(replyToPublicComment('owner', input)).resolves.toMatchObject({ status: 'uncertain', posted: null });
    expect(f.sends()).toHaveLength(1);
  });

  it('requires the YouTube scope for both tools', async () => {
    const message = { jsonrpc: '2.0', id: 1, method: 'tools/list' };
    const lite = await dispatchMcp(message, { accountId: 'owner', clientId: 'chatgpt', scopes: ['lotlister.read'] });
    const own = await dispatchMcp(message, { accountId: 'owner', clientId: 'chatgpt', scopes: ['lotlister.youtube'] });
    expect(JSON.stringify(lite.body)).not.toContain('youtube_comment_reply');
    expect(JSON.stringify(own.body)).toContain('youtube_comments_list');
    expect(JSON.stringify(own.body)).toContain('youtube_comment_reply');
  });
});
