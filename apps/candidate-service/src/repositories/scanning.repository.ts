import { createHash, randomUUID } from "node:crypto";
import { prisma } from "../config/database";
import {
  AnswerSheetUploadStatus,
  Prisma,
  ScoringJobStatus,
  UploadBatchStatus,
} from "../generated/prisma/client";

const SERIALIZABLE_RETRIES = 3;

export class ScanningBatchConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ScanningBatchConflictError";
  }
}

export class ScanningBatchNotFoundError extends Error {
  constructor() {
    super("Scanning batch was not found");
    this.name = "ScanningBatchNotFoundError";
  }
}

export class ScanningSheetConflictError extends Error {
  constructor() {
    super("This logical sheet identifier already has a different image");
    this.name = "ScanningSheetConflictError";
  }
}

export const isDefinitelyRolledBackAnswerSheetUpload = (
  error: unknown
): boolean =>
  error instanceof ScanningSheetConflictError ||
  error instanceof ScanningBatchNotFoundError ||
  (error instanceof Prisma.PrismaClientKnownRequestError &&
    (error.code === "P2002" || error.code === "P2034"));

export const isAnswerSheetObjectCommitted = async (
  answerSheetId: string,
  objectKey: string,
  imageSha256: string
): Promise<boolean> => {
  const sheet = await prisma.answerSheet.findFirst({
    where: {
      id: answerSheetId,
      uploadStatus: AnswerSheetUploadStatus.UPLOADED,
      objectKey,
      imageSha256,
    },
    select: { id: true },
  });
  return sheet !== null;
};

const isRetryableTransactionError = (error: unknown): boolean =>
  error instanceof Prisma.PrismaClientKnownRequestError &&
  (error.code === "P2002" || error.code === "P2034");

export const calculateManifestHash = (
  examSessionId: string,
  logicalSheetIds: string[]
): string => {
  const canonicalManifest = JSON.stringify({
    examSessionId,
    logicalSheetIds: [...logicalSheetIds].sort(),
  });
  return createHash("sha256").update(canonicalManifest).digest("hex");
};

const sealBatchIfUploaded = async (
  tx: Prisma.TransactionClient,
  uploadBatchId: string,
  expectedSheetCount: number
): Promise<Date | null> => {
  await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
    SELECT "id"
    FROM "UploadBatch"
    WHERE "id" = ${uploadBatchId}
    FOR UPDATE
  `);
  const batch = await tx.uploadBatch.findUnique({
    where: { id: uploadBatchId },
    select: { uploadCompletedAt: true },
  });
  if (!batch) {
    throw new ScanningBatchNotFoundError();
  }
  if (batch.uploadCompletedAt) {
    return batch.uploadCompletedAt;
  }

  const uploadedCount = await tx.uploadBatchSheet.count({
    where: {
      uploadBatchId,
      answerSheet: { uploadStatus: AnswerSheetUploadStatus.UPLOADED },
    },
  });
  if (uploadedCount !== expectedSheetCount) {
    return null;
  }

  const completedAt = new Date();
  const updated = await tx.uploadBatch.updateMany({
    where: { id: uploadBatchId, uploadCompletedAt: null },
    data: {
      status: UploadBatchStatus.UPLOAD_COMPLETE,
      uploadCompletedAt: completedAt,
    },
  });
  if (updated.count === 1) {
    return completedAt;
  }
  const current = await tx.uploadBatch.findUniqueOrThrow({
    where: { id: uploadBatchId },
    select: { uploadCompletedAt: true },
  });
  return current.uploadCompletedAt;
};

export interface CreateScanningBatchInput {
  clientBatchId: string;
  examSessionId: string;
  logicalSheetIds: string[];
}

export const createScanningBatchSubmission = async (
  hubId: string,
  input: CreateScanningBatchInput
) => {
  const manifestHash = calculateManifestHash(
    input.examSessionId,
    input.logicalSheetIds
  );

  for (let attempt = 1; ; attempt += 1) {
    try {
      return await prisma.$transaction(
        async (tx) => {
          const existingSubmission =
            await tx.uploadBatchSubmission.findUnique({
              where: {
                hubId_clientBatchId: {
                  hubId,
                  clientBatchId: input.clientBatchId,
                },
              },
              select: {
                id: true,
                uploadBatch: {
                  select: {
                    manifestHash: true,
                    expectedSheetCount: true,
                    uploadCompletedAt: true,
                  },
                },
              },
            });
          if (existingSubmission) {
            if (existingSubmission.uploadBatch.manifestHash !== manifestHash) {
              throw new ScanningBatchConflictError(
                "This hub batch ID is already bound to a different manifest"
              );
            }
            return {
              submissionId: existingSubmission.id,
              expectedSheetCount:
                existingSubmission.uploadBatch.expectedSheetCount,
              uploadCompletedAt:
                existingSubmission.uploadBatch.uploadCompletedAt,
              duplicateSubmission: true,
            };
          }

          await tx.$queryRaw`
            SELECT "id" FROM "ExamSession"
            WHERE "id" = ${input.examSessionId}
            FOR UPDATE
          `;
          const session = await tx.examSession.findUnique({
            where: { id: input.examSessionId },
            select: { id: true },
          });
          if (!session) {
            throw new ScanningBatchConflictError(
              "The requested exam session does not exist"
            );
          }

          let batch = await tx.uploadBatch.findUnique({
            where: { manifestHash },
            select: {
              id: true,
              expectedSheetCount: true,
              uploadCompletedAt: true,
            },
          });
          if (!batch) {
            batch = await tx.uploadBatch.create({
              data: {
                examSessionId: input.examSessionId,
                manifestHash,
                expectedSheetCount: input.logicalSheetIds.length,
              },
              select: {
                id: true,
                expectedSheetCount: true,
                uploadCompletedAt: true,
              },
            });
          }
          const batchId = batch.id;

          const existingSheets = await tx.answerSheet.findMany({
            where: { logicalSheetId: { in: input.logicalSheetIds } },
            select: { logicalSheetId: true, examSessionId: true },
          });
          if (
            existingSheets.some(
              (sheet) => sheet.examSessionId !== input.examSessionId
            )
          ) {
            throw new ScanningBatchConflictError(
              "A logical sheet identifier is already registered for another exam session"
            );
          }
          const existingLogicalSheetIds = new Set(
            existingSheets.map((sheet) => sheet.logicalSheetId)
          );

          await tx.answerSheet.createMany({
            data: input.logicalSheetIds
              .filter((logicalSheetId) => !existingLogicalSheetIds.has(logicalSheetId))
              .map((logicalSheetId) => ({
                id: randomUUID(),
                logicalSheetId,
                examSessionId: input.examSessionId,
                updatedAt: new Date(),
              })),
            skipDuplicates: true,
          });

          const sheets = await tx.answerSheet.findMany({
            where: { logicalSheetId: { in: input.logicalSheetIds } },
            select: {
              id: true,
              examSessionId: true,
            },
          });
          if (sheets.some((sheet) => sheet.examSessionId !== input.examSessionId)) {
            throw new ScanningBatchConflictError(
              "A logical sheet identifier is already registered for another exam session"
            );
          }
          await tx.uploadBatchSheet.createMany({
            data: sheets.map((sheet) => ({
              uploadBatchId: batchId,
              answerSheetId: sheet.id,
            })),
            skipDuplicates: true,
          });

          const submission = await tx.uploadBatchSubmission.create({
            data: {
              uploadBatchId: batch.id,
              hubId,
              clientBatchId: input.clientBatchId,
            },
            select: { id: true },
          });

          const uploadCompletedAt = await sealBatchIfUploaded(
            tx,
            batchId,
            batch.expectedSheetCount
          );
          return {
            submissionId: submission.id,
            expectedSheetCount: batch.expectedSheetCount,
            uploadCompletedAt:
              uploadCompletedAt ?? batch.uploadCompletedAt,
            duplicateSubmission: false,
          };
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }
      );
    } catch (error) {
      if (!isRetryableTransactionError(error) || attempt >= SERIALIZABLE_RETRIES) {
        throw error;
      }
    }
  }
};

export const getScanningBatchProgress = async (
  hubId: string,
  submissionId: string
) => {
  const submission = await prisma.uploadBatchSubmission.findFirst({
    where: { id: submissionId, hubId },
    select: {
      id: true,
      uploadBatch: {
        select: {
          id: true,
          expectedSheetCount: true,
          uploadCompletedAt: true,
          sheets: {
            select: {
              answerSheet: {
                select: {
                  id: true,
                  logicalSheetId: true,
                  uploadStatus: true,
                },
              },
            },
          },
        },
      },
    },
  });
  if (!submission) {
    throw new ScanningBatchNotFoundError();
  }

  const sheets = submission.uploadBatch.sheets.map((entry) => entry.answerSheet);
  const uploadedSheetIds = sheets
    .filter((sheet) => sheet.uploadStatus === AnswerSheetUploadStatus.UPLOADED)
    .map((sheet) => sheet.id);
  const queuedScoringJobs =
    uploadedSheetIds.length === 0
      ? 0
      : await prisma.scoringJob.count({
          where: {
            answerSheetId: { in: uploadedSheetIds },
            revision: 1,
            status: ScoringJobStatus.QUEUED,
          },
        });

  return {
    submissionId: submission.id,
    expectedSheetCount: submission.uploadBatch.expectedSheetCount,
    uploadedSheetCount: uploadedSheetIds.length,
    missingSheetIds: sheets
      .filter((sheet) => sheet.uploadStatus === AnswerSheetUploadStatus.PENDING)
      .map((sheet) => sheet.logicalSheetId),
    uploadCompletedAt: submission.uploadBatch.uploadCompletedAt,
    queuedScoringJobCount: queuedScoringJobs,
  };
};

export const getAuthorizedAnswerSheet = async (
  hubId: string,
  submissionId: string,
  logicalSheetId: string
) => {
  const submission = await prisma.uploadBatchSubmission.findFirst({
    where: { id: submissionId, hubId },
    select: { uploadBatchId: true },
  });
  if (!submission) {
    throw new ScanningBatchNotFoundError();
  }

  const sheet = await prisma.answerSheet.findFirst({
    where: {
      logicalSheetId,
      batchEntries: { some: { uploadBatchId: submission.uploadBatchId } },
    },
    select: {
      id: true,
      logicalSheetId: true,
      examSessionId: true,
      uploadStatus: true,
      imageSha256: true,
    },
  });
  if (!sheet) {
    throw new ScanningBatchNotFoundError();
  }
  return { ...sheet, uploadBatchId: submission.uploadBatchId };
};

export interface RecordSheetUploadInput {
  answerSheetId: string;
  imageSha256: string;
  objectKey: string;
  contentType: string;
  sizeBytes: number;
}

export const recordUploadedAnswerSheet = async (
  input: RecordSheetUploadInput
) =>
  prisma.$transaction(async (tx) => {
    const sheet = await tx.answerSheet.findUnique({
      where: { id: input.answerSheetId },
      select: {
        id: true,
        logicalSheetId: true,
        examSessionId: true,
        traceId: true,
        uploadStatus: true,
        imageSha256: true,
      },
    });
    if (!sheet) {
      throw new ScanningBatchNotFoundError();
    }
    if (sheet.uploadStatus === AnswerSheetUploadStatus.UPLOADED) {
      if (sheet.imageSha256 !== input.imageSha256) {
        throw new ScanningSheetConflictError();
      }
      return { duplicate: true, imageSha256: input.imageSha256 };
    }

    const uploadedAt = new Date();
    const updated = await tx.answerSheet.updateMany({
      where: {
        id: input.answerSheetId,
        uploadStatus: AnswerSheetUploadStatus.PENDING,
      },
      data: {
        uploadStatus: AnswerSheetUploadStatus.UPLOADED,
        imageSha256: input.imageSha256,
        objectKey: input.objectKey,
        contentType: input.contentType,
        sizeBytes: input.sizeBytes,
        uploadedAt,
      },
    });
    if (updated.count === 0) {
      const current = await tx.answerSheet.findUniqueOrThrow({
        where: { id: input.answerSheetId },
        select: {
          uploadStatus: true,
          imageSha256: true,
        },
      });
      if (
        current.uploadStatus === AnswerSheetUploadStatus.UPLOADED &&
        current.imageSha256 === input.imageSha256
      ) {
        return { duplicate: true, imageSha256: input.imageSha256 };
      }
      throw new ScanningSheetConflictError();
    }

    await tx.answerSheetOutboxEvent.create({
      data: {
        answerSheetId: sheet.id,
        eventType: "SCORING_REQUESTED",
        payload: {
          schemaVersion: 1,
          eventType: "SCORING_REQUESTED",
          eventId: randomUUID(),
          answerSheetId: sheet.id,
          logicalSheetId: sheet.logicalSheetId,
          examSessionId: sheet.examSessionId,
          traceId: sheet.traceId,
          imageSha256: input.imageSha256,
          objectKey: input.objectKey,
          uploadedAt: uploadedAt.toISOString(),
        },
      },
    });

    const batchLinks = await tx.uploadBatchSheet.findMany({
      where: { answerSheetId: sheet.id },
      select: {
        uploadBatchId: true,
        uploadBatch: { select: { expectedSheetCount: true } },
      },
    });
    let activeBatchCompleted = false;
    for (const link of batchLinks.sort((left, right) =>
      left.uploadBatchId.localeCompare(right.uploadBatchId)
    )) {
      const completedAt = await sealBatchIfUploaded(
        tx,
        link.uploadBatchId,
        link.uploadBatch.expectedSheetCount
      );
      if (completedAt) {
        activeBatchCompleted = true;
      }
    }

    return {
      duplicate: false,
      imageSha256: input.imageSha256,
      uploadCompletedAt: activeBatchCompleted ? uploadedAt : null,
    };
  });
