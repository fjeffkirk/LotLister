import { dateKey, isRush, type Queue, type Line } from '../operations';
import { shopifyAdminUrl } from './admin-url';

type Connection<T> = { nodes: T[]; pageInfo: { hasNextPage: boolean; endCursor?: string | null } };
type ShopifyLine = {
  id: string;
  title: string;
  variantTitle?: string | null;
  sku?: string | null;
  image?: { url: string } | null;
  requiresShipping: boolean;
  unfulfilledQuantity: number;
};
type Fulfillment = {
  id: string;
  status: string;
  fulfillBy: string | null;
  lineItems: Connection<{ remainingQuantity: number; lineItem: { id: string } }>;
};
export type PendingOrder = {
  id: string;
  name: string;
  createdAt: string;
  sourceName?: string;
  cancelledAt?: string;
  displayFinancialStatus?: string;
  displayFulfillmentStatus: string;
  tags: string[];
  lineItems: Connection<ShopifyLine>;
  fulfillmentOrders?: Connection<Fulfillment> | null;
  currentTotalPriceSet?: { shopMoney: { amount: string; currencyCode: string } };
};
export type PendingPage = { orders: Connection<PendingOrder> };
export function queueQuery(withDates: boolean) {
  return (
    'query Pending($cursor:String){ orders(first:10,after:$cursor,query:"status:open",sortKey:CREATED_AT){pageInfo{hasNextPage endCursor} nodes{' +
    'id name createdAt cancelledAt sourceName displayFinancialStatus displayFulfillmentStatus tags currentTotalPriceSet{shopMoney{amount currencyCode}} ' +
    'lineItems(first:40){pageInfo{hasNextPage} nodes{id title variantTitle sku requiresShipping unfulfilledQuantity image{url(transform:{maxWidth:96,maxHeight:96})}}} ' +
    (withDates
      ? 'fulfillmentOrders(first:5){pageInfo{hasNextPage} nodes{id status fulfillBy lineItems(first:20){pageInfo{hasNextPage} nodes{remainingQuantity lineItem{id}}}}}'
      : '') +
    '}}}'
  );
}
export function shopifyQueue(source: PendingOrder[], shop: string): Queue {
  const orders: Queue['orders'] = [];
  const warnings = new Set<string>();
  for (const o of source) {
    if (o.cancelledAt || ['FULFILLED', 'RESTOCKED'].includes(o.displayFulfillmentStatus)) continue;
    if (/\b(etsy|ebay)\b/i.test(o.sourceName || '')) {
      warnings.add('Marketplace imports excluded from Shopify. Check the native store for those orders.');
      continue;
    }
    const rush = o.tags.some(isRush) || o.lineItems.nodes.some((l) => isRush(l.title));
    if (o.lineItems.pageInfo.hasNextPage)
      warnings.add(o.name + ' has more than 40 lines. Check the order before printing.');
    const active = (o.fulfillmentOrders?.nodes || []).filter((f) => !['CLOSED', 'CANCELLED'].includes(f.status));
    const lines: Line[] = [];
    for (const l of o.lineItems.nodes) {
      if (!l.requiresShipping || !l.unfulfilledQuantity || /^(?:rush|expedited) processing/i.test(l.title))
        continue;
      const base = {
        title: l.title,
        variant: l.variantTitle === 'Default Title' ? '' : l.variantTitle || '',
        sku: l.sku,
        image: l.image?.url,
      };
      const review = !['PAID', 'PARTIALLY_REFUNDED'].includes(o.displayFinancialStatus || '')
        ? 'Check payment'
        : undefined;
      const split = active.flatMap((f) =>
        f.lineItems.nodes
          .filter((x) => x.lineItem?.id === l.id && x.remainingQuantity > 0)
          .map((x) => ({
            ...base,
            id: l.id + '@' + f.id,
            due: dateKey(f.fulfillBy),
            qty: x.remainingQuantity,
            review:
              review ||
              (['OPEN', 'IN_PROGRESS'].includes(f.status)
                ? undefined
                : 'Fulfillment ' + f.status.toLowerCase().replace(/_/g, ' ')),
          })),
      );
      if (split.length && split.reduce((s, p) => s + p.qty, 0) === l.unfulfilledQuantity) lines.push(...split);
      else {
        if (!o.fulfillmentOrders)
          warnings.add('Shopify fulfillment dates unavailable. Check holds and deadlines in Shopify.');
        const ambiguous = !!o.fulfillmentOrders && (active.length > 0 || o.fulfillmentOrders.pageInfo.hasNextPage);
        lines.push({
          ...base,
          id: l.id,
          due: '',
          qty: l.unfulfilledQuantity,
          review:
            review ||
            (ambiguous || ['ON_HOLD', 'SCHEDULED'].includes(o.displayFulfillmentStatus)
              ? 'Verify fulfillment in Shopify'
              : undefined),
        });
      }
    }
    const total = o.currentTotalPriceSet?.shopMoney;
    if (lines.length)
      orders.push({
        id: 'shopify:' + o.id,
        channel: 'shopify',
        name: o.name,
        href: shopifyAdminUrl(shop, 'orders', o.id),
        placed: dateKey(o.createdAt),
        rush,
        lines,
        total: total ? total.currencyCode + ' ' + total.amount : undefined,
      });
  }
  return { orders, warnings: [...warnings] };
}
