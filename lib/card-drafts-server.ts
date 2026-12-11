import prisma from './prisma';
import { cardVersion, changedColumns, draftFieldValues, MAX_DRAFT_BATCH, parseDraftPatch } from './card-drafts';

export interface DraftUpdateInput {
  cardId: string;
  expectedVersion: string;
  fields: Record<string, unknown>;
}

export type DraftUpdateStatus = 'saved' | 'unchanged' | 'conflict' | 'invalid' | 'listed' | 'not_found';

export interface DraftUpdateOutcome {
  cardId: string;
  status: DraftUpdateStatus;
  version?: string;
  needsReview?: boolean;
  fields?: Record<string, unknown>;
  changed?: string[];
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

  const lot = await prisma.lot.findFirst({ where: { id: lotId, userEmail: accountId }, select: { id: true } });
  if (!lot) throw new Error('Lot not found');

  const cards = await prisma.cardItem.findMany({ where: { id: { in: ids }, lotId } });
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
    const { data, errors } = parseDraftPatch(update.fields);
    if (errors.length) {
      results.push({ cardId: card.id, status: 'invalid', version: cardVersion(card), errors });
      continue;
    }
    const changed = changedColumns(card as unknown as Record<string, unknown>, data);
    const current = { cardId: card.id, version: cardVersion(card), needsReview: card.needsReview, fields: draftFieldValues(card) };
    if (update.expectedVersion !== cardVersion(card)) {
      results.push(changed.length === 0
        ? { ...current, status: 'unchanged' }
        : { ...current, status: 'conflict', errors: ['This card changed since you read it. Read it again with lots_get and re-check before saving.'] });
      continue;
    }
    if (changed.length === 0) {
      results.push({ ...current, status: 'unchanged' });
      continue;
    }
    const written = await prisma.cardItem.updateMany({
      where: { id: card.id, lotId, updatedAt: card.updatedAt, ebayItemId: null, etsyListingId: null, NOT: { status: 'Exported' } },
      data: { ...data, needsReview: true },
    });
    const saved = await prisma.cardItem.findUnique({ where: { id: card.id } });
    if (written.count !== 1 || !saved) {
      results.push({
        cardId: card.id,
        status: saved && isListed(saved) ? 'listed' : 'conflict',
        ...(saved ? { version: cardVersion(saved), needsReview: saved.needsReview, fields: draftFieldValues(saved) } : {}),
        errors: ['This card changed while saving. Read it again before retrying.'],
      });
      continue;
    }
    results.push({
      cardId: saved.id,
      status: 'saved',
      version: cardVersion(saved),
      needsReview: saved.needsReview,
      fields: draftFieldValues(saved),
      changed: Object.keys(update.fields).filter((field) => update.fields[field] !== undefined),
    });
  }
  return { lotId, results };
}
