import { describe, expect, it } from 'vitest';
import { buildMarginCatalog, marketplaceItemCost } from '../lib/etsy-listing';
import { allocateMarketplaceSales, marketplaceSaleKind, productExpenseShare } from '../lib/marketplace-sales';

const catalog = buildMarginCatalog([
  { title: 'Card Caddy Daddy Trading Card Supply Organizer — MINI / Black', marginPercent: 65, sellingPrice: 17.99 },
]);

describe('separate collectible revenue from catalog profit', () => {
  it('recognizes the two actual eBay card title patterns while preserving the Etsy MINI', () => {
    for (const title of [
      '2025 Panini Score Jeremiah Smith #NEN-JSM Next Era NIL Auto Ohio State',
      '2024 Bowman University Chrome Luther Burden III #PA-LBU 1st Bowman Auto',
    ]) expect(marketplaceSaleKind({ title, amount: 400 }, catalog, .5)).toBe('card');
    const mini = { title: 'Original Card Caddy Daddy MINI- Trading Card Organizer Holder for Top Loaders, Sleeves, Card Savers', amount: 16.19 };
    expect(marketplaceSaleKind(mini, catalog, .5)).toBe('product');
    expect(marketplaceItemCost(mini, catalog, .5).cost).toBeCloseTo(6.2965);
  });

  it('uses direct listing identity and never guesses a cost for an unidentified item', () => {
    expect(marketplaceSaleKind({ title: 'Something unknown', amount: 100 }, catalog, .5)).toBe('unclassified');
    expect(marketplaceSaleKind({ title: 'Something unknown', amount: 100, categoryId: '261328' }, catalog, .5)).toBe('card');
    expect(marketplaceSaleKind({ title: 'Something unknown', amount: 100, knownProduct: true }, catalog, .5)).toBe('product');
    expect(marketplaceSaleKind({ title: 'PSA Slab Display Frame for Pokemon', amount: 20 }, catalog, .5)).toBe('product');
  });

  it('excludes card-only sales, fees and ads entirely from product profit', () => {
    const split = allocateMarketplaceSales([{ amount: 400, kind: 'card' }, { amount: 32, kind: 'card' }], 432);
    expect(split).toMatchObject({ cardSales: 432, productSales: 0, productShare: 0, unclassifiedSales: 0 });
    expect(productExpenseShare(split.productSales, split.cardSales)).toBe(0);
  });

  it('allocates order-level discounts/refunds and fees for a mixed cart without guessing unique costs', () => {
    const split = allocateMarketplaceSales([{ amount: 100, kind: 'card' }, { amount: 20, kind: 'product' }, { amount: 10, kind: 'unclassified' }], 117, 13);
    expect(split.cardSales).toBeCloseTo(80);
    expect(split.productSales).toBeCloseTo(18);
    expect(split.unclassifiedSales).toBeCloseTo(8);
    expect(split.productShare).toBeCloseTo(20 / 130);
    expect(13 * split.productShare).toBeCloseTo(2);
  });
});
