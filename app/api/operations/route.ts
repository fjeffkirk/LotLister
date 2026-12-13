import { NextResponse } from 'next/server';
import { isUnauthorized, requireSession } from '@/lib/require-session';
import { etsyCatalog, etsyQueue } from '@/lib/etsy';
import { listActiveListings } from '@/lib/ebay-price-live';
import { ebayQueue } from '@/lib/ebay-dashboard';
import { ShopifyClient } from '@/lib/shopify/client';
import { resolveShopifyConfig } from '@/lib/shopify/config';
import { shopifyAdminUrl } from '@/lib/shopify/admin-url';
import { listLowStockItems } from '@/lib/queries/ops';
import type { Catalog } from '@/lib/operations';
import prisma from '@/lib/prisma';

export const dynamic = 'force-dynamic';

async function shopifyOrders() {
  const data = await new ShopifyClient().pendingProduction();
  if (!data.orders.length) return data;
  const names = await prisma.order
    .findMany({
      where: { shopifyOrderId: { in: data.orders.map((o) => o.id.slice('shopify:'.length)) } },
      select: { shopifyOrderId: true, customerName: true },
    })
    .catch(() => []);
  const customers = new Map(names.map((row) => ['shopify:' + row.shopifyOrderId, row.customerName]));
  for (const o of data.orders) o.customer = customers.get(o.id);
  return data;
}

async function shopifyCatalog(): Promise<Catalog> {
  const config = await resolveShopifyConfig();
  if (!config) throw new Error('No Shopify store');
  const [rows, low] = await Promise.all([
    prisma.catalogItem.findMany({
      where: { type: 'product', status: 'active', shopifyVariantId: { not: null } },
      select: {
        id: true,
        title: true,
        sku: true,
        shopifyProductId: true,
        thumbnailUrl: true,
        imageUrl: true,
        sellingPrice: true,
      },
      orderBy: { title: 'asc' },
    }),
    listLowStockItems(prisma),
  ]);
  const href = (id: string | null) => shopifyAdminUrl(config.shop, 'products', id);
  return {
    items: rows.map((r) => ({
      id: r.id,
      channel: 'shopify',
      title: r.title.split(' — ')[0],
      variant: r.title.split(' — ').slice(1).join(' — '),
      sku: r.sku,
      image: r.thumbnailUrl || r.imageUrl,
      href: href(r.shopifyProductId),
      price: r.sellingPrice == null ? null : Number(r.sellingPrice),
    })),
    stock: low.map((r) => ({ ...r, href: href(r.shopifyProductId) })),
    warnings: rows.length ? [] : ['No Shopify products indexed yet. Check the sync in Settings.'],
  };
}
async function ebayCatalog(account: string): Promise<Catalog> {
  const result = await listActiveListings(account);
  return {
    items: result.listings.flatMap((l) =>
      (l.variations.length ? l.variations : [l]).map((v, index) => ({
        channel: 'ebay' as const,
        id: l.itemId + '-' + index,
        title: l.title,
        variant: 'variant' in v ? String(v.variant || '') : '',
        sku: v.sku,
        href: 'https://www.ebay.com/itm/' + l.itemId,
        price: v.currency === 'USD' && v.price > 0 ? v.price : null,
      })),
    ),
    warnings: result.truncated ? ['Only a portion of active eBay listings loaded.'] : [],
  };
}

export async function GET(request: Request) {
  const session = await requireSession();
  if (isUnauthorized(session)) return session;
  const params = new URL(request.url).searchParams;
  const source = params.get('source'),
    kind = params.get('kind');
  const account = session.email;
  if (!source || !['shopify', 'ebay', 'etsy'].includes(source) || !kind || !['queue', 'catalog'].includes(kind))
    return NextResponse.json({ error: 'Invalid request' }, { status: 400 });
  try {
    const data =
      kind === 'queue'
        ? await (source === 'shopify'
            ? shopifyOrders()
            : source === 'etsy'
              ? etsyQueue(account)
              : ebayQueue(account))
        : await (source === 'shopify'
            ? shopifyCatalog()
            : source === 'etsy'
              ? etsyCatalog(account)
              : ebayCatalog(account));
    return NextResponse.json(data, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch (e) {
    console.warn('Store read failed', source, kind, e instanceof Error ? e.name : 'request');
    return NextResponse.json({ error: 'Check connection or retry.' }, { status: 502 });
  }
}
