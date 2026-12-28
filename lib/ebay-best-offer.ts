import { centsFromMoneyString, formatUsdFromCents, isFixedPriceFormat } from './ebay-price';
import { decodeXml } from './ebay';

export type OfferChange = { action: 'disable' } | { action: 'minimum' | 'enableMinimum'; minimumCents: number };

const CARD_SINGLES = new Set(['261328', '183454', '183050']);
const prefix = '<?xml version="1.0" encoding="utf-8"?>';
const namespace = 'urn:ebay:apis:eBLBaseComponents';

function tag(xml: string, name: string) {
  return decodeXml(xml.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`))?.[1]?.trim() ?? '');
}

function usdMoney(xml: string, name: string) {
  const match = xml.match(new RegExp(`<${name}\\b([^>]*)>([^<]*)</${name}>`));
  if (!match) return null;
  if (!/\bcurrencyID=["']USD["']/.test(match[1])) throw new Error('eBay did not confirm a USD amount');
  const cents = centsFromMoneyString(match[2]);
  if (cents == null || !Number.isSafeInteger(cents)) throw new Error('eBay returned an invalid amount');
  return cents;
}

function checkedId(id: string) {
  if (!/^\d{1,20}$/.test(id)) throw new Error('Invalid eBay item ID');
  return id;
}

export function getBestOfferXml(id: string) {
  const fields = [
    'Item.ItemID', 'Item.Seller.UserID', 'Item.Title',
    'Item.PrimaryCategory.CategoryID', 'Item.ListingType', 'Item.SellingStatus.ListingStatus',
    'Item.SellingStatus.CurrentPrice', 'Item.StartPrice', 'Item.Variations',
    'Item.BestOfferDetails.BestOfferEnabled',
    'Item.ListingDetails.MinimumBestOfferPrice', 'Item.ListingDetails.BestOfferAutoAcceptPrice',
  ];
  return `${prefix}<GetItemRequest xmlns="${namespace}"><ItemID>${checkedId(id)}</ItemID>${fields.map(field => `<OutputSelector>${field}</OutputSelector>`).join('')}</GetItemRequest>`;
}

export function parseBestOfferXml(xml: string, id: string) {
  const item = tagContainer(xml, 'Item');
  const seller = tag(tagContainer(item, 'Seller'), 'UserID').toLowerCase();
  if (!seller || tag(item, 'ItemID') !== id) throw new Error('eBay did not confirm listing ownership');
  const details = tagContainer(item, 'ListingDetails');
  const selling = tagContainer(item, 'SellingStatus');
  const bestOffer = tag(tagContainer(item, 'BestOfferDetails'), 'BestOfferEnabled');
  const active = tag(selling, 'ListingStatus') === 'Active';
  const price = usdMoney(selling, 'CurrentPrice') ?? usdMoney(item, 'StartPrice');
  if (price == null || price <= 0) throw new Error('eBay did not confirm the current item price');
  return {
    seller, price, title: tag(item, 'Title'), active,
    enabled: bestOffer === 'true' || bestOffer === '1' ? true : bestOffer === 'false' || bestOffer === '0' ? false : null,
    minimum: usdMoney(details, 'MinimumBestOfferPrice'),
    autoAccept: usdMoney(details, 'BestOfferAutoAcceptPrice'),
    category: tag(tagContainer(item, 'PrimaryCategory'), 'CategoryID'),
    fixedPrice: isFixedPriceFormat(tag(item, 'ListingType')),
    hasVariations: /<Variation(?:\s|>)/.test(tagContainer(item, 'Variations')),
  };
}

function tagContainer(xml: string, name: string) {
  return xml.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`))?.[1] ?? '';
}

export type OfferSnapshot = ReturnType<typeof parseBestOfferXml>;

export function isDesired(item: OfferSnapshot, change: OfferChange) {
  return change.action === 'disable' ? item.enabled === false : item.enabled === true && item.minimum === change.minimumCents;
}

export function exclusion(item: OfferSnapshot, change: OfferChange, underCents: number): string | null {
  if (!item.active || !item.fixedPrice || item.hasVariations) return 'Not an active fixed-price listing without variations';
  if (!CARD_SINGLES.has(item.category)) return 'eBay did not confirm a supported trading-card singles category';
  if (item.price >= underCents) return 'At or above the price cutoff';
  if (item.enabled === null) return 'eBay did not confirm whether Best Offer is enabled';
  if (change.action !== 'disable') {
    if (change.action === 'minimum' && !item.enabled) return 'Best Offer is off; this will not enable it';
    if (change.minimumCents >= item.price) return 'Minimum must be below the item price';
    if (item.autoAccept != null && change.minimumCents > item.autoAccept) return 'Existing auto-accept price is below the proposed minimum';
  }
  return null;
}

export function reviseBestOfferXml(id: string, change: OfferChange) {
  if (change.action !== 'disable' && (!Number.isSafeInteger(change.minimumCents) || change.minimumCents <= 0)) {
    throw new Error('Minimum must be a positive number of USD cents');
  }
  const fields = change.action === 'disable'
    ? '<BestOfferDetails><BestOfferEnabled>false</BestOfferEnabled></BestOfferDetails>'
    : `${change.action === 'enableMinimum' ? '<BestOfferDetails><BestOfferEnabled>true</BestOfferEnabled></BestOfferDetails>' : ''}<ListingDetails><MinimumBestOfferPrice currencyID="USD">${formatUsdFromCents(change.minimumCents)}</MinimumBestOfferPrice></ListingDetails>`;
  return `${prefix}<ReviseFixedPriceItemRequest xmlns="${namespace}"><Item><ItemID>${checkedId(id)}</ItemID>${fields}</Item></ReviseFixedPriceItemRequest>`;
}

/** An exclusive disable cutoff and an exact percentage-of-price floor above it.
 * Round up so a fractional cent cannot admit an offer below the requested floor.
 */
export function cardBestOfferPolicy(priceCents: number, cutoffCents: number, discountBps: number, enableOffers: boolean): OfferChange {
  if (priceCents < cutoffCents) return { action: 'disable' };
  return {
    action: enableOffers ? 'enableMinimum' : 'minimum',
    minimumCents: Math.ceil((priceCents * (10000 - discountBps)) / 10000),
  };
}
