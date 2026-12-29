import { describe, expect, it } from 'vitest';
import type { CardImage, CardItem, ExportProfile } from '@prisma/client';
import { buildAddItemXml } from '../lib/ebay';
import {
  listingProfilePatchIsNoop,
  listingProfileView,
  parseListingProfilePatch,
  UNSAVED_LISTING_PROFILE_VERSION,
  validateMergedListingProfile,
} from '../lib/export-profile';
import { RAW_CONDITION_TYPE } from '../lib/card-fields';
import { dispatchMcp } from '../lib/mcp/protocol';
import '../lib/mcp/tools';

function card(): CardItem & { images: CardImage[] } {
  return {
    id: '00000000-0000-4000-8000-000000000001',
    lotId: '00000000-0000-4000-8000-000000000010',
    title: '2024 Topps Chrome Update Paul Skenes #USC1',
    status: 'Draft',
    listings: null,
    salePrice: 19.99,
    listingType: null,
    category: 'Baseball',
    quantity: 1,
    ebayCategoryId: null,
    itemSpecifics: null,
    suggestedPrice: null,
    priceComps: null,
    reviewNotes: null,
    year: 2024,
    brand: 'Topps',
    setName: 'Chrome Update',
    name: 'Paul Skenes',
    cardNumber: 'USC1',
    subsetParallel: 'Base',
    attributes: null,
    team: null,
    variation: null,
    graded: false,
    grader: null,
    grade: null,
    conditionType: RAW_CONDITION_TYPE,
    condition: 'Near mint or better: Comparable to a fresh pack',
    conditionNotes: null,
    certNo: null,
    description: 'Card',
    psaImport: false,
    ebayItemId: null,
    ebayListedAt: null,
    etsyListingId: null,
    etsyListedAt: null,
    needsReview: false,
    sortOrder: 0,
    createdAt: new Date('2026-12-01T00:00:00Z'),
    updatedAt: new Date('2026-12-01T00:00:00Z'),
    images: [{
      id: 'img',
      cardItemId: '00000000-0000-4000-8000-000000000001',
      originalPath: 'https://cdn.example.com/front.jpg',
      thumbPath: 'https://cdn.example.com/front.jpg',
      filename: 'front.jpg',
      sortOrder: 0,
    }],
  };
}

function profile(overrides: Partial<ExportProfile> = {}): ExportProfile {
  const now = new Date('2026-12-01T00:00:00.000Z');
  return {
    id: 'prof-1',
    lotId: '00000000-0000-4000-8000-000000000010',
    createdAt: now,
    updatedAt: now,
    templateName: '7 Day Auction',
    ebayCategory: '261328',
    storeCategory: '0',
    listingType: 'BuyItNow',
    startPriceDefault: 4.99,
    buyItNowPrice: null,
    durationDays: 7,
    scheduleMode: 'Immediate',
    scheduleDate: null,
    scheduleTime: null,
    staggerEnabled: false,
    staggerIntervalSeconds: 15,
    shippingService: 'USPS Ground Advantage',
    handlingTimeDays: 3,
    freeShipping: false,
    shippingCost: 3.99,
    eachAdditionalItemCost: 1.49,
    packageWeightOz: 5,
    packageLengthIn: 7,
    packageWidthIn: 5,
    packageHeightIn: 2,
    immediatePayment: false,
    bestOfferEnabled: true,
    bestOfferAutoAcceptPrice: null,
    bestOfferMinimumPrice: null,
    itemLocationCity: 'Austin',
    itemLocationState: 'TX',
    itemLocationZip: '78701',
    returnsAccepted: true,
    returnWindowDays: 14,
    refundMethod: 'Money Back',
    shippingCostPaidBy: 'Seller',
    salesTaxEnabled: false,
    ...overrides,
  };
}

describe('listing profile patch', () => {
  it('labels an unsaved profile as fallback defaults and a saved row as saved', () => {
    const fallback = listingProfileView(null);
    expect(fallback.saved).toBe(false);
    expect(fallback.version).toBe(UNSAVED_LISTING_PROFILE_VERSION);
    expect(fallback.settings.listingType).toEqual({ value: 'BuyItNow', source: 'fallback' });
    expect(fallback.settings.itemLocationCity).toEqual({ value: 'Castle Hayne', source: 'fallback' });
    expect(fallback.settings.itemLocationState).toEqual({ value: 'NC', source: 'fallback' });
    expect(fallback.settings.itemLocationZip).toEqual({ value: '28429', source: 'fallback' });
    expect(fallback.settings.shippingCost.source).toBe('fallback');
    expect(fallback.settings.scheduleMode).toEqual({ value: 'Immediate', source: 'fallback' });
    expect(fallback.settings.bestOfferEnabled).toEqual({ value: true, source: 'fallback' });
    expect(fallback.bestOfferPolicy).toMatchObject({ mode: 'perCard', minimumListingPrice: 10, minimumPercent: 85, autoAccept: false });
    expect(fallback.settings.bestOfferAutoAcceptPrice).toEqual({ value: null, source: 'fallback' });

    const saved = listingProfileView(profile());
    expect(saved.saved).toBe(true);
    expect(saved.version).toBe('2026-12-01T00:00:00.000Z');
    expect(saved.settings.shippingCost).toEqual({ value: 3.99, source: 'saved' });
    expect(saved.settings.handlingTimeDays.source).toBe('saved');
  });

  it('accepts the shipping patch and rejects thresholds, handling, and returns', () => {
    const parsed = parseListingProfilePatch({
      listingType: 'BuyItNow',
      freeShipping: false,
      shippingService: 'USPS Ground Advantage',
      shippingCost: 3.99,
      packageLengthIn: 7,
      packageWidthIn: 5,
      packageHeightIn: 2,
      packageWeightOz: 5,
      itemLocationCity: ' Austin ',
      itemLocationState: ' TX ',
      itemLocationZip: '78701',
      bestOfferEnabled: true,
    });
    expect(parsed.errors).toEqual([]);
    expect(parsed.data.itemLocationCity).toBe('Austin');
    expect(validateMergedListingProfile(null, parsed.data).errors).toEqual([]);

    const rejected = parseListingProfilePatch({
      bestOfferEnabled: true,
      bestOfferAutoAcceptPrice: 20,
      bestOfferMinimumPrice: 10,
      handlingTimeDays: 1,
      eachAdditionalItemCost: 0,
      returnsAccepted: false,
    });
    expect(rejected.errors.join(' ')).toMatch(/automatic offer thresholds/);
    expect(rejected.errors.join(' ')).toMatch(/Handling time stays/);
    expect(rejected.errors.join(' ')).toMatch(/Additional-item shipping stays/);
    expect(rejected.errors.join(' ')).toMatch(/Return settings stay/);
    expect(rejected.data).toEqual({});
  });

  it('prepares manual review without touching actual schedules or permitting a scheduled publish', () => {
    const patch = parseListingProfilePatch({ scheduleMode: 'Immediate' });
    expect(patch.errors).toEqual([]);
    expect(validateMergedListingProfile(profile({ scheduleMode: 'Scheduled' }), patch.data).errors).toEqual([]);
    expect(validateMergedListingProfile(profile({ scheduleMode: 'Scheduled', scheduleDate: '2030-01-02' }), patch.data).errors).not.toEqual([]);
    expect(validateMergedListingProfile(profile({ scheduleMode: 'Scheduled', scheduleTime: '12:00' }), patch.data).errors).not.toEqual([]);
    expect(parseListingProfilePatch({ scheduleMode: 'Scheduled' }).errors).not.toEqual([]);
  });

  it('treats an identical patch as a no-op so omitted settings are not rewritten', () => {
    const current = profile();
    const parsed = parseListingProfilePatch({ shippingCost: 3.99, bestOfferEnabled: true });
    expect(listingProfilePatchIsNoop(current, parsed.data)).toBe(true);
    expect(parsed.data).not.toHaveProperty('handlingTimeDays');
    expect(parsed.data).not.toHaveProperty('eachAdditionalItemCost');
  });
});

describe('eBay card preview payload', () => {
  it('shows the shipping charge, carrier, package, ship-from, and Best Offer sent to eBay', () => {
    const built = buildAddItemXml(card(), profile(), 'https://lotlister.example.com', 0, 0);
    expect('error' in built).toBe(false);
    if ('error' in built) return;
    expect(built.summary.shipping).toMatchObject({
      service: 'USPS Ground Advantage',
      serviceCode: 'USPSParcel',
      cost: 3.99,
      free: false,
    });
    expect(built.summary.package).toEqual({ weightOz: 5, lengthIn: 7, widthIn: 5, heightIn: 2 });
    expect(built.summary.shipFrom).toEqual({ city: 'Austin', state: 'TX', postalCode: '78701' });
    expect(built.summary.bestOffer).toBe(true);
    expect(built.summary.bestOfferAutoAcceptPrice).toBeNull();
    expect(built.summary.bestOfferMinimumPrice).toBe(17);
    expect(built.xml).toContain('<ShippingService>USPSParcel</ShippingService>');
    expect(built.xml).toContain('<ShippingServiceCost>3.99</ShippingServiceCost>');
    expect(built.xml).toContain('<WeightMinor unit="oz">5</WeightMinor>');
    expect(built.xml).toContain('<PackageLength unit="in">7</PackageLength>');
    expect(built.xml).toContain('<PackageWidth unit="in">5</PackageWidth>');
    expect(built.xml).toContain('<PackageDepth unit="in">2</PackageDepth>');
    expect(built.xml).toContain('<PostalCode>78701</PostalCode>');
    expect(built.xml).toContain('<BestOfferEnabled>true</BestOfferEnabled>');
    expect(built.xml).not.toContain('BestOfferAutoAcceptPrice');
    expect(built.xml).toContain('<MinimumBestOfferPrice currencyID="USD">17.00</MinimumBestOfferPrice>');
  });
});

describe('listing profile tool scopes', () => {
  it('shows the read tool with read access and refuses the update without drafts', async () => {
    const read = await dispatchMcp(
      { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      { accountId: 'seller@test.local', scopes: ['lotlister.read'], clientId: 'chatgpt' }
    );
    const readNames = (read.body?.result as { tools: { name: string }[] }).tools.map((tool) => tool.name);
    expect(readNames).toContain('lots_listing_profile_get');
    expect(readNames).not.toContain('lots_listing_profile_update');

    const denied = await dispatchMcp({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'lots_listing_profile_update',
        arguments: { lotId: '00000000-0000-4000-8000-000000000010', expectedVersion: 'unsaved', patch: { bestOfferEnabled: true } },
      },
    }, { accountId: 'seller@test.local', scopes: ['lotlister.read'], clientId: 'chatgpt' });
    expect((denied.body?.result as { isError: boolean }).isError).toBe(true);

    const drafts = await dispatchMcp(
      { jsonrpc: '2.0', id: 3, method: 'tools/list' },
      { accountId: 'seller@test.local', scopes: ['lotlister.drafts'], clientId: 'chatgpt' }
    );
    const draftNames = (drafts.body?.result as { tools: { name: string }[] }).tools.map((tool) => tool.name);
    expect(draftNames).toContain('lots_listing_profile_update');
    expect(draftNames).not.toContain('cards_listing_create');
  });
});
