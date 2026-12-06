import { prisma } from "./src/config/database";

async function main() {
  const session = await prisma.examSession.upsert({
    where: {
      dayNumber_shiftNumber: {
        dayNumber: 1,
        shiftNumber: 1
      }
    },
    create: {
      dayNumber: 1,
      shiftNumber: 1
    },
    update: {}
  });

  console.log("SCENARIO10_EXAM_SESSION_ID=" + session.id);
}

main()
  .catch(console.error)
  .finally(() => prisma.$disconnect());
