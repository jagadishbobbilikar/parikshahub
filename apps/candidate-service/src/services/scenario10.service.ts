import { randomUUID } from "node:crypto";
import { Prisma } from "../generated/prisma/client";
import { prisma } from "../config/database";
import type { PublishedResult } from "../../../../packages/shared/src/platform-events";

const QUESTION_COUNT = 150;

export class Scenario10ValidationError extends Error {}
export class Scenario10NotFoundError extends Error {}
export class Scenario10ConflictError extends Error {}

export interface AnswerKeyQuestionInput {
  questionNumber: number;
  acceptedAnswers: string[];
  isDropped: boolean;
}

export interface ShiftStatisticsInput {
  examSessionId: string;
  shiftMean: number;
  shiftStandardDeviation: number;
}

const requireNonEmptyString = (value: unknown, name: string): string => {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Scenario10ValidationError(`${name} is required`);
  }
  return value.trim();
};

const validateQuestions = (
  questions: AnswerKeyQuestionInput[]
): AnswerKeyQuestionInput[] => {
  if (!Array.isArray(questions) || questions.length !== QUESTION_COUNT) {
    throw new Scenario10ValidationError(
      `An answer key must define all ${QUESTION_COUNT} questions`
    );
  }

  const seen = new Set<number>();
  return questions.map((question) => {
    if (
      !Number.isInteger(question.questionNumber) ||
      question.questionNumber < 1 ||
      question.questionNumber > QUESTION_COUNT ||
      seen.has(question.questionNumber) ||
      typeof question.isDropped !== "boolean"
    ) {
      throw new Scenario10ValidationError(
        "Question numbers must be unique integers from 1 to 150"
      );
    }
    seen.add(question.questionNumber);

    if (!Array.isArray(question.acceptedAnswers)) {
      throw new Scenario10ValidationError(
        `Question ${question.questionNumber} requires acceptedAnswers`
      );
    }
    const acceptedAnswers = [
      ...new Set(
        question.acceptedAnswers.map((answer) =>
          typeof answer === "string" ? answer.trim().toUpperCase() : ""
        )
      ),
    ];
    if (
      acceptedAnswers.some((answer) => answer === "") ||
      (question.isDropped
        ? acceptedAnswers.length !== 0
        : acceptedAnswers.length === 0)
    ) {
      throw new Scenario10ValidationError(
        `Question ${question.questionNumber} has invalid accepted answers`
      );
    }
    return {
      questionNumber: question.questionNumber,
      acceptedAnswers,
      isDropped: question.isDropped,
    };
  });
};

const keyQuestionSignature = (question: {
  acceptedAnswers: string[];
  isDropped: boolean;
}): string =>
  `${question.isDropped ? "dropped" : "active"}:${[...question.acceptedAnswers]
    .map((answer) => answer.trim().toUpperCase())
    .sort()
    .join(",")}`;

export const createAnswerKeyVersion = async (input: {
  examSessionId: string;
  revisionReason: string;
  questions: AnswerKeyQuestionInput[];
}) => {
  const examSessionId = requireNonEmptyString(
    input.examSessionId,
    "examSessionId"
  );
  const revisionReason = requireNonEmptyString(
    input.revisionReason,
    "revisionReason"
  );
  const questions = validateQuestions(input.questions);

  return prisma.$transaction(async (tx) => {
    const sessions = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT "id" FROM "ExamSession" WHERE "id" = ${examSessionId} FOR UPDATE
    `;
    if (sessions.length === 0) {
      throw new Scenario10NotFoundError("Exam session was not found");
    }

    const parent = await tx.answerKeyVersion.findFirst({
      where: { examSessionId },
      orderBy: { versionNumber: "desc" },
      include: { questions: true },
    });
    const parentQuestions = new Map(
      (parent?.questions ?? []).map((question) => [
        question.questionNumber,
        keyQuestionSignature(question),
      ])
    );
    const changedQuestionNumbers = questions
      .filter(
        (question) =>
          parentQuestions.get(question.questionNumber) !==
          keyQuestionSignature(question)
      )
      .map(({ questionNumber }) => questionNumber);
    const revisionSummary = parent
      ? changedQuestionNumbers.length > 0
        ? `Changed questions ${changedQuestionNumbers.join(", ")}.`
        : "No question answers changed from the preceding key version."
      : "Initial answer key version.";

    const version = await tx.answerKeyVersion.create({
      data: {
        examSessionId,
        versionNumber: (parent?.versionNumber ?? 0) + 1,
        parentVersionId: parent?.id,
        revisionReason,
        revisionSummary,
        questions: {
          create: questions.map((question) => ({
            questionNumber: question.questionNumber,
            acceptedAnswers: question.acceptedAnswers,
            isDropped: question.isDropped,
          })),
        },
      },
      include: { questions: { orderBy: { questionNumber: "asc" } } },
    });
    return version;
  });
};

export const listAnswerKeyVersions = async (examSessionId: string) => {
  const sessionId = requireNonEmptyString(examSessionId, "examSessionId");
  return prisma.answerKeyVersion.findMany({
    where: { examSessionId: sessionId },
    orderBy: { versionNumber: "desc" },
    include: { questions: { orderBy: { questionNumber: "asc" } } },
  });
};

export const createNormalizationVersion = async (input: {
  overallMean: number;
  overallStandardDeviation: number;
  reason: string;
  shiftStatistics: ShiftStatisticsInput[];
}) => {
  const reason = requireNonEmptyString(input.reason, "reason");
  if (
    !Number.isFinite(input.overallMean) ||
    !Number.isFinite(input.overallStandardDeviation) ||
    Math.abs(input.overallMean) >= 100000 ||
    Number(input.overallStandardDeviation.toFixed(4)) <= 0 ||
    input.overallStandardDeviation >= 100000 ||
    !Array.isArray(input.shiftStatistics) ||
    input.shiftStatistics.length === 0
  ) {
    throw new Scenario10ValidationError(
      "Normalization requires finite overall statistics and at least one shift"
    );
  }

  const shiftIds = new Set<string>();
  const shiftStatistics = input.shiftStatistics.map((statistic) => {
    const examSessionId = requireNonEmptyString(
      statistic.examSessionId,
      "shiftStatistics.examSessionId"
    );
    if (
      shiftIds.has(examSessionId) ||
      !Number.isFinite(statistic.shiftMean) ||
      Math.abs(statistic.shiftMean) >= 100000 ||
      !Number.isFinite(statistic.shiftStandardDeviation) ||
      Number(statistic.shiftStandardDeviation.toFixed(4)) <= 0 ||
      statistic.shiftStandardDeviation >= 100000
    ) {
      throw new Scenario10ValidationError(
        "Shift statistics must be unique, finite, and have a positive deviation"
      );
    }
    shiftIds.add(examSessionId);
    return { ...statistic, examSessionId };
  });

  return prisma.$transaction(async (tx) => {
    //await tx.$queryRaw`SELECT pg_advisory_xact_lock(20261207, 10)`;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(20261207, 10)`;
    const sessions = await tx.examSession.findMany({
      where: { id: { in: shiftStatistics.map(({ examSessionId }) => examSessionId) } },
      select: { id: true },
    });
    if (sessions.length !== shiftStatistics.length) {
      throw new Scenario10NotFoundError(
        "A normalization shift references an unknown exam session"
      );
    }
    const latest = await tx.normalizationVersion.findFirst({
      orderBy: { versionNumber: "desc" },
      select: { versionNumber: true },
    });
    return tx.normalizationVersion.create({
      data: {
        versionNumber: (latest?.versionNumber ?? 0) + 1,
        overallMean: input.overallMean.toFixed(4),
        overallStandardDeviation: input.overallStandardDeviation.toFixed(4),
        reason,
        shiftStatistics: {
          create: shiftStatistics.map((statistic) => ({
            examSessionId: statistic.examSessionId,
            shiftMean: statistic.shiftMean.toFixed(4),
            shiftStandardDeviation: statistic.shiftStandardDeviation.toFixed(4),
          })),
        },
      },
      include: { shiftStatistics: true },
    });
  });
};

export const getNormalizationVersion = async (id: string) => {
  const versionId = requireNonEmptyString(id, "normalizationVersionId");
  const version = await prisma.normalizationVersion.findUnique({
    where: { id: versionId },
    include: { shiftStatistics: true },
  });
  if (!version) {
    throw new Scenario10NotFoundError("Normalization version was not found");
  }
  return version;
};

const getExistingScoringRun = (
  examSessionId: string,
  answerKeyVersionId: string,
  normalizationVersionId: string
) =>
  prisma.scoringRun.findUnique({
    where: {
      examSessionId_answerKeyVersionId_normalizationVersionId: {
        examSessionId,
        answerKeyVersionId,
        normalizationVersionId,
      },
    },
  });

export const createScoringRun = async (input: {
  examSessionId: string;
  answerKeyVersionId: string;
  normalizationVersionId: string;
  reason: string;
}) => {
  const examSessionId = requireNonEmptyString(
    input.examSessionId,
    "examSessionId"
  );
  const answerKeyVersionId = requireNonEmptyString(
    input.answerKeyVersionId,
    "answerKeyVersionId"
  );
  const normalizationVersionId = requireNonEmptyString(
    input.normalizationVersionId,
    "normalizationVersionId"
  );
  const reason = requireNonEmptyString(input.reason, "reason");
  const existing = await getExistingScoringRun(
    examSessionId,
    answerKeyVersionId,
    normalizationVersionId
  );
  if (existing) {
    return existing;
  }

  try {
    return await prisma.$transaction(async (tx) => {
      const keyVersion = await tx.answerKeyVersion.findUnique({
        where: { id: answerKeyVersionId },
        select: { id: true, examSessionId: true },
      });
      if (!keyVersion || keyVersion.examSessionId !== examSessionId) {
        throw new Scenario10ValidationError(
          "Answer key version does not belong to the requested exam session"
        );
      }

      const normalizationVersion =
        await tx.normalizationVersion.findUnique({
          where: { id: normalizationVersionId },
          select: {
            id: true,
            shiftStatistics: {
              where: { examSessionId },
              select: { shiftStandardDeviation: true },
            },
          },
        });
      if (
        !normalizationVersion ||
        normalizationVersion.shiftStatistics.length !== 1
      ) {
        throw new Scenario10ValidationError(
          "Normalization version has no statistics for the requested exam session"
        );
      }

      const lockedSessions = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT "id" FROM "ExamSession" WHERE "id" = ${examSessionId} FOR UPDATE
      `;
      if (lockedSessions.length === 0) {
        throw new Scenario10NotFoundError("Exam session was not found");
      }

      const [incompleteBatchCount, pendingSheetCount] = await Promise.all([
        tx.uploadBatch.count({
          where: { examSessionId, status: "UPLOADING" },
        }),
        tx.answerSheet.count({
          where: { examSessionId, uploadStatus: "PENDING" },
        }),
      ]);
      if (incompleteBatchCount > 0 || pendingSheetCount > 0) {
        throw new Scenario10ConflictError(
          "Scoring cannot start while answer-sheet uploads are incomplete"
        );
      }

      const sheets = await tx.answerSheet.findMany({
        where: {
          examSessionId,
          uploadStatus: "UPLOADED",
        },
        select: {
          id: true,
          logicalSheetId: true,
          traceId: true,
          imageSha256: true,
          objectKey: true,
          uploadedAt: true,
          answers: true,
          candidateId: true,
        },
        orderBy: { id: "asc" },
      });
      const eligibleSheets = sheets.filter(
        (sheet) =>
          sheet.answers !== null &&
          sheet.imageSha256 !== null &&
          sheet.objectKey !== null &&
          sheet.uploadedAt !== null &&
          sheet.candidateId !== null
      );
      const skippedSheets = sheets.length - eligibleSheets.length;

      if (eligibleSheets.length > 0) {
        await tx.$queryRaw(
          Prisma.sql`SELECT "id" FROM "AnswerSheet" WHERE "id" IN (${Prisma.join(
            eligibleSheets.map(({ id }) => id)
          )}) ORDER BY "id" FOR UPDATE`
        );
      }

      const priorJobs =
        eligibleSheets.length === 0
          ? []
          : await tx.scoringJob.findMany({
              where: {
                answerSheetId: {
                  in: eligibleSheets.map(({ id }) => id),
                },
              },
              select: { answerSheetId: true, revision: true },
            });
      const latestRevisionBySheet = new Map<string, number>();
      for (const job of priorJobs) {
        latestRevisionBySheet.set(
          job.answerSheetId,
          Math.max(
            latestRevisionBySheet.get(job.answerSheetId) ?? 0,
            job.revision
          )
        );
      }
      const priorOutboxEvents =
        eligibleSheets.length === 0
          ? []
          : await tx.answerSheetOutboxEvent.findMany({
              where: {
                answerSheetId: { in: eligibleSheets.map(({ id }) => id) },
                eventType: "SCORING_REQUESTED",
              },
              select: { answerSheetId: true, revision: true },
            });
      const latestOutboxRevisionBySheet = new Map<string, number>();
      for (const event of priorOutboxEvents) {
        latestOutboxRevisionBySheet.set(
          event.answerSheetId,
          Math.max(
            latestOutboxRevisionBySheet.get(event.answerSheetId) ?? 0,
            event.revision
          )
        );
      }

      const run = await tx.scoringRun.create({
        data: {
          examSessionId,
          answerKeyVersionId,
          normalizationVersionId,
          reason,
          totalJobs: eligibleSheets.length,
          skippedSheets,
          status: eligibleSheets.length === 0 ? "COMPLETED" : "QUEUED",
        },
      });
      if (eligibleSheets.length === 0) {
        return run;
      }

      const jobs = eligibleSheets.map((sheet) => ({
        id: randomUUID(),
        answerSheetId: sheet.id,
        revision: (latestRevisionBySheet.get(sheet.id) ?? 0) + 1,
        sourceImageSha256: sheet.imageSha256!,
        answerKeyVersionId,
        normalizationVersionId,
        scoringRunId: run.id,
        status: "QUEUED" as const,
        updatedAt: new Date(),
      }));
      await tx.scoringJob.createMany({ data: jobs });
      const sheetsById = new Map(
        eligibleSheets.map((sheet) => [sheet.id, sheet])
      );
      await tx.answerSheetOutboxEvent.createMany({
        data: jobs.map((job) => {
          const sheet = sheetsById.get(job.answerSheetId)!;
          return {
            answerSheetId: sheet.id,
            eventType: "SCORING_REQUESTED",
            revision: (latestOutboxRevisionBySheet.get(sheet.id) ?? 0) + 1,
            payload: {
              schemaVersion: 1,
              eventType: "SCORING_REQUESTED",
              eventId: randomUUID(),
              answerSheetId: sheet.id,
              logicalSheetId: sheet.logicalSheetId,
              examSessionId,
              traceId: sheet.traceId,
              imageSha256: sheet.imageSha256,
              objectKey: sheet.objectKey,
              uploadedAt: sheet.uploadedAt!.toISOString(),
              scoringJobId: job.id,
              scoringJobRevision: job.revision,
              scoringRunId: run.id,
              answerKeyVersionId,
              normalizationVersionId,
            },
          };
        }),
      });
      return run;
    });
  } catch (error) {
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2002"
    ) {
      const racedRun = await getExistingScoringRun(
        examSessionId,
        answerKeyVersionId,
        normalizationVersionId
      );
      if (racedRun) {
        return racedRun;
      }
    }
    throw error;
  }
};

export const getScoringRunProgress = async (id: string) => {
  const runId = requireNonEmptyString(id, "scoringRunId");
  const [run, queuedJobs, processingJobs] = await Promise.all([
    prisma.scoringRun.findUnique({ where: { id: runId } }),
    prisma.scoringJob.count({ where: { scoringRunId: runId, status: "QUEUED" } }),
    prisma.scoringJob.count({
      where: { scoringRunId: runId, status: "PROCESSING" },
    }),
  ]);
  if (!run) {
    throw new Scenario10NotFoundError("Scoring run was not found");
  }
  return {
    id: run.id,
    examSessionId: run.examSessionId,
    answerKeyVersionId: run.answerKeyVersionId,
    normalizationVersionId: run.normalizationVersionId,
    reason: run.reason,
    status: run.status,
    totalJobs: run.totalJobs,
    skippedSheets: run.skippedSheets,
    completedJobs: run.completedJobs,
    failedJobs: run.failedJobs,
    publishedAt: run.publishedAt,
    createdAt: run.createdAt,
    queuedJobs,
    processingJobs,
  };
};

export const publishScoringRun = async (id: string) => {
  const runId = requireNonEmptyString(id, "scoringRunId");
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(20261207, 10)`;
    const run = await tx.scoringRun.findUnique({ where: { id: runId } });
    if (!run) {
      throw new Scenario10NotFoundError("Scoring run was not found");
    }
    if (run.publishedAt) {
      return run;
    }
    await tx.$queryRaw`
      SELECT "id" FROM "ExamSession" WHERE "id" = ${run.examSessionId} FOR UPDATE
    `;
    if (
      run.status !== "COMPLETED" ||
      run.failedJobs > 0 ||
      run.skippedSheets > 0
    ) {
      throw new Scenario10ConflictError(
        "A scoring run can be published only after every uploaded sheet has been scored successfully"
      );
    }
    const [
      latestKeyVersion,
      latestNormalizationVersion,
      incompleteBatchCount,
      pendingSheetCount,
      uploadedSheetCount,
    ] = await Promise.all([
      tx.answerKeyVersion.findFirst({
        where: { examSessionId: run.examSessionId },
        orderBy: { versionNumber: "desc" },
        select: { id: true },
      }),
      tx.normalizationVersion.findFirst({
        where: {
          shiftStatistics: { some: { examSessionId: run.examSessionId } },
        },
        orderBy: { versionNumber: "desc" },
        select: { id: true },
      }),
      tx.uploadBatch.count({
        where: { examSessionId: run.examSessionId, status: "UPLOADING" },
      }),
      tx.answerSheet.count({
        where: {
          examSessionId: run.examSessionId,
          uploadStatus: "PENDING",
        },
      }),
      tx.answerSheet.count({
        where: {
          examSessionId: run.examSessionId,
          uploadStatus: "UPLOADED",
        },
      }),
    ]);
    if (
      latestKeyVersion?.id !== run.answerKeyVersionId ||
      latestNormalizationVersion?.id !== run.normalizationVersionId ||
      incompleteBatchCount > 0 ||
      pendingSheetCount > 0 ||
      uploadedSheetCount !== run.totalJobs + run.skippedSheets
    ) {
      throw new Scenario10ConflictError(
        "Only the latest versions and a complete, unchanged set of uploaded sheets can be published"
      );
    }
    const revisions = await tx.scoringResultRevision.findMany({
      where: { scoringJob: { scoringRunId: run.id } },
    });
    if (revisions.length !== run.totalJobs) {
      throw new Scenario10ConflictError("The scoring run has missing result revisions");
    }
    const publishedAt = new Date();
    if (revisions.length > 0) {
      await tx.answerSheetOutboxEvent.createMany({
        data: revisions.map(result => ({
          answerSheetId: result.answerSheetId,
          revision: result.revision,
          eventType: "RESULT_PUBLISHED",
          payload: {
            schemaVersion: 1,
            eventType: "RESULT_PUBLISHED",
            eventId: result.id,
            examSessionId: run.examSessionId,
            scoringRunId: run.id,
            answerSheetId: result.answerSheetId,
            candidateId: result.candidateId,
            revision: result.revision,
            rawMarks: result.rawMarks.toFixed(2),
            normalizedMarks: result.normalizedMarks.toFixed(2),
            answerKeyVersionId: result.answerKeyVersionId,
            normalizationVersionId: result.normalizationVersionId,
            reason: result.reason,
            publishedAt: publishedAt.toISOString(),
          } satisfies PublishedResult,
        })),
      });
    }
    return tx.scoringRun.update({
      where: { id: run.id },
      data: { publishedAt },
    });
  });
};

export const getCandidateResultHistory = async (candidateId: string) =>
  prisma.scoringResultRevision.findMany({
    where: {
      candidateId,
      scoringJob: { scoringRun: { is: { publishedAt: { not: null } } } },
    },
    orderBy: [{ answerSheetId: "asc" }, { revision: "desc" }],
    select: {
      id: true,
      revision: true,
      rawMarks: true,
      normalizedMarks: true,
      wrongAnswerCount: true,
      blankAnswerCount: true,
      sourceImageSha256: true,
      reason: true,
      createdAt: true,
      answerSheet: { select: { logicalSheetId: true } },
      answerKeyVersion: { select: { versionNumber: true } },
      normalizationVersion: { select: { versionNumber: true } },
    },
  });
