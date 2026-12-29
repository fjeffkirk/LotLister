import { beforeEach, describe, expect, it, vi } from 'vitest';
import { suggestedTurns } from '../lib/photo-suggestions';
import { findTool, listTools } from '../lib/mcp/registry';

const mocks = vi.hoisted(() => ({ rotate: vi.fn(), findMany: vi.fn(), save: vi.fn() }));
vi.mock('../lib/prisma', () => ({ default: { cardItem: { findMany: mocks.findMany } } }));
vi.mock('../lib/card-rotation', () => ({ MAX_ROTATION_CARDS: 20, rotateCardPhotos: mocks.rotate }));
vi.mock('../lib/card-drafts-server', () => ({ applyDraftUpdates: mocks.save }));
import '../lib/mcp/tools/card-rotation';
import '../lib/mcp/tools/lots';

const ctx = { accountId: 'seller@example.test', scopes: ['lotlister.drafts' as const] };
const uuid = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const lotId = uuid(1), cardId = uuid(2);
const images = [{ id: uuid(4), sortOrder: 0 }, { id: uuid(3), sortOrder: 1 }];
const note = { field: 'photos', reason: 'Back photo is sideways. Rotate it 90° left before listing.' };
const card = { id: cardId, updatedAt: new Date(0), images, reviewNotes: JSON.stringify({ uncertain: [note] }) };
const expectedVersion = card.updatedAt.toISOString();
const edit = { cardId, expectedVersion, photos: [{ photoId: images[1].id, degrees: 270 }] };
const update = { cardId, expectedVersion, fields: {}, overwrite: ['photos'] };
const rotate = findTool('cards_photos_rotate')!;
const drafts = findTool('cards_drafts_update')!;

beforeEach(() => {
  vi.resetAllMocks();
  mocks.findMany.mockResolvedValue([card]);
  mocks.rotate.mockResolvedValue({ results: [{ cardId, status: 'saved' }] });
});

describe('photo suggestions', () => {
  it('maps left, right and half turns to the recorded sides', () => {
    expect(suggestedTurns(note, images)).toEqual(edit.photos);
    expect(suggestedTurns({ ...note, reason: 'Front photo is sideways. Rotate it 90° right and the back 180° before listing.' }, images))
      .toEqual([{ photoId: images[0].id, degrees: 90 }, { photoId: images[1].id, degrees: 180 }]);
  });

  it('ignores other fields, absent sides and ambiguous or embellished notes', () => {
    expect(suggestedTurns(note, images.slice(0, 1))).toEqual([]);
    expect(suggestedTurns({ ...note, field: 'condition' }, images)).toEqual([]);
    expect(suggestedTurns({ ...note, reason: note.reason + ' Also rotate the front.' }, images)).toEqual([]);
    expect(suggestedTurns({ ...note, reason: note.reason.replace(' before', ' and the back 180° before') }, images)).toEqual([]);
  });
});

describe('MCP photo corrections', () => {
  it('uses only draft permissions and forwards the authenticated owner and version', async () => {
    for (const tool of [rotate, drafts]) {
      expect(listTools(ctx.scopes)).toContain(tool);
      expect(listTools(['lotlister.read', 'lotlister.listings'])).not.toContain(tool);
    }
    await expect(rotate.handler(ctx, { lotId, edits: [edit] })).resolves.toMatchObject({ published: false });
    expect(mocks.rotate).toHaveBeenCalledWith(ctx.accountId, lotId, [edit]);
  });

  it('rejects supplied owners, invalid versions, duplicate cards and unsupported turns', async () => {
    for (const args of [
      { edits: [edit], accountId: 'other@example.test' }, { edits: [edit, edit] },
      { edits: [{ ...edit, expectedVersion: 'unversioned' }] },
      { edits: [{ ...edit, photos: [{ photoId: images[0].id, degrees: 45 }] }] },
    ]) await expect(rotate.handler(ctx, { lotId, ...args })).rejects.toThrow();
    expect(mocks.rotate).not.toHaveBeenCalled();
  });

  it('reads only this owner’s requested cards and applies the saved back turn by photo ID', async () => {
    await expect(drafts.handler(ctx, { lotId, updates: [update] })).resolves.toMatchObject({ published: false });
    expect(mocks.findMany.mock.calls[0][0]).toMatchObject({
      where: { id: { in: [cardId] }, lotId, lot: { userEmail: ctx.accountId } },
      select: { images: { orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }] } },
    });
    expect(mocks.findMany).toHaveBeenCalledBefore(mocks.rotate);
    expect(mocks.rotate).toHaveBeenCalledWith(ctx.accountId, lotId, [edit]);
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it('validates every saved suggestion before rotating even the first card', async () => {
    const second = { ...card, id: uuid(5), reviewNotes: JSON.stringify({ uncertain: [note, note] }) };
    mocks.findMany.mockResolvedValueOnce([card, second]);
    await expect(drafts.handler(ctx, { lotId, updates: [update, { ...update, cardId: second.id }] })).rejects.toThrow(/conflicting/i);
    expect(mocks.rotate).not.toHaveBeenCalled();
  });

  it('saves ordinary edits without applying stored suggestions', async () => {
    const regular = { cardId, expectedVersion, fields: { listPrice: 7 } };
    await drafts.handler(ctx, { lotId, updates: [regular] });
    expect(mocks.save).toHaveBeenCalledWith(ctx.accountId, lotId, [regular]);
    expect(mocks.rotate).not.toHaveBeenCalled();
  });

  it('refuses a missing card, stale version, missing suggestion or missing back', async () => {
    for (const rows of [[], [{ ...card, updatedAt: new Date(1) }], [{ ...card, reviewNotes: null }], [{ ...card, images: images.slice(0, 1) }]]) {
      mocks.findMany.mockResolvedValueOnce(rows);
      await expect(drafts.handler(ctx, { lotId, updates: [update] })).rejects.toThrow();
    }
    expect(mocks.rotate).not.toHaveBeenCalled();
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it('does not mix ordinary edits or caller-supplied suggestions with saved turns', async () => {
    const fields = { listPrice: 7 };
    for (const updates of [
      [{ ...update, fields }], [update, { cardId: uuid(5), expectedVersion, fields }],
      [{ ...update, uncertain: [note] }],
    ]) await expect(drafts.handler(ctx, { lotId, updates })).rejects.toThrow();
    expect(mocks.rotate).not.toHaveBeenCalled();
    expect(mocks.save).not.toHaveBeenCalled();
  });
});
