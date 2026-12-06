import { Router } from "express";
import { prisma } from "../config/database";
import { requireCandidateAccess } from "../middleware/candidate-access.middleware";
import { requireScenario10Admin } from "../middleware/scenario10-admin.middleware";
import { submitApplication } from "../services/application.service";
import { GatewayStatusUnavailableError, getPaymentStatus, initiatePayment } from "../services/payment.service";
import { enqueueAllocatedApplications } from "../../../../workers/admit-card-worker/src/jobs";

const router = Router();

const lookupCandidateApplication = (candidateId: string) => prisma.application.findUnique({
  where: { candidateId },
  select: {
    id: true, applicationNumber: true, status: true, submittedAt: true,
    districtPreference1: true, districtPreference2: true, districtPreference3: true,
    requiresGroundFloor: true, requiresScribe: true, feeWaiverEligible: true,
    payment: { select: { id: true, status: true, amountPaisa: true, currency: true, paidAt: true } },
    allocation: {
      select: {
        status: true, preferenceRank: true, failureReason: true,
        seat: { select: {
          seatNumber: true, groundFloorCompatible: true, scribeAvailable: true,
          centreSession: { select: {
            centre: { select: { name: true, district: { select: { name: true } } } },
            session: { select: { dayNumber: true, shiftNumber: true } },
          } },
        } },
      },
    },
  },
});

router.get("/districts", async (_request, response) => {
  const districts = await prisma.examinationDistrict.findMany({
    select: { name: true }, orderBy: { name: "asc" },
  });
  response.json({ success: true, data: districts.map(({ name }) => name) });
});

router.get("/candidate/application", requireCandidateAccess, async (request, response) => {
  response.json({ success: true, data: await lookupCandidateApplication(request.candidateId!) });
});

router.post("/candidate/application", requireCandidateAccess, async (request, response) => {
  const body = request.body ?? {};
  const { districtPreference1, districtPreference2, districtPreference3, requiresGroundFloor, requiresScribe } = body;
  const districts = [districtPreference1, districtPreference2, districtPreference3];
  if (districts.some(district => typeof district !== "string" || !district.trim() || district.length > 120) ||
      new Set(districts.map(district => district.trim())).size !== 3 ||
      typeof requiresGroundFloor !== "boolean" || typeof requiresScribe !== "boolean") {
    response.status(400).json({ success: false, message: "Enter three different district preferences and specify accessibility needs." });
    return;
  }
  try {
    await submitApplication({
      candidateId: request.candidateId!, districtPreference1, districtPreference2, districtPreference3,
      requiresGroundFloor, requiresScribe,
    });
    response.status(201).json({ success: true, data: await lookupCandidateApplication(request.candidateId!) });
  } catch (error) {
    if (error instanceof Error && (error.message === "Application already submitted" ||
        ("code" in error && error.code === "P2002" && await lookupCandidateApplication(request.candidateId!)))) {
      response.status(409).json({ success: false, message: "Your application is already submitted." });
      return;
    }
    throw error;
  }
});

router.post("/candidate/payment", requireCandidateAccess, async (request, response) => {
  const application = await lookupCandidateApplication(request.candidateId!);
  if (!application || application.status !== "SUBMITTED") {
    response.status(409).json({ success: false, message: "Submit an application before initiating payment." });
    return;
  }
  await initiatePayment(application.id);
  response.status(201).json({ success: true, data: (await lookupCandidateApplication(request.candidateId!))?.payment });
});

router.get("/candidate/payment", requireCandidateAccess, async (request, response) => {
  const application = await lookupCandidateApplication(request.candidateId!);
  if (!application?.payment) {
    response.status(404).json({ success: false, message: "No payment has been initiated." });
    return;
  }
  try {
    const status = await getPaymentStatus(application.payment.id);
    const { id, status: state, currency, amountPaisa, paidAt } = status.payment;
    response.status(status.statusQueryTimedOut ? 504 : 200).json({
      success: !status.statusQueryTimedOut,
      data: { id, status: state, currency, amountPaisa, paidAt, gatewayStatus: status.gatewayStatus },
      ...(status.statusQueryTimedOut && { message: "The gateway timed out. Your payment status is unchanged." }),
    });
  } catch (error) {
    if (error instanceof GatewayStatusUnavailableError) {
      response.status(502).json({ success: false, message: "The payment gateway is temporarily unavailable." });
      return;
    }
    throw error;
  }
});

router.get("/features", (_request, response) => {
  response.json({ success: true, data: { demoPayments: process.env.ENABLE_DEMO_PAYMENTS === "true" } });
});

router.post("/candidate/payment/demo", requireCandidateAccess, async (request, response) => {
  if (process.env.ENABLE_DEMO_PAYMENTS !== "true") {
    response.sendStatus(404);
    return;
  }
  const payment = await prisma.payment.findFirst({
    where: { application: { candidateId: request.candidateId! } },
    select: { id: true, gatewayOrderId: true, amountPaisa: true, status: true },
  });
  if (!payment || payment.status !== "PENDING") {
    response.status(409).json({ success: false, message: "A pending payment is required." });
    return;
  }
  const gateway = (process.env.PAYMENT_GATEWAY_STATUS_URL ?? "http://localhost:3002/api/gateway/orders").replace(/\/+$/, "");
  try {
    const result = await fetch(`${gateway}/${encodeURIComponent(payment.gatewayOrderId)}/simulate`, {
      method: "POST", headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(10_000),
      body: JSON.stringify({ paymentId: payment.id, amountPaisa: payment.amountPaisa, eventType: "PAYMENT_SUCCEEDED" }),
    });
    await result.arrayBuffer();
    if (!result.ok) throw new Error("Payment simulator unavailable");
  } catch {
    response.status(502).json({ success: false, message: "The simulator did not confirm the payment. Refresh its status before retrying." });
    return;
  }
  response.json({ success: true, data: (await lookupCandidateApplication(request.candidateId!))?.payment });
});

router.use("/admin", requireScenario10Admin);

router.get("/admin/operations", async (_request, response) => {
  const [applications, capacity, allocations, admitRuns] = await Promise.all([
    prisma.application.count({ where: { status: "SUBMITTED" } }),
    prisma.examSeat.count(),
    prisma.applicationAllocation.groupBy({ by: ["status"], _count: { _all: true } }),
    prisma.admitCardGenerationRun.findMany({ orderBy: { createdAt: "desc" }, take: 25 }),
  ]);
  response.json({ success: true, data: {
    applications, capacity,
    allocated: allocations.find(row => row.status === "ALLOCATED")?._count._all ?? 0,
    unallocated: allocations.find(row => row.status === "UNALLOCATED")?._count._all ?? 0,
    admitRuns,
  } });
});

router.post("/admin/admit-cards/enqueue", async (_request, response) => {
  response.status(202).json({ success: true, data: await enqueueAllocatedApplications() });
});

router.get("/admin/sessions", async (_request, response) => {
  const sessions = await prisma.examSession.findMany({
    orderBy: [{ dayNumber: "asc" }, { shiftNumber: "asc" }],
    select: {
      id: true, dayNumber: true, shiftNumber: true,
      _count: { select: { answerSheets: true } },
      answerKeyVersions: { select: { id: true, versionNumber: true, revisionReason: true }, orderBy: { versionNumber: "desc" } },
      normalizationStatistics: { select: {
        normalizationVersion: { select: { id: true, versionNumber: true, reason: true } },
      }, orderBy: { normalizationVersion: { versionNumber: "desc" } } },
      scoringRuns: { orderBy: { createdAt: "desc" }, take: 25 },
    },
  });
  response.json({ success: true, data: sessions });
});

router.use(((error, _request, response, _next) => {
  console.error("Portal request failed:", error instanceof Error ? error.name : "Unknown error");
  response.status(500).json({ success: false, message: "The service could not complete this request. Try again shortly." });
}) satisfies import("express").ErrorRequestHandler);

export default router;
