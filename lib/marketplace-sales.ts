/**
 * Unique collectibles are separate from catalog-product contribution profit.
 * Prefer listing identity/category and catalog evidence. Recognize conservative
 * trading-card title conventions; anything not identified is excluded and reported.
 */
import { marginRateForLine, type EtsyMarginLine, type MarginCatalog } from './etsy-listing';

export type MarketplaceSaleKind = 'card' | 'product' | 'unclassified';
const UNIQUE_CARD_CATEGORIES = new Set(['261328', '183454', '183050']);
const cardBrand = /\b(topps|bowman|panini|upper deck|fleer|donruss|skybox|score|leaf|select|prizm|finest|pokemon|pokémon|magic the gathering|yugioh|yu-gi-oh|lorcana|one piece|kayou|t206|t205)\b/i;
const accessory = /\b(card caddy daddy|box buddy|omega stacked|penny sleeves?|top\s*loaders?|card savers?|card holders?|slab guards?|slab protectors?|display (?:case|stand|tray|frame|riser)|storage boxes?|card dividers?|deck box|box cutter|3d (?:design|print(?:ing)?|stadium)|shadow box|binder|magnetic one-touch)\b/i;

export function marketplaceSaleKind(
  line: EtsyMarginLine & { categoryId?: string | null; knownCard?: boolean; knownProduct?: boolean },
  catalog: MarginCatalog,
  fallbackRate: number,
): MarketplaceSaleKind {
  if (line.knownCard || (line.categoryId && UNIQUE_CARD_CATEGORIES.has(line.categoryId))) return 'card';
  const title = line.title || '';
  // Exact catalog matches take precedence over descriptive card vocabulary.
  if (line.knownProduct || marginRateForLine(line, catalog, fallbackRate).matched) return 'product';
  // A card brand alone is insufficient, e.g. a Pokemon display case.
  const cardSpecific = /(?:#\s*[a-z0-9-]+|\b(?:rookie|rc|auto(?:graph)?|refractor|parallel|serial|gem mint|graded|psa\s*[0-9]|bgs\s*[0-9]|sgc\s*[0-9]|card lot|trading card lot)\b|\b\d+\/\d+\b)/i.test(title);
  const year = /\b(?:18|19|20)\d{2}\b/.test(title);
  if (/^\s*(?:18|19|20)\d{2}\b/.test(title) && cardBrand.test(title) && cardSpecific) return 'card';
  if (accessory.test(title)) return 'product';
  if (cardBrand.test(title) && (cardSpecific || year)) return 'card';
  if (cardSpecific && (year || /\b(?:PSA|BGS|SGC|CGC)\s*\d+/i.test(title))) return 'card';
  return 'unclassified';
}

/** Allocate merchandise and order-level refunds/fees to sale classes using the
 * actual line values as weights, rather than assigning card acquisition cost.
 */
export function allocateMarketplaceSales(
  lines: (EtsyMarginLine & { kind: MarketplaceSaleKind })[],
  merchandise: number,
  refund = 0,
) {
  const sums = { card: 0, product: 0, unclassified: 0 };
  const gross = Math.max(0, merchandise);
  const total = lines.reduce((n, l) => n + Math.max(0, l.amount), 0);
  if (!total) {
    sums.unclassified = gross;
  } else {
    for (const line of lines) sums[line.kind] += gross * Math.max(0, line.amount) / total;
  }
  const share = gross > 0 ? sums.product / gross : 0;
  const netScale = gross > 0 ? Math.max(0, gross - Math.max(0, refund)) / gross : 0;
  return {
    productSales: sums.product,
    cardSales: sums.card * netScale,
    unclassifiedSales: sums.unclassified * netScale,
    excludedGrossSales: sums.card + sums.unclassified,
    productShare: share,
  };
}

export function productExpenseShare(productSales: number, excludedSales: number) {
  const total = productSales + excludedSales;
  return total > 0 ? productSales / total : 1;
}
