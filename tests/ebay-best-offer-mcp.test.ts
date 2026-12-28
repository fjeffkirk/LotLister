import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  listingPage: vi.fn(), tradingCall: vi.fn(), createMany: vi.fn(), findFirst: vi.fn(),
  findMany: vi.fn(), updateMany: vi.fn(), update: vi.fn(), groupBy: vi.fn(),
}));

vi.mock('../lib/prisma', () => ({
  default: {
    ebayConnection: { findUnique: async () => ({ ebayUsername: 'seller', ebayUserId: 'stable-seller-id' }) },
    ebayBestOfferPreviewLine: {
      createMany: m.createMany, findFirst: m.findFirst, findMany: m.findMany,
      updateMany: m.updateMany, update: m.update, groupBy: m.groupBy,
    },
  },
}));
vi.mock('../lib/ebay', async (importOriginal) => ({
  ...await importOriginal<typeof import('../lib/ebay')>(),
  getEbayCredentials: async () => ({ appId: 'test', devId: 'test', certId: 'test', ruName: 'test' }),
  getValidEbayAccessToken: async () => 'throwaway-test-token',
  tradingCall: m.tradingCall,
}));
vi.mock('../lib/ebay-price-live', () => ({ listActiveListingPage: m.listingPage }));

import '../lib/mcp/tools/ebay-best-offer';
import { findTool } from '../lib/mcp/registry';

const id = '123456789012';
const ctx = { accountId: 'seller@example.com', scopes: ['lotlister.read', 'lotlister.prices'] as ('lotlister.read' | 'lotlister.prices')[] };
const preview = findTool('ebay_best_offer_preview')!.handler;
const apply = findTool('ebay_best_offer_apply')!.handler;
const item = (price: string, minimum: string, seller = 'seller') => ({
  status: 200, text: `<GetItemResponse><Ack>Success</Ack><Item><ItemID>${id}</ItemID><Title>Example card</Title>
  <Seller><UserID>${seller}</UserID></Seller><ListingType>FixedPriceItem</ListingType><PrimaryCategory><CategoryID>261328</CategoryID></PrimaryCategory>
  <SellingStatus><ListingStatus>Active</ListingStatus><CurrentPrice currencyID="USD">${price}</CurrentPrice></SellingStatus>
  <BestOfferDetails><BestOfferEnabled>true</BestOfferEnabled></BestOfferDetails>
  <ListingDetails><MinimumBestOfferPrice currencyID="USD">${minimum}</MinimumBestOfferPrice></ListingDetails></Item></GetItemResponse>`,
});
const ok = { status: 200, text: '<ReviseFixedPriceItemResponse><Ack>Success</Ack></ReviseFixedPriceItemResponse>' };

beforeEach(() => {
  vi.resetAllMocks();
  m.listingPage.mockResolvedValue({ hasMore: true, cursor: '2', listings: [
    { itemId: id, title: 'Example card', price: 19.99, currency: 'USD', format: 'FixedPriceItem', variations: [] },
    { itemId: '2', title: 'At cutoff', price: 20, currency: 'USD', format: 'FixedPriceItem', variations: [] },
  ] });
  m.findFirst.mockResolvedValue({ expiresAt: new Date(Date.now() + 60000) });
  m.updateMany.mockResolvedValue({ count: 1 });
  m.groupBy.mockResolvedValue([]);
});

async function prepare() {
  m.tradingCall.mockResolvedValueOnce(item('19.99', '5.00'));
  const p = await preview(ctx, { action: 'minimum', underPrice: 20, minimum: 8 }) as { previewId: string; cursor: string; changes: unknown[] };
  expect(p).toMatchObject({ cursor: '2', changes: [{ listingId: id, price: 19.99, before: { autoDeclineMinimum: 5 }, after: { autoDeclineMinimum: 8 } }] });
  expect(m.tradingCall.mock.calls.map(call => call[2])).toEqual(['GetItem']);
  m.findMany.mockResolvedValue(m.createMany.mock.calls[0][0].data.map((row: object) => ({ ...row, id: 'line' })));
  return p.previewId;
}

describe('LotLister live offer MCP workflow', () => {
  it('previews then requires approval and verifies a narrow request with GetItem', async () => {
    const previewId = await prepare();
    await expect(apply(ctx, { previewId, sellerApproved: false })).rejects.toThrow();
    m.tradingCall.mockResolvedValueOnce(item('19.99', '5.00')).mockResolvedValueOnce(ok).mockResolvedValueOnce(item('19.99', '8.00'));
    const result = await apply(ctx, { previewId, sellerApproved: true });
    expect(result).toMatchObject({ outcomes: [{ listingId: id, status: 'verified' }] });
    expect(m.findMany.mock.calls[0][0].where).toMatchObject({ previewId, userEmail: ctx.accountId });
    const revise = m.tradingCall.mock.calls.find(call => call[2] === 'ReviseFixedPriceItem');
    expect(revise?.[3]).toContain('<MinimumBestOfferPrice currencyID="USD">8.00</MinimumBestOfferPrice>');
    expect(revise?.[3]).not.toMatch(/StartPrice|Shipping|Quantity|BestOfferAutoAcceptPrice/);
  });
  it('skips a valid price that changed since review without sending a write', async () => {
    const previewId = await prepare();
    m.tradingCall.mockResolvedValueOnce(item('18.99', '5.00'));
    expect(await apply(ctx, { previewId, sellerApproved: true })).toMatchObject({ outcomes: [{ status: 'skipped', reason: expect.stringMatching(/changed since preview/) }] });
    expect(m.tradingCall.mock.calls.map(call => call[2])).toEqual(['GetItem', 'GetItem']);
  });
  it('applies a single ratio rule to both sides of the cutoff without touching products', async () => {
    const example = { title: 'Example', currency: 'USD', format: 'FixedPriceItem', variations: [] };
    const atCutoff = '267000000020';
    const product = '267000000021';
    m.listingPage.mockResolvedValue({ hasMore: false, cursor: null, listings: [
      { ...example, itemId: id, price: 19.99 },
      { ...example, itemId: atCutoff, price: 20 },
      { ...example, itemId: product, price: 23.99 },
    ] });
    m.tradingCall.mockResolvedValueOnce(item('19.99', '5.00'))
      .mockResolvedValueOnce({ status: 200, text: item('20.00', '5.00').text.replace(id, atCutoff) })
      .mockResolvedValueOnce({ status: 200, text: item('23.99', '5.00').text.replace(id, product).replace('261328', '183051') });
    const p = await preview(ctx, { action: 'cardPolicy', underPrice: 20, percentBelowPrice: 20 });
    expect(p).toMatchObject({ changes: [
      { listingId: id, after: { bestOfferEnabled: false } },
      { listingId: atCutoff, after: { bestOfferEnabled: true, autoDeclineMinimum: 16 } },
    ], exclusions: [{ listingId: product, reason: expect.stringMatching(/category/) }] });
    expect(m.createMany.mock.calls[0][0].data).toHaveLength(2);
    expect(m.tradingCall.mock.calls.every(call => call[2] === 'GetItem')).toBe(true);
  });
  it('does not expose or edit a listing owned by another seller', async () => {
    m.tradingCall.mockResolvedValueOnce(item('19.99', '5.00', 'another-seller'));
    expect(await preview(ctx, { action: 'disable', underPrice: 20 })).toMatchObject({ previewId: null, changes: [], exclusions: [{ reason: expect.stringMatching(/does not belong/) }] });
    expect(m.createMany).not.toHaveBeenCalled();
  });
});
