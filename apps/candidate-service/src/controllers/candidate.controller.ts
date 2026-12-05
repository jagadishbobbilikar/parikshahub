
import { Request, Response } from "express";
import { registerCandidate } from "../services/candidate.service";

export const registerCandidateController = async (
  req: Request,
  res: Response
) => {
  try {
    const candidate = await registerCandidate(req.body);

    return res.status(201).json({
      success: true,
      message: "Candidate registered successfully",
      data: candidate,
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
