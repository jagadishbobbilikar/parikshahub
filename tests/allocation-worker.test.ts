import { allocateSubmittedApplications } from "../apps/candidate-service/src/services/allocation.service";
import { runAllocationWorker } from "../workers/allocation-worker/src/worker";

jest.mock("../apps/candidate-service/src/services/allocation.service", () => ({
  allocateSubmittedApplications: jest.fn(),
}));

describe("allocation worker retries", () => {
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it("retries a transient failure and completes", async () => {
    jest.useFakeTimers();
    const allocate = jest.mocked(allocateSubmittedApplications);
    allocate
      .mockRejectedValueOnce(new Error("transient"))
      .mockResolvedValueOnce({ allocated: 5, unallocated: 0 });
    jest.spyOn(console, "error").mockImplementation(() => undefined);

    const result = runAllocationWorker();
    await jest.advanceTimersByTimeAsync(1_000);

    await expect(result).resolves.toEqual({ allocated: 5, unallocated: 0 });
    expect(allocate).toHaveBeenCalledTimes(2);
  });
});
