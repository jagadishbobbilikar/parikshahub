import {
  allocateApplicationBatch,
  findSubmittedApplicationBatch,
  recordUnallocatedBatch,
  withAllocationLock,
  type AllocationCandidate,
  type AllocationCursor,
} from "../repositories/allocation.repository";

const BATCH_SIZE = 250;

const nextCursor = (
  candidates: AllocationCandidate[]
): AllocationCursor | undefined => {
  const last = candidates[candidates.length - 1];
  return last ? { id: last.id, submittedAt: last.submittedAt } : undefined;
};

export interface AllocationResult {
  allocated: number;
  unallocated: number;
}

export const allocateSubmittedApplications =
  async (): Promise<AllocationResult> =>
    withAllocationLock(async () => {
      const snapshotAt = new Date();
      let allocated = 0;

      for (const preferenceRank of [1, 2, 3] as const) {
        let cursor: AllocationCursor | undefined;

        while (true) {
          const candidates = await findSubmittedApplicationBatch(
            snapshotAt,
            cursor,
            BATCH_SIZE
          );
          if (candidates.length === 0) {
            break;
          }

          allocated += await allocateApplicationBatch(
            candidates,
            preferenceRank
          );
          cursor = nextCursor(candidates);
        }
      }

      let cursor: AllocationCursor | undefined;
      let unallocated = 0;
      while (true) {
        const candidates = await findSubmittedApplicationBatch(
          snapshotAt,
          cursor,
          BATCH_SIZE
        );
        if (candidates.length === 0) {
          break;
        }

        const result = await recordUnallocatedBatch(candidates);
        unallocated += result.count;
        cursor = nextCursor(candidates);
      }

      return { allocated, unallocated };
    });
