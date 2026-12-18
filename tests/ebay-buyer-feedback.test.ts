import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { McpContext } from '../lib/mcp/registry';

const m = vi.hoisted(() => ({ call: vi.fn(), identity: vi.fn(), save: vi.fn(), lookup: vi.fn(), claim: vi.fn(), update: vi.fn(), attempts: new Map<string, string>() }));
vi.mock('../lib/prisma', () => ({
  default: {
    ebayConnection: { findUnique: async () => ({ ebayUserId: 'stable', ebayUsername: 'seller' }) },
    ebayBuyerFeedbackPreview: { create: m.save, findFirst: m.lookup, deleteMany: vi.fn() },
    ebayBuyerFeedbackAttempt: {
      findMany: async () => [], createMany: m.claim, update: m.update,
      findUnique: async ({ where }: { where: { sellerKey_orderLineId: { orderLineId: string } } }) => {
        const status = m.attempts.get(where.sellerKey_orderLineId.orderLineId);
        return status ? { status, feedbackId: null } : null;
      },
    },
  },
}));
vi.mock('../lib/ebay', async (original) => ({
  ...await original<typeof import('../lib/ebay')>(), fetchEbayIdentity: m.identity, tradingCall: m.call,
  getEbayCredentials: async () => ({}), getValidEbayAccessToken: async () => 'test-token',
}));
import { dispatchMcp } from '../lib/mcp/protocol';
import { BUYER_FEEDBACK_COMMENT, feedbackTransactionEligibility, parseAwaitingFeedback, purchaseFeedbackXml } from '../lib/ebay-buyer-feedback';

const ctx: McpContext & { clientId: string } = { accountId: 'stable', scopes: ['lotlister.read', 'lotlister.listings'], clientId: 'test' };
const entry = (id: string, buyer = 'buyer') => `<Transaction><Buyer><UserID>${buyer}</UserID></Buyer><Item><ItemID>${id}</ItemID><Title>Card &amp; case</Title></Item><TransactionID>0</TransactionID><OrderLineItemID>${id}-0</OrderLineItemID></Transaction>`;
const purchased = '<Transaction><Item><Seller><UserID>some-seller</UserID></Seller><ItemID>901</ItemID></Item><TransactionID>7</TransactionID><OrderLineItemID>901-7</OrderLineItemID></Transaction>';
const feed = (rows: string, pages = 1) => `<GetItemsAwaitingFeedbackResponse><Ack>Success</Ack><ItemsAwaitingFeedback><TransactionArray>${rows}</TransactionArray><PaginationResult><TotalNumberOfPages>${pages}</TotalNumberOfPages></PaginationResult></ItemsAwaitingFeedback></GetItemsAwaitingFeedbackResponse>`;
const transaction = (id: string, created = new Date(Date.now() - 3600000).toISOString()) => `<GetItemTransactionsResponse><Ack>Success</Ack><Item><ItemID>${id}</ItemID><Seller><UserID>seller</UserID></Seller></Item><TransactionArray><Transaction><Buyer><UserID>buyer</UserID></Buyer><CreatedDate>${created}</CreatedDate><PaidTime>${created}</PaidTime><Status><CompleteStatus>Complete</CompleteStatus></Status><TransactionID>0</TransactionID><OrderLineItemID>${id}-0</OrderLineItemID></Transaction></TransactionArray></GetItemTransactionsResponse>`;
const noEarlier = '<GetFeedbackResponse><Ack>Success</Ack></GetFeedbackResponse>';
const completeSaleAck = '<CompleteSaleResponse><Ack>Success</Ack></CompleteSaleResponse>';
const receipt = `<GetFeedbackResponse><Ack>Success</Ack><FeedbackDetailArray><FeedbackDetail><Role>Buyer</Role>
  <OrderLineItemID>123-0</OrderLineItemID><CommentingUser>seller</CommentingUser><CommentType>Positive</CommentType>
  <FeedbackID>845</FeedbackID><CommentText>${BUYER_FEEDBACK_COMMENT}</CommentText></FeedbackDetail></FeedbackDetailArray></GetFeedbackResponse>`;
const response = (text: string) => ({ status: 200, text });

async function call(name: string, args: Record<string, unknown>, scopes = ctx.scopes) {
  const reply = await dispatchMcp({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, { ...ctx, scopes });
  const result = reply.body?.result as { isError?: boolean; content: { text: string }[] };
  return result.isError ? { error: result.content[0].text } : JSON.parse(result.content[0].text);
}
const preview = () => call('ebay_buyer_feedback_preview', {});
const apply = (previewId: string, sellerApproved = true) => call('ebay_buyer_feedback_apply', { previewId, sellerApproved });

beforeEach(() => {
  vi.resetAllMocks(); m.attempts.clear();
  m.identity.mockResolvedValue({ userId: 'stable', username: 'seller' });
  m.claim.mockImplementation(async ({ data }) => {
    if (m.attempts.has(data[0].orderLineId)) return { count: 0 };
    m.attempts.set(data[0].orderLineId, 'posting');
    return { count: 1 };
  });
  m.update.mockImplementation(async ({ where, data }) => m.attempts.set(where.sellerKey_orderLineId.orderLineId, data.status));
  m.save.mockImplementation(async ({ data }) => m.lookup.mockResolvedValue(data));
});

describe('manual eBay seller-to-buyer feedback MCP', () => {
  it('parses seller rows from eBay and skips purchases, malformed keys and masked buyers', () => {
    expect(parseAwaitingFeedback(feed(entry('123') + purchased + entry('124', 'b*er') + entry('125', 'seller') + entry('126').replace('</Transaction>', '<FeedbackLeft><CommentType>Positive</CommentType></FeedbackLeft></Transaction>')), 'seller'))
      .toEqual({ totalPages: 1, lines: [{ orderLineId: '123-0', buyer: 'buyer', title: 'Card & case' }], alreadyLeft: [{ orderLineId: '126-0', buyer: 'buyer', title: 'Card & case' }], excluded: 3 });
    expect(parseAwaitingFeedback(feed('', 0), 'seller').totalPages).toBe(0);
    expect(() => parseAwaitingFeedback('<GetItemsAwaitingFeedbackResponse />', 'seller')).toThrow();
  });

  it('previews all pages, asks for explicit approval, and acknowledges each exact positive write', async () => {
    m.call.mockResolvedValueOnce(response(feed(entry('123') + purchased, 2))).mockResolvedValueOnce(response(feed(entry('124'), 2)));
    const batch = await preview();
    expect(batch).toMatchObject({ eligible: 2, excluded: 1, seller: 'seller', rating: 'Positive', comment: BUYER_FEEDBACK_COMMENT });
    expect(m.call.mock.calls.every((c) => c[2] === 'GetItemsAwaitingFeedback')).toBe(true);
    expect(await apply(batch.previewId, false)).toHaveProperty('error');
    expect(await call('ebay_buyer_feedback_apply', { previewId: batch.previewId, sellerApproved: true }, ['lotlister.read'])).toHaveProperty('error');
    m.call.mockResolvedValueOnce(response(feed(entry('123') + entry('124', 'different-buyer')))).mockResolvedValueOnce(response(transaction('123'))).mockResolvedValueOnce(response(noEarlier)).mockResolvedValueOnce(response(completeSaleAck)).mockResolvedValueOnce(response(receipt));
    expect(await apply(batch.previewId)).toMatchObject({ nextOffset: null, outcomes: [
      { orderLineId: '123-0', status: 'posted', feedbackId: '845' },
      { orderLineId: '124-0', status: 'no_longer_eligible' },
    ] });
    expect(m.lookup.mock.calls[0][0].where).toMatchObject({ userEmail: 'stable', id: batch.previewId });
    const [, , , lookupXml] = m.call.mock.calls.find((c) => c[2] === 'GetItemTransactions')!;
    expect(lookupXml).toContain('<ItemID>123</ItemID><TransactionID>0</TransactionID>');
    expect(lookupXml).not.toContain('<OrderLineItemID>');
    const [, , , xml] = m.call.mock.calls.find((c) => c[2] === 'CompleteSale')!;
    expect(xml).toContain('<TargetUser>buyer</TargetUser>');
    expect(xml).toContain('<ItemID>123</ItemID>');
    expect(xml).toContain('<TransactionID>0</TransactionID>');
    expect(xml).not.toContain('<OrderLineItemID>');
    expect(xml).toContain('<CommentType>Positive</CommentType>');
    expect(xml).toContain('<FeedbackInfo>');
    expect(xml).not.toMatch(/<(?:Paid|Shipped|Shipment|OrderID|ItemRating|Stars)[>\s]/);
    expect(m.call.mock.calls.find((c) => c[2] === 'GetFeedback')?.[3]).toContain('<ItemID>123</ItemID><TransactionID>0</TransactionID>');
  });

  it('does not retry an ambiguous write, even with overlapping manual requests', async () => {
    m.call.mockResolvedValue(response(feed(entry('123'))));
    const batch = await preview();
    m.call.mockImplementation(async (_credentials, _token, name) => {
      if (name === 'CompleteSale') throw new Error('network timeout after request');
      if (name === 'GetItemTransactions') return response(transaction('123'));
      if (name === 'GetFeedback') return response(noEarlier);
      return response(feed(entry('123')));
    });
    const both = await Promise.all([apply(batch.previewId), apply(batch.previewId)]);
    expect(both.map((x) => x.outcomes[0].status).sort()).toEqual(['held_for_review', 'unverified']);
    expect((await apply(batch.previewId)).outcomes[0].status).toBe('held_for_review');
    expect(m.call.mock.calls.filter((c) => c[2] === 'CompleteSale')).toHaveLength(1);
  });

  it('excludes expired orders and stops after the first rejection without attempting later lines', async () => {
    const pending = feed(entry('123') + entry('124') + entry('125'));
    m.call.mockResolvedValueOnce(response(pending));
    const batch = await preview();
    m.call.mockResolvedValueOnce(response(pending))
      .mockResolvedValueOnce(response(transaction('123', '2025-01-01T00:00:00Z')))
      .mockResolvedValueOnce(response(transaction('124')))
      .mockResolvedValueOnce(response(noEarlier))
      .mockResolvedValueOnce(response('<CompleteSaleResponse><Ack>Failure</Ack><Errors><ErrorCode>55</ErrorCode><LongMessage>Feedback was not left</LongMessage></Errors></CompleteSaleResponse>'));
    expect(await apply(batch.previewId)).toMatchObject({ stopped: true, nextOffset: null, outcomes: [
      { orderLineId: '123-0', status: 'no_longer_eligible', reason: expect.stringContaining('60-day') },
      { orderLineId: '124-0', status: 'unverified' },
    ] });
    expect(m.call.mock.calls.filter(c => c[2] === 'CompleteSale')).toHaveLength(1);
    expect(m.claim.mock.calls[0][0].data[0].orderLineId).toBe('124-0');
  });

  it('does not count CompleteSale acknowledgement without matching feedback readback', async () => {
    m.call.mockResolvedValueOnce(response(feed(entry('123'))));
    const batch = await preview();
    m.call.mockResolvedValueOnce(response(feed(entry('123')))).mockResolvedValueOnce(response(transaction('123')))
      .mockResolvedValueOnce(response(noEarlier)).mockResolvedValueOnce(response(completeSaleAck))
      .mockResolvedValueOnce(response(receipt.replace('<CommentingUser>seller</CommentingUser>', '<CommentingUser>someone-else</CommentingUser>')));
    expect(await apply(batch.previewId)).toMatchObject({ stopped: true, outcomes: [{ status: 'unverified' }] });
    expect(m.call.mock.calls.filter(c => c[2] === 'CompleteSale')).toHaveLength(1);
  });

  it('skips an eBay duplicate response and continues the authorized batch', async () => {
    const pending = feed(entry('123') + entry('124'));
    m.call.mockResolvedValueOnce(response(pending));
    const batch = await preview();
    m.call.mockResolvedValueOnce(response(pending)).mockResolvedValueOnce(response(transaction('123')))
      .mockResolvedValueOnce(response(noEarlier))
      .mockResolvedValueOnce(response('<CompleteSaleResponse><Ack>Failure</Ack><Errors><ErrorCode>834</ErrorCode></Errors></CompleteSaleResponse>'))
      .mockResolvedValueOnce(response(transaction('124')))
      .mockResolvedValueOnce(response(receipt.replace('123-0', '124-0')));
    expect(await apply(batch.previewId)).toMatchObject({ stopped: false, outcomes: [
      { status: 'already_on_ebay' }, { status: 'already_on_ebay', feedbackId: '845' },
    ] });
    expect(m.call.mock.calls.filter(c => c[2] === 'CompleteSale')).toHaveLength(1);
    expect(m.attempts.get('123-0')).toBe('already_on_ebay');
  });

  it('refuses an unverified seller before fetching eBay order lines', async () => {
    m.identity.mockResolvedValueOnce({ userId: 'different', username: 'seller' });
    expect(await preview()).toHaveProperty('error');
    expect(m.call).not.toHaveBeenCalled();
  });
});

describe('feedback on purchases from sellers', () => {
  const purchased = '<Transaction><Item><Seller><UserID>shop</UserID></Seller><Title>My purchase</Title><ItemID>321</ItemID></Item><TransactionID>4</TransactionID><OrderLineItemID>321-4</OrderLineItemID></Transaction>';
  const line = { orderLineId: '321-4', buyer: 'shop', title: 'My purchase' };
  it('selects only purchases and does not confuse my seller orders with purchases', async () => {
    m.call.mockResolvedValueOnce(response(feed(purchased + entry('123'))));
    expect(await call('ebay_purchase_feedback_preview', {})).toMatchObject({
      previewId: expect.stringMatching(/^purchase_feedback_/), direction: 'buyer_to_seller', eligible: 1, detailedRating: 5,
    });
  });
  it('requires exact seller, authenticated buyer, paid status and delivery for purchases', () => {
    const date = new Date(Date.now() - 3600000).toISOString();
    const response = `<GetItemTransactionsResponse><Item><ItemID>321</ItemID><Seller><UserID>shop</UserID></Seller></Item>
      <TransactionArray><Transaction><Buyer><UserID>stable</UserID></Buyer><OrderLineItemID>321-4</OrderLineItemID>
      <TransactionID>4</TransactionID><CreatedDate>${date}</CreatedDate><PaidTime>${date}</PaidTime><Status><CompleteStatus>Complete</CompleteStatus></Status>
      <ShippingPackageInfo><ActualDeliveryTime>${date}</ActualDeliveryTime></ShippingPackageInfo></Transaction></TransactionArray></GetItemTransactionsResponse>`;
    const flags = { shipping: false };
    expect(feedbackTransactionEligibility(response, line, 'seller', Date.now(), 'stable', flags)).toBeNull();
    expect(flags.shipping).toBe(true);
    expect(feedbackTransactionEligibility(response.replace('ActualDeliveryTime', 'Date').replace('/ActualDeliveryTime', '/Date'), line, 'seller', Date.now(), 'stable', flags)).toMatch(/delivery/);
    expect(() => feedbackTransactionEligibility(response.replace('shop', 'not-the-seller'), line, 'seller', Date.now(), 'stable', flags)).toThrow();
    const xml = purchaseFeedbackXml(line, true);
    expect(xml).toContain('<TargetUser>shop</TargetUser>');
    expect(xml.match(/<Rating>5<\/Rating>/g)).toHaveLength(4);
    expect(xml).not.toContain('ItemArrivedWithinEDD');
  });
});
