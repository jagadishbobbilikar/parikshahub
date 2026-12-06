CREATE TYPE "ScoringRunStatus" AS ENUM ('QUEUED', 'RUNNING', 'COMPLETED', 'COMPLETED_WITH_ERRORS');

ALTER TABLE "AnswerSheet"
    ADD COLUMN "candidateId" TEXT,
    ADD COLUMN "answers" JSONB;

CREATE INDEX "AnswerSheet_candidateId_examSessionId_idx"
    ON "AnswerSheet"("candidateId", "examSessionId");

ALTER TABLE "AnswerSheet"
    ADD CONSTRAINT "AnswerSheet_candidateId_fkey"
    FOREIGN KEY ("candidateId") REFERENCES "Candidate"("id")
    ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "AnswerSheetOutboxEvent"
    ADD COLUMN "revision" INTEGER NOT NULL DEFAULT 1,
    ADD CONSTRAINT "AnswerSheetOutboxEvent_revision_check" CHECK ("revision" > 0);

DROP INDEX "AnswerSheetOutboxEvent_answerSheetId_eventType_key";
CREATE UNIQUE INDEX "AnswerSheetOutboxEvent_answerSheetId_eventType_revision_key"
    ON "AnswerSheetOutboxEvent"("answerSheetId", "eventType", "revision");

CREATE TABLE "AnswerKeyVersion" (
    "id" TEXT NOT NULL,
    "examSessionId" TEXT NOT NULL,
    "versionNumber" INTEGER NOT NULL,
    "parentVersionId" TEXT,
    "revisionReason" TEXT NOT NULL,
    "revisionSummary" TEXT NOT NULL,
    "publishedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "AnswerKeyVersion_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "AnswerKeyVersion_versionNumber_check" CHECK ("versionNumber" > 0)
);

CREATE TABLE "AnswerKeyQuestion" (
    "id" TEXT NOT NULL,
    "answerKeyVersionId" TEXT NOT NULL,
    "questionNumber" INTEGER NOT NULL,
    "acceptedAnswers" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    "isDropped" BOOLEAN NOT NULL DEFAULT false,
    CONSTRAINT "AnswerKeyQuestion_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "AnswerKeyQuestion_questionNumber_check" CHECK ("questionNumber" BETWEEN 1 AND 150),
    CONSTRAINT "AnswerKeyQuestion_answers_check" CHECK (
        ("isDropped" = true AND cardinality("acceptedAnswers") = 0)
        OR
        ("isDropped" = false AND cardinality("acceptedAnswers") > 0)
    )
);

CREATE TABLE "NormalizationVersion" (
    "id" TEXT NOT NULL,
    "versionNumber" INTEGER NOT NULL,
    "overallMean" DECIMAL(9,4) NOT NULL,
    "overallStandardDeviation" DECIMAL(9,4) NOT NULL,
    "reason" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "NormalizationVersion_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "NormalizationVersion_versionNumber_check" CHECK ("versionNumber" > 0),
    CONSTRAINT "NormalizationVersion_overallStandardDeviation_check" CHECK ("overallStandardDeviation" > 0)
);

CREATE TABLE "ShiftNormalizationStatistic" (
    "id" TEXT NOT NULL,
    "normalizationVersionId" TEXT NOT NULL,
    "examSessionId" TEXT NOT NULL,
    "shiftMean" DECIMAL(9,4) NOT NULL,
    "shiftStandardDeviation" DECIMAL(9,4) NOT NULL,
    CONSTRAINT "ShiftNormalizationStatistic_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "ShiftNormalizationStatistic_shiftStandardDeviation_check" CHECK ("shiftStandardDeviation" > 0)
);

CREATE TABLE "ScoringRun" (
    "id" TEXT NOT NULL,
    "examSessionId" TEXT NOT NULL,
    "answerKeyVersionId" TEXT NOT NULL,
    "normalizationVersionId" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "status" "ScoringRunStatus" NOT NULL DEFAULT 'QUEUED',
    "totalJobs" INTEGER NOT NULL DEFAULT 0,
    "skippedSheets" INTEGER NOT NULL DEFAULT 0,
    "completedJobs" INTEGER NOT NULL DEFAULT 0,
    "failedJobs" INTEGER NOT NULL DEFAULT 0,
    "publishedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "ScoringRun_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "ScoringRun_job_counts_check" CHECK (
        "totalJobs" >= 0 AND "skippedSheets" >= 0
        AND "completedJobs" >= 0 AND "failedJobs" >= 0
        AND "completedJobs" + "failedJobs" <= "totalJobs"
    )
);

ALTER TABLE "ScoringJob"
    ADD COLUMN "scoringRunId" TEXT,
    ADD COLUMN "rawMarks" DECIMAL(8,2),
    ADD COLUMN "normalizedMarks" DECIMAL(8,2),
    ADD COLUMN "wrongAnswerCount" INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN "blankAnswerCount" INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN "completedAt" TIMESTAMP(3);

CREATE TABLE "ScoringResultRevision" (
    "id" TEXT NOT NULL,
    "answerSheetId" TEXT NOT NULL,
    "candidateId" TEXT NOT NULL,
    "scoringJobId" TEXT NOT NULL,
    "revision" INTEGER NOT NULL,
    "sourceImageSha256" TEXT NOT NULL,
    "answerKeyVersionId" TEXT NOT NULL,
    "normalizationVersionId" TEXT NOT NULL,
    "rawMarks" DECIMAL(8,2) NOT NULL,
    "normalizedMarks" DECIMAL(8,2) NOT NULL,
    "wrongAnswerCount" INTEGER NOT NULL,
    "blankAnswerCount" INTEGER NOT NULL,
    "reason" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ScoringResultRevision_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "ScoringResultRevision_revision_check" CHECK ("revision" > 0)
);

CREATE UNIQUE INDEX "AnswerKeyVersion_examSessionId_versionNumber_key"
    ON "AnswerKeyVersion"("examSessionId", "versionNumber");
CREATE INDEX "AnswerKeyVersion_examSessionId_publishedAt_idx"
    ON "AnswerKeyVersion"("examSessionId", "publishedAt");
CREATE UNIQUE INDEX "AnswerKeyQuestion_answerKeyVersionId_questionNumber_key"
    ON "AnswerKeyQuestion"("answerKeyVersionId", "questionNumber");
CREATE UNIQUE INDEX "NormalizationVersion_versionNumber_key"
    ON "NormalizationVersion"("versionNumber");
CREATE UNIQUE INDEX "ShiftNormalizationStatistic_normalizationVersionId_examSessionId_key"
    ON "ShiftNormalizationStatistic"("normalizationVersionId", "examSessionId");
CREATE UNIQUE INDEX "ScoringRun_examSessionId_answerKeyVersionId_normalizationVersionId_key"
    ON "ScoringRun"("examSessionId", "answerKeyVersionId", "normalizationVersionId");
CREATE INDEX "ScoringRun_status_createdAt_idx"
    ON "ScoringRun"("status", "createdAt");
CREATE INDEX "ScoringJob_scoringRunId_status_idx"
    ON "ScoringJob"("scoringRunId", "status");
CREATE UNIQUE INDEX "ScoringResultRevision_scoringJobId_key"
    ON "ScoringResultRevision"("scoringJobId");
CREATE UNIQUE INDEX "ScoringResultRevision_answerSheetId_revision_key"
    ON "ScoringResultRevision"("answerSheetId", "revision");
CREATE INDEX "ScoringResultRevision_candidateId_createdAt_idx"
    ON "ScoringResultRevision"("candidateId", "createdAt");

ALTER TABLE "AnswerKeyVersion"
    ADD CONSTRAINT "AnswerKeyVersion_examSessionId_fkey"
    FOREIGN KEY ("examSessionId") REFERENCES "ExamSession"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE,
    ADD CONSTRAINT "AnswerKeyVersion_parentVersionId_fkey"
    FOREIGN KEY ("parentVersionId") REFERENCES "AnswerKeyVersion"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "AnswerKeyQuestion"
    ADD CONSTRAINT "AnswerKeyQuestion_answerKeyVersionId_fkey"
    FOREIGN KEY ("answerKeyVersionId") REFERENCES "AnswerKeyVersion"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "ShiftNormalizationStatistic"
    ADD CONSTRAINT "ShiftNormalizationStatistic_normalizationVersionId_fkey"
    FOREIGN KEY ("normalizationVersionId") REFERENCES "NormalizationVersion"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE,
    ADD CONSTRAINT "ShiftNormalizationStatistic_examSessionId_fkey"
    FOREIGN KEY ("examSessionId") REFERENCES "ExamSession"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "ScoringRun"
    ADD CONSTRAINT "ScoringRun_examSessionId_fkey"
    FOREIGN KEY ("examSessionId") REFERENCES "ExamSession"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE,
    ADD CONSTRAINT "ScoringRun_answerKeyVersionId_fkey"
    FOREIGN KEY ("answerKeyVersionId") REFERENCES "AnswerKeyVersion"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE,
    ADD CONSTRAINT "ScoringRun_normalizationVersionId_fkey"
    FOREIGN KEY ("normalizationVersionId") REFERENCES "NormalizationVersion"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "ScoringJob"
    ADD CONSTRAINT "ScoringJob_answerKeyVersionId_fkey"
    FOREIGN KEY ("answerKeyVersionId") REFERENCES "AnswerKeyVersion"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE,
    ADD CONSTRAINT "ScoringJob_normalizationVersionId_fkey"
    FOREIGN KEY ("normalizationVersionId") REFERENCES "NormalizationVersion"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE,
    ADD CONSTRAINT "ScoringJob_scoringRunId_fkey"
    FOREIGN KEY ("scoringRunId") REFERENCES "ScoringRun"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "ScoringResultRevision"
    ADD CONSTRAINT "ScoringResultRevision_answerSheetId_fkey"
    FOREIGN KEY ("answerSheetId") REFERENCES "AnswerSheet"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE,
    ADD CONSTRAINT "ScoringResultRevision_candidateId_fkey"
    FOREIGN KEY ("candidateId") REFERENCES "Candidate"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE,
    ADD CONSTRAINT "ScoringResultRevision_scoringJobId_fkey"
    FOREIGN KEY ("scoringJobId") REFERENCES "ScoringJob"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE,
    ADD CONSTRAINT "ScoringResultRevision_answerKeyVersionId_fkey"
    FOREIGN KEY ("answerKeyVersionId") REFERENCES "AnswerKeyVersion"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE,
    ADD CONSTRAINT "ScoringResultRevision_normalizationVersionId_fkey"
    FOREIGN KEY ("normalizationVersionId") REFERENCES "NormalizationVersion"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
