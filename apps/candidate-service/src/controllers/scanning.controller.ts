import type { Request, Response } from "express";
import {
  ScanningBatchConflictError,
  ScanningBatchNotFoundError,
  ScanningSheetConflictError,
} from "../repositories/scanning.repository";
import {
  ScanningInputError,
  createScanningBatch,
  getScanningBatchStatus,
  uploadAnswerSheet,
  validateScanningBatchRequest,
} from "../services/scanning.service";

const getParameter = (value: string | string[] | undefined): string | null =>
  typeof value === "string" && value.trim() ? value.trim() : null;

const getHubId = (request: Request): string | null =>
  request.scanningHubId ?? null;

const respondWithScanningError = (
  response: Response,
  error: unknown,
  operation: string
) => {
  if (error instanceof ScanningInputError) {
    return response.status(400).json({
      success: false,
      message: error.message,
    });
  }
  if (error instanceof ScanningBatchConflictError) {
    return response.status(409).json({
      success: false,
      message: error.message,
    });
  }
  if (error instanceof ScanningSheetConflictError) {
    return response.status(409).json({
      success: false,
      message: error.message,
    });
  }
  if (error instanceof ScanningBatchNotFoundError) {
    return response.status(404).json({
      success: false,
      message: error.message,
    });
  }

  console.error(`${operation} failed:`, error);
  return response.status(503).json({
    success: false,
    message: `${operation} is temporarily unavailable`,
  });
};

export const createScanningBatchController = async (
  request: Request,
  response: Response
) => {
  const hubId = getHubId(request);
  if (!hubId) {
    return response.status(401).json({
      success: false,
      message: "Scanning-hub authentication is required",
    });
  }

  try {
    const input = validateScanningBatchRequest(request.body);
    const result = await createScanningBatch(hubId, input);
    const status = await getScanningBatchStatus(hubId, result.submissionId);
    return response
      .status(result.duplicateSubmission ? 200 : 201)
      .json({ success: true, data: { ...result, ...status } });
  } catch (error) {
    return respondWithScanningError(response, error, "Scanning batch creation");
  }
};

export const scanningBatchStatusController = async (
  request: Request,
  response: Response
) => {
  const hubId = getHubId(request);
  const submissionId = getParameter(request.params.submissionId);
  if (!hubId || !submissionId) {
    return response.status(400).json({
      success: false,
      message: "A valid submissionId is required",
    });
  }

  try {
    const data = await getScanningBatchStatus(hubId, submissionId);
    return response.status(200).json({ success: true, data });
  } catch (error) {
    return respondWithScanningError(response, error, "Scanning batch lookup");
  }
};

export const uploadAnswerSheetController = async (
  request: Request,
  response: Response
) => {
  const hubId = getHubId(request);
  const submissionId = getParameter(request.params.submissionId);
  const logicalSheetId = getParameter(request.params.logicalSheetId);
  if (!hubId || !submissionId || !logicalSheetId) {
    return response.status(400).json({
      success: false,
      message: "A valid submissionId and logicalSheetId are required",
    });
  }

  const digest = request.header("x-content-sha256") ?? "";
  const contentType = request.header("content-type") ?? "";
  const contentLength = Number(request.header("content-length"));

  try {
    const result = await uploadAnswerSheet({
      hubId,
      submissionId,
      logicalSheetId,
      expectedSha256: digest,
      contentType,
      contentLength,
      body: request,
    });
    const progress = await getScanningBatchStatus(hubId, submissionId);
    return response.status(result.duplicate ? 200 : 201).json({
      success: true,
      data: {
        ...result,
        uploadCompletedAt: progress.uploadCompletedAt,
        uploadedSheetCount: progress.uploadedSheetCount,
        expectedSheetCount: progress.expectedSheetCount,
        queuedScoringJobCount: progress.queuedScoringJobCount,
      },
    });
  } catch (error) {
    return respondWithScanningError(response, error, "Answer-sheet upload");
  }
};
