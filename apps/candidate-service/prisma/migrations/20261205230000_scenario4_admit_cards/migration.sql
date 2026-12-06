CREATE TYPE "AdmitCardStatus" AS ENUM (
    'PENDING',
    'PROCESSING',
    'READY',
    'FAILED',
    'INVALIDATED'
);

CREATE TYPE "AdmitCardGenerationRunStatus" AS ENUM (
    'PENDING',
    'RUNNING',
    'COMPLETED',
    'COMPLETED_WITH_ERRORS'
);

ALTER TABLE "Candidate"
ADD COLUMN "admitCardAccessTokenHash" TEXT;

CREATE UNIQUE INDEX "Candidate_admitCardAccessTokenHash_key"
ON "Candidate"("admitCardAccessTokenHash");

CREATE TABLE "AdmitCardGenerationRun" (
    "id" TEXT NOT NULL,
    "status" "AdmitCardGenerationRunStatus" NOT NULL DEFAULT 'PENDING',
    "totalJobs" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "startedAt" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),
    CONSTRAINT "AdmitCardGenerationRun_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "AdmitCardGenerationRun_totalJobs_check" CHECK ("totalJobs" >= 0)
);

CREATE TABLE "AdmitCard" (
    "id" TEXT NOT NULL,
    "applicationId" TEXT NOT NULL,
    "generationRunId" TEXT NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "status" "AdmitCardStatus" NOT NULL DEFAULT 'PENDING',
    "verificationToken" TEXT NOT NULL,
    "objectKey" TEXT,
    "outputSha256" TEXT,
    "outputSizeBytes" INTEGER,
    "attemptCount" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMP(3),
    "leaseToken" TEXT,
    "leaseExpiresAt" TIMESTAMP(3),
    "lastError" TEXT,
    "generatedAt" TIMESTAMP(3),
    "invalidatedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "AdmitCard_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "AdmitCard_version_check" CHECK ("version" > 0),
    CONSTRAINT "AdmitCard_attemptCount_check" CHECK ("attemptCount" >= 0),
    CONSTRAINT "AdmitCard_outputSizeBytes_check" CHECK ("outputSizeBytes" IS NULL OR "outputSizeBytes" >= 0),
    CONSTRAINT "AdmitCard_ready_fields_check" CHECK (
        "status" <> 'READY'
        OR (
            "objectKey" IS NOT NULL
            AND "outputSha256" IS NOT NULL
            AND "outputSizeBytes" IS NOT NULL
            AND "generatedAt" IS NOT NULL
        )
    ),
    CONSTRAINT "AdmitCard_lease_fields_check" CHECK (
        (
            "status" = 'PROCESSING'
            AND "leaseToken" IS NOT NULL
            AND "leaseExpiresAt" IS NOT NULL
        )
        OR (
            "status" <> 'PROCESSING'
            AND "leaseToken" IS NULL
            AND "leaseExpiresAt" IS NULL
        )
    )
);

CREATE UNIQUE INDEX "AdmitCard_applicationId_version_key"
ON "AdmitCard"("applicationId", "version");

CREATE UNIQUE INDEX "AdmitCard_verificationToken_key"
ON "AdmitCard"("verificationToken");

CREATE UNIQUE INDEX "AdmitCard_objectKey_key"
ON "AdmitCard"("objectKey");

CREATE INDEX "AdmitCard_status_nextAttemptAt_idx"
ON "AdmitCard"("status", "nextAttemptAt");

CREATE INDEX "AdmitCard_generationRunId_status_idx"
ON "AdmitCard"("generationRunId", "status");

ALTER TABLE "AdmitCard"
ADD CONSTRAINT "AdmitCard_applicationId_fkey"
FOREIGN KEY ("applicationId") REFERENCES "Application"("id")
ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "AdmitCard"
ADD CONSTRAINT "AdmitCard_generationRunId_fkey"
FOREIGN KEY ("generationRunId") REFERENCES "AdmitCardGenerationRun"("id")
ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "AdmitCardOutboxEvent" (
    "id" TEXT NOT NULL,
    "admitCardId" TEXT NOT NULL,
    "eventType" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "availableAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "publishedAt" TIMESTAMP(3),
    "leaseToken" TEXT,
    "leaseExpiresAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "AdmitCardOutboxEvent_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "AdmitCardOutboxEvent_attempts_check" CHECK ("attempts" >= 0)
);

CREATE INDEX "AdmitCardOutboxEvent_publishedAt_availableAt_idx"
ON "AdmitCardOutboxEvent"("publishedAt", "availableAt");

CREATE INDEX "AdmitCardOutboxEvent_leaseExpiresAt_idx"
ON "AdmitCardOutboxEvent"("leaseExpiresAt");

ALTER TABLE "AdmitCardOutboxEvent"
ADD CONSTRAINT "AdmitCardOutboxEvent_admitCardId_fkey"
FOREIGN KEY ("admitCardId") REFERENCES "AdmitCard"("id")
ON DELETE RESTRICT ON UPDATE CASCADE;
