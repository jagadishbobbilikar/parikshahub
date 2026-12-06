import { processAdmitCardJob } from "../workers/admit-card-worker/src/processor";
import { generateAndStoreAdmitCard } from "../workers/admit-card-worker/src/generate-admit-card";

jest.mock("../apps/candidate-service/src/config/database", () => ({
  prisma: {
    admitCard: { updateMany: jest.fn() },
    admitCardGenerationRun: { updateMany: jest.fn() },
    $transaction: jest.fn(),
  },
}));

jest.mock("../workers/admit-card-worker/src/generate-admit-card", () => ({
  generateAndStoreAdmitCard: jest.fn(),
  PermanentAdmitCardError: class extends Error {},
}));

import { prisma } from "../apps/candidate-service/src/config/database";

describe("admit-card duplicate delivery", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("does not regenerate or increment counters for a card already completed", async () => {
    const cardUpdate = jest.mocked(prisma.admitCard.updateMany);
    cardUpdate.mockResolvedValue({ count: 0 });

    await expect(
      processAdmitCardJob({
        cardId: "card-1",
        applicationId: "application-1",
        generationRunId: "run-1",
        version: 1,
        isUrgent: false,
      })
    ).resolves.toBe("already-owned-or-finished");

    expect(cardUpdate).toHaveBeenCalledTimes(1);
    expect(generateAndStoreAdmitCard).not.toHaveBeenCalled();
    expect(prisma.admitCardGenerationRun.updateMany).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
});
