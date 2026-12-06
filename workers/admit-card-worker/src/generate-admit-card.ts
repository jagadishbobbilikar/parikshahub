import { createHash } from "node:crypto";
import { GetObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import QRCode from "qrcode";
import {
  getObjectStorageConfig,
  getObjectStorageClient,
} from "../../../apps/candidate-service/src/config/object-storage";
import { prisma } from "../../../apps/candidate-service/src/config/database";
import { renderAdmitCardPdf } from "./admit-card-pdf";

export class PermanentAdmitCardError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PermanentAdmitCardError";
  }
}

const isSupportedPhoto = (bytes: Buffer): boolean =>
  (bytes.length >= 8 &&
    bytes.subarray(0, 8).equals(
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    )) ||
  (bytes.length >= 3 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff);

export const generateAndStoreAdmitCard = async (
  cardId: string,
  leaseToken: string
) => {
  const card = await prisma.admitCard.findUnique({
    where: { id: cardId },
    select: {
      id: true,
      applicationId: true,
      version: true,
      verificationToken: true,
      application: {
        select: {
          status: true,
          applicationNumber: true,
          candidate: {
            select: { fullName: true, photoObjectKey: true },
          },
          allocation: {
            select: {
              status: true,
              seat: {
                select: {
                  seatNumber: true,
                  centreSession: {
                    select: {
                      centre: {
                        select: {
                          name: true,
                          district: { select: { name: true } },
                        },
                      },
                      session: {
                        select: { dayNumber: true, shiftNumber: true },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
  });

  if (!card) {
    throw new PermanentAdmitCardError("Admit-card job does not exist");
  }
  if (
    (card.application.status !== "SUBMITTED" &&
      card.application.status !== "APPROVED") ||
    card.application.allocation?.status !== "ALLOCATED" ||
    !card.application.allocation.seat
  ) {
    throw new PermanentAdmitCardError(
      "Application is no longer eligible for an admit card"
    );
  }

  const photoObjectKey = card.application.candidate.photoObjectKey;
  if (!photoObjectKey) {
    throw new PermanentAdmitCardError("Candidate photo is required");
  }

  const config = getObjectStorageConfig();
  const client = getObjectStorageClient();
  let photoResponse;
  try {
    photoResponse = await client.send(
      new GetObjectCommand({
        Bucket: config.candidatePhotosBucket,
        Key: photoObjectKey,
      })
    );
  } catch (error) {
    const code = error instanceof Error ? error.name : "";
    const statusCode =
      typeof error === "object" && error !== null && "$metadata" in error
        ? (error as { $metadata?: { httpStatusCode?: number } }).$metadata
            ?.httpStatusCode
        : undefined;
    if (code === "NoSuchKey" || statusCode === 404) {
      throw new PermanentAdmitCardError(
        "Candidate photo was not found in object storage"
      );
    }
    throw error;
  }

  if (!photoResponse.Body) {
    throw new PermanentAdmitCardError("Candidate photo is empty");
  }
  const photo = Buffer.from(await photoResponse.Body.transformToByteArray());
  if (!isSupportedPhoto(photo)) {
    throw new PermanentAdmitCardError(
      "Candidate photo must be a PNG or JPEG image"
    );
  }

  const publicBaseUrl = (
    process.env.PUBLIC_API_BASE_URL ?? "http://localhost:3001"
  ).replace(/\/+$/, "");
  const verificationUrl = `${publicBaseUrl}/api/admit-cards/verify/${encodeURIComponent(card.verificationToken)}`;
  const qrCode = await QRCode.toBuffer(verificationUrl, {
    type: "png",
    errorCorrectionLevel: "H",
  });
  const pdf = await renderAdmitCardPdf({
    candidateName: card.application.candidate.fullName,
    applicationNumber: card.application.applicationNumber,
    centreName: card.application.allocation.seat.centreSession.centre.name,
    districtName:
      card.application.allocation.seat.centreSession.centre.district.name,
    seatNumber: card.application.allocation.seat.seatNumber,
    dayNumber:
      card.application.allocation.seat.centreSession.session.dayNumber,
    shiftNumber:
      card.application.allocation.seat.centreSession.session.shiftNumber,
    verificationUrl,
    photo,
    qrCode,
  });

  const sha256 = createHash("sha256").update(pdf).digest("hex");
  const objectKey = `admit-cards/${card.applicationId}/v${card.version}/${leaseToken}.pdf`;
  await client.send(
    new PutObjectCommand({
      Bucket: config.admitCardsBucket,
      Key: objectKey,
      Body: pdf,
      ContentType: "application/pdf",
      Metadata: { sha256 },
    })
  );

  return {
    objectKey,
    sha256,
    sizeBytes: pdf.byteLength,
  };
};
