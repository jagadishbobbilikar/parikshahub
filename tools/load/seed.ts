import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { pool, prisma } from "../../apps/candidate-service/src/config/database";
import { createAnswerKeyVersion, createNormalizationVersion } from "../../apps/candidate-service/src/services/scenario10.service";
import { createObjectStorageClient } from "../../apps/candidate-service/src/config/object-storage";
import { PutObjectCommand } from "@aws-sdk/client-s3";
import { readFile } from "node:fs/promises";
import { applicationId, candidateId, digest, fixtureToken, guardLoadStack, lookupSessionId, option, sheetId } from "./common";

const namespace = "Pariksha Load District";
const district = (number: number) => `${namespace} ${number}`;
const photoKey = "load-test/portrait.png";
const fixtureHash = digest("synthetic result lookup fixture").digest("hex");
const districts = 30;
const batchSize = 1_000;

async function main() {
  guardLoadStack();
  const total = option("candidates", 1_000);
  const start = performance.now();
  const existing = await prisma.candidate.count({ where: { id: { startsWith: "load-candidate-" } } });
  assert.ok(total >= existing, "Choose a cohort size at least as large as the existing load fixture.");
  const exam = await prisma.examSession.upsert({
    where: { id: lookupSessionId },
    create: { id: lookupSessionId, dayNumber: 2, shiftNumber: 1 },
    update: {},
  });
  const photoStorage = createObjectStorageClient();
  try {
    await photoStorage.send(new PutObjectCommand({
      Bucket: process.env.CANDIDATE_PHOTOS_BUCKET, Key: photoKey, ContentType: "image/png",
      Body: await readFile("tests/fixtures/sample-candidate-photo.png"),
    }));
  } finally { photoStorage.destroy(); }
  await prisma.examinationDistrict.createMany({
    data: Array.from({ length: districts }, (_, index) => ({ id: `load-district-${index}`, name: district(index) })),
    skipDuplicates: true,
  });
  await prisma.examinationCentre.createMany({
    data: Array.from({ length: districts }, (_, index) => ({
      id: `load-centre-${index}`, districtId: `load-district-${index}`, name: `Assessment Centre ${index + 1}`,
    })), skipDuplicates: true,
  });
  await prisma.centreSession.createMany({
    data: Array.from({ length: districts }, (_, index) => ({
      id: `load-centre-session-${index}`, examinationCentreId: `load-centre-${index}`, examSessionId: exam.id,
    })), skipDuplicates: true,
  });
  const seatsPerCentre = Math.ceil(total * 1.25 / districts);
  const priorSeats = Math.ceil(existing * 1.25 / districts);
  for (let centre = 0; centre < districts; centre += 1) {
    for (let first = priorSeats + 1; first <= seatsPerCentre; first += batchSize) {
      await prisma.examSeat.createMany({
        data: Array.from({ length: Math.min(batchSize, seatsPerCentre - first + 1) }, (_, index) => {
          const seatNumber = first + index;
          return { id: `load-seat-${centre}-${seatNumber}`, centreSessionId: `load-centre-session-${centre}`,
            seatNumber, groundFloorCompatible: seatNumber % 4 === 0, scribeAvailable: seatNumber % 8 === 0 };
        }), skipDuplicates: true,
      });
    }
  }

  const key = await prisma.answerKeyVersion.findFirst({ where: { examSessionId: exam.id } }) ??
    await createAnswerKeyVersion({
      examSessionId: exam.id, revisionReason: "Synthetic lookup fixture",
      questions: Array.from({ length: 150 }, (_, index) => ({ questionNumber: index + 1, acceptedAnswers: ["A"], isDropped: false })),
    });
  const normalization = await prisma.normalizationVersion.findFirst({
    where: { shiftStatistics: { some: { examSessionId: exam.id } } },
  }) ?? await createNormalizationVersion({
    reason: "Synthetic lookup fixture", overallMean: 75, overallStandardDeviation: 15,
    shiftStatistics: [{ examSessionId: exam.id, shiftMean: 75, shiftStandardDeviation: 15 }],
  });
  const published = await prisma.scoringRun.upsert({
    where: { examSessionId_answerKeyVersionId_normalizationVersionId: {
      examSessionId: exam.id, answerKeyVersionId: key.id, normalizationVersionId: normalization.id,
    } },
    create: { examSessionId: exam.id, answerKeyVersionId: key.id, normalizationVersionId: normalization.id,
      reason: "Synthetic published results for lookup load only", status: "COMPLETED", publishedAt: new Date() },
    update: {},
  });
  for (let first = 1; first <= total; first += batchSize) {
    const numbers = Array.from({ length: Math.min(batchSize, total - first + 1) }, (_, index) => first + index);
    if (numbers.at(-1)! <= existing) continue;
    const rows = numbers.filter(number => number > existing);
    const submitted = (number: number) => new Date(Date.UTC(2025, 0, 1) + number * 1_000);
    const marks = (number: number) => 35 + number % 105;
    await prisma.$transaction(async tx => {
      await tx.candidate.createMany({ data: rows.map(number => ({
        id: candidateId(number), fullName: `Synthetic Applicant ${number}`,
        email: `load-${number}@example.invalid`, mobile: `+1555${String(number).padStart(9, "0")}`,
        dateOfBirth: new Date(Date.UTC(1989 + number % 15, number % 12, number % 28 + 1)),
        photoObjectKey: photoKey, admitCardAccessTokenHash: digest(fixtureToken(number)).digest("hex"),
      })) });
      await tx.application.createMany({ data: rows.map(number => ({
        id: applicationId(number), applicationNumber: `LOAD-${number}`, candidateId: candidateId(number),
        districtPreference1: district(number % districts), districtPreference2: district((number + 7) % districts),
        districtPreference3: district((number + 17) % districts), requiresGroundFloor: number % 17 === 0,
        requiresScribe: number % 37 === 0, feeWaiverEligible: number % 20 === 0,
        status: "SUBMITTED", submittedAt: submitted(number),
      })) });
      await tx.payment.createMany({ data: rows.map(number => {
        const status = number % 20 === 0 ? "WAIVED" : number % 47 === 0 ? "PENDING" : number % 53 === 0 ? "FAILED" : "SUCCEEDED";
        return { applicationId: applicationId(number), amountPaisa: status === "WAIVED" ? 0 : 50_000,
          status, idempotencyKey: `load-payment-${number}`, gatewayOrderId: `load-order-${number}`,
          ...(status === "SUCCEEDED" && { gatewayPaymentId: `load-charge-${number}`, paidAt: submitted(number) }) };
      }) });
      await tx.answerSheet.createMany({ data: rows.map(number => ({
        id: sheetId(number), logicalSheetId: sheetId(number), examSessionId: exam.id, candidateId: candidateId(number),
        uploadStatus: "UPLOADED", uploadedAt: submitted(number), imageSha256: fixtureHash,
        objectKey: `lookup-fixture-only/${sheetId(number)}.png`, contentType: "image/png", sizeBytes: 1,
      })) });
      await tx.scoringJob.createMany({ data: rows.map(number => ({
        id: `load-job-${number}`, answerSheetId: sheetId(number), sourceImageSha256: fixtureHash,
        answerKeyVersionId: key.id, normalizationVersionId: normalization.id, scoringRunId: published.id,
        status: "COMPLETED", rawMarks: marks(number), normalizedMarks: marks(number), completedAt: submitted(number),
      })) });
      await tx.scoringResultRevision.createMany({ data: rows.map(number => ({
        id: `load-revision-${number}`, answerSheetId: sheetId(number), candidateId: candidateId(number),
        scoringJobId: `load-job-${number}`, revision: 1, sourceImageSha256: fixtureHash,
        answerKeyVersionId: key.id, normalizationVersionId: normalization.id,
        rawMarks: marks(number), normalizedMarks: marks(number), wrongAnswerCount: 0,
        blankAnswerCount: 150 - marks(number), reason: "Synthetic published score for lookup benchmark",
      })) });
    }, { timeout: 30_000 });
  }
  const results = await prisma.scoringResultRevision.count({ where: { scoringJob: { scoringRunId: published.id } } });
  assert.equal(results, total);
  await prisma.scoringRun.update({ where: { id: published.id }, data: { totalJobs: results, completedJobs: results } });
  const [candidateCount, applications, payments, seats] = await Promise.all([
    prisma.candidate.count({ where: { id: { startsWith: "load-candidate-" } } }),
    prisma.application.count({ where: { id: { startsWith: "load-application-" } } }),
    prisma.payment.count({ where: { applicationId: { startsWith: "load-application-" } } }),
    prisma.examSeat.count({ where: { id: { startsWith: "load-seat-" } } }),
  ]);
  assert.deepEqual([candidateCount, applications, payments, results], [total, total, total, total]);
  assert.equal(seats, districts * seatsPerCentre);
  console.log(JSON.stringify({ candidates: candidateCount, added: total - existing, applications, payments,
    districts, centres: districts, seats, lookupRevisions: results, seconds: +((performance.now() - start) / 1000).toFixed(3) }));
}

void main().catch((error: unknown) => {
  console.error("Load seed failed:", error instanceof Error ? error.message : "unknown error");
  process.exitCode = 1;
}).finally(async () => {
  await prisma.$disconnect();
  await pool.end().catch(() => {});
});
