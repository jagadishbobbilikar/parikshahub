import { Prisma } from "../../../apps/candidate-service/src/generated/prisma/client";
import { prisma } from "../../../apps/candidate-service/src/config/database";
import {
  InvalidScoringRequestError,
  type ScoringRequestedMessage,
} from "./processor";
import {
  calculateRawMarks,
  normalizeMarks,
  type CandidateAnswers,
} from "./marking";

const readCandidateAnswers = (
  value: Prisma.JsonValue | null
): CandidateAnswers => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new InvalidScoringRequestError(
      "Uploaded answer sheet has no structured candidate answers"
    );
  }

  const answers: CandidateAnswers = {};
  for (const [questionNumber, answer] of Object.entries(value)) {
    const parsedQuestionNumber = Number(questionNumber);
    if (
      !Number.isInteger(parsedQuestionNumber) ||
      parsedQuestionNumber < 1 ||
      parsedQuestionNumber > 150
    ) {
      throw new InvalidScoringRequestError(
        `Candidate answer ${questionNumber} has an invalid question number`
      );
    }
    if (answer !== null && typeof answer !== "string") {
      throw new InvalidScoringRequestError(
        `Candidate answer ${questionNumber} must be a string or blank`
      );
    }
    answers[questionNumber] = answer;
  }
  return answers;
};

const updateRunProgress = async (
  tx: Prisma.TransactionClient,
  scoringRunId: string,
  outcome: "completed" | "failed"
): Promise<void> => {
  const run = await tx.scoringRun.update({
    where: { id: scoringRunId },
    data: {
      ...(outcome === "completed"
        ? { completedJobs: { increment: 1 } }
        : { failedJobs: { increment: 1 } }),
      status: "RUNNING",
    },
    select: {
      totalJobs: true,
      completedJobs: true,
      failedJobs: true,
    },
  });
  if (run.completedJobs + run.failedJobs >= run.totalJobs) {
    await tx.scoringRun.update({
      where: { id: scoringRunId },
      data: {
        status: run.failedJobs > 0 ? "COMPLETED_WITH_ERRORS" : "COMPLETED",
      },
    });
  }
};

export const scoreVersionedJobIdempotently = async (
  message: ScoringRequestedMessage
): Promise<"scored" | "already-complete"> => {
  if (
    !message.scoringJobId ||
    !message.scoringJobRevision ||
    !message.scoringRunId ||
    !message.answerKeyVersionId ||
    !message.normalizationVersionId
  ) {
    throw new InvalidScoringRequestError(
      "Versioned scoring job metadata is required"
    );
  }

  return prisma.$transaction(async (tx) => {
    const job = await tx.scoringJob.findUnique({
      where: {
        answerSheetId_revision: {
          answerSheetId: message.answerSheetId,
          revision: message.scoringJobRevision!,
        },
      },
      include: {
        answerSheet: true,
        answerKeyVersion: { include: { questions: true } },
        normalizationVersion: {
          include: {
            shiftStatistics: {
              where: { examSessionId: message.examSessionId },
            },
          },
        },
        scoringRun: true,
      },
    });
    if (
      !job ||
      job.id !== message.scoringJobId ||
      job.scoringRunId !== message.scoringRunId ||
      job.answerKeyVersionId !== message.answerKeyVersionId ||
      job.normalizationVersionId !== message.normalizationVersionId ||
      job.sourceImageSha256 !== message.imageSha256 ||
      job.answerSheet.examSessionId !== message.examSessionId ||
      job.answerSheet.logicalSheetId !== message.logicalSheetId ||
      job.answerSheet.traceId !== message.traceId ||
      job.answerSheet.imageSha256 !== message.imageSha256 ||
      job.answerSheet.objectKey !== message.objectKey ||
      job.answerSheet.uploadStatus !== "UPLOADED" ||
      !job.answerSheet.candidateId ||
      !job.answerKeyVersion ||
      job.answerKeyVersion.examSessionId !== message.examSessionId ||
      !job.normalizationVersion ||
      !job.scoringRun ||
      job.scoringRun.examSessionId !== message.examSessionId ||
      job.scoringRun.answerKeyVersionId !== message.answerKeyVersionId ||
      job.scoringRun.normalizationVersionId !== message.normalizationVersionId
    ) {
      throw new InvalidScoringRequestError(
        "Versioned scoring request does not match persisted sheet and version provenance"
      );
    }
    if (job.status === "COMPLETED") {
      return "already-complete";
    }
    if (job.status === "FAILED") {
      return "already-complete";
    }

    const claimed = await tx.scoringJob.updateMany({
      where: { id: job.id, status: "QUEUED" },
      data: { status: "PROCESSING" },
    });
    if (claimed.count !== 1) {
      const current = await tx.scoringJob.findUniqueOrThrow({
        where: { id: job.id },
        select: { status: true },
      });
      if (current.status === "COMPLETED" || current.status === "FAILED") {
        return "already-complete";
      }
      throw new Error(`Scoring job ${job.id} is already being processed`);
    }

    const earlierRunJob = await tx.scoringJob.findFirst({
      where: {
        answerSheetId: job.answerSheetId,
        revision: { lt: job.revision },
        scoringRunId: { not: null },
        status: { in: ["QUEUED", "PROCESSING"] },
      },
      select: { id: true },
    });
    if (earlierRunJob) {
      throw new Error(
        `Scoring job ${earlierRunJob.id} must finish before revision ${job.revision}`
      );
    }

    const shiftStatistics =
      job.normalizationVersion.shiftStatistics.find(
        ({ examSessionId }) => examSessionId === message.examSessionId
      );
    if (!shiftStatistics) {
      throw new InvalidScoringRequestError(
        "Normalization version has no statistics for this exam shift"
      );
    }
    if (job.answerKeyVersion.questions.length !== 150) {
      throw new InvalidScoringRequestError(
        "Published answer key must contain all 150 questions"
      );
    }

    let rawResult: ReturnType<typeof calculateRawMarks>;
    let normalizedMarks: number;
    try {
      rawResult = calculateRawMarks(
        readCandidateAnswers(job.answerSheet.answers),
        job.answerKeyVersion.questions
      );
      normalizedMarks = normalizeMarks(
        rawResult.rawMarks,
        Number(shiftStatistics.shiftMean),
        Number(shiftStatistics.shiftStandardDeviation),
        Number(job.normalizationVersion.overallMean),
        Number(job.normalizationVersion.overallStandardDeviation)
      );
    } catch (error) {
      if (error instanceof InvalidScoringRequestError) {
        throw error;
      }
      throw new InvalidScoringRequestError(
        error instanceof Error ? error.message : "Scoring input is invalid"
      );
    }

    const latest = await tx.scoringResultRevision.findFirst({
      where: { answerSheetId: job.answerSheetId },
      orderBy: { revision: "desc" },
      select: { revision: true },
    });
    const previous = await tx.scoringResultRevision.findFirst({
      where: {
        answerSheetId: job.answerSheetId,
        scoringJob: { scoringRun: { is: { publishedAt: { not: null } } } },
      },
      orderBy: { revision: "desc" },
      select: {
        revision: true,
        rawMarks: true,
        normalizedMarks: true,
      },
    });
    const revision = (latest?.revision ?? 0) + 1;
    const reason = previous
      ? `${job.scoringRun.reason} ${job.answerKeyVersion.revisionSummary} Normalization: ${job.normalizationVersion.reason}. Previous result revision ${previous.revision} was preserved. Raw marks changed from ${previous.rawMarks.toFixed(2)} to ${rawResult.rawMarks.toFixed(2)}; normalized marks changed from ${previous.normalizedMarks.toFixed(2)} to ${normalizedMarks.toFixed(2)}.`
      : `${job.scoringRun.reason} ${job.answerKeyVersion.revisionSummary} Normalization: ${job.normalizationVersion.reason}. Initial result scored with answer-key version ${job.answerKeyVersion.versionNumber} and normalization version ${job.normalizationVersion.versionNumber}.`;

    await tx.scoringResultRevision.create({
      data: {
        answerSheetId: job.answerSheetId,
        candidateId: job.answerSheet.candidateId,
        scoringJobId: job.id,
        revision,
        sourceImageSha256: job.sourceImageSha256,
        answerKeyVersionId: job.answerKeyVersionId,
        normalizationVersionId: job.normalizationVersionId,
        rawMarks: rawResult.rawMarks.toFixed(2),
        normalizedMarks: normalizedMarks.toFixed(2),
        wrongAnswerCount: rawResult.wrongAnswerCount,
        blankAnswerCount: rawResult.blankAnswerCount,
        reason,
      },
    });
    await tx.scoringJob.update({
      where: { id: job.id },
      data: {
        status: "COMPLETED",
        rawMarks: rawResult.rawMarks.toFixed(2),
        normalizedMarks: normalizedMarks.toFixed(2),
        wrongAnswerCount: rawResult.wrongAnswerCount,
        blankAnswerCount: rawResult.blankAnswerCount,
        completedAt: new Date(),
      },
    });
    await updateRunProgress(tx, job.scoringRunId, "completed");
    return "scored";
  });
};

export const markVersionedJobFailedIdempotently = async (
  message: ScoringRequestedMessage,
  error: unknown
): Promise<void> => {
  if (!message.scoringJobId || !message.scoringRunId) {
    return;
  }
  const detail =
    error instanceof Error ? error.message.slice(0, 1000) : "Unknown scoring error";

  await prisma.$transaction(async (tx) => {
    const updated = await tx.scoringJob.updateMany({
      where: {
        id: message.scoringJobId,
        scoringRunId: message.scoringRunId,
        status: { in: ["QUEUED", "PROCESSING"] },
      },
      data: { status: "FAILED" },
    });
    if (updated.count === 1) {
      await updateRunProgress(tx, message.scoringRunId!, "failed");
      console.error(`Scoring job ${message.scoringJobId} failed permanently: ${detail}`);
    }
  });
};
