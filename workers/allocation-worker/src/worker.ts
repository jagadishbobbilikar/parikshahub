import { allocateSubmittedApplications } from "../../../apps/candidate-service/src/services/allocation.service";

const MAX_ATTEMPTS = 3;
const RETRY_DELAY_MS = 1_000;

export const runAllocationWorker = async () => {
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    try {
      return await allocateSubmittedApplications();
    } catch (error) {
      if (attempt === MAX_ATTEMPTS) {
        throw error;
      }

      console.error(
        `Allocation attempt ${attempt} failed; retrying.`,
        error
      );
      await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
    }
  }

  throw new Error("Allocation worker exhausted its retry attempts");
};
