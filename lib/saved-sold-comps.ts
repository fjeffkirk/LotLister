import type { CardItem } from '@prisma/client';
import { parseDraftPatch, readPriceComps, readReviewNotes, type SoldCompEvidence } from './card-drafts';
import { GRADED_CONDITION_TYPE, RAW_CONDITION_TYPE } from './card-fields';
import prisma from './prisma';
import { searchRecentSales } from './sold-comps';
import { CONDITION_OPTIONS, type CardItemWithImages } from './types';

const identity = {
  category: true, year: true, brand: true, setName: true, name: true, cardNumber: true,
  subsetParallel: true, variation: true, attributes: true, team: true, itemSpecifics: true,
  conditionType: true, condition: true, grader: true, grade: true, conditionNotes: true,
} as const;
type Identity = Pick<CardItem, keyof typeof identity>;
type Candidate = Identity & Pick<CardItem, 'id' | 'priceComps' | 'reviewNotes'>;

function norm(value: unknown): string {
  return typeof value === 'string' ? value.trim().replace(/\s+/g, ' ').toLowerCase() : '';
}

// Keep parallel, print run, autographs and variant details separate. Only the
// individual copy number can differ between two cards from the same print run.
function identityKey(card: Identity): string | null {
  const required = [card.category, card.brand, card.setName, card.name, card.cardNumber, card.subsetParallel];
  if (!Number.isInteger(card.year) || !required.every(norm)) return null;
  const graded = card.conditionType === GRADED_CONDITION_TYPE;
  if (graded) {
    if (!norm(card.grader) || !norm(card.grade)) return null;
  } else if (card.conditionType !== RAW_CONDITION_TYPE ||
      !(CONDITION_OPTIONS as readonly string[]).includes(card.condition)) return null;

  const attributes = norm(card.attributes).replace(/\b\d+\s*\/\s*(?=\d+\b)/g, '/')
    .split(',').map(norm).filter(Boolean).sort();
  const specifics: [string, string[]][] = [];
  if (card.itemSpecifics) {
    try {
      const data = JSON.parse(card.itemSpecifics);
      if (!data || Array.isArray(data) || typeof data !== 'object') return null;
      for (const [name, values] of Object.entries(data)) {
        if (!Array.isArray(values) || !values.every(norm)) return null;
        specifics.push([norm(name), values.map(norm).sort()]);
      }
      specifics.sort(([a], [b]) => a.localeCompare(b));
    } catch { return null; }
  }
  return JSON.stringify([
    card.year, ...required.map(norm), norm(card.variation), norm(card.team), attributes,
    specifics, norm(card.conditionNotes), graded ? [norm(card.grader), norm(card.grade)] : card.condition,
  ]);
}

// Treat each eBay item as one piece of evidence, even if multiple drafts
// cite the listing with different tracking parameters. Never use salePrice.
function evidenceId(comp: SoldCompEvidence, now: number): string | null {
  if (comp?.matchQuality !== 'exact' || comp.status !== 'sold' || comp.currency !== 'USD' ||
      !Number.isFinite(comp.price) || comp.price <= 0 || !norm(comp.title) || !norm(comp.source) ||
      norm(comp.source) === 'unknown' || typeof comp.url !== 'string' || typeof comp.soldDate !== 'string') return null;
  const item = /^https:\/\/(?:www\.)?ebay\.com\/itm\/(?:[^/?#\s]+\/)?(\d{9,15})\/?(?:[?#]\S*)?$/i.exec(comp.url);
  const sold = Date.parse(comp.soldDate + 'T00:00:00Z');
  if (!item || !Number.isFinite(sold) || new Date(sold).toISOString().slice(0, 10) !== comp.soldDate ||
      sold > now || now - sold >= 366 * 86_400_000) return null;
  return item[1];
}

export async function savedExactSales(
  accountId: string, card: Identity, excludeId?: string, now = Date.now()
): Promise<SoldCompEvidence[]> {
  const key = identityKey(card);
  if (!accountId || !key) return [];
  const candidates: Candidate[] = await prisma.cardItem.findMany({
    where: {
      lot: { userEmail: accountId }, priceComps: { not: null },
      ...(excludeId ? { id: { not: excludeId } } : {}),
      year: card.year, category: card.category,
      name: { equals: card.name, mode: 'insensitive' },
      cardNumber: { equals: card.cardNumber, mode: 'insensitive' },
    },
    select: { ...identity, id: true, priceComps: true, reviewNotes: true },
  });
  const items = new Map<string, SoldCompEvidence>();
  for (const other of candidates) {
    if (identityKey(other) !== key) continue;
    const { aiValues, uncertain } = readReviewNotes(other);
    if (uncertain.length) continue;
    // A manual correction to the source card might have left sales for its old identity.
    if (Object.keys(identity).some((k) => Object.hasOwn(aiValues, k) && aiValues[k] !== other[k as keyof Identity])) continue;
    for (const comp of readPriceComps(other)) {
      const id = evidenceId(comp, now);
      if (!id) continue;
      const previous = items.get(id);
      if (!previous || previous.soldDate < comp.soldDate) items.set(id, comp);
    }
  }
  return [...items.values()].sort((a, b) => b.soldDate.localeCompare(a.soldDate)).slice(0, 3);
}

export async function searchCardSales(accountId: string, card: CardItemWithImages) {
  const live = await searchRecentSales(card);
  if (live.sales.length) return { ...live, source: 'ebay_marketplace_insights' as const };
  // Read the stored evidence from this account, never from an HTTP request body.
  const saved = await savedExactSales(accountId, card);
  if (!saved.length) return { ...live, source: 'ebay_marketplace_insights' as const };
  return {
    source: 'saved_sold_comps' as const,
    searchUrl: live.searchUrl,
    message: 'Showing previously saved exact eBay sales from your workspace.',
    sales: saved.map((sale) => ({ ...sale, soldAt: sale.soldDate })),
  };
}

/** Reuse evidence on first identification only. Leave any seller price untouched. */
export async function freshDraftEvidence(accountId: string, card: CardItem, write: Record<string, unknown>) {
  if (card.priceComps != null || card.suggestedPrice != null || identityKey(card) ||
      !Object.keys(identity).some((k) => k in write)) return null;
  const sales = await savedExactSales(accountId, { ...card, ...write }, card.id);
  if (!sales.length) return null;
  const prices = sales.map((sale) => sale.price).sort((a, b) => a - b);
  const mid = Math.floor(prices.length / 2);
  const median = prices.length === 2 ? (prices[0] + prices[1]) / 2 : prices[mid];
  const result = parseDraftPatch({ priceComps: sales, suggestedPrice: Math.round(median * 100) / 100 });
  return result.errors.length ? null : result.data;
}
