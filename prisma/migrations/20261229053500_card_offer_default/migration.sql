-- New eBay card profiles use the per-card policy. Preserve saved choices and product listings.
ALTER TABLE "ExportProfile" ALTER COLUMN "bestOfferEnabled" SET DEFAULT true;
