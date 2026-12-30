import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

const ns = 'urn:ebay:apis:eBLBaseComponents';
const prefix = '<?xml version="1.0" encoding="utf-8"?>';
const cardCategories = new Set(['261328', '183454', '183050']);
const block = (xml: string, name: string) => xml.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`))?.[1] ?? '';
const tag = (xml: string, name: string) => block(xml, name).trim().replace(/&apos;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
const checkedId = (id: string) => { if (!/^\d{9,20}$/.test(id)) throw new Error('Invalid eBay listing ID'); return id; };
const integer = (value: string) => /^\d+$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : null;

export function getEndListingXml(id: string) {
  const fields = ['Item.ItemID', 'Item.Seller.UserID', 'Item.Title', 'Item.PrimaryCategory.CategoryID', 'Item.ListingType', 'Item.SellingStatus', 'Item.Quantity', 'Item.Variations', 'Item.SKU'];
  return `${prefix}<GetItemRequest xmlns="${ns}"><ItemID>${checkedId(id)}</ItemID>${fields.map(f => `<OutputSelector>${f}</OutputSelector>`).join('')}</GetItemRequest>`;
}
export function endListingXml(id: string) {
  return `${prefix}<EndFixedPriceItemRequest xmlns="${ns}"><ItemID>${checkedId(id)}</ItemID><EndingReason>NotAvailable</EndingReason></EndFixedPriceItemRequest>`;
}
export function parseEndListing(xml: string, id: string, username: string) {
  const item = block(xml, 'Item');
  const seller = tag(block(item, 'Seller'), 'UserID').toLowerCase();
  if (tag(item, 'ItemID') !== id || !username || seller !== username.toLowerCase()) throw new Error('Listing ownership could not be verified');
  const main = item.replace(/<Variations(?:\s[^>]*)?>[\s\S]*?<\/Variations>/, '');
  const selling = block(main, 'SellingStatus');
  const title = tag(main, 'Title');
  const status = tag(selling, 'ListingStatus');
  const price = selling.match(/<CurrentPrice\b[^>]*currencyID=["']USD["'][^>]*>(\d+(?:\.\d{1,2})?)<\/CurrentPrice>/)?.[1];
  if (!title || !status) throw new Error('eBay did not confirm title and listing status');
  return { itemId: id, seller, title, status, price: price ? Number(price) : null,
    category: tag(block(main, 'PrimaryCategory'), 'CategoryID'), format: tag(main, 'ListingType'),
    quantity: integer(tag(main, 'Quantity')), sold: integer(tag(selling, 'QuantitySold')),
    variations: /<Variation(?:\s|>)/.test(block(item, 'Variations')), sku: tag(main, 'SKU') };
}
export type EndSnapshot = ReturnType<typeof parseEndListing>;
export function isEnded(state: EndSnapshot) { return state.status === 'Ended' || state.status === 'Completed'; }
export function assertEligible(state: EndSnapshot) {
  if (state.status !== 'Active' || state.format !== 'FixedPriceItem' || state.variations || !cardCategories.has(state.category) || state.quantity !== 1 || state.sold !== 0 || state.price == null || state.price <= 0) {
    throw new Error('Only active, unsold, single-quantity USD trading-card singles without variations can be ended with this tool');
  }
}
const fingerprint = (state: EndSnapshot) => createHash('sha256').update(JSON.stringify(state)).digest('hex');
const sign = (body: string, account: string, secret: string) => createHmac('sha256', secret).update(JSON.stringify(['ebay-end-v1', account, body])).digest('hex');
export function createEndPreview(state: EndSnapshot, account: string, secret: string, now = Date.now()) {
  assertEligible(state);
  const expiresAt = now + 15 * 60_000;
  const body = Buffer.from(JSON.stringify({ itemId: state.itemId, title: state.title, seller: state.seller, fingerprint: fingerprint(state), expiresAt })).toString('base64url');
  return { previewToken: `${body}.${sign(body, account, secret)}`, expiresAt };
}
export function verifyEndPreview(token: string, account: string, secret: string, now = Date.now()) {
  const [body, mac, ...rest] = token.split('.');
  if (rest.length || !body || !/^[A-Za-z0-9_-]+$/.test(body) || !/^[0-9a-f]{64}$/.test(mac ?? '') || !timingSafeEqual(Buffer.from(mac, 'hex'), Buffer.from(sign(body, account, secret), 'hex'))) throw new Error('Invalid or wrong-account listing preview');
  const preview = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as { itemId: string; title: string; seller: string; fingerprint: string; expiresAt: number };
  if (preview.expiresAt <= now) throw new Error('Listing preview expired; make a fresh preview');
  checkedId(preview.itemId);
  return preview;
}
export async function applyEndPreview(preview: ReturnType<typeof verifyEndPreview>, gateway: { read: (id: string) => Promise<EndSnapshot>; end: (id: string) => Promise<void> }) {
  const before = await gateway.read(preview.itemId);
  if (before.itemId !== preview.itemId || before.title !== preview.title || before.seller !== preview.seller) throw new Error('Listing identity changed; make a fresh preview');
  if (isEnded(before)) return { ...before, verified: true, alreadyEnded: true, writeError: null };
  assertEligible(before);
  if (fingerprint(before) !== preview.fingerprint) throw new Error('Listing changed since preview; make a fresh preview');
  if (preview.expiresAt <= Date.now()) throw new Error('Listing preview expired before removal');
  let writeError: string | null = null;
  try { await gateway.end(preview.itemId); } catch (e) { writeError = e instanceof Error ? e.message.slice(0, 400) : 'eBay removal response unavailable'; }
  // Always reconcile after an attempted write, including timeout or API rejection. Never retry a write here.
  try {
    const after = await gateway.read(preview.itemId);
    return { ...after, verified: after.itemId === preview.itemId && after.seller === preview.seller && after.title === preview.title && isEnded(after), alreadyEnded: false, writeError };
  } catch (e) {
    return { itemId: preview.itemId, title: preview.title, status: 'Unverified', verified: false, alreadyEnded: false, writeError, readbackError: e instanceof Error ? e.message.slice(0, 400) : 'Readback unavailable' };
  }
}
