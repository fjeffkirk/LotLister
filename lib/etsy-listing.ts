/** Pure Etsy listing helpers. Kept out of the API client so tests do not load Prisma. */

const WHEN_MADE: { min: number; value: string }[] = [
  { min: 2020, value: '2020_2026' },
  { min: 2010, value: '2010_2019' },
  { min: 2007, value: '2007_2009' },
  { min: 2000, value: '2000_2006' },
  { min: 1990, value: '1990s' },
  { min: 1980, value: '1980s' },
  { min: 1970, value: '1970s' },
  { min: 1960, value: '1960s' },
  { min: 1950, value: '1950s' },
  { min: 1940, value: '1940s' },
  { min: 1930, value: '1930s' },
  { min: 1920, value: '1920s' },
  { min: 1910, value: '1910s' },
  { min: 1900, value: '1900s' },
  { min: 1800, value: '1800s' },
  { min: 1700, value: '1700s' },
];

export function whenMadeFromYear(year: number | null | undefined): string {
  if (year === null || year === undefined || !Number.isFinite(year)) return '2020_2026';
  return WHEN_MADE.find((era) => year >= era.min)?.value ?? 'before_1700';
}

export function etsyTitle(title: string): string {
  const cleaned = title
    .replace(/[^\p{L}\p{N}\p{P}\p{Zs}™©®]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return (cleaned || 'Trading card').slice(0, 140);
}

export function plainDescription(html: string, fallback: string): string {
  const text = html
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return (text || fallback).slice(0, 5000);
}

/** Etsy allows 13 tags, each up to 20 characters, letters, numbers, spaces, and a few marks. */
export function etsyTags(parts: Array<string | number | null | undefined>): string[] {
  const tags: string[] = [];
  for (const part of parts) {
    if (part === null || part === undefined) continue;
    const tag = String(part)
      .replace(/[^\p{L}\p{N}\p{Zs}\-'™©®]/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 20);
    if (!tag) continue;
    if (tags.some((existing) => existing.toLowerCase() === tag.toLowerCase())) continue;
    tags.push(tag);
    if (tags.length === 13) break;
  }
  return tags;
}

export function shopFromEtsyPayload(body: unknown): { shopId: string; shopName: string } | null {
  if (!body || typeof body !== 'object') return null;
  const record = body as {
    shop_id?: number | string;
    shop_name?: string;
    results?: { shop_id?: number | string; shop_name?: string }[];
  };
  const shop = record.shop_id ? record : record.results?.find((item) => item.shop_id);
  if (!shop?.shop_id) return null;
  return { shopId: String(shop.shop_id), shopName: shop.shop_name?.trim() || 'Etsy shop' };
}

const ETSY_AD = /offsite_ads|prolist|googleads|search_ads|advertis/i;

/** Etsy Ads and Offsite Ads charged in this window, in dollars. Listing fees are not included. */
export function etsyAdCost(entries: { amount?: number; ledger_type?: string }[]): number {
  let cost = 0;
  for (const entry of entries) {
    if (!ETSY_AD.test(entry.ledger_type ?? '')) continue;
    const minor = Number(entry.amount);
    if (!Number.isFinite(minor)) continue;
    cost -= minor / 100;
  }
  return Math.round(cost * 100) / 100;
}

/** Item sales times the margin, minus Etsy ad cost. Shipping is not part of item sales. */
export function etsySalesProfit(merchandise: number, marginRate: number, adCost: number): { profit: number; itemCost: number } {
  const itemCost = Math.round(Math.max(0, merchandise) * (1 - marginRate) * 100) / 100;
  const profit = Math.round((merchandise - itemCost - adCost) * 100) / 100;
  return { profit, itemCost };
}

export interface EtsyMarginLine {
  amount: number;
  quantity?: number;
  sku?: string | null;
  title?: string | null;
  options?: string;
}

type MarginEntry = { key: string; rate: number; sellingPrice?: number; caddySize?: string; combinedCaddy?: boolean; options?: string };

export interface MarginCatalog {
  bySku: Map<string, MarginEntry>;
  titles: MarginEntry[];
}

export function normalizeMatchKey(value: string): string {
  return value.trim().toLowerCase().replace(/[^a-z0-9]+/g, ' ').replace(/\s+/g, ' ').trim();
}

/** The current combined Caddy has the size in its variant, whereas older marketplace
 * listing titles put it immediately after the brand. Never match covers, loaded
 * bundles, refill kits, or the distinct Omega Stacked to a plain Caddy.
 */
function caddyIdentity(title: string): { size: string; combined: boolean; options: string } | null {
  const combined = title.match(/^card caddy daddy trading card supply organizer\s+([–—-])\s+(standard|mini|mega|omega)\s*\/\s*(.+)$/i);
  if (combined) return { size: combined[2].toLowerCase(), combined: true, options: normalizeMatchKey(combined[3]) };
  const legacy = title.match(/^(?:original\s+)?card caddy daddy(?:\s+(standard|mini|mega|omega))?[,\s–—-]+(.*)$/i);
  if (!legacy || /\b(stacked|covers?|refill|loaded|bundle)\b/i.test(title)) return null;
  // A generic legacy title without a size is not a safe alias.
  if (!legacy[1]) return null;
  return { size: legacy[1].toLowerCase(), combined: false, options: normalizeMatchKey(legacy[2].split(/[—–]/).pop() || '') };
}

/** Catalog entries carry the configured product margin and regular unit price. */
export function buildMarginCatalog(
  products: { sku?: string | null; title?: string | null; marginPercent?: number | null; sellingPrice?: number | null }[],
): MarginCatalog {
  const bySku = new Map<string, MarginEntry>();
  const titles: MarginEntry[] = [];
  for (const product of products) {
    if (product.marginPercent == null || !Number.isFinite(product.marginPercent)) continue;
    const key = product.title ? normalizeMatchKey(product.title) : '';
    const identity = product.title ? caddyIdentity(product.title) : null;
    const entry: MarginEntry = {
      key,
      rate: Math.max(0, Math.min(100, product.marginPercent)) / 100,
      ...(product.sellingPrice != null && Number.isFinite(product.sellingPrice) && product.sellingPrice > 0 ? { sellingPrice: product.sellingPrice } : {}),
      ...(identity ? { caddySize: identity.size, combinedCaddy: identity.combined, options: identity.options } : {}),
    };
    if (product.sku?.trim()) bySku.set(normalizeMatchKey(product.sku), entry);
    if (key) titles.push(entry);
  }
  titles.sort((a, b) => b.key.length - a.key.length);
  return { bySku, titles };
}

/** Avoid selecting a random variant with a different margin. For the combined
 * Caddy use the explicit option, otherwise matching variants must agree in rate.
 * A uniquely closest price can identify the reference cost when no option exists.
 */
function chooseEntry(entries: MarginEntry[], line: EtsyMarginLine): MarginEntry | undefined {
  if (!entries.length) return undefined;
  if (entries.length === 1) return entries[0];
  const options = normalizeMatchKey(line.options || '');
  const exactOption = options ? entries.filter((entry) => entry.options === options) : [];
  const containedOptions = options ? entries.filter((entry) => entry.options && (' ' + options + ' ').includes(' ' + entry.options + ' ')) : [];
  const longestOption = Math.max(0, ...containedOptions.map((entry) => entry.options?.length ?? 0));
  const optionMatches = exactOption.length ? exactOption : containedOptions.filter((entry) => entry.options?.length === longestOption);
  if (optionMatches.length === 1) return optionMatches[0];
  if (optionMatches.length > 1) entries = optionMatches;
  if (!entries.every((entry) => entry.rate === entries[0].rate)) return undefined;
  const unitPrice = line.amount / Math.max(1, line.quantity ?? 1);
  const ranked = entries.filter((entry) => entry.sellingPrice != null).sort((a, b) => Math.abs(a.sellingPrice! - unitPrice) - Math.abs(b.sellingPrice! - unitPrice));
  if (ranked.length === 1 || (ranked.length > 1 && Math.abs(ranked[0].sellingPrice! - unitPrice) < Math.abs(ranked[1].sellingPrice! - unitPrice))) return ranked[0];
  const price = entries.every((entry) => entry.sellingPrice === entries[0].sellingPrice) ? entries[0].sellingPrice : undefined;
  return { ...entries[0], sellingPrice: price };
}

export function marginRateForLine(
  line: EtsyMarginLine,
  catalog: MarginCatalog,
  fallbackRate: number,
): { rate: number; matched: boolean; sellingPrice?: number } {
  const result = (entry: MarginEntry | undefined) => entry ? { rate: entry.rate, matched: true, sellingPrice: entry.sellingPrice } : { rate: fallbackRate, matched: false };
  const sku = line.sku ? normalizeMatchKey(line.sku) : '';
  if (sku && catalog.bySku.has(sku)) return result(catalog.bySku.get(sku));
  const title = line.title ? normalizeMatchKey(line.title) : '';
  if (!title) return result(undefined);
  const exact = catalog.titles.filter((item) => item.key === title);
  if (exact.length) return result(chooseEntry(exact, line));
  const identity = line.title ? caddyIdentity(line.title) : null;
  if (identity) {
    const sameSize = catalog.titles.filter((item) => item.caddySize === identity.size);
    const combined = sameSize.filter((item) => item.combinedCaddy);
    // Current combined product supersedes old stand-alone Caddy titles on other marketplaces.
    if (combined.length || sameSize.length) return result(chooseEntry(combined.length ? combined : sameSize, line));
  }
  const contained = catalog.titles.filter((item) => item.key.length >= 12 && (' ' + title + ' ').includes(' ' + item.key + ' '));
  const longest = contained[0]?.key.length;
  return result(chooseEntry(contained.filter((item) => item.key.length === longest), line));
}

/** Estimate original product cost independently from net merchandise revenue.
 * Ads are shop-wide expense for the selected range, not a cost assigned to a particular sale.
 */
export function marketplaceItemCost(line: EtsyMarginLine, catalog: MarginCatalog, fallbackRate: number) {
  const found = marginRateForLine(line, catalog, fallbackRate);
  const quantity = Math.max(1, line.quantity ?? 1);
  const reference = found.sellingPrice != null ? found.sellingPrice * quantity : Math.max(0, line.amount);
  return { cost: reference * (1 - found.rate), matched: found.matched };
}

export function etsyRangeProfit(
  receipts: { merchandise: number; lines: EtsyMarginLine[]; shipping?: number }[],
  catalog: MarginCatalog,
  fallbackRate: number,
  adCost: number,
  platformFees = 0,
  averageFreeShippingCost = 0,
): { profit: number; productProfit: number; itemCost: number; postage: number; marginPercent: number; marginSource: 'product' | 'default' | 'mixed' } {
  let merchandise = 0;
  let cost = 0;
  let postage = 0;
  let matched = false;
  let unmatched = false;
  for (const receipt of receipts) {
    const base = Math.max(0, receipt.merchandise);
    merchandise += base;
    const priced = receipt.lines.filter((line) => line.amount > 0);
    const source = priced.length > 0 ? priced : [{ amount: base, sku: receipt.lines[0]?.sku, title: receipt.lines[0]?.title }];
    for (const line of source) {
      const found = marketplaceItemCost(line, catalog, fallbackRate);
      cost += found.cost;
      if (found.matched) matched = true;
      else unmatched = true;
    }
    // Buyer-paid postage is assumed break-even until matched label data is available.
    if (receipt.shipping != null && receipt.shipping < 0.01 && receipt.lines.length) postage += Math.max(0, averageFreeShippingCost);
  }
  const round = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
  const itemCost = round(cost);
  const productProfit = round(merchandise - itemCost);
  const profit = round(productProfit - adCost - platformFees - postage);
  const marginPercent = merchandise > 0 ? Math.round((productProfit / merchandise) * 1000) / 10 : Math.round(fallbackRate * 1000) / 10;
  const marginSource = matched && unmatched ? 'mixed' : matched ? 'product' : 'default';
  return { profit, productProfit, itemCost, postage: round(postage), marginPercent, marginSource };
}

/** Non-ad fee debits/credits; do not treat sales, deposits, taxes or ad charges as fees. */
const ETSY_PLATFORM_FEE = /^(?:transaction_fee|shipping_transaction_fee|payment_processing_fee|processing_fee|listing_fee|renew_sold|renew_expired|auto_renew_sold)(?:_refund|_credit)?$/i;
export function etsyPlatformCost(entries: { amount?: number; ledger_type?: string }[]): number {
  let total = 0;
  for (const entry of entries) {
    if (!ETSY_PLATFORM_FEE.test(entry.ledger_type ?? '')) continue;
    const amount = Number(entry.amount);
    if (Number.isFinite(amount)) total -= amount / 100;
  }
  return Math.round(total * 100) / 100;
}

export function etsyMoney(value: { amount?: number; divisor?: number } | null | undefined): number {
  if (!value || !value.divisor) return 0;
  const amount = Number(value.amount);
  const divisor = Number(value.divisor);
  if (!Number.isFinite(amount) || !Number.isFinite(divisor) || divisor === 0) return 0;
  return amount / divisor;
}

export function etsyErrorText(status: number, body: string): string {
  let message = '';
  try {
    const parsed = JSON.parse(body) as { error?: unknown; message?: unknown };
    if (typeof parsed.error === 'string') message = parsed.error;
    else if (Array.isArray(parsed.error)) {
      message = parsed.error
        .map((item) => {
          if (typeof item === 'string') return item;
          if (item && typeof item === 'object' && 'message' in item) return String((item as { message: unknown }).message);
          return '';
        })
        .filter(Boolean)
        .join(' ');
    } else if (typeof parsed.message === 'string') message = parsed.message;
  } catch {
    message = '';
  }
  const text = (message || body).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  return text ? `Etsy error ${status}: ${text.slice(0, 400)}` : `Etsy request failed (${status})`;
}
