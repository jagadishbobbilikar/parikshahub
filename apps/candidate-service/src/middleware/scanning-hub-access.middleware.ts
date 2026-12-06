import type { NextFunction, Request, Response } from "express";
import { prisma } from "../config/database";
import { hashScanningHubAccessToken } from "../services/scanning-hub-access-token";

declare global {
  namespace Express {
    interface Request {
      scanningHubId?: string;
    }
  }
}

export const requireScanningHubAccess = async (
  request: Request,
  response: Response,
  next: NextFunction
): Promise<void> => {
  const authorization = request.header("authorization");
  const match = authorization?.match(/^Bearer ([A-Za-z0-9_-]{43})$/);
  if (!match) {
    response.status(401).json({
      success: false,
      message: "Scanning-hub access token is required",
    });
    return;
  }

  try {
    const hub = await prisma.scanningHub.findUnique({
      where: { tokenHash: hashScanningHubAccessToken(match[1]) },
      select: { id: true, isActive: true },
    });
    if (!hub || !hub.isActive) {
      response.status(401).json({
        success: false,
        message: "Scanning-hub access token is invalid",
      });
      return;
    }

    request.scanningHubId = hub.id;
    next();
  } catch (error) {
    next(error);
  }
};
