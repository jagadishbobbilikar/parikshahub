import { Request, Response } from "express";
import { processPaymentCallback } from "../services/payment.service";

export const paymentCallbackController = async (
  req: Request,
  res: Response
) => {
  try {
    const signature = req.header("x-gateway-signature");

    if (!signature) {
      return res.status(401).json({
        success: false,
        message: "Gateway signature is required",
      });
    }

    const {
      gatewayEventId,
      paymentId,
      gatewayOrderId,
      gatewayPaymentId,
      amountPaisa,
      eventType,
    } = req.body;

    if (
      typeof gatewayEventId !== "string" ||
      typeof paymentId !== "string" ||
      typeof gatewayOrderId !== "string" ||
      typeof gatewayPaymentId !== "string" ||
      !Number.isInteger(amountPaisa) ||
      !["PAYMENT_SUCCEEDED", "PAYMENT_FAILED"].includes(eventType)
    ) {
      return res.status(400).json({
        success: false,
        message: "Invalid gateway callback payload",
      });
    }

    const result = await processPaymentCallback(
      {
        gatewayEventId,
        paymentId,
        gatewayOrderId,
        gatewayPaymentId,
        amountPaisa,
        eventType,
      },
      signature
    );

    return res.status(200).json({
      success: true,
      message: result.duplicate
        ? "Duplicate callback acknowledged"
        : "Payment callback processed",
      duplicate: result.duplicate,
      payment: result.payment,
    });
  } catch (error) {
    if (error instanceof Error) {
      if (error.message === "Invalid gateway signature") {
        return res.status(401).json({
          success: false,
          message: error.message,
        });
      }

      const clientErrors = [
        "Payment order not found",
        "Payment ID does not match",
        "Payment amount does not match",
        "Gateway payment ID does not match",
      ];

      if (clientErrors.includes(error.message)) {
        return res.status(400).json({
          success: false,
          message: error.message,
        });
      }
    }

    console.error("Payment callback error:", error);

    return res.status(500).json({
      success: false,
      message: "Payment callback processing failed",
    });
  }
};