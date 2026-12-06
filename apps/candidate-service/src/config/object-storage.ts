import {
  CreateBucketCommand,
  HeadBucketCommand,
  S3Client,
} from "@aws-sdk/client-s3";

export interface ObjectStorageConfig {
  endpoint: string;
  accessKey: string;
  secretKey: string;
  candidatePhotosBucket: string;
  admitCardsBucket: string;
  answerSheetsBucket: string | null;
}

export const getObjectStorageConfig = (
  environment: NodeJS.ProcessEnv = process.env
): ObjectStorageConfig => {
  const required = [
    "S3_ENDPOINT",
    "S3_ACCESS_KEY",
    "S3_SECRET_KEY",
    "CANDIDATE_PHOTOS_BUCKET",
    "ADMIT_CARDS_BUCKET",
  ] as const;
  const missing = required.filter((name) => !environment[name]?.trim());
  if (missing.length > 0) {
    throw new Error(
      `Missing object-storage configuration: ${missing.join(", ")}`
    );
  }

  const endpoint = environment.S3_ENDPOINT!.trim();
  const parsedEndpoint = new URL(endpoint);
  if (parsedEndpoint.protocol !== "http:" && parsedEndpoint.protocol !== "https:") {
    throw new Error("S3_ENDPOINT must use http or https");
  }

  return {
    endpoint: parsedEndpoint.toString().replace(/\/+$/, ""),
    accessKey: environment.S3_ACCESS_KEY!.trim(),
    secretKey: environment.S3_SECRET_KEY!.trim(),
    candidatePhotosBucket: environment.CANDIDATE_PHOTOS_BUCKET!.trim(),
    admitCardsBucket: environment.ADMIT_CARDS_BUCKET!.trim(),
    answerSheetsBucket: environment.ANSWER_SHEETS_BUCKET?.trim() || null,
  };
};

export const createObjectStorageClient = (
  config: ObjectStorageConfig = getObjectStorageConfig()
) =>
  new S3Client({
    endpoint: config.endpoint,
    region: "us-east-1",
    forcePathStyle: true,
    credentials: {
      accessKeyId: config.accessKey,
      secretAccessKey: config.secretKey,
    },
  });

let sharedClient: S3Client | undefined;

export const getObjectStorageClient = (): S3Client => {
  if (!sharedClient) {
    sharedClient = createObjectStorageClient();
  }
  return sharedClient;
};

export const ensureBucketExists = async (
  client: S3Client,
  bucket: string
): Promise<void> => {
  try {
    await client.send(new HeadBucketCommand({ Bucket: bucket }));
    return;
  } catch (error) {
    const statusCode =
      typeof error === "object" && error !== null && "$metadata" in error
        ? (error as { $metadata?: { httpStatusCode?: number } }).$metadata
            ?.httpStatusCode
        : undefined;
    const code = error instanceof Error ? error.name : "";
    if (statusCode !== 404 && code !== "NotFound" && code !== "NoSuchBucket") {
      throw error;
    }
  }

  try {
    await client.send(new CreateBucketCommand({ Bucket: bucket }));
  } catch (error) {
    const code = error instanceof Error ? error.name : "";
    if (code !== "BucketAlreadyOwnedByYou") {
      throw error;
    }
  }
};

export const ensureAdmitCardBuckets = async (
  client: S3Client,
  config: ObjectStorageConfig = getObjectStorageConfig()
): Promise<void> => {
  if (config.candidatePhotosBucket === config.admitCardsBucket) {
    throw new Error("Candidate photo and admit-card buckets must be different");
  }

  await Promise.all([
    ensureBucketExists(client, config.candidatePhotosBucket),
    ensureBucketExists(client, config.admitCardsBucket),
  ]);
};

export const getAnswerSheetsBucket = (
  config: ObjectStorageConfig = getObjectStorageConfig()
): string => {
  const bucket = config.answerSheetsBucket;
  if (!bucket) {
    throw new Error("ANSWER_SHEETS_BUCKET is required for sheet uploads");
  }
  if (
    bucket === config.candidatePhotosBucket ||
    bucket === config.admitCardsBucket
  ) {
    throw new Error("Answer-sheet images must use a separate object-storage bucket");
  }
  return bucket;
};

export const ensureAnswerSheetsBucket = async (
  client: S3Client,
  config: ObjectStorageConfig = getObjectStorageConfig()
): Promise<void> => {
  await ensureBucketExists(client, getAnswerSheetsBucket(config));
};
