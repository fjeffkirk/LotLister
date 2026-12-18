import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import {
  fetchEbayIdentity, getEbayCredentials, getValidEbayAccessToken,
  parseVerifyAddItemResponse, tradingCall,
} from '../../ebay';
import {
  awaitingFeedbackXml, BUYER_FEEDBACK_COMMENT, buyerFeedbackReadback, completeSaleFeedbackXml, feedbackReadbackXml,
  FEEDBACK_MAX_PAGES, feedbackTransactionEligibility, feedbackTransactionXml, parseAwaitingFeedback, tag, type FeedbackLine,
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
    if (name === 'CompleteSale' && response.status === 200 && tag(response.text, 'Ack') === 'Failure'
      && /<CompleteSaleResponse(?:\s|>)/.test(response.text)
      && [...response.text.matchAll(/<Errors(?:\s[^>]*)?>([\s\S]*?)<\/Errors>/g)]
        .some(([, entry]) => tag(entry, 'ErrorCode') === '834')) return null;
    if (response.status !== 200 || !parsed.ok) throw new Error(`${name} not confirmed by eBay (HTTP ${response.status}): ${parsed.errors.join('; ').slice(0, 200)}`);
    return response.text;
  }
  return {
    seller, sellerKey,
    async awaiting() {
      const lines = new Map<string, FeedbackLine>();
      const conflicts = new Set<string>();
      const alreadyLeft = new Map<string, FeedbackLine>();
      let pages = 1;
      let excluded = 0;
      for (let p = 1; p <= pages; p++) {
        const result = parseAwaitingFeedback((await call('GetItemsAwaitingFeedback', awaitingFeedbackXml(p)))!, seller);
        if (p === 1) {
          pages = result.totalPages;
          if (pages > FEEDBACK_MAX_PAGES) throw new Error('The eBay feedback queue exceeded the safe preview limit');
        } else if (result.totalPages !== pages) {
          throw new Error('The eBay feedback queue changed during pagination. Make a fresh preview.');
        }
        excluded += result.excluded;
        for (const line of result.alreadyLeft) alreadyLeft.set(line.orderLineId, line);
        for (const line of result.lines) {
          if (conflicts.has(line.orderLineId)) continue;
          const prior = lines.get(line.orderLineId);
          if (prior && prior.buyer !== line.buyer) {
            lines.delete(line.orderLineId);
            conflicts.add(line.orderLineId);
          } else lines.set(line.orderLineId, line);
        }
      }
      for (const id of alreadyLeft.keys()) lines.delete(id);
      return { lines, alreadyLeft, excluded: excluded + conflicts.size };
    },
    async verifyTransaction(line: FeedbackLine) {
      const xml = await call('GetItemTransactions', feedbackTransactionXml(line.orderLineId));
      return feedbackTransactionEligibility(xml!, line, seller, Date.now(), identity.userId!);
    },
    async readback(orderLineId: string) {
      return buyerFeedbackReadback((await call('GetFeedback', feedbackReadbackXml(orderLineId)))!, orderLineId, [seller, identity.userId!]);
    },
    async post(line: FeedbackLine) {
      const result = await call('CompleteSale', completeSaleFeedbackXml(line));
      if (result === null) return null; // eBay explicitly says feedback already exists.
      if (!/<CompleteSaleResponse(?:\s|>)/.test(result)) throw new Error('Unexpected eBay feedback response');
      const verified = await this.readback(line.orderLineId);
      if (verified?.matchesComment) return verified.feedbackId;
      throw new Error('eBay acknowledged CompleteSale but did not return a matching feedback record');
    },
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
    const { lines, alreadyLeft, excluded } = await live.awaiting();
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
      eligible: remaining.length, excluded, alreadyOnEbay: alreadyLeft.size, previouslyAttempted: seen.length,
      uncertainPreviouslyAttempted: seen.filter(row => ['posting', 'unverified'].includes(row.status)).length,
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
    const { lines, alreadyLeft } = await live.awaiting();
    const next = planned.slice(offset, offset + batchSize);
    async function apply(line: FeedbackLine) {
      if (preview!.expiresAt <= new Date()) return { orderLineId: line.orderLineId, status: 'expired' };
      const key = { sellerKey: live.sellerKey, orderLineId: line.orderLineId };
      const prior = await prisma.ebayBuyerFeedbackAttempt.findUnique({ where: { sellerKey_orderLineId: key } });
      if (prior) return { orderLineId: line.orderLineId, status: prior.status === 'posted' ? 'already_posted' : prior.status === 'already_on_ebay' ? 'already_on_ebay' : 'held_for_review', feedbackId: prior.feedbackId };
      if (alreadyLeft.get(line.orderLineId)?.buyer === line.buyer) return { orderLineId: line.orderLineId, status: 'already_on_ebay' };
      const current = lines.get(line.orderLineId);
      if (!current || current.buyer !== line.buyer) return { orderLineId: line.orderLineId, status: 'no_longer_eligible' };
      try {
        const excluded = await live.verifyTransaction(current);
        if (excluded) return { orderLineId: line.orderLineId, status: 'no_longer_eligible', reason: excluded };
      } catch (error) {
        return { orderLineId: line.orderLineId, status: 'transaction_check_failed', reason: error instanceof Error ? error.message.slice(0, 300) : 'eBay transaction lookup failed' };
      }
      if (preview!.expiresAt <= new Date()) return { orderLineId: line.orderLineId, status: 'expired' };
      const earlier = await live.readback(line.orderLineId).catch(() => null);
      if (earlier) return { orderLineId: line.orderLineId, status: 'already_on_ebay', feedbackId: earlier.feedbackId };
      if (preview!.expiresAt <= new Date()) return { orderLineId: line.orderLineId, status: 'expired' };
      // Atomic cross-preview claim. An interrupted process intentionally leaves a permanent hold.
      const claim = await prisma.ebayBuyerFeedbackAttempt.createMany({ data: [{ ...key, status: 'posting' }], skipDuplicates: true });
      if (claim.count !== 1) return { orderLineId: line.orderLineId, status: 'held_for_review' };
      let feedbackId: string | null;
      try { feedbackId = await live.post(current); }
      catch (error) {
        const existing = await live.readback(line.orderLineId).catch(() => null);
        if (existing) {
          await prisma.ebayBuyerFeedbackAttempt.update({ where: { sellerKey_orderLineId: key }, data: { status: 'already_on_ebay', feedbackId: existing.feedbackId } });
          return { orderLineId: line.orderLineId, status: 'already_on_ebay', feedbackId: existing.feedbackId };
        }
        await prisma.ebayBuyerFeedbackAttempt.update({ where: { sellerKey_orderLineId: key }, data: { status: 'unverified' } });
        return { orderLineId: line.orderLineId, status: 'unverified', reason: error instanceof Error ? error.message.slice(0, 300) : 'eBay did not confirm' };
      }
      const status = feedbackId === null ? 'already_on_ebay' : 'posted';
      await prisma.ebayBuyerFeedbackAttempt.update({ where: { sellerKey_orderLineId: key }, data: { status, feedbackId } });
      return { orderLineId: line.orderLineId, status, feedbackId };
    }
    const outcomes = [];
    let stopped = false;
    for (const line of next) {
      const result = await apply(line);
      outcomes.push(result);
      if (['unverified', 'transaction_check_failed', 'expired'].includes(result.status)) {
        stopped = true;
        break;
      }
    }
    return { previewId, seller: live.seller, offset, stopped,
      nextOffset: !stopped && offset + batchSize < planned.length ? offset + batchSize : null, outcomes };
  },
};
registerTool(buyerFeedbackApplyTool);

registerTool({
  name: 'ebay_buyer_feedback_reconcile',
  description: 'Read only: reconcile up to 12 existing uncertain feedback attempts for the connected eBay seller. Checks exact transaction and eBay feedback readback. Does not clear holds, retry, or post.',
  effect: 'read',
  inputSchema: { type: 'object', properties: { orderLineIds: { type: 'array', maxItems: 12, items: { type: 'string' } } }, additionalProperties: false },
  async handler(ctx, args) {
    const { orderLineIds } = z.object({
      orderLineIds: z.array(z.string().regex(/^\d{1,19}-\d{1,19}$/)).min(1).max(12).optional(),
    }).strict().parse(args);
    const live = await gateway(ctx.accountId);
    const held = await prisma.ebayBuyerFeedbackAttempt.findMany({
      where: { sellerKey: live.sellerKey, status: { in: ['posting', 'unverified'] },
        ...(orderLineIds ? { orderLineId: { in: orderLineIds } } : {}) },
      orderBy: [{ createdAt: 'desc' }, { orderLineId: 'asc' }], take: 12,
    });
    const { lines: current, alreadyLeft } = await live.awaiting();
    const results = await Promise.all(held.map(async row => {
      const errors: string[] = [];
      const line = current.get(row.orderLineId);
      const receipt = await live.readback(row.orderLineId).catch(error => {
        errors.push(error instanceof Error ? error.message.slice(0, 300) : 'Feedback readback failed');
        return null;
      });
      const transaction = line ? await live.verifyTransaction(line).catch(error => {
        errors.push(error instanceof Error ? error.message.slice(0, 300) : 'Transaction lookup failed');
        return 'Unable to verify exact transaction';
      }) : null;
      return { orderLineId: row.orderLineId, title: line?.title, appearsInAwaitingFeed: Boolean(line),
        transactionPreflight: line ? transaction ?? 'exact_and_inside_60_days' : null,
        feedbackConfirmed: receipt, alreadyLeftInFeed: alreadyLeft.has(row.orderLineId), errors };
    }));
    return { seller: live.seller, results, note: 'No matching record does not establish that a retry is safe. Existing holds were not changed.' };
  },
});
