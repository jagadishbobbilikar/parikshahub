import { randomBytes, randomUUID } from "node:crypto";
import { prisma } from "../config/database";
import { Prisma } from "../generated/prisma/client";

export const ADMIT_CARD_ENQUEUE_LOCK = [20261205, 4] as const;

export interface AdmitCardGenerationRunProgress {
  totalJobsDelta?: number;
  completedJobsDelta?: number;
  failedJobsDelta?: number;
  enqueueCompleted?: boolean;
  enqueueFailed?: boolean;
}

export const adjustAdmitCardGenerationRunProgress = async (
  tx: Prisma.TransactionClient,
  generationRunId: string,
  progress: AdmitCardGenerationRunProgress
): Promise<void> => {
  const updated = await tx.admitCardGenerationRun.updateMany({
    where: {
      id: generationRunId,
      ...(progress.totalJobsDelta === undefined
        ? {}
        : { enqueueCompleted: false }),
    },
    data: {
      ...(progress.totalJobsDelta === undefined
        ? {}
        : { totalJobs: { increment: progress.totalJobsDelta } }),
      ...(progress.completedJobsDelta === undefined
        ? {}
        : { completedJobs: { increment: progress.completedJobsDelta } }),
      ...(progress.failedJobsDelta === undefined
        ? {}
        : { failedJobs: { increment: progress.failedJobsDelta } }),
      ...(progress.enqueueCompleted === undefined
        ? {}
        : { enqueueCompleted: progress.enqueueCompleted }),
      ...(progress.enqueueFailed === undefined
        ? {}
        : { enqueueFailed: progress.enqueueFailed }),
      status: "RUNNING",
      completedAt: null,
    },
  });
  if (updated.count !== 1) {
    throw new Error(
      progress.totalJobsDelta === undefined
        ? `Admit-card generation run ${generationRunId} was not found`
        : `Admit-card generation run ${generationRunId} has completed enqueueing`
    );
  }

  const run = await tx.admitCardGenerationRun.findUniqueOrThrow({
    where: { id: generationRunId },
  });
  const now = new Date();
  const terminal =
    run.enqueueCompleted && run.completedJobs >= run.totalJobs;
  const terminalWithErrors = run.enqueueFailed || run.failedJobs > 0;

  await tx.admitCardGenerationRun.update({
    where: { id: generationRunId },
    data: {
      status: terminal
        ? terminalWithErrors
          ? "COMPLETED_WITH_ERRORS"
          : "COMPLETED"
        : "RUNNING",
      startedAt: run.startedAt ?? now,
      completedAt: terminal ? now : null,
    },
  });
};

export const updateCandidatePhotoAndQueueReplacement = async (
  candidateId: string,
  photoObjectKey: string
) =>
  prisma.$transaction(async (tx) => {
    await tx.$queryRaw<string[]>`
      SELECT pg_advisory_xact_lock(
        ${ADMIT_CARD_ENQUEUE_LOCK[0]},
        ${ADMIT_CARD_ENQUEUE_LOCK[1]}
      )::text
    `;

    await tx.candidate.update({
      where: { id: candidateId },
      data: { photoObjectKey },
    });

    const application = await tx.application.findUnique({
      where: { candidateId },
      select: {
        id: true,
        status: true,
        allocation: { select: { status: true } },
      },
    });
    if (!application) {
      return { regenerated: false, version: null };
    }

    const latestCard = await tx.admitCard.findFirst({
      where: { applicationId: application.id },
      orderBy: { version: "desc" },
      select: { version: true },
    });
    if (!latestCard) {
      return { regenerated: false, version: null };
    }

    while (true) {
      const activeCards = await tx.admitCard.findMany({
        where: {
          applicationId: application.id,
          status: { not: "INVALIDATED" },
        },
        select: {
          id: true,
          generationRunId: true,
          status: true,
        },
      });
      if (activeCards.length === 0) {
        break;
      }

      for (const card of activeCards) {
        const invalidated = await tx.admitCard.updateMany({
          where: { id: card.id, status: card.status },
          data: {
            status: "INVALIDATED",
            invalidatedAt: new Date(),
            nextAttemptAt: null,
            leaseToken: null,
            leaseExpiresAt: null,
          },
        });
        if (
          invalidated.count === 1 &&
          (card.status === "PENDING" || card.status === "PROCESSING")
        ) {
          await adjustAdmitCardGenerationRunProgress(
            tx,
            card.generationRunId,
            { completedJobsDelta: 1 }
          );
        }
      }
    }

    const eligible =
      (application.status === "SUBMITTED" ||
        application.status === "APPROVED") &&
      application.allocation?.status === "ALLOCATED";
    if (!eligible) {
      return { regenerated: false, version: null };
    }

    const generationRun = await tx.admitCardGenerationRun.create({
      data: { totalJobs: 1, enqueueCompleted: true },
      select: { id: true },
    });
    const version = latestCard.version + 1;
    const card = await tx.admitCard.create({
      data: {
        applicationId: application.id,
        generationRunId: generationRun.id,
        version,
        isUrgent: true,
        verificationToken: randomBytes(32).toString("base64url"),
      },
      select: { id: true },
    });
    await tx.admitCardOutboxEvent.create({
      data: {
        id: randomUUID(),
        admitCardId: card.id,
        eventType: "URGENT_GENERATE",
        payload: {
          cardId: card.id,
          applicationId: application.id,
          generationRunId: generationRun.id,
          version,
          isUrgent: true,
        },
      },
    });

    return { regenerated: true, version };
  });

export const findApplicationAdmitCard = (
  applicationId: string,
  candidateId: string
) =>
  prisma.application.findFirst({
    where: { id: applicationId, candidateId },
    select: {
      id: true,
      applicationNumber: true,
      status: true,
      allocation: { select: { status: true } },
      admitCards: {
        orderBy: { version: "desc" },
        take: 1,
        select: {
          id: true,
          version: true,
          status: true,
          objectKey: true,
          outputSizeBytes: true,
          generatedAt: true,
          lastError: true,
        },
      },
    },
  });

export const findAdmitCardForCandidate = (
  applicationId: string,
  candidateId: string
) =>
  prisma.admitCard.findFirst({
    where: {
      applicationId,
      application: { candidateId },
    },
    orderBy: { version: "desc" },
    select: {
      id: true,
      version: true,
      status: true,
      verificationToken: true,
      objectKey: true,
      application: {
        select: {
          applicationNumber: true,
          status: true,
          allocation: { select: { status: true } },
        },
      },
    },
  });

export const findAdmitCardByVerificationToken = (verificationToken: string) =>
  prisma.admitCard.findUnique({
    where: { verificationToken },
    select: {
      id: true,
      version: true,
      status: true,
      application: {
        select: {
          status: true,
          allocation: { select: { status: true } },
        },
      },
    },
  });
