import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { resolve } from "node:path";
import { config } from "dotenv";
import type { Express } from "express";
import { createGatewaySimulatorServer } from "../simulators/payment-gateway/src/server";
import type { CallbackResponse, GatewayCallback, SimulationResult } from "../simulators/payment-gateway/src";

const oneHourMs = 3_600_000;

const listen = async (server: Server): Promise<string> => {
  await new Promise<void>((resolveListening, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolveListening);
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return `http://127.0.0.1:${address.port}`;
};

const request = async <T>(base: string, route: string, status: number, method = "GET", body?: object) => {
  const response = await fetch(base + route, {
    method,
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15_000),
  });
  assert.equal(response.status, status, `${method} ${route} returned HTTP ${response.status}`);
  return await response.json() as T;
};

const assertDelivery = (response: CallbackResponse, duplicate: boolean) => {
  assert.equal(response.status, 200);
  const body = JSON.parse(response.body) as { success: boolean; duplicate: boolean };
  assert.equal(body.success, true);
  assert.equal(body.duplicate, duplicate);
};

interface InitiatedPayment {
  paymentId: string;
  gatewayOrderId: string;
  amountPaisa: number;
  status: string;
}

interface ClockResponse {
  nowMs: number;
  deliveries: Array<CallbackResponse & { deliveredAtMs: number }>;
  pendingDeliveries: number;
}

const main = async () => {
  config({ path: process.env.DOTENV_CONFIG_PATH ?? resolve(__dirname, "../apps/candidate-service/.env") });
  assert.ok(process.env.DATABASE_URL, "DATABASE_URL is required");
  const { default: app } = require("../apps/candidate-service/src/app") as { default: Express };
  const { prisma, pool } = await import("../apps/candidate-service/src/config/database.js");
  const apiServer = createServer(app);
  const gatewayServer = createGatewaySimulatorServer({ manualClock: true });
  try {
    const api = await listen(apiServer);
    const gateway = await listen(gatewayServer);
    process.env.GATEWAY_WEBHOOK_SECRET = randomBytes(32).toString("hex");
    process.env.PAYMENT_GATEWAY_STATUS_URL = gateway + "/api/gateway/orders";
    process.env.PAYMENT_GATEWAY_CALLBACK_URL = api + "/api/payments/callback";
    const fixture = randomUUID();
    const { data: candidate } = await request<{ data: { id: string } }>(api, "/api/candidates/register", 201, "POST", {
      fullName: "Scenario 1 Test Applicant",
      email: `scenario1-runner-${fixture}@example.invalid`,
      mobile: `scenario1-${fixture}`,
      dateOfBirth: "2000-01-01",
    });
    const { data: application } = await request<{ data: { id: string } }>(api, "/api/applications/submit", 201, "POST", {
      candidateId: candidate.id,
      districtPreference1: "Scenario 1 Fixture Alpha",
      districtPreference2: "Scenario 1 Fixture Beta",
      districtPreference3: "Scenario 1 Fixture Gamma",
      requiresGroundFloor: false,
      requiresScribe: false,
    });
    const initiate = () => request<{ data: InitiatedPayment }>(api, "/api/payments/initiate", 201, "POST", {
      applicationId: application.id,
    });
    const { data: payment } = await initiate();
    assert.equal(payment.amountPaisa, 50_000);
    assert.equal(payment.status, "PENDING");
    assert.deepEqual((await initiate()).data, payment);
    const paymentRoute = `/api/payments/${payment.paymentId}/status`;
    const order = `/api/gateway/orders/${payment.gatewayOrderId}`;
    const readPayment = () => prisma.payment.findUniqueOrThrow({
      where: { applicationId: application.id },
      include: { events: true, application: { select: { status: true, candidateId: true } } },
    });
    const readCharges = async () =>
      (await request<{ charges: GatewayCallback[] }>(gateway, order + "/charges", 200)).charges;

    await request(gateway, order + "/status", 200, "PUT", { status: "PENDING" });
    await request(gateway, order + "/fault", 200, "PUT", { statusDelayMs: 5_500 });
    const pending = await readPayment();
    const timeout = await request<{ success: boolean; data: { gatewayStatus: string; payment: { status: string } } }>(
      api, paymentRoute, 504
    );
    assert.equal(timeout.success, false);
    assert.equal(timeout.data.gatewayStatus, "UNKNOWN");
    assert.equal(timeout.data.payment.status, "PENDING");
    assert.deepEqual(await readPayment(), pending, "Timeout changed persisted payment state");
    assert.equal(pending.events.length, 0);
    assert.deepEqual(await readCharges(), []);
    await request(gateway, order + "/fault", 200, "PUT", { statusDelayMs: 0 });

    const success = await request<SimulationResult>(gateway, order + "/simulate", 200, "POST", {
      paymentId: payment.paymentId,
      amountPaisa: payment.amountPaisa,
      eventType: "PAYMENT_SUCCEEDED",
      deliveryDelaysMs: [0, oneHourMs],
    });
    assert.equal(success.responses.length, 1);
    assert.equal(success.scheduledDeliveries, 1);
    assertDelivery(success.responses[0], false);
    assert.deepEqual(await readCharges(), [success.callback]);
    const paid = await readPayment();
    assert.equal(paid.status, "SUCCEEDED");
    assert.equal(paid.amountPaisa, 50_000);
    assert.equal(paid.currency, "INR");
    assert.ok(paid.paidAt);
    assert.equal(paid.gatewayPaymentId, success.callback.gatewayPaymentId);
    assert.deepEqual(paid.application, { status: "SUBMITTED", candidateId: candidate.id });
    assert.equal(paid.events.length, 1);
    assert.equal(paid.events[0].eventType, "PAYMENT_SUCCEEDED");
    assert.equal(paid.events[0].gatewayEventId, success.callback.gatewayEventId);
    assert.deepEqual(paid.events[0].payload, success.callback);

    const advance = (milliseconds: number) => request<ClockResponse>(
      gateway, "/api/gateway/clock/advance", 200, "POST", { milliseconds }
    );
    assert.deepEqual(await advance(oneHourMs - 1), {
      nowMs: oneHourMs - 1, deliveries: [], pendingDeliveries: 1,
    });
    const late = await advance(1);
    assert.equal(late.nowMs, oneHourMs);
    assert.equal(late.pendingDeliveries, 0);
    assert.equal(late.deliveries.length, 1);
    assert.equal(late.deliveries[0].deliveredAtMs, oneHourMs);
    assertDelivery(late.deliveries[0], true);
    assert.deepEqual(await readPayment(), paid, "Late callback changed the payment or event history");
    assert.deepEqual(await readCharges(), [success.callback]);
    assert.equal(await prisma.payment.count({ where: { applicationId: application.id } }), 1);
    assert.deepEqual((await initiate()).data, { ...payment, status: "SUCCEEDED" });
    const reconciled = await request<{ data: { gatewayStatus: string; payment: { status: string } } }>(
      api, paymentRoute, 200
    );
    assert.equal(reconciled.data.gatewayStatus, "SUCCEEDED");
    assert.equal(reconciled.data.payment.status, "SUCCEEDED");
    assert.deepEqual(await readPayment(), paid, "Status reconciliation created a duplicate change");
    console.log(JSON.stringify({
      applicationId: application.id, timeoutHttpStatus: 504, delayedCallbackMs: oneHourMs,
      successfulCharges: 1, amountPaisa: paid.amountPaisa, paymentRows: 1,
      paymentEvents: paid.events.length, callbacks: 2, duplicatesAcknowledged: 1,
      paymentStatus: paid.status,
    }));
  } finally {
    for (const server of [gatewayServer, apiServer]) {
      await new Promise<void>(resolveClose => server.close(() => resolveClose()));
    }
    await prisma.$disconnect();
    await pool.end().catch(() => {});
  }
};

main().catch((error: unknown) => {
  const code = error instanceof Error && "code" in error && typeof error.code === "string" && /^P\d{4}$/.test(error.code)
    ? ` (${error.code})` : "";
  console.error(error instanceof assert.AssertionError ? error.message : `Scenario 1 runner failed${code}`);
  process.exitCode = 1;
});
