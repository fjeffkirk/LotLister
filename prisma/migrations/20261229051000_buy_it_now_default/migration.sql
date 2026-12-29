-- Change only new profile defaults. Keep saved formats and per-card overrides intact.
ALTER TABLE "ExportProfile"
  ALTER COLUMN "listingType" SET DEFAULT 'BuyItNow',
  ALTER COLUMN "templateName" SET DEFAULT 'Card listings';
