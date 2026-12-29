import sharp from 'sharp';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { StoredPhoto } from '../lib/card-photos';
import type { McpToolResult } from '../lib/mcp/results';

const mocks = vi.hoisted(() => ({ findFirst: vi.fn(), load: vi.fn() }));
vi.mock('../lib/prisma', () => ({ default: { lot: { findFirst: mocks.findFirst } } }));
vi.mock('../lib/etsy-drafts', () => ({ loadRemoteImage: mocks.load }));

import '../lib/mcp/tools/card-sheets';
import { renderCardPhoto } from '../lib/card-photos-server';
import { findTool, listTools } from '../lib/mcp/registry';

const lotId = 'de318676-f4df-4e0a-a6a8-144ea623f613';
const ctx = { accountId: 'seller@example.com', scopes: ['lotlister.read' as const] };
const tool = findTool('cards_images_batch_get')!;
const now = new Date('2026-01-02T00:00:00Z');
const photo = (id: string, sortOrder: number, originalPath = `https://images.example.org/private/${id}`): StoredPhoto =>
  ({ id, originalPath, sortOrder });
function lot(rows: StoredPhoto[][], total = rows.length) {
  mocks.findFirst.mockResolvedValue({
    _count: { cardItems: total },
    cardItems: rows.map((images, i) => ({
      id: 'card-' + i, updatedAt: now, title: null, images, _count: { images: images.length },
    })),
  });
}
async function read(args: Record<string, unknown> = {}) {
  const { body } = await tool.handler(ctx, { lotId, ...args }) as McpToolResult;
  const sheets = body.content.flatMap((block) => block.type === 'image' ? [Buffer.from(block.data, 'base64')] : []);
  expect(body.content[0]).toEqual({ type: 'text', text: JSON.stringify(body.structuredContent) });
  return { summary: body.structuredContent!, sheets, body };
}
function jpeg(color: string, orientation: number) {
  return sharp({ create: { width: 240, height: 320, channels: 3, background: color } })
    .withMetadata({ orientation }).jpeg().toBuffer();
}

beforeEach(() => vi.resetAllMocks());

describe('private batch card photos', () => {
  it('requires read scope, validates pagination and scopes the lot before any photo access', async () => {
    expect(listTools([])).not.toContain(tool);
    expect(listTools(ctx.scopes)).toContain(tool);
    for (const args of [{ lotId: 'x' }, { limit: 13 }, { limit: 0 }, { offset: -1 }, { offset: 1.1 }, { side: 'extra' }, { url: 'x' }]) {
      await expect(read(args)).rejects.toThrow();
    }
    expect(mocks.findFirst).not.toHaveBeenCalled();
    mocks.findFirst.mockResolvedValue(null);
    await expect(read()).rejects.toThrow('Lot not found');
    expect(mocks.findFirst.mock.calls[0][0].where).toEqual({ id: lotId, userEmail: ctx.accountId });
    expect(mocks.load).not.toHaveBeenCalled();
  });

  it('keeps the recorded pair together, applies EXIF, and strips source paths and JPEG metadata', async () => {
    lot([[photo('extra', 5), photo('back', 3), photo('front', 1)]], 30);
    const red = await jpeg('red', 6);
    const blue = await jpeg('blue', 1);
    mocks.load.mockResolvedValueOnce({ bytes: red }).mockResolvedValueOnce({ bytes: blue });
    const { summary, sheets, body } = await read({ offset: 9, limit: 1 });
    expect(mocks.findFirst.mock.calls[0][0].select.cardItems).toMatchObject({
      skip: 9, take: 1, orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
    });
    expect(summary).toMatchObject({
      totalCards: 30, hasMore: true, nextOffset: 10,
      cards: [{
        cardId: 'card-0', row: 10, version: now.toISOString(), sheet: 1, photoIds: ['front', 'back', 'extra'],
        photos: [
          { side: 'front', status: 'ok', orientation: 'landscape' },
          { side: 'back', status: 'ok', orientation: 'portrait' },
          { side: 'extra', status: 'omitted' },
        ],
      }],
    });
    expect(mocks.load).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(body)).not.toContain('images.example.org');
    const meta = await sharp(sheets[0]).metadata();
    expect(meta.format).toBe('jpeg');
    expect(meta.exif).toBeUndefined();
    const { data, info } = await sharp(sheets[0]).raw().toBuffer({ resolveWithObject: true });
    const pixel = (x: number) => (Math.floor(info.height / 2) * info.width + Math.floor(info.width * x)) * info.channels;
    expect(data[pixel(0.25)]).toBeGreaterThan(245);
    expect(data[pixel(0.75) + 2]).toBeGreaterThan(245);
  });

  it('leaves missing and unreadable cells in position and only loads the requested side', async () => {
    lot([[], [photo('only', 0)], [photo('b', 0), photo('a', 0)], [photo('c', 0), photo('d', 1, 'uploads/another-lot/private.jpg')]]);
    mocks.load.mockRejectedValue(new Error('Sensitive server error'));
    const { body, sheets, summary } = await read({ side: 'back' });
    expect(mocks.load.mock.calls).toEqual([['https://images.example.org/private/b']]);
    expect(JSON.stringify(body)).not.toMatch(/Sensitive|another-lot/);
    expect(summary.cards).toMatchObject([
      { row: 1, flags: [expect.stringMatching(/both missing/)] },
      { row: 2, flags: [expect.stringMatching(/back is missing/)] },
      { row: 3, flags: [expect.stringMatching(/uncertain/), expect.stringMatching(/could not be read/)] },
      { row: 4, photos: [{ status: 'omitted' }, { status: 'unreadable' }] },
    ]);
    expect(sheets).toHaveLength(1);
    expect((await sharp(sheets[0]).metadata()).format).toBe('jpeg');
  });

  it('caps each canvas at eight tiles without splitting a pair or losing page rows', async () => {
    lot(Array.from({ length: 12 }, (_, i) => [photo('f' + i, 0), photo('b' + i, 1)]));
    const bytes = await jpeg('#3164aa', 1);
    let active = 0, peak = 0;
    mocks.load.mockImplementation(async () => {
      peak = Math.max(peak, ++active);
      await Promise.resolve();
      active--;
      return { bytes };
    });
    const { summary, sheets } = await read();
    expect(peak).toBe(1);
    expect(mocks.load).toHaveBeenCalledTimes(24);
    expect(summary).toMatchObject({ nextOffset: null, hasMore: false, limit: 12 });
    expect(summary.cards).toMatchObject(Array.from({ length: 12 }, (_, i) => ({
      row: i + 1, sheet: Math.floor(i / 4) + 1,
    })));
    expect(sheets).toHaveLength(3);
    for (const sheet of sheets) {
      const { width, height } = await sharp(sheet).metadata();
      expect([width, height]).toEqual([1640, 1144]);
    }
    const single = await read({ side: 'front' });
    expect(single.sheets).toHaveLength(2);
    expect(single.summary.cards).toMatchObject(Array.from({ length: 12 }, (_, i) => ({
      row: i + 1, sheet: Math.floor(i / 8) + 1,
    })));
    expect(mocks.load).toHaveBeenCalledTimes(36);
    lot([], 12);
    const end = await read({ offset: 12 });
    expect(end.summary).toMatchObject({ nextOffset: null, hasMore: false, cards: [] });
    expect(end.sheets).toEqual([]);
  });

  it('shares the photo slot across overlapping sheets and detail requests, including a bad scan', async () => {
    lot([[photo('front', 0), photo('back', 1)]]);
    const bytes = await jpeg('#3164aa', 1);
    let active = 0, peak = 0;
    mocks.load.mockImplementation(async (url: string) => {
      peak = Math.max(peak, ++active);
      await new Promise<void>(resolve => setImmediate(resolve));
      active--;
      if (url.endsWith('/back')) throw new Error('Unreadable back');
      return { bytes };
    });
    const [first, second, detail] = await Promise.all([
      read(), read(), renderCardPhoto(photo('detail', 0), lotId, 'high'),
    ]);
    expect(peak).toBe(1);
    expect(mocks.load).toHaveBeenCalledTimes(5);
    expect(detail).toMatchObject({ width: 240, height: 320 });
    for (const result of [first, second]) {
      expect(result.summary.cards).toMatchObject([{
        photos: [{ side: 'front', status: 'ok' }, { side: 'back', status: 'unreadable' }],
      }]);
    }
  });
});
