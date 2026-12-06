import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { GetObjectCommand } from "@aws-sdk/client-s3";
import { pool, prisma } from "../apps/candidate-service/src/config/database";
import { getAnswerSheetsBucket, getObjectStorageClient } from "../apps/candidate-service/src/config/object-storage";
import { hashScanningHubAccessToken } from "../apps/candidate-service/src/services/scanning-hub-access-token";
import {
  createAnswerKeyVersion, createNormalizationVersion,
} from "../apps/candidate-service/src/services/scenario10.service";
import { calculateCohortStatistics } from "../apps/candidate-service/src/services/scenario10-normalization";

const sessionId = "walkthrough-exam-session";
const cities = ["Mahabubnagar", "Medchal", "Hyderabad"];
const baselineReason = "Walkthrough initial key";
const revisedReason = "Walkthrough revised key: three answer changes and one dropped question";
const answers = Object.fromEntries([
  ["1", "A"], ["2", "C"], ["3", "A"], ["4", "D"],
  ...Array.from({ length: 51 }, (_, index) => [String(index + 5), "A"]),
]);
const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

async function getApplication(requestedId?: string) {
  const applications = await prisma.application.findMany({
    where: {
      ...(requestedId && { id: requestedId }),
      status: "SUBMITTED",
      OR: [
        { payment: { is: { status: "SUCCEEDED" } } },
        { feeWaiverEligible: true, payment: { is: { status: "WAIVED" } } },
      ],
    },
    select: {
      id: true, candidateId: true, applicationNumber: true,
      districtPreference1: true, districtPreference2: true, districtPreference3: true,
      candidate: { select: { photoObjectKey: true } },
      allocation: { select: { status: true, seat: { select: {
        seatNumber: true, centreSession: { select: {
          examSessionId: true, centre: { select: { name: true, district: { select: { name: true } } } },
          session: { select: { dayNumber: true, shiftNumber: true } },
        } },
      } } } },
    },
    take: 2,
  });
  assert.equal(applications.length, 1, "Expected one eligible application. Pass its application ID as the second argument.");
  return applications[0];
}

type Application = Awaited<ReturnType<typeof getApplication>>;

function hubIdentity(application: Application) {
  const secret = process.env.SCENARIO10_ADMIN_TOKEN?.trim();
  assert.ok(secret, "Configure PH_SCORING_ADMIN_TOKEN on the candidate service first.");
  const name = `walkthrough-hub-${application.id}`;
  const token = createHmac("sha256", secret).update(name).digest("base64url");
  return { name, token, tokenHash: hashScanningHubAccessToken(token) };
}

async function questions(revised: boolean) {
  const reason = revised ? revisedReason : baselineReason;
  const existing = await prisma.answerKeyVersion.findFirst({
    where: { examSessionId: sessionId, revisionReason: reason },
    include: { questions: { orderBy: { questionNumber: "asc" } } },
  });
  if (existing) return existing;
  const original = ["A", "B", "C", "D"];
  const corrections = ["B", "C", "A"];
  return createAnswerKeyVersion({
    examSessionId: sessionId, revisionReason: reason,
    questions: Array.from({ length: 150 }, (_, index) => {
      const isDropped = revised && index === 3;
      const answer = (revised ? corrections[index] : original[index]) ?? "A";
      return { questionNumber: index + 1, acceptedAnswers: isDropped ? [] : [answer], isDropped };
    }),
  });
}

async function setup(application: Application) {
  const hub = hubIdentity(application);
  const preferences = [application.districtPreference1, application.districtPreference2, application.districtPreference3];
  const session = await prisma.$transaction(async tx => {
    const existing = await tx.examSession.findUnique({ where: { id: sessionId } });
    const occupied = await tx.examSession.findMany({ select: { dayNumber: true, shiftNumber: true } });
    const slot = [1, 2].flatMap(dayNumber => [1, 2, 3].map(shiftNumber => ({ dayNumber, shiftNumber })))
      .find(candidate => !occupied.some(row => row.dayNumber === candidate.dayNumber && row.shiftNumber === candidate.shiftNumber));
    assert.ok(existing || slot, "No unused exam slot is available for the walkthrough.");
    const exam = existing ?? await tx.examSession.create({ data: { id: sessionId, ...slot! } });
    for (const city of cities) {
      const name = preferences.find(preference => preference.toLowerCase() === city.toLowerCase()) ?? city;
      const district = await tx.examinationDistrict.upsert({ where: { name }, create: { name }, update: {} });
      const centreName = `Walkthrough ${city} Centre`;
      const centre = await tx.examinationCentre.upsert({
        where: { districtId_name: { districtId: district.id, name: centreName } },
        create: { districtId: district.id, name: centreName }, update: {},
      });
      const centreSession = await tx.centreSession.upsert({
        where: { examinationCentreId_examSessionId: { examinationCentreId: centre.id, examSessionId: exam.id } },
        create: { examinationCentreId: centre.id, examSessionId: exam.id }, update: {},
      });
      await tx.examSeat.createMany({
        data: Array.from({ length: 6 }, (_, index) => ({
          centreSessionId: centreSession.id, seatNumber: index + 1,
          groundFloorCompatible: index === 3 || index === 5, scribeAvailable: index >= 4,
        })), skipDuplicates: true,
      });
    }
    const savedHub = await tx.scanningHub.upsert({
      where: { name: hub.name }, create: { name: hub.name, tokenHash: hub.tokenHash }, update: {},
    });
    assert.equal(savedHub.tokenHash === hub.tokenHash, true, "The walkthrough hub credential changed. Use the same configured admin token.");
    return exam;
  });
  const key = await questions(false);
  console.log(JSON.stringify({ applicationId: application.id, applicationNumber: application.applicationNumber,
    examSessionId: session.id, day: session.dayNumber, shift: session.shiftNumber,
    seatCount: await prisma.examSeat.count({ where: { centreSession: { examSessionId: session.id } } }),
    baselineKeyVersion: key.versionNumber, hasPhoto: !!application.candidate.photoObjectKey }));
}

function checkSeat(application: Application) {
  const seat = application.allocation?.seat;
  assert.ok(seat && application.allocation?.status === "ALLOCATED" &&
    seat.centreSession.examSessionId === sessionId, "Run the allocation worker first. The application must hold a walkthrough seat.");
  return seat;
}

async function api<T>(route: string, token: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  headers.set("authorization", `Bearer ${token}`);
  const response = await fetch("http://127.0.0.1:3001" + route, { ...init, headers, signal: AbortSignal.timeout(10_000) });
  const result = await response.json() as { data: T; message?: string };
  if (!response.ok) throw new Error(result.message ?? `Scanning request returned HTTP ${response.status}`);
  return result.data;
}

async function prepareScoring(application: Application, revised: boolean) {
  checkSeat(application);
  const logicalSheetId = `walkthrough-sheet-${application.id}`;
  const sheet = await prisma.answerSheet.findUnique({ where: { logicalSheetId } });
  assert.ok(sheet?.candidateId === application.candidateId && sheet.answers, "Upload the candidate sheet first.");
  assert.equal(await prisma.answerSheet.count({ where: { examSessionId: sessionId } }), 1,
    "The dedicated walkthrough shift must contain just this candidate's sheet.");
  if (revised) {
    const baseline = await prisma.scoringRun.findFirst({
      where: { examSessionId: sessionId, publishedAt: { not: null }, answerKeyVersion: { revisionReason: baselineReason } },
    });
    assert.ok(baseline, "Publish the baseline results before preparing the revised key.");
  }
  const key = await questions(revised);
  const reason = revised ? "Walkthrough revised normalization" : "Walkthrough initial normalization";
  const normalization = await prisma.normalizationVersion.findFirst({
    where: { reason, shiftStatistics: { some: { examSessionId: sessionId } } },
  }) ?? await createNormalizationVersion({
    reason, ...calculateCohortStatistics([{ examSessionId: sessionId, questions: key.questions, answers: [sheet.answers] }]),
  });
  return { answerKeyVersion: key.versionNumber, normalizationVersion: normalization.versionNumber };
}

async function scan(application: Application) {
  checkSeat(application);
  const { token, name, tokenHash } = hubIdentity(application);
  const hub = await prisma.scanningHub.findUnique({ where: { name } });
  assert.ok(hub?.tokenHash === tokenHash, "Run setup first using the same admin token.");
  const logicalSheetId = `walkthrough-sheet-${application.id}`;
  const bytes = await readFile("tests/fixtures/sample-candidate-photo.png");
  const checksum = digest(bytes);
  const batch = await api<{ submissionId: string }>("/api/scanning/batches", token, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ clientBatchId: `walkthrough-${application.id}`, examSessionId: sessionId, logicalSheetIds: [logicalSheetId] }),
  });
  const before = await prisma.answerSheet.findUniqueOrThrow({ where: { logicalSheetId } });
  assert.ok(!before.candidateId || before.candidateId === application.candidateId, "Sheet already belongs to another candidate.");
  if (before.uploadStatus !== "UPLOADED") {
    await api(`/api/scanning/batches/${batch.submissionId}/sheets/${logicalSheetId}`, token, {
      method: "PUT", headers: { "content-type": "image/png", "content-length": String(bytes.length), "x-content-sha256": checksum },
      body: Uint8Array.from(bytes),
    });
  }
  const sheet = await prisma.answerSheet.findUniqueOrThrow({ where: { logicalSheetId } });
  assert.equal(sheet.uploadStatus, "UPLOADED");
  assert.equal(sheet.imageSha256, checksum);
  assert.ok(sheet.objectKey);
  const storage = getObjectStorageClient();
  try {
    const image = await storage.send(new GetObjectCommand({ Bucket: getAnswerSheetsBucket(), Key: sheet.objectKey }));
    assert.ok(image.Body);
    assert.equal(digest(await image.Body.transformToByteArray()), checksum);
  } finally { storage.destroy(); }
  assert.ok(sheet.answers === null || isDeepStrictEqual(sheet.answers, answers), "The persisted answers do not match the walkthrough fixture.");
  if (!sheet.candidateId || sheet.answers === null) {
    await prisma.answerSheet.update({
      where: { id: sheet.id },
      data: { ...(!sheet.candidateId && { candidateId: application.candidateId }), ...(sheet.answers === null && { answers }) },
    });
  }
  console.log(JSON.stringify({ examSessionId: sessionId, submissionId: batch.submissionId,
    uploadedSheets: 1, logReplay: before.uploadStatus === "UPLOADED", ...await prepareScoring(application, false) }));
}

async function main() {
  const [command = "setup", applicationId] = process.argv.slice(2);
  const connection = await pool.connect();
  try {
    await connection.query("SELECT pg_advisory_lock($1, $2)", [20261206, 88]);
    const application = await getApplication(applicationId);
    if (command === "setup") await setup(application);
    else if (command === "status") console.log(JSON.stringify({ applicationId: application.id, seat: checkSeat(application) }));
    else if (command === "scan") await scan(application);
    else if (command === "revise") console.log(JSON.stringify(await prepareScoring(application, true)));
    else if (command === "hub-token") console.log(hubIdentity(application).token);
    else throw new Error("Choose setup, status, scan, revise, or hub-token.");
  } finally {
    try { await connection.query("SELECT pg_advisory_unlock($1, $2)", [20261206, 88]); }
    finally { connection.release(); }
  }
}

void main().catch((error: unknown) => {
  console.error("Walkthrough setup failed:", error instanceof Error ? error.message : "Unknown error");
  process.exitCode = 1;
}).finally(async () => {
  await prisma.$disconnect();
  await pool.end().catch(() => {});
});
