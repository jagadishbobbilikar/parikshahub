import { randomUUID } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import {
  getGatewayCharges,
  getGatewayOrderStatus,
  setGatewayOrderStatus,
  simulateFailedPayment,
  simulateSuccessfulPayment,
  type GatewayPaymentStatus,
  type PaymentReference,
  type SimulationOptions,
  type CallbackResponse,
} from "./index";

const ORDER_PATH = /^\/api\/gateway\/orders\/([^/]+)\/(status|simulate|fault|charges)$/;
const MAX_BODY_BYTES = 16_384;

class RequestError extends Error {}

const createManualClock = () => {
  let nowMs = 0;
  let advancing = false;
  const pending: Array<{ dueAtMs: number; deliver: () => Promise<CallbackResponse> }> = [];
  return {
    schedule(delayMs: number, deliver: () => Promise<CallbackResponse>) {
      pending.push({ dueAtMs: nowMs + delayMs, deliver });
      pending.sort((left, right) => left.dueAtMs - right.dueAtMs);
    },
    async advance(milliseconds: number) {
      const target = nowMs + milliseconds;
      if (advancing || !Number.isSafeInteger(target)) {
        throw new RequestError("The manual clock cannot accept this advance");
      }
      advancing = true;
      const deliveries = [];
      try {
        while (pending[0] && pending[0].dueAtMs <= target) {
          const next = pending.shift()!;
          nowMs = next.dueAtMs;
          deliveries.push({ deliveredAtMs: nowMs, ...await next.deliver() });
        }
        nowMs = target;
        return { nowMs, deliveries, pendingDeliveries: pending.length };
      } finally {
        advancing = false;
      }
    },
  };
};

function sendJson(
  response: ServerResponse,
  statusCode: number,
  body: unknown
): void {
  response.writeHead(statusCode, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
}

async function readJsonBody(
  request: IncomingMessage
): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;

  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > MAX_BODY_BYTES) {
      throw new RequestError("Request body is too large");
    }
    chunks.push(buffer);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new RequestError("Request body must be valid JSON");
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new RequestError("Request body must be a JSON object");
  }

  return parsed as Record<string, unknown>;
}

function isGatewayStatus(value: unknown): value is GatewayPaymentStatus {
  return (
    value === "PENDING" ||
    value === "SUCCEEDED" ||
    value === "FAILED" ||
    value === "UNKNOWN"
  );
}

function validatePaymentReference(
  body: Record<string, unknown>,
  gatewayOrderId: string
): PaymentReference {
  const paymentId = body.paymentId;
  const amountPaisa = body.amountPaisa;
  if (
    typeof paymentId !== "string" ||
    !paymentId.trim() ||
    typeof amountPaisa !== "number" ||
    !Number.isSafeInteger(amountPaisa) ||
    amountPaisa < 0
  ) {
    throw new RequestError(
      "paymentId and a non-negative integer amountPaisa are required"
    );
  }

  return {
    paymentId,
    gatewayOrderId,
    amountPaisa,
  };
}

async function handleRequest(
  request: IncomingMessage,
  response: ServerResponse,
  statusDelays: Map<string, number>,
  clock?: ReturnType<typeof createManualClock>
): Promise<void> {
  const url = new URL(request.url ?? "/", "http://localhost");
  if (clock && request.method === "POST" && url.pathname === "/api/gateway/clock/advance") {
    const body = await readJsonBody(request);
    const milliseconds = validateInteger(body.milliseconds, "milliseconds", 0);
    sendJson(response, 200, await clock.advance(milliseconds));
    return;
  }
  const match = ORDER_PATH.exec(url.pathname);

  if (!match) {
    sendJson(response, 404, { message: "Gateway simulator route not found" });
    return;
  }

  let gatewayOrderId: string;
  try {
    gatewayOrderId = decodeURIComponent(match[1]);
  } catch {
    sendJson(response, 400, { message: "Invalid gatewayOrderId" });
    return;
  }

  const action = match[2];
  if (action === "charges" && request.method === "GET") {
    sendJson(response, 200, { charges: getGatewayCharges(gatewayOrderId) });
    return;
  }
  if (action === "fault" && request.method === "PUT") {
    const body = await readJsonBody(request);
    const milliseconds = validateInteger(body.statusDelayMs, "statusDelayMs", 0);
    if (milliseconds > 60_000) throw new RequestError("statusDelayMs must be at most 60000");
    if (milliseconds === 0) statusDelays.delete(gatewayOrderId);
    else statusDelays.set(gatewayOrderId, milliseconds);
    sendJson(response, 200, { statusDelayMs: milliseconds });
    return;
  }
  if (action === "status" && request.method === "GET") {
    const milliseconds = statusDelays.get(gatewayOrderId);
    if (milliseconds) await sleep(milliseconds);
    if (!response.destroyed) sendJson(response, 200, getGatewayOrderStatus(gatewayOrderId));
    return;
  }

  if (action === "status" && request.method === "PUT") {
    const body = await readJsonBody(request);
    if (!isGatewayStatus(body.status)) {
      throw new RequestError("status must be PENDING, SUCCEEDED, FAILED, or UNKNOWN");
    }

    if (body.status === "SUCCEEDED" || body.status === "FAILED") {
      const payment = validatePaymentReference(body, gatewayOrderId);
      sendJson(
        response,
        200,
        setGatewayOrderStatus({
          ...payment,
          status: body.status,
          gatewayEventId:
            typeof body.gatewayEventId === "string"
              ? body.gatewayEventId
              : randomUUID(),
          gatewayPaymentId:
            typeof body.gatewayPaymentId === "string"
              ? body.gatewayPaymentId
              : randomUUID(),
        })
      );
      return;
    }

    sendJson(
      response,
      200,
      setGatewayOrderStatus({ gatewayOrderId, status: body.status })
    );
    return;
  }

  if (action === "simulate" && request.method === "POST") {
    const body = await readJsonBody(request);
    const payment = validatePaymentReference(body, gatewayOrderId);
    const options: SimulationOptions = {
      scheduleDelivery: clock?.schedule,
      delayMs:
        body.delayMs === undefined
          ? undefined
          : validateInteger(body.delayMs, "delayMs", 0),
      deliveries:
        body.deliveries === undefined
          ? undefined
          : validateInteger(body.deliveries, "deliveries", 1),
      deliveryDelaysMs:
        body.deliveryDelaysMs === undefined
          ? undefined
          : validateDeliveryDelays(body.deliveryDelaysMs),
    };

    if (body.eventType === "PAYMENT_SUCCEEDED") {
      sendJson(
        response,
        200,
        await simulateSuccessfulPayment(payment, options)
      );
      return;
    }

    if (body.eventType === "PAYMENT_FAILED") {
      sendJson(response, 200, await simulateFailedPayment(payment, options));
      return;
    }

    throw new RequestError("eventType must be PAYMENT_SUCCEEDED or PAYMENT_FAILED");
  }

  sendJson(response, 405, { message: "Method not allowed" });
}

function validateInteger(
  value: unknown,
  label: string,
  minimum: number
): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < minimum
  ) {
    throw new RequestError(`${label} must be an integer of at least ${minimum}`);
  }
  return value;
}

function validateDeliveryDelays(value: unknown): number[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new RequestError(
      "deliveryDelaysMs must be a non-empty array of non-negative integers"
    );
  }

  return value.map((delay, index) =>
    validateInteger(delay, `deliveryDelaysMs[${index}]`, 0)
  );
}

export const createGatewaySimulatorServer = ({ manualClock = false } = {}) => {
  const statusDelays = new Map<string, number>();
  const clock = manualClock ? createManualClock() : undefined;
  return createServer((request, response) => {
    void handleRequest(request, response, statusDelays, clock).catch((error: unknown) => {
      if (error instanceof RequestError) {
        sendJson(response, 400, { message: error.message });
        return;
      }

      console.error("Payment gateway simulator error:", error);
      sendJson(response, 502, { message: "Gateway simulation failed" });
    });
  });
};

if (require.main === module) {
  const portValue = process.env.PAYMENT_GATEWAY_SIMULATOR_PORT;
  const port = portValue === undefined ? 3002 : Number(portValue);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("PAYMENT_GATEWAY_SIMULATOR_PORT must be a valid TCP port");
  }
  createGatewaySimulatorServer().listen(port, () => {
    console.log(`Payment gateway simulator listening on port ${port}`);
  });
}
