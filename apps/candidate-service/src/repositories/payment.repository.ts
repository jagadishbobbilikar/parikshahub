import { prisma } from "../config/database";

export const findApplicationForPayment = (applicationId: string) =>
  prisma.application.findUnique({
    where: { id: applicationId },
    select: {
      id: true,
      status: true,
      feeWaiverEligible: true,
    },
  });

interface CreatePaymentInput {
  applicationId: string;
  amountPaisa: number;
  status: "PENDING" | "WAIVED";
  idempotencyKey: string;
  gatewayOrderId: string;
}

export const createOrGetPayment = (data: CreatePaymentInput) =>
  prisma.payment.upsert({
    where: { applicationId: data.applicationId },
    update: {},
    create: data,
  });

export const findPaymentById = (paymentId: string) =>
  prisma.payment.findUnique({
    where: { id: paymentId },
  });

interface GatewayEventInput {
  gatewayEventId: string;
  paymentId: string;
  gatewayOrderId: string;
  gatewayPaymentId: string;
  amountPaisa: number;
  eventType: "PAYMENT_SUCCEEDED" | "PAYMENT_FAILED";
}

export interface GatewayStatusReconciliationInput {
  gatewayEventId: string;
  paymentId: string;
  gatewayOrderId: string;
  gatewayPaymentId: string;
  amountPaisa: number;
  status: "SUCCEEDED" | "FAILED";
}

export const reconcilePaymentStatus = (
  paymentId: string,
  gatewayStatus: GatewayStatusReconciliationInput
) =>
  prisma.$transaction(async (tx) => {
    const payment = await tx.payment.findUnique({
      where: { id: paymentId },
    });

    if (!payment) {
      throw new Error("Payment not found");
    }

    if (
      payment.id !== gatewayStatus.paymentId ||
      payment.gatewayOrderId !== gatewayStatus.gatewayOrderId ||
      payment.amountPaisa !== gatewayStatus.amountPaisa ||
      (payment.gatewayPaymentId !== null &&
        payment.gatewayPaymentId !== gatewayStatus.gatewayPaymentId)
    ) {
      throw new Error("Gateway status does not match the local payment");
    }

    if (
      payment.status === "WAIVED" ||
      (payment.status === "SUCCEEDED" && gatewayStatus.status === "FAILED")
    ) {
      return payment;
    }

    if (gatewayStatus.status === "SUCCEEDED") {
      await tx.payment.updateMany({
        where: {
          id: paymentId,
          status: { in: ["PENDING", "FAILED"] },
        },
        data: {
          status: "SUCCEEDED",
          gatewayPaymentId: gatewayStatus.gatewayPaymentId,
          paidAt: new Date(),
        },
      });
    } else if (payment.status === "PENDING") {
      await tx.payment.updateMany({
        where: { id: paymentId, status: "PENDING" },
        data: { status: "FAILED" },
      });
    }

    const reconciledPayment = await tx.payment.findUniqueOrThrow({
      where: { id: paymentId },
    });

    if (
      reconciledPayment.status !== "SUCCEEDED" ||
      gatewayStatus.status === "SUCCEEDED"
    ) {
      await tx.paymentEvent.upsert({
        where: { gatewayEventId: gatewayStatus.gatewayEventId },
        create: {
          gatewayEventId: gatewayStatus.gatewayEventId,
          paymentId,
          eventType: `PAYMENT_${gatewayStatus.status}`,
          payload: {
            source: "STATUS_RECONCILIATION",
            gatewayOrderId: gatewayStatus.gatewayOrderId,
            gatewayPaymentId: gatewayStatus.gatewayPaymentId,
            amountPaisa: gatewayStatus.amountPaisa,
            status: gatewayStatus.status,
          },
        },
        update: {},
      });
    }

    return reconciledPayment;
  });

export const findPaymentEventByGatewayEventId = (gatewayEventId: string) =>
  prisma.paymentEvent.findUnique({
    where: { gatewayEventId },
  });

export const processGatewayEvent = async (data: GatewayEventInput) => {
  return prisma.$transaction(async (tx) => {
    const payment = await tx.payment.findUnique({
      where: { gatewayOrderId: data.gatewayOrderId },
    });

    if (!payment) {
      throw new Error("Payment order not found");
    }

    if (payment.id !== data.paymentId) {
      throw new Error("Payment ID does not match");
    }

    if (payment.amountPaisa !== data.amountPaisa) {
      throw new Error("Payment amount does not match");
    }

    if (
      payment.gatewayPaymentId &&
      payment.gatewayPaymentId !== data.gatewayPaymentId
    ) {
      throw new Error("Gateway payment ID does not match");
    }

    await tx.paymentEvent.create({
      data: {
        gatewayEventId: data.gatewayEventId,
        paymentId: payment.id,
        eventType: data.eventType,
        payload: {
  gatewayEventId: data.gatewayEventId,
  paymentId: data.paymentId,
  gatewayOrderId: data.gatewayOrderId,
  gatewayPaymentId: data.gatewayPaymentId,
  amountPaisa: data.amountPaisa,
  eventType: data.eventType,
},
      },
    });

    if (data.eventType === "PAYMENT_SUCCEEDED") {
      if (payment.status !== "SUCCEEDED") {
        await tx.payment.update({
          where: { id: payment.id },
          data: {
            status: "SUCCEEDED",
            gatewayPaymentId: data.gatewayPaymentId,
            paidAt: new Date(),
          },
        });
      }
    // } else if (payment.status === "PENDING") {
    //   await tx.payment.update({
    //     where: { id: payment.id },
    //     data: { status: "FAILED" },
    //   });
    // }
    } else {
  await tx.payment.updateMany({
    where: {
      id: payment.id,
      status: "PENDING",
    },
    data: {
      status: "FAILED",
    },
  });
}

    return tx.payment.findUniqueOrThrow({
      where: { id: payment.id },
    });
  });
};


