import type { Request, Response } from "express";
import {
  createAnswerKeyVersion,
  createNormalizationVersion,
  createScoringRun,
  getCandidateResultHistory,
  getNormalizationVersion,
  getScoringRunProgress,
  listAnswerKeyVersions,
  publishScoringRun,
  Scenario10ConflictError,
  Scenario10NotFoundError,
  Scenario10ValidationError,
  type AnswerKeyQuestionInput,
  type ShiftStatisticsInput,
} from "../services/scenario10.service";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const getParameter = (value: unknown): string | null =>
  typeof value === "string" && value.trim() ? value.trim() : null;

const parseAnswerKeyQuestions = (value: unknown): AnswerKeyQuestionInput[] => {
  if (!Array.isArray(value) || !value.every(isRecord)) {
    throw new Scenario10ValidationError("questions must be an array");
  }
  return value.map((question) => {
    if (
      typeof question.questionNumber !== "number" ||
      !Array.isArray(question.acceptedAnswers) ||
      !question.acceptedAnswers.every(
        (answer): answer is string => typeof answer === "string"
      ) ||
      typeof question.isDropped !== "boolean"
    ) {
      throw new Scenario10ValidationError(
        "Each question requires a numeric number, acceptedAnswers array, and isDropped flag"
      );
    }
    return {
      questionNumber: question.questionNumber,
      acceptedAnswers: question.acceptedAnswers,
      isDropped: question.isDropped,
    };
  });
};

const parseShiftStatistics = (value: unknown): ShiftStatisticsInput[] => {
  if (!Array.isArray(value) || !value.every(isRecord)) {
    throw new Scenario10ValidationError("shiftStatistics must be an array");
  }
  return value.map((statistic) => {
    if (
      typeof statistic.examSessionId !== "string" ||
      typeof statistic.shiftMean !== "number" ||
      typeof statistic.shiftStandardDeviation !== "number"
    ) {
      throw new Scenario10ValidationError(
        "Each shift statistic requires an examSessionId, shiftMean, and shiftStandardDeviation"
      );
    }
    return {
      examSessionId: statistic.examSessionId,
      shiftMean: statistic.shiftMean,
      shiftStandardDeviation: statistic.shiftStandardDeviation,
    };
  });
};

const requireString = (value: unknown, name: string): string => {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Scenario10ValidationError(`${name} is required`);
  }
  return value;
};

const requireNumber = (value: unknown, name: string): number => {
  if (typeof value !== "number") {
    throw new Scenario10ValidationError(`${name} must be a number`);
  }
  return value;
};

const handleError = (
  response: Response,
  error: unknown,
  operation: string
) => {
  if (error instanceof Scenario10ValidationError) {
    return response.status(400).json({
      success: false,
      message: error.message,
    });
  }
  if (error instanceof Scenario10NotFoundError) {
    return response.status(404).json({
      success: false,
      message: error.message,
    });
  }
  if (error instanceof Scenario10ConflictError) {
    return response.status(409).json({
      success: false,
      message: error.message,
    });
  }
  console.error(`${operation} failed:`, error);
  return response.status(500).json({
    success: false,
    message: `${operation} failed`,
  });
};

export const createAnswerKeyVersionController = async (
  request: Request,
  response: Response
) => {
  try {
    if (!isRecord(request.body)) {
      throw new Scenario10ValidationError("A JSON request body is required");
    }
    const data = await createAnswerKeyVersion({
      examSessionId: requireString(request.body.examSessionId, "examSessionId"),
      revisionReason: requireString(
        request.body.revisionReason,
        "revisionReason"
      ),
      questions: parseAnswerKeyQuestions(request.body.questions),
    });
    return response.status(201).json({ success: true, data });
  } catch (error) {
    return handleError(response, error, "Answer-key version creation");
  }
};

export const listAnswerKeyVersionsController = async (
  request: Request,
  response: Response
) => {
  try {
    const examSessionId = getParameter(request.query.examSessionId);
    if (!examSessionId) {
      throw new Scenario10ValidationError("examSessionId is required");
    }
    const data = await listAnswerKeyVersions(examSessionId);
    return response.status(200).json({ success: true, data });
  } catch (error) {
    return handleError(response, error, "Answer-key version lookup");
  }
};

export const createNormalizationVersionController = async (
  request: Request,
  response: Response
) => {
  try {
    if (!isRecord(request.body)) {
      throw new Scenario10ValidationError("A JSON request body is required");
    }
    const data = await createNormalizationVersion({
      overallMean: requireNumber(request.body.overallMean, "overallMean"),
      overallStandardDeviation: requireNumber(
        request.body.overallStandardDeviation,
        "overallStandardDeviation"
      ),
      reason: requireString(request.body.reason, "reason"),
      shiftStatistics: parseShiftStatistics(request.body.shiftStatistics),
    });
    return response.status(201).json({ success: true, data });
  } catch (error) {
    return handleError(response, error, "Normalization version creation");
  }
};

export const getNormalizationVersionController = async (
  request: Request,
  response: Response
) => {
  try {
    const id = getParameter(request.params.normalizationVersionId);
    if (!id) {
      throw new Scenario10ValidationError(
        "normalizationVersionId is required"
      );
    }
    const data = await getNormalizationVersion(id);
    return response.status(200).json({ success: true, data });
  } catch (error) {
    return handleError(response, error, "Normalization version lookup");
  }
};

export const createScoringRunController = async (
  request: Request,
  response: Response
) => {
  try {
    if (!isRecord(request.body)) {
      throw new Scenario10ValidationError("A JSON request body is required");
    }
    const data = await createScoringRun({
      examSessionId: requireString(request.body.examSessionId, "examSessionId"),
      answerKeyVersionId: requireString(
        request.body.answerKeyVersionId,
        "answerKeyVersionId"
      ),
      normalizationVersionId: requireString(
        request.body.normalizationVersionId,
        "normalizationVersionId"
      ),
      reason: requireString(request.body.reason, "reason"),
    });
    return response.status(202).json({ success: true, data });
  } catch (error) {
    return handleError(response, error, "Scoring-run creation");
  }
};

export const getScoringRunProgressController = async (
  request: Request,
  response: Response
) => {
  try {
    const runId = getParameter(request.params.runId);
    if (!runId) {
      throw new Scenario10ValidationError("runId is required");
    }
    const data = await getScoringRunProgress(runId);
    return response.status(200).json({ success: true, data });
  } catch (error) {
    return handleError(response, error, "Scoring progress lookup");
  }
};

export const publishScoringRunController = async (
  request: Request,
  response: Response
) => {
  try {
    const runId = getParameter(request.params.runId);
    if (!runId) {
      throw new Scenario10ValidationError("runId is required");
    }
    const data = await publishScoringRun(runId);
    return response.status(200).json({ success: true, data });
  } catch (error) {
    return handleError(response, error, "Scoring-result publication");
  }
};

export const candidateResultHistoryController = async (
  request: Request,
  response: Response
) => {
  if (!request.candidateId) {
    return response.status(401).json({
      success: false,
      message: "Candidate access token is required",
    });
  }
  try {
    const data = await getCandidateResultHistory(request.candidateId);
    return response.status(200).json({ success: true, data });
  } catch (error) {
    return handleError(response, error, "Candidate result-history lookup");
  }
};
