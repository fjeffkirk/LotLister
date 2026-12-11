import { z } from 'zod';
import {
  MAX_PREVIEW_CARDS,
  previewCardListings,
  publishApprovedCardListings,
} from '../../card-listing-flow';
import { registerTool } from '../registry';

const previewSchema = z.object({
  lotId: z.string().uuid(),
  marketplace: z.enum(['ebay', 'etsy']),
  cardIds: z.array(z.string().uuid()).min(1).max(MAX_PREVIEW_CARDS),
});

registerTool({
  name: 'cards_listing_preview',
  description: `Build an exact listing preview for up to ${MAX_PREVIEW_CARDS} cards in a lot for eBay or Etsy using LotLister’s real card-listing payloads. Shows each card’s exact title, category/specifics, photos, price, quantity, shipping, handling, returns, and any blockers (including pending draft review). For eBay, validates ready cards with VerifyAddItem when connected. Never publishes anything. Returns a previewId and an approvalUrl on the LotLister website where the seller must explicitly approve the exact batch before cards_listing_create can publish.`,
  effect: 'draft',
  readOnly: false,
  idempotent: false,
  inputSchema: {
    type: 'object',
    properties: {
      lotId: { type: 'string', description: 'Lot id from lots_list' },
      marketplace: { type: 'string', enum: ['ebay', 'etsy'], description: 'Target marketplace for this batch.' },
      cardIds: {
        type: 'array',
        minItems: 1,
        maxItems: MAX_PREVIEW_CARDS,
        items: { type: 'string' },
        description: 'Selected cardIds from lots_get to preview.',
      },
    },
    required: ['lotId', 'marketplace', 'cardIds'],
    additionalProperties: false,
  },
  async handler(ctx, args) {
    const input = previewSchema.parse(args);
    return previewCardListings(ctx.accountId, input.lotId, input.marketplace, input.cardIds, {
      origin: ctx.origin,
    });
  },
});

const createSchema = z.object({
  previewId: z.string().uuid(),
  cardIds: z.array(z.string().uuid()).min(1).max(MAX_PREVIEW_CARDS).optional(),
});

registerTool({
  name: 'cards_listing_create',
  description: 'Publish cards from a preview created by cards_listing_preview to eBay or Etsy. Requires lotlister.listings scope AND a server-recorded seller approval on the LotLister website tied to that exact previewId and card versions — a boolean or confirmation message in chat alone is not approval. Any edit after preview invalidates that card’s approval. Retries are idempotent and return existing listing URLs without creating duplicates.',
  effect: 'listing',
  idempotent: true,
  openWorld: true,
  inputSchema: {
    type: 'object',
    properties: {
      previewId: { type: 'string', description: 'The previewId returned by cards_listing_preview and approved by the seller on the LotLister website.' },
      cardIds: {
        type: 'array',
        minItems: 1,
        maxItems: MAX_PREVIEW_CARDS,
        items: { type: 'string' },
        description: 'Optional subset of approved cardIds to publish. Defaults to all cards the seller approved in this preview.',
      },
    },
    required: ['previewId'],
    additionalProperties: false,
  },
  async handler(ctx, args) {
    const input = createSchema.parse(args);
    return publishApprovedCardListings(ctx.accountId, input.previewId, {
      cardIds: input.cardIds,
      origin: ctx.origin,
    });
  },
});
