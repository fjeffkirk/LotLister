import type { CardItem } from '@prisma/client';
import { isMandatoryFieldEmpty } from './card-completeness';
import { cardListingType, DEFAULT_SUBSET, GRADED_CONDITION_TYPE, parseFieldValue, RAW_CONDITION_TYPE } from './card-fields';
import { composeCardTitle, titleProblems } from './card-title';
import { generateAutoTitle } from './card-fields';
import { updateCardItemSchema } from './validation';
import type { CardItemWithImages } from './types';

/** Draft field names exposed to ChatGPT, and the CardItem column each one writes. */
export const DRAFT_FIELD_COLUMNS = {
  title: 'title',
  player: 'name',
  year: 'year',
  sport: 'category',
  brand: 'brand',
  set: 'setName',
  cardNumber: 'cardNumber',
  team: 'team',
  parallel: 'subsetParallel',
  variation: 'variation',
  attributes: 'attributes',
  itemSpecifics: 'itemSpecifics',
  description: 'description',
  graded: 'conditionType',
  grader: 'grader',
  grade: 'grade',
  certNumber: 'certNo',
  condition: 'condition',
  conditionNotes: 'conditionNotes',
  ebayCategoryId: 'ebayCategoryId',
  listingType: 'listingType',
  quantity: 'quantity',
  listPrice: 'salePrice',
  suggestedPrice: 'suggestedPrice',
  priceComps: 'priceComps',
} as const;

export type DraftField = keyof typeof DRAFT_FIELD_COLUMNS;
export const DRAFT_FIELDS = Object.keys(DRAFT_FIELD_COLUMNS) as DraftField[];
export const MAX_DRAFT_BATCH = 25;
const COLUMN_FIELD = Object.fromEntries(Object.entries(DRAFT_FIELD_COLUMNS).map(([field, column]) => [column, field])) as Record<string, DraftField>;

export interface SoldCompEvidence {
  url: string;
  title: string;
  soldDate: string;
  price: number;
  currency: 'USD';
  status: 'sold';
  matchQuality: 'exact' | 'close' | 'loose';
  source: string;
  notes?: string;
}

export interface ReviewNotes {
  /** Value ChatGPT last wrote per column. A column the seller changed afterwards no longer matches. */
  aiValues: Record<string, unknown>;
  uncertain: { field: string; reason: string }[];
}

export interface ReviewFlag {
  field: string;
  level: 'blocker' | 'check';
  message: string;
}

type DraftCard = Pick<CardItem, 'title' | 'name' | 'year' | 'category' | 'brand' | 'setName' | 'cardNumber' | 'team' | 'subsetParallel'
  | 'variation' | 'attributes' | 'itemSpecifics' | 'description' | 'conditionType' | 'grader' | 'grade' | 'certNo' | 'condition'
  | 'conditionNotes' | 'ebayCategoryId' | 'listingType' | 'quantity' | 'salePrice' | 'suggestedPrice' | 'priceComps' | 'reviewNotes'>;

function parseJson<T>(text: string | null | undefined, fallback: T): T {
  if (!text) return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

export function readReviewNotes(card: { reviewNotes?: string | null }): ReviewNotes {
  const notes = parseJson<Partial<ReviewNotes>>(card.reviewNotes, {});
  return { aiValues: notes.aiValues ?? {}, uncertain: Array.isArray(notes.uncertain) ? notes.uncertain : [] };
}

export function readItemSpecifics(card: { itemSpecifics?: string | null }): Record<string, string[]> {
  return parseJson<Record<string, string[]>>(card.itemSpecifics, {});
}

export function readPriceComps(card: { priceComps?: string | null }): SoldCompEvidence[] {
  const comps = parseJson<SoldCompEvidence[]>(card.priceComps, []);
  return Array.isArray(comps) ? comps : [];
}

/** The card's editable values, under the draft field names. */
export function draftFieldValues(card: DraftCard): Record<DraftField, unknown> {
  return {
    title: card.title,
    player: card.name,
    year: card.year,
    sport: card.category || null,
    brand: card.brand,
    set: card.setName,
    cardNumber: card.cardNumber,
    team: card.team,
    parallel: card.subsetParallel,
    variation: card.variation,
    attributes: card.attributes,
    itemSpecifics: readItemSpecifics(card),
    description: card.description,
    graded: card.conditionType === GRADED_CONDITION_TYPE,
    grader: card.grader,
    grade: card.grade,
    certNumber: card.certNo,
    condition: card.condition || null,
    conditionNotes: card.conditionNotes,
    ebayCategoryId: card.ebayCategoryId,
    listingType: card.listingType,
    quantity: card.quantity,
    listPrice: card.salePrice,
    suggestedPrice: card.suggestedPrice,
    priceComps: readPriceComps(card),
  };
}

/** Optimistic-concurrency token for a card. Any website or ChatGPT save changes it. */
export function cardVersion(card: { updatedAt: Date }): string {
  return card.updatedAt.toISOString();
}

function parseSpecifics(value: unknown, errors: string[]): string | null | undefined {
  if (value === null) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    errors.push('itemSpecifics must be an object like {"Autographed": "Yes", "Print Run": "99"}');
    return undefined;
  }
  const out: Record<string, string[]> = {};
  for (const [rawName, rawValue] of Object.entries(value as Record<string, unknown>)) {
    const name = rawName.trim();
    const values = (Array.isArray(rawValue) ? rawValue : [rawValue]).map((item) => String(item ?? '').trim()).filter(Boolean);
    if (!name || name.length > 65 || values.length === 0 || values.some((item) => item.length > 65)) {
      errors.push(`itemSpecifics "${rawName}" needs a name and values of 65 characters or fewer`);
      continue;
    }
    out[name] = values.slice(0, 30);
  }
  if (Object.keys(out).length > 45) errors.push('itemSpecifics can have at most 45 names');
  return JSON.stringify(out);
}

function parseComps(value: unknown, errors: string[], today: Date): string | null | undefined {
  if (value === null) return null;
  if (!Array.isArray(value) || value.length > 10) {
    errors.push('priceComps must be a list of at most 10 sold comps');
    return undefined;
  }
  const comps: SoldCompEvidence[] = [];
  value.forEach((raw, index) => {
    const comp = (raw ?? {}) as Record<string, unknown>;
    const label = `priceComps[${index}]`;
    if (comp.status !== 'sold') {
      errors.push(`${label} must have status "sold"; active or asking prices are not sales`);
      return;
    }
    const url = String(comp.url ?? '');
    if (!/^https:\/\/[^\s]+$/.test(url)) errors.push(`${label} needs an https url to the sold listing`);
    const soldDate = String(comp.soldDate ?? '');
    const sold = /^\d{4}-\d{2}-\d{2}$/.test(soldDate) ? new Date(`${soldDate}T00:00:00Z`) : null;
    if (!sold || Number.isNaN(sold.getTime()) || sold.getTime() > today.getTime() + 86_400_000) errors.push(`${label} needs a soldDate (YYYY-MM-DD) that is not in the future`);
    const price = Number(comp.price);
    if (!Number.isFinite(price) || price <= 0) errors.push(`${label} needs a sold price above 0`);
    if (comp.currency !== undefined && comp.currency !== 'USD') errors.push(`${label} must be in USD`);
    if (!['exact', 'close', 'loose'].includes(String(comp.matchQuality))) errors.push(`${label} matchQuality must be exact, close, or loose`);
    const title = String(comp.title ?? '').trim();
    if (!title) errors.push(`${label} needs the sold listing title`);
    comps.push({
      url,
      title: title.slice(0, 200),
      soldDate,
      price: Math.round(price * 100) / 100,
      currency: 'USD',
      status: 'sold',
      matchQuality: comp.matchQuality as SoldCompEvidence['matchQuality'],
      source: String(comp.source ?? 'unknown').slice(0, 80),
      ...(comp.notes ? { notes: String(comp.notes).slice(0, 300) } : {}),
    });
  });
  return JSON.stringify(comps);
}

/**
 * Turns a draft patch into CardItem column values with the website's own parsers and schema.
 * Omitted fields are not touched. null clears a field; condition null means "not judged".
 */
export function parseDraftPatch(patch: Record<string, unknown>, today = new Date()): { data: Record<string, unknown>; errors: string[] } {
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
    if (field === 'sport' && value === null) {
      data.category = '';
      continue;
    }
    if (field === 'itemSpecifics') {
      const parsed = parseSpecifics(value, errors);
      if (parsed !== undefined) data.itemSpecifics = parsed;
      continue;
    }
    if (field === 'priceComps') {
      const parsed = parseComps(value, errors, today);
      if (parsed !== undefined) data.priceComps = parsed;
      continue;
    }
    if (field === 'suggestedPrice' || field === 'listPrice') {
      const parsed = parseFieldValue('salePrice', value);
      if (parsed === undefined) errors.push(invalidMessage(field, value));
      else data[column] = parsed;
      continue;
    }
    if (field === 'listingType' && value === null) {
      data.listingType = null;
      continue;
    }
    const parsed = parseFieldValue(column, value);
    if (parsed === undefined || (field === 'quantity' && parsed === null)) {
      errors.push(invalidMessage(field as DraftField, value));
      continue;
    }
    if (field === 'title' && typeof parsed === 'string' && parsed.length > 80) {
      errors.push('title must be 80 characters or fewer');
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
  if (field === 'suggestedPrice' || field === 'listPrice') return `${field} ${text} is not a price; use a number like 4.99, or leave it out`;
  if (field === 'year') return `year ${text} is not a 4-digit year`;
  if (field === 'grade') return `grade ${text} is not a grade from 1 to 10 (halves allowed)`;
  if (field === 'grader') return `grader ${text} is not a grading company LotLister knows (for example PSA, BGS, SGC, CGC)`;
  if (field === 'condition') return `condition ${text} is not one of: Near mint or better, Excellent, Very good, Poor; or null when you cannot tell`;
  if (field === 'sport') return `sport ${text} is not a LotLister category; call cards_listing_options_get for the list`;
  if (field === 'quantity') return `quantity ${text} must be a whole number from 1 to 999`;
  if (field === 'ebayCategoryId') return `ebayCategoryId ${text} must be a numeric eBay category id`;
  if (field === 'listingType') return `listingType ${text} must be Auction, BuyItNow, or null to follow the lot`;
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

function isBlankValue(value: unknown): boolean {
  return value === null || value === undefined || (typeof value === 'string' && value.trim() === '');
}

/** Values the website fills in by itself, not choices anyone made. */
function isWebsiteFallback(column: string, value: unknown): boolean {
  if (column === 'subsetParallel') return String(value ?? '').toLowerCase() === DEFAULT_SUBSET.toLowerCase();
  if (column === 'conditionType' || column === 'graded') return value === RAW_CONDITION_TYPE || value === false;
  if (column === 'quantity') return value === 1;
  if (column === 'condition') return value === 'Near Mint or Better';
  return false;
}

export interface DraftPlan {
  write: Record<string, unknown>;
  kept: { field: string; current: unknown; proposed: unknown }[];
  errors: string[];
  warnings: string[];
  reviewNotes: ReviewNotes;
  titleGenerated: boolean;
}

/**
 * Decides what a parsed patch may change on this card. ChatGPT never replaces a value the seller typed, a lot
 * default, or anything it did not write itself, unless that field is listed in overwrite.
 */
export function planDraftWrite(
  card: DraftCard & Record<string, unknown>,
  data: Record<string, unknown>,
  options: { overwrite?: string[]; uncertain?: { field: string; reason: string }[]; lotListingType?: string | null }
): DraftPlan {
  const notes = readReviewNotes(card);
  const overwrite = new Set(options.overwrite ?? []);
  const write: Record<string, unknown> = {};
  const kept: DraftPlan['kept'] = [];
  const errors: string[] = [];
  const warnings: string[] = [];

  for (const [column, value] of Object.entries(data)) {
    const current = card[column] ?? null;
    if ((current ?? null) === (value ?? null)) continue;
    const field = COLUMN_FIELD[column] ?? (column === 'graded' ? 'graded' : column);
    const ownedByAi = column in notes.aiValues && notes.aiValues[column] === current;
    if (isBlankValue(current) || ownedByAi || isWebsiteFallback(column, current) || overwrite.has(field)) {
      write[column] = value;
    } else {
      kept.push({ field, current, proposed: value });
    }
  }
  if (write.conditionType === RAW_CONDITION_TYPE) write.graded = false;
  if (write.conditionType === GRADED_CONDITION_TYPE) write.graded = true;
  if ('graded' in write && !('conditionType' in write)) delete write.graded;

  const merged = { ...card, ...write } as DraftCard & Record<string, unknown>;
  const graded = merged.conditionType === GRADED_CONDITION_TYPE;
  if (!graded && ('grade' in write || 'grader' in write) && (write.grade || write.grader)) {
    errors.push('grade and grader need graded true; only fill them from a slab label');
  }
  if (cardListingType(merged, { listingType: options.lotListingType }) === 'Auction' && Number(merged.quantity ?? 1) > 1) {
    errors.push('auctions list exactly 1; set listingType BuyItNow for a quantity above 1');
  }
  if ('suggestedPrice' in write && write.suggestedPrice !== null) {
    const comps = readPriceComps(merged);
    if (!comps.some((comp) => comp.matchQuality === 'exact' || comp.matchQuality === 'close')) {
      errors.push('suggestedPrice needs at least one exact or close sold comp in priceComps; leave it blank otherwise');
    }
  }

  let titleGenerated = false;
  if ('title' in write && typeof write.title === 'string') {
    errors.push(...titleProblems(write.title, merged));
  } else if (!('title' in data)) {
    const composed = composeCardTitle(merged);
    const currentTitle = (card.title ?? '').trim();
    const replaceable = !currentTitle
      || currentTitle === generateAutoTitle(card)
      || currentTitle === composeCardTitle(card).title
      || (notes.aiValues.title !== undefined && notes.aiValues.title === currentTitle);
    if (replaceable && composed.core && composed.title !== currentTitle) {
      if (composed.core.length > 80) errors.push(`year, set, player, and card number alone are ${composed.core.length} characters; pass a shorter title yourself`);
      else {
        write.title = composed.title;
        titleGenerated = true;
      }
    } else if (!replaceable && currentTitle) {
      warnings.push(...titleProblems(currentTitle, merged).map((problem) => `kept the seller's title, but ${problem}`));
    }
  }

  const aiValues = { ...notes.aiValues };
  for (const [column, value] of Object.entries(write)) aiValues[column] = value;
  return {
    write,
    kept,
    errors,
    warnings,
    titleGenerated,
    reviewNotes: { aiValues, uncertain: options.uncertain ?? notes.uncertain },
  };
}

/** Everything the seller should look at before approving this card, most serious first. */
export function reviewFlags(card: CardItemWithImages, lotListingType?: string | null): ReviewFlag[] {
  const flags: ReviewFlag[] = [];
  const notes = readReviewNotes(card);
  for (const item of notes.uncertain) flags.push({ field: item.field, level: 'check', message: `ChatGPT is unsure: ${item.reason}` });
  if (isMandatoryFieldEmpty('category', card.category, card)) flags.push({ field: 'sport', level: 'blocker', message: 'Sport or category is not set' });
  const graded = card.conditionType === GRADED_CONDITION_TYPE;
  if (graded && (!card.grader || !card.grade)) flags.push({ field: 'grade', level: 'blocker', message: 'Graded card needs the grader and grade from the slab' });
  if (!graded && isMandatoryFieldEmpty('condition', card.condition, card)) flags.push({ field: 'condition', level: 'blocker', message: 'Condition has not been judged' });
  if (card.salePrice === null || card.salePrice === undefined) flags.push({ field: 'listPrice', level: 'blocker', message: 'No listing price yet' });
  const comps = readPriceComps(card);
  if (card.suggestedPrice === null || card.suggestedPrice === undefined) {
    flags.push({ field: 'suggestedPrice', level: 'check', message: comps.length ? 'Comps found, but none close enough to suggest a price' : 'No sold comps found, so no price is suggested' });
  } else if (card.salePrice !== null && card.salePrice !== undefined && Math.abs(card.salePrice - card.suggestedPrice) >= 0.01) {
    flags.push({ field: 'listPrice', level: 'check', message: `Listing price $${card.salePrice.toFixed(2)} differs from the suggested $${card.suggestedPrice.toFixed(2)}` });
  }
  if (card.title) for (const problem of titleProblems(card.title, card)) flags.push({ field: 'title', level: 'blocker', message: problem });
  if (cardListingType(card, { listingType: lotListingType }) === 'Auction' && card.quantity > 1) {
    flags.push({ field: 'quantity', level: 'blocker', message: 'Auctions list exactly 1' });
  }
  return flags.sort((a, b) => (a.level === b.level ? 0 : a.level === 'blocker' ? -1 : 1));
}
