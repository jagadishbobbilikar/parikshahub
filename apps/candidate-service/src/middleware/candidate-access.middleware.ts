import type { NextFunction, Request, Response } from "express";
import { prisma } from "../config/database";
import { hashCandidateAccessToken } from "../services/candidate-access-token";

declare global {
  namespace Express {
    interface Request {
      candidateId?: string;
    }
  }
}

export const requireCandidateAccess = async (
  request: Request,
  response: Response,
  next: NextFunction
): Promise<void> => {
  const authorization = request.header("authorization");
  const match = authorization?.match(/^Bearer ([A-Za-z0-9_-]{43})$/);
  if (!match) {
    response.status(401).json({
      success: false,
      message: "Candidate access token is required",
    });
    return;
  }

  try {
    const candidate = await prisma.candidate.findUnique({
      where: {
        admitCardAccessTokenHash: hashCandidateAccessToken(match[1]),
      },
      select: { id: true },
    });
    if (!candidate) {
      response.status(401).json({
        success: false,
        message: "Candidate access token is invalid",
      });
      return;
    }

    request.candidateId = candidate.id;
    next();
  } catch (error) {
    next(error);
  }
};
