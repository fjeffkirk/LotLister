import { z } from 'zod';
import { LISTING_PROFILE_PATCH_FIELDS, UNSAVED_LISTING_PROFILE_VERSION } from '../../export-profile';
import { readLotListingProfile, updateLotListingProfile } from '../../export-profile-server';
import { SHIPPING_SERVICE_OPTIONS } from '../../types';
import { registerTool } from '../registry';

registerTool({
  name: 'lots_listing_profile_get',
  description: 'Read the eBay listing settings for one card lot: format, shipping charge, carrier, package size and weight, ship-from location, Best Offer, handling, returns, and additional-item shipping. saved is false when the lot has no export profile, and every value is then a fallback default rather than something the seller saved. version is "unsaved" in that case, otherwise the profile updatedAt timestamp. Pass version to lots_listing_profile_update. This is the card-lot ExportProfile, not the Shopify-product eBay defaults. Read only. Does not publish.',
  effect: 'read',
  inputSchema: {
    type: 'object',
    properties: {
      lotId: { type: 'string', description: 'Lot id from lots_list' },
    },
    required: ['lotId'],
    additionalProperties: false,
  },
  async handler(ctx, args) {
    const { lotId } = z.object({ lotId: z.string().uuid() }).parse(args);
    return readLotListingProfile(ctx.accountId, lotId);
  },
});

const patchProperties = {
  listingType: { type: 'string', enum: ['Auction', 'BuyItNow'], description: 'Lot default format. A card can still override it.' },
  scheduleMode: { type: 'string', enum: ['Immediate'], description: 'Prepare a manual launch without publishing. Does not change a profile that already has a launch date or time.' },
  freeShipping: { type: 'boolean' },
  shippingService: { type: 'string', enum: [...SHIPPING_SERVICE_OPTIONS], description: 'Carrier and service, for example USPS Ground Advantage.' },
  shippingCost: { type: 'number', minimum: 0, description: 'Buyer shipping charge in USD when freeShipping is false.' },
  packageLengthIn: { type: 'number', exclusiveMinimum: 0, description: 'Package length in inches.' },
  packageWidthIn: { type: 'number', exclusiveMinimum: 0, description: 'Package width in inches.' },
  packageHeightIn: { type: 'number', exclusiveMinimum: 0, description: 'Package height in inches.' },
  packageWeightOz: { type: 'number', exclusiveMinimum: 0, description: 'Package weight in ounces.' },
  itemLocationCity: { type: 'string', description: 'Ship-from city. Defaults to Castle Hayne.' },
  itemLocationState: { type: 'string', description: 'Ship-from state. Defaults to NC.' },
  itemLocationZip: { type: 'string', description: 'Ship-from US ZIP code. Defaults to 28429.' },
  bestOfferEnabled: { type: 'boolean', description: 'Controls Best Offer on Buy It Now cards. With no fixed thresholds the minimum is 85% rounded up to the cent for cards at $10 or above. Cheaper cards have offers off. Do not send automatic accept or decline prices.' },
};

registerTool({
  name: 'lots_listing_profile_update',
  description: `Update eBay listing settings for one card lot. Requires lotlister.drafts. Send lotId, the version from lots_listing_profile_get as expectedVersion ("${UNSAVED_LISTING_PROFILE_VERSION}" when nothing is saved yet), and a partial patch. Omitted settings stay as they are, including handling time, returns, and additional-item shipping. Do not send bestOfferAutoAcceptPrice or bestOfferMinimumPrice. Uses the website export-profile validation on the merged result. A stale version is rejected. Saving dismisses open card-listing previews so they cannot publish the previous shipping settings. Card prices, titles, photos, and review status are not changed. Does not publish anything. Writable fields: ${LISTING_PROFILE_PATCH_FIELDS.join(', ')}.`,
  effect: 'draft',
  idempotent: true,
  inputSchema: {
    type: 'object',
    properties: {
      lotId: { type: 'string', description: 'Lot id from lots_list' },
      expectedVersion: { type: 'string', description: 'version from lots_listing_profile_get' },
      patch: { type: 'object', properties: patchProperties, additionalProperties: false },
    },
    required: ['lotId', 'expectedVersion', 'patch'],
    additionalProperties: false,
  },
  async handler(ctx, args) {
    const input = z.object({
      lotId: z.string().uuid(),
      expectedVersion: z.string().min(1).max(40),
      patch: z.record(z.unknown()),
    }).parse(args);
    return updateLotListingProfile(ctx.accountId, input.lotId, input.expectedVersion, input.patch);
  },
});
