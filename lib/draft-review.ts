import { missingFieldLabels, REVIEW_LABEL } from './card-completeness';
import { reviewFlags, type ReviewFlag } from './card-drafts';
import type { CardItemWithImages } from './types';

export const APPROVAL_BATCH_SIZE = 200;

export function pendingDraft(card: CardItemWithImages) {
  return card.needsReview && !card.ebayItemId && !card.etsyListingId;
}

/** Combine specific draft problems with remaining required fields, without repeating them. */
export function draftIssues(card: CardItemWithImages, listingType: string | null) {
  const issues = reviewFlags(card, listingType);
  const covered = new Set([REVIEW_LABEL]);
  for (const flag of issues) {
    if (flag.level !== 'blocker') continue;
    if (flag.field === 'grade') { covered.add('Grade'); covered.add('Grader'); }
    if (flag.field === 'condition') covered.add('Condition');
    if (flag.field === 'sport') covered.add('Category');
    if (flag.field === 'listPrice') covered.add('Price');
    if (flag.field === 'title') covered.add('Title (over 80 characters)');
  }
  const missing = missingFieldLabels(card).filter((label) => !covered.has(label));
  if (missing.length) issues.unshift({ level: 'blocker', field: 'required', message: 'Missing ' + missing.join(', ') });
  return issues;
}

export interface ReviewRow {
  card: CardItemWithImages;
  number: number;
  pending: boolean;
  blocked: boolean;
  issues: ReviewFlag[];
}

export function reviewRows(cards: CardItemWithImages[], listingType: string): ReviewRow[] {
  return cards.map((card, index) => {
    const pending = pendingDraft(card);
    const issues = pending ? draftIssues(card, listingType) : [];
    return { card, number: index + 1, pending, issues, blocked: issues.some((flag) => flag.level === 'blocker') };
  });
}

export type ReviewFilter = 'all' | 'pending' | 'flagged' | 'blocked' | 'clear';

export function matchesFilter(row: ReviewRow, filter: ReviewFilter) {
  switch (filter) {
    case 'all': return true;
    case 'pending': return row.pending;
    case 'blocked': return row.blocked;
    case 'flagged': return row.issues.length > 0;
    case 'clear': return row.pending && row.issues.length === 0;
  }
}

export function searchRows(rows: ReviewRow[], search: string) {
  const terms = search.toLowerCase().trim().split(/\s+/).filter(Boolean);
  if (!terms.length) return rows;
  return rows.filter(({ card, number, issues }) => {
    const haystack = [card.title, card.name, card.year, card.brand, card.setName, card.cardNumber, card.category,
      card.team, card.subsetParallel, card.variation, card.attributes, card.certNo, card.conditionNotes,
      ...issues.map((issue) => issue.message)].join(' ').toLowerCase();
    return terms.every((term) => /^#\d+$/.test(term) ? number === Number(term.slice(1)) : haystack.includes(term));
  });
}

/** Resolve against the visible rows again at click time, even if the selection is stale. */
export function approvalIds(rows: ReviewRow[], selected: ReadonlySet<string>) {
  return rows.filter((row) => row.pending && !row.blocked && selected.has(row.card.id)).map((row) => row.card.id);
}
