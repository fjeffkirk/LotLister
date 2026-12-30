import { describe, expect, it } from 'vitest';
import { applyEndPreview, assertEligible, createEndPreview, endListingXml, parseEndListing, verifyEndPreview } from '../lib/ebay-listing-end';

const id = '267885600428';
const seller = 'obd-collectibles';
const title = '2020 Topps Chrome Mauricio Dubon #RA-MD RC Auto';
const raw = `<GetItemResponse><Ack>Success</Ack><Item><ItemID>${id}</ItemID><Seller><UserID>${seller}</UserID></Seller><Title>${title}</Title><PrimaryCategory><CategoryID>261328</CategoryID></PrimaryCategory><ListingType>FixedPriceItem</ListingType><Quantity>1</Quantity><SKU>sample</SKU><SellingStatus><ListingStatus>Active</ListingStatus><CurrentPrice currencyID="USD">5.99</CurrentPrice><QuantitySold>0</QuantitySold></SellingStatus></Item></GetItemResponse>`;
const state = parseEndListing(raw, id, seller);
function preview() { return verifyEndPreview(createEndPreview(state, seller, 'test-secret').previewToken, seller, 'test-secret'); }

describe('end one eBay card listing', () => {
  it('uses the exact item ID and only the end-listing operation', () => {
    expect(endListingXml(id)).toContain(`<ItemID>${id}</ItemID><EndingReason>NotAvailable</EndingReason>`);
    expect(endListingXml(id)).not.toMatch(/<Quantity>|<Price>|<SKU>|<Order|Relist/);
    expect(() => endListingXml('<bad>')).toThrow();
    expect(state).toMatchObject({ itemId: id, seller, title, price: 5.99, quantity: 1, sold: 0 });
  });
  it('blocks another seller, auctions, variations, sold cards, products and missing stock', () => {
    expect(() => parseEndListing(raw, id, 'another-seller')).toThrow(/ownership/);
    for (const patch of [{format:'Chinese'}, {variations:true}, {sold:1}, {category:'123'}, {quantity:2}, {quantity:null}, {status:'Unknown'}, {price:null}]) {
      expect(() => assertEligible({ ...state, ...patch })).toThrow();
    }
  });
  it('binds the signed preview to seller and expiration', () => {
    const token = createEndPreview(state, seller, 'test-secret', 100).previewToken;
    expect(() => verifyEndPreview(token, 'other', 'test-secret', 101)).toThrow(/wrong-account/);
    expect(() => verifyEndPreview(token, seller, 'different', 101)).toThrow(/wrong-account/);
    expect(() => verifyEndPreview(token, seller, 'test-secret', 900101)).toThrow(/expired/);
    expect(() => verifyEndPreview('x'+token, seller, 'test-secret', 101)).toThrow();
  });
  it('refuses stale price, changed title or a newly sold card without calling end', async () => {
    for (const changed of [{ ...state, price: 6 }, { ...state, title: 'other card' }, { ...state, sold: 1 }]) {
      await expect(applyEndPreview(preview(), { read: async () => changed, end: async () => { throw new Error('must not call'); } })).rejects.toThrow(/changed|Only active/);
    }
  });
  it('ends only one ID and verifies readback, even on an ambiguous write response', async () => {
    const calls: string[] = []; let ended = false;
    const result = await applyEndPreview(preview(), { read: async () => ended ? {...state, status:'Ended'} : state,
      end: async (itemId) => { calls.push(itemId); ended = true; throw new Error('network lost'); } });
    expect(calls).toEqual([id]); expect(result.verified).toBe(true);
  });
  it('does not claim success if the listing is still active or readback is unavailable', async () => {
    const stillActive = await applyEndPreview(preview(), { read: async () => state, end: async () => {} });
    expect(stillActive.verified).toBe(false);
    let count = 0;
    const unavailable = await applyEndPreview(preview(), { read: async () => { if (++count > 1) throw new Error('offline'); return state; }, end: async () => {} });
    expect(unavailable).toMatchObject({ verified: false, status: 'Unverified' });
  });
  it('does not end an already ended listing again', async () => {
    const result = await applyEndPreview(preview(), { read: async () => ({...state,status:'Completed'}), end: async () => { throw new Error('must not call'); } });
    expect(result).toMatchObject({verified:true,alreadyEnded:true});
  });
});
