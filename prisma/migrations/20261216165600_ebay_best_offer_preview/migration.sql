CREATE TABLE "EbayBestOfferPreviewLine" (
    "id" TEXT NOT NULL,
    "previewId" TEXT NOT NULL,
    "userEmail" TEXT NOT NULL,
    "itemId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "before" JSONB NOT NULL,
    "action" TEXT NOT NULL,
    "minimum" INTEGER,
    "underCents" INTEGER NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "reason" TEXT,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "EbayBestOfferPreviewLine_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "EbayBestOfferPreviewLine_previewId_itemId_key" ON "EbayBestOfferPreviewLine"("previewId", "itemId");
CREATE INDEX "EbayBestOfferPreviewLine_previewId_userEmail_status_idx" ON "EbayBestOfferPreviewLine"("previewId", "userEmail", "status");
CREATE INDEX "EbayBestOfferPreviewLine_userEmail_idx" ON "EbayBestOfferPreviewLine"("userEmail");
ALTER TABLE "EbayBestOfferPreviewLine" ADD CONSTRAINT "EbayBestOfferPreviewLine_userEmail_fkey"
  FOREIGN KEY ("userEmail") REFERENCES "EbayConnection"("userEmail") ON DELETE CASCADE ON UPDATE CASCADE;
