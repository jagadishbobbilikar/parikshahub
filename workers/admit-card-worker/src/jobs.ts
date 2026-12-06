import { randomBytes, randomUUID } from "node:crypto";
import { prisma } from "../../../apps/candidate-service/src/config/database";
import {
  ADMIT_CARD_ENQUEUE_LOCK,
  adjustAdmitCardGenerationRunProgress,
} from "../../../apps/candidate-service/src/repositories/admit-card.repository";

const BATCH_SIZE = 250;

const createGenerateEvent = (card: {
  id: string;
  applicationId: string;
  generationRunId: string;
  version: number;
  isUrgent: boolean;
}) => ({
  id: randomUUID(),
  admitCardId: card.id,
  eventType: card.isUrgent ? "URGENT_GENERATE" : "GENERATE",
  payload: {
    cardId: card.id,
    applicationId: card.applicationId,
    generationRunId: card.generationRunId,
    version: card.version,
    isUrgent: card.isUrgent,
  },
});

export const enqueueAllocatedApplications = async () => {
  const run = await prisma.admitCardGenerationRun.create({ data: {} });
  let afterId: string | undefined;
  let totalJobs = 0;

  try {
    while (true) {
      const applications = await prisma.application.findMany({
        where: {
          status: "SUBMITTED",
          allocation: { is: { status: "ALLOCATED" } },
          admitCards: { none: { version: 1 } },
          ...(afterId ? { id: { gt: afterId } } : {}),
        },
        select: { id: true },
        orderBy: { id: "asc" },
        take: BATCH_SIZE,
      });
      if (applications.length === 0) {
        break;
      }

      const applicationIds = applications.map(({ id }) => id);
      const insertedCount = await prisma.$transaction(async (tx) => {
        await tx.$queryRaw<string[]>`
          SELECT pg_advisory_xact_lock(
            ${ADMIT_CARD_ENQUEUE_LOCK[0]},
            ${ADMIT_CARD_ENQUEUE_LOCK[1]}
          )::text
        `;
        const existing = await tx.admitCard.findMany({
          where: {
            applicationId: { in: applicationIds },
            version: 1,
          },
          select: { applicationId: true },
        });
        const existingIds = new Set(
          existing.map(({ applicationId }) => applicationId)
        );
        const cards = applicationIds
          .filter((applicationId) => !existingIds.has(applicationId))
          .map((applicationId) => ({
            id: randomUUID(),
            applicationId,
            generationRunId: run.id,
            version: 1,
            isUrgent: false,
            verificationToken: randomBytes(32).toString("base64url"),
          }));

        if (cards.length === 0) {
          return 0;
        }

        await tx.admitCard.createMany({ data: cards });
        await tx.admitCardOutboxEvent.createMany({
          data: cards.map(createGenerateEvent),
        });
        await adjustAdmitCardGenerationRunProgress(tx, run.id, {
          totalJobsDelta: cards.length,
        });
        return cards.length;
      });

      totalJobs += insertedCount;
      afterId = applications[applications.length - 1].id;
    }

    await prisma.$transaction((tx) =>
      adjustAdmitCardGenerationRunProgress(tx, run.id, {
        enqueueCompleted: true,
      })
    );
    return { generationRunId: run.id, totalJobs };
  } catch (error) {
    try {
      await prisma.$transaction((tx) =>
        adjustAdmitCardGenerationRunProgress(tx, run.id, {
          enqueueCompleted: true,
          enqueueFailed: true,
        })
      );
    } catch (recordError) {
      throw new AggregateError(
        [error, recordError],
        `Could not persist enqueue failure for run ${run.id}`
      );
    }
    throw error;
  }
};

export const retryFailedAdmitCards = async (applicationId?: string) => {
  let retried = 0;

  while (true) {
    const failedCards = await prisma.admitCard.findMany({
      where: {
        status: "FAILED",
        ...(applicationId ? { applicationId } : {}),
      },
      select: {
        id: true,
        applicationId: true,
        generationRunId: true,
        version: true,
        isUrgent: true,
      },
      orderBy: [{ applicationId: "asc" }, { id: "asc" }],
      take: BATCH_SIZE,
    });
    if (failedCards.length === 0) {
      break;
    }

    for (const card of failedCards) {
      const result = await prisma.$transaction(async (tx) => {
        const updated = await tx.admitCard.updateMany({
          where: { id: card.id, status: "FAILED" },
          data: {
            status: "PENDING",
            attemptCount: 0,
            nextAttemptAt: null,
            lastError: null,
          },
        });
        if (updated.count === 0) {
          return false;
        }

        await tx.admitCardOutboxEvent.create({
          data: createGenerateEvent(card),
        });
        await adjustAdmitCardGenerationRunProgress(
          tx,
          card.generationRunId,
          { completedJobsDelta: -1, failedJobsDelta: -1 }
        );
        return true;
      });
      if (result) {
        retried += 1;
      }
    }
  }

  return { retried };
};
