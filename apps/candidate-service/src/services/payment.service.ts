import { createHmac, randomUUID, timingSafeEqual } from "crypto";
import {
  findApplicationForPayment,
  createOrGetPayment,
  processGatewayEvent,
  findPaymentEventByGatewayEventId,
  findPaymentById,
  reconcilePaymentStatus,
  type GatewayStatusReconciliationInput,
} from "../repositories/payment.repository";

const GATEWAY_STATUS_TIMEOUT_MS = 5000;

type GatewayStatusResponse =
  | {
      gatewayOrderId: string;
      status: "PENDING";
    }
  | {
      gatewayOrderId: string;
      status: "UNKNOWN";
    }
  | {
      gatewayOrderId: string;
      status: "SUCCEEDED";
      gatewayEventId: string;
      paymentId: string;
      gatewayPaymentId: string;
      amountPaisa: number;
    }
  | {
      gatewayOrderId: string;
      status: "FAILED";
      gatewayEventId: string;
      paymentId: string;
      gatewayPaymentId: string;
      amountPaisa: number;
    };

export class GatewayStatusUnavailableError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "GatewayStatusUnavailableError";
  }
}

function isGatewayStatusResponse(
  value: unknown
): value is GatewayStatusResponse {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }

  const body = value as Record<string, unknown>;
  if (typeof body.gatewayOrderId !== "string") {
    return false;
  }

  if (body.status === "PENDING" || body.status === "UNKNOWN") {
    return true;
  }

  return (
    (body.status === "SUCCEEDED" || body.status === "FAILED") &&
    typeof body.gatewayEventId === "string" &&
    body.gatewayEventId.length > 0 &&
    typeof body.paymentId === "string" &&
    typeof body.gatewayPaymentId === "string" &&
    body.gatewayPaymentId.length > 0 &&
    typeof body.amountPaisa === "number" &&
    Number.isSafeInteger(body.amountPaisa) &&
    body.amountPaisa >= 0
  );
}

async function fetchGatewayStatus(
  gatewayOrderId: string
): Promise<GatewayStatusResponse> {
  const baseUrl =
    process.env.PAYMENT_GATEWAY_STATUS_URL ??
    "http://localhost:3002/api/gateway/orders";
  const url = `${baseUrl.replace(/\/+$/, "")}/${encodeURIComponent(gatewayOrderId)}/status`;

  let response: Response;
  try {
    response = await fetch(url, {
      signal: AbortSignal.timeout(GATEWAY_STATUS_TIMEOUT_MS),
    });
  } catch (error) {
    if (
      error instanceof Error &&
      (error.name === "TimeoutError" || error.name === "AbortError")
    ) {
      throw error;
    }
    throw new GatewayStatusUnavailableError(
      "Unable to query the payment gateway simulator",
      { cause: error }
    );
  }

  if (!response.ok) {
    throw new GatewayStatusUnavailableError(
      `Payment gateway simulator returned HTTP ${response.status}`
    );
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch (error) {
    if (isTimeoutError(error)) {
      throw error;
    }
    throw new GatewayStatusUnavailableError(
      "Payment gateway simulator returned invalid JSON",
      { cause: error }
    );
  }

  if (!isGatewayStatusResponse(body)) {
    throw new GatewayStatusUnavailableError(
      "Payment gateway simulator returned an invalid status"
    );
  }

  return body;
}

function isTimeoutError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === "TimeoutError" || error.name === "AbortError")
  );
}

export const initiatePayment = async (applicationId: string) => {
  const application = await findApplicationForPayment(applicationId);

  if (!application) {
    throw new Error("Application not found");
  }

  if (application.status !== "SUBMITTED") {
    throw new Error("Application is not submitted");
  }

  const isWaived = application.feeWaiverEligible;

  const payment = await createOrGetPayment({
    applicationId,
    amountPaisa: isWaived ? 0 : 50000,
    status: isWaived ? "WAIVED" : "PENDING",
    idempotencyKey: `exam-fee:${applicationId}`,
    gatewayOrderId: isWaived
      ? `WAIVED-${applicationId}`
      : `ORDER-${randomUUID()}`,
  });

  return {
    paymentId: payment.id,
    applicationId: payment.applicationId,
    amountPaisa: payment.amountPaisa,
    currency: payment.currency,
    status: payment.status,
    gatewayOrderId: payment.gatewayOrderId,
  };
};

export const getPaymentStatus = async (paymentId: string) => {
  const payment = await findPaymentById(paymentId);

  if (!payment) {
    throw new Error("Payment not found");
  }

  if (payment.status === "WAIVED") {
    return {
      payment,
      gatewayStatus: "UNKNOWN",
      statusQueryTimedOut: false,
    };
  }

  let gatewayStatus: GatewayStatusResponse;
  try {
    gatewayStatus = await fetchGatewayStatus(payment.gatewayOrderId);
  } catch (error) {
    if (isTimeoutError(error)) {
      return {
        payment,
        gatewayStatus: "UNKNOWN",
        statusQueryTimedOut: true,
      };
    }
    throw error;
  }

  if (gatewayStatus.gatewayOrderId !== payment.gatewayOrderId) {
    throw new GatewayStatusUnavailableError(
      "Gateway status does not match the payment order"
    );
  }

  if (
    gatewayStatus.status === "PENDING" ||
    gatewayStatus.status === "UNKNOWN"
  ) {
    return {
      payment,
      gatewayStatus: gatewayStatus.status,
      statusQueryTimedOut: false,
    };
  }

  if (
    gatewayStatus.paymentId !== payment.id ||
    gatewayStatus.amountPaisa !== payment.amountPaisa ||
    (payment.gatewayPaymentId !== null &&
      payment.gatewayPaymentId !== gatewayStatus.gatewayPaymentId)
  ) {
    throw new GatewayStatusUnavailableError(
      "Gateway status does not match the local payment"
    );
  }

  if (
    payment.status === "SUCCEEDED" &&
    gatewayStatus.status === "FAILED"
  ) {
    return {
      payment,
      gatewayStatus: gatewayStatus.status,
      statusQueryTimedOut: false,
    };
  }

  const reconciliation: GatewayStatusReconciliationInput = {
    ...gatewayStatus,
  };
  const reconciledPayment = await reconcilePaymentStatus(
    payment.id,
    reconciliation
  );

  return {
    payment: reconciledPayment,
    gatewayStatus: gatewayStatus.status,
    statusQueryTimedOut: false,
  };
};

interface GatewayCallbackInput {
  gatewayEventId: string;
  paymentId: string;
  gatewayOrderId: string;
  gatewayPaymentId: string;
  amountPaisa: number;
  eventType: "PAYMENT_SUCCEEDED" | "PAYMENT_FAILED";
}

export const processPaymentCallback = async (
  data: GatewayCallbackInput,
  signature: string
) => {
  const secret = process.env.GATEWAY_WEBHOOK_SECRET;

  if (!secret) {
    throw new Error("Gateway webhook secret is not configured");
  }

  const callbackData = [
    data.gatewayEventId,
    data.paymentId,
    data.gatewayOrderId,
    data.gatewayPaymentId,
    data.amountPaisa,
    data.eventType,
  ].join(".");

  const expectedSignature = createHmac("sha256", secret)
    .update(callbackData)
    .digest("hex");

  const received = Buffer.from(signature, "hex");
  const expected = Buffer.from(expectedSignature, "hex");

  if (
    received.length !== expected.length ||
    !timingSafeEqual(received, expected)
  ) {
    throw new Error("Invalid gateway signature");
  }

  try {
    // const payment = await processGatewayEvent({
    //   ...data,
    //   payload: data as unknown as Record<string, unknown>,
    // });
    const payment = await processGatewayEvent(data);

    return { duplicate: false, payment };
  } catch (error) {
    // A repeated event ID is safe to acknowledge without processing again.
    const existingEvent = await findPaymentEventByGatewayEventId(
      data.gatewayEventId
    );

    if (existingEvent) {
      return { duplicate: true, payment: null };
    }

    throw error;
  }
};