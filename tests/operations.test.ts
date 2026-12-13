import { describe, expect, it } from 'vitest';
import {
  batches,
  compareListings,
  dateKey,
  demands,
  distribute,
  parts,
  reportedSpend,
  sum,
  type Line,
  type Order,
  type Listing,
} from '../lib/operations';
import { shopifyQueue, type PendingOrder } from '../lib/shopify/production';
import { readOrderOptions } from '../lib/ebay-variants';

const buddy = 'Box Buddy Universal Clip-On Card Box Dividers – Single & Double-Wall Boxes';
const line = (variant = '15 / Blue / Standard / Single-Wall Box', qty = 2, title = buddy): Line => ({
  id: 'x',
  title,
  variant,
  qty,
  due: '2026-12-16',
});
const order = (id: string, l: Line): Order => ({
  id,
  name: id,
  lines: [l],
  placed: '2026-12-11',
  rush: false,
  channel: 'shopify',
  href: null,
});
const link = { pageInfo: { hasNextPage: false } };
function pending(): PendingOrder {
  return {
    id: 'gid://shopify/Order/123',
    name: '#123',
    tags: ['Rush'],
    createdAt: '2026-12-12T02:00:00Z',
    displayFulfillmentStatus: 'PARTIALLY_FULFILLED',
    displayFinancialStatus: 'PAID',
    lineItems: {
      ...link,
      nodes: [
        {
          id: 'x',
          title: buddy,
          variantTitle: '15 / Black / Standard / Single-Wall Box',
          unfulfilledQuantity: 2,
          requiresShipping: true,
        },
        { id: 'y', title: 'Shipped', requiresShipping: true, unfulfilledQuantity: 0 },
        { id: 's', title: 'Rush processing', requiresShipping: false, unfulfilledQuantity: 1 },
      ],
    },
    fulfillmentOrders: {
      ...link,
      nodes: ['OPEN', 'ON_HOLD'].map((status, i) => ({
        id: 'f' + i,
        status,
        fulfillBy: '2026-12-1' + (3 + i) + 'T17:00:00Z',
        lineItems: { ...link, nodes: [{ remainingQuantity: 1, lineItem: { id: 'x' } }] },
      })),
    },
  };
}
describe('Fulfillment queue', () => {
  it('uses remaining units only and keeps held lines out of print runs', () => {
    const orders = shopifyQueue([pending()], 'sample').orders;
    expect(orders[0].rush).toBe(true);
    expect(orders[0].lines.map((l) => l.qty)).toEqual([1, 1]);
    expect(demands(orders, {}).map((r) => [r.family, r.due, r.qty])).toEqual([
      ['Box Buddy', '2026-12-13', 15],
      ['Review', '2026-12-14', 1],
    ]);
  });
  it('never turns a canceled order or imported sale into extra work', () => {
    const result = shopifyQueue(
      [
        { ...pending(), cancelledAt: '2026-12-13' },
        { ...pending(), sourceName: 'eBay' },
      ],
      'sample',
    );
    expect(result.orders).toHaveLength(0);
    expect(result.warnings).toHaveLength(1);
  });
  it('retains undated orders if read access to fulfillment details is missing', () => {
    const result = shopifyQueue([{ ...pending(), fulfillmentOrders: null }], 'sample');
    expect(result.orders[0].lines[0].due).toBe('');
    expect(result.warnings.length).toBeGreaterThan(0);
  });
  it('sends inconsistent splits to review without fabricating a date', () => {
    const o = pending();
    o.lineItems.nodes[0].unfulfilledQuantity = 3;
    expect(shopifyQueue([o], 'sample').orders[0].lines[0]).toMatchObject({
      qty: 3,
      due: '',
      review: 'Verify fulfillment in Shopify',
    });
  });
  it('keeps local dates correct at midnight', () => {
    expect(dateKey('2026-12-12T03:00:00Z')).toBe('2026-12-11');
    expect(dateKey('2026-07-12T04:00:00Z')).toBe('2026-07-12');
  });
  it('uses eBay order and transaction identifiers for repeated variants', () => {
    const xml =
      '<Order><OrderID>10-20-30</OrderID>' +
      ['Blue', 'Red']
        .map(
          (v, i) =>
            '<Transaction><ItemID>1</ItemID><TransactionID>' +
            i +
            '</TransactionID><Variation><VariationSpecifics><NameValueList><Value>' +
            v +
            '</Value></NameValueList></VariationSpecifics></Variation></Transaction>',
        )
        .join('') +
      '</Order>';
    const options = readOrderOptions(xml);
    expect(options.get('10-20-30:1')).toBe('');
    expect(options.get('10-20-30:1:1')).toBe('Red');
  });
});
describe('Print requirements', () => {
  it('combines packs of the same type while keeping wall variants distinct', () => {
    const groups = batches(
      demands(
        [
          order('a', line()),
          order('b', line('30 / Blue / Single-Wall Box', 1)),
          order('c', line('30 / Blue / Double-Wall Box', 1)),
        ],
        {},
      ),
    );
    expect(groups.map((rows) => sum(rows))).toEqual([60, 30]);
    expect(groups[0][0].variant).toBe('Blue');
  });
  it('separates color and model combinations, including Pokémon MEGA', () => {
    expect(parts(line('Red, Black, White', 1, 'Card Caddy Daddy MEGA'))[0].name).toBe('Pokémon MEGA');
    expect(parts(line('Light Pink', 1, 'Card Caddy Daddy OMEGA'))[0].variant).toBe('Light pink');
    expect(parts(line('Black', 1, 'Card Caddy Daddy, Card Ripping and Supply Organizer'))[0].name).toBe(
      'Standard',
    );
  });
  it('breaks sets into sections, covers into positions, and excludes refill supplies', () => {
    const title = 'OMEGA Stacked | Modular Card Caddy System';
    expect(parts(line('2-Section Set (Tools + Penny Sleeves) / Black', 1, title))).toHaveLength(2);
    expect(parts(line('3-Section Set (Tools + Toploaders + Penny Sleeves) / Black', 1, title))).toHaveLength(3);
    expect(parts(line('Lid / Black', 1, title))[0].name).toBe('Stacked lid');
    expect(
      parts(line('OMEGA Complete Set — 2 Covers / Black', 1, 'Card Caddy Daddy Penny Sleeve Covers')),
    ).toHaveLength(2);
    expect(parts(line('200 sleeves', 1, 'Card Caddy Daddy Trading Card Refill Kit'))[0].family).toBe(
      'Pick & pack',
    );
  });
  it('flags missing options instead of counting packs as individual clips', () => {
    expect(parts(line('15 / Blue'))[0].family).toBe('Review');
    expect(parts(line('15 - Orange / Double Wall Box'))[0].factor).toBe(15);
  });
  it('allocates progress to exact lines in deadline order, consuming ready work on partial shipment', () => {
    const a = order('a', line()),
      b = order('b', { ...line(), due: '2026-12-12' });
    const p = distribute(demands([a, b], {}), 32, 7);
    expect(demands([a, b], p).map((r) => r.ready)).toEqual([30, 2]);
    expect(demands([a], p)[0].start).toBe(21);
    a.lines[0].qty = 1;
    expect(demands([a], p)[0]).toMatchObject({ ready: 0, printing: 0, start: 15 });
    expect(demands([order('c', line())], p)[0].start).toBe(30);
    expect(() => distribute(demands([a], p), 14, 2)).toThrow();
  });
});
describe('Store comparison and ad reports', () => {
  const item: Listing = {
    channel: 'shopify',
    id: 'a',
    title: 'Card Caddy Daddy MEGA',
    variant: 'Black',
    sku: null,
    href: null,
    price: 29,
  };
  it('matches clear color variants without SKUs, leaving duplicate entries separate', () => {
    const b: Listing = { ...item, channel: 'etsy', id: 'b', title: 'Original Card Caddy Daddy MEGA', price: 32 };
    expect(compareListings([item, b])[0].different).toBe(true);
    expect(compareListings([item, b, { ...b, id: 'c' }]).every((x) => !x.matched)).toBe(true);
    expect(compareListings([item, { ...b, variant: 'Blue' }])).toHaveLength(2);
  });
  it('never treats different pack sizes as a price mismatch', () => {
    const a = { ...item, title: buddy, variant: '15 / Black / Single-Wall Box' };
    expect(compareListings([a, { ...a, channel: 'etsy', variant: '30 / Black / Single-Wall Box' }])).toHaveLength(
      2,
    );
  });
  it('distinguishes reported zero from unknown, absent, or malformed ad spend', () => {
    expect(reportedSpend([{ day: '2026-12-01', shop_campaign_ad_spend: '0.00' }])).toEqual({ '2026-12-01': 0 });
    expect(reportedSpend([])).toBeNull();
    expect(reportedSpend([{ day: '2026-12-01', shop_campaign_ad_spend: null }])).toBeNull();
  });
});
