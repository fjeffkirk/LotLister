import type { ExportProfile } from '@prisma/client';
import prisma from './prisma';
import { invalidateLotListingPreviews } from './card-listing-flow';
import {
  DEFAULT_EXPORT_PROFILE,
  listingProfilePatchIsNoop,
  listingProfileVersion,
  listingProfileView,
  parseListingProfilePatch,
  validateMergedListingProfile,
  type ListingProfilePatch,
} from './export-profile';

export type ListingProfileWriteStatus = 'saved' | 'unchanged' | 'conflict' | 'invalid';

export interface ListingProfileWriteResult {
  lotId: string;
  status: ListingProfileWriteStatus;
  saved: boolean;
  version: string;
  settings: ReturnType<typeof listingProfileView>['settings'];
  changed: string[];
  errors?: string[];
  published: false;
}

async function ownedLot(accountId: string, lotId: string) {
  return prisma.lot.findFirst({
    where: { id: lotId, userEmail: accountId },
    include: { exportProfile: true },
  });
}

export async function readLotListingProfile(accountId: string, lotId: string) {
  const lot = await ownedLot(accountId, lotId);
  if (!lot) throw new Error('Lot not found');
  return {
    lotId: lot.id,
    lotName: lot.name,
    ...listingProfileView(lot.exportProfile),
    published: false as const,
    note: lot.exportProfile
      ? 'These are the saved eBay listing settings for this card lot. Pass version back as expectedVersion.'
      : 'This lot has no saved export profile. Values are the website fallback defaults, not settings anyone saved. Pass version "unsaved" to lots_listing_profile_update.',
  };
}

/**
 * Partially updates one lot's ExportProfile. Does not change cards or publish listings.
 * A real change dismisses open card-listing previews so they cannot publish the old shipping settings.
 */
export async function updateLotListingProfile(
  accountId: string,
  lotId: string,
  expectedVersion: string,
  patchInput: unknown
): Promise<ListingProfileWriteResult> {
  const lot = await ownedLot(accountId, lotId);
  if (!lot) throw new Error('Lot not found');
  const current = lot.exportProfile;
  const view = listingProfileView(current);
  const base = {
    lotId: lot.id,
    saved: view.saved,
    version: view.version,
    settings: view.settings,
    changed: [] as string[],
    published: false as const,
  };

  const parsed = parseListingProfilePatch(patchInput);
  if (parsed.errors.length) return { ...base, status: 'invalid', errors: parsed.errors };
  const merged = validateMergedListingProfile(current, parsed.data);
  if (merged.errors.length) return { ...base, status: 'invalid', errors: merged.errors };
  if (expectedVersion !== view.version) {
    return {
      ...base,
      status: 'conflict',
      errors: ['These listing settings changed since you read them. Call lots_listing_profile_get and retry with the new version.'],
    };
  }
  if (current && listingProfilePatchIsNoop(current, parsed.data)) {
    return { ...base, status: 'unchanged' };
  }

  const saved = current
    ? await writeExisting(current, parsed.data)
    : await prisma.exportProfile.create({
        data: {
          lotId: lot.id,
          itemLocationCity: DEFAULT_EXPORT_PROFILE.itemLocationCity,
          itemLocationState: DEFAULT_EXPORT_PROFILE.itemLocationState,
          itemLocationZip: DEFAULT_EXPORT_PROFILE.itemLocationZip,
          ...parsed.data,
        },
      });
  if (!saved) {
    const latest = await ownedLot(accountId, lotId);
    const latestView = listingProfileView(latest?.exportProfile ?? null);
    return {
      lotId: lot.id,
      status: 'conflict',
      saved: latestView.saved,
      version: latestView.version,
      settings: latestView.settings,
      changed: [],
      published: false,
      errors: ['These listing settings changed while saving. Read them again before retrying.'],
    };
  }
  await invalidateLotListingPreviews(lot.id);
  const after = listingProfileView(saved);
  return {
    lotId: lot.id,
    status: 'saved',
    saved: true,
    version: after.version,
    settings: after.settings,
    changed: Object.keys(parsed.data),
    published: false,
  };
}

async function writeExisting(current: ExportProfile, patch: ListingProfilePatch): Promise<ExportProfile | null> {
  const written = await prisma.exportProfile.updateMany({
    where: { id: current.id, updatedAt: current.updatedAt },
    data: patch,
  });
  if (written.count !== 1) return null;
  return prisma.exportProfile.findUnique({ where: { id: current.id } });
}
