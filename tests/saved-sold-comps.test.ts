import type { CardItem } from '@prisma/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_RAW_CONDITION, GRADED_CONDITION_TYPE, RAW_CONDITION_TYPE } from '../lib/card-fields';
import { freshDraftEvidence, savedExactSales, searchCardSales } from '../lib/saved-sold-comps';

const db = vi.hoisted(() => ({ findMany: vi.fn(), live: vi.fn() }));
vi.mock('../lib/prisma', () => ({ default: { cardItem: { findMany: db.findMany } } }));
vi.mock('../lib/sold-comps', () => ({ searchRecentSales: db.live }));

const card = {
  id: 'current', year: 2025, category: 'Baseball', brand: 'Topps', name: 'Sample Player',
  setName: 'Chrome', cardNumber: 'AA-T', subsetParallel: 'Red', conditionType: RAW_CONDITION_TYPE,
  condition: DEFAULT_RAW_CONDITION, attributes: 'RC, Auto, 05/25', team: null, conditionNotes: null,
  itemSpecifics: '{"Print Run":["25"],"Autographed":["Yes"]}', variation: null,
  reviewNotes: null, priceComps: null, suggestedPrice: null, grader: null, grade: null,
} as CardItem;
const sale = {
  url: 'https://www.ebay.com/itm/123456789012', title: '2025 Chrome Sample Player Red Auto /25',
  status: 'sold', currency: 'USD', matchQuality: 'exact', source: 'eBay sold',
  soldDate: '2026-10-01', price: 7,
};
const previous = { ...card, id: 'previous', priceComps: JSON.stringify([sale]) };
const owner = 'owner@example.com';

describe('saved exact sales', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-20T12:00:00Z'));
    db.findMany.mockReset().mockResolvedValue([previous]);
    db.live.mockReset().mockResolvedValue({ sales: [], message: 'Missing access', searchUrl: 'sold-search' });
  });
  afterEach(() => { vi.useRealTimers(); });

  it('limits candidates to the owner and excludes the target when auto-filling', async () => {
    db.findMany.mockResolvedValue([{ ...previous, attributes: 'auto, 15/25, RC',
      itemSpecifics: '{"Autographed":["Yes"],"Print Run":["25"]}' }]);
    expect(await savedExactSales(owner, card, card.id)).toEqual([sale]);
    expect(db.findMany.mock.calls[0][0].where).toMatchObject({
      lot: { userEmail: owner }, id: { not: card.id }, year: card.year, category: card.category,
    });
  });

  it('skips incomplete identities and conflicting variants, grades or manual identity changes', async () => {
    expect(await savedExactSales(owner, { ...card, subsetParallel: null })).toEqual([]);
    expect(db.findMany).not.toHaveBeenCalled();
    db.findMany.mockResolvedValue([
      { subsetParallel: 'Red Wave' }, { attributes: 'RC, Auto, 05/50' }, { condition: 'Excellent' },
      { conditionType: GRADED_CONDITION_TYPE, grade: '9', grader: 'PSA' }, { variation: 'SSP' },
      { itemSpecifics: '{"Autographed":["No"]}' }, { conditionNotes: 'crease' },
      { reviewNotes: JSON.stringify({ aiValues: { name: 'Other Player' } }) },
      { reviewNotes: JSON.stringify({ uncertain: [{ field: 'parallel', reason: 'Color unclear' }] }) },
    ].map((diff) => ({ ...previous, ...diff })));
    expect(await savedExactSales(owner, card)).toEqual([]);
  });

  it('excludes asks, close comps, bad links, out-of-date sales and duplicate item IDs', async () => {
    const invalid = [{ status: 'active' }, { price: -1 }, { currency: 'CAD' }, { matchQuality: 'close' },
      { source: 'unknown' }, { soldDate: '2026-02-31' }, { soldDate: '2026-10-22' },
      { soldDate: '2025-09-20' }, { url: 'https://ebay.com.invalid/itm/123456789013' }];
    db.findMany.mockResolvedValue([{ ...previous, priceComps: JSON.stringify([
      ...invalid.map((diff, i) => ({ ...sale, url: sale.url + i, ...diff })),
      sale, { ...sale, url: sale.url + '?tracking=other' },
    ]) }]);
    expect(await savedExactSales(owner, card)).toEqual([sale]);
  });

  it('prefers live sales and otherwise preserves the original source, link and date', async () => {
    db.live.mockResolvedValueOnce({ sales: [{ price: 9 }] });
    expect(await searchCardSales(owner, { ...card, images: [] })).toMatchObject({ sales: [{ price: 9 }] });
    expect(db.findMany).not.toHaveBeenCalled();
    expect(await searchCardSales(owner, { ...card, images: [] })).toMatchObject({
      source: 'saved_sold_comps', searchUrl: 'sold-search', sales: [{ ...sale, soldAt: sale.soldDate }],
    });
    db.findMany.mockResolvedValueOnce([]);
    expect((await searchCardSales(owner, { ...previous, images: [] })).sales).toEqual([]);
  });

  it('suggests the median of the three latest sales on first identification only, preserving seller prices', async () => {
    const sales = [7, 9, 100, 35].map((price, i) => ({ ...sale, price, url: sale.url + i, soldDate: '2026-10-0' + (5 - i) }));
    db.findMany.mockResolvedValue([{ ...previous, priceComps: JSON.stringify(sales.reverse()) }]);
    const fresh = { ...card, name: null, salePrice: 80 };
    const write = { name: card.name };
    const result = await freshDraftEvidence(owner, fresh, write);
    expect(result?.suggestedPrice).toBe(9);
    expect(JSON.parse(result?.priceComps as string).map((comp: typeof sale) => comp.price)).toEqual([7, 9, 100]);
    expect(result).not.toHaveProperty('salePrice');
    expect(await freshDraftEvidence(owner, card, write)).toBeNull();
    expect(await freshDraftEvidence(owner, { ...fresh, suggestedPrice: 5 }, write)).toBeNull();
    expect(await freshDraftEvidence(owner, { ...fresh, priceComps: '[]' }, write)).toBeNull();
    expect(db.findMany).toHaveBeenCalledTimes(1);
  });
});
