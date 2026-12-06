import {
  createScoringJobIdempotently,
  isScoringRequestedMessage,
  type ScoringRequestedMessage,
} from "../workers/scoring-worker/src/processor";
import { handleScoringMessage } from "../workers/scoring-worker/src/worker";

jest.mock("../apps/candidate-service/src/config/database", () => ({
  prisma: {
    answerSheet: { findUnique: jest.fn() },
    scoringJob: { createMany: jest.fn(), findUnique: jest.fn() },
    $transaction: jest.fn(),
  },
}));

import { prisma } from "../apps/candidate-service/src/config/database";

const mockDatabase = prisma as unknown as {
  answerSheet: { findUnique: jest.Mock<Promise<unknown>, [unknown]> };
  scoringJob: {
    createMany: jest.Mock<Promise<{ count: number }>, [unknown]>;
    findUnique: jest.Mock<Promise<unknown>, [unknown]>;
  };
  $transaction: jest.Mock<Promise<unknown>, [(tx: unknown) => Promise<unknown>]>;
};

const message: ScoringRequestedMessage = {
  schemaVersion: 1,
  eventType: "SCORING_REQUESTED",
  eventId: "event-1",
  answerSheetId: "sheet-1",
  logicalSheetId: "physical-sheet-1",
  examSessionId: "exam-session-1",
  traceId: "trace-1",
  imageSha256: "c".repeat(64),
  objectKey: "answer-sheets/sheet-1/image",
  uploadedAt: new Date().toISOString(),
};

beforeEach(() => {
  jest.clearAllMocks();
});

describe("Scenario 7 scoring event consumer", () => {
  it("validates the versioned scoring event shape", () => {
    expect(isScoringRequestedMessage(message)).toBe(true);
    expect(
      isScoringRequestedMessage({ ...message, imageSha256: "not-a-hash" })
    ).toBe(false);
    expect(
      isScoringRequestedMessage({ ...message, eventType: "OTHER" })
    ).toBe(false);
    const versionedMessage = {
      ...message,
      scoringJobId: "job-2",
      scoringJobRevision: 2,
      scoringRunId: "run-2",
      answerKeyVersionId: "key-2",
      normalizationVersionId: "normalization-2",
    };
    expect(isScoringRequestedMessage(versionedMessage)).toBe(true);
    expect(
      isScoringRequestedMessage({
        ...versionedMessage,
        normalizationVersionId: undefined,
      })
    ).toBe(false);
  });

  it("creates one queued scoring job when concurrent deliveries race", async () => {
    let persistedJobHash: string | null = null;
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      answerSheet: {
        findUnique: jest.fn().mockResolvedValue({
          logicalSheetId: message.logicalSheetId,
          examSessionId: message.examSessionId,
          traceId: message.traceId,
          uploadStatus: "UPLOADED",
          imageSha256: message.imageSha256,
          objectKey: message.objectKey,
        }),
      },
      scoringJob: {
        createMany: jest.fn(async () => {
          if (persistedJobHash) {
            return { count: 0 };
          }
          persistedJobHash = message.imageSha256;
          return { count: 1 };
        }),
        findUnique: jest.fn(async () =>
          persistedJobHash
            ? { sourceImageSha256: persistedJobHash }
            : null
        ),
      },
    };
    mockDatabase.$transaction.mockImplementation(
      async (callback: (value: unknown) => Promise<unknown>) => callback(tx)
    );

    await expect(
      Promise.all([
        createScoringJobIdempotently(message),
        createScoringJobIdempotently(message),
      ])
    ).resolves.toEqual([{ created: true }, { created: false }]);
    expect(tx.scoringJob.createMany).toHaveBeenCalledTimes(2);
    expect(persistedJobHash).toBe(message.imageSha256);
  });

  it("rejects an event whose image provenance no longer matches the sheet", async () => {
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      answerSheet: {
        findUnique: jest.fn().mockResolvedValue({
          logicalSheetId: message.logicalSheetId,
          examSessionId: message.examSessionId,
          traceId: message.traceId,
          uploadStatus: "UPLOADED",
          imageSha256: "d".repeat(64),
          objectKey: message.objectKey,
        }),
      },
      scoringJob: { createMany: jest.fn(), findUnique: jest.fn() },
    };
    mockDatabase.$transaction.mockImplementation(
      async (callback: (value: unknown) => Promise<unknown>) => callback(tx)
    );

    await expect(createScoringJobIdempotently(message)).rejects.toThrow(
      "does not match the persisted uploaded sheet"
    );
    expect(tx.scoringJob.createMany).not.toHaveBeenCalled();
  });

  it("preserves image provenance when a duplicate job already exists", async () => {
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      answerSheet: {
        findUnique: jest.fn().mockResolvedValue({
          logicalSheetId: message.logicalSheetId,
          examSessionId: message.examSessionId,
          traceId: message.traceId,
          uploadStatus: "UPLOADED",
          imageSha256: message.imageSha256,
          objectKey: message.objectKey,
        }),
      },
      scoringJob: {
        createMany: jest.fn().mockResolvedValue({ count: 0 }),
        findUnique: jest.fn().mockResolvedValue({
          sourceImageSha256: "e".repeat(64),
        }),
      },
    };
    mockDatabase.$transaction.mockImplementation(
      async (callback: (value: unknown) => Promise<unknown>) => callback(tx)
    );

    await expect(createScoringJobIdempotently(message)).rejects.toThrow(
      "different image provenance"
    );
  });

  it("deduplicates redelivery and cross-hub events for an existing sheet revision", async () => {
    let persistedJobHash: string | null = null;
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      answerSheet: {
        findUnique: jest.fn().mockResolvedValue({
          logicalSheetId: message.logicalSheetId,
          examSessionId: message.examSessionId,
          traceId: message.traceId,
          uploadStatus: "UPLOADED",
          imageSha256: message.imageSha256,
          objectKey: message.objectKey,
        }),
      },
      scoringJob: {
        createMany: jest.fn(async () => {
          if (persistedJobHash) {
            return { count: 0 };
          }
          persistedJobHash = message.imageSha256;
          return { count: 1 };
        }),
        findUnique: jest.fn(async () =>
          persistedJobHash
            ? { sourceImageSha256: persistedJobHash }
            : null
        ),
      },
    };
    mockDatabase.$transaction.mockImplementation(
      async (callback: (value: unknown) => Promise<unknown>) => callback(tx)
    );
    const ack = jest.fn();
    const channel = { ack } as unknown as import("amqplib").ConfirmChannel;
    const delivery = {
      content: Buffer.from(JSON.stringify(message)),
      properties: { headers: {}, messageId: message.eventId },
    } as import("amqplib").ConsumeMessage;
    const otherHubDelivery = {
      content: Buffer.from(
        JSON.stringify({ ...message, eventId: "event-from-other-hub" })
      ),
      properties: { headers: {}, messageId: "event-from-other-hub" },
    } as import("amqplib").ConsumeMessage;

    await handleScoringMessage(channel, delivery);
    await handleScoringMessage(channel, otherHubDelivery);

    expect(tx.scoringJob.createMany).toHaveBeenCalledTimes(2);
    expect(persistedJobHash).toBe(message.imageSha256);
    expect(ack).toHaveBeenCalledTimes(2);
  });

  it("does not duplicate a job when the first delivery remains unacknowledged", async () => {
    jest.useFakeTimers();
    let persistedJobHash: string | null = null;
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      answerSheet: {
        findUnique: jest.fn().mockResolvedValue({
          logicalSheetId: message.logicalSheetId,
          examSessionId: message.examSessionId,
          traceId: message.traceId,
          uploadStatus: "UPLOADED",
          imageSha256: message.imageSha256,
          objectKey: message.objectKey,
        }),
      },
      scoringJob: {
        createMany: jest.fn(async () => {
          if (persistedJobHash) {
            return { count: 0 };
          }
          persistedJobHash = message.imageSha256;
          return { count: 1 };
        }),
        findUnique: jest.fn(async () =>
          persistedJobHash
            ? { sourceImageSha256: persistedJobHash }
            : null
        ),
      },
    };
    mockDatabase.$transaction.mockImplementation(
      async (callback: (value: unknown) => Promise<unknown>) => callback(tx)
    );
    const failedChannel = {
      ack: jest.fn(() => {
        throw new Error("channel closed before ack");
      }),
      publish: jest.fn(
        (
          _exchange: string,
          _routingKey: string,
          _body: Buffer,
          _options: unknown,
          confirm: (error: Error | null) => void
        ) => {
          confirm(new Error("channel closed"));
          return true;
        }
      ),
    } as unknown as import("amqplib").ConfirmChannel;
    const delivery = {
      content: Buffer.from(JSON.stringify(message)),
      properties: { headers: {}, messageId: message.eventId },
    } as import("amqplib").ConsumeMessage;
    const logError = jest.spyOn(console, "error").mockImplementation(() => {});

    try {
      const firstAttempt = handleScoringMessage(failedChannel, delivery);
      await jest.advanceTimersByTimeAsync(1_000);
      await expect(firstAttempt).rejects.toThrow("channel closed");

      const ack = jest.fn();
      const restartedChannel = {
        ack,
      } as unknown as import("amqplib").ConfirmChannel;
      await handleScoringMessage(restartedChannel, delivery);

      expect(persistedJobHash).toBe(message.imageSha256);
      expect(tx.scoringJob.createMany).toHaveBeenCalledTimes(2);
      expect(ack).toHaveBeenCalledTimes(1);
    } finally {
      logError.mockRestore();
      jest.useRealTimers();
    }
  });
});
