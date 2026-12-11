import { TITLE_MAX_LENGTH } from './card-completeness';
import { DEFAULT_SUBSET, GRADED_CONDITION_TYPE, graderShortLabel } from './card-fields';

export interface TitleCard {
  year?: number | null;
  brand?: string | null;
  setName?: string | null;
  name?: string | null;
  cardNumber?: string | null;
  subsetParallel?: string | null;
  variation?: string | null;
  attributes?: string | null;
  conditionType?: string | null;
  grader?: string | null;
  grade?: string | null;
}

function clean(value: string | null | undefined): string {
  return (value ?? '').replace(/\s+/g, ' ').trim();
}

/** "Topps" + "Chrome Update" is "Topps Chrome Update"; a set that already names the brand is kept as written. */
export function exactSetName(card: TitleCard): string {
  const brand = clean(card.brand);
  const set = clean(card.setName);
  if (!set) return brand;
  if (!brand || set.toLowerCase().startsWith(brand.toLowerCase())) return set;
  return `${brand} ${set}`;
}

export function serialNumber(card: TitleCard): string | null {
  const match = `${card.attributes ?? ''} ${card.variation ?? ''} ${card.subsetParallel ?? ''}`.match(/(?:#\s*)?(\d{1,4})?\s*\/\s*(\d{1,5})\b/);
  if (!match) return null;
  return match[1] ? `${match[1]}/${match[2]}` : `/${match[2]}`;
}

function gradeLabel(card: TitleCard): string | null {
  if (card.conditionType !== GRADED_CONDITION_TYPE) return null;
  const grade = clean(card.grade);
  const grader = card.grader ? graderShortLabel(card.grader) : '';
  return grade ? clean(`${grader} ${grade}`) : null;
}

/**
 * Year, exact set, player, card number, then the most important of grade, serial, parallel, variation.
 * Extras that would push the title past 80 characters are left out; the core is never shortened.
 */
export function composeCardTitle(card: TitleCard): { title: string; core: string; dropped: string[] } {
  const number = clean(card.cardNumber);
  const core = [card.year ? String(card.year) : '', exactSetName(card), clean(card.name), number ? `#${number.replace(/^#/, '')}` : '']
    .filter(Boolean)
    .join(' ');
  const parallel = clean(card.subsetParallel);
  const serial = serialNumber(card);
  const extras = [
    gradeLabel(card),
    parallel && parallel.toLowerCase() !== DEFAULT_SUBSET.toLowerCase() ? parallel.replace(/\s*\/\s*\d+\b/, '').trim() : null,
    serial,
    clean(card.variation) || null,
  ].filter((part): part is string => Boolean(part));
  let title = core;
  const dropped: string[] = [];
  for (const extra of [...new Set(extras)]) {
    if (title.toLowerCase().includes(extra.toLowerCase())) continue;
    if (`${title} ${extra}`.length <= TITLE_MAX_LENGTH) title = `${title} ${extra}`;
    else dropped.push(extra);
  }
  return { title, core, dropped };
}

/** Problems with a title for this card. An empty list means it can be listed as written. */
export function titleProblems(title: string, card: TitleCard): string[] {
  const problems: string[] = [];
  const text = clean(title);
  const lower = text.toLowerCase();
  if (text.length > TITLE_MAX_LENGTH) problems.push(`title is ${text.length} characters; eBay allows ${TITLE_MAX_LENGTH}`);
  const set = exactSetName(card);
  if (set && !lower.includes(set.toLowerCase())) problems.push(`title must contain the exact set "${set}"`);
  if (card.year && !lower.includes(String(card.year))) problems.push(`title must contain the year ${card.year}`);
  const name = clean(card.name);
  if (name && !lower.includes(name.toLowerCase())) problems.push(`title must contain the player "${name}"`);
  const number = clean(card.cardNumber).replace(/^#/, '');
  if (number && !lower.includes(number.toLowerCase())) problems.push(`title must contain the card number ${number}`);
  return problems;
}
