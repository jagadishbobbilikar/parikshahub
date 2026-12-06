import { randomUUID, createHash } from "node:crypto";
import { DeleteObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import { PassThrough, Transform, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  getAnswerSheetsBucket,
  getObjectStorageClient,
  getObjectStorageConfig,
} from "../config/object-storage";
import {
  createScanningBatchSubmission,
  getAuthorizedAnswerSheet,
  isAnswerSheetObjectCommitted,
  isDefinitelyRolledBackAnswerSheetUpload,
  getScanningBatchProgress,
  recordUploadedAnswerSheet,
  type CreateScanningBatchInput,
} from "../repositories/scanning.repository";

export const MAX_ANSWER_SHEET_SIZE_BYTES = 25 * 1024 * 1024;
const SHA256_PATTERN = /^[a-fA-F0-9]{64}$/;

export class ScanningInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ScanningInputError";
  }
}

export interface ScanningBatchRequest {
  clientBatchId: string;
  examSessionId: string;
  logicalSheetIds: string[];
}

const isLogicalSheetId = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length > 0 &&
  value.length <= 128 &&
  /^[A-Za-z0-9._:-]+$/.test(value);

export const validateScanningBatchRequest = (
  value: unknown
): ScanningBatchRequest => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ScanningInputError("A JSON batch manifest is required");
  }
  const body = value as Record<string, unknown>;
  if (
    typeof body.clientBatchId !== "string" ||
    body.clientBatchId.trim().length === 0 ||
    body.clientBatchId.length > 128
  ) {
    throw new ScanningInputError("clientBatchId must contain 1 to 128 characters");
  }
  if (
    typeof body.examSessionId !== "string" ||
    body.examSessionId.trim().length === 0
  ) {
    throw new ScanningInputError("examSessionId is required");
  }
  if (
    !Array.isArray(body.logicalSheetIds) ||
    body.logicalSheetIds.length === 0 ||
    body.logicalSheetIds.length > 10_000 ||
    !body.logicalSheetIds.every(isLogicalSheetId)
  ) {
    throw new ScanningInputError(
      "logicalSheetIds must contain 1 to 10000 valid identifiers"
    );
  }
  if (new Set(body.logicalSheetIds).size !== body.logicalSheetIds.length) {
    throw new ScanningInputError("logicalSheetIds must be unique within a batch");
  }

  return {
    clientBatchId: body.clientBatchId.trim(),
    examSessionId: body.examSessionId.trim(),
    logicalSheetIds: body.logicalSheetIds,
  };
};

export const createScanningBatch = (
  hubId: string,
  input: CreateScanningBatchInput
) => createScanningBatchSubmission(hubId, input);

export const getScanningBatchStatus = (hubId: string, submissionId: string) =>
  getScanningBatchProgress(hubId, submissionId);

export interface UploadAnswerSheetInput {
  hubId: string;
  submissionId: string;
  logicalSheetId: string;
  expectedSha256: string;
  contentType: string;
  contentLength: number;
  body: Readable;
}

const validateUploadInput = (input: UploadAnswerSheetInput): void => {
  if (!SHA256_PATTERN.test(input.expectedSha256)) {
    throw new ScanningInputError("X-Content-SHA256 must be a SHA-256 hex digest");
  }
  if (
    !Number.isSafeInteger(input.contentLength) ||
    input.contentLength <= 0 ||
    input.contentLength > MAX_ANSWER_SHEET_SIZE_BYTES
  ) {
    throw new ScanningInputError(
      `Content-Length must be between 1 and ${MAX_ANSWER_SHEET_SIZE_BYTES} bytes`
    );
  }
  if (!isLogicalSheetId(input.logicalSheetId)) {
    throw new ScanningInputError("A valid logical sheet identifier is required");
  }
  if (
    input.contentType.length === 0 ||
    input.contentType.length > 100 ||
    /[\r\n]/.test(input.contentType)
  ) {
    throw new ScanningInputError("A valid Content-Type is required");
  }
};

const deleteTemporaryObject = async (
  bucket: string,
  objectKey: string
): Promise<void> => {
  await getObjectStorageClient().send(
    new DeleteObjectCommand({ Bucket: bucket, Key: objectKey })
  );
};

export const uploadAnswerSheet = async (
  input: UploadAnswerSheetInput
): Promise<{ duplicate: boolean; imageSha256: string }> => {
  validateUploadInput(input);
  const sheet = await getAuthorizedAnswerSheet(
    input.hubId,
    input.submissionId,
    input.logicalSheetId
  );
  const config = getObjectStorageConfig();
  const bucket = getAnswerSheetsBucket(config);
  const client = getObjectStorageClient();
  const objectKey = `answer-sheets/${sheet.id}/${randomUUID()}`;
  const sha256 = createHash("sha256");
  const objectBody = new PassThrough();
  const hashTransform = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      sha256.update(chunk);
      callback(null, chunk);
    },
  });
  let objectMayExist = false;
  let preserveObject = false;

  try {
    objectMayExist = true;
    const uploadPromise = client.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: objectKey,
        Body: objectBody,
        ContentLength: input.contentLength,
        ContentType: input.contentType,
      })
    );
    const transferPromise = pipeline(input.body, hashTransform, objectBody);
    try {
      await Promise.all([uploadPromise, transferPromise]);
    } catch (error) {
      objectBody.destroy(error instanceof Error ? error : undefined);
      await Promise.allSettled([uploadPromise, transferPromise]);
      throw error;
    }

    const imageSha256 = sha256.digest("hex");
    if (imageSha256 !== input.expectedSha256.toLowerCase()) {
      throw new ScanningInputError(
        "Uploaded bytes do not match X-Content-SHA256"
      );
    }

    let result: Awaited<ReturnType<typeof recordUploadedAnswerSheet>>;
    try {
      result = await recordUploadedAnswerSheet({
        answerSheetId: sheet.id,
        imageSha256,
        objectKey,
        contentType: input.contentType,
        sizeBytes: input.contentLength,
      });
    } catch (recordingError) {
      if (isDefinitelyRolledBackAnswerSheetUpload(recordingError)) {
        throw recordingError;
      }

      try {
        const committed = await isAnswerSheetObjectCommitted(
          sheet.id,
          objectKey,
          imageSha256
        );
        if (committed) {
          preserveObject = true;
          return { duplicate: false, imageSha256 };
        }
      } catch (reconciliationError) {
        preserveObject = true;
        throw new AggregateError(
          [recordingError, reconciliationError],
          "Could not determine whether the answer-sheet transaction committed; its object was retained"
        );
      }

      preserveObject = true;
      throw new AggregateError(
        [recordingError],
        "The answer-sheet transaction outcome is uncertain; its object was retained"
      );
    }

    if (result.duplicate) {
      await deleteTemporaryObject(bucket, objectKey);
      objectMayExist = false;
    }
    return { duplicate: result.duplicate, imageSha256 };
  } catch (error) {
    if (objectMayExist && !preserveObject) {
      try {
        await deleteTemporaryObject(bucket, objectKey);
      } catch (cleanupError) {
        throw new AggregateError(
          [error, cleanupError],
          "Sheet upload failed and its temporary object could not be removed"
        );
      }
    }
    throw error;
  }
};
