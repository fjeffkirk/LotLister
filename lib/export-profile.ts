import { cardOfferPolicy } from './card-best-offer';
import type { ExportProfile } from '@prisma/client';
import { z } from 'zod';
import { DEFAULT_LISTING_TYPE, DEFAULT_TEMPLATE_NAME, SHIPPING_SERVICE_OPTIONS } from './types';
import { exportProfileSchema, listingTypeSchema } from './validation';

/** Same starting values as Export Settings on the website. Not a saved profile. */
export const DEFAULT_EXPORT_PROFILE: Omit<ExportProfile, 'id' | 'lotId' | 'createdAt' | 'updatedAt'> = {
  templateName: DEFAULT_TEMPLATE_NAME,
  ebayCategory: '261328',
  storeCategory: '0',
  listingType: DEFAULT_LISTING_TYPE,
  startPriceDefault: 4.99,
  buyItNowPrice: null,
  durationDays: 7,
  scheduleMode: 'Immediate',
  scheduleDate: null,
  scheduleTime: null,
  staggerEnabled: true,
  staggerIntervalSeconds: 15,
  shippingService: 'USPS Ground Advantage',
  handlingTimeDays: 3,
  freeShipping: false,
  shippingCost: 3.99,
  eachAdditionalItemCost: 1.49,
  packageWeightOz: 4,
  packageLengthIn: 7,
  packageWidthIn: 5,
  packageHeightIn: 2,
  immediatePayment: false,
  bestOfferEnabled: true,
  bestOfferAutoAcceptPrice: null,
  bestOfferMinimumPrice: null,
  itemLocationCity: 'Castle Hayne',
  itemLocationState: 'NC',
  itemLocationZip: '28429',
  returnsAccepted: true,
  returnWindowDays: 14,
  refundMethod: 'Money Back',
  shippingCostPaidBy: 'Seller',
  salesTaxEnabled: false,
};

export const UNSAVED_LISTING_PROFILE_VERSION = 'unsaved';

/** Fields ChatGPT may change on a card lot's eBay export profile. */
export const LISTING_PROFILE_PATCH_FIELDS = [
  'listingType',
  'scheduleMode',
  'freeShipping',
  'shippingService',
  'shippingCost',
  'packageLengthIn',
  'packageWidthIn',
  'packageHeightIn',
  'packageWeightOz',
  'itemLocationCity',
  'itemLocationState',
  'itemLocationZip',
  'bestOfferEnabled',
] as const;

export type ListingProfilePatchField = (typeof LISTING_PROFILE_PATCH_FIELDS)[number];

/** Shown on read so ChatGPT can see them, and never written by the listing-profile update. */
export const LISTING_PROFILE_LOCKED_FIELDS = [
  'scheduleDate',
  'scheduleTime',
  'handlingTimeDays',
  'eachAdditionalItemCost',
  'returnsAccepted',
  'returnWindowDays',
  'refundMethod',
  'shippingCostPaidBy',
  'bestOfferAutoAcceptPrice',
  'bestOfferMinimumPrice',
] as const;

const LOCKED_REASONS: Record<string, string> = {
  scheduleDate: 'Configure a real launch date in Export Settings on the website.',
  scheduleTime: 'Configure a real launch time in Export Settings on the website.',
  handlingTimeDays: 'Handling time stays as it is. Change it in Export Settings on the website.',
  eachAdditionalItemCost: 'Additional-item shipping stays as it is. Change it in Export Settings on the website.',
  returnsAccepted: 'Return settings stay as they are. Change them in Export Settings on the website.',
  returnWindowDays: 'Return settings stay as they are. Change them in Export Settings on the website.',
  refundMethod: 'Return settings stay as they are. Change them in Export Settings on the website.',
  shippingCostPaidBy: 'Return settings stay as they are. Change them in Export Settings on the website.',
  bestOfferAutoAcceptPrice: 'Do not set automatic offer thresholds.',
  bestOfferMinimumPrice: 'Do not set automatic offer thresholds.',
};

const patchSchema = z.object({
  listingType: listingTypeSchema.optional(),
  scheduleMode: z.literal('Immediate').optional(),
  freeShipping: z.boolean().optional(),
  shippingService: z.enum(SHIPPING_SERVICE_OPTIONS).optional(),
  shippingCost: z.number().min(0).optional(),
  packageLengthIn: z.number().positive().max(108).optional(),
  packageWidthIn: z.number().positive().max(108).optional(),
  packageHeightIn: z.number().positive().max(108).optional(),
  packageWeightOz: z.number().positive().max(1120).optional(),
  itemLocationCity: z.string().max(80).optional(),
  itemLocationState: z.string().max(40).optional(),
  itemLocationZip: z.string().max(20).optional(),
  bestOfferEnabled: z.boolean().optional(),
}).strict();

export type ListingProfilePatch = z.infer<typeof patchSchema>;

export function listingProfileVersion(profile: { updatedAt: Date } | null | undefined): string {
  return profile ? profile.updatedAt.toISOString() : UNSAVED_LISTING_PROFILE_VERSION;
}

export interface ListingProfileFieldView {
  value: string | number | boolean | null;
  source: 'saved' | 'fallback';
}

export function listingProfileView(profile: ExportProfile | null): {
  saved: boolean;
  source: 'saved' | 'fallback';
  version: string;
  bestOfferPolicy: ReturnType<typeof cardOfferPolicy>;
  settings: Record<string, ListingProfileFieldView>;
  writableFields: readonly ListingProfilePatchField[];
  lockedFields: readonly string[];
} {
  const source = profile ? 'saved' : 'fallback';
  const values = profile ?? DEFAULT_EXPORT_PROFILE;
  const names = [...LISTING_PROFILE_PATCH_FIELDS, ...LISTING_PROFILE_LOCKED_FIELDS];
  const settings: Record<string, ListingProfileFieldView> = {};
  for (const name of names) {
    const value = (values as Record<string, unknown>)[name];
    settings[name] = {
      value: value === undefined ? null : (value as string | number | boolean | null),
      source,
    };
  }
  return {
    saved: Boolean(profile),
    source,
    version: listingProfileVersion(profile),
    bestOfferPolicy: cardOfferPolicy(values),
    settings,
    writableFields: LISTING_PROFILE_PATCH_FIELDS,
    lockedFields: LISTING_PROFILE_LOCKED_FIELDS,
  };
}

function trimLocation(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  return value.trim();
}

/**
 * Parses a partial listing-profile patch. Omitted fields are absent from data.
 * Handling, returns, additional-item shipping, and offer thresholds are rejected.
 */
export function parseListingProfilePatch(input: unknown): { data: ListingProfilePatch; errors: string[] } {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { data: {}, errors: ['patch must be an object of listing settings'] };
  }
  const raw = input as Record<string, unknown>;
  const errors: string[] = [];
  for (const key of Object.keys(raw)) {
    if (LOCKED_REASONS[key]) errors.push(`${key}: ${LOCKED_REASONS[key]}`);
    else if (!(LISTING_PROFILE_PATCH_FIELDS as readonly string[]).includes(key)) {
      errors.push(`${key} cannot be changed with lots_listing_profile_update`);
    }
  }
  if (errors.length) return { data: {}, errors };
  const normalized = {
    ...raw,
    ...(typeof raw.itemLocationCity === 'string' ? { itemLocationCity: trimLocation(raw.itemLocationCity) } : {}),
    ...(typeof raw.itemLocationState === 'string' ? { itemLocationState: trimLocation(raw.itemLocationState) } : {}),
    ...(typeof raw.itemLocationZip === 'string' ? { itemLocationZip: trimLocation(raw.itemLocationZip) } : {}),
  };
  const parsed = patchSchema.safeParse(normalized);
  if (!parsed.success) {
    return { data: {}, errors: parsed.error.errors.map((issue) => `${issue.path.join('.') || 'patch'}: ${issue.message}`) };
  }
  if (Object.keys(parsed.data).length === 0) {
    return { data: {}, errors: ['patch is empty; send at least one listing setting'] };
  }
  if (parsed.data.itemLocationZip && !/^\d{5}(?:-\d{4})?$/.test(parsed.data.itemLocationZip)) {
    return { data: {}, errors: ['itemLocationZip must be a 5-digit US ZIP code'] };
  }
  return { data: parsed.data, errors: [] };
}

/** Website schema applied to fallback-or-saved values with the patch overlaid. */
export function validateMergedListingProfile(
  current: ExportProfile | null,
  patch: ListingProfilePatch
): { data: ListingProfilePatch; errors: string[] } {
  if (current?.scheduleMode === 'Scheduled' && patch.scheduleMode === 'Immediate' && (current.scheduleDate?.trim() || current.scheduleTime?.trim())) {
    return { data: patch, errors: ['A launch date or time already exists. Change that schedule in Export Settings on the website.'] };
  }
  const base = current ?? DEFAULT_EXPORT_PROFILE;
  const merged = { ...base, ...patch };
  const checked = exportProfileSchema.safeParse(merged);
  if (!checked.success) {
    return { data: patch, errors: checked.error.errors.map((issue) => `${issue.path.join('.') || 'profile'}: ${issue.message}`) };
  }
  return { data: patch, errors: [] };
}

export function listingProfilePatchIsNoop(current: ExportProfile, patch: ListingProfilePatch): boolean {
  return (Object.keys(patch) as ListingProfilePatchField[]).every((field) => {
    const before = current[field];
    const after = patch[field];
    if (typeof before === 'string' || typeof after === 'string') return String(before ?? '').trim() === String(after ?? '').trim();
    return before === after;
  });
}
