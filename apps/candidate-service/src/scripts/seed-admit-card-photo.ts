import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { PutObjectCommand } from "@aws-sdk/client-s3";
import {
  getObjectStorageClient,
  getObjectStorageConfig,
} from "../config/object-storage";

const main = async (): Promise<void> => {
  const config = getObjectStorageConfig();
  const objectKey = "sample-candidates/sample-candidate-photo.png";
  const fixturePath = resolve(
    __dirname,
    "../../../../tests/fixtures/sample-candidate-photo.png"
  );
  const body = await readFile(fixturePath);
  const client = getObjectStorageClient();

  try {
    await client.send(
      new PutObjectCommand({
        Bucket: config.candidatePhotosBucket,
        Key: objectKey,
        Body: body,
        ContentType: "image/png",
      })
    );
    console.log(`Uploaded synthetic sample portrait to ${objectKey}.`);
  } finally {
    client.destroy();
  }
};

main().catch((error: unknown) => {
  console.error("Could not upload the sample candidate portrait.", error);
  process.exitCode = 1;
});
