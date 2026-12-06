import {
  AnswerSheetUploadStatus,
  Prisma,
} from "../apps/candidate-service/src/generated/prisma/client";
import {
  calculateManifestHash,
  createScanningBatchSubmission,
  getScanningBatchProgress,
  isAnswerSheetObjectCommitted,
  isDefinitelyRolledBackAnswerSheetUpload,
  recordUploadedAnswerSheet,
  ScanningBatchNotFoundError,
} from "../apps/candidate-service/src/repositories/scanning.repository";

jest.mock("../apps/candidate-service/src/config/database", () => ({
  prisma: {
    answerSheet: { findFirst: jest.fn() },
    answerSheetOutboxEvent: {},
    uploadBatchSheet: {},
    uploadBatchSubmission: { findFirst: jest.fn() },
    scoringJob: { count: jest.fn() },
    $transaction: jest.fn(),
  },
}));

import { prisma } from "../apps/candidate-service/src/config/database";

const mockDatabase = prisma as unknown as {
  answerSheet: {
    findFirst: jest.Mock<Promise<unknown>, [unknown]>;
  };
  $transaction: jest.Mock<Promise<unknown>, [(tx: unknown) => Promise<unknown>]>;
  uploadBatchSubmission: {
    findFirst: jest.Mock<Promise<unknown>, [unknown]>;
  };
  scoringJob: {
    count: jest.Mock<Promise<number>, [unknown]>;
  };
};

const imageSha256 = "b".repeat(64);

beforeEach(() => {
  jest.clearAllMocks();
});

describe("Scenario 7 scanning repository", () => {
  it("recognizes only known transaction errors that guarantee rollback", () => {
    const serializationFailure = new Prisma.PrismaClientKnownRequestError(
      "transaction aborted",
      { code: "P2034", clientVersion: "test" }
    );
    const unknownDatabaseFailure = new Error("connection interrupted");

    expect(
      isDefinitelyRolledBackAnswerSheetUpload(serializationFailure)
    ).toBe(true);
    expect(
      isDefinitelyRolledBackAnswerSheetUpload(unknownDatabaseFailure)
    ).toBe(false);
  });

  it("checks the exact persisted image reference before reconciling a commit", async () => {
    mockDatabase.answerSheet.findFirst.mockResolvedValue({ id: "sheet-1" });

    await expect(
      isAnswerSheetObjectCommitted(
        "sheet-1",
        "answer-sheets/sheet-1/attempt-1",
        imageSha256
      )
    ).resolves.toBe(true);
    expect(mockDatabase.answerSheet.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: "sheet-1",
          uploadStatus: AnswerSheetUploadStatus.UPLOADED,
          objectKey: "answer-sheets/sheet-1/attempt-1",
          imageSha256,
        }),
      })
    );
  });

  it("calculates batch identity from a sorted stable sheet manifest", () => {
    expect(
      calculateManifestHash("exam-session-1", ["sheet-b", "sheet-a"])
    ).toBe(calculateManifestHash("exam-session-1", ["sheet-a", "sheet-b"]));
    expect(
      calculateManifestHash("exam-session-1", ["sheet-a"])
    ).not.toBe(calculateManifestHash("exam-session-2", ["sheet-a"]));
  });

  it("persists upload state and its scoring outbox event transactionally", async () => {
    const sheet = {
      id: "sheet-1",
      logicalSheetId: "physical-sheet-1",
      examSessionId: "exam-session-1",
      traceId: "trace-1",
      uploadStatus: AnswerSheetUploadStatus.PENDING,
      imageSha256: null,
    };
    const tx = {
      answerSheet: {
        findUnique: jest.fn().mockResolvedValue(sheet),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      answerSheetOutboxEvent: { create: jest.fn().mockResolvedValue({}) },
      uploadBatchSheet: { findMany: jest.fn().mockResolvedValue([]) },
    };
    mockDatabase.$transaction.mockImplementation(
      async (callback: (value: unknown) => Promise<unknown>) => callback(tx)
    );

    await expect(
      recordUploadedAnswerSheet({
        answerSheetId: sheet.id,
        imageSha256,
        objectKey: "answer-sheets/sheet-1/attempt-1",
        contentType: "image/png",
        sizeBytes: 120,
      })
    ).resolves.toEqual({
      duplicate: false,
      imageSha256,
      uploadCompletedAt: null,
    });

    expect(mockDatabase.$transaction).toHaveBeenCalledTimes(1);
    expect(tx.answerSheetOutboxEvent.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          answerSheetId: sheet.id,
          eventType: "SCORING_REQUESTED",
          payload: expect.objectContaining({
            imageSha256,
            traceId: sheet.traceId,
          }),
        }),
      })
    );
  });

  it("does not enqueue another scoring event for a repeated identical upload", async () => {
    const tx = {
      answerSheet: {
        findUnique: jest.fn().mockResolvedValue({
          id: "sheet-1",
          logicalSheetId: "physical-sheet-1",
          examSessionId: "exam-session-1",
          traceId: "trace-1",
          uploadStatus: AnswerSheetUploadStatus.UPLOADED,
          imageSha256,
        }),
      },
      answerSheetOutboxEvent: { create: jest.fn() },
    };
    mockDatabase.$transaction.mockImplementation(
      async (callback: (value: unknown) => Promise<unknown>) => callback(tx)
    );

    await expect(
      recordUploadedAnswerSheet({
        answerSheetId: "sheet-1",
        imageSha256,
        objectKey: "answer-sheets/sheet-1/retry",
        contentType: "image/png",
        sizeBytes: 120,
      })
    ).resolves.toEqual({ duplicate: true, imageSha256 });
    expect(tx.answerSheetOutboxEvent.create).not.toHaveBeenCalled();
  });

  it("preserves an accepted sheet when the same logical ID has different image content", async () => {
    const tx = {
      answerSheet: {
        findUnique: jest.fn().mockResolvedValue({
          id: "sheet-1",
          logicalSheetId: "physical-sheet-1",
          examSessionId: "exam-session-1",
          traceId: "trace-1",
          uploadStatus: AnswerSheetUploadStatus.UPLOADED,
          imageSha256: "a".repeat(64),
        }),
        updateMany: jest.fn(),
      },
      answerSheetOutboxEvent: { create: jest.fn() },
    };
    mockDatabase.$transaction.mockImplementation(
      async (callback: (value: unknown) => Promise<unknown>) => callback(tx)
    );

    await expect(
      recordUploadedAnswerSheet({
        answerSheetId: "sheet-1",
        imageSha256,
        objectKey: "answer-sheets/sheet-1/conflicting-attempt",
        contentType: "image/png",
        sizeBytes: 120,
      })
    ).rejects.toThrow("different image");

    expect(tx.answerSheet.updateMany).not.toHaveBeenCalled();
    expect(tx.answerSheetOutboxEvent.create).not.toHaveBeenCalled();
  });

  it("keeps batch status scoped to the authenticated hub submission", async () => {
    mockDatabase.uploadBatchSubmission.findFirst.mockResolvedValue(null);

    await expect(
      getScanningBatchProgress("another-hub", "private-submission")
    ).rejects.toBeInstanceOf(ScanningBatchNotFoundError);
    expect(mockDatabase.uploadBatchSubmission.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "private-submission", hubId: "another-hub" },
      })
    );
    expect(mockDatabase.scoringJob.count).not.toHaveBeenCalled();
  });

  it("reports persisted upload progress separately from scoring jobs", async () => {
    mockDatabase.uploadBatchSubmission.findFirst.mockResolvedValue({
      id: "submission-1",
      uploadBatch: {
        id: "batch-1",
        expectedSheetCount: 2,
        uploadCompletedAt: null,
        sheets: [
          {
            answerSheet: {
              id: "sheet-1",
              logicalSheetId: "physical-sheet-1",
              uploadStatus: AnswerSheetUploadStatus.UPLOADED,
            },
          },
          {
            answerSheet: {
              id: "sheet-2",
              logicalSheetId: "physical-sheet-2",
              uploadStatus: AnswerSheetUploadStatus.PENDING,
            },
          },
        ],
      },
    });
    mockDatabase.scoringJob.count.mockResolvedValue(1);

    await expect(
      getScanningBatchProgress("hub-1", "submission-1")
    ).resolves.toEqual({
      submissionId: "submission-1",
      expectedSheetCount: 2,
      uploadedSheetCount: 1,
      missingSheetIds: ["physical-sheet-2"],
      uploadCompletedAt: null,
      queuedScoringJobCount: 1,
    });
    expect(mockDatabase.scoringJob.count).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          answerSheetId: { in: ["sheet-1"] },
        }),
      })
    );
  });

  it("shares canonical batch identity while keeping each hub submission private", async () => {
    const batches: Array<{
      id: string;
      manifestHash: string;
      expectedSheetCount: number;
      uploadCompletedAt: Date | null;
    }> = [];
    const sheets: Array<{
      id: string;
      logicalSheetId: string;
      examSessionId: string;
      uploadStatus: AnswerSheetUploadStatus;
    }> = [];
    const links: Array<{ uploadBatchId: string; answerSheetId: string }> = [];
    const submissions: Array<{
      id: string;
      hubId: string;
      clientBatchId: string;
      uploadBatchId: string;
    }> = [];
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([{ id: "batch" }]),
      uploadBatchSubmission: {
        findUnique: jest.fn(async (args: {
          where: { hubId_clientBatchId: { hubId: string; clientBatchId: string } };
        }) => {
          const submission = submissions.find(
            (entry) =>
              entry.hubId === args.where.hubId_clientBatchId.hubId &&
              entry.clientBatchId === args.where.hubId_clientBatchId.clientBatchId
          );
          const batch = submission
            ? batches.find((entry) => entry.id === submission.uploadBatchId)
            : null;
          return submission && batch
            ? {
                id: submission.id,
                uploadBatch: {
                  manifestHash: batch.manifestHash,
                  expectedSheetCount: batch.expectedSheetCount,
                  uploadCompletedAt: batch.uploadCompletedAt,
                },
              }
            : null;
        }),
        create: jest.fn(async (args: {
          data: { hubId: string; clientBatchId: string; uploadBatchId: string };
        }) => {
          const id = `submission-${submissions.length + 1}`;
          submissions.push({ id, ...args.data });
          return { id };
        }),
      },
      examSession: {
        findUnique: jest.fn().mockResolvedValue({ id: "exam-session-1" }),
      },
      uploadBatch: {
        findUnique: jest.fn(async (args: {
          where: { manifestHash?: string; id?: string };
        }) => {
          const batch = batches.find(
            (entry) =>
              (args.where.manifestHash &&
                entry.manifestHash === args.where.manifestHash) ||
              (args.where.id && entry.id === args.where.id)
          );
          return batch ? { ...batch } : null;
        }),
        create: jest.fn(async (args: {
          data: {
            manifestHash: string;
            expectedSheetCount: number;
          };
        }) => {
          const batch = {
            id: `batch-${batches.length + 1}`,
            ...args.data,
            uploadCompletedAt: null,
          };
          batches.push(batch);
          return { ...batch };
        }),
        updateMany: jest.fn(async () => ({ count: 0 })),
      },
      answerSheet: {
        findMany: jest.fn(async (args: {
          where: { logicalSheetId: { in: string[] } };
        }) =>
          sheets.filter((sheet) =>
            args.where.logicalSheetId.in.includes(sheet.logicalSheetId)
          )
        ),
        createMany: jest.fn(async (args: {
          data: Array<{
            id: string;
            logicalSheetId: string;
            examSessionId: string;
          }>;
        }) => {
          for (const sheet of args.data) {
            if (!sheets.some((entry) => entry.logicalSheetId === sheet.logicalSheetId)) {
              sheets.push({
                ...sheet,
                uploadStatus: AnswerSheetUploadStatus.PENDING,
              });
            }
          }
          return { count: args.data.length };
        }),
      },
      uploadBatchSheet: {
        createMany: jest.fn(async (args: {
          data: Array<{ uploadBatchId: string; answerSheetId: string }>;
        }) => {
          for (const entry of args.data) {
            if (
              !links.some(
                (link) =>
                  link.uploadBatchId === entry.uploadBatchId &&
                  link.answerSheetId === entry.answerSheetId
              )
            ) {
              links.push(entry);
            }
          }
          return { count: args.data.length };
        }),
        count: jest.fn().mockResolvedValue(0),
      },
    };
    mockDatabase.$transaction.mockImplementation(
      async (callback: (value: unknown) => Promise<unknown>) => callback(tx)
    );

    const manifest = {
      clientBatchId: "hub-batch-1",
      examSessionId: "exam-session-1",
      logicalSheetIds: ["physical-sheet-1", "physical-sheet-2"],
    };
    const firstHub = await createScanningBatchSubmission("hub-1", manifest);
    const otherHub = await createScanningBatchSubmission("hub-2", manifest);
    const repeatedOtherHub = await createScanningBatchSubmission("hub-2", manifest);

    mockDatabase.uploadBatchSubmission.findFirst.mockImplementation(
      async (value: unknown) => {
        const args = value as { where: { id: string; hubId: string } };
        const submission = submissions.find(
          (entry) =>
            entry.id === args.where.id && entry.hubId === args.where.hubId
        );
        if (!submission) {
          return null;
        }
        const batch = batches.find(
          (entry) => entry.id === submission.uploadBatchId
        );
        if (!batch) {
          return null;
        }
        return {
          id: submission.id,
          uploadBatch: {
            id: batch.id,
            expectedSheetCount: batch.expectedSheetCount,
            uploadCompletedAt: batch.uploadCompletedAt,
            sheets: links
              .filter((link) => link.uploadBatchId === batch.id)
              .map((link) => ({
                answerSheet: sheets.find(
                  (sheet) => sheet.id === link.answerSheetId
                ),
              })),
          },
        };
      }
    );

    const firstHubProgress = await getScanningBatchProgress(
      "hub-1",
      firstHub.submissionId
    );
    const otherHubProgress = await getScanningBatchProgress(
      "hub-2",
      otherHub.submissionId
    );
    expect(firstHub.submissionId).not.toBe(otherHub.submissionId);
    expect(repeatedOtherHub.submissionId).toBe(otherHub.submissionId);
    expect(batches).toHaveLength(1);
    expect(sheets).toHaveLength(2);
    expect(submissions).toHaveLength(2);
    expect(firstHubProgress.submissionId).toBe(firstHub.submissionId);
    expect(otherHubProgress.submissionId).toBe(otherHub.submissionId);
    expect(firstHubProgress.missingSheetIds).toEqual(
      otherHubProgress.missingSheetIds
    );
    await expect(
      getScanningBatchProgress("hub-2", firstHub.submissionId)
    ).rejects.toBeInstanceOf(ScanningBatchNotFoundError);
  });
});
