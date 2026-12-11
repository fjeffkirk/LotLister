-- A lot with no actual requested launch time is prepared for manual approval.
ALTER TABLE "ExportProfile" ALTER COLUMN "scheduleMode" SET DEFAULT 'Immediate';

-- Preserve real or partially entered seller schedules. No publish job is created.
WITH repaired AS (
  UPDATE "ExportProfile"
  SET "scheduleMode" = 'Immediate', "updatedAt" = CURRENT_TIMESTAMP
  WHERE "scheduleMode" = 'Scheduled'
    AND COALESCE(BTRIM("scheduleDate"), '') = ''
    AND COALESCE(BTRIM("scheduleTime"), '') = ''
  RETURNING "lotId"
)
UPDATE "CardListingPreview"
SET "status" = 'dismissed', "approvedAt" = NULL, "approvedIds" = '[]'::jsonb
WHERE "lotId" IN (SELECT "lotId" FROM repaired)
  AND "status" IN ('previewed', 'approved');
