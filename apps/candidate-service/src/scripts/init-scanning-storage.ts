import {
  createObjectStorageClient,
  ensureAnswerSheetsBucket,
  getObjectStorageConfig,
} from "../config/object-storage";

const main = async (): Promise<void> => {
  const config = getObjectStorageConfig();
  const client = createObjectStorageClient(config);
  try {
    await ensureAnswerSheetsBucket(client, config);
    console.log("The answer-sheet object-storage bucket is ready.");
  } finally {
    client.destroy();
  }
};

main().catch((error: unknown) => {
  console.error("Could not initialize answer-sheet object storage.", error);
  process.exitCode = 1;
});
