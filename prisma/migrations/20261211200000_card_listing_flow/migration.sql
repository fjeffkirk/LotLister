-- New cards no longer default to Baseball or to a condition nobody judged. Existing values stay as they are.
ALTER TABLE "CardItem" ALTER COLUMN "category" SET DEFAULT '';
ALTER TABLE "CardItem" ALTER COLUMN "condition" SET DEFAULT '';

ALTER TABLE "CardItem" ADD COLUMN IF NOT EXISTS "quantity" INTEGER NOT NULL DEFAULT 1;
ALTER TABLE "CardItem" ADD COLUMN IF NOT EXISTS "ebayCategoryId" TEXT;
ALTER TABLE "CardItem" ADD COLUMN IF NOT EXISTS "itemSpecifics" TEXT;
ALTER TABLE "CardItem" ADD COLUMN IF NOT EXISTS "suggestedPrice" DOUBLE PRECISION;
ALTER TABLE "CardItem" ADD COLUMN IF NOT EXISTS "priceComps" TEXT;
ALTER TABLE "CardItem" ADD COLUMN IF NOT EXISTS "reviewNotes" TEXT;
ALTER TABLE "CardItem" ADD COLUMN IF NOT EXISTS "conditionNotes" TEXT;

CREATE TABLE IF NOT EXISTS "CardListingPreview" (
  "id" TEXT NOT NULL,
  "userEmail" TEXT NOT NULL,
  "lotId" TEXT NOT NULL,
  "marketplace" TEXT NOT NULL,
  "status" TEXT NOT NULL,
  "items" JSONB NOT NULL,
  "approvedAt" TIMESTAMP(3),
  "approvedIds" JSONB,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "CardListingPreview_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "CardListingPreview_userEmail_lotId_idx" ON "CardListingPreview"("userEmail", "lotId");

CREATE TABLE IF NOT EXISTS "CardListingAttempt" (
  "id" TEXT NOT NULL,
  "previewId" TEXT NOT NULL,
  "cardId" TEXT NOT NULL,
  "marketplace" TEXT NOT NULL,
  "uuid" TEXT NOT NULL,
  "status" TEXT NOT NULL,
  "listingId" TEXT,
  "url" TEXT,
  "error" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "CardListingAttempt_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "CardListingAttempt_previewId_cardId_key" ON "CardListingAttempt"("previewId", "cardId");
CREATE INDEX IF NOT EXISTS "CardListingAttempt_cardId_idx" ON "CardListingAttempt"("cardId");
