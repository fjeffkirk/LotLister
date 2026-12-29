import { describe, expect, it } from 'vitest';
import { parse } from 'csv-parse/sync';
import type { ExportProfile } from '@prisma/client';
import type { CardItemWithImages } from '../lib/types';
import { DEFAULT_RAW_CONDITION, RAW_CONDITION_TYPE } from '../lib/card-fields';
import { DEFAULT_EXPORT_PROFILE } from '../lib/export-profile';
import { buildAddItemXml } from '../lib/ebay';
import { generateEbayCSV } from '../lib/export-csv';

const origin = 'https://cards.example.com';
const now = new Date('2026-01-01T00:00:00Z');
const profile: ExportProfile = {
  ...DEFAULT_EXPORT_PROFILE,
  id: 'test-profile', lotId: 'test-lot', createdAt: now, updatedAt: now,
  bestOfferEnabled: true, bestOfferMinimumPrice: null, bestOfferAutoAcceptPrice: null,
};

function card(salePrice: number, listingType: 'BuyItNow' | 'Auction' | null = null): CardItemWithImages {
  const id = `test-${listingType}-${salePrice}`;
  return {
    id, lotId: profile.lotId, salePrice, listingType, quantity: 1,
    title: '2025 Example Set Player #1', category: 'Baseball', year: 2025,
    brand: 'Example', setName: 'Set', name: 'Player', cardNumber: '1', subsetParallel: 'Base',
    status: 'Draft', listings: null, ebayCategoryId: null, itemSpecifics: null,
    suggestedPrice: null, priceComps: null, reviewNotes: null, needsReview: false,
    attributes: null, team: null, variation: null, graded: false, grader: null, grade: null,
    conditionType: RAW_CONDITION_TYPE, condition: DEFAULT_RAW_CONDITION, conditionNotes: null,
    certNo: null, description: 'Example card', psaImport: false,
    ebayItemId: null, ebayListedAt: null, etsyListingId: null, etsyListedAt: null,
    sortOrder: 0, createdAt: now, updatedAt: now,
    images: [{
      id: 'photo-' + id, cardItemId: id, originalPath: origin + '/front.jpg',
      thumbPath: origin + '/thumb.jpg', filename: 'front.jpg', sortOrder: 0,
    }],
  };
}

function csvRows(cards: CardItemWithImages[], settings: ExportProfile) {
  // The first File Exchange line contains template metadata, followed by the actual header.
  return parse(generateEbayCSV(cards, settings, origin), { from_line: 2, columns: true }) as Record<string, string>[];
}

function expectOffer(item: CardItemWithImages, settings: ExportProfile, minimum: number | null) {
  const built = buildAddItemXml(item, settings, origin, 0, 0);
  if ('error' in built) throw new Error(built.error);
  expect(built.summary).toMatchObject({
    price: item.salePrice,
    bestOffer: minimum !== null,
    bestOfferMinimumPrice: minimum,
    bestOfferAutoAcceptPrice: null,
  });
  expect(built.xml).not.toContain('BestOfferAutoAcceptPrice');
  if (minimum === null) {
    expect(built.xml).not.toContain('<BestOfferEnabled>true</BestOfferEnabled>');
    expect(built.xml).not.toContain('MinimumBestOfferPrice');
  } else {
    expect(built.xml).toContain('<BestOfferEnabled>true</BestOfferEnabled>');
    expect(built.xml).toContain(`<MinimumBestOfferPrice currencyID="USD">${minimum.toFixed(2)}</MinimumBestOfferPrice>`);
  }
}

describe('Best Offer for new card listings', () => {
  it.each([
    { price: 9.99, minimum: null },
    { price: 10, minimum: 8.50 },
    { price: 10.01, minimum: 8.51 },
    { price: 10.06, minimum: 8.56 },
    { price: 49.99, minimum: 42.50 },
  ])('uses the $10 cutoff and rounds the 85% minimum up for $price', ({ price, minimum }) => {
    const item = card(price);
    expectOffer(item, profile, minimum);
    const [row] = csvRows([item], profile);
    expect(row.BestOfferEnabled).toBe(minimum === null ? '0' : '1');
    expect(row.BestOfferAutoAcceptPrice).toBe('');
    if (minimum === null) expect(row.MinimumBestOfferPrice).toBe('');
    else expect(Number(row.MinimumBestOfferPrice)).toBe(minimum);
  });

  it('keeps per-card prices and formats independent in a mixed lot', () => {
    const items = [card(10), card(49.99, 'Auction'), card(9.99), card(49.99, 'BuyItNow')];
    expectOffer(items[1], profile, null);
    const rows = csvRows(items, profile);
    expect(rows.map(row => [
      row['*Format'], Number(row['*StartPrice']), row.BestOfferEnabled, row.BestOfferAutoAcceptPrice,
      row.MinimumBestOfferPrice === '' ? null : Number(row.MinimumBestOfferPrice),
    ])).toEqual([
      ['FixedPrice', 10, '1', '', 8.50],
      ['Auction', 49.99, '0', '', null],
      ['FixedPrice', 9.99, '0', '', null],
      ['FixedPrice', 49.99, '1', '', 42.50],
    ]);
  });

  it('respects the master switch for an eligible fixed-price card', () => {
    const disabled = { ...profile, bestOfferEnabled: false };
    const item = card(49.99, 'BuyItNow');
    expectOffer(item, disabled, null);
    expect(csvRows([item], disabled)[0]).toMatchObject({
      BestOfferEnabled: '0', BestOfferAutoAcceptPrice: '', MinimumBestOfferPrice: '',
    });
  });
});
