ALTER TABLE "AdmitCardGenerationRun"
ADD COLUMN "enqueueCompleted" BOOLEAN NOT NULL DEFAULT FALSE,
ADD COLUMN "enqueueFailed" BOOLEAN NOT NULL DEFAULT FALSE;

UPDATE "AdmitCardGenerationRun"
SET
    "enqueueCompleted" = TRUE,
    "enqueueFailed" = (
        "status" = 'COMPLETED_WITH_ERRORS'
        AND "failedJobs" = 0
    ),
    "startedAt" = COALESCE("startedAt", "createdAt");

UPDATE "AdmitCardGenerationRun"
SET
    "status" = CASE
        WHEN "completedJobs" = "totalJobs" AND (
            "enqueueFailed" OR "failedJobs" > 0
        ) THEN 'COMPLETED_WITH_ERRORS'::"AdmitCardGenerationRunStatus"
        WHEN "completedJobs" = "totalJobs" THEN 'COMPLETED'::"AdmitCardGenerationRunStatus"
        ELSE 'RUNNING'::"AdmitCardGenerationRunStatus"
    END,
    "completedAt" = CASE
        WHEN "completedJobs" = "totalJobs" THEN COALESCE("completedAt", CURRENT_TIMESTAMP)
        ELSE NULL
    END;

ALTER TABLE "AdmitCardGenerationRun"
ADD CONSTRAINT "AdmitCardGenerationRun_enqueue_failed_check"
CHECK (NOT "enqueueFailed" OR "enqueueCompleted");

ALTER TABLE "AdmitCardGenerationRun"
ADD CONSTRAINT "AdmitCardGenerationRun_terminal_state_check"
CHECK (
    (
        "status" = 'COMPLETED'
        AND "enqueueCompleted"
        AND "completedJobs" = "totalJobs"
        AND "failedJobs" = 0
        AND NOT "enqueueFailed"
        AND "completedAt" IS NOT NULL
    )
    OR (
        "status" = 'COMPLETED_WITH_ERRORS'
        AND "enqueueCompleted"
        AND "completedJobs" = "totalJobs"
        AND ("failedJobs" > 0 OR "enqueueFailed")
        AND "completedAt" IS NOT NULL
    )
    OR (
        "status" IN ('PENDING', 'RUNNING')
        AND "completedAt" IS NULL
    )
);
