CREATE TABLE "AdReport" (
  "workspace" TEXT NOT NULL,
  "source" TEXT NOT NULL,
  "account" TEXT NOT NULL,
  "snapshot" JSONB,
  "successAt" TIMESTAMP(3),
  "triedAt" TIMESTAMP(3),
  "error" TEXT,
  "nextTry" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "lease" TEXT,
  CONSTRAINT "AdReport_pkey" PRIMARY KEY ("workspace", "source", "account")
);

CREATE TABLE "AdGrant" (
  "identity" TEXT NOT NULL PRIMARY KEY,
  "sealed" TEXT NOT NULL
);
