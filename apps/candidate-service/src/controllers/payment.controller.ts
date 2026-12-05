import { Request, Response } from "express";
import { initiatePayment } from "../services/payment.service";

export const initiatePaymentController = async (
  req: Request,
  res: Response
) => {
  try {
    const { applicationId } = req.body;

    if (typeof applicationId !== "string" || !applicationId.trim()) {
      return res.status(400).json({
        success: false,
        message: "Valid applicationId is required",
      });
    }

    const payment = await initiatePayment(applicationId);

    return res.status(201).json({
      success: true,
      message: "Payment initiated successfully",
      data: payment,
    });
  } catch (error) {
    if (error instanceof Error) {
      if (error.message === "Application not found") {
        return res.status(404).json({
          success: false,
          message: error.message,
        });
      }

      if (error.message === "Application is not submitted") {
        return res.status(400).json({
          success: false,
          message: error.message,
        });
      }
    }

    console.error("Payment initiation error:", error);

    return res.status(500).json({
      success: false,
      message: "Something went wrong",
    });
  }
};