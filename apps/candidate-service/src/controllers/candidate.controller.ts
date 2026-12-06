
import { Request, Response } from "express";
import {
  registerCandidate,
  updateCandidatePhoto,
} from "../services/candidate.service";
import { InvalidCandidatePhotoError } from "../services/candidate-photo-validation";

export const registerCandidateController = async (
  req: Request,
  res: Response
) => {
  try {
    const result = await registerCandidate(req.body);

    return res.status(201).json({
      success: true,
      message: "Candidate registered successfully",
      data: {
        ...result.candidate,
        admitCardAccessToken: result.accessToken,
      },
    });
  } catch (error) {
    if (
      error instanceof Error &&
      error.message === "Candidate with this email already exists"
    ) {
      return res.status(409).json({
        success: false,
        message: error.message,
      });
    }

    console.error("Candidate registration error:", error);

    return res.status(500).json({
      success: false,
      message: "Something went wrong",
    });
  }
};

export const updateCandidatePhotoController = async (
  request: Request,
  response: Response
) => {
  const candidateId = request.candidateId;
  const contentType = request
    .header("content-type")
    ?.split(";")[0]
    .trim()
    .toLowerCase();
  if (!candidateId) {
    return response.status(401).json({
      success: false,
      message: "Candidate access token is required",
    });
  }
  if (contentType !== "image/png" && contentType !== "image/jpeg") {
    return response.status(415).json({
      success: false,
      message: "Candidate photo must be a PNG or JPEG image",
    });
  }
  if (!Buffer.isBuffer(request.body)) {
    return response.status(400).json({
      success: false,
      message: "Candidate photo body is required",
    });
  }

  try {
    const result = await updateCandidatePhoto(
      candidateId,
      contentType,
      request.body
    );
    return response.status(result.regenerated ? 202 : 200).json({
      success: true,
      data: {
        photoUpdated: true,
        admitCard: result.regenerated
          ? { status: "PENDING", version: result.version }
          : null,
      },
    });
  } catch (error) {
    if (error instanceof InvalidCandidatePhotoError) {
      return response.status(400).json({
        success: false,
        message: error.message,
      });
    }

    console.error("Candidate photo update failed:", error);
    return response.status(503).json({
      success: false,
      message: "Candidate photo could not be updated",
    });
  }
};
