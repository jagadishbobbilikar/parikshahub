
import { randomUUID } from "node:crypto";
import {
  DeleteObjectCommand,
  PutObjectCommand,
} from "@aws-sdk/client-s3";
import {
  getObjectStorageClient,
  getObjectStorageConfig,
} from "../config/object-storage";
import {
  createCandidate,
  findCandidateByEmail,
} from "../repositories/candidate.repository";
import { updateCandidatePhotoAndQueueReplacement } from "../repositories/admit-card.repository";
import { createCandidateAccessToken } from "./candidate-access-token";
import {
  InvalidCandidatePhotoError,
  validateCandidatePhoto,
} from "./candidate-photo-validation";

interface RegisterCandidateInput {
  fullName: string;
  email: string;
  mobile: string;
  dateOfBirth: string;
}

export const registerCandidate = async (
  data: RegisterCandidateInput
) => {
  // Check whether the email is already registered
  const existingCandidate = await findCandidateByEmail(data.email);

  if (existingCandidate) {
    throw new Error("Candidate with this email already exists");
  }

  // Convert date string into JavaScript Date
  const dateOfBirth = new Date(data.dateOfBirth);

  if (Number.isNaN(dateOfBirth.getTime())) {
    throw new Error("Invalid date of birth");
  }

  const accessToken = createCandidateAccessToken();
  const candidate = await createCandidate({
    ...data,
    dateOfBirth,
    admitCardAccessTokenHash: accessToken.tokenHash,
  });

  return {
    candidate,
    accessToken: accessToken.token,
  };
};

export const updateCandidatePhoto = async (
  candidateId: string,
  contentType: string,
  photo: Buffer
) => {
  validateCandidatePhoto(contentType, photo);

  const config = getObjectStorageConfig();
  const client = getObjectStorageClient();
  const extension = contentType === "image/png" ? "png" : "jpg";
  const objectKey = `candidate-photos/${candidateId}/${randomUUID()}.${extension}`;

  await client.send(
    new PutObjectCommand({
      Bucket: config.candidatePhotosBucket,
      Key: objectKey,
      Body: photo,
      ContentType: contentType,
    })
  );

  try {
    const replacement = await updateCandidatePhotoAndQueueReplacement(
      candidateId,
      objectKey
    );
    return { ...replacement, objectKey };
  } catch (error) {
    try {
      await client.send(
        new DeleteObjectCommand({
          Bucket: config.candidatePhotosBucket,
          Key: objectKey,
        })
      );
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        "Candidate photo update failed and its uploaded object could not be removed"
      );
    }
    throw error;
  }
};
