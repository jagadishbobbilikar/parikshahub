import { pool, prisma } from "../config/database";

export interface AllocationCandidate {
  id: string;
  districtPreference1: string;
  districtPreference2: string;
  districtPreference3: string;
  requiresGroundFloor: boolean;
  requiresScribe: boolean;
  submittedAt: Date | null;
  feeWaiverEligible: boolean;
  payment: { status: "PENDING" | "SUCCEEDED" | "FAILED" | "WAIVED" } | null;
}

export interface AllocationCursor {
  id: string;
  submittedAt: Date | null;
}

const ALLOCATION_LOCK_KEYS = [20261205, 2];

export const withAllocationLock = async <T>(
  operation: () => Promise<T>
): Promise<T> => {
  const connection = await pool.connect();
  let acquired = false;

  try {
    await connection.query(
      "SELECT pg_advisory_lock($1, $2)",
      ALLOCATION_LOCK_KEYS
    );
    acquired = true;
    return await operation();
  } finally {
    try {
      if (acquired) {
        await connection.query(
          "SELECT pg_advisory_unlock($1, $2)",
          ALLOCATION_LOCK_KEYS
        );
      }
    } finally {
      connection.release();
    }
  }
};

const getCursorCondition = (cursor: AllocationCursor) => {
  if (cursor.submittedAt === null) {
    return {
      submittedAt: null,
      id: { gt: cursor.id },
    };
  }

  return {
    OR: [
      { submittedAt: { gt: cursor.submittedAt } },
      { submittedAt: cursor.submittedAt, id: { gt: cursor.id } },
      { submittedAt: null },
    ],
  };
};

const applicationSelect = {
  id: true,
  districtPreference1: true,
  districtPreference2: true,
  districtPreference3: true,
  requiresGroundFloor: true,
  requiresScribe: true,
  submittedAt: true,
  feeWaiverEligible: true,
  payment: { select: { status: true } },
} as const;

const isPaymentEligible = (candidate: AllocationCandidate) =>
  candidate.payment?.status === "SUCCEEDED" ||
  (candidate.feeWaiverEligible && candidate.payment?.status === "WAIVED");

const getUnallocatedReason = (candidate: AllocationCandidate) => {
  if (!candidate.submittedAt) {
    return "MISSING_SUBMITTED_AT";
  }

  switch (candidate.payment?.status) {
    case "SUCCEEDED":
      return "NO_COMPATIBLE_SEAT_IN_PREFERRED_DISTRICTS";
    case "WAIVED":
      return candidate.feeWaiverEligible
        ? "NO_COMPATIBLE_SEAT_IN_PREFERRED_DISTRICTS"
        : "FEE_WAIVER_NOT_ELIGIBLE";
    case "PENDING":
      return "PAYMENT_PENDING";
    case "FAILED":
      return "PAYMENT_FAILED";
    default:
      return "PAYMENT_MISSING";
  }
};

export const findSubmittedApplicationBatch = async (
  snapshotAt: Date,
  cursor: AllocationCursor | undefined,
  batchSize: number
) =>
  await prisma.application.findMany({
    where: {
      status: "SUBMITTED",
      OR: [
        { allocation: { is: null } },
        { allocation: { is: { status: "UNALLOCATED" } } },
      ],
      AND: [
        {
          OR: [
            { submittedAt: { lte: snapshotAt } },
            { submittedAt: null },
          ],
        },
        ...(cursor ? [getCursorCondition(cursor)] : []),
      ],
    },
    select: applicationSelect,
    orderBy: [
      { submittedAt: { sort: "asc", nulls: "last" } },
      { id: "asc" },
    ],
    take: batchSize,
  });

export const allocateApplicationBatch = (
  candidates: AllocationCandidate[],
  preferenceRank: 1 | 2 | 3
) =>
  prisma.$transaction(
    async (tx) => {
      let allocatedCount = 0;

      for (const candidate of candidates) {
        if (!candidate.submittedAt || !isPaymentEligible(candidate)) {
          continue;
        }

        const existingAllocation = await tx.applicationAllocation.findUnique({
          where: { applicationId: candidate.id },
          select: { id: true, status: true },
        });
        if (existingAllocation?.status === "ALLOCATED") {
          continue;
        }

        const districtPreference = [
          candidate.districtPreference1,
          candidate.districtPreference2,
          candidate.districtPreference3,
        ][preferenceRank - 1];

        const seat = await tx.examSeat.findFirst({
          where: {
            allocation: { is: null },
            centreSession: {
              centre: {
                district: { name: districtPreference },
              },
            },
            ...(candidate.requiresGroundFloor
              ? { groundFloorCompatible: true }
              : {}),
            ...(candidate.requiresScribe ? { scribeAvailable: true } : {}),
          },
          orderBy: [
            ...(!candidate.requiresGroundFloor
              ? [{ groundFloorCompatible: "asc" as const }]
              : []),
            ...(!candidate.requiresScribe
              ? [{ scribeAvailable: "asc" as const }]
              : []),
            { centreSession: { centre: { id: "asc" } } },
            { centreSession: { session: { dayNumber: "asc" } } },
            { centreSession: { session: { shiftNumber: "asc" } } },
            { seatNumber: "asc" },
            { id: "asc" },
          ],
          select: { id: true },
        });

        if (!seat) {
          continue;
        }

        const allocationData = {
          seatId: seat.id,
          status: "ALLOCATED" as const,
          preferenceRank,
          failureReason: null,
          allocatedAt: new Date(),
        };
        if (existingAllocation) {
          await tx.applicationAllocation.update({
            where: { applicationId: candidate.id },
            data: allocationData,
          });
        } else {
          await tx.applicationAllocation.create({
            data: {
              applicationId: candidate.id,
              ...allocationData,
            },
          });
        }
        allocatedCount += 1;
      }

      return allocatedCount;
    },
    { maxWait: 10_000, timeout: 120_000 }
  );

export const recordUnallocatedBatch = async (
  candidates: AllocationCandidate[]
) => {
  const data = candidates.map((candidate) => ({
    applicationId: candidate.id,
    status: "UNALLOCATED" as const,
    failureReason: getUnallocatedReason(candidate),
  }));

  return prisma.$transaction(async (tx) => {
    const result = await tx.applicationAllocation.createMany({
      data,
      skipDuplicates: true,
    });

    for (const failureReason of new Set(
      data.map((allocation) => allocation.failureReason)
    )) {
      const applicationIds = data
        .filter((allocation) => allocation.failureReason === failureReason)
        .map((allocation) => allocation.applicationId);

      await tx.applicationAllocation.updateMany({
        where: {
          applicationId: { in: applicationIds },
          status: "UNALLOCATED",
        },
        data: { failureReason },
      });
    }

    return result;
  });
};
