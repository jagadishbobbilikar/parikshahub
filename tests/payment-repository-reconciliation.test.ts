interface PaymentRow {
  id: string;
  gatewayOrderId: string;
  amountPaisa: number;
  status: "PENDING" | "SUCCEEDED" | "FAILED" | "WAIVED";
  gatewayPaymentId: string | null;
  paidAt: Date | null;
}

const mockEventRows = new Map<string, Record<string, unknown>>();
let mockPaymentRow: PaymentRow;

const mockTransactionClient = {
  payment: {
    findUnique: jest.fn(),
    updateMany: jest.fn(),
    findUniqueOrThrow: jest.fn(),
  },
  paymentEvent: {
    upsert: jest.fn(),
  },
};
const mockTransaction = jest.fn();

jest.mock(
  "../apps/candidate-service/src/config/database",
  () => ({
    prisma: {
      $transaction: (
        callback: (transaction: typeof mockTransactionClient) => Promise<unknown>
      ) => mockTransaction(callback),
    },
  })
);

import { reconcilePaymentStatus } from "../apps/candidate-service/src/repositories/payment.repository";

describe("payment status repository reconciliation", () => {
  beforeEach(() => {
    mockEventRows.clear();
    mockPaymentRow = {
      id: "payment-123",
      gatewayOrderId: "order-123",
      amountPaisa: 50000,
      status: "PENDING",
      gatewayPaymentId: null,
      paidAt: null,
    };
    jest.clearAllMocks();

    mockTransaction.mockImplementation(
      async (
        callback: (transaction: typeof mockTransactionClient) => Promise<unknown>
      ) => callback(mockTransactionClient)
    );
    mockTransactionClient.payment.findUnique.mockImplementation(async () => ({
      ...mockPaymentRow,
    }));
    mockTransactionClient.payment.updateMany.mockImplementation(
      async (args: {
        where: {
          status:
            | "PENDING"
            | { in: Array<"PENDING" | "FAILED"> };
        };
        data: Partial<PaymentRow>;
      }) => {
        const currentStatus = mockPaymentRow.status;
        const matches =
          args.where.status === currentStatus ||
          (typeof args.where.status === "object" &&
            args.where.status.in.includes(currentStatus as "PENDING" | "FAILED"));
        if (matches) {
          Object.assign(mockPaymentRow, args.data);
          return { count: 1 };
        }
        return { count: 0 };
      }
    );
    mockTransactionClient.payment.findUniqueOrThrow.mockImplementation(
      async () => ({ ...mockPaymentRow })
    );
    mockTransactionClient.paymentEvent.upsert.mockImplementation(
      async (args: {
        where: { gatewayEventId: string };
        create: Record<string, unknown>;
      }) => {
        const existing = mockEventRows.get(args.where.gatewayEventId);
        if (existing) {
          return existing;
        }
        mockEventRows.set(args.where.gatewayEventId, args.create);
        return args.create;
      }
    );
  });

  it("uses the gateway event ID as an idempotent key for duplicate queries", async () => {
    const status = {
      gatewayEventId: "gateway-event-123",
      paymentId: "payment-123",
      gatewayOrderId: "order-123",
      gatewayPaymentId: "gateway-payment-123",
      amountPaisa: 50000,
      status: "SUCCEEDED" as const,
    };

    const first = await reconcilePaymentStatus("payment-123", status);
    const second = await reconcilePaymentStatus("payment-123", status);

    expect(first.status).toBe("SUCCEEDED");
    expect(second.status).toBe("SUCCEEDED");
    expect(mockEventRows.size).toBe(1);
    expect(mockTransactionClient.paymentEvent.upsert).toHaveBeenCalledTimes(2);
  });

  it("does not persist a stale failure event over an already succeeded payment", async () => {
    mockPaymentRow.status = "SUCCEEDED";
    mockPaymentRow.gatewayPaymentId = "gateway-payment-123";
    const status = {
      gatewayEventId: "stale-failure-event",
      paymentId: "payment-123",
      gatewayOrderId: "order-123",
      gatewayPaymentId: "gateway-payment-123",
      amountPaisa: 50000,
      status: "FAILED" as const,
    };

    const result = await reconcilePaymentStatus("payment-123", status);

    expect(result.status).toBe("SUCCEEDED");
    expect(mockTransactionClient.payment.updateMany).not.toHaveBeenCalled();
    expect(mockTransactionClient.paymentEvent.upsert).not.toHaveBeenCalled();
    expect(mockEventRows.size).toBe(0);
  });
});
