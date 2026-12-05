import {
  allocateApplicationBatch,
  findSubmittedApplicationBatch,
  recordUnallocatedBatch,
  withAllocationLock,
  type AllocationCandidate,
  type AllocationCursor,
} from "../apps/candidate-service/src/repositories/allocation.repository";
import { allocateSubmittedApplications } from "../apps/candidate-service/src/services/allocation.service";

jest.mock("../apps/candidate-service/src/repositories/allocation.repository", () => ({
  withAllocationLock: jest.fn((operation: () => Promise<unknown>) => operation()),
  findSubmittedApplicationBatch: jest.fn(),
  allocateApplicationBatch: jest.fn(),
  recordUnallocatedBatch: jest.fn(),
}));

interface TestCandidate extends AllocationCandidate {
  status: "SUBMITTED";
}

interface TestSeat {
  id: string;
  district: string;
  centreId: string;
  day: number;
  shift: number;
  seatNumber: number;
  groundFloorCompatible: boolean;
  scribeAvailable: boolean;
}

interface TestAllocation {
  seatId?: string;
  status: "ALLOCATED" | "UNALLOCATED";
  preferenceRank?: number;
  failureReason?: string;
}

const compareCandidates = (
  left: Pick<AllocationCandidate, "id" | "submittedAt">,
  right: Pick<AllocationCandidate, "id" | "submittedAt">
) => {
  if (left.submittedAt && right.submittedAt) {
    return (
      left.submittedAt.getTime() - right.submittedAt.getTime() ||
      left.id.localeCompare(right.id)
    );
  }
  if (left.submittedAt) return -1;
  if (right.submittedAt) return 1;
  return left.id.localeCompare(right.id);
};

const compareSeats = (left: TestSeat, right: TestSeat) =>
  left.centreId.localeCompare(right.centreId) ||
  left.day - right.day ||
  left.shift - right.shift ||
  left.seatNumber - right.seatNumber ||
  left.id.localeCompare(right.id);

const createCandidate = (
  id: string,
  overrides: Partial<AllocationCandidate> = {}
): TestCandidate => ({
  id,
  districtPreference1: "North",
  districtPreference2: "Central",
  districtPreference3: "South",
  requiresGroundFloor: false,
  requiresScribe: false,
  submittedAt: new Date("2026-01-01T10:00:00.000Z"),
  feeWaiverEligible: false,
  payment: { status: "SUCCEEDED" },
  status: "SUBMITTED",
  ...overrides,
});

const createSeat = (
  id: string,
  overrides: Partial<TestSeat> = {}
): TestSeat => ({
  id,
  district: "North",
  centreId: "centre-1",
  day: 1,
  shift: 1,
  seatNumber: 1,
  groundFloorCompatible: false,
  scribeAvailable: false,
  ...overrides,
});

const configureRepository = (
  candidates: TestCandidate[],
  seats: TestSeat[],
  batchSize = 250
) => {
  const allocations = new Map<string, TestAllocation>();

  jest.mocked(findSubmittedApplicationBatch).mockImplementation(
    async (snapshotAt: Date, cursor: AllocationCursor | undefined, take: number) => {
      const eligible = candidates
        .filter(
          (candidate) =>
            allocations.get(candidate.id)?.status !== "ALLOCATED" &&
            (!candidate.submittedAt ||
              candidate.submittedAt.getTime() <= snapshotAt.getTime())
        )
        .sort(compareCandidates)
        .filter((candidate) => {
          if (!cursor) return true;
          return (
            compareCandidates(candidate, cursor) > 0
          );
        });
      return eligible.slice(0, Math.min(take, batchSize));
    }
  );

  jest.mocked(allocateApplicationBatch).mockImplementation(
    async (batch: AllocationCandidate[], preferenceRank: 1 | 2 | 3) => {
      let count = 0;
      for (const candidate of batch) {
        if (
          !candidate.submittedAt ||
          (candidate.payment?.status !== "SUCCEEDED" &&
            !(candidate.feeWaiverEligible &&
              candidate.payment?.status === "WAIVED")) ||
          allocations.get(candidate.id)?.status === "ALLOCATED"
        ) {
          continue;
        }
        const district = [
          candidate.districtPreference1,
          candidate.districtPreference2,
          candidate.districtPreference3,
        ][preferenceRank - 1];
        const availableSeats = seats
          .filter(
            (seat) =>
              !Array.from(allocations.values()).some(
                (allocation) => allocation.seatId === seat.id
              ) &&
              seat.district === district &&
              (!candidate.requiresGroundFloor ||
                seat.groundFloorCompatible) &&
              (!candidate.requiresScribe || seat.scribeAvailable)
          )
          .sort((left, right) => {
            if (!candidate.requiresGroundFloor) {
              const floorOrder =
                Number(left.groundFloorCompatible) -
                Number(right.groundFloorCompatible);
              if (floorOrder) return floorOrder;
            }
            if (!candidate.requiresScribe) {
              const scribeOrder =
                Number(left.scribeAvailable) - Number(right.scribeAvailable);
              if (scribeOrder) return scribeOrder;
            }
            return compareSeats(left, right);
          });
        const seat = availableSeats[0];
        if (!seat) continue;

        allocations.set(candidate.id, {
          seatId: seat.id,
          status: "ALLOCATED",
          preferenceRank,
        });
        count += 1;
      }
      return count;
    }
  );

  jest.mocked(recordUnallocatedBatch).mockImplementation(
    async (batch: AllocationCandidate[]) => {
      let count = 0;
      for (const candidate of batch) {
        const existing = allocations.get(candidate.id);
        const reason = !candidate.submittedAt
          ? "MISSING_SUBMITTED_AT"
          : candidate.payment?.status === "PENDING"
            ? "PAYMENT_PENDING"
            : candidate.payment?.status === "FAILED"
              ? "PAYMENT_FAILED"
              : candidate.payment?.status === "WAIVED" &&
                  !candidate.feeWaiverEligible
                ? "FEE_WAIVER_NOT_ELIGIBLE"
                : candidate.payment?.status === "SUCCEEDED" ||
                    (candidate.payment?.status === "WAIVED" &&
                      candidate.feeWaiverEligible)
                  ? "NO_COMPATIBLE_SEAT_IN_PREFERRED_DISTRICTS"
                  : "PAYMENT_MISSING";
        if (existing?.status === "ALLOCATED") continue;
        allocations.set(candidate.id, {
          status: "UNALLOCATED",
          failureReason: reason,
        });
        if (!existing) count += 1;
      }
      return { count };
    }
  );

  return allocations;
};

describe("deterministic application allocation", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("tries district preferences in order", async () => {
    const allocations = configureRepository(
      [
        createCandidate("first", {
          districtPreference1: "North",
          districtPreference2: "Central",
          districtPreference3: "South",
        }),
        createCandidate("second", {
          districtPreference1: "West",
          districtPreference2: "Central",
          districtPreference3: "South",
        }),
        createCandidate("third", {
          districtPreference1: "West",
          districtPreference2: "East",
          districtPreference3: "South",
        }),
      ],
      [
        createSeat("north", { district: "North" }),
        createSeat("central", { district: "Central" }),
        createSeat("south", { district: "South" }),
      ]
    );

    await allocateSubmittedApplications();

    expect(allocations.get("first")).toMatchObject({
      seatId: "north",
      preferenceRank: 1,
      status: "ALLOCATED",
    });
    expect(allocations.get("second")).toMatchObject({
      seatId: "central",
      preferenceRank: 2,
      status: "ALLOCATED",
    });
    expect(allocations.get("third")).toMatchObject({
      seatId: "south",
      preferenceRank: 3,
      status: "ALLOCATED",
    });
  });

  it("allocates by submission time, then application ID", async () => {
    const allocations = configureRepository(
      [
        createCandidate("later", {
          submittedAt: new Date("2026-01-02T10:00:00.000Z"),
        }),
        createCandidate("z-tie"),
        createCandidate("a-tie"),
      ],
      [createSeat("only-seat")]
    );

    await allocateSubmittedApplications();

    expect(allocations.get("a-tie")).toMatchObject({ status: "ALLOCATED" });
    expect(allocations.get("z-tie")).toMatchObject({
      status: "UNALLOCATED",
    });
    expect(allocations.get("later")).toMatchObject({
      status: "UNALLOCATED",
    });
  });

  it("honours ground-floor, scribe, and combined accessibility needs", async () => {
    const allocations = configureRepository(
      [
        createCandidate("floor", { requiresGroundFloor: true }),
        createCandidate("scribe", { requiresScribe: true }),
        createCandidate("both", {
          requiresGroundFloor: true,
          requiresScribe: true,
        }),
      ],
      [
        createSeat("regular"),
        createSeat("floor-only", { groundFloorCompatible: true }),
        createSeat("scribe-only", { scribeAvailable: true }),
        createSeat("accessible", {
          groundFloorCompatible: true,
          scribeAvailable: true,
        }),
      ]
    );

    await allocateSubmittedApplications();

    expect(allocations.get("floor")?.seatId).toBe("floor-only");
    expect(allocations.get("scribe")?.seatId).toBe("scribe-only");
    expect(allocations.get("both")?.seatId).toBe("accessible");
  });

  it("never exceeds capacity and records insufficient capacity", async () => {
    const allocations = configureRepository(
      [createCandidate("one"), createCandidate("two")],
      [createSeat("single-seat")]
    );

    await allocateSubmittedApplications();

    const assigned = Array.from(allocations.values()).filter(
      (allocation) => allocation.status === "ALLOCATED"
    );
    expect(assigned).toHaveLength(1);
    expect(allocations.get("two")).toMatchObject({
      status: "UNALLOCATED",
      failureReason: "NO_COMPATIBLE_SEAT_IN_PREFERRED_DISTRICTS",
    });
  });

  it("is idempotent when rerun with the same applications and seats", async () => {
    const allocations = configureRepository(
      [createCandidate("one"), createCandidate("two")],
      [
        createSeat("seat-1", { seatNumber: 1 }),
        createSeat("seat-2", { seatNumber: 2 }),
      ]
    );

    await allocateSubmittedApplications();
    const firstRun = Array.from(allocations.entries());
    await allocateSubmittedApplications();

    expect(Array.from(allocations.entries())).toEqual(firstRun);
    expect(new Set(firstRun.map(([, allocation]) => allocation.seatId)).size).toBe(2);
  });

  it("marks applications without a submission timestamp as unallocated", async () => {
    const allocations = configureRepository(
      [createCandidate("missing-time", { submittedAt: null })],
      []
    );

    await allocateSubmittedApplications();

    expect(allocations.get("missing-time")).toMatchObject({
      status: "UNALLOCATED",
      failureReason: "MISSING_SUBMITTED_AT",
    });
  });

  it("can safely retry previously unallocated applications after capacity is added", async () => {
    const seats: TestSeat[] = [];
    const allocations = configureRepository([createCandidate("waiting")], seats);

    await allocateSubmittedApplications();
    expect(allocations.get("waiting")).toMatchObject({
      status: "UNALLOCATED",
    });

    seats.push(createSeat("added-seat"));
    await allocateSubmittedApplications();

    expect(allocations.get("waiting")).toMatchObject({
      seatId: "added-seat",
      status: "ALLOCATED",
      preferenceRank: 1,
    });
  });
});
