import { randomUUID } from "node:crypto";
import { request as httpRequest } from "node:http";
import {
  GatewayStatusUnavailableError,
  getPaymentStatus,
  initiatePayment,
  processPaymentCallback,
} from "../apps/candidate-service/src/services/payment.service";
import { createGatewaySimulatorServer } from "../simulators/payment-gateway/src/server";

type TestPaymentStatus = "PENDING" | "SUCCEEDED" | "FAILED" | "WAIVED";

interface TestPayment {
  id: string;
  gatewayOrderId: string;
  amountPaisa: number;
  status: TestPaymentStatus;
  gatewayPaymentId: string | null;
  paidAt: Date | null;
}

interface StatusReconciliationInput {
  gatewayEventId: string;
  paymentId: string;
  gatewayOrderId: string;
  gatewayPaymentId: string;
  amountPaisa: number;
  status: "SUCCEEDED" | "FAILED";
}

interface CallbackInput {
  gatewayEventId: string;
  paymentId: string;
  gatewayOrderId: string;
  gatewayPaymentId: string;
  amountPaisa: number;
  eventType: "PAYMENT_SUCCEEDED" | "PAYMENT_FAILED";
}

const mockPayments = new Map<string, TestPayment>();
const mockEvents = new Map<string, string>();
const mockFindApplicationForPayment = jest.fn();
const mockCreateOrGetPayment = jest.fn();

const mockFindPaymentById = jest.fn((paymentId: string) =>
  Promise.resolve(mockPayments.get(paymentId) ?? null)
);
const mockReconcilePaymentStatus = jest.fn(
  async (paymentId: string, gatewayStatus: StatusReconciliationInput) => {
    const payment = mockPayments.get(paymentId);
    if (!payment) {
      throw new Error("Payment not found");
    }

    if (gatewayStatus.status === "SUCCEEDED" && payment.status !== "WAIVED") {
      payment.status = "SUCCEEDED";
      payment.gatewayPaymentId = gatewayStatus.gatewayPaymentId;
      payment.paidAt = new Date();
    } else if (
      gatewayStatus.status === "FAILED" &&
      payment.status === "PENDING"
    ) {
      payment.status = "FAILED";
    }

    if (
      payment.status !== "WAIVED" &&
      !(payment.status === "SUCCEEDED" && gatewayStatus.status === "FAILED")
    ) {
      mockEvents.set(gatewayStatus.gatewayEventId, paymentId);
    }

    return payment;
  }
);
const mockProcessGatewayEvent = jest.fn(async (event: CallbackInput) => {
  if (mockEvents.has(event.gatewayEventId)) {
    throw new Error("Duplicate gateway event");
  }

  const payment = mockPayments.get(event.paymentId);
  if (!payment) {
    throw new Error("Payment order not found");
  }

  if (event.eventType === "PAYMENT_SUCCEEDED") {
    payment.status = "SUCCEEDED";
    payment.gatewayPaymentId = event.gatewayPaymentId;
    payment.paidAt = new Date();
  } else if (payment.status === "PENDING") {
    payment.status = "FAILED";
  }

  mockEvents.set(event.gatewayEventId, event.paymentId);
  return payment;
});
const mockFindPaymentEventByGatewayEventId = jest.fn((gatewayEventId: string) =>
  Promise.resolve(
    mockEvents.has(gatewayEventId)
      ? { gatewayEventId, paymentId: mockEvents.get(gatewayEventId) }
      : null
  )
);

jest.mock(
  "../apps/candidate-service/src/repositories/payment.repository",
  () => ({
    findApplicationForPayment: (applicationId: string) =>
      mockFindApplicationForPayment(applicationId),
    createOrGetPayment: (input: unknown) =>
      mockCreateOrGetPayment(input),
    findPaymentById: (paymentId: string) => mockFindPaymentById(paymentId),
    reconcilePaymentStatus: (
      paymentId: string,
      gatewayStatus: StatusReconciliationInput
    ) => mockReconcilePaymentStatus(paymentId, gatewayStatus),
    processGatewayEvent: (event: CallbackInput) =>
      mockProcessGatewayEvent(event),
    findPaymentEventByGatewayEventId: (gatewayEventId: string) =>
      mockFindPaymentEventByGatewayEventId(gatewayEventId),
  })
);

const simulatorServer = createGatewaySimulatorServer();
const originalStatusUrl = process.env.PAYMENT_GATEWAY_STATUS_URL;
const originalWebhookSecret = process.env.GATEWAY_WEBHOOK_SECRET;
let simulatorApiUrl = "";

function createPayment(status: TestPaymentStatus = "PENDING"): TestPayment {
  const payment: TestPayment = {
    id: randomUUID(),
    gatewayOrderId: randomUUID(),
    amountPaisa: 50000,
    status,
    gatewayPaymentId: status === "SUCCEEDED" ? randomUUID() : null,
    paidAt: status === "SUCCEEDED" ? new Date() : null,
  };
  mockPayments.set(payment.id, payment);
  return payment;
}

async function setGatewayStatus(
  payment: TestPayment,
  status: "PENDING" | "SUCCEEDED" | "FAILED" | "UNKNOWN",
  gatewayEventId: string = randomUUID()
): Promise<string | null> {
  const gatewayPaymentId =
    payment.gatewayPaymentId ?? randomUUID();
  const response = await fetch(
    `${simulatorApiUrl}/${payment.gatewayOrderId}/status`,
    {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        status,
        paymentId: payment.id,
        amountPaisa: payment.amountPaisa,
        gatewayEventId,
        gatewayPaymentId,
      }),
    }
  );
  expect(response.status).toBe(200);
  return gatewayPaymentId;
}

function postSimulatorJson(
  url: string,
  body: unknown
): Promise<{ statusCode: number | undefined; body: string }> {
  const parsedUrl = new URL(url);
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      {
        hostname: parsedUrl.hostname,
        port: parsedUrl.port,
        path: parsedUrl.pathname,
        method: "POST",
        headers: { "content-type": "application/json" },
      },
      (response) => {
        let responseBody = "";
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => {
          responseBody += chunk;
        });
        response.on("end", () => {
          resolve({ statusCode: response.statusCode, body: responseBody });
        });
      }
    );

    request.on("error", reject);
    request.end(JSON.stringify(body));
  });
}

beforeAll(async () => {
  await new Promise<void>((resolve) => {
    simulatorServer.listen(0, "127.0.0.1", resolve);
  });
  const address = simulatorServer.address();
  if (!address || typeof address === "string") {
    throw new Error("Could not start payment gateway simulator test server");
  }
  simulatorApiUrl = `http://127.0.0.1:${address.port}/api/gateway/orders`;
  process.env.PAYMENT_GATEWAY_STATUS_URL = simulatorApiUrl;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => {
    simulatorServer.close((error) => {
      if (error) reject(error);
      else resolve();
    });
  });

  if (originalStatusUrl === undefined) {
    delete process.env.PAYMENT_GATEWAY_STATUS_URL;
  } else {
    process.env.PAYMENT_GATEWAY_STATUS_URL = originalStatusUrl;
  }
  if (originalWebhookSecret === undefined) {
    delete process.env.GATEWAY_WEBHOOK_SECRET;
  } else {
    process.env.GATEWAY_WEBHOOK_SECRET = originalWebhookSecret;
  }
});

beforeEach(() => {
  mockPayments.clear();
  mockEvents.clear();
  jest.clearAllMocks();
  process.env.GATEWAY_WEBHOOK_SECRET = "test-webhook-secret";
});

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe("payment status reconciliation", () => {
  it("keeps a payment pending when the gateway reports PENDING", async () => {
    const payment = createPayment();
    await setGatewayStatus(payment, "PENDING");

    const result = await getPaymentStatus(payment.id);

    expect(result.payment.status).toBe("PENDING");
    expect(result.gatewayStatus).toBe("PENDING");
    expect(mockReconcilePaymentStatus).not.toHaveBeenCalled();
    expect(mockEvents.size).toBe(0);
  });

  it("reconciles a confirmed gateway success", async () => {
    const payment = createPayment();
    const gatewayPaymentId = await setGatewayStatus(payment, "SUCCEEDED");

    const result = await getPaymentStatus(payment.id);

    expect(result.payment.status).toBe("SUCCEEDED");
    expect(result.payment.gatewayPaymentId).toBe(gatewayPaymentId);
    expect(result.gatewayStatus).toBe("SUCCEEDED");
    expect(mockEvents.size).toBe(1);
  });

  it("reconciles a confirmed gateway failure", async () => {
    const payment = createPayment();
    await setGatewayStatus(payment, "FAILED");

    const result = await getPaymentStatus(payment.id);

    expect(result.payment.status).toBe("FAILED");
    expect(result.gatewayStatus).toBe("FAILED");
    expect(mockEvents.size).toBe(1);
  });

  it("leaves the local payment unchanged for UNKNOWN gateway status", async () => {
    const payment = createPayment();

    const result = await getPaymentStatus(payment.id);

    expect(result.payment.status).toBe("PENDING");
    expect(result.gatewayStatus).toBe("UNKNOWN");
    expect(mockReconcilePaymentStatus).not.toHaveBeenCalled();
    expect(mockEvents.size).toBe(0);
  });

  it("Scenario 1: stays pending after timeout and accepts a success plus its one-hour duplicate", async () => {
    const applicationId = randomUUID();
    const payment = createPayment();
    mockFindApplicationForPayment.mockResolvedValue({
      id: applicationId,
      status: "SUBMITTED",
      feeWaiverEligible: false,
    });
    mockCreateOrGetPayment.mockResolvedValue({
      ...payment,
      applicationId,
      currency: "INR",
    });

    const initiated = await initiatePayment(applicationId);

    expect(initiated.amountPaisa).toBe(50000);
    expect(initiated.status).toBe("PENDING");
    expect(initiated.paymentId).toBe(payment.id);
    expect(mockCreateOrGetPayment).toHaveBeenCalledWith(
      expect.objectContaining({
        applicationId,
        amountPaisa: 50000,
        status: "PENDING",
      })
    );

    const timeout = Object.assign(new Error("status query timed out"), {
      name: "TimeoutError",
    });
    jest.spyOn(globalThis, "fetch").mockRejectedValue(timeout);

    const timedOutResult = await getPaymentStatus(initiated.paymentId);

    expect(timedOutResult.statusQueryTimedOut).toBe(true);
    expect(timedOutResult.payment.status).toBe("PENDING");
    expect(mockEvents.size).toBe(0);
    expect(mockReconcilePaymentStatus).not.toHaveBeenCalled();

    jest.restoreAllMocks();
    const callbackDeliveries: Array<{
      body: string;
      event: CallbackInput;
      duplicate: boolean;
      acknowledgement: string;
    }> = [];

    jest.useFakeTimers({ doNotFake: ["nextTick", "setImmediate"] });
    const callbackFetch = jest
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (_input, init) => {
        const body = String(init?.body);
        const event = JSON.parse(body) as CallbackInput;
        const signature = new Headers(init?.headers).get(
          "x-gateway-signature"
        );
        if (!signature) {
          throw new Error("Gateway signature is missing");
        }

        const result = await processPaymentCallback(event, signature);
        const acknowledgement = JSON.stringify({
          success: true,
          duplicate: result.duplicate,
        });
        callbackDeliveries.push({
          body,
          event,
          duplicate: result.duplicate,
          acknowledgement,
        });
        return new Response(acknowledgement, { status: 200 });
      });

    const response = await postSimulatorJson(
      `${simulatorApiUrl}/${payment.gatewayOrderId}/simulate`,
      {
        paymentId: initiated.paymentId,
        amountPaisa: payment.amountPaisa,
        eventType: "PAYMENT_SUCCEEDED",
        deliveryDelaysMs: [0, 3_600_000],
      }
    );
    const simulationResult = JSON.parse(response.body) as {
      responses: Array<{ status: number; body: string }>;
      scheduledDeliveries: number;
    };

    expect(response.statusCode).toBe(200);
    expect(simulationResult.responses).toHaveLength(1);
    expect(simulationResult.scheduledDeliveries).toBe(1);
    expect(callbackFetch).toHaveBeenCalledTimes(1);
    expect(callbackDeliveries[0].duplicate).toBe(false);
    expect(mockProcessGatewayEvent).toHaveBeenCalledTimes(1);
    expect(mockEvents.size).toBe(1);
    expect(payment.status).toBe("SUCCEEDED");

    await jest.advanceTimersByTimeAsync(3_599_999);
    expect(callbackFetch).toHaveBeenCalledTimes(1);

    await jest.advanceTimersByTimeAsync(1);

    expect(callbackFetch).toHaveBeenCalledTimes(2);
    expect(callbackDeliveries[1].body).toBe(callbackDeliveries[0].body);
    expect(callbackDeliveries[1].event.gatewayEventId).toBe(
      callbackDeliveries[0].event.gatewayEventId
    );
    expect(callbackDeliveries[1].event.gatewayPaymentId).toBe(
      callbackDeliveries[0].event.gatewayPaymentId
    );
    expect(callbackDeliveries[1].duplicate).toBe(true);
    expect(JSON.parse(callbackDeliveries[1].acknowledgement)).toMatchObject({
      success: true,
      duplicate: true,
    });
    expect(mockProcessGatewayEvent).toHaveBeenCalledTimes(2);
    expect(mockEvents.size).toBe(1);
    expect(payment.status).toBe("SUCCEEDED");
  });

  it("does not create duplicate events for repeated status queries", async () => {
    const payment = createPayment();
    await setGatewayStatus(payment, "SUCCEEDED", "stable-gateway-event-id");

    await getPaymentStatus(payment.id);
    await getPaymentStatus(payment.id);

    expect(mockReconcilePaymentStatus).toHaveBeenCalledTimes(2);
    expect(mockEvents.size).toBe(1);
  });

  it("does not downgrade a succeeded payment for a stale FAILED status", async () => {
    const payment = createPayment("SUCCEEDED");
    const gatewayPaymentId = await setGatewayStatus(payment, "FAILED");
    payment.gatewayPaymentId = gatewayPaymentId;
    mockEvents.set("confirmed-success-event", payment.id);

    const result = await getPaymentStatus(payment.id);

    expect(result.payment.status).toBe("SUCCEEDED");
    expect(result.gatewayStatus).toBe("FAILED");
    expect(mockReconcilePaymentStatus).not.toHaveBeenCalled();
    expect(mockEvents.size).toBe(1);
  });

  it("rejects a gateway response that does not match the payment", async () => {
    const payment = createPayment();
    await setGatewayStatus(payment, "SUCCEEDED");
    const fetchSpy = jest.spyOn(globalThis, "fetch");

    fetchSpy.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          gatewayOrderId: payment.gatewayOrderId,
          status: "SUCCEEDED",
          gatewayEventId: randomUUID(),
          paymentId: randomUUID(),
          gatewayPaymentId: randomUUID(),
          amountPaisa: payment.amountPaisa,
        }),
        { status: 200 }
      )
    );

    await expect(getPaymentStatus(payment.id)).rejects.toBeInstanceOf(
      GatewayStatusUnavailableError
    );
    expect(mockReconcilePaymentStatus).not.toHaveBeenCalled();
  });
});
