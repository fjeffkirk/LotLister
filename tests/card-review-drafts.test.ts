import { describe, expect, it } from 'vitest';
import type { CardImage, CardItem } from '@prisma/client';
import { approvalIds, matchesFilter, reviewRows, searchRows } from '../lib/draft-review';
import { changedColumns, parseDraftPatch } from '../lib/card-drafts';
import { createPhotoToken, orderCardPhotos, photoSource, readPhotoToken } from '../lib/card-photos';
import { isCardComplete, isReadyForSoldComps, missingFieldLabels, REVIEW_LABEL } from '../lib/card-completeness';
import { GRADED_CONDITION_TYPE, RAW_CONDITION_TYPE } from '../lib/card-fields';
import { isCardReadyToList } from '../lib/ebay';
import { updateCardItemSchema } from '../lib/validation';
import { dispatchMcp } from '../lib/mcp/protocol';
import { registerTool } from '../lib/mcp/registry';
import { McpToolResult } from '../lib/mcp/results';
import { CARD_PHOTOS_WIDGET_URI, cardPhotosWidgetHtml } from '../lib/mcp/widgets/card-photos';

function card(overrides: Partial<CardItem> = {}): CardItem & { images: CardImage[] } {
  return {
    id: 'card-1',
    lotId: 'lot-1',
    title: '2023 Topps Chrome #1 Shohei Ohtani',
    status: 'Draft',
    listings: null,
    salePrice: 12,
    listingType: null,
    category: 'Baseball',
    quantity: 1,
    ebayCategoryId: null,
    itemSpecifics: null,
    suggestedPrice: null,
    priceComps: null,
    reviewNotes: null,
    conditionNotes: null,
    year: 2023,
    brand: 'Topps',
    setName: 'Chrome',
    name: 'Shohei Ohtani',
    cardNumber: '1',
    subsetParallel: 'Base',
    attributes: null,
    team: 'Angels',
    variation: null,
    graded: false,
    grader: null,
    grade: null,
    conditionType: RAW_CONDITION_TYPE,
    condition: 'Near mint or better: Comparable to a fresh pack',
    certNo: null,
    description: 'Front and back shown.',
    psaImport: false,
    ebayItemId: null,
    ebayListedAt: null,
    etsyListingId: null,
    etsyListedAt: null,
    needsReview: false,
    sortOrder: 0,
    createdAt: new Date(),
    updatedAt: new Date(),
    images: [{ id: 'img', cardItemId: 'card-1', originalPath: 'uploads/lot-1/a.jpg', thumbPath: 'uploads/lot-1/thumbs/a.jpg', filename: 'a.jpg', sortOrder: 0 }],
    ...overrides,
  };
}

describe('draft patches reuse the website validation', () => {
  it('maps draft names to card columns and keeps omitted fields out', () => {
    const { data, errors } = parseDraftPatch({ player: '  Shohei Ohtani ', set: 'Chrome', year: '2023', cardNumber: 'US1', suggestedPrice: '$12.50', listPrice: '$14.00' });
    expect(errors).toEqual([]);
    expect(data).toEqual({ name: 'Shohei Ohtani', setName: 'Chrome', year: 2023, cardNumber: 'US1', suggestedPrice: 12.5, salePrice: 14 });
  });

  it('matches graded details to the grid options', () => {
    const { data, errors } = parseDraftPatch({ graded: true, grader: 'PSA', grade: 'PSA 9.5', certNumber: '12345678' });
    expect(errors).toEqual([]);
    expect(data).toMatchObject({ conditionType: GRADED_CONDITION_TYPE, graded: true, grader: 'Professional Sports Authenticator (PSA)', grade: '9.5', certNo: '12345678' });
  });

  it('lets condition be cleared instead of guessed, and nulls clear text fields', () => {
    expect(parseDraftPatch({ condition: null, parallel: null }).data).toEqual({ condition: '', subsetParallel: null });
  });

  it('rejects values the website would reject', () => {
    const { errors } = parseDraftPatch({
      grade: '11',
      condition: 'Pristine',
      year: 'about 1990',
      suggestedPrice: 'cheap',
      title: 'x'.repeat(81),
      sortOrder: 3,
      salePrice: 5,
    });
    expect(errors).toHaveLength(7);
    expect(errors.join(' ')).toMatch(/sortOrder cannot be edited/);
    expect(errors.join(' ')).toMatch(/salePrice cannot be edited/);
  });

  it('reports only the columns that really change', () => {
    expect(changedColumns({ name: 'A', year: 2023 }, { name: 'A', year: 2024 })).toEqual(['year']);
    expect(changedColumns({ subsetParallel: null }, { subsetParallel: null })).toEqual([]);
  });

  it('only lets the website approve, never re-flag, a card', () => {
    expect(updateCardItemSchema.safeParse({ needsReview: false }).success).toBe(true);
    expect(updateCardItemSchema.safeParse({ needsReview: true }).success).toBe(false);
  });
});

describe('inline draft review', () => {
  const drafts = [
    card({ id: 'clear', needsReview: true, suggestedPrice: 12 }),
    card({ id: 'warning', needsReview: true, reviewNotes: JSON.stringify({ uncertain: [{ field: 'parallel', reason: 'Check silver foil' }] }) }),
    card({ id: 'blocked', needsReview: true, condition: '', suggestedPrice: 12 }),
    card({ id: 'approved' }),
    card({ id: 'listed', needsReview: true, ebayItemId: '123' }),
    card({ id: 'etsy', needsReview: true, etsyListingId: '456' }),
  ];
  const rows = reviewRows(drafts, 'BuyItNow');

  it('keeps original lot numbers and searches both card identity and reasons', () => {
    expect(searchRows(rows, '#2').map((row) => row.card.id)).toEqual(['warning']);
    expect(searchRows(rows, 'Foil topps').map((row) => row.number)).toEqual([2]);
    expect(searchRows(rows, '#1').length).toBe(1);
    expect(searchRows(rows, '#99')).toEqual([]);
  });

  it('distinguishes optional checks from blocking issues without repeating missing fields', () => {
    expect(rows.filter((row) => matchesFilter(row, 'clear')).map((row) => row.number)).toEqual([1]);
    expect(rows.filter((row) => matchesFilter(row, 'flagged')).map((row) => row.number)).toEqual([2, 3]);
    expect(rows.filter((row) => matchesFilter(row, 'blocked')).map((row) => row.number)).toEqual([3]);
    expect(rows[2].issues).toHaveLength(1);
    expect(rows[2].issues[0].field).toBe('condition');
  });

  it('only approves selected visible eligible drafts, even with stale selections', () => {
    const stale = new Set(drafts.map((item) => item.id));
    expect(approvalIds(rows, stale)).toEqual(['clear', 'warning']);
    expect(approvalIds(searchRows(rows, '#2'), stale)).toEqual(['warning']);
    expect(approvalIds(rows, new Set())).toEqual([]);
    expect(approvalIds(reviewRows([{ ...drafts[0], salePrice: null }], 'BuyItNow'), stale)).toEqual([]);
  });
});

describe('review gate', () => {
  it('keeps a complete ChatGPT-filled card out of every listing path until approved', () => {
    const filled = card({ needsReview: true });
    expect(isCardComplete(card())).toBe(true);
    expect(isCardComplete(filled)).toBe(false);
    expect(missingFieldLabels(filled)).toEqual([REVIEW_LABEL]);
    expect(isCardReadyToList(filled)).toBe(false);
    expect(isCardReadyToList(card())).toBe(true);
    expect(isReadyForSoldComps(filled)).toBe(true);
  });
});

describe('card photos', () => {
  it('uses the website order and flags missing or uncertain sides', () => {
    const one = orderCardPhotos([{ id: 'a', originalPath: 'x', sortOrder: 0 }]);
    expect(one.photos).toEqual([{ photoId: 'a', order: 1, side: 'front' }]);
    expect(one.flags[0]).toMatch(/back is missing/);
    const tied = orderCardPhotos([
      { id: 'b', originalPath: 'x', sortOrder: 1 },
      { id: 'a', originalPath: 'x', sortOrder: 1 },
      { id: 'c', originalPath: 'x', sortOrder: 2 },
    ]);
    expect(tied.photos.map((photo) => [photo.photoId, photo.side])).toEqual([['a', 'front'], ['b', 'back'], ['c', 'extra']]);
    expect(tied.flags.join(' ')).toMatch(/uncertain/);
    expect(tied.flags.join(' ')).toMatch(/no recorded side/);
    expect(orderCardPhotos([]).flags[0]).toMatch(/both missing/);
  });

  it('only reads photos stored in the card’s own lot', () => {
    expect(photoSource('uploads/lot-1/a.jpg', 'lot-1')).toEqual({ kind: 'local', path: 'uploads/lot-1/a.jpg' });
    expect(photoSource('uploads/lot-2/a.jpg', 'lot-1')).toBeNull();
    expect(photoSource('uploads/lot-1/../lot-2/a.jpg', 'lot-1')).toBeNull();
    expect(photoSource('https://cdn.psacard.com/slab.jpg', 'lot-1')).toEqual({ kind: 'remote', url: 'https://cdn.psacard.com/slab.jpg' });
    expect(photoSource('http://example.com/a.jpg', 'lot-1')).toBeNull();
  });

  it('signs short-lived photo links bound to one account', () => {
    const { token } = createPhotoToken({ photoId: 'p1', accountId: 'seller-a', detail: 'high' }, 'secret', 1_000);
    expect(readPhotoToken(token, 'secret', 1_000)).toEqual({ photoId: 'p1', accountId: 'seller-a', detail: 'high' });
    expect(readPhotoToken(token, 'secret', 1_000 + 601)).toBeNull();
    expect(readPhotoToken(token, 'other-secret', 1_000)).toBeNull();
    const [body, signature] = token.split('.');
    const forged = Buffer.from(JSON.stringify({ p: 'p1', a: 'seller-b', e: 9_999_999_999, d: 'high' })).toString('base64url');
    expect(readPhotoToken(`${forged}.${signature}`, 'secret', 1_000)).toBeNull();
    expect(readPhotoToken(`${body}.${signature}.x`, 'secret', 1_000)).toBeNull();
  });
});

describe('MCP results with images', () => {
  const session = { accountId: 'seller', scopes: ['lotlister.read' as const], clientId: 'chatgpt' };

  it('sends image content blocks as-is instead of JSON text', async () => {
    registerTool({
      name: 'test_image_result',
      description: 'test',
      effect: 'read',
      inputSchema: { type: 'object' },
      handler: async () => new McpToolResult({
        content: [{ type: 'text', text: 'Front' }, { type: 'image', data: 'AAAA', mimeType: 'image/jpeg' }],
        structuredContent: { photos: 1 },
        _meta: { hidden: true },
      }),
    });
    const called = await dispatchMcp({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'test_image_result', arguments: {} } }, session);
    expect(called.body?.result).toEqual({
      content: [{ type: 'text', text: 'Front' }, { type: 'image', data: 'AAAA', mimeType: 'image/jpeg' }],
      structuredContent: { photos: 1 },
      _meta: { hidden: true },
      isError: false,
    });
  });

  it('lists the photo tool with its widget and serves the widget with this server as its only allowed domain', async () => {
    const listed = await dispatchMcp({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, session);
    const tools = (listed.body?.result as { tools: { name: string; _meta?: Record<string, unknown> }[] }).tools;
    const photos = tools.find((tool) => tool.name === 'cards_images_get');
    expect(photos?._meta).toMatchObject({ ui: { resourceUri: CARD_PHOTOS_WIDGET_URI }, 'openai/outputTemplate': CARD_PHOTOS_WIDGET_URI });
    expect(tools.map((tool) => tool.name)).toContain('lots_get');
    expect(tools.map((tool) => tool.name)).not.toContain('cards_drafts_update');

    const read = await dispatchMcp(
      { jsonrpc: '2.0', id: 3, method: 'resources/read', params: { uri: CARD_PHOTOS_WIDGET_URI } },
      session,
      { origin: 'https://lotlister.onrender.com' }
    );
    const contents = (read.body?.result as { contents: { mimeType: string; text: string; _meta: Record<string, unknown> }[] }).contents[0];
    expect(contents.mimeType).toBe('text/html;profile=mcp-app');
    expect(contents._meta).toMatchObject({
      ui: { csp: { connectDomains: ['https://lotlister.onrender.com'], resourceDomains: ['https://lotlister.onrender.com'] } },
      'openai/widgetCSP': { connect_domains: ['https://lotlister.onrender.com'] },
    });
    expect(contents.text).toContain('uploadFile');
    expect(contents.text).toContain('imageIds');
    expect(cardPhotosWidgetHtml().match(/<\/script/gi)).toHaveLength(1);
  });

  it('shows the draft writer only with the drafts scope', async () => {
    const listed = await dispatchMcp({ jsonrpc: '2.0', id: 4, method: 'tools/list' }, { ...session, scopes: ['lotlister.drafts'] });
    const names = (listed.body?.result as { tools: { name: string }[] }).tools.map((tool) => tool.name);
    expect(names).toContain('cards_drafts_update');
    expect(names).not.toContain('cards_images_get');
  });
});
