import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { DeleteObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import type { Request, Response } from "express";
import {
  AnswerSheetUploadStatus,
} from "../apps/candidate-service/src/generated/prisma/client";
import { uploadAnswerSheetController } from "../apps/candidate-service/src/controllers/scanning.controller";
import {
  ScanningInputError,
  uploadAnswerSheet,
  validateScanningBatchRequest,
} from "../apps/candidate-service/src/services/scanning.service";

const mockStorageSend = jest.fn();
jest.mock("../apps/candidate-service/src/config/object-storage", () => ({
  getObjectStorageConfig: jest.fn(() => ({
    endpoint: "http://localhost:9000",
    accessKey: "test",
    secretKey: "test",
    candidatePhotosBucket: "candidate-photos",
    admitCardsBucket: "admit-cards",
    answerSheetsBucket: "answer-sheets",
  })),
  getAnswerSheetsBucket: jest.fn(() => "answer-sheets"),
  getObjectStorageClient: jest.fn(() => ({ send: mockStorageSend })),
}));

jest.mock("../apps/candidate-service/src/repositories/scanning.repository", () => {
  class ScanningBatchConflictError extends Error {}
  class ScanningBatchNotFoundError extends Error {}
  class ScanningSheetConflictError extends Error {}
  return {
    createScanningBatchSubmission: jest.fn(),
    getAuthorizedAnswerSheet: jest.fn(),
    getScanningBatchProgress: jest.fn(),
    isAnswerSheetObjectCommitted: jest.fn(),
    isDefinitelyRolledBackAnswerSheetUpload: jest.fn(),
    recordUploadedAnswerSheet: jest.fn(),
    ScanningBatchConflictError,
    ScanningBatchNotFoundError,
    ScanningSheetConflictError,
  };
});

import {
  getAuthorizedAnswerSheet,
  isAnswerSheetObjectCommitted,
  isDefinitelyRolledBackAnswerSheetUpload,
  recordUploadedAnswerSheet as mockRecordUpload,
  ScanningSheetConflictError,
} from "../apps/candidate-service/src/repositories/scanning.repository";

const bodyBytes = Buffer.from("scenario7 answer-sheet test image", "utf8");
const bodyDigest = createHash("sha256").update(bodyBytes).digest("hex");

const makeReadable = (bytes: Buffer = bodyBytes): Readable =>
  Readable.from([bytes]);

beforeEach(() => {
  jest.clearAllMocks();
  jest.mocked(getAuthorizedAnswerSheet).mockResolvedValue({
    id: "sheet-1",
    logicalSheetId: "physical-sheet-1",
    examSessionId: "exam-session-1",
    uploadStatus: AnswerSheetUploadStatus.PENDING,
    imageSha256: null,
    uploadBatchId: "batch-1",
  });
  jest.mocked(mockRecordUpload).mockResolvedValue({
    duplicate: false,
    imageSha256: bodyDigest,
    uploadCompletedAt: null,
  });
  jest.mocked(isAnswerSheetObjectCommitted).mockResolvedValue(false);
  jest.mocked(isDefinitelyRolledBackAnswerSheetUpload).mockReturnValue(false);
  mockStorageSend.mockImplementation(async (command: unknown) => {
    if (command instanceof PutObjectCommand) {
      const source = command.input.Body as Readable;
      for await (const _chunk of source) {
        // Consume the upload stream to model object-storage completion.
      }
    }
    return {};
  });
});

describe("Scenario 7 scanning uploads", () => {
  it("rejects repeated logical sheet identifiers in one manifest", () => {
    expect(() =>
      validateScanningBatchRequest({
        clientBatchId: "batch-1",
        examSessionId: "exam-session-1",
        logicalSheetIds: ["physical-sheet-1", "physical-sheet-1"],
      })
    ).toThrow(ScanningInputError);
  });

  it("stores an uploaded sheet and passes its hash to the repository", async () => {
    await expect(
      uploadAnswerSheet({
        hubId: "hub-1",
        submissionId: "submission-1",
        logicalSheetId: "physical-sheet-1",
        expectedSha256: bodyDigest,
        contentType: "image/png",
        contentLength: bodyBytes.length,
        body: makeReadable(),
      })
    ).resolves.toEqual({ duplicate: false, imageSha256: bodyDigest });

    expect(mockRecordUpload).toHaveBeenCalledWith(
      expect.objectContaining({
        answerSheetId: "sheet-1",
        imageSha256: bodyDigest,
        sizeBytes: bodyBytes.length,
      })
    );
    expect(mockStorageSend).toHaveBeenCalledTimes(1);
  });

  it("cleans up an object when the uploaded bytes do not match the digest", async () => {
    await expect(
      uploadAnswerSheet({
        hubId: "hub-1",
        submissionId: "submission-1",
        logicalSheetId: "physical-sheet-1",
        expectedSha256: "a".repeat(64),
        contentType: "image/png",
        contentLength: bodyBytes.length,
        body: makeReadable(),
      })
    ).rejects.toThrow("Uploaded bytes do not match");

    expect(mockStorageSend).toHaveBeenCalledTimes(2);
    expect(mockStorageSend.mock.calls[1][0]).toBeInstanceOf(DeleteObjectCommand);
    expect(mockRecordUpload).not.toHaveBeenCalled();
  });

  it("cleans up a staged object after a definite database rollback", async () => {
    const databaseError = Object.assign(new Error("serialization failure"), {
      code: "P2034",
    });
    jest.mocked(mockRecordUpload).mockRejectedValue(databaseError);
    jest.mocked(isDefinitelyRolledBackAnswerSheetUpload).mockReturnValue(true);

    await expect(
      uploadAnswerSheet({
        hubId: "hub-1",
        submissionId: "submission-1",
        logicalSheetId: "physical-sheet-1",
        expectedSha256: bodyDigest,
        contentType: "image/png",
        contentLength: bodyBytes.length,
        body: makeReadable(),
      })
    ).rejects.toBe(databaseError);

    expect(mockStorageSend).toHaveBeenCalledTimes(2);
    expect(mockStorageSend.mock.calls[1][0]).toBeInstanceOf(DeleteObjectCommand);
    expect(isAnswerSheetObjectCommitted).not.toHaveBeenCalled();
  });

  it("keeps the object and reports success when an ambiguous commit is confirmed", async () => {
    jest
      .mocked(mockRecordUpload)
      .mockRejectedValue(new Error("connection lost after commit"));
    jest.mocked(isAnswerSheetObjectCommitted).mockResolvedValue(true);

    await expect(
      uploadAnswerSheet({
        hubId: "hub-1",
        submissionId: "submission-1",
        logicalSheetId: "physical-sheet-1",
        expectedSha256: bodyDigest,
        contentType: "image/png",
        contentLength: bodyBytes.length,
        body: makeReadable(),
      })
    ).resolves.toEqual({ duplicate: false, imageSha256: bodyDigest });

    expect(isAnswerSheetObjectCommitted).toHaveBeenCalledWith(
      "sheet-1",
      expect.stringMatching(/^answer-sheets\/sheet-1\//),
      bodyDigest
    );
    expect(mockStorageSend).toHaveBeenCalledTimes(1);
  });

  it("retains the object when an ambiguous commit cannot be reconciled", async () => {
    jest
      .mocked(mockRecordUpload)
      .mockRejectedValue(new Error("connection lost during commit"));
    jest.mocked(isAnswerSheetObjectCommitted).mockRejectedValue(
      new Error("database unavailable")
    );

    await expect(
      uploadAnswerSheet({
        hubId: "hub-1",
        submissionId: "submission-1",
        logicalSheetId: "physical-sheet-1",
        expectedSha256: bodyDigest,
        contentType: "image/png",
        contentLength: bodyBytes.length,
        body: makeReadable(),
      })
    ).rejects.toThrow("its object was retained");

    expect(mockStorageSend).toHaveBeenCalledTimes(1);
  });

  it("does not delete an object when an ambiguous commit is not yet visible", async () => {
    jest
      .mocked(mockRecordUpload)
      .mockRejectedValue(new Error("connection lost during commit"));
    jest.mocked(isAnswerSheetObjectCommitted).mockResolvedValue(false);

    await expect(
      uploadAnswerSheet({
        hubId: "hub-1",
        submissionId: "submission-1",
        logicalSheetId: "physical-sheet-1",
        expectedSha256: bodyDigest,
        contentType: "image/png",
        contentLength: bodyBytes.length,
        body: makeReadable(),
      })
    ).rejects.toThrow("transaction outcome is uncertain");

    expect(mockStorageSend).toHaveBeenCalledTimes(1);
  });

  it("returns HTTP 409 and removes only the conflicting staged object", async () => {
    jest
      .mocked(mockRecordUpload)
      .mockRejectedValue(new ScanningSheetConflictError());
    jest.mocked(isDefinitelyRolledBackAnswerSheetUpload).mockReturnValue(true);
    const request = Object.assign(makeReadable(), {
      scanningHubId: "hub-1",
      params: {
        submissionId: "submission-1",
        logicalSheetId: "physical-sheet-1",
      },
      header: (name: string) =>
        ({
          "x-content-sha256": bodyDigest,
          "content-type": "image/png",
          "content-length": String(bodyBytes.length),
        })[name.toLowerCase()],
    }) as unknown as Request;
    const response = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis(),
    } as unknown as Response;

    await uploadAnswerSheetController(request, response);

    expect(response.status).toHaveBeenCalledWith(409);
    expect(mockStorageSend).toHaveBeenCalledTimes(2);
    expect(mockStorageSend.mock.calls[1][0]).toBeInstanceOf(DeleteObjectCommand);
  });

  it("does not create upload state when a transfer is interrupted", async () => {
    const interrupted = Readable.from(
      (async function* () {
        yield bodyBytes.subarray(0, 5);
        throw new Error("simulated connection loss");
      })()
    );

    await expect(
      uploadAnswerSheet({
        hubId: "hub-1",
        submissionId: "submission-1",
        logicalSheetId: "physical-sheet-1",
        expectedSha256: bodyDigest,
        contentType: "image/png",
        contentLength: bodyBytes.length,
        body: interrupted,
      })
    ).rejects.toThrow("simulated connection loss");

    expect(mockRecordUpload).not.toHaveBeenCalled();
  });
});

