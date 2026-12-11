import { describe, expect, it } from 'vitest';
import type { CardImage, CardItem, ExportProfile } from '@prisma/client';
import { composeCardTitle, titleProblems } from '../lib/card-title';
import { parseDraftPatch, planDraftWrite, reviewFlags } from '../lib/card-drafts';
import { newCardData, RAW_CONDITION_TYPE } from '../lib/card-fields';
import { buildAddItemXml, parseVerifyAddItemResponse } from '../lib/ebay';
import { buildEtsyCardSummary } from '../lib/etsy';
import { mapPsaSportToEbayCategory } from '../lib/psa';
import { dispatchMcp } from '../lib/mcp/protocol';
import '../lib/mcp/tools';

function makeCard(overrides: Partial<CardItem> = {}): CardItem & { images: CardImage[] } {
  return {
    id: '00000000-0000-4000-8000-000000000001',
    lotId: '00000000-0000-4000-8000-000000000010',
    title: null,
    status: 'Draft',
    listings: null,
    salePrice: null,
    listingType: null,
    category: '',
    quantity: 1,
    ebayCategoryId: null,
    itemSpecifics: null,
    suggestedPrice: null,
    priceComps: null,
    reviewNotes: null,
    year: null,
    brand: null,
    setName: null,
    name: null,
    cardNumber: null,
    subsetParallel: 'Base',
    attributes: null,
    team: null,
    variation: null,
    graded: false,
    grader: null,
    grade: null,
    conditionType: RAW_CONDITION_TYPE,
    condition: '',
    conditionNotes: null,
    certNo: null,
    description: null,
    psaImport: false,
    ebayItemId: null,
    ebayListedAt: null,
    etsyListingId: null,
    etsyListedAt: null,
    needsReview: false,
    sortOrder: 0,
    createdAt: new Date('2026-12-01T00:00:00Z'),
    updatedAt: new Date('2026-12-01T00:00:00Z'),
    images: [
      {
        id: 'img-front',
        cardItemId: '00000000-0000-4000-8000-000000000001',
        originalPath: 'https://cdn.example.com/front.jpg',
        thumbPath: 'https://cdn.example.com/front-t.jpg',
        filename: 'front.jpg',
        sortOrder: 0,
      },
      {
        id: 'img-back',
        cardItemId: '00000000-0000-4000-8000-000000000001',
        originalPath: 'https://cdn.example.com/back.jpg',
        thumbPath: 'https://cdn.example.com/back-t.jpg',
        filename: 'back.jpg',
        sortOrder: 1,
      },
    ],
    ...overrides,
  };
}

function makeProfile(overrides: Partial<ExportProfile> = {}): ExportProfile {
  const now = new Date('2026-12-01T00:00:00Z');
  return {
    id: 'prof-1',
    lotId: '00000000-0000-4000-8000-000000000010',
    createdAt: now,
    updatedAt: now,
    templateName: '7 Day Auction',
    ebayCategory: '261328',
    storeCategory: '0',
    listingType: 'Auction',
    startPriceDefault: 4.99,
    buyItNowPrice: null,
    durationDays: 7,
    scheduleMode: 'Immediate',
    scheduleDate: null,
    scheduleTime: null,
    staggerEnabled: false,
    staggerIntervalSeconds: 15,
    shippingService: 'USPS Ground Advantage',
    handlingTimeDays: 2,
    freeShipping: false,
    shippingCost: 4.5,
    eachAdditionalItemCost: 1,
    packageWeightOz: 4,
    packageLengthIn: 7,
    packageWidthIn: 5,
    packageHeightIn: 1,
    immediatePayment: false,
    bestOfferEnabled: false,
    bestOfferAutoAcceptPrice: null,
    bestOfferMinimumPrice: null,
    itemLocationCity: 'Austin',
    itemLocationState: 'TX',
    itemLocationZip: '78701',
    returnsAccepted: true,
    returnWindowDays: 30,
    refundMethod: 'Money Back',
    shippingCostPaidBy: 'Buyer',
    salesTaxEnabled: false,
    ...overrides,
  };
}

describe('card title rules', () => {
  it('keeps Topps Chrome Update intact and respects 80-character max', () => {
    const card = {
      year: 2024,
      brand: 'Topps',
      setName: 'Chrome Update',
      name: 'Paul Skenes',
      cardNumber: 'USC1',
      subsetParallel: 'Refractor',
      attributes: 'RC 25/99',
      variation: 'Image Variation',
    };
    const composed = composeCardTitle(card);
    expect(composed.title).toContain('2024 Topps Chrome Update');
    expect(composed.title).toContain('Paul Skenes');
    expect(composed.title).toContain('#USC1');
    expect(composed.title.length).toBeLessThanOrEqual(80);
    expect(titleProblems(composed.title, card)).toEqual([]);

    // Shortening Topps Chrome Update to plain Topps Chrome must fail validation
    const shortened = '2024 Topps Chrome Paul Skenes #USC1 Refractor';
    expect(titleProblems(shortened, card).join(' ')).toMatch(/exact set "Topps Chrome Update"/i);
  });

  it('drops lower-priority extras when a title would exceed 80 characters', () => {
    const card = {
      year: 2024,
      brand: 'Topps',
      setName: 'Chrome Update',
      name: 'Elly De La Cruz',
      cardNumber: 'USC150',
      subsetParallel: 'Magenta Speckle Refractor',
      attributes: '12/350',
      variation: 'Super Short Print Image Variation',
    };
    const composed = composeCardTitle(card);
    expect(composed.title.length).toBeLessThanOrEqual(80);
    expect(composed.title).toContain('2024 Topps Chrome Update Elly De La Cruz #USC150');
    expect(composed.dropped.length).toBeGreaterThan(0);
  });
});

describe('missing sport & condition never silently default', () => {
  it('leaves sport and condition blank on new cards and unknown PSA sports', () => {
    const created = newCardData({});
    expect(created).not.toHaveProperty('category');
    expect(created).not.toHaveProperty('condition');
    expect(mapPsaSportToEbayCategory('')).toBe('');
    expect(mapPsaSportToEbayCategory('Multi-Sport')).not.toBe('Baseball');
  });

  it('flags missing sport, missing condition, and missing comps as review flags', () => {
    const unjudged = makeCard({ name: 'Mystery Player' });
    const flags = reviewFlags(unjudged, 'Auction');
    expect(flags.some((f) => f.field === 'sport' && f.level === 'blocker')).toBe(true);
    expect(flags.some((f) => f.field === 'condition' && f.level === 'blocker')).toBe(true);
    expect(flags.some((f) => f.field === 'listPrice' && f.level === 'blocker')).toBe(true);
    expect(flags.some((f) => f.field === 'suggestedPrice' && f.level === 'check')).toBe(true);
  });
});

describe('complete draft editing & sold-comp validation', () => {
  it('rejects active/asking prices in priceComps and suggestedPrice without exact/close sold comps', () => {
    const active = parseDraftPatch({
      priceComps: [
        {
          url: 'https://www.ebay.com/itm/123',
          title: 'Active asking listing',
          soldDate: '2026-11-01',
          price: 49.99,
          status: 'active',
          matchQuality: 'exact',
        },
      ],
    });
    expect(active.errors.join(' ')).toMatch(/status "sold"/i);

    const noComps = parseDraftPatch({ suggestedPrice: 25 });
    expect(noComps.errors).toEqual([]);
    const plan = planDraftWrite(makeCard() as ReturnType<typeof makeCard> & Record<string, unknown>, noComps.data, {});
    expect(plan.errors.join(' ')).toMatch(/exact or close sold comp/i);
  });

  it('saves sport, ebayCategoryId, itemSpecifics, conditionNotes, quantity, listingType, separate listPrice & suggestedPrice, and preserves manual edits', () => {
    const existing = makeCard({ team: 'Kansas City Chiefs', salePrice: 35 });
    const patch = parseDraftPatch({
      sport: 'Football',
      year: 2024,
      brand: 'Panini',
      set: 'Prizm',
      player: 'Patrick Mahomes',
      cardNumber: '15',
      team: 'Chiefs', // should be kept as existing manual edit 'Kansas City Chiefs'
      ebayCategoryId: '261328',
      itemSpecifics: { League: 'NFL', Autographed: 'No' },
      condition: 'Near mint or better',
      conditionNotes: 'Clean surface, sharp corners',
      listingType: 'BuyItNow',
      quantity: 2,
      suggestedPrice: 29.5,
      priceComps: [
        {
          url: 'https://www.ebay.com/itm/999',
          title: '2024 Panini Prizm Patrick Mahomes #15',
          soldDate: '2026-11-10',
          price: 29.5,
          currency: 'USD',
          status: 'sold',
          matchQuality: 'exact',
          source: 'ebay_marketplace_insights',
        },
      ],
    });
    expect(patch.errors).toEqual([]);
    const plan = planDraftWrite(existing as ReturnType<typeof makeCard> & Record<string, unknown>, patch.data, {
      lotListingType: 'Auction',
    });
    expect(plan.errors).toEqual([]);
    expect(plan.kept).toEqual([{ field: 'team', current: 'Kansas City Chiefs', proposed: 'Chiefs' }]);
    expect(plan.write.category).toBe('Football');
    expect(plan.write.ebayCategoryId).toBe('261328');
    expect(plan.write.quantity).toBe(2);
    expect(plan.write.listingType).toBe('BuyItNow');
    expect(plan.write.suggestedPrice).toBe(29.5);
    expect(plan.write.salePrice).toBeUndefined(); // preserved seller's 35
    expect(plan.titleGenerated).toBe(true);
    expect(plan.write.title).toBe('2024 Panini Prizm Patrick Mahomes #15');
  });

  it('blocks quantity > 1 on Auction listings', () => {
    const patch = parseDraftPatch({ quantity: 3 });
    const plan = planDraftWrite(makeCard() as ReturnType<typeof makeCard> & Record<string, unknown>, patch.data, {
      lotListingType: 'Auction',
    });
    expect(plan.errors.join(' ')).toMatch(/auctions list exactly 1/i);
  });
});

describe('eBay & Etsy card payload builders', () => {
  it('includes ebayCategoryId, itemSpecifics, conditionNotes, quantity, and UUID in eBay AddItem XML', () => {
    const card = makeCard({
      title: '2024 Panini Prizm Patrick Mahomes #15',
      category: 'Football',
      year: 2024,
      brand: 'Panini',
      setName: 'Prizm',
      name: 'Patrick Mahomes',
      cardNumber: '15',
      team: 'Kansas City Chiefs',
      condition: 'Near mint or better: Comparable to a fresh pack',
      conditionNotes: 'Minor print line on back',
      ebayCategoryId: '261328',
      itemSpecifics: JSON.stringify({ League: ['NFL'], Autographed: ['Yes'] }),
      listingType: 'BuyItNow',
      quantity: 2,
      salePrice: 35,
      description: '{title} - ships protected',
    });
    const built = buildAddItemXml(card, makeProfile(), 'https://lotlister.example.com', 0, 0, 'abcdef0123456789abcdef0123456789');
    expect('error' in built).toBe(false);
    if ('error' in built) return;
    expect(built.xml).toContain('<UUID>abcdef0123456789abcdef0123456789</UUID>');
    expect(built.xml).toContain('<Quantity>2</Quantity>');
    expect(built.xml).toContain('<ConditionDescription>Minor print line on back</ConditionDescription>');
    expect(built.xml).toContain('<Name>League</Name><Value>NFL</Value>');
    expect(built.xml).toContain('<Name>Autographed</Name><Value>Yes</Value>');
    expect(built.summary.quantity).toBe(2);
    expect(built.summary.price).toBe(35);
    expect(built.summary.shipping.handlingDays).toBe(2);
    expect(built.summary.returns.accepted).toBe(true);
  });

  it('parses VerifyAddItem success and error responses', () => {
    const ok = parseVerifyAddItemResponse('<VerifyAddItemResponse><Ack>Success</Ack></VerifyAddItemResponse>');
    expect(ok).toEqual({ ok: true, errors: [], warnings: [] });

    const bad = parseVerifyAddItemResponse(
      '<VerifyAddItemResponse><Ack>Failure</Ack><Errors><SeverityCode>Error</SeverityCode><ErrorCode>21919303</ErrorCode><LongMessage>Missing required item specific Sport</LongMessage></Errors></VerifyAddItemResponse>'
    );
    expect(bad.ok).toBe(false);
    expect(bad.errors[0]).toContain('Missing required item specific Sport');
  });

  it('builds Etsy card summary with quantity and condition notes', () => {
    const card = makeCard({
      title: '2024 Topps Chrome Update Paul Skenes #USC1',
      category: 'Baseball',
      year: 2024,
      brand: 'Topps',
      setName: 'Chrome Update',
      name: 'Paul Skenes',
      cardNumber: 'USC1',
      quantity: 3,
      salePrice: 19.99,
      conditionNotes: 'Pack fresh',
      description: '{title}',
    });
    const summary = buildEtsyCardSummary(card, makeProfile(), {
      shippingProfileId: 'sp-1',
      readinessStateId: 'rs-1',
      returnPolicyId: 'rp-1',
      taxonomyId: 1054,
    });
    expect(summary.quantity).toBe(3);
    expect(summary.price).toBe(19.99);
    expect(summary.description).toContain('Condition notes: Pack fresh');
    expect(summary.photos).toHaveLength(2);
  });
});

describe('MCP scope separation for card workflow tools', () => {
  it('keeps discovery/comps read-only, preview/draft under drafts, and publish under listings', async () => {
    const read = await dispatchMcp({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, { accountId: 'a@b.com', scopes: ['lotlister.read'], clientId: 'chatgpt' });
    const readNames = (read.body?.result as { tools: { name: string }[] }).tools.map((t) => t.name);
    expect(readNames).toEqual(expect.arrayContaining(['lots_get', 'cards_images_get', 'cards_listing_options_get', 'cards_comps_search', 'lots_listing_profile_get']));
    expect(readNames).not.toContain('cards_drafts_update');
    expect(readNames).not.toContain('lots_listing_profile_update');
    expect(readNames).not.toContain('cards_listing_preview');
    expect(readNames).not.toContain('cards_listing_create');

    const draft = await dispatchMcp({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, { accountId: 'a@b.com', scopes: ['lotlister.read', 'lotlister.drafts'], clientId: 'chatgpt' });
    const draftNames = (draft.body?.result as { tools: { name: string }[] }).tools.map((t) => t.name);
    expect(draftNames).toEqual(expect.arrayContaining(['cards_drafts_update', 'cards_listing_preview', 'lots_listing_profile_update']));
    expect(draftNames).not.toContain('cards_listing_create');

    const listing = await dispatchMcp({ jsonrpc: '2.0', id: 3, method: 'tools/list' }, { accountId: 'a@b.com', scopes: ['lotlister.listings'], clientId: 'chatgpt' });
    const listingNames = (listing.body?.result as { tools: { name: string }[] }).tools.map((t) => t.name);
    expect(listingNames).toContain('cards_listing_create');
  });
});
