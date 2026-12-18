import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import {
  fetchEbayIdentity, getEbayCredentials, getValidEbayAccessToken,
  parseVerifyAddItemResponse, tradingCall,
} from '../../ebay';
import {
  awaitingFeedbackXml, BUYER_FEEDBACK_COMMENT, confirmedFeedbackId,
  FEEDBACK_MAX_PAGES, leaveBuyerFeedbackXml, parseAwaitingFeedback, type FeedbackLine,
} from '../../ebay-buyer-feedback';
import prisma from '../../prisma';
import { registerTool, type LotlisterTool } from '../registry';

const batchSize = 12;
const feedbackLine = z.object({
  orderLineId: z.string().regex(/^\d{1,19}-\d{1,19}$/), buyer: z.string(), title: z.string(),
}).strict();

async function gateway(accountId: string) {
  const credentials = await getEbayCredentials();
  const connection = await prisma.ebayConnection.findUnique({
    where: { userEmail: accountId }, select: { ebayUserId: true, ebayUsername: true },
  });
  if (!credentials || !connection) throw new Error('Connect the eBay seller account in LotLister first');
  const token = await getValidEbayAccessToken(accountId);
  const identity = await fetchEbayIdentity(token);
  if (!identity.userId || !identity.username
    || (connection.ebayUserId && connection.ebayUserId !== identity.userId)
    || (connection.ebayUsername && connection.ebayUsername.toLowerCase() !== identity.username.toLowerCase())) {
    throw new Error('LotLister could not verify the connected eBay seller identity; no feedback was posted by this call');
  }
  const seller = identity.username;
  const sellerKey = createHash('sha256').update(identity.userId).digest('hex');
  async function call(name: string, xml: string) {
    const response = await tradingCall(credentials!, token, name, xml, 10_000);
    const parsed = parseVerifyAddItemResponse(response.text);
    if (response.status !== 200 || !parsed.ok) throw new Error(`${name} not confirmed by eBay (HTTP ${response.status}): ${parsed.errors.join('; ').slice(0, 200)}`);
    return response.text;
  }
  return {
    seller, sellerKey,
    async awaiting() {
      const lines = new Map<string, FeedbackLine>();
      const conflicts = new Set<string>();
      let pages = 1;
      let excluded = 0;
      for (let p = 1; p <= pages; p++) {
        const result = parseAwaitingFeedback(await call('GetItemsAwaitingFeedback', awaitingFeedbackXml(p)), seller);
        if (p === 1) {
          pages = result.totalPages;
          if (pages > FEEDBACK_MAX_PAGES) throw new Error('The eBay feedback queue exceeded the safe preview limit');
        } else if (result.totalPages !== pages) {
          throw new Error('The eBay feedback queue changed during pagination. Make a fresh preview.');
        }
        excluded += result.excluded;
        for (const line of result.lines) {
          if (conflicts.has(line.orderLineId)) continue;
          const prior = lines.get(line.orderLineId);
          if (prior && prior.buyer !== line.buyer) {
            lines.delete(line.orderLineId);
            conflicts.add(line.orderLineId);
          } else lines.set(line.orderLineId, line);
        }
      }
      return { lines, excluded: excluded + conflicts.size };
    },
    async post(line: FeedbackLine) { return confirmedFeedbackId(await call('LeaveFeedback', leaveBuyerFeedbackXml(line))); },
  };
}

export const buyerFeedbackPreviewTool: LotlisterTool = {
  name: 'ebay_buyer_feedback_preview',
  description: 'Preview a one-time manual batch of Positive feedback for buyers on the connected eBay seller account. Includes only completed order lines eBay reports as awaiting seller feedback. No star ratings, no scheduling, no posting. Use the returned preview ID only when the seller explicitly asks to post.',
  effect: 'read',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  async handler(ctx, args) {
    z.object({}).strict().parse(args);
    const live = await gateway(ctx.accountId);
    const { lines, excluded } = await live.awaiting();
    const seen = lines.size ? await prisma.ebayBuyerFeedbackAttempt.findMany({
      where: { sellerKey: live.sellerKey, orderLineId: { in: [...lines.keys()] } },
      select: { orderLineId: true, status: true },
    }) : [];
    for (const row of seen) lines.delete(row.orderLineId);
    const remaining = [...lines.values()];
    const id = remaining.length ? `feedback_${randomBytes(16).toString('hex')}` : null;
    const expiresAt = new Date(Date.now() + 2 * 60 * 60 * 1000);
    // Prune expired snapshots opportunistically. No automation or timer.
    await prisma.ebayBuyerFeedbackPreview.deleteMany({ where: { userEmail: ctx.accountId, expiresAt: { lte: new Date() } } });
    if (id) await prisma.ebayBuyerFeedbackPreview.create({
      data: { id, userEmail: ctx.accountId, sellerKey: live.sellerKey, lines: remaining, expiresAt },
    });
    return { previewId: id, seller: live.seller, expiresAt: id ? expiresAt.toISOString() : null,
      eligible: remaining.length, excluded, previouslyAttempted: seen.length,
      uncertainPreviouslyAttempted: seen.filter(row => row.status !== 'posted').length,
      sample: remaining.slice(0, 5).map(({ orderLineId, title }) => ({ orderLineId, title })),
      comment: BUYER_FEEDBACK_COMMENT, rating: 'Positive' };
  },
};
registerTool(buyerFeedbackPreviewTool);

export const buyerFeedbackApplyTool: LotlisterTool = {
  name: 'ebay_buyer_feedback_apply',
  description: 'Post generic Positive feedback to the exact manually authorized eBay buyer-feedback preview. Only invoke when the seller explicitly asks to post. Use nextOffset with the same previewId for remaining slices of the same approved batch. Never automatically retry unverified attempts or run on a schedule. Does not leave star ratings or reply to received feedback.',
  effect: 'listing',
  openWorld: true,
  inputSchema: {
    type: 'object', additionalProperties: false, required: ['previewId', 'sellerApproved'],
    properties: {
      previewId: { type: 'string', pattern: '^feedback_[0-9a-f]{32}$' },
      sellerApproved: { type: 'boolean', const: true },
      offset: { type: 'integer', minimum: 0, maximum: 5000 },
    },
  },
  async handler(ctx, args) {
    const { previewId, offset } = z.object({
      previewId: z.string().regex(/^feedback_[0-9a-f]{32}$/), sellerApproved: z.literal(true),
      offset: z.number().int().min(0).max(5000).multipleOf(batchSize).default(0),
    }).strict().parse(args);
    const preview = await prisma.ebayBuyerFeedbackPreview.findFirst({
      where: { id: previewId, userEmail: ctx.accountId, expiresAt: { gt: new Date() } },
    });
    if (!preview) throw new Error('Feedback preview expired or does not belong to this account');
    const planned = z.array(feedbackLine).parse(preview.lines);
    if (offset >= planned.length) throw new Error('Invalid feedback preview offset');
    const live = await gateway(ctx.accountId);
    if (live.sellerKey !== preview.sellerKey) throw new Error('The connected eBay seller changed after preview');
    const { lines } = await live.awaiting();
    const next = planned.slice(offset, offset + batchSize);
    async function apply(line: FeedbackLine) {
      if (preview!.expiresAt <= new Date()) return { orderLineId: line.orderLineId, status: 'expired' };
      const key = { sellerKey: live.sellerKey, orderLineId: line.orderLineId };
      const prior = await prisma.ebayBuyerFeedbackAttempt.findUnique({ where: { sellerKey_orderLineId: key } });
      if (prior) return { orderLineId: line.orderLineId, status: prior.status === 'posted' ? 'already_posted' : 'held_for_review', feedbackId: prior.feedbackId };
      const current = lines.get(line.orderLineId);
      if (!current || current.buyer !== line.buyer) return { orderLineId: line.orderLineId, status: 'no_longer_eligible' };
      // Atomic cross-preview claim. An interrupted process intentionally leaves a permanent hold.
      const claim = await prisma.ebayBuyerFeedbackAttempt.createMany({ data: [{ ...key, status: 'posting' }], skipDuplicates: true });
      if (claim.count !== 1) return { orderLineId: line.orderLineId, status: 'held_for_review' };
      let feedbackId: string;
      try { feedbackId = await live.post(current); }
      catch (error) {
        await prisma.ebayBuyerFeedbackAttempt.update({ where: { sellerKey_orderLineId: key }, data: { status: 'unverified' } });
        return { orderLineId: line.orderLineId, status: 'unverified', reason: error instanceof Error ? error.message.slice(0, 300) : 'eBay did not confirm' };
      }
      await prisma.ebayBuyerFeedbackAttempt.update({ where: { sellerKey_orderLineId: key }, data: { status: 'posted', feedbackId } });
      return { orderLineId: line.orderLineId, status: 'posted', feedbackId };
    }
    const outcomes = [];
    for (let i = 0; i < next.length; i += 3) outcomes.push(...await Promise.all(next.slice(i, i + 3).map(apply)));
    return { previewId, seller: live.seller, offset, nextOffset: offset + batchSize < planned.length ? offset + batchSize : null, outcomes };
  },
};
registerTool(buyerFeedbackApplyTool);
