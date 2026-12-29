import prisma from './prisma';
import { freshDraftEvidence } from './saved-sold-comps';
import { DEFAULT_LISTING_TYPE } from './types';
import { cardVersion, draftFieldValues, MAX_DRAFT_BATCH, parseDraftPatch, planDraftWrite, reviewFlags } from './card-drafts';
import { invalidateCardPreviews } from './card-listing-flow';

export interface DraftUpdateInput {
  cardId: string;
  expectedVersion: string;
  fields: Record<string, unknown>;
  /** Draft fields ChatGPT may replace even though someone else filled them. */
  overwrite?: string[];
  /** Fields ChatGPT could not verify from the photos, with why. Replaces the card's previous list. */
  uncertain?: { field: string; reason: string }[];
}

export type DraftUpdateStatus = 'saved' | 'unchanged' | 'conflict' | 'invalid' | 'listed' | 'not_found';

export interface DraftUpdateOutcome {
  cardId: string;
  status: DraftUpdateStatus;
  version?: string;
  needsReview?: boolean;
  fields?: Record<string, unknown>;
  changed?: string[];
  kept?: { field: string; current: unknown; proposed: unknown }[];
  titleGenerated?: boolean;
  flags?: ReturnType<typeof reviewFlags>;
  warnings?: string[];
  errors?: string[];
}

function isListed(card: { ebayItemId: string | null; etsyListingId: string | null; status: string }): boolean {
  return Boolean(card.ebayItemId || card.etsyListingId || card.status === 'Exported');
}

/**
 * Saves ChatGPT draft edits on cards in one lot owned by accountId. Each card is a compare-and-set on its
 * version, so a newer website edit is never overwritten. Saved cards wait for the seller's approval.
 */
export async function applyDraftUpdates(accountId: string, lotId: string, updates: DraftUpdateInput[]): Promise<{
  lotId: string;
  results: DraftUpdateOutcome[];
}> {
  if (updates.length === 0 || updates.length > MAX_DRAFT_BATCH) {
    throw new Error(`Send between 1 and ${MAX_DRAFT_BATCH} cards per call`);
  }
  const ids = updates.map((update) => update.cardId);
  if (new Set(ids).size !== ids.length) throw new Error('Each card can appear only once per call');

  const lot = await prisma.lot.findFirst({
    where: { id: lotId, userEmail: accountId },
    select: { id: true, exportProfile: { select: { listingType: true } } },
  });
  if (!lot) throw new Error('Lot not found');
  const lotListingType = lot.exportProfile?.listingType ?? DEFAULT_LISTING_TYPE;

  const cards = await prisma.cardItem.findMany({ where: { id: { in: ids }, lotId }, include: { images: true } });
  const byId = new Map(cards.map((card) => [card.id, card]));
  const results: DraftUpdateOutcome[] = [];

  for (const update of updates) {
    const card = byId.get(update.cardId);
    if (!card) {
      results.push({ cardId: update.cardId, status: 'not_found', errors: ['That card is not in this lot'] });
      continue;
    }
    if (isListed(card)) {
      results.push({ cardId: card.id, status: 'listed', errors: ['This card is already listed, so its draft cannot change'] });
      continue;
    }
    const current = {
      cardId: card.id,
      version: cardVersion(card),
      needsReview: card.needsReview,
      fields: draftFieldValues(card),
      flags: reviewFlags(card, lotListingType),
    };
    const { data, errors } = parseDraftPatch(update.fields);
    if (errors.length) {
      results.push({ ...current, status: 'invalid', errors });
      continue;
    }
    const plan = planDraftWrite(card as typeof card & Record<string, unknown>, data, {
      overwrite: update.overwrite,
      uncertain: update.uncertain,
      lotListingType,
    });
    if (plan.errors.length) {
      results.push({ ...current, status: 'invalid', kept: plan.kept, errors: plan.errors });
      continue;
    }
    const autoFields: string[] = [];
    if (update.expectedVersion === cardVersion(card) && !('priceComps' in update.fields) &&
        !('suggestedPrice' in update.fields) && !plan.kept.length && !plan.reviewNotes.uncertain.length) {
      const evidence = await freshDraftEvidence(accountId, card, plan.write).catch(() => {
        plan.warnings.push('Could not check previously saved sales. No automatic suggestion was added.');
        return null;
      });
      if (evidence) {
        Object.assign(plan.write, evidence);
        Object.assign(plan.reviewNotes.aiValues, evidence);
        autoFields.push('priceComps', 'suggestedPrice');
        plan.warnings.push('Suggested price uses the median of exact eBay sales saved in your workspace. Your listing price was left as entered.');
      }
    }
    const notesText = JSON.stringify(plan.reviewNotes);
    const nothingToWrite = Object.keys(plan.write).length === 0 && notesText === (card.reviewNotes ?? JSON.stringify({ aiValues: {}, uncertain: [] }));
    if (update.expectedVersion !== cardVersion(card)) {
      results.push(nothingToWrite
        ? { ...current, status: 'unchanged', kept: plan.kept }
        : { ...current, status: 'conflict', errors: ['This card changed since you read it. Read it again with lots_get and re-check before saving.'] });
      continue;
    }
    if (nothingToWrite) {
      results.push({ ...current, status: 'unchanged', kept: plan.kept, warnings: plan.warnings });
      continue;
    }
    const written = await prisma.cardItem.updateMany({
      where: { id: card.id, lotId, updatedAt: card.updatedAt, ebayItemId: null, etsyListingId: null, NOT: { status: 'Exported' } },
      data: { ...plan.write, reviewNotes: notesText, needsReview: true },
    });
    const saved = await prisma.cardItem.findUnique({ where: { id: card.id }, include: { images: true } });
    if (written.count !== 1 || !saved) {
      results.push({
        cardId: card.id,
        status: saved && isListed(saved) ? 'listed' : 'conflict',
        ...(saved ? { version: cardVersion(saved), needsReview: saved.needsReview, fields: draftFieldValues(saved) } : {}),
        errors: ['This card changed while saving. Read it again before retrying.'],
      });
      continue;
    }
    const changedFields = Object.keys(update.fields).filter((field) => update.fields[field] !== undefined && !plan.kept.some((item) => item.field === field));
    changedFields.push(...autoFields);
    await invalidateCardPreviews(lotId, [saved.id]);
    results.push({
      cardId: saved.id,
      status: 'saved',
      version: cardVersion(saved),
      needsReview: saved.needsReview,
      fields: draftFieldValues(saved),
      changed: plan.titleGenerated ? [...changedFields, 'title'] : changedFields,
      kept: plan.kept,
      titleGenerated: plan.titleGenerated,
      flags: reviewFlags(saved, lotListingType),
      warnings: plan.warnings,
    });
  }
  return { lotId, results };
}
