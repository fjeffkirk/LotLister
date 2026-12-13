-- CreateTable
CREATE TABLE "YoutubeTracker" (
    "connectionId" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "bulk" BOOLEAN NOT NULL DEFAULT false,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "heartbeat" TIMESTAMP(3),
    "lastOk" TIMESTAMP(3),
    "lastScan" TIMESTAMP(3),
    "fullScan" TIMESTAMP(3),
    "error" TEXT,
    "failures" INTEGER NOT NULL DEFAULT 0,
    "nextAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lease" TEXT,
    "leaseUntil" TIMESTAMP(3),
    "reportsAt" TIMESTAMP(3),
    "reportsLease" TIMESTAMP(3),
    "reportError" TEXT,
    "batchRetryAt" TIMESTAMP(3),

    CONSTRAINT "YoutubeTracker_pkey" PRIMARY KEY ("connectionId")
);

-- CreateTable
CREATE TABLE "YoutubeTrackedVideo" (
    "connectionId" TEXT NOT NULL,
    "videoId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "visibility" TEXT NOT NULL,
    "uploadStatus" TEXT,
    "region" JSONB,
    "scheduledAt" TIMESTAMP(3),
    "uploadedAt" TIMESTAMP(3),
    "publishedAt" TIMESTAMP(3),
    "firstPublicAt" TIMESTAMP(3),
    "ambiguous" BOOLEAN NOT NULL DEFAULT false,
    "seconds" DOUBLE PRECISION,
    "editSeconds" DOUBLE PRECISION,
    "topic" TEXT,
    "format" TEXT,
    "contentType" TEXT,
    "pinned" BOOLEAN NOT NULL DEFAULT false,
    "preViews" BIGINT,
    "checkedAt" TIMESTAMP(3) NOT NULL,
    "missingSince" TIMESTAMP(3),

    CONSTRAINT "YoutubeTrackedVideo_pkey" PRIMARY KEY ("connectionId","videoId")
);

-- CreateTable
CREATE TABLE "YoutubeObservation" (
    "connectionId" TEXT NOT NULL,
    "videoId" TEXT NOT NULL,
    "bucket" TIMESTAMP(3) NOT NULL,
    "observedAt" TIMESTAMP(3) NOT NULL,
    "source" TEXT NOT NULL,
    "views" BIGINT,
    "likes" BIGINT,
    "comments" BIGINT,

    CONSTRAINT "YoutubeObservation_pkey" PRIMARY KEY ("connectionId","videoId","bucket")
);

-- CreateTable
CREATE TABLE "YoutubeReport" (
    "connectionId" TEXT NOT NULL,
    "videoId" TEXT NOT NULL,
    "report" TEXT NOT NULL,
    "period" TEXT NOT NULL,
    "observedAt" TIMESTAMP(3) NOT NULL,
    "payload" JSONB NOT NULL,

    CONSTRAINT "YoutubeReport_pkey" PRIMARY KEY ("connectionId","videoId","report","period")
);

-- CreateTable
CREATE TABLE "YoutubeStudioEntry" (
    "connectionId" TEXT NOT NULL,
    "videoId" TEXT NOT NULL,
    "window" TEXT NOT NULL,
    "zone" TEXT NOT NULL,
    "capturedAt" TIMESTAMP(3) NOT NULL,
    "source" TEXT NOT NULL,
    "payload" JSONB NOT NULL,

    CONSTRAINT "YoutubeStudioEntry_pkey" PRIMARY KEY ("connectionId","videoId","window","capturedAt")
);

-- CreateTable
CREATE TABLE "YoutubeMeter" (
    "day" TEXT NOT NULL,
    "category" TEXT NOT NULL,
    "calls" INTEGER NOT NULL,

    CONSTRAINT "YoutubeMeter_pkey" PRIMARY KEY ("day","category")
);

-- CreateIndex
CREATE INDEX "YoutubeTrackedVideo_connectionId_publishedAt_idx" ON "YoutubeTrackedVideo"("connectionId", "publishedAt");

-- CreateIndex
CREATE INDEX "YoutubeObservation_connectionId_videoId_observedAt_idx" ON "YoutubeObservation"("connectionId", "videoId", "observedAt");

-- CreateIndex
CREATE INDEX "YoutubeReport_connectionId_report_observedAt_idx" ON "YoutubeReport"("connectionId", "report", "observedAt");

-- CreateIndex
CREATE INDEX "YoutubeStudioEntry_connectionId_capturedAt_idx" ON "YoutubeStudioEntry"("connectionId", "capturedAt");

-- AddForeignKey
ALTER TABLE "YoutubeTracker" ADD CONSTRAINT "YoutubeTracker_connectionId_fkey" FOREIGN KEY ("connectionId") REFERENCES "YoutubeConnection"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "YoutubeTrackedVideo" ADD CONSTRAINT "YoutubeTrackedVideo_connectionId_fkey" FOREIGN KEY ("connectionId") REFERENCES "YoutubeTracker"("connectionId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "YoutubeObservation" ADD CONSTRAINT "YoutubeObservation_connectionId_videoId_fkey" FOREIGN KEY ("connectionId", "videoId") REFERENCES "YoutubeTrackedVideo"("connectionId", "videoId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "YoutubeReport" ADD CONSTRAINT "YoutubeReport_connectionId_fkey" FOREIGN KEY ("connectionId") REFERENCES "YoutubeTracker"("connectionId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "YoutubeStudioEntry" ADD CONSTRAINT "YoutubeStudioEntry_connectionId_fkey" FOREIGN KEY ("connectionId") REFERENCES "YoutubeTracker"("connectionId") ON DELETE CASCADE ON UPDATE CASCADE;

-- One-time owner opt-in for Brain Pickle. Later disconnects do not silently re-enable collection.
INSERT INTO "YoutubeTracker" ("connectionId")
SELECT "id" FROM "YoutubeConnection"
WHERE "channelId" = 'UClH7BAXMtV2jscdCtFLDptw' AND "status" = 'connected'
ON CONFLICT DO NOTHING;
