import { createHmac } from "node:crypto";
import {
  getGatewayCharges,
  simulateFailedPayment,
  simulateSuccessfulPayment,
  type GatewayCallback,
} from "../simulators/payment-gateway/src";

const payment = {
  paymentId: "payment-123",
  gatewayOrderId: "order-456",
  amountPaisa: 50000,
};

const mockCallbackResponse = () =>
  jest
    .spyOn(globalThis, "fetch")
    .mockImplementation(async () =>
      new Response(JSON.stringify({ success: true }), { status: 200 })
    );

describe("payment gateway simulator", () => {
  const originalSecret = process.env.GATEWAY_WEBHOOK_SECRET;

  beforeEach(() => {
    process.env.GATEWAY_WEBHOOK_SECRET = "test-webhook-secret";
  });

  afterEach(() => {
    jest.restoreAllMocks();
    if (originalSecret === undefined) {
      delete process.env.GATEWAY_WEBHOOK_SECRET;
    } else {
      process.env.GATEWAY_WEBHOOK_SECRET = originalSecret;
    }
  });

  it("sends the callback with the candidate service's HMAC format", async () => {
    const fetchMock = mockCallbackResponse();
    await simulateSuccessfulPayment(payment);

    const [url, request] = fetchMock.mock.calls[0];
    const callback = JSON.parse(String(request?.body)) as GatewayCallback;
    const signature = new Headers(request?.headers).get("x-gateway-signature");
    const signedPayload = [
      callback.gatewayEventId,
      callback.paymentId,
      callback.gatewayOrderId,
      callback.gatewayPaymentId,
      callback.amountPaisa,
      callback.eventType,
    ].join(".");
    const expectedSignature = createHmac(
      "sha256",
      "test-webhook-secret"
    )
      .update(signedPayload)
      .digest("hex");

    expect(String(url)).toBe("http://localhost:3001/api/payments/callback");
    expect(callback.eventType).toBe("PAYMENT_SUCCEEDED");
    expect(signature).toBe(expectedSignature);
  });

  it("resends the same failed callback when multiple deliveries are requested", async () => {
    const fetchMock = mockCallbackResponse();
    const result = await simulateFailedPayment(payment, { deliveries: 2 });

    expect(result.callback.eventType).toBe("PAYMENT_FAILED");
    expect(result.responses).toHaveLength(2);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0][1]?.body).toBe(
      fetchMock.mock.calls[1][1]?.body
    );
  });

  it("generates unique event and payment IDs for separate simulations", async () => {
    mockCallbackResponse();

    const successful = await simulateSuccessfulPayment(payment);
    const failed = await simulateFailedPayment(payment);

    expect(successful.callback.gatewayEventId).not.toBe(
      failed.callback.gatewayEventId
    );
    expect(successful.callback.gatewayPaymentId).not.toBe(
      failed.callback.gatewayPaymentId
    );
  });

  it("captures once when the same successful gateway order is retried", async () => {
    const fetchMock = mockCallbackResponse();
    const order = { ...payment, gatewayOrderId: "retry-success-test" };
    const first = await simulateSuccessfulPayment(order);
    const second = await simulateSuccessfulPayment(order);

    expect(second.callback).toEqual(first.callback);
    expect(getGatewayCharges(order.gatewayOrderId)).toEqual([first.callback]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
