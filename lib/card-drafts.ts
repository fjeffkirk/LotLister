import type { CardItem } from '@prisma/client';
import { TITLE_MAX_LENGTH } from './card-completeness';
import { GRADED_CONDITION_TYPE, parseFieldValue, RAW_CONDITION_TYPE } from './card-fields';
import { updateCardItemSchema } from './validation';

/** Draft field names exposed to ChatGPT, and the CardItem column each one writes. */
export const DRAFT_FIELD_COLUMNS = {
  title: 'title',
  player: 'name',
  year: 'year',
  brand: 'brand',
  set: 'setName',
  cardNumber: 'cardNumber',
  team: 'team',
  parallel: 'subsetParallel',
  variation: 'variation',
  attributes: 'attributes',
  description: 'description',
  graded: 'conditionType',
  grader: 'grader',
  grade: 'grade',
  certNumber: 'certNo',
  condition: 'condition',
  suggestedPrice: 'salePrice',
} as const;

export type DraftField = keyof typeof DRAFT_FIELD_COLUMNS;
export const DRAFT_FIELDS = Object.keys(DRAFT_FIELD_COLUMNS) as DraftField[];
export const MAX_DRAFT_BATCH = 25;

type DraftCard = Pick<CardItem, 'title' | 'name' | 'year' | 'brand' | 'setName' | 'cardNumber' | 'team' | 'subsetParallel'
  | 'variation' | 'attributes' | 'description' | 'conditionType' | 'grader' | 'grade' | 'certNo' | 'condition' | 'salePrice'>;

/** The card's editable values, under the draft field names. */
export function draftFieldValues(card: DraftCard): Record<DraftField, unknown> {
  return {
    title: card.title,
    player: card.name,
    year: card.year,
    brand: card.brand,
    set: card.setName,
    cardNumber: card.cardNumber,
    team: card.team,
    parallel: card.subsetParallel,
    variation: card.variation,
    attributes: card.attributes,
    description: card.description,
    graded: card.conditionType === GRADED_CONDITION_TYPE,
    grader: card.grader,
    grade: card.grade,
    certNumber: card.certNo,
    condition: card.condition || null,
    suggestedPrice: card.salePrice,
  };
}

/** Optimistic-concurrency token for a card. Any website or ChatGPT save changes it. */
export function cardVersion(card: { updatedAt: Date }): string {
  return card.updatedAt.toISOString();
}

/**
 * Turns a draft patch into CardItem column values with the website's own parsers and schema.
 * Omitted fields are not touched. null clears a field; condition null means "not judged".
 */
export function parseDraftPatch(patch: Record<string, unknown>): { data: Record<string, unknown>; errors: string[] } {
  const data: Record<string, unknown> = {};
  const errors: string[] = [];
  for (const [field, value] of Object.entries(patch)) {
    if (!(field in DRAFT_FIELD_COLUMNS)) {
      errors.push(`${field} cannot be edited here`);
      continue;
    }
    if (value === undefined) continue;
    const column = DRAFT_FIELD_COLUMNS[field as DraftField];
    if (field === 'graded') {
      if (typeof value !== 'boolean') {
        errors.push('graded must be true or false');
        continue;
      }
      data.conditionType = value ? GRADED_CONDITION_TYPE : RAW_CONDITION_TYPE;
      data.graded = value;
      continue;
    }
    if (field === 'condition' && value === null) {
      data.condition = '';
      continue;
    }
    const parsed = parseFieldValue(column, value);
    if (parsed === undefined) {
      errors.push(invalidMessage(field as DraftField, value));
      continue;
    }
    if (field === 'title' && typeof parsed === 'string' && parsed.length > TITLE_MAX_LENGTH) {
      errors.push(`title is ${parsed.length} characters; eBay allows ${TITLE_MAX_LENGTH}`);
      continue;
    }
    data[column] = parsed;
  }
  if (errors.length === 0) {
    const checked = updateCardItemSchema.strict().safeParse(data);
    if (!checked.success) errors.push(...checked.error.errors.map((issue) => `${issue.path.join('.') || 'patch'}: ${issue.message}`));
  }
  return { data, errors };
}

function invalidMessage(field: DraftField, value: unknown): string {
  const text = typeof value === 'string' ? `"${value}"` : JSON.stringify(value);
  if (field === 'suggestedPrice') return `suggestedPrice ${text} is not a price; use a number like 4.99, or leave it out`;
  if (field === 'year') return `year ${text} is not a 4-digit year`;
  if (field === 'grade') return `grade ${text} is not a grade from 1 to 10 (halves allowed)`;
  if (field === 'grader') return `grader ${text} is not a grading company LotLister knows (for example PSA, BGS, SGC, CGC)`;
  if (field === 'condition') return `condition ${text} is not one of: Near mint or better, Excellent, Very good, Poor; or null when you cannot tell`;
  return `${field} ${text} is not valid`;
}

/** Columns in data whose value differs from the card. */
export function changedColumns(card: Record<string, unknown>, data: Record<string, unknown>): string[] {
  return Object.keys(data).filter((column) => {
    const before = card[column] ?? null;
    const after = data[column] ?? null;
    return before !== after;
  });
}
