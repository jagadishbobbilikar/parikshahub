import { publishScoringOutboxBatch } from "../workers/scoring-worker/src/outbox-publisher";

jest.mock("../apps/candidate-service/src/config/database", () => ({
  prisma: {
    answerSheetOutboxEvent: { updateMany: jest.fn() },
    $transaction: jest.fn(),
  },
}));

import { prisma } from "../apps/candidate-service/src/config/database";

const mockDatabase = prisma as unknown as {
  answerSheetOutboxEvent: {
    updateMany: jest.Mock<Promise<unknown>, [unknown]>;
  };
  $transaction: jest.Mock<Promise<unknown>, [(tx: unknown) => Promise<unknown>]>;
};

const event = {
  id: "outbox-event-1",
  eventType: "SCORING_REQUESTED",
  payload: { eventType: "SCORING_REQUESTED", eventId: "event-1" },
  attempts: 0,
};

const makeTransaction = (row = event) => ({
  $queryRaw: jest.fn().mockResolvedValue([row]),
  answerSheetOutboxEvent: {
    update: jest.fn().mockResolvedValue({}),
  },
});

const makeChannel = (
  publish: jest.Mock
): import("amqplib").ConfirmChannel =>
  ({ publish } as unknown as import("amqplib").ConfirmChannel);

beforeEach(() => {
  jest.clearAllMocks();
  process.env.DATABASE_URL =
    "postgresql://scenario7:test@localhost:5432/parikshahub?schema=public";
});

describe("Scenario 7 transactional outbox publisher", () => {
  it("routes a committed publication to evaluation instead of the scoring queue", async () => {
    const result = {
      ...event,
      eventType: "RESULT_PUBLISHED",
      payload: { eventType: "RESULT_PUBLISHED", eventId: "result-1" },
    };
    mockDatabase.$transaction.mockImplementation(async callback => callback(makeTransaction(result)));
    mockDatabase.answerSheetOutboxEvent.updateMany.mockResolvedValue({});
    const publish = jest.fn((_exchange, _routingKey, _body, _options, confirm) => {
      confirm(null);
      return true;
    });
    await expect(publishScoringOutboxBatch(makeChannel(publish))).resolves.toBe(1);
    expect(publish).toHaveBeenCalledWith("parikshahub.scoring.v1", "result.published",
      Buffer.from(JSON.stringify(result.payload)), expect.objectContaining({ persistent: true }),
      expect.any(Function));
  });

  it("publishes confirmed events and clears their lease", async () => {
    const tx = makeTransaction();
    mockDatabase.$transaction.mockImplementation(
      async (callback: (value: unknown) => Promise<unknown>) => callback(tx)
    );
    mockDatabase.answerSheetOutboxEvent.updateMany.mockResolvedValue({});
    const publish = jest.fn(
      (
        _exchange: string,
        _routingKey: string,
        _body: Buffer,
        _options: unknown,
        confirm: (error: Error | null) => void
      ) => {
        confirm(null);
        return true;
      }
    );

    await expect(
      publishScoringOutboxBatch(makeChannel(publish))
    ).resolves.toBe(1);
    expect(publish).toHaveBeenCalledWith(
      "parikshahub.scoring.v1",
      "score",
      expect.any(Buffer),
      expect.objectContaining({ persistent: true, messageId: event.id }),
      expect.any(Function)
    );
    expect(mockDatabase.answerSheetOutboxEvent.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: event.id, leaseToken: expect.any(String) },
        data: expect.objectContaining({
          publishedAt: expect.any(Date),
          leaseToken: null,
          leaseExpiresAt: null,
        }),
      })
    );
  });

  it("schedules a retry when RabbitMQ does not confirm publication", async () => {
    const tx = makeTransaction();
    mockDatabase.$transaction.mockImplementation(
      async (callback: (value: unknown) => Promise<unknown>) => callback(tx)
    );
    mockDatabase.answerSheetOutboxEvent.updateMany.mockResolvedValue({});
    const publish = jest.fn(
      (
        _exchange: string,
        _routingKey: string,
        _body: Buffer,
        _options: unknown,
        confirm: (error: Error | null) => void
      ) => {
        confirm(new Error("broker unavailable"));
        return true;
      }
    );
    const logError = jest.spyOn(console, "error").mockImplementation(() => {});

    await expect(
      publishScoringOutboxBatch(makeChannel(publish))
    ).resolves.toBe(0);
    expect(mockDatabase.answerSheetOutboxEvent.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: event.id, leaseToken: expect.any(String) },
        data: expect.objectContaining({
          availableAt: expect.any(Date),
          leaseToken: null,
          leaseExpiresAt: null,
        }),
      })
    );
    logError.mockRestore();
  });

  it("retries a confirmed publish after the publisher loses its database mark", async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date("2026-04-01T00:00:00.000Z"));
    const state: {
      leaseToken: string | null;
      leaseExpiresAt: Date | null;
      publishedAt: Date | null;
      attempts: number;
    } = {
      leaseToken: null,
      leaseExpiresAt: null,
      publishedAt: null,
      attempts: 0,
    };
    const tx = {
      $queryRaw: jest.fn(async () =>
        !state.publishedAt &&
        (!state.leaseExpiresAt || state.leaseExpiresAt.getTime() <= Date.now())
          ? [{ ...event, attempts: state.attempts }]
          : []
      ),
      answerSheetOutboxEvent: {
        update: jest.fn(async ({ data }: { data: {
          leaseToken: string;
          leaseExpiresAt: Date;
          attempts: { increment: number };
        } }) => {
          state.leaseToken = data.leaseToken;
          state.leaseExpiresAt = data.leaseExpiresAt;
          state.attempts += data.attempts.increment;
          return {};
        }),
      },
    };
    mockDatabase.$transaction.mockImplementation(
      async (callback: (value: unknown) => Promise<unknown>) => callback(tx)
    );
    mockDatabase.answerSheetOutboxEvent.updateMany
      .mockRejectedValueOnce(new Error("simulated publisher crash"))
      .mockImplementation(async (value: unknown) => {
        const { data } = value as { data: {
          publishedAt: Date;
          leaseToken: null;
          leaseExpiresAt: null;
        } };
        state.publishedAt = data.publishedAt;
        state.leaseToken = data.leaseToken;
        state.leaseExpiresAt = data.leaseExpiresAt;
        return { count: 1 };
      });
    const publish = jest.fn(
      (
        _exchange: string,
        _routingKey: string,
        _body: Buffer,
        _options: unknown,
        confirm: (error: Error | null) => void
      ) => {
        confirm(null);
        return true;
      }
    );

    try {
      await expect(
        publishScoringOutboxBatch(makeChannel(publish))
      ).rejects.toThrow("simulated publisher crash");
      expect(publish).toHaveBeenCalledTimes(1);
      expect(state.publishedAt).toBeNull();

      await expect(
        publishScoringOutboxBatch(makeChannel(publish))
      ).resolves.toBe(0);
      expect(publish).toHaveBeenCalledTimes(1);

      jest.advanceTimersByTime(30_001);
      await expect(
        publishScoringOutboxBatch(makeChannel(publish))
      ).resolves.toBe(1);

      expect(publish).toHaveBeenCalledTimes(2);
      expect(state.publishedAt).toEqual(expect.any(Date));
      expect(state.leaseToken).toBeNull();
      expect(state.leaseExpiresAt).toBeNull();
    } finally {
      jest.useRealTimers();
    }
  });
});
