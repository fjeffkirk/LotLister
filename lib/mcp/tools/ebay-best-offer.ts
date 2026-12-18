import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { getEbayCredentials, getValidEbayAccessToken, parseVerifyAddItemResponse, tradingCall } from '../../ebay';
import {
  cardBestOfferPolicy, exclusion, getBestOfferXml, isDesired, parseBestOfferXml, reviseBestOfferXml,
  type OfferChange, type OfferSnapshot,
} from '../../ebay-best-offer';
import { centsFromUsd, isFixedPriceFormat } from '../../ebay-price';
import { listActiveListingPage } from '../../ebay-price-live';
import prisma from '../../prisma';
import { registerTool } from '../registry';

const PRICE_LIMIT = 100_000;
const amount = z.number().positive().max(PRICE_LIMIT).refine((v) => centsFromUsd(v) / 100 === v, 'Use up to two decimal places');
const cursorArg = z.string().regex(/^[1-9]\d{0,4}$/).optional();
const previewArgs = z.discriminatedUnion('action', [
  z.object({ action: z.literal('cardPolicy'), underPrice: amount, percentBelowPrice: z.number().positive().lt(100).refine(p => centsFromUsd(p) / 100 === p), enableOffers: z.boolean().optional(), cursor: cursorArg }).strict(),
  z.object({ action: z.literal('disable'), underPrice: amount, cursor: z.string().regex(/^[1-9]\d{0,4}$/).optional() }).strict(),
  z.object({ action: z.literal('minimum'), minimum: amount, underPrice: amount, cursor: z.string().regex(/^[1-9]\d{0,4}$/).optional() }).strict(),
]);

async function gateway(userEmail: string) {
  const credentials = await getEbayCredentials();
  const connection = await prisma.ebayConnection.findUnique({ where: { userEmail }, select: { ebayUserId: true, ebayUsername: true } });
  const username = connection?.ebayUsername?.toLowerCase();
  const identity = connection?.ebayUserId || username;
  if (!credentials || !username || !identity) throw new Error('Connect an eBay seller account in LotLister first');
  const token = await getValidEbayAccessToken(userEmail);
  async function call(name: string, xml: string) {
    const response = await tradingCall(credentials!, token, name, xml);
    const parsed = parseVerifyAddItemResponse(response.text);
    if (response.status !== 200 || !parsed.ok) throw new Error(parsed.errors.join('; ') || `eBay returned HTTP ${response.status}`);
    return response.text;
  }
  return {
    identity,
    async read(id: string) {
      const item = parseBestOfferXml(await call('GetItem', getBestOfferXml(id)), id);
      if (item.seller !== username) throw new Error('Listing does not belong to the connected eBay seller');
      return item;
    },
    async revise(id: string, change: OfferChange) {
      await call('ReviseFixedPriceItem', reviseBestOfferXml(id, change));
    },
  };
}

function publicState(state: OfferSnapshot) {
  return { bestOfferEnabled: state.enabled, autoDeclineMinimum: state.minimum == null ? null : state.minimum / 100 };
}

function sameSnapshot(a: OfferSnapshot, b: OfferSnapshot) {
  return a.seller === b.seller && a.title === b.title && a.category === b.category
    && a.price === b.price && a.enabled === b.enabled && a.minimum === b.minimum && a.autoAccept === b.autoAccept;
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message.slice(0, 400) : 'Unknown eBay error';
}

registerTool({
  name: 'ebay_best_offer_preview',
  description: 'Preview live Best Offer changes for active USD fixed-price trading card singles strictly below underPrice. Use action disable to turn off Best Offer or action minimum with a USD minimum on cards whose offers are already on. For cards-only both sides of a cutoff, use action cardPolicy with underPrice and percentBelowPrice: below the cutoff offers are disabled; at or above it the offer minimum is based on each current listing price. With cardPolicy, enableOffers true also turns offers on at or above the cutoff; omit unless authorized. Fetch all pages using cursor until hasMore is false. Report exclusions. Present the exact proposed changes before applying; each page with changes has its own previewId. Never change prices, shipping, quantity, auto-accept, or drafts.',
  effect: 'read',
  inputSchema: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['disable', 'minimum', 'cardPolicy'] },
      underPrice: { type: 'number', exclusiveMinimum: 0, maximum: PRICE_LIMIT, description: 'USD cutoff. For cardPolicy, 20 disables offers under $20 and sets the percentage minimum at $20 or above. For other actions this is an exclusive price ceiling.' },
      minimum: { type: 'number', exclusiveMinimum: 0, description: 'USD auto-decline threshold; required only for action minimum.' },
      percentBelowPrice: { type: 'number', exclusiveMinimum: 0, exclusiveMaximum: 100, description: 'Required for cardPolicy. 20 means reject offers below 80% of each item price.' },
      enableOffers: { type: 'boolean', description: 'cardPolicy only: enable Best Offer on eligible cards at or above the cutoff if currently off. Default false.' },
      cursor: { type: 'string', description: 'Pass the exact cursor from the last page, with all other arguments unchanged.' },
    },
    required: ['action', 'underPrice'],
    additionalProperties: false,
  },
  async handler(ctx, args) {
    const input = previewArgs.parse(args);
    const underCents = centsFromUsd(input.underPrice);
    const fixedChange: OfferChange | null = input.action === 'cardPolicy' ? null : input.action === 'disable' ? { action: 'disable' } : { action: 'minimum', minimumCents: centsFromUsd(input.minimum) };
    if (fixedChange?.action === 'minimum' && fixedChange.minimumCents >= underCents) throw new Error('Minimum must be below the price ceiling');
    const page = await listActiveListingPage(ctx.accountId, { cursor: input.cursor, limit: 30 });
    const live = await gateway(ctx.accountId);
    const candidates = page.listings.filter(item => item.currency === 'USD' && item.price > 0 && (input.action === 'cardPolicy' || centsFromUsd(item.price) < underCents)
      && isFixedPriceFormat(item.format) && !item.variations.length);
    const result: Array<{ itemId: string; title: string; reason: string; before?: OfferSnapshot; change?: OfferChange; ceiling?: number }> = [];
    for (let i = 0; i < candidates.length; i += 6) {
      result.push(...await Promise.all(candidates.slice(i, i + 6).map(async listing => {
        const base = { itemId: listing.itemId, title: listing.title };
        try {
          const before = await live.read(listing.itemId);
          const change = input.action === 'cardPolicy'
            ? cardBestOfferPolicy(before.price, underCents, centsFromUsd(input.percentBelowPrice), input.enableOffers === true && before.enabled === false)
            : fixedChange!;
          const ceiling = input.action === 'cardPolicy' && change.action !== 'disable' ? 2_000_000_000 : underCents;
          const reason = exclusion(before, change, ceiling);
          if (reason) return { ...base, reason };
          if (isDesired(before, change)) return { ...base, reason: 'Already matches', before: undefined };
          return { ...base, title: before.title, reason: '', before, change, ceiling };
        } catch (error) {
          return { ...base, reason: errorMessage(error) };
        }
      })));
    }
    const changes = result.flatMap(row => row.before && row.change && row.ceiling != null ? [{ ...row, before: row.before, change: row.change, ceiling: row.ceiling }] : []);
    const previewId = changes.length ? `offer_${randomBytes(16).toString('hex')}` : null;
    const expiresAt = new Date(Date.now() + 2 * 60 * 60 * 1000);
    if (previewId) await prisma.ebayBestOfferPreviewLine.createMany({ data: changes.map(row => ({
      previewId, userEmail: ctx.accountId, itemId: row.itemId, title: row.title,
      before: { ...row.before, identity: live.identity },
      action: row.change.action, minimum: row.change.action === 'disable' ? null : row.change.minimumCents, underCents: row.ceiling, expiresAt,
    })) });
    return {
      previewId, expiresAt: previewId ? expiresAt.toISOString() : null, scanned: page.listings.length,
      cursor: page.cursor, hasMore: page.hasMore, underPrice: input.underPrice,
      changes: changes.map(row => ({ listingId: row.itemId, title: row.title, price: row.before.price / 100,
        before: publicState(row.before),
        after: row.change.action === 'disable' ? { bestOfferEnabled: false } : { bestOfferEnabled: true, autoDeclineMinimum: row.change.minimumCents / 100 },
      })),
      exclusions: result.filter(row => !row.before).map(row => ({ listingId: row.itemId, title: row.title, reason: row.reason })),
    };
  },
});

registerTool({
  name: 'ebay_best_offer_apply',
  description: 'Apply the exact approved eBay Best Offer preview; obtain explicit seller approval of the preview before calling. Pass the same ID again only while pending is positive and progressing. Only revises Best Offer; rechecks ownership and live listing state, and reads back the result from eBay. Skips stale listings. No changes to price, shipping, quantity, or auto-accept.',
  effect: 'price',
  idempotent: true,
  inputSchema: {
    type: 'object',
    properties: { previewId: { type: 'string' }, sellerApproved: { type: 'boolean', const: true } },
    required: ['previewId', 'sellerApproved'],
    additionalProperties: false,
  },
  async handler(ctx, args) {
    const { previewId } = z.object({ previewId: z.string().regex(/^offer_[0-9a-f]{32}$/), sellerApproved: z.literal(true) }).strict().parse(args);
    const owner = { previewId, userEmail: ctx.accountId };
    const db = prisma.ebayBestOfferPreviewLine;
    const first = await db.findFirst({ where: owner, select: { expiresAt: true } });
    if (!first) throw new Error('Best Offer preview not found for this seller');
    if (first.expiresAt <= new Date()) throw new Error('Best Offer preview expired; make a new preview');
    const live = await gateway(ctx.accountId);
    const pendingWhere = { ...owner, expiresAt: { gt: new Date() }, OR: [
      { status: 'pending' }, { status: 'applying', updatedAt: { lt: new Date(Date.now() - 120_000) } },
    ] };
    const rows = await db.findMany({ where: pendingWhere, orderBy: { itemId: 'asc' }, take: 8 });
    const outcomes = [];
    for (const row of rows) {
      const claimed = await db.updateMany({ where: { ...pendingWhere, id: row.id }, data: { status: 'applying' } });
      if (claimed.count !== 1) continue;
      const before = row.before as unknown as OfferSnapshot & { identity: string };
      const change: OfferChange = row.action === 'disable' ? { action: 'disable' } : {
        action: row.action === 'enableMinimum' ? 'enableMinimum' : 'minimum', minimumCents: row.minimum ?? 0,
      };
      let status = 'skipped';
      let reason: string | null = null;
      let writeAttempted = false;
      try {
        if (live.identity !== before.identity) throw new Error('Connected eBay seller changed since preview');
        const current = await live.read(row.itemId);
        const invalid = exclusion(current, change, row.underCents);
        if (invalid) reason = invalid;
        else if (current.price !== before.price) reason = 'Listing price changed since preview; make a fresh preview';
        else if (isDesired(current, change)) { status = 'verified'; reason = 'Already matches at readback'; }
        else if (!sameSnapshot(current, before)) reason = 'Listing changed since preview; make a fresh preview';
        else {
          if (row.expiresAt <= new Date()) throw new Error('Preview expired before revision');
          writeAttempted = true;
          let reviseError: string | null = null;
          try { await live.revise(row.itemId, change); } catch (error) { reviseError = errorMessage(error); }
          const after = await live.read(row.itemId);
          const changedUnrelatedState = after.price !== current.price || after.autoAccept !== current.autoAccept;
          if (isDesired(after, change) && !changedUnrelatedState) status = 'verified';
          else {
            status = changedUnrelatedState ? 'unverified' : 'failed';
            reason = changedUnrelatedState ? 'eBay readback reported a different price or auto-accept setting' : reviseError || 'eBay did not confirm the requested setting';
          }
        }
      } catch (error) {
        status = writeAttempted ? 'unverified' : 'failed';
        reason = errorMessage(error);
      }
      await db.update({ where: { id: row.id }, data: { status, reason } });
      outcomes.push({ listingId: row.itemId, title: row.title, status, reason });
    }
    const counts = await db.groupBy({ by: ['status'], where: owner, _count: { _all: true } });
    const summary = Object.fromEntries(counts.map(entry => [entry.status, entry._count._all]));
    return { previewId, pending: summary.pending ?? 0, summary, outcomes };
  },
});
