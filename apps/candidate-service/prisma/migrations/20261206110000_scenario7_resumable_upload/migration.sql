CREATE TYPE "UploadBatchStatus" AS ENUM ('UPLOADING', 'UPLOAD_COMPLETE');
CREATE TYPE "AnswerSheetUploadStatus" AS ENUM ('PENDING', 'UPLOADED');
CREATE TYPE "ScoringJobStatus" AS ENUM ('QUEUED', 'PROCESSING', 'COMPLETED', 'FAILED');

CREATE TABLE "ScanningHub" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ScanningHub_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "UploadBatch" (
    "id" TEXT NOT NULL,
    "examSessionId" TEXT NOT NULL,
    "manifestHash" TEXT NOT NULL,
    "expectedSheetCount" INTEGER NOT NULL,
    "status" "UploadBatchStatus" NOT NULL DEFAULT 'UPLOADING',
    "uploadCompletedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "UploadBatch_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "UploadBatch_expectedSheetCount_check" CHECK ("expectedSheetCount" > 0)
);

CREATE TABLE "UploadBatchSubmission" (
    "id" TEXT NOT NULL,
    "uploadBatchId" TEXT NOT NULL,
    "hubId" TEXT NOT NULL,
    "clientBatchId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "UploadBatchSubmission_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "AnswerSheet" (
    "id" TEXT NOT NULL,
    "logicalSheetId" TEXT NOT NULL,
    "examSessionId" TEXT NOT NULL,
    "uploadStatus" "AnswerSheetUploadStatus" NOT NULL DEFAULT 'PENDING',
    "imageSha256" TEXT,
    "objectKey" TEXT,
    "contentType" TEXT,
    "sizeBytes" INTEGER,
    "traceId" TEXT NOT NULL,
    "uploadedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "AnswerSheet_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "AnswerSheet_sizeBytes_check" CHECK ("sizeBytes" IS NULL OR "sizeBytes" >= 0),
    CONSTRAINT "AnswerSheet_upload_metadata_check" CHECK (
        ("uploadStatus" = 'PENDING' AND "imageSha256" IS NULL AND "objectKey" IS NULL AND "uploadedAt" IS NULL)
        OR
        ("uploadStatus" = 'UPLOADED' AND "imageSha256" IS NOT NULL AND "objectKey" IS NOT NULL AND "uploadedAt" IS NOT NULL)
    )
);

CREATE TABLE "UploadBatchSheet" (
    "uploadBatchId" TEXT NOT NULL,
    "answerSheetId" TEXT NOT NULL,
    CONSTRAINT "UploadBatchSheet_pkey" PRIMARY KEY ("uploadBatchId", "answerSheetId")
);

CREATE TABLE "AnswerSheetOutboxEvent" (
    "id" TEXT NOT NULL,
    "answerSheetId" TEXT NOT NULL,
    "eventType" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "availableAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "publishedAt" TIMESTAMP(3),
    "leaseToken" TEXT,
    "leaseExpiresAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "AnswerSheetOutboxEvent_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "AnswerSheetOutboxEvent_attempts_check" CHECK ("attempts" >= 0)
);

CREATE TABLE "ScoringJob" (
    "id" TEXT NOT NULL,
    "answerSheetId" TEXT NOT NULL,
    "revision" INTEGER NOT NULL DEFAULT 1,
    "sourceImageSha256" TEXT NOT NULL,
    "answerKeyVersionId" TEXT,
    "normalizationVersionId" TEXT,
    "status" "ScoringJobStatus" NOT NULL DEFAULT 'QUEUED',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "ScoringJob_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "ScoringJob_revision_check" CHECK ("revision" > 0)
);

CREATE UNIQUE INDEX "ScanningHub_name_key" ON "ScanningHub"("name");
CREATE UNIQUE INDEX "ScanningHub_tokenHash_key" ON "ScanningHub"("tokenHash");
CREATE UNIQUE INDEX "UploadBatch_manifestHash_key" ON "UploadBatch"("manifestHash");
CREATE INDEX "UploadBatch_examSessionId_createdAt_idx" ON "UploadBatch"("examSessionId", "createdAt");
CREATE UNIQUE INDEX "UploadBatchSubmission_hubId_clientBatchId_key" ON "UploadBatchSubmission"("hubId", "clientBatchId");
CREATE INDEX "UploadBatchSubmission_uploadBatchId_idx" ON "UploadBatchSubmission"("uploadBatchId");
CREATE UNIQUE INDEX "AnswerSheet_logicalSheetId_key" ON "AnswerSheet"("logicalSheetId");
CREATE UNIQUE INDEX "AnswerSheet_objectKey_key" ON "AnswerSheet"("objectKey");
CREATE UNIQUE INDEX "AnswerSheet_traceId_key" ON "AnswerSheet"("traceId");
CREATE INDEX "AnswerSheet_examSessionId_uploadStatus_idx" ON "AnswerSheet"("examSessionId", "uploadStatus");
CREATE INDEX "UploadBatchSheet_answerSheetId_idx" ON "UploadBatchSheet"("answerSheetId");
CREATE UNIQUE INDEX "AnswerSheetOutboxEvent_answerSheetId_eventType_key" ON "AnswerSheetOutboxEvent"("answerSheetId", "eventType");
CREATE INDEX "AnswerSheetOutboxEvent_publishedAt_availableAt_idx" ON "AnswerSheetOutboxEvent"("publishedAt", "availableAt");
CREATE INDEX "AnswerSheetOutboxEvent_leaseExpiresAt_idx" ON "AnswerSheetOutboxEvent"("leaseExpiresAt");
CREATE UNIQUE INDEX "ScoringJob_answerSheetId_revision_key" ON "ScoringJob"("answerSheetId", "revision");
CREATE INDEX "ScoringJob_status_createdAt_idx" ON "ScoringJob"("status", "createdAt");

ALTER TABLE "UploadBatch"
    ADD CONSTRAINT "UploadBatch_examSessionId_fkey"
    FOREIGN KEY ("examSessionId") REFERENCES "ExamSession"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "UploadBatchSubmission"
    ADD CONSTRAINT "UploadBatchSubmission_uploadBatchId_fkey"
    FOREIGN KEY ("uploadBatchId") REFERENCES "UploadBatch"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "UploadBatchSubmission"
    ADD CONSTRAINT "UploadBatchSubmission_hubId_fkey"
    FOREIGN KEY ("hubId") REFERENCES "ScanningHub"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "AnswerSheet"
    ADD CONSTRAINT "AnswerSheet_examSessionId_fkey"
    FOREIGN KEY ("examSessionId") REFERENCES "ExamSession"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "UploadBatchSheet"
    ADD CONSTRAINT "UploadBatchSheet_uploadBatchId_fkey"
    FOREIGN KEY ("uploadBatchId") REFERENCES "UploadBatch"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "UploadBatchSheet"
    ADD CONSTRAINT "UploadBatchSheet_answerSheetId_fkey"
    FOREIGN KEY ("answerSheetId") REFERENCES "AnswerSheet"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "AnswerSheetOutboxEvent"
    ADD CONSTRAINT "AnswerSheetOutboxEvent_answerSheetId_fkey"
    FOREIGN KEY ("answerSheetId") REFERENCES "AnswerSheet"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "ScoringJob"
    ADD CONSTRAINT "ScoringJob_answerSheetId_fkey"
    FOREIGN KEY ("answerSheetId") REFERENCES "AnswerSheet"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
