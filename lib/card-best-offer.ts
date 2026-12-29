import type { ExportProfile } from '@prisma/client';
import { cardListingType } from './card-fields';

export const OFFER_START_USD = 10;
export const MINIMUM_PERCENT = 85;

export type CardOfferProfile = Partial<Pick<ExportProfile,
  'listingType' | 'bestOfferEnabled' | 'bestOfferAutoAcceptPrice' | 'bestOfferMinimumPrice'
>>;

export function hasFixedOffers(profile: CardOfferProfile): boolean {
  return profile.bestOfferMinimumPrice != null || profile.bestOfferAutoAcceptPrice != null;
}

export function cardOfferPolicy(profile: CardOfferProfile) {
  if (profile.bestOfferEnabled === false) return { mode: 'off' } as const;
  if (hasFixedOffers(profile)) return { mode: 'fixed' } as const;
  return {
    mode: 'perCard', minimumListingPrice: OFFER_START_USD,
    minimumPercent: MINIMUM_PERCENT, round: 'upToCent', autoAccept: false,
  } as const;
}

const noOffer = { bestOffer: false, bestOfferMinimumPrice: null, bestOfferAutoAcceptPrice: null };

/** The actual terms for a new eBay card listing. Always use the asking price, before shipping. */
export function cardBestOffer(
  card: { listingType?: string | null; salePrice?: number | null },
  profile: CardOfferProfile
) {
  const price = card.salePrice;
  if (profile.bestOfferEnabled === false || cardListingType(card, profile) !== 'BuyItNow'
      || price == null || !Number.isFinite(price) || price <= 0) return noOffer;

  // Retain explicit fixed-dollar settings from older lots. New profiles leave both fields empty.
  if (hasFixedOffers(profile)) {
    return {
      bestOffer: true,
      bestOfferMinimumPrice: profile.bestOfferMinimumPrice ?? null,
      bestOfferAutoAcceptPrice: profile.bestOfferAutoAcceptPrice ?? null,
    };
  }

  // Match StartPrice and do all percentage arithmetic in cents. Never round the minimum down.
  const cents = Math.round(Number(price.toFixed(2)) * 100);
  if (cents < OFFER_START_USD * 100) return noOffer;
  return {
    bestOffer: true,
    bestOfferMinimumPrice: Math.ceil(cents * MINIMUM_PERCENT / 100) / 100,
    bestOfferAutoAcceptPrice: null,
  };
}
