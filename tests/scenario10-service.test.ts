import {
  createAnswerKeyVersion,
  createScoringRun,
  getCandidateResultHistory,
  publishScoringRun,
  Scenario10ConflictError,
} from "../apps/candidate-service/src/services/scenario10.service";

jest.mock("../apps/candidate-service/src/config/database", () => ({
  prisma: {
    $transaction: jest.fn(),
    answerKeyVersion: { findUnique: jest.fn() },
    normalizationVersion: { findUnique: jest.fn() },
    answerSheet: { findMany: jest.fn() },
    scoringJob: { findMany: jest.fn() },
    scoringRun: { findUnique: jest.fn() },
    answerSheetOutboxEvent: { createMany: jest.fn() },
    scoringResultRevision: { findMany: jest.fn() },
  },
}));

import { prisma } from "../apps/candidate-service/src/config/database";

const mockDatabase = prisma as unknown as {
  $transaction: jest.Mock<Promise<unknown>, [(tx: unknown) => Promise<unknown>]>;
  answerKeyVersion: { findUnique: jest.Mock };
  normalizationVersion: { findUnique: jest.Mock };
  answerSheet: { findMany: jest.Mock };
  scoringJob: { findMany: jest.Mock };
  scoringRun: { findUnique: jest.Mock };
  answerSheetOutboxEvent: { createMany: jest.Mock };
  scoringResultRevision: { findMany: jest.Mock };
};

const makeQuestions = (): Array<{
  questionNumber: number;
  acceptedAnswers: string[];
  isDropped: boolean;
}> =>
  Array.from({ length: 150 }, (_, index) => ({
    questionNumber: index + 1,
    acceptedAnswers: [String.fromCharCode(65 + (index % 4))],
    isDropped: false,
  }));

beforeEach(() => {
  jest.clearAllMocks();
});

describe("Scenario 10 scoring services", () => {
  it("creates an immutable key revision changing three answers and dropping one question", async () => {
    const versions: Array<Record<string, unknown> & {
      id: string;
      versionNumber: number;
      questions: Array<{
        questionNumber: number;
        acceptedAnswers: string[];
        isDropped: boolean;
      }>;
    }> = [];
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([{ id: "session-1" }]),
      answerKeyVersion: {
        findFirst: jest.fn(async () => versions.at(-1) ?? null),
        create: jest.fn(async ({ data }: {
          data: {
            examSessionId: string;
            versionNumber: number;
            parentVersionId?: string;
            revisionReason: string;
            revisionSummary: string;
            questions: { create: typeof versions[number]["questions"] };
          };
        }) => {
          const created = {
            id: `key-${data.versionNumber}`,
            examSessionId: data.examSessionId,
            versionNumber: data.versionNumber,
            parentVersionId: data.parentVersionId ?? null,
            revisionReason: data.revisionReason,
            revisionSummary: data.revisionSummary,
            questions: data.questions.create,
          };
          versions.push(created);
          return created;
        }),
      },
    };
    mockDatabase.$transaction.mockImplementation(
      async (callback: (tx: unknown) => Promise<unknown>) => callback(tx)
    );

    const originalQuestions = makeQuestions();
    originalQuestions[0].acceptedAnswers = ["A"];
    originalQuestions[1].acceptedAnswers = ["B"];
    originalQuestions[2].acceptedAnswers = ["C"];
    originalQuestions[3].acceptedAnswers = ["D"];
    await createAnswerKeyVersion({
      examSessionId: "session-1",
      revisionReason: "Initial key",
      questions: originalQuestions,
    });

    const revisedQuestions = makeQuestions();
    revisedQuestions[0].acceptedAnswers = ["B"];
    revisedQuestions[1].acceptedAnswers = ["C"];
    revisedQuestions[2].acceptedAnswers = ["A"];
    revisedQuestions[3] = {
      questionNumber: 4,
      acceptedAnswers: [],
      isDropped: true,
    };
    const revised = await createAnswerKeyVersion({
      examSessionId: "session-1",
      revisionReason: "Expert correction: three answers changed and one item dropped",
      questions: revisedQuestions,
    });

    expect(revised).toEqual(
      expect.objectContaining({
        versionNumber: 2,
        parentVersionId: "key-1",
        revisionSummary: "Changed questions 1, 2, 3, 4.",
      })
    );
    expect(versions[0].questions).toHaveLength(150);
    expect(versions[0].questions[3]).toEqual(
      expect.objectContaining({ acceptedAnswers: ["D"], isDropped: false })
    );
    expect(revised.questions[3]).toEqual(
      expect.objectContaining({ acceptedAnswers: [], isDropped: true })
    );
  });

  it("creates idempotent jobs and transactional outbox events for scorable sheets", async () => {
    const uploadedAt = new Date("2026-04-01T10:00:00.000Z");
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([{ id: "session-1" }]),
      answerKeyVersion: {
        findUnique: jest
          .fn()
          .mockResolvedValue({ id: "key-1", examSessionId: "session-1" }),
      },
      normalizationVersion: {
        findUnique: jest.fn().mockResolvedValue({
          id: "normalization-1",
          shiftStatistics: [{ shiftStandardDeviation: 2 }],
        }),
      },
      uploadBatch: { count: jest.fn().mockResolvedValue(0) },
      answerSheet: {
        count: jest.fn().mockResolvedValue(0),
        findMany: jest.fn().mockResolvedValue([
          {
            id: "sheet-1",
            logicalSheetId: "logical-1",
            traceId: "trace-1",
            imageSha256: "b".repeat(64),
            objectKey: "answer-sheets/one.png",
            uploadedAt,
            answers: { "1": "A" },
            candidateId: "candidate-1",
          },
          {
            id: "sheet-2",
            logicalSheetId: "logical-2",
            traceId: "trace-2",
            imageSha256: null,
            objectKey: null,
            uploadedAt: null,
            answers: null,
            candidateId: null,
          },
        ]),
      },
      scoringJob: {
        findMany: jest
          .fn()
          .mockResolvedValue([{ answerSheetId: "sheet-1", revision: 1 }]),
        createMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      scoringRun: {
        create: jest.fn().mockResolvedValue({
          id: "run-1",
          totalJobs: 1,
          skippedSheets: 1,
        }),
      },
      answerSheetOutboxEvent: {
        findMany: jest
          .fn()
          .mockResolvedValue([{ answerSheetId: "sheet-1", revision: 1 }]),
        createMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
    };
    mockDatabase.scoringRun.findUnique.mockResolvedValue(null);
    mockDatabase.$transaction.mockImplementation(
      async (callback: (tx: unknown) => Promise<unknown>) => callback(tx)
    );

    const run = await createScoringRun({
      examSessionId: "session-1",
      answerKeyVersionId: "key-1",
      normalizationVersionId: "normalization-1",
      reason: "Re-score with revised answer key",
    });

    expect(run).toEqual(
      expect.objectContaining({
        id: "run-1",
        totalJobs: 1,
        skippedSheets: 1,
      })
    );
    expect(tx.scoringJob.createMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          answerSheetId: "sheet-1",
          revision: 2,
          sourceImageSha256: "b".repeat(64),
          answerKeyVersionId: "key-1",
          normalizationVersionId: "normalization-1",
          scoringRunId: "run-1",
        }),
      ],
    });
    expect(tx.answerSheetOutboxEvent.createMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          answerSheetId: "sheet-1",
          eventType: "SCORING_REQUESTED",
          revision: 2,
          payload: expect.objectContaining({
            scoringJobRevision: 2,
            answerKeyVersionId: "key-1",
            normalizationVersionId: "normalization-1",
            imageSha256: "b".repeat(64),
          }),
        }),
      ],
    });
  });

  it("does not publish results until the complete run is ready", async () => {
    const tx = {
      scoringRun: {
        findUnique: jest.fn().mockResolvedValue({
          id: "run-pending",
          publishedAt: null,
          status: "RUNNING",
          failedJobs: 0,
          skippedSheets: 0,
        }),
      },
      $executeRaw: jest.fn().mockResolvedValue(0),
      $queryRaw: jest.fn().mockResolvedValue([{ id: "session-1" }]),
    };
    mockDatabase.$transaction.mockImplementation(
      async (callback: (tx: unknown) => Promise<unknown>) => callback(tx)
    );

    await expect(publishScoringRun("run-pending")).rejects.toBeInstanceOf(
      Scenario10ConflictError
    );
  });

  it("publishes a completed run only when its key, normalization and sheet set are current", async () => {
    const tx = {
      scoringRun: {
        findUnique: jest.fn().mockResolvedValue({
          id: "run-complete",
          examSessionId: "session-1",
          answerKeyVersionId: "key-2",
          normalizationVersionId: "normalization-2",
          publishedAt: null,
          status: "COMPLETED",
          failedJobs: 0,
          skippedSheets: 0,
          totalJobs: 1,
        }),
        update: jest.fn().mockResolvedValue({
          id: "run-complete",
          publishedAt: new Date("2026-04-02T00:00:00.000Z"),
        }),
      },
      $executeRaw: jest.fn().mockResolvedValue(0),
      $queryRaw: jest.fn().mockResolvedValue([{ id: "session-1" }]),
      answerKeyVersion: {
        findFirst: jest.fn().mockResolvedValue({ id: "key-2" }),
      },
      normalizationVersion: {
        findFirst: jest.fn().mockResolvedValue({ id: "normalization-2" }),
      },
      scoringResultRevision: {
        findMany: jest.fn().mockResolvedValue([{
          id: "result-1",
          answerSheetId: "sheet-1",
          candidateId: "candidate-1",
          revision: 2,
          rawMarks: 50,
          normalizedMarks: 60,
          answerKeyVersionId: "key-2",
          normalizationVersionId: "normalization-2",
          reason: "Revised key",
        }]),
      },
      answerSheetOutboxEvent: { createMany: jest.fn().mockResolvedValue({ count: 1 }) },
      uploadBatch: { count: jest.fn().mockResolvedValue(0) },
      answerSheet: {
        count: jest
          .fn()
          .mockResolvedValueOnce(0)
          .mockResolvedValueOnce(1),
      },
    };
    mockDatabase.$transaction.mockImplementation(
      async (callback: (tx: unknown) => Promise<unknown>) => callback(tx)
    );

    await expect(publishScoringRun("run-complete")).resolves.toEqual(
      expect.objectContaining({
        id: "run-complete",
        publishedAt: new Date("2026-04-02T00:00:00.000Z"),
      })
    );
    expect(tx.scoringRun.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "run-complete" },
        data: { publishedAt: expect.any(Date) },
      })
    );
    expect(tx.answerSheetOutboxEvent.createMany).toHaveBeenCalledWith({
      data: [expect.objectContaining({
        answerSheetId: "sheet-1",
        revision: 2,
        eventType: "RESULT_PUBLISHED",
        payload: expect.objectContaining({
          eventId: "result-1",
          scoringRunId: "run-complete",
          rawMarks: "50.00",
          normalizedMarks: "60.00",
          publishedAt: expect.any(String),
        }),
      })],
    });
  });

  it("scopes candidate result history to that candidate and published runs", async () => {
    mockDatabase.scoringResultRevision.findMany.mockResolvedValue([]);

    await getCandidateResultHistory("candidate-1");

    expect(mockDatabase.scoringResultRevision.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          candidateId: "candidate-1",
          scoringJob: { scoringRun: { is: { publishedAt: { not: null } } } },
        },
      })
    );
  });
});
