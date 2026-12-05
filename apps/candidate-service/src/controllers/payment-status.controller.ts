import { Request, Response } from "express";
import {
  GatewayStatusUnavailableError,
  getPaymentStatus,
} from "../services/payment.service";

export const paymentStatusController = async (
  req: Request,
  res: Response
) => {
  try {
    const paymentId = req.params.paymentId;
    if (typeof paymentId !== "string") {
      return res.status(400).json({
        success: false,
        message: "Valid paymentId is required",
      });
    }

    const result = await getPaymentStatus(paymentId);

    if (result.statusQueryTimedOut) {
      return res.status(504).json({
        success: false,
        message: "Gateway status query timed out; local payment status is unchanged",
        data: {
          payment: result.payment,
          gatewayStatus: result.gatewayStatus,
        },
      });
    }

    return res.status(200).json({
      success: true,
      data: {
        payment: result.payment,
        gatewayStatus: result.gatewayStatus,
      },
    });
  } catch (error) {
    if (error instanceof Error && error.message === "Payment not found") {
      return res.status(404).json({
        success: false,
        message: error.message,
      });
    }

    if (error instanceof GatewayStatusUnavailableError) {
      return res.status(502).json({
        success: false,
        message: error.message,
      });
    }

    console.error("Payment status reconciliation error:", error);
    return res.status(500).json({
      success: false,
      message: "Payment status reconciliation failed",
    });
  }
};
