import { createHmac, randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

const SIMULATOR_API_URL = (
  process.env.PAYMENT_GATEWAY_SIMULATOR_URL ??
  "http://localhost:3002/api/gateway/orders"
).replace(/\/+$/, "");

export interface PaymentReference {
  paymentId: string;
  gatewayOrderId: string;
  amountPaisa: number;
}

export type GatewayEventType = "PAYMENT_SUCCEEDED" | "PAYMENT_FAILED";
export type GatewayPaymentStatus =
  | "PENDING"
  | "SUCCEEDED"
  | "FAILED"
  | "UNKNOWN";

export interface GatewayCallback {
  gatewayEventId: string;
  paymentId: string;
  gatewayOrderId: string;
  gatewayPaymentId: string;
  amountPaisa: number;
  eventType: GatewayEventType;
}

export interface GatewayOrderStatus {
  gatewayOrderId: string;
  status: GatewayPaymentStatus;
  gatewayEventId?: string;
  paymentId?: string;
  gatewayPaymentId?: string;
  amountPaisa?: number;
}

export interface SimulationOptions {
  delayMs?: number;
  deliveries?: number;
  deliveryDelaysMs?: number[];
  scheduleDelivery?: (delayMs: number, deliver: () => Promise<CallbackResponse>) => void;
}

export interface CallbackResponse {
  status: number;
  body: string;
}

export interface SimulationResult {
  callback: GatewayCallback;
  responses: CallbackResponse[];
  scheduledDeliveries?: number;
}

const gatewayOrderStatuses = new Map<string, GatewayOrderStatus>();
const successfulCharges = new Map<string, GatewayCallback>();

export const getGatewayCharges = (gatewayOrderId: string): GatewayCallback[] => {
  const charge = successfulCharges.get(gatewayOrderId);
  return charge ? [{ ...charge }] : [];
};

export const getGatewayOrderStatus = (
  gatewayOrderId: string
): GatewayOrderStatus =>
  gatewayOrderStatuses.get(gatewayOrderId) ?? {
    gatewayOrderId,
    status: "UNKNOWN",
  };

export const setGatewayOrderStatus = (
  status: GatewayOrderStatus
): GatewayOrderStatus => {
  const storedStatus = { ...status };
  gatewayOrderStatuses.set(status.gatewayOrderId, storedStatus);
  return { ...storedStatus };
};

function validateInput(
  payment: PaymentReference,
  options: SimulationOptions
): {
  secret: string;
  delayMs: number;
  deliveries: number;
  deliveryDelaysMs?: number[];
} {
  if (!payment.paymentId.trim() || !payment.gatewayOrderId.trim()) {
    throw new Error("paymentId and gatewayOrderId are required");
  }

  if (!Number.isSafeInteger(payment.amountPaisa) || payment.amountPaisa < 0) {
    throw new Error("amountPaisa must be a non-negative integer");
  }

  const delayMs = options.delayMs ?? 0;
  if (!Number.isSafeInteger(delayMs) || delayMs < 0) {
    throw new Error("delayMs must be a non-negative integer");
  }

  const deliveries = options.deliveries ?? 1;
  if (!Number.isSafeInteger(deliveries) || deliveries < 1) {
    throw new Error("deliveries must be a positive integer");
  }

  const deliveryDelaysMs = options.deliveryDelaysMs;
  if (deliveryDelaysMs !== undefined) {
    if (
      !Array.isArray(deliveryDelaysMs) ||
      deliveryDelaysMs.length === 0 ||
      deliveryDelaysMs.some(
        (delay) => !Number.isSafeInteger(delay) || delay < 0
      )
    ) {
      throw new Error(
        "deliveryDelaysMs must be a non-empty array of non-negative integers"
      );
    }

    if (
      deliveryDelaysMs[0] !== 0 ||
      deliveryDelaysMs.some(
        (delay, index) =>
          index > 0 && delay < deliveryDelaysMs[index - 1]
      )
    ) {
      throw new Error(
        "deliveryDelaysMs must start at 0 and be in non-decreasing order"
      );
    }

    if (options.deliveries !== undefined && deliveries !== deliveryDelaysMs.length) {
      throw new Error(
        "deliveries must match the number of deliveryDelaysMs entries"
      );
    }

    if (delayMs !== 0) {
      throw new Error(
        "delayMs cannot be combined with deliveryDelaysMs"
      );
    }
  }

  const secret = process.env.GATEWAY_WEBHOOK_SECRET;
  if (!secret) {
    throw new Error("GATEWAY_WEBHOOK_SECRET environment variable is required");
  }

  return {
    secret,
    delayMs,
    deliveries: deliveryDelaysMs?.length ?? deliveries,
    deliveryDelaysMs,
  };
}

async function sendCallback(
  callback: GatewayCallback,
  secret: string
): Promise<{ status: number; body: string }> {
  const signedPayload = [
    callback.gatewayEventId,
    callback.paymentId,
    callback.gatewayOrderId,
    callback.gatewayPaymentId,
    callback.amountPaisa,
    callback.eventType,
  ].join(".");

  const signature = createHmac("sha256", secret)
    .update(signedPayload)
    .digest("hex");

  const callbackUrl = process.env.PAYMENT_GATEWAY_CALLBACK_URL ??
    "http://localhost:3001/api/payments/callback";
  const response = await fetch(callbackUrl, {
    method: "POST",
    signal: AbortSignal.timeout(10_000),
    headers: {
      "content-type": "application/json",
      "x-gateway-signature": signature,
    },
    body: JSON.stringify(callback),
  });
  const body = await response.text();

  if (!response.ok) {
    throw new Error(
      `Payment callback failed with HTTP ${response.status}: ${body || response.statusText}`
    );
  }

  return { status: response.status, body };
}

function scheduleCallbackDelivery(
  delayMs: number,
  deliver: () => Promise<CallbackResponse>
): void {
  setTimeout(() => {
    void deliver().catch((error: unknown) => {
      console.error(
        `Scheduled gateway callback delivery failed after ${delayMs}ms:`,
        error
      );
    });
  }, delayMs);
}

async function simulatePayment(
  payment: PaymentReference,
  eventType: GatewayEventType,
  options: SimulationOptions = {}
): Promise<SimulationResult> {
  const { secret, delayMs, deliveries, deliveryDelaysMs } = validateInput(
    payment,
    options
  );
  let callback: GatewayCallback = {
    gatewayEventId: randomUUID(),
    paymentId: payment.paymentId,
    gatewayOrderId: payment.gatewayOrderId,
    gatewayPaymentId: randomUUID(),
    amountPaisa: payment.amountPaisa,
    eventType,
  };

  const gatewayStatus: GatewayPaymentStatus =
    eventType === "PAYMENT_SUCCEEDED" ? "SUCCEEDED" : "FAILED";
  const statusRecord: GatewayOrderStatus = {
    gatewayOrderId: payment.gatewayOrderId,
    status: "PENDING",
    gatewayEventId: callback.gatewayEventId,
    paymentId: callback.paymentId,
    gatewayPaymentId: callback.gatewayPaymentId,
    amountPaisa: callback.amountPaisa,
  };
  if (!successfulCharges.has(payment.gatewayOrderId)) {
    setGatewayOrderStatus(statusRecord);
  }

  if (delayMs > 0) {
    await sleep(delayMs);
  }

  if (eventType === "PAYMENT_SUCCEEDED") {
    const prior = successfulCharges.get(payment.gatewayOrderId);
    if (prior && (prior.paymentId !== payment.paymentId || prior.amountPaisa !== payment.amountPaisa)) {
      throw new Error("The gateway order was already charged for a different payment reference");
    }
    callback = prior ?? callback;
    successfulCharges.set(payment.gatewayOrderId, callback);
  }
  if (eventType === "PAYMENT_SUCCEEDED" || !successfulCharges.has(payment.gatewayOrderId)) {
    setGatewayOrderStatus({
      ...statusRecord,
      status: gatewayStatus,
      gatewayEventId: callback.gatewayEventId,
      gatewayPaymentId: callback.gatewayPaymentId,
    });
  }

  const responses: SimulationResult["responses"] = [];
  if (deliveryDelaysMs) {
    let scheduledDeliveries = 0;
    for (const deliveryDelayMs of deliveryDelaysMs) {
      if (deliveryDelayMs === 0) {
        responses.push(await sendCallback(callback, secret));
      } else {
        const schedule = options.scheduleDelivery ?? scheduleCallbackDelivery;
        schedule(deliveryDelayMs, () => sendCallback(callback, secret));
        scheduledDeliveries += 1;
      }
    }

    return {
      callback,
      responses,
      scheduledDeliveries,
    };
  }

  for (let delivery = 0; delivery < deliveries; delivery += 1) {
    responses.push(await sendCallback(callback, secret));
  }

  return { callback, responses };
}

export const simulateSuccessfulPayment = (
  payment: PaymentReference,
  options?: SimulationOptions
) => simulatePayment(payment, "PAYMENT_SUCCEEDED", options);

export const simulateFailedPayment = (
  payment: PaymentReference,
  options?: SimulationOptions
) => simulatePayment(payment, "PAYMENT_FAILED", options);

async function requestSimulator(
  path: string,
  method: "GET" | "POST" | "PUT",
  body?: unknown
): Promise<string> {
  const response = await fetch(`${SIMULATOR_API_URL}${path}`, {
    method,
    headers:
      body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const responseBody = await response.text();

  if (!response.ok) {
    throw new Error(
      `Payment gateway simulator request failed with HTTP ${response.status}: ${responseBody || response.statusText}`
    );
  }

  return responseBody;
}

function parseInteger(value: string, label: string, minimum: number): number {
  if (!/^\d+$/.test(value)) {
    throw new Error(`${label} must be an integer`);
  }

  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < minimum) {
    throw new Error(`${label} must be at least ${minimum}`);
  }

  return parsed;
}

async function runCli(): Promise<void> {
  const usage = [
    "Usage:",
    "  status <gatewayOrderId>",
    "  pending <gatewayOrderId>",
    "  <success|failure> <paymentId> <gatewayOrderId> <amountPaisa> [delayMs] [deliveries]",
  ].join("\n");
  const [command, ...args] = process.argv.slice(2);

  if (!command) {
    throw new Error(usage);
  }

  if (command === "status") {
    const [gatewayOrderId] = args;
    if (!gatewayOrderId || args.length !== 1) {
      throw new Error(usage);
    }

    console.log(
      await requestSimulator(
        `/${encodeURIComponent(gatewayOrderId)}/status`,
        "GET"
      )
    );
    return;
  }

  if (command === "pending") {
    const [gatewayOrderId] = args;
    if (!gatewayOrderId || args.length !== 1) {
      throw new Error(usage);
    }

    console.log(
      await requestSimulator(
        `/${encodeURIComponent(gatewayOrderId)}/status`,
        "PUT",
        { status: "PENDING" }
      )
    );
    return;
  }

  if (command !== "success" && command !== "failure") {
    throw new Error(usage);
  }

  const [paymentId, gatewayOrderId, amount, delay = "0", count = "1"] = args;
  if (!paymentId || !gatewayOrderId || amount === undefined) {
    throw new Error(usage);
  }

  const body = {
    paymentId,
    amountPaisa: parseInteger(amount, "amountPaisa", 0),
    eventType:
      command === "success" ? "PAYMENT_SUCCEEDED" : "PAYMENT_FAILED",
    delayMs: parseInteger(delay, "delayMs", 0),
    deliveries: parseInteger(count, "deliveries", 1),
  };
  console.log(
    await requestSimulator(
      `/${encodeURIComponent(gatewayOrderId)}/simulate`,
      "POST",
      body
    )
  );
}

if (require.main === module) {
  void runCli().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`Payment gateway simulator failed: ${message}`);
    process.exitCode = 1;
  });
}
