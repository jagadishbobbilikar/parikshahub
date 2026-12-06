import type { Prisma } from "../apps/candidate-service/src/generated/prisma/client";
import { adjustAdmitCardGenerationRunProgress } from "../apps/candidate-service/src/repositories/admit-card.repository";

jest.mock("../apps/candidate-service/src/config/database", () => ({
  prisma: {},
}));

type RunStatus =
  | "PENDING"
  | "RUNNING"
  | "COMPLETED"
  | "COMPLETED_WITH_ERRORS";

interface TestRun {
  id: string;
  status: RunStatus;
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
  status?: RunStatus;
  startedAt?: Date;
  completedAt?: Date | null;
}

const createRun = (overrides: Partial<TestRun> = {}): TestRun => ({
  id: "run-1",
  status: "PENDING",
  totalJobs: 0,
  completedJobs: 0,
  failedJobs: 0,
  enqueueCompleted: false,
  enqueueFailed: false,
  startedAt: null,
  completedAt: null,
  ...overrides,
});

const createTransaction = (run: TestRun): Prisma.TransactionClient => {
  const apply = (data: RunUpdateData): void => {
    if (data.totalJobs) {
      run.totalJobs += data.totalJobs.increment;
    }
    if (data.completedJobs) {
      run.completedJobs += data.completedJobs.increment;
    }
    if (data.failedJobs) {
      run.failedJobs += data.failedJobs.increment;
    }
    if (data.enqueueCompleted !== undefined) {
      run.enqueueCompleted = data.enqueueCompleted;
    }
    if (data.enqueueFailed !== undefined) {
      run.enqueueFailed = data.enqueueFailed;
    }
    if (data.status !== undefined) {
      run.status = data.status;
    }
    if (data.startedAt !== undefined) {
      run.startedAt = data.startedAt;
    }
    if (Object.prototype.hasOwnProperty.call(data, "completedAt")) {
      run.completedAt = data.completedAt ?? null;
    }
  };

  const client = {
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

  return client as unknown as Prisma.TransactionClient;
};

describe("admit-card generation run state", () => {
  it("waits for enqueue completion when workers finish the first page early", async () => {
    const run = createRun();
    const tx = createTransaction(run);

    await adjustAdmitCardGenerationRunProgress(tx, run.id, {
      totalJobsDelta: 250,
    });
    await adjustAdmitCardGenerationRunProgress(tx, run.id, {
      completedJobsDelta: 250,
    });

    expect(run.status).toBe("RUNNING");
    expect(run.completedAt).toBeNull();
    expect(run.enqueueCompleted).toBe(false);

    await adjustAdmitCardGenerationRunProgress(tx, run.id, {
      totalJobsDelta: 250,
    });
    await adjustAdmitCardGenerationRunProgress(tx, run.id, {
      enqueueCompleted: true,
    });

    expect(run.status).toBe("RUNNING");
    expect(run.totalJobs).toBe(500);
    expect(run.completedJobs).toBe(250);
    expect(run.completedAt).toBeNull();

    await adjustAdmitCardGenerationRunProgress(tx, run.id, {
      completedJobsDelta: 250,
    });

    expect(run.status).toBe("COMPLETED");
    expect(run.completedAt).toBeInstanceOf(Date);
  });

  it("finishes a partially enqueued run with errors only after queued jobs finish", async () => {
    const run = createRun();
    const tx = createTransaction(run);

    await adjustAdmitCardGenerationRunProgress(tx, run.id, {
      totalJobsDelta: 250,
    });
    await adjustAdmitCardGenerationRunProgress(tx, run.id, {
      enqueueCompleted: true,
      enqueueFailed: true,
    });

    expect(run.status).toBe("RUNNING");
    expect(run.completedAt).toBeNull();

    await adjustAdmitCardGenerationRunProgress(tx, run.id, {
      completedJobsDelta: 250,
    });

    expect(run.status).toBe("COMPLETED_WITH_ERRORS");
    expect(run.completedAt).toBeInstanceOf(Date);
  });

  it("marks a permanent generation failure as terminal with errors", async () => {
    const run = createRun({
      totalJobs: 1,
      enqueueCompleted: true,
      status: "RUNNING",
    });
    const tx = createTransaction(run);

    await adjustAdmitCardGenerationRunProgress(tx, run.id, {
      completedJobsDelta: 1,
      failedJobsDelta: 1,
    });

    expect(run.completedJobs).toBe(1);
    expect(run.failedJobs).toBe(1);
    expect(run.status).toBe("COMPLETED_WITH_ERRORS");
    expect(run.completedAt).toBeInstanceOf(Date);
  });

  it("clears completion time when a failed run is retried and completes successfully", async () => {
    const run = createRun({
      status: "COMPLETED_WITH_ERRORS",
      totalJobs: 1,
      completedJobs: 1,
      failedJobs: 1,
      enqueueCompleted: true,
      startedAt: new Date("2026-12-06T00:00:00.000Z"),
      completedAt: new Date("2026-12-06T00:01:00.000Z"),
    });
    const tx = createTransaction(run);

    await adjustAdmitCardGenerationRunProgress(tx, run.id, {
      completedJobsDelta: -1,
      failedJobsDelta: -1,
    });

    expect(run.status).toBe("RUNNING");
    expect(run.completedJobs).toBe(0);
    expect(run.failedJobs).toBe(0);
    expect(run.completedAt).toBeNull();

    await adjustAdmitCardGenerationRunProgress(tx, run.id, {
      completedJobsDelta: 1,
    });

    expect(run.status).toBe("COMPLETED");
    expect(run.failedJobs).toBe(0);
    expect(run.completedAt).toBeInstanceOf(Date);
  });

  it("rejects adding another page after enqueueing has been sealed", async () => {
    const completedAt = new Date("2026-12-06T00:01:00.000Z");
    const run = createRun({
      status: "COMPLETED",
      totalJobs: 1,
      completedJobs: 1,
      enqueueCompleted: true,
      startedAt: new Date("2026-12-06T00:00:00.000Z"),
      completedAt,
    });
    const tx = createTransaction(run);

    await expect(
      adjustAdmitCardGenerationRunProgress(tx, run.id, {
        totalJobsDelta: 1,
      })
    ).rejects.toThrow("has completed enqueueing");

    expect(run.status).toBe("COMPLETED");
    expect(run.totalJobs).toBe(1);
    expect(run.completedJobs).toBe(1);
    expect(run.completedAt).toBe(completedAt);
  });
});
