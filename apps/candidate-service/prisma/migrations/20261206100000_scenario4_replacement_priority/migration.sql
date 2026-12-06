ALTER TYPE "ApplicationStatus" ADD VALUE 'WITHDRAWN';

ALTER TABLE "AdmitCardGenerationRun"
ADD COLUMN "completedJobs" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN "failedJobs" INTEGER NOT NULL DEFAULT 0;

ALTER TABLE "AdmitCard"
ADD COLUMN "isUrgent" BOOLEAN NOT NULL DEFAULT FALSE;

UPDATE "AdmitCardGenerationRun" AS run
SET
    "completedJobs" = counts."completedJobs",
    "failedJobs" = counts."failedJobs"
FROM (
    SELECT
        "generationRunId",
        COUNT(*) FILTER (
            WHERE "status" IN ('READY', 'FAILED', 'INVALIDATED')
        )::INTEGER AS "completedJobs",
        COUNT(*) FILTER (WHERE "status" = 'FAILED')::INTEGER AS "failedJobs"
    FROM "AdmitCard"
    GROUP BY "generationRunId"
) AS counts
WHERE run."id" = counts."generationRunId";

ALTER TABLE "AdmitCardGenerationRun"
ADD CONSTRAINT "AdmitCardGenerationRun_job_counts_check"
CHECK (
    "totalJobs" >= 0
    AND "completedJobs" >= 0
    AND "failedJobs" >= 0
    AND "failedJobs" <= "completedJobs"
    AND "completedJobs" <= "totalJobs"
);

CREATE UNIQUE INDEX "AdmitCard_one_active_version_per_application_key"
ON "AdmitCard"("applicationId")
WHERE "status" <> 'INVALIDATED';

CREATE INDEX "AdmitCard_status_leaseExpiresAt_idx"
ON "AdmitCard"("status", "leaseExpiresAt");

CREATE INDEX "AdmitCardOutboxEvent_urgent_unpublished_idx"
ON "AdmitCardOutboxEvent"("availableAt", "createdAt", "id")
WHERE "eventType" = 'URGENT_GENERATE' AND "publishedAt" IS NULL;
