import { randomUUID } from "node:crypto";
import { prisma } from "../config/database";
import { createScanningHubAccessToken } from "../services/scanning-hub-access-token";

export const seedScenario7 = async (fixtureSessionId?: string) => {
  const access = createScanningHubAccessToken();
  const duplicateAccess = createScanningHubAccessToken();
  const hubName = `scenario7-${fixtureSessionId ?? randomUUID()}`;

  const examSession = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(20261206, 7)`;
    let session = fixtureSessionId
      ? await tx.examSession.findUnique({ where: { id: fixtureSessionId }, select: { id: true } })
      : null;
    if (!session) {
      const occupied = await tx.examSession.findMany({
        select: { dayNumber: true, shiftNumber: true },
      });
      const slots = [2, 1].flatMap(dayNumber =>
        [3, 2, 1].map(shiftNumber => ({ dayNumber, shiftNumber }))
      );
      const available = slots.find(slot => !occupied.some(session =>
        session.dayNumber === slot.dayNumber && session.shiftNumber === slot.shiftNumber
      ));
      if (!available) {
        throw new Error("Scenario 7 needs an unused exam-session slot for its isolated fixture");
      }
      session = await tx.examSession.create({
        data: { ...available, id: fixtureSessionId },
        select: { id: true },
      });
    }
    for (const { name, tokenHash } of [
      { name: hubName, tokenHash: access.tokenHash },
      { name: `${hubName}-duplicate`, tokenHash: duplicateAccess.tokenHash },
    ]) {
      await tx.scanningHub.upsert({
        where: { name }, create: { name, tokenHash }, update: { tokenHash },
      });
    }
    return session;
  });
  return { examSession, access, duplicateAccess, hubName };
};

const main = async (): Promise<void> => {
  const { examSession, access, duplicateAccess, hubName } = await seedScenario7();
  console.log("Created Scenario 7 demo records. Store the hub token securely:");
  console.log(`SCENARIO7_EXAM_SESSION_ID=${examSession.id}`);
  console.log(`SCANNING_HUB_TOKEN=${access.token}`);
  console.log(`SCANNING_HUB_DUPLICATE_TOKEN=${duplicateAccess.token}`);
  console.log(`Scanning hub: ${hubName}`);
};

if (require.main === module) {
  main()
    .catch((error: unknown) => {
      console.error("Could not seed Scenario 7 demo records.", error);
      process.exitCode = 1;
    })
    .finally(async () => {
      await prisma.$disconnect();
    });
}
