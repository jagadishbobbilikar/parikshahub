
import { Request, Response } from "express";
import { submitApplication } from "../services/application.service";

export const submitApplicationController = async (
  req: Request,
  res: Response
) => {
  try {
    const application = await submitApplication(req.body);

    return res.status(201).json({
      success: true,
      message: "Application submitted successfully",
      data: application,
    });
  } catch (error) {
    if (error instanceof Error) {
      const statusCodes: Record<string, number> = {
        "Candidate not found": 404,
        "Application already submitted": 409,
        "All three district preferences are required": 400,
        "District preferences must be different": 400,
      };

      const statusCode = statusCodes[error.message];

      if (statusCode) {
        return res.status(statusCode).json({
          success: false,
          message: error.message,
        });
      }
    }

    console.error("Application submission error:", error);

    return res.status(500).json({
      success: false,
      message: "Something went wrong",
    });
  }
};
