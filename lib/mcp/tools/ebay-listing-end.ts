import { z } from 'zod';
import { getEbayCredentials, getValidEbayAccessToken, parseVerifyAddItemResponse, tradingCall } from '../../ebay';
import { applyEndPreview, createEndPreview, endListingXml, getEndListingXml, isEnded, parseEndListing, verifyEndPreview } from '../../ebay-listing-end';
import { invalidateDashboardCache } from '../../dashboard-cache';
import prisma from '../../prisma';
import { registerTool } from '../registry';

async function connectedGateway(accountId: string) {
  const connection = await prisma.ebayConnection.findUnique({ where: { userEmail: accountId }, select: { ebayUsername: true, ebayUserId: true } });
  const creds = await getEbayCredentials();
  if (!connection?.ebayUsername || !creds) throw new Error('Connect your eBay seller account in LotLister first');
  const token = await getValidEbayAccessToken(accountId);
  const account = JSON.stringify([accountId, connection.ebayUserId ?? connection.ebayUsername.toLowerCase()]);
  async function call(name: string, xml: string) {
    const result = await tradingCall(creds!, token, name, xml, 15000);
    const parsed = parseVerifyAddItemResponse(result.text);
    if (result.status !== 200 || !parsed.ok) throw new Error(parsed.errors.join('; ') || `eBay HTTP ${result.status}`);
    return result.text;
  }
  return { account, secret: creds.certId,
    read: async (id: string) => parseEndListing(await call('GetItem', getEndListingXml(id)), id, connection.ebayUsername!),
    end: async (id: string) => { await call('EndFixedPriceItem', endListingXml(id)); } };
}

registerTool({
  name: 'ebay_listing_end_preview', effect: 'read', openWorld: true,
  description: 'Read the exact connected-seller eBay item by itemId and preview ending an unsold, single-quantity fixed-price trading-card single. No changes. Show the exact title, price and listing ID; only proceed with explicit seller approval of that target. No auction, variation, product, or sold listing is eligible. Returns a 15-minute previewToken.',
  inputSchema: { type: 'object', properties: { itemId: { type: 'string', description: 'Exact eBay item ID' } }, required: ['itemId'], additionalProperties: false },
  async handler(ctx, args) {
    const { itemId } = z.object({ itemId: z.string().regex(/^\d{9,20}$/) }).strict().parse(args);
    const gateway = await connectedGateway(ctx.accountId);
    const state = await gateway.read(itemId);
    const common = { ...state, url: `https://www.ebay.com/itm/${itemId}` };
    return isEnded(state) ? { ...common, alreadyEnded: true, previewToken: null } : { ...common, action: 'End listing; no longer available for sale', ...createEndPreview(state, gateway.account, gateway.secret) };
  },
});
registerTool({
  name: 'ebay_listing_end_apply', effect: 'listing', readOnly: false, destructive: true, idempotent: true, openWorld: true,
  description: 'End only the exact unsold single-card eBay listing in a fresh ebay_listing_end_preview token after the seller explicitly authorizes that exact listing. Rechecks seller, title, price, stock, category and active status; never cancels orders, deletes LotLister cards, relists, or affects other listings. Returns verified=true only if eBay GetItem confirms Ended or Completed. If unverified, read the listing before any further attempt; do not automatically retry.',
  inputSchema: { type: 'object', properties: { previewToken: { type: 'string', description: 'Exact token from ebay_listing_end_preview' }, sellerApproved: { type: 'boolean', const: true } }, required: ['previewToken', 'sellerApproved'], additionalProperties: false },
  async handler(ctx, args) {
    const { previewToken } = z.object({ previewToken: z.string().min(80).max(3000), sellerApproved: z.literal(true) }).strict().parse(args);
    const gateway = await connectedGateway(ctx.accountId);
    const preview = verifyEndPreview(previewToken, gateway.account, gateway.secret);
    const result = await applyEndPreview(preview, gateway);
    invalidateDashboardCache(`ebay:${ctx.accountId}:`);
    return { ...result, url: `https://www.ebay.com/itm/${preview.itemId}` };
  },
});
