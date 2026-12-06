import type { Prisma } from "../apps/candidate-service/src/generated/prisma/client";
import { adjustAdmitCardGenerationRunProgress } from "../apps/candidate-service/src/repositories/admit-card.repository";
import { enqueueAllocatedApplications } from "../workers/admit-card-worker/src/jobs";

jest.mock("../apps/candidate-service/src/config/database", () => ({
  prisma: {
    application: { findMany: jest.fn() },
    admitCard: { findMany: jest.fn(), createMany: jest.fn() },
    admitCardOutboxEvent: { createMany: jest.fn() },
    admitCardGenerationRun: {
      create: jest.fn(),
      updateMany: jest.fn(),
      findUniqueOrThrow: jest.fn(),
      update: jest.fn(),
    },
    $transaction: jest.fn(),
  },
}));

import { prisma } from "../apps/candidate-service/src/config/database";

interface RunState {
  id: string;
  status: "PENDING" | "RUNNING" | "COMPLETED" | "COMPLETED_WITH_ERRORS";
  totalJobs: number;
  completedJobs: number;
  failedJobs: number;
  enqueueCompleted: boolean;
  enqueueFailed: boolean;
  startedAt: Date | null;
  completedAt: Date | null;
}

interface RunUpdateData {
  totalJobs?: { increment: number };
  completedJobs?: { increment: number };
  failedJobs?: { increment: number };
  enqueueCompleted?: boolean;
  enqueueFailed?: boolean;
  status?: RunState["status"];
  startedAt?: Date;
  completedAt?: Date | null;
}

interface MockDatabase {
  application: {
    findMany: jest.Mock<Promise<Array<{ id: string }>>, [unknown]>;
  };
  admitCard: {
    findMany: jest.Mock<Promise<Array<{ applicationId: string }>>, [unknown]>;
    createMany: jest.Mock<Promise<{ count: number }>, [unknown]>;
  };
  admitCardOutboxEvent: {
    createMany: jest.Mock<Promise<{ count: number }>, [unknown]>;
  };
  admitCardGenerationRun: {
    create: jest.Mock<Promise<{ id: string }>, [unknown]>;
    updateMany: jest.Mock<
      Promise<{ count: number }>,
      [{ where: { id: string; enqueueCompleted?: boolean }; data: RunUpdateData }]
    >;
    findUniqueOrThrow: jest.Mock<Promise<RunState>, [unknown]>;
    update: jest.Mock<Promise<RunState>, [{ data: RunUpdateData }]>;
  };
  $transaction: jest.Mock<
    Promise<unknown>,
    [(tx: Prisma.TransactionClient) => Promise<unknown>]
  >;
}

const mockDatabase = prisma as unknown as MockDatabase;

const createPage = (prefix: string) =>
  Array.from({ length: 250 }, (_, index) => ({
    id: `${prefix}-${index.toString().padStart(3, "0")}`,
  }));

const setupDatabase = () => {
  const run: RunState = {
    id: "run-1",
    status: "PENDING",
    totalJobs: 0,
    completedJobs: 0,
    failedJobs: 0,
    enqueueCompleted: false,
    enqueueFailed: false,
    startedAt: null,
    completedAt: null,
  };
  const apply = (data: RunUpdateData): void => {
    if (data.totalJobs) run.totalJobs += data.totalJobs.increment;
    if (data.completedJobs) run.completedJobs += data.completedJobs.increment;
    if (data.failedJobs) run.failedJobs += data.failedJobs.increment;
    if (data.enqueueCompleted !== undefined) run.enqueueCompleted = data.enqueueCompleted;
    if (data.enqueueFailed !== undefined) run.enqueueFailed = data.enqueueFailed;
    if (data.status !== undefined) run.status = data.status;
    if (data.startedAt !== undefined) run.startedAt = data.startedAt;
    if (Object.prototype.hasOwnProperty.call(data, "completedAt")) {
      run.completedAt = data.completedAt ?? null;
    }
  };
  const transaction = {
    $queryRaw: jest.fn(async () => []),
    admitCard: {
      findMany: jest.fn(async () => []),
      createMany: jest.fn(async () => ({ count: 250 })),
    },
    admitCardOutboxEvent: {
      createMany: jest.fn(async () => ({ count: 250 })),
    },
    admitCardGenerationRun: {
      updateMany: jest.fn(
        async (args: {
          where: { id: string; enqueueCompleted?: boolean };
          data: RunUpdateData;
        }) => {
          if (
            args.where.id !== run.id ||
            (args.where.enqueueCompleted === false && run.enqueueCompleted)
          ) {
            return { count: 0 };
          }
          apply(args.data);
          return { count: 1 };
        }
      ),
      findUniqueOrThrow: jest.fn(async () => ({ ...run })),
      update: jest.fn(async (args: { data: RunUpdateData }) => {
        apply(args.data);
        return { ...run };
      }),
    },
  };
  const tx = transaction as unknown as Prisma.TransactionClient;

  mockDatabase.admitCardGenerationRun.create.mockResolvedValue({ id: run.id });
  mockDatabase.admitCard.findMany.mockResolvedValue([]);
  mockDatabase.admitCard.createMany.mockResolvedValue({ count: 250 });
  mockDatabase.admitCardOutboxEvent.createMany.mockResolvedValue({ count: 250 });
  mockDatabase.$transaction.mockImplementation(async (callback) =>
    callback(tx)
  );

  return { run, tx };
};

describe("bulk admit-card enqueue run lifecycle", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("does not complete after workers finish page one before page two is enqueued", async () => {
    const { run, tx } = setupDatabase();
    const firstPage = createPage("first");
    const secondPage = createPage("second");
    let queryCount = 0;
    mockDatabase.application.findMany.mockImplementation(async () => {
      queryCount += 1;
      if (queryCount === 1) return firstPage;
      if (queryCount === 2) {
        await adjustAdmitCardGenerationRunProgress(tx, run.id, {
          completedJobsDelta: 250,
        });
        return secondPage;
      }
      return [];
    });

    await expect(enqueueAllocatedApplications()).resolves.toEqual({
      generationRunId: run.id,
      totalJobs: 500,
    });

    expect(run.totalJobs).toBe(500);
    expect(run.completedJobs).toBe(250);
    expect(run.enqueueCompleted).toBe(true);
    expect(run.status).toBe("RUNNING");
    expect(run.completedAt).toBeNull();

    await adjustAdmitCardGenerationRunProgress(tx, run.id, {
      completedJobsDelta: 250,
    });

    expect(run.status).toBe("COMPLETED");
    expect(run.completedAt).toBeInstanceOf(Date);
  });

  it("records partial enqueue failure but waits for existing jobs to finish", async () => {
    const { run, tx } = setupDatabase();
    let queryCount = 0;
    mockDatabase.application.findMany.mockImplementation(async () => {
      queryCount += 1;
      if (queryCount === 1) return createPage("first");
      throw new Error("producer failed after the first page");
    });

    await expect(enqueueAllocatedApplications()).rejects.toThrow(
      "producer failed after the first page"
    );

    expect(run.totalJobs).toBe(250);
    expect(run.enqueueCompleted).toBe(true);
    expect(run.enqueueFailed).toBe(true);
    expect(run.status).toBe("RUNNING");
    expect(run.completedAt).toBeNull();

    await adjustAdmitCardGenerationRunProgress(tx, run.id, {
      completedJobsDelta: 250,
    });

    expect(run.status).toBe("COMPLETED_WITH_ERRORS");
    expect(run.completedAt).toBeInstanceOf(Date);
  });
});
