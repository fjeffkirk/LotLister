import { cardBestOffer } from './card-best-offer';
import { randomBytes, randomUUID } from 'crypto';
import type { CardImage, CardItem, ExportProfile, Prisma } from '@prisma/client';
import prisma from './prisma';
import { cardNeedsReview, missingFieldLabels, REVIEW_LABEL } from './card-completeness';
import { cardVersion } from './card-drafts';
import { cardListingType } from './card-fields';
import { titleProblems } from './card-title';
import {
  addEbayCardItem,
  buildAddItemXml,
  getEbayCredentials,
  getValidEbayAccessToken,
  isEbayReachableBase,
  verifyEbayCardItem,
  type CardListingSummary,
} from './ebay';
import {
  buildEtsyCardSummary,
  publishSingleCardOnEtsy,
  type EtsyCardListingSummary,
} from './etsy';
import { ebayScheduleTimestamp, generateTitle } from './export-csv';
import { DEFAULT_EXPORT_PROFILE, listingProfileVersion } from './export-profile';
import { isAbsoluteImageUrl } from './imageUrls';

export type CardMarketplace = 'ebay' | 'etsy';
export const MAX_PREVIEW_CARDS = 25;
const PREVIEW_TTL_MS = 24 * 60 * 60 * 1000;

export interface CardPreviewItem {
  cardId: string;
  row: number;
  version: string;
  title: string;
  ready: boolean;
  blockers: string[];
  warnings: string[];
  payload: CardListingSummary | EtsyCardListingSummary | null;
}

// A policy deployment can change the actual offer terms without editing a card or its profile.
function offerTermsMatch(item: CardPreviewItem, card: CardItem, profile: ExportProfile | null) {
  const saved = item.payload;
  const terms = cardBestOffer(card, profile ?? DEFAULT_EXPORT_PROFILE);
  return saved && 'bestOffer' in saved && saved.bestOffer === terms.bestOffer
    && saved.bestOfferMinimumPrice === terms.bestOfferMinimumPrice
    && saved.bestOfferAutoAcceptPrice === terms.bestOfferAutoAcceptPrice;
}

export interface CardListingPreviewResult {
  previewId: string;
  lotId: string;
  lotName: string;
  marketplace: CardMarketplace;
  status: 'previewed' | 'approved' | 'dismissed';
  approvalUrl: string | null;
  approvedAt: string | null;
  approvedIds: string[];
  expiresAt: string;
  readyCount: number;
  blockedCount: number;
  items: CardPreviewItem[];
  published: false;
}

export interface CardPublishOutcome {
  cardId: string;
  title: string;
  status: 'listed' | 'already_listed' | 'failed' | 'stale' | 'needs_review' | 'not_approved' | 'in_progress';
  listingId?: string;
  url?: string;
  error?: string;
}

export interface CardListingDeps {
  /** Override eBay VerifyAddItem in tests or sandbox runs. */
  verifyEbay?: (itemXml: string) => Promise<{ ok: boolean; errors: string[]; warnings: string[] }>;
  /** Override eBay AddItem in tests or sandbox runs. */
  addEbay?: (xml: string, cardId: string, uuid: string) => Promise<{ ok: boolean; itemId?: string; error?: string }>;
  /** Override Etsy card publish in tests or sandbox runs. */
  publishEtsy?: (card: CardItem & { images: CardImage[] }, profile: ExportProfile | null) => Promise<{ listingId: string; listingUrl: string; photosUploaded: number }>;
  /** Override public base URL for eBay image checks. */
  imageBaseUrl?: string;
  /** Skip live eBay OAuth check when verifyEbay/addEbay mocks are supplied. */
  assumeConnected?: boolean;
}

function defaultImageBaseUrl(origin?: string): string {
  return (origin || process.env.NEXT_PUBLIC_APP_URL || '').replace(/\/$/, '');
}

function cardNeedsHostedImages(card: { images: { originalPath: string }[] }): boolean {
  return card.images.some((image) => image.originalPath && !isAbsoluteImageUrl(image.originalPath));
}

function defaultProfile(lotId: string): ExportProfile {
  const now = new Date(0);
  return {
    id: 'unsaved',
    lotId,
    createdAt: now,
    updatedAt: now,
    ...DEFAULT_EXPORT_PROFILE,
  };
}

/**
 * Builds an exact card listing preview for eBay or Etsy, validates with eBay VerifyAddItem when connected,
 * and saves it to CardListingPreview. Never publishes anything.
 */
export async function previewCardListings(
  accountId: string,
  lotId: string,
  marketplace: CardMarketplace,
  cardIds: string[],
  options: { origin?: string; deps?: CardListingDeps } = {}
): Promise<CardListingPreviewResult> {
  const uniqueIds = [...new Set(cardIds)];
  if (uniqueIds.length === 0 || uniqueIds.length > MAX_PREVIEW_CARDS) {
    throw new Error(`Select between 1 and ${MAX_PREVIEW_CARDS} cards to preview`);
  }

  const lot = await prisma.lot.findFirst({
    where: { id: lotId, userEmail: accountId },
    include: {
      exportProfile: true,
      cardItems: {
        orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
        include: { images: { orderBy: { sortOrder: 'asc' } } },
      },
    },
  });
  if (!lot) throw new Error('Lot not found');

  const rowById = new Map(lot.cardItems.map((card, idx) => [card.id, idx + 1]));
  const cardById = new Map(lot.cardItems.map((card) => [card.id, card]));
  const selected = uniqueIds.map((id) => cardById.get(id)).filter((c): c is NonNullable<typeof c> => Boolean(c));
  if (selected.length !== uniqueIds.length) {
    throw new Error('One or more selected cards do not belong to this lot');
  }

  const profile = lot.exportProfile ?? defaultProfile(lot.id);
  const imageBaseUrl = options.deps?.imageBaseUrl ?? defaultImageBaseUrl(options.origin);
  const deps = options.deps;

  let ebayAuth: { creds: NonNullable<Awaited<ReturnType<typeof getEbayCredentials>>>; accessToken: string } | null = null;
  let ebayConnectError: string | null = null;
  let etsySettings: { shippingProfileId: string; readinessStateId: string; returnPolicyId: string | null; taxonomyId: number } | null = null;
  let etsyConnectError: string | null = null;

  if (marketplace === 'ebay') {
    if (!deps?.assumeConnected && !deps?.verifyEbay) {
      const creds = await getEbayCredentials();
      if (!creds) {
        ebayConnectError = 'eBay is not configured on this server.';
      } else {
        try {
          const accessToken = await getValidEbayAccessToken(accountId);
          ebayAuth = { creds, accessToken };
        } catch (err) {
          ebayConnectError = err instanceof Error ? err.message : 'eBay account is not connected.';
        }
      }
    }
  } else {
    const conn = await prisma.etsyConnection.findUnique({ where: { userEmail: accountId } });
    if (!conn?.shopId) {
      if (deps?.assumeConnected) {
        etsySettings = { shippingProfileId: 'mock-ship', readinessStateId: 'mock-ready', returnPolicyId: null, taxonomyId: 1054 };
      } else {
        etsyConnectError = 'Etsy account is not connected in Settings.';
      }
    } else if (!conn.shippingProfileId?.trim() || !conn.readinessStateId?.trim()) {
      etsyConnectError = 'Select your Etsy shipping profile and processing time in Settings before listing.';
    } else {
      etsySettings = {
        shippingProfileId: conn.shippingProfileId.trim(),
        readinessStateId: conn.readinessStateId.trim(),
        returnPolicyId: conn.returnPolicyId?.trim() || null,
        taxonomyId: conn.taxonomyId || 1054,
      };
    }
  }

  const items: CardPreviewItem[] = [];
  for (let i = 0; i < selected.length; i += 1) {
    const card = selected[i];
    const row = rowById.get(card.id) ?? i + 1;
    const blockers: string[] = [];
    const warnings: string[] = [];
    const title = generateTitle(card);

    if (marketplace === 'ebay' && card.ebayItemId) {
      blockers.push(`Already listed on eBay (Item ${card.ebayItemId})`);
    }
    if (marketplace === 'etsy' && card.etsyListingId) {
      blockers.push(`Already listed on Etsy (Listing ${card.etsyListingId})`);
    }
    if (cardNeedsReview(card)) {
      blockers.push('Draft still awaits seller approval on the LotLister website');
    }
    const missing = missingFieldLabels(card).filter((label) => label !== REVIEW_LABEL);
    if (missing.length > 0) {
      blockers.push(`Missing required fields: ${missing.join(', ')}`);
    }
    if (card.title) {
      blockers.push(...titleProblems(card.title, card));
    }

    let payload: CardListingSummary | EtsyCardListingSummary | null = null;

    if (marketplace === 'ebay') {
      if (cardListingType(card, profile) === 'Auction' && (card.quantity ?? 1) > 1) {
        blockers.push('Auctions list exactly 1; set listingType to BuyItNow for quantity above 1');
      }
      if (!profile.itemLocationCity?.trim() || !profile.itemLocationState?.trim() || !profile.itemLocationZip?.trim()) {
        blockers.push('Lot export profile is missing item location (city, state, and ZIP)');
      }
      if (cardNeedsHostedImages(card) && !isEbayReachableBase(imageBaseUrl)) {
        blockers.push('eBay needs a public https URL to download card photos');
      }
      if (profile.scheduleMode === 'Scheduled') {
        const raw = ebayScheduleTimestamp(profile, i, 0);
        if (!raw || new Date(`${raw}.000Z`).getTime() < Date.now() + 5 * 60 * 1000) {
          blockers.push('Lot schedule time must be at least 5 minutes in the future');
        }
      }
      if (ebayConnectError) blockers.push(ebayConnectError);

      const built = buildAddItemXml(card, profile, imageBaseUrl, i, 0);
      if ('error' in built) {
        blockers.push(built.error);
      } else {
        payload = built.summary;
        if (blockers.length === 0) {
          const check = deps?.verifyEbay
            ? await deps.verifyEbay(built.itemXml)
            : ebayAuth
              ? await verifyEbayCardItem(ebayAuth.creds, ebayAuth.accessToken, built.itemXml)
              : { ok: true, errors: [], warnings: ['eBay verification skipped'] };
          if (!check.ok) blockers.push(...check.errors);
          warnings.push(...check.warnings);
        }
      }
    } else {
      if (etsyConnectError) blockers.push(etsyConnectError);
      if (card.salePrice === null || card.salePrice === undefined || Number(card.salePrice) <= 0) {
        blockers.push('Listing price must be above $0.00 for Etsy');
      }
      if (!card.images || card.images.length === 0) {
        blockers.push('At least one photo is required for Etsy');
      }
      const previewSettings = etsySettings ?? { shippingProfileId: '', readinessStateId: '', returnPolicyId: null, taxonomyId: 1054 };
      payload = buildEtsyCardSummary(card, profile, previewSettings);
    }

    items.push({
      cardId: card.id,
      row,
      version: cardVersion(card),
      title: payload ? payload.title : title,
      ready: blockers.length === 0,
      blockers: [...new Set(blockers)],
      warnings: [...new Set(warnings)],
      payload,
    });
  }

  const previewId = randomUUID();
  const expiresAt = new Date(Date.now() + PREVIEW_TTL_MS);
  await prisma.cardListingPreview.create({
    data: {
      id: previewId,
      userEmail: accountId,
      lotId: lot.id,
      marketplace,
      status: 'previewed',
      items: items as unknown as object,
      profileVersion: listingProfileVersion(lot.exportProfile),
      approvedIds: [],
      expiresAt,
    },
  });

  const readyCount = items.filter((item) => item.ready).length;
  const origin = options.origin?.replace(/\/$/, '') || process.env.NEXT_PUBLIC_APP_URL?.replace(/\/$/, '') || '';
  return {
    previewId,
    lotId: lot.id,
    lotName: lot.name,
    marketplace,
    status: 'previewed',
    approvalUrl: origin ? `${origin}/lots/${lot.id}?preview=${previewId}` : `/lots/${lot.id}?preview=${previewId}`,
    approvedAt: null,
    approvedIds: [],
    expiresAt: expiresAt.toISOString(),
    readyCount,
    blockedCount: items.length - readyCount,
    items,
    published: false,
  };
}

/**
 * Records seller publish approval for selected ready cards in a preview.
 * Must only be called from an authenticated website session, never from MCP.
 */
export async function approveCardListingPreview(
  accountId: string,
  lotId: string,
  previewId: string,
  cardIds: string[]
): Promise<{
  previewId: string;
  marketplace: CardMarketplace;
  approvedIds: string[];
  rejected: { cardId: string; reason: string }[];
  approvedAt: string;
}> {
  const preview = await prisma.cardListingPreview.findFirst({
    where: { id: previewId, lotId, userEmail: accountId },
  });
  if (!preview) throw new Error('Listing preview not found');
  if (preview.expiresAt.getTime() <= Date.now()) {
    throw new Error('This preview expired. Ask ChatGPT to generate a fresh preview.');
  }
  if (preview.status === 'dismissed') {
    throw new Error('This preview was dismissed.');
  }
  const lotForApproval = await prisma.lot.findFirst({
    where: { id: lotId, userEmail: accountId },
    include: { exportProfile: true },
  });
  if (!lotForApproval) throw new Error('Lot not found');
  if (!preview.profileVersion || preview.profileVersion !== listingProfileVersion(lotForApproval.exportProfile)) {
    throw new Error('Listing settings changed after this preview. Create a new preview before approving.');
  }

  const items = (Array.isArray(preview.items) ? preview.items : []) as unknown as CardPreviewItem[];
  const byId = new Map(items.map((item) => [item.cardId, item]));
  const requested = [...new Set(cardIds)];
  if (requested.length === 0) throw new Error('Select at least one ready card to approve');

  const cards = await prisma.cardItem.findMany({ where: { id: { in: requested }, lotId } });
  const liveById = new Map(cards.map((card) => [card.id, card]));

  const approvedIds: string[] = [];
  const rejected: { cardId: string; reason: string }[] = [];

  for (const id of requested) {
    const item = byId.get(id);
    const live = liveById.get(id);
    if (!item || !live) {
      rejected.push({ cardId: id, reason: 'Card not found in this preview' });
      continue;
    }
    if (!item.ready) {
      rejected.push({ cardId: id, reason: item.blockers[0] || 'Card had blockers in preview' });
      continue;
    }
    if (cardVersion(live) !== item.version) {
      rejected.push({ cardId: id, reason: 'Card was edited after the preview; create a new preview' });
      continue;
    }
    if (cardNeedsReview(live)) {
      rejected.push({ cardId: id, reason: 'Approve the card draft first before approving publish' });
      continue;
    }
    if (preview.marketplace === 'ebay' && live.ebayItemId) {
      rejected.push({ cardId: id, reason: 'Already listed on eBay' });
      continue;
    }
    if (preview.marketplace === 'ebay' && !offerTermsMatch(item, live, lotForApproval.exportProfile)) {
      rejected.push({ cardId: id, reason: 'Best Offer terms changed. Create a new preview.' });
      continue;
    }
    if (preview.marketplace === 'etsy' && live.etsyListingId) {
      rejected.push({ cardId: id, reason: 'Already listed on Etsy' });
      continue;
    }
    approvedIds.push(id);
  }

  if (approvedIds.length === 0) {
    throw new Error(rejected[0]?.reason || 'No selected cards could be approved');
  }

  const approvedAt = new Date();
  await prisma.cardListingPreview.update({
    where: { id: preview.id },
    data: { status: 'approved', approvedAt, approvedIds },
  });

  return {
    previewId: preview.id,
    marketplace: preview.marketplace as CardMarketplace,
    approvedIds,
    rejected,
    approvedAt: approvedAt.toISOString(),
  };
}

export async function dismissCardListingPreview(accountId: string, lotId: string, previewId: string): Promise<void> {
  const updated = await prisma.cardListingPreview.updateMany({
    where: { id: previewId, lotId, userEmail: accountId },
    data: { status: 'dismissed', approvedAt: null, approvedIds: [] },
  });
  if (updated.count === 0) throw new Error('Listing preview not found');
}

/**
 * A lot export-profile change dismisses every open preview so none can publish the old shipping settings.
 */
export async function invalidateLotListingPreviews(lotId: string): Promise<void> {
  await prisma.cardListingPreview.updateMany({
    where: { lotId, status: { in: ['previewed', 'approved'] } },
    data: { status: 'dismissed', approvedAt: null, approvedIds: [] },
  });
}

/**
 * Any edit to a card invalidates its publish approval in any open preview for that lot.
 */
export async function invalidateCardPreviews(lotId: string, cardIds: string[], db?: Prisma.TransactionClient): Promise<void> {
  if (cardIds.length === 0) return;
  if (!db) return prisma.$transaction(tx => invalidateCardPreviews(lotId, cardIds, tx));
  const affected = new Set(cardIds);
  // Serialize edits sharing a preview, so removing one approval cannot restore another.
  const open = await db.$queryRaw<{ id: string; approvedIds: unknown }[]>`
    SELECT id, "approvedIds" FROM "CardListingPreview"
    WHERE "lotId" = ${lotId} AND status = 'approved' AND "expiresAt" > CURRENT_TIMESTAMP AT TIME ZONE 'UTC'
    ORDER BY id FOR UPDATE`;
  for (const preview of open) {
    const current = Array.isArray(preview.approvedIds) ? (preview.approvedIds as string[]) : [];
    const remaining = current.filter((id) => !affected.has(id));
    if (remaining.length === current.length) continue;
    await db.cardListingPreview.update({
      where: { id: preview.id },
      data: remaining.length > 0
        ? { approvedIds: remaining }
        : { status: 'previewed', approvedAt: null, approvedIds: [] },
    });
  }
}

/**
 * Publishes cards from a server-approved CardListingPreview.
 * Refuses if not approved on the website, if any card was edited after preview, or if draft review is pending.
 * Retries are idempotent via CardListingAttempt (unique on previewId + cardId) and eBay <UUID>.
 */
export async function publishApprovedCardListings(
  accountId: string,
  previewId: string,
  options: { cardIds?: string[]; origin?: string; deps?: CardListingDeps } = {}
): Promise<{
  previewId: string;
  lotId: string;
  marketplace: CardMarketplace;
  listedCount: number;
  alreadyListedCount: number;
  failedCount: number;
  results: CardPublishOutcome[];
}> {
  const preview = await prisma.cardListingPreview.findFirst({
    where: { id: previewId, userEmail: accountId },
  });
  if (!preview) throw new Error('Listing preview not found');
  if (preview.expiresAt.getTime() <= Date.now()) {
    throw new Error('This listing preview has expired. Create a new preview and have the seller approve it.');
  }
  if (preview.status !== 'approved' || !preview.approvedAt) {
    throw new Error(
      `The seller has not approved preview ${preview.id} on the LotLister website yet. Share the approval link and wait for server-recorded approval.`
    );
  }

  const approvedSet = new Set(Array.isArray(preview.approvedIds) ? (preview.approvedIds as string[]) : []);
  if (approvedSet.size === 0) {
    throw new Error('No cards are approved in this preview (any edit invalidates approval). Create a new preview.');
  }

  const requestedIds = options.cardIds?.length ? [...new Set(options.cardIds)] : [...approvedSet];
  const items = (Array.isArray(preview.items) ? preview.items : []) as unknown as CardPreviewItem[];
  const itemById = new Map(items.map((item) => [item.cardId, item]));
  const marketplace = preview.marketplace as CardMarketplace;

  const lot = await prisma.lot.findFirst({
    where: { id: preview.lotId, userEmail: accountId },
    include: { exportProfile: true },
  });
  if (!lot) throw new Error('Lot not found');
  if (!preview.profileVersion || preview.profileVersion !== listingProfileVersion(lot.exportProfile)) {
    throw new Error('Listing settings changed after this preview. Create a new preview and have the seller approve it.');
  }
  const profile = lot.exportProfile ?? defaultProfile(lot.id);
  const imageBaseUrl = options.deps?.imageBaseUrl ?? defaultImageBaseUrl(options.origin);
  const deps = options.deps;

  let ebayAuth: { creds: NonNullable<Awaited<ReturnType<typeof getEbayCredentials>>>; accessToken: string } | null = null;
  if (marketplace === 'ebay' && !deps?.addEbay) {
    const creds = await getEbayCredentials();
    if (!creds) throw new Error('eBay is not configured on this server.');
    const accessToken = await getValidEbayAccessToken(accountId);
    ebayAuth = { creds, accessToken };
  }

  const cards = await prisma.cardItem.findMany({
    where: { id: { in: requestedIds }, lotId: lot.id },
    include: { images: { orderBy: { sortOrder: 'asc' } } },
  });
  const cardById = new Map(cards.map((c) => [c.id, c]));

  const results: CardPublishOutcome[] = [];

  for (let i = 0; i < requestedIds.length; i += 1) {
    const cardId = requestedIds[i];
    const item = itemById.get(cardId);
    const card = cardById.get(cardId);
    const title = item?.title || (card ? generateTitle(card) : cardId);

    if (!approvedSet.has(cardId) || !item) {
      results.push({ cardId, title, status: 'not_approved', error: 'This card was not approved in this preview' });
      continue;
    }

    const existingAttempt = await prisma.cardListingAttempt.findUnique({
      where: { previewId_cardId: { previewId: preview.id, cardId } },
    });
    if (existingAttempt?.status === 'listed' && existingAttempt.listingId) {
      results.push({
        cardId,
        title,
        status: 'already_listed',
        listingId: existingAttempt.listingId,
        url: existingAttempt.url ?? undefined,
      });
      continue;
    }
    if (existingAttempt?.status === 'creating') {
      results.push({ cardId, title, status: 'in_progress', error: 'Publish is already in progress for this card' });
      continue;
    }

    if (!card) {
      results.push({ cardId, title, status: 'failed', error: 'Card no longer exists' });
      continue;
    }
    if (marketplace === 'ebay' && card.ebayItemId) {
      results.push({
        cardId,
        title,
        status: 'already_listed',
        listingId: card.ebayItemId,
        url: `https://www.ebay.com/itm/${card.ebayItemId}`,
      });
      continue;
    }
    if (marketplace === 'etsy' && card.etsyListingId) {
      results.push({
        cardId,
        title,
        status: 'already_listed',
        listingId: card.etsyListingId,
        url: `https://www.etsy.com/listing/${card.etsyListingId}`,
      });
      continue;
    }
    if (cardNeedsReview(card)) {
      results.push({ cardId, title, status: 'needs_review', error: 'Draft review is pending on the website' });
      continue;
    }
    if (cardVersion(card) !== item.version) {
      results.push({
        cardId,
        title,
        status: 'stale',
        error: 'Card changed after preview/approval. Create a new preview and re-approve before publishing.',
      });
      continue;
    }
    const freshProfile = await prisma.exportProfile.findUnique({ where: { lotId: lot.id } });
    if (listingProfileVersion(freshProfile) !== preview.profileVersion) {
      results.push({
        cardId,
        title,
        status: 'stale',
        error: 'Listing settings changed after this preview. Create a new preview and have the seller approve it.',
      });
      continue;
    }
    const activeProfile = freshProfile ?? profile;
    if (marketplace === 'ebay' && !offerTermsMatch(item, card, activeProfile)) {
      results.push({ cardId, title, status: 'stale', error: 'Best Offer terms changed. Preview and approve this card again.' });
      continue;
    }

    const uuid = existingAttempt?.uuid || randomBytes(16).toString('hex');
    // A photo edit may have committed since this batch loaded. Lock the card until
    // the publish claim is visible, but never hold that lock over a marketplace call.
    const claim = await prisma.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM "CardItem" WHERE id = ${cardId} AND "lotId" = ${lot.id}
          AND "updatedAt" = ${item.version}::timestamp AND NOT "needsReview" FOR UPDATE`;
      if (!locked.length) return 'stale';
      const active = await tx.cardListingAttempt.findFirst({ where: { cardId, marketplace, status: 'creating' } });
      if (active) return 'in_progress';
      const written = existingAttempt
        ? await tx.cardListingAttempt.updateMany({
          where: { id: existingAttempt.id, status: 'failed' },
          data: { status: 'creating', error: null },
        })
        : await tx.cardListingAttempt.createMany({
          data: [{ previewId: preview.id, cardId, marketplace, uuid, status: 'creating' }],
          skipDuplicates: true,
        });
      return written.count === 1 ? 'claimed' : 'stale';
    });
    if (claim !== 'claimed') {
      results.push({ cardId, title, status: claim, error: claim === 'in_progress'
        ? 'Publish is already in progress for this card' : 'Card changed before publishing. Create a new preview.' });
      continue;
    }

    try {
      if (marketplace === 'ebay') {
        const built = buildAddItemXml(card, activeProfile, imageBaseUrl, i, 0, uuid);
        if ('error' in built) throw new Error(built.error);
        const outcome = deps?.addEbay
          ? await deps.addEbay(built.xml, card.id, uuid)
          : await addEbayCardItem(ebayAuth!.creds, ebayAuth!.accessToken, built.xml);
        if (!outcome.ok || !outcome.itemId) {
          throw new Error(outcome.error || 'eBay rejected this listing');
        }
        const url = `https://www.ebay.com/itm/${outcome.itemId}`;
        await prisma.$transaction([
          prisma.cardListingAttempt.update({
            where: { previewId_cardId: { previewId: preview.id, cardId } },
            data: { status: 'listed', listingId: outcome.itemId, url, error: null },
          }),
          prisma.cardItem.update({
            where: { id: card.id },
            data: {
              ebayItemId: outcome.itemId,
              ebayListedAt: new Date(),
              status: 'Exported',
              listings: card.listings?.trim() ? card.listings : url,
            },
          }),
        ]);
        results.push({ cardId, title: built.summary.title, status: 'listed', listingId: outcome.itemId, url });
      } else {
        const published = deps?.publishEtsy
          ? await deps.publishEtsy(card, activeProfile)
          : await publishSingleCardOnEtsy(accountId, card, activeProfile);
        await prisma.$transaction([
          prisma.cardListingAttempt.update({
            where: { previewId_cardId: { previewId: preview.id, cardId } },
            data: { status: 'listed', listingId: published.listingId, url: published.listingUrl, error: null },
          }),
          prisma.cardItem.update({
            where: { id: card.id },
            data: {
              etsyListingId: published.listingId,
              etsyListedAt: new Date(),
              status: 'Exported',
              listings: card.listings?.trim() ? card.listings : published.listingUrl,
            },
          }),
        ]);
        results.push({
          cardId,
          title,
          status: 'listed',
          listingId: published.listingId,
          url: published.listingUrl,
        });
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Marketplace rejected this listing';
      await prisma.cardListingAttempt.update({
        where: { previewId_cardId: { previewId: preview.id, cardId } },
        data: { status: 'failed', error: message },
      });
      results.push({ cardId, title, status: 'failed', error: message });
    }
  }

  return {
    previewId: preview.id,
    lotId: lot.id,
    marketplace,
    listedCount: results.filter((r) => r.status === 'listed').length,
    alreadyListedCount: results.filter((r) => r.status === 'already_listed').length,
    failedCount: results.filter((r) => !['listed', 'already_listed'].includes(r.status)).length,
    results,
  };
}
