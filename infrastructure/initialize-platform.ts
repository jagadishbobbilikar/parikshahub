import { pool, prisma } from "../apps/candidate-service/src/config/database";
import {
  ensureAdmitCardBuckets,
  ensureAnswerSheetsBucket,
  getObjectStorageClient,
} from "../apps/candidate-service/src/config/object-storage";
import { seedScenario10 } from "../apps/candidate-service/src/scripts/seed-scenario10";

const demoSessionId = "a65baa8a-1b79-4e93-968d-dcd3d3798c33";
const storage = getObjectStorageClient();

const initialize = async () => {
  await ensureAdmitCardBuckets(storage);
  await ensureAnswerSheetsBucket(storage);

  const occupied = await prisma.examSession.findUnique({
    where: { dayNumber_shiftNumber: { dayNumber: 1, shiftNumber: 1 } },
  });
  if (occupied && occupied.id !== demoSessionId) {
    console.log("Storage ready. The demo slot is already in use.");
    return;
  }
  const session = await prisma.examSession.upsert({
    where: { id: demoSessionId },
    create: { id: demoSessionId, dayNumber: 1, shiftNumber: 1 },
    update: {},
  });
  const seeded = await prisma.shiftNormalizationStatistic.findFirst({
    where: { examSessionId: session.id },
  });
  if (!seeded) await seedScenario10(session.id, "initial", "scenario10-compose-demo");
  console.log("Storage buckets and the sample scoring fixture are ready.");
};

initialize().catch((error: unknown) => {
  console.error("Platform initialization failed:", error instanceof Error ? error.name : "unknown error");
  process.exitCode = 1;
}).finally(async () => {
  storage.destroy();
  await prisma.$disconnect();
  await pool.end().catch(() => {});
});
