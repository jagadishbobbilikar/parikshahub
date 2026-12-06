import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { prisma } from "../../../apps/candidate-service/src/config/database";
import { adjustAdmitCardGenerationRunProgress } from "../../../apps/candidate-service/src/repositories/admit-card.repository";
import {
  generateAndStoreAdmitCard,
  PermanentAdmitCardError,
} from "./generate-admit-card";

const DEFAULT_LEASE_DURATION_MS = 60_000;
const MAX_ATTEMPTS = 4;
const MAX_RETRY_DELAY_MS = 60_000;
let testClaimPauseUsed = false;

const getLeaseDurationMs = (): number => {
  if (process.env.NODE_ENV !== "test") {
    return DEFAULT_LEASE_DURATION_MS;
  }
  const configured = process.env.ADMIT_CARD_TEST_LEASE_DURATION_MS;
  if (configured === undefined) {
    return DEFAULT_LEASE_DURATION_MS;
  }

  const value = Number(configured);
  if (!Number.isSafeInteger(value) || value < 500) {
    throw new Error(
      "ADMIT_CARD_TEST_LEASE_DURATION_MS must be an integer of at least 500"
    );
  }
  return value;
};

const getTestPauseAfterClaimMs = (): number => {
  if (process.env.NODE_ENV !== "test" || testClaimPauseUsed) {
    return 0;
  }
  const value = Number(process.env.ADMIT_CARD_TEST_PAUSE_AFTER_CLAIM_MS ?? "0");
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(
      "ADMIT_CARD_TEST_PAUSE_AFTER_CLAIM_MS must be a non-negative integer"
    );
  }
  if (value > 0) {
    testClaimPauseUsed = true;
  }
  return value;
};

export interface AdmitCardJobMessage {
  cardId: string;
  applicationId: string;
  generationRunId: string;
  version: number;
  isUrgent?: boolean;
}

export const isAdmitCardJobMessage = (
  value: unknown
): value is AdmitCardJobMessage => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const message = value as Record<string, unknown>;
  return (
    typeof message.cardId === "string" &&
    typeof message.applicationId === "string" &&
    typeof message.generationRunId === "string" &&
    typeof message.version === "number" &&
    Number.isInteger(message.version) &&
    message.version > 0 &&
    (message.isUrgent === undefined || typeof message.isUrgent === "boolean")
  );
};

const retryDelay = (attempt: number): number =>
  Math.min(MAX_RETRY_DELAY_MS, 1_000 * 2 ** Math.max(0, attempt - 1));

const makeOutboxEvent = (
  card: AdmitCardJobMessage,
  eventType: "GENERATE" | "URGENT_GENERATE" | "DEAD_LETTER",
  details: Record<string, unknown> = {}
) => ({
  id: randomUUID(),
  admitCardId: card.cardId,
  eventType,
  payload: { ...card, ...details },
});

const claimCard = async (
  message: AdmitCardJobMessage,
  leaseDurationMs: number
): Promise<{ leaseToken: string; attemptCount: number } | null> => {
  const now = new Date();
  const leaseToken = randomUUID();
  const result = await prisma.admitCard.updateMany({
    where: {
      id: message.cardId,
      applicationId: message.applicationId,
      generationRunId: message.generationRunId,
      version: message.version,
      isUrgent: message.isUrgent ?? false,
      OR: [
        {
          status: "PENDING",
          OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: now } }],
        },
        {
          status: "PROCESSING",
          leaseExpiresAt: { lte: now },
        },
      ],
    },
    data: {
      status: "PROCESSING",
      attemptCount: { increment: 1 },
      nextAttemptAt: null,
      leaseToken,
      leaseExpiresAt: new Date(now.getTime() + leaseDurationMs),
      lastError: null,
    },
  });

  if (result.count === 0) {
    return null;
  }

  const card = await prisma.admitCard.findUniqueOrThrow({
    where: { id: message.cardId },
    select: { attemptCount: true },
  });
  await prisma.admitCardGenerationRun.updateMany({
    where: { id: message.generationRunId, status: "PENDING" },
    data: { status: "RUNNING", startedAt: new Date(), completedAt: null },
  });
  return { leaseToken, attemptCount: card.attemptCount };
};

const finishCard = async (
  message: AdmitCardJobMessage,
  leaseToken: string,
  output: { objectKey: string; sha256: string; sizeBytes: number }
): Promise<boolean> =>
  prisma.$transaction(async (tx) => {
    const result = await tx.admitCard.updateMany({
      where: {
        id: message.cardId,
        status: "PROCESSING",
        leaseToken,
        leaseExpiresAt: { gt: new Date() },
      },
      data: {
        status: "READY",
        objectKey: output.objectKey,
        outputSha256: output.sha256,
        outputSizeBytes: output.sizeBytes,
        generatedAt: new Date(),
        leaseToken: null,
        leaseExpiresAt: null,
        lastError: null,
      },
    });
    if (result.count === 0) {
      return false;
    }

    await adjustAdmitCardGenerationRunProgress(
      tx,
      message.generationRunId,
      { completedJobsDelta: 1 }
    );
    return true;
  });

const recordFailure = async (
  message: AdmitCardJobMessage,
  leaseToken: string,
  attemptCount: number,
  error: unknown
): Promise<boolean> => {
  const permanent = error instanceof PermanentAdmitCardError;
  const exhausted = attemptCount >= MAX_ATTEMPTS;
  const deadLetter = permanent || exhausted;
  const now = new Date();
  const nextAttemptAt = new Date(now.getTime() + retryDelay(attemptCount));
  const detail =
    error instanceof Error ? error.message.slice(0, 1000) : "Unknown generation error";

  return prisma.$transaction(async (tx) => {
    const updated = await tx.admitCard.updateMany({
      where: {
        id: message.cardId,
        status: "PROCESSING",
        leaseToken,
        leaseExpiresAt: { gt: now },
      },
      data: {
        status: deadLetter ? "FAILED" : "PENDING",
        nextAttemptAt: deadLetter ? null : nextAttemptAt,
        leaseToken: null,
        leaseExpiresAt: null,
        lastError: detail,
      },
    });
    if (updated.count === 0) {
      return false;
    }

    await tx.admitCardOutboxEvent.create({
      data: {
        ...makeOutboxEvent(
          message,
          deadLetter
            ? "DEAD_LETTER"
            : message.isUrgent
              ? "URGENT_GENERATE"
              : "GENERATE",
          { failureReason: detail, attemptCount }
        ),
        availableAt: deadLetter ? now : nextAttemptAt,
      },
    });
    if (deadLetter) {
      await adjustAdmitCardGenerationRunProgress(
        tx,
        message.generationRunId,
        { completedJobsDelta: 1, failedJobsDelta: 1 }
      );
    }
    return true;
  });
};

export const processAdmitCardJob = async (
  message: AdmitCardJobMessage
): Promise<"processed" | "already-owned-or-finished"> => {
  const leaseDurationMs = getLeaseDurationMs();
  const claim = await claimCard(message, leaseDurationMs);
  if (!claim) {
    return "already-owned-or-finished";
  }

  const heartbeat = setInterval(() => {
    void prisma.admitCard
      .updateMany({
        where: {
          id: message.cardId,
          status: "PROCESSING",
          leaseToken: claim.leaseToken,
          leaseExpiresAt: { gt: new Date() },
        },
        data: {
          leaseExpiresAt: new Date(Date.now() + leaseDurationMs),
        },
      })
      .catch((error: unknown) => {
        console.error(`Could not renew admit-card lease ${message.cardId}.`, error);
      });
  }, Math.max(100, Math.floor(leaseDurationMs / 3)));
  heartbeat.unref();

  try {
    const pauseAfterClaimMs = getTestPauseAfterClaimMs();
    if (pauseAfterClaimMs > 0) {
      await sleep(pauseAfterClaimMs);
    }

    const output = await generateAndStoreAdmitCard(
      message.cardId,
      claim.leaseToken
    );
    const finished = await finishCard(message, claim.leaseToken, output);
    if (finished) {
      return "processed";
    }

    console.warn(
      `Admit-card worker lost lease ${claim.leaseToken} for ${message.cardId}; output was not made current.`
    );
    return "already-owned-or-finished";
  } catch (error) {
    const recorded = await recordFailure(
      message,
      claim.leaseToken,
      claim.attemptCount,
      error
    );
    if (!recorded) {
      console.warn(
        `Admit-card worker lost lease ${claim.leaseToken} while recording failure for ${message.cardId}.`
      );
    }
    return "processed";
  } finally {
    clearInterval(heartbeat);
  }
};

export const recoverExpiredAdmitCardLeases = async (
  batchSize = 100
): Promise<number> => {
  const now = new Date();
  const expiredCards = await prisma.admitCard.findMany({
    where: {
      status: "PROCESSING",
      leaseExpiresAt: { lte: now },
    },
    select: {
      id: true,
      applicationId: true,
      generationRunId: true,
      version: true,
      attemptCount: true,
      isUrgent: true,
    },
    orderBy: { leaseExpiresAt: "asc" },
    take: batchSize,
  });
  let recovered = 0;

  for (const card of expiredCards) {
    const message = {
      cardId: card.id,
      applicationId: card.applicationId,
      generationRunId: card.generationRunId,
      version: card.version,
      isUrgent: card.isUrgent,
    };
    const deadLetter = card.attemptCount >= MAX_ATTEMPTS;
    const availableAt = deadLetter
      ? now
      : new Date(now.getTime() + retryDelay(card.attemptCount));

    const didRecover = await prisma.$transaction(async (tx) => {
      const updated = await tx.admitCard.updateMany({
        where: {
          id: card.id,
          status: "PROCESSING",
          leaseExpiresAt: { lte: now },
        },
        data: {
          status: deadLetter ? "FAILED" : "PENDING",
          nextAttemptAt: deadLetter ? null : availableAt,
          leaseToken: null,
          leaseExpiresAt: null,
          lastError: "Worker lease expired before completion",
        },
      });
      if (updated.count === 0) {
        return false;
      }

      await tx.admitCardOutboxEvent.create({
        data: {
          ...makeOutboxEvent(
            message,
            deadLetter
              ? "DEAD_LETTER"
              : card.isUrgent
                ? "URGENT_GENERATE"
                : "GENERATE",
            {
              failureReason: "Worker lease expired before completion",
              attemptCount: card.attemptCount,
            }
          ),
          availableAt,
        },
      });
      if (deadLetter) {
        await adjustAdmitCardGenerationRunProgress(
          tx,
          card.generationRunId,
          { completedJobsDelta: 1, failedJobsDelta: 1 }
        );
      }
      return true;
    });
    if (didRecover) {
      recovered += 1;
    }
  }

  return recovered;
};
