import {
  createObjectStorageClient,
  ensureAdmitCardBuckets,
  getObjectStorageConfig,
} from "../config/object-storage";

const main = async (): Promise<void> => {
  const config = getObjectStorageConfig();
  const client = createObjectStorageClient(config);
  try {
    await ensureAdmitCardBuckets(client, config);
    console.log("Candidate photo and admit-card buckets are ready.");
  } finally {
    client.destroy();
  }
};

main().catch((error: unknown) => {
  console.error("Could not initialize object-storage buckets.", error);
  process.exitCode = 1;
});
