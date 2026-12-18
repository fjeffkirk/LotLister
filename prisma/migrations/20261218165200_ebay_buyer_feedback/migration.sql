CREATE TABLE "EbayBuyerFeedbackPreview" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "userEmail" TEXT NOT NULL,
  "sellerKey" TEXT NOT NULL,
  "lines" JSONB NOT NULL,
  "expiresAt" TIMESTAMP(3) NOT NULL
);
CREATE INDEX "EbayBuyerFeedbackPreview_userEmail_expiresAt_idx"
  ON "EbayBuyerFeedbackPreview"("userEmail", "expiresAt");

CREATE TABLE "EbayBuyerFeedbackAttempt" (
  "sellerKey" TEXT NOT NULL,
  "orderLineId" TEXT NOT NULL,
  "status" TEXT NOT NULL,
  "feedbackId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY ("sellerKey", "orderLineId")
);
