import { Prisma } from "../../../apps/candidate-service/src/generated/prisma/client";
import { prisma } from "../../../apps/candidate-service/src/config/database";

export interface ScoringRequestedMessage {
  schemaVersion: 1;
  eventType: "SCORING_REQUESTED";
  eventId: string;
  answerSheetId: string;
  logicalSheetId: string;
  examSessionId: string;
  traceId: string;
  imageSha256: string;
  objectKey: string;
  uploadedAt: string;
  scoringJobId?: string;
  scoringJobRevision?: number;
  scoringRunId?: string;
  answerKeyVersionId?: string;
  normalizationVersionId?: string;
}

export class InvalidScoringRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidScoringRequestError";
  }
}

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;

export const isScoringRequestedMessage = (
  value: unknown
): value is ScoringRequestedMessage => {
  if (!value || typeof value !== "object") {
    return false;
  }
  const message = value as Record<string, unknown>;
  const versionedScoringFields = [
    message.scoringJobId,
    message.scoringJobRevision,
    message.scoringRunId,
    message.answerKeyVersionId,
    message.normalizationVersionId,
  ];
  const hasVersionedScoringFields = versionedScoringFields.some(
    (field) => field !== undefined
  );
  const validVersionedScoringFields =
    !hasVersionedScoringFields ||
    (isNonEmptyString(message.scoringJobId) &&
      typeof message.scoringJobRevision === "number" &&
      Number.isSafeInteger(message.scoringJobRevision) &&
      message.scoringJobRevision > 0 &&
      isNonEmptyString(message.scoringRunId) &&
      isNonEmptyString(message.answerKeyVersionId) &&
      isNonEmptyString(message.normalizationVersionId));
  return (
    message.schemaVersion === 1 &&
    message.eventType === "SCORING_REQUESTED" &&
    isNonEmptyString(message.eventId) &&
    isNonEmptyString(message.answerSheetId) &&
    isNonEmptyString(message.logicalSheetId) &&
    isNonEmptyString(message.examSessionId) &&
    isNonEmptyString(message.traceId) &&
    isNonEmptyString(message.objectKey) &&
    typeof message.imageSha256 === "string" &&
    /^[a-f0-9]{64}$/i.test(message.imageSha256) &&
    typeof message.uploadedAt === "string" &&
    !Number.isNaN(Date.parse(message.uploadedAt)) &&
    validVersionedScoringFields
  );
};

export const createScoringJobIdempotently = async (
  message: ScoringRequestedMessage
): Promise<{ created: boolean }> =>
  prisma.$transaction(async (tx) => {
    await tx.$queryRaw`
      SELECT "id" FROM "AnswerSheet" WHERE "id" = ${message.answerSheetId} FOR UPDATE
    `;
    const sheet = await tx.answerSheet.findUnique({
      where: { id: message.answerSheetId },
      select: {
        logicalSheetId: true,
        examSessionId: true,
        traceId: true,
        uploadStatus: true,
        imageSha256: true,
        objectKey: true,
      },
    });
    if (
      !sheet ||
      sheet.logicalSheetId !== message.logicalSheetId ||
      sheet.examSessionId !== message.examSessionId ||
      sheet.traceId !== message.traceId ||
      sheet.uploadStatus !== "UPLOADED" ||
      sheet.imageSha256 !== message.imageSha256 ||
      sheet.objectKey !== message.objectKey
    ) {
      throw new InvalidScoringRequestError(
        "Scoring request does not match the persisted uploaded sheet"
      );
    }

    const inserted = await tx.scoringJob.createMany({
      data: [
        {
          answerSheetId: message.answerSheetId,
          revision: message.scoringJobRevision ?? 1,
          sourceImageSha256: message.imageSha256,
          ...(message.scoringJobId ? { id: message.scoringJobId } : {}),
          ...(message.answerKeyVersionId
            ? { answerKeyVersionId: message.answerKeyVersionId }
            : {}),
          ...(message.normalizationVersionId
            ? { normalizationVersionId: message.normalizationVersionId }
            : {}),
          ...(message.scoringRunId ? { scoringRunId: message.scoringRunId } : {}),
          updatedAt: new Date(),
        },
      ],
      skipDuplicates: true,
    });
    if (inserted.count === 1) {
      return { created: true };
    }

    const existing = await tx.scoringJob.findUnique({
      where: {
        answerSheetId_revision: {
          answerSheetId: message.answerSheetId,
          revision: message.scoringJobRevision ?? 1,
        },
      },
      select: {
        id: true,
        sourceImageSha256: true,
        answerKeyVersionId: true,
        normalizationVersionId: true,
        scoringRunId: true,
      },
    });
    if (
      !existing ||
      existing.sourceImageSha256 !== message.imageSha256 ||
      (message.scoringJobId !== undefined &&
        existing.id !== message.scoringJobId) ||
      (message.answerKeyVersionId !== undefined &&
        existing.answerKeyVersionId !== message.answerKeyVersionId) ||
      (message.normalizationVersionId !== undefined &&
        existing.normalizationVersionId !== message.normalizationVersionId) ||
      (message.scoringRunId !== undefined &&
        existing.scoringRunId !== message.scoringRunId)
    ) {
      throw new InvalidScoringRequestError(
        "An existing scoring job has different image provenance"
      );
    }
    return { created: false };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
