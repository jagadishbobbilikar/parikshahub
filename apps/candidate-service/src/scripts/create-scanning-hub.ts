import { prisma } from "../config/database";
import { createScanningHubAccessToken } from "../services/scanning-hub-access-token";

const main = async (): Promise<void> => {
  const name = process.argv.slice(2).join(" ").trim();
  if (!name || name.length > 120) {
    throw new Error(
      'Usage: npm run scanning:hub:create -- "Scanning hub name"'
    );
  }

  const access = createScanningHubAccessToken();
  await prisma.scanningHub.create({
    data: { name, tokenHash: access.tokenHash },
  });
  console.log(`Created scanning hub "${name}". Store this token securely:`);
  console.log(access.token);
};

main()
  .catch((error: unknown) => {
    console.error("Could not create scanning hub.", error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
