import type { Request, Response } from "express";
import {
  AdmitCardNotFoundError,
  AdmitCardNotReadyError,
  downloadCandidateAdmitCard,
  getCandidateAdmitCardStatus,
  verifyAdmitCard,
} from "../services/admit-card.service";

const getParameter = (value: string | string[] | undefined): string | null =>
  typeof value === "string" && value.trim() ? value : null;

export const admitCardStatusController = async (
  request: Request,
  response: Response
) => {
  const applicationId = getParameter(request.params.applicationId);
  if (!applicationId || !request.candidateId) {
    return response.status(400).json({
      success: false,
      message: "Valid applicationId is required",
    });
  }

  try {
    const data = await getCandidateAdmitCardStatus(
      applicationId,
      request.candidateId
    );
    return response.status(200).json({ success: true, data });
  } catch (error) {
    if (error instanceof AdmitCardNotFoundError) {
      return response.status(404).json({
        success: false,
        message: error.message,
      });
    }

    console.error("Admit-card status lookup failed:", error);
    return response.status(500).json({
      success: false,
      message: "Admit-card status lookup failed",
    });
  }
};

export const admitCardDownloadController = async (
  request: Request,
  response: Response
) => {
  const applicationId = getParameter(request.params.applicationId);
  if (!applicationId || !request.candidateId) {
    return response.status(400).json({
      success: false,
      message: "Valid applicationId is required",
    });
  }

  try {
    const result = await downloadCandidateAdmitCard(
      applicationId,
      request.candidateId
    );
    response.setHeader("Content-Type", "application/pdf");
    response.setHeader(
      "Content-Disposition",
      `attachment; filename="${result.fileName}"`
    );
    response.setHeader("Content-Length", result.bytes.byteLength);
    return response.status(200).send(result.bytes);
  } catch (error) {
    if (error instanceof AdmitCardNotFoundError) {
      return response.status(404).json({
        success: false,
        message: error.message,
      });
    }
    if (error instanceof AdmitCardNotReadyError) {
      const statusCode = error.status === "INVALIDATED" ? 410 : 409;
      return response.status(statusCode).json({
        success: false,
        message: "Admit card is not available for download",
        status: error.status,
      });
    }

    console.error("Admit-card download failed:", error);
    return response.status(503).json({
      success: false,
      message: "Admit-card storage is temporarily unavailable",
    });
  }
};

export const admitCardVerificationController = async (
  request: Request,
  response: Response
) => {
  const verificationToken = getParameter(request.params.token);
  if (!verificationToken) {
    return response.status(400).json({
      success: false,
      message: "Valid verification token is required",
    });
  }

  try {
    const data = await verifyAdmitCard(verificationToken);
    return response.status(200).json({ success: true, data });
  } catch (error) {
    console.error("Admit-card verification failed:", error);
    return response.status(500).json({
      success: false,
      message: "Admit-card verification failed",
    });
  }
};
