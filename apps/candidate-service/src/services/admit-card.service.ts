import { GetObjectCommand } from "@aws-sdk/client-s3";
import {
  getObjectStorageClient,
  getObjectStorageConfig,
} from "../config/object-storage";
import {
  findAdmitCardByVerificationToken,
  findAdmitCardForCandidate,
  findApplicationAdmitCard,
} from "../repositories/admit-card.repository";

const isApplicationEligibleForAdmitCard = (
  applicationStatus: string,
  allocationStatus: string | null
): boolean =>
  (applicationStatus === "SUBMITTED" || applicationStatus === "APPROVED") &&
  allocationStatus === "ALLOCATED";

export class AdmitCardNotFoundError extends Error {
  constructor() {
    super("Admit card not found");
    this.name = "AdmitCardNotFoundError";
  }
}

export class AdmitCardNotReadyError extends Error {
  readonly status: string;

  constructor(status: string) {
    super(`Admit card is not ready: ${status}`);
    this.name = "AdmitCardNotReadyError";
    this.status = status;
  }
}

export const getCandidateAdmitCardStatus = async (
  applicationId: string,
  candidateId: string
) => {
  const application = await findApplicationAdmitCard(
    applicationId,
    candidateId
  );
  if (!application) {
    throw new AdmitCardNotFoundError();
  }

  const card = application.admitCards[0];
  const status =
    card &&
    !isApplicationEligibleForAdmitCard(
      application.status,
      application.allocation?.status ?? null
    )
      ? "INVALIDATED"
      : (card?.status ?? "NOT_QUEUED");
  return {
    applicationId: application.id,
    status,
    version: card?.version ?? null,
    downloadAvailable: status === "READY" && Boolean(card?.objectKey),
    generatedAt: card?.generatedAt ?? null,
    failureReason: status === "FAILED" ? card?.lastError : null,
  };
};

export const downloadCandidateAdmitCard = async (
  applicationId: string,
  candidateId: string
) => {
  const card = await findAdmitCardForCandidate(applicationId, candidateId);
  if (!card) {
    throw new AdmitCardNotFoundError();
  }
  if (
    !isApplicationEligibleForAdmitCard(
      card.application.status,
      card.application.allocation?.status ?? null
    )
  ) {
    throw new AdmitCardNotReadyError("INVALIDATED");
  }
  if (card.status !== "READY" || !card.objectKey) {
    throw new AdmitCardNotReadyError(card.status);
  }

  const config = getObjectStorageConfig();
  const response = await getObjectStorageClient().send(
    new GetObjectCommand({
      Bucket: config.admitCardsBucket,
      Key: card.objectKey,
    })
  );
  if (!response.Body) {
    throw new Error("Stored admit card has an empty response body");
  }

  const bytes = await response.Body.transformToByteArray();
  return {
    bytes: Buffer.from(bytes),
    fileName: `${card.application.applicationNumber}-v${card.version}.pdf`,
  };
};

export const verifyAdmitCard = async (verificationToken: string) => {
  const card = await findAdmitCardByVerificationToken(verificationToken);
  const valid =
    card?.status === "READY" &&
    isApplicationEligibleForAdmitCard(
      card.application.status,
      card.application.allocation?.status ?? null
    );
  return {
    valid,
    version: valid ? card.version : null,
  };
};
