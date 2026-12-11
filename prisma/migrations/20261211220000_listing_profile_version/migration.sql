-- Ties a card listing preview to the lot export profile it was built from.
ALTER TABLE "CardListingPreview" ADD COLUMN IF NOT EXISTS "profileVersion" TEXT;
