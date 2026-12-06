import {
  scoreVersionedJobIdempotently,
} from "../workers/scoring-worker/src/scoring-processor";
import type { ScoringRequestedMessage } from "../workers/scoring-worker/src/processor";

jest.mock("../apps/candidate-service/src/config/database", () => ({
  prisma: {
    $transaction: jest.fn(),
  },
}));

import { prisma } from "../apps/candidate-service/src/config/database";

const mockDatabase = prisma as unknown as {
  $transaction: jest.Mock<Promise<unknown>, [(tx: unknown) => Promise<unknown>]>;
};

const message: ScoringRequestedMessage = {
  schemaVersion: 1,
  eventType: "SCORING_REQUESTED",
  eventId: "scenario10-event",
  answerSheetId: "sheet-1",
  logicalSheetId: "logical-sheet-1",
  examSessionId: "session-1",
  traceId: "trace-1",
  imageSha256: "a".repeat(64),
  objectKey: "answer-sheets/sheet-1.png",
  uploadedAt: new Date().toISOString(),
  scoringJobId: "job-2",
  scoringJobRevision: 2,
  scoringRunId: "run-2",
  answerKeyVersionId: "key-v2",
  normalizationVersionId: "normalization-v2",
};

const makeScoringTransaction = (previousResult: unknown = null) => {
  const job = {
    id: message.scoringJobId,
    answerSheetId: message.answerSheetId,
    revision: message.scoringJobRevision,
    sourceImageSha256: message.imageSha256,
    answerKeyVersionId: message.answerKeyVersionId,
    normalizationVersionId: message.normalizationVersionId,
    scoringRunId: message.scoringRunId,
    status: "QUEUED",
    answerSheet: {
      logicalSheetId: message.logicalSheetId,
      examSessionId: message.examSessionId,
      traceId: message.traceId,
      uploadStatus: "UPLOADED",
      imageSha256: message.imageSha256,
      objectKey: message.objectKey,
      candidateId: "candidate-1",
      answers: { "1": "C", "2": "A" } as Record<string, string>,
    },
    answerKeyVersion: {
      id: message.answerKeyVersionId,
      examSessionId: message.examSessionId,
      versionNumber: 2,
      revisionSummary: "Changed questions 1 and 2.",
      questions: [
        {
          questionNumber: 1,
          acceptedAnswers: ["A", "C"],
          isDropped: false,
        },
        {
          questionNumber: 2,
          acceptedAnswers: ["B"],
          isDropped: false,
        },
        {
          questionNumber: 3,
          acceptedAnswers: [],
          isDropped: true,
        },
        ...Array.from({ length: 147 }, (_, index) => ({
          questionNumber: index + 4,
          acceptedAnswers: ["A"],
          isDropped: false,
        })),
      ],
    },
    normalizationVersion: {
      id: message.normalizationVersionId,
      versionNumber: 2,
      reason: "Revised distribution statistics",
      overallMean: 50,
      overallStandardDeviation: 10,
      shiftStatistics: [
        {
          examSessionId: message.examSessionId,
          shiftMean: 1,
          shiftStandardDeviation: 1,
        },
      ],
    },
    scoringRun: {
      id: message.scoringRunId,
      examSessionId: message.examSessionId,
      answerKeyVersionId: message.answerKeyVersionId,
      normalizationVersionId: message.normalizationVersionId,
      reason: "Re-scoring after the expert's key revision.",
    },
  };
  const createdResults: Array<Record<string, unknown>> = [];
  const run = { totalJobs: 1, completedJobs: 0, failedJobs: 0 };
  const tx = {
    scoringJob: {
      findUnique: jest.fn(async () => job),
      updateMany: jest.fn(async () => {
        if (job.status !== "QUEUED") {
          return { count: 0 };
        }
        job.status = "PROCESSING";
        return { count: 1 };
      }),
      findFirst: jest.fn().mockResolvedValue(null),
      update: jest.fn(async ({ data }: { data: { status: string } }) => {
        job.status = data.status;
        return job;
      }),
    },
    scoringResultRevision: {
      findFirst: jest.fn().mockResolvedValue(previousResult),
      create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
        createdResults.push(data);
        return data;
      }),
    },
    scoringRun: {
      update: jest.fn(async ({ data }: {
        data: {
          completedJobs?: { increment: number };
          failedJobs?: { increment: number };
          status: string;
        };
      }) => {
        if (data.completedJobs) {
          run.completedJobs += data.completedJobs.increment;
        }
        if (data.failedJobs) {
          run.failedJobs += data.failedJobs.increment;
        }
        return run;
      }),
    },
  };
  return { tx, job, run, createdResults };
};

beforeEach(() => {
  jest.clearAllMocks();
});

describe("Scenario 10 scoring worker", () => {
  it("scores and normalizes a revision while preserving image and version provenance", async () => {
    const state = makeScoringTransaction();
    mockDatabase.$transaction.mockImplementation(
      async (callback: (tx: unknown) => Promise<unknown>) =>
        callback(state.tx)
    );

    await expect(scoreVersionedJobIdempotently(message)).resolves.toBe("scored");
    expect(state.createdResults).toHaveLength(1);
    expect(state.createdResults[0]).toEqual(
      expect.objectContaining({
        answerSheetId: message.answerSheetId,
        candidateId: "candidate-1",
        scoringJobId: message.scoringJobId,
        revision: 1,
        sourceImageSha256: message.imageSha256,
        answerKeyVersionId: message.answerKeyVersionId,
        normalizationVersionId: message.normalizationVersionId,
        rawMarks: "1.75",
        normalizedMarks: "57.50",
        wrongAnswerCount: 1,
        blankAnswerCount: 147,
        reason: expect.stringContaining("Changed questions 1 and 2."),
      })
    );
    expect(state.job.status).toBe("COMPLETED");
    expect(state.run.completedJobs).toBe(1);
  });

  it("does not create another result when a committed scoring message is redelivered", async () => {
    const state = makeScoringTransaction();
    mockDatabase.$transaction.mockImplementation(
      async (callback: (tx: unknown) => Promise<unknown>) =>
        callback(state.tx)
    );

    await scoreVersionedJobIdempotently(message);
    await expect(scoreVersionedJobIdempotently(message)).resolves.toBe(
      "already-complete"
    );

    expect(state.createdResults).toHaveLength(1);
    expect(state.run.completedJobs).toBe(1);
  });

  it("creates a new explained result revision instead of overwriting the old one", async () => {
    const state = makeScoringTransaction({
      revision: 1,
      rawMarks: 2,
      normalizedMarks: 60,
    });
    mockDatabase.$transaction.mockImplementation(
      async (callback: (tx: unknown) => Promise<unknown>) =>
        callback(state.tx)
    );

    await scoreVersionedJobIdempotently(message);

    expect(state.createdResults[0]).toEqual(
      expect.objectContaining({
        revision: 2,
        reason: expect.stringContaining(
          "Raw marks changed from 2.00 to 1.75"
        ),
      })
    );
  });

  it("numbers the next result after the draft and explains the change from the last published result", async () => {
    const baseline = { revision: 1, rawMarks: 52.50, normalizedMarks: 52.50 };
    const draft = { revision: 2, rawMarks: 53.75, normalizedMarks: 53.75 };
    const state = makeScoringTransaction(draft);
    const nextMessage = { ...message, scoringJobRevision: 4, scoringJobId: "job-4" };
    state.job.id = nextMessage.scoringJobId;
    state.job.revision = nextMessage.scoringJobRevision;
    state.job.answerSheet.answers = {
      ...Object.fromEntries(Array.from({ length: 53 }, (_, index) => [String(index + 4), "A"])),
      "2": "A",
    };
    state.job.normalizationVersion.overallMean = 53.75;
    state.job.normalizationVersion.overallStandardDeviation = 1;
    state.job.normalizationVersion.shiftStatistics[0].shiftMean = 53.75;

    state.tx.scoringResultRevision.findFirst.mockResolvedValueOnce(draft).mockResolvedValueOnce(baseline);
    mockDatabase.$transaction.mockImplementation(async callback => callback(state.tx));

    await expect(scoreVersionedJobIdempotently(nextMessage)).resolves.toBe("scored");
    expect(state.tx.scoringResultRevision.findFirst).toHaveBeenNthCalledWith(1, {
      where: { answerSheetId: message.answerSheetId },
      orderBy: { revision: "desc" },
      select: { revision: true },
    });
    expect(state.tx.scoringResultRevision.findFirst).toHaveBeenNthCalledWith(2, {
      where: {
        answerSheetId: message.answerSheetId,
        scoringJob: { scoringRun: { is: { publishedAt: { not: null } } } },
      },
      orderBy: { revision: "desc" },
      select: { revision: true, rawMarks: true, normalizedMarks: true },
    });
    expect(state.createdResults).toEqual([expect.objectContaining({
      revision: 3,
      rawMarks: "53.75",
      normalizedMarks: "53.75",
      reason: expect.stringContaining(
        "Previous result revision 1 was preserved. Raw marks changed from 52.50 to 53.75; normalized marks changed from 52.50 to 53.75."
      ),
    })]);
  });
});
