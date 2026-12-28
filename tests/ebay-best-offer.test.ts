import { describe, expect, it } from 'vitest';
import { cardBestOfferPolicy, exclusion, getBestOfferXml, isDesired, parseBestOfferXml, reviseBestOfferXml } from '../lib/ebay-best-offer';

const id = '123456789012';
const xml = (price = '19.99', enabled = 'true', category = '261328', status = 'Active') => `
<GetItemResponse><Ack>Success</Ack><Item>
<ItemID>${id}</ItemID><Title>Paul Skenes &amp; teammates</Title><Seller><UserID>Example-Seller</UserID></Seller>
<ListingType>FixedPriceItem</ListingType><PrimaryCategory><CategoryID>${category}</CategoryID></PrimaryCategory>
<SellingStatus><ListingStatus>${status}</ListingStatus><CurrentPrice currencyID="USD">${price}</CurrentPrice></SellingStatus>
<BestOfferDetails><BestOfferEnabled>${enabled}</BestOfferEnabled></BestOfferDetails>
<ListingDetails><MinimumBestOfferPrice currencyID="USD">5.00</MinimumBestOfferPrice><BestOfferAutoAcceptPrice currencyID="USD">12.00</BestOfferAutoAcceptPrice></ListingDetails>
</Item></GetItemResponse>`;
const disable = { action: 'disable' } as const;
const minimum = { action: 'minimum', minimumCents: 800 } as const;

describe('eBay Best Offer', () => {
  it('uses a strict cutoff and verified live singles category, not listing title', () => {
    expect(exclusion(parseBestOfferXml(xml(), id), disable, 2000)).toBeNull();
    expect(exclusion(parseBestOfferXml(xml('20.00'), id), disable, 2000)).toMatch(/cutoff/);
    expect(exclusion(parseBestOfferXml(xml('19.99', 'true', '0'), id), disable, 2000)).toMatch(/category/);
    expect(exclusion(parseBestOfferXml(xml('19.99', 'true', '261328', 'Completed'), id), disable, 2000)).toMatch(/active/);
    expect(exclusion(parseBestOfferXml(xml().replace('FixedPriceItem', 'Chinese'), id), disable, 2000)).toMatch(/fixed-price/);
    expect(exclusion(parseBestOfferXml(xml().replace('</Item>', '<Variations><Variation><SKU>1</SKU></Variation></Variations></Item>'), id), disable, 2000)).toMatch(/variations/);
  });

  it('keeps automatic accept separate and never enables offers when setting a minimum', () => {
    const before = parseBestOfferXml(xml(), id);
    expect(before).toMatchObject({ seller: 'example-seller', enabled: true, price: 1999, minimum: 500, autoAccept: 1200 });
    expect(exclusion(before, minimum, 2000)).toBeNull();
    expect(exclusion(before, { ...minimum, minimumCents: 1201 }, 2000)).toMatch(/auto-accept/);
    expect(exclusion(before, { ...minimum, minimumCents: 1999 }, 2000)).toMatch(/below the item price/);
    expect(exclusion(parseBestOfferXml(xml('19.99', 'false'), id), minimum, 2000)).toMatch(/will not enable/);
    expect(exclusion(parseBestOfferXml(xml('19.99', ''), id), disable, 2000)).toMatch(/did not confirm/);
    expect(isDesired(parseBestOfferXml(xml('19.99', 'false'), id), disable)).toBe(true);
    expect(isDesired(before, minimum)).toBe(false);
    expect(isDesired({ ...before, minimum: 800 }, minimum)).toBe(true);
  });

  it('disables below $20 and rounds an 80 percent minimum up to the cent', () => {
    expect(cardBestOfferPolicy(1999, 2000, 2000, true)).toEqual({ action: 'disable' });
    expect(cardBestOfferPolicy(2000, 2000, 2000, false)).toEqual({ action: 'minimum', minimumCents: 1600 });
    expect(cardBestOfferPolicy(2499, 2000, 2000, true)).toEqual({ action: 'enableMinimum', minimumCents: 2000 });
    expect(cardBestOfferPolicy(5499, 2000, 2000, false)).toEqual({ action: 'minimum', minimumCents: 4400 });
  });

  it('checks the listing identifier, owner, and confirmed USD currency', () => {
    expect(() => parseBestOfferXml(xml(), '123')).toThrow(/ownership/);
    expect(() => parseBestOfferXml(xml().replace('<UserID>Example-Seller</UserID>', ''), id)).toThrow(/ownership/);
    expect(() => parseBestOfferXml(xml().replace('currencyID="USD"', 'currencyID="CAD"'), id)).toThrow(/USD/);
    expect(() => getBestOfferXml('<bad>')).toThrow(/item ID/);
    expect(getBestOfferXml(id)).toContain('<OutputSelector>Item.PrimaryCategory.CategoryID</OutputSelector>');
  });

  it('sends exactly the one intended revision field', () => {
    expect(reviseBestOfferXml(id, disable).match(/<Item>[\s\S]*<\/Item>/)?.[0]).toBe(
      `<Item><ItemID>${id}</ItemID><BestOfferDetails><BestOfferEnabled>false</BestOfferEnabled></BestOfferDetails></Item>`,
    );
    expect(reviseBestOfferXml(id, minimum).match(/<Item>[\s\S]*<\/Item>/)?.[0]).toBe(
      `<Item><ItemID>${id}</ItemID><ListingDetails><MinimumBestOfferPrice currencyID="USD">8.00</MinimumBestOfferPrice></ListingDetails></Item>`,
    );
    expect(() => reviseBestOfferXml(id, { ...minimum, minimumCents: 0 })).toThrow(/positive/);
  });
});
