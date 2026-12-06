import { timingSafeEqual } from "node:crypto";
import type { NextFunction, Request, Response } from "express";

export const requireScenario10Admin = (
  request: Request,
  response: Response,
  next: NextFunction
): void => {
  const expectedToken = process.env.SCENARIO10_ADMIN_TOKEN?.trim();
  if (!expectedToken) {
    response.status(503).json({
      success: false,
      message: "Scenario 10 administration is not configured",
    });
    return;
  }

  const match = request.header("authorization")?.match(/^Bearer (.+)$/);
  if (!match) {
    response.status(401).json({
      success: false,
      message: "Scenario 10 administrator access token is required",
    });
    return;
  }

  const provided = Buffer.from(match[1]);
  const expected = Buffer.from(expectedToken);
  if (
    provided.length !== expected.length ||
    !timingSafeEqual(provided, expected)
  ) {
    response.status(401).json({
      success: false,
      message: "Scenario 10 administrator access token is invalid",
    });
    return;
  }

  next();
};
