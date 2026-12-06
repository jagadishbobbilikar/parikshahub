import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { GetObjectCommand, paginateListObjectsV2 } from "@aws-sdk/client-s3";
import { pool, prisma } from "../../apps/candidate-service/src/config/database";
import { getObjectStorageClient } from "../../apps/candidate-service/src/config/object-storage";
import { createScanningHubAccessToken } from "../../apps/candidate-service/src/services/scanning-hub-access-token";
import { allocateSubmittedApplications } from "../../apps/candidate-service/src/services/allocation.service";
import { enqueueAllocatedApplications } from "../../workers/admit-card-worker/src/jobs";
import { calculateCohortStatistics } from "../../apps/candidate-service/src/services/scenario10-normalization";
import { callApi, candidateId, digest, guardLoadStack, jsonPost, latencyStats, option, timedRequests } from "./common";

const secondsSince = (start: number) => (performance.now() - start) / 1_000;
const rate = (count: number, seconds: number) => +(count / seconds).toFixed(2);
const allocationFilter = { applicationId: { startsWith: "load-application-" } };
const pauseUntil = async <T>(label: string, read: () => Promise<T>, done: (value: T) => boolean) => {
  const deadline = Date.now() + 180_000;
  do {
    const value = await read();
    if (done(value)) return value;
    await delay(300);
  } while (Date.now() < deadline);
  throw new Error(`Timed out after 180 seconds waiting for ${label}`);
};

async function allocation() {
  const start = performance.now();
  const result = await allocateSubmittedApplications();
  const seconds = secondsSince(start);
  const records = await prisma.applicationAllocation.findMany({
    where: allocationFilter,
    select: {
      applicationId: true, seatId: true, status: true, preferenceRank: true,
      application: { select: {
        requiresGroundFloor: true, requiresScribe: true, districtPreference1: true,
        districtPreference2: true, districtPreference3: true, feeWaiverEligible: true,
        payment: { select: { status: true } },
      } },
      seat: { select: {
        groundFloorCompatible: true, scribeAvailable: true, centreSessionId: true,
        centreSession: { select: { centre: { select: { district: { select: { name: true } } } } } },
      } },
    },
    orderBy: { applicationId: "asc" },
  });
  const capacities = new Map((await prisma.examSeat.groupBy({
    by: ["centreSessionId"], where: { centreSessionId: { startsWith: "load-centre-session-" } },
    _count: { _all: true },
  })).map(row => [row.centreSessionId, row._count._all]));
  const seats = new Set<string>();
  const perSession = new Map<string, number>();
  let accessible = 0;
  for (const { application, seat, seatId, status, preferenceRank } of records) {
    const eligible = application.payment?.status === "SUCCEEDED" ||
      (application.payment?.status === "WAIVED" && application.feeWaiverEligible);
    assert.equal(status, eligible ? "ALLOCATED" : "UNALLOCATED");
    if (!eligible) { assert.equal(seatId, null); continue; }
    assert.ok(seat && seatId && preferenceRank && !seats.has(seatId));
    seats.add(seatId);
    assert.equal(seat.centreSession.centre.district.name, [
      application.districtPreference1, application.districtPreference2, application.districtPreference3,
    ][preferenceRank - 1]);
    assert.ok(!application.requiresGroundFloor || seat.groundFloorCompatible);
    assert.ok(!application.requiresScribe || seat.scribeAvailable);
    if (application.requiresGroundFloor || application.requiresScribe) accessible += 1;
    const count = (perSession.get(seat.centreSessionId) ?? 0) + 1;
    perSession.set(seat.centreSessionId, count);
    assert.ok(count <= (capacities.get(seat.centreSessionId) ?? 0), "Centre session overbooked");
  }
  assert.equal(records.length, await prisma.application.count({ where: { id: { startsWith: "load-application-" } } }));
  const before = records.map(({ applicationId, seatId, status, preferenceRank }) => ({ applicationId, seatId, status, preferenceRank }));
  const repeat = await allocateSubmittedApplications();
  assert.deepEqual(repeat, { allocated: 0, unallocated: 0 });
  assert.deepEqual(await prisma.applicationAllocation.findMany({
    where: allocationFilter, select: { applicationId: true, seatId: true, status: true, preferenceRank: true },
    orderBy: { applicationId: "asc" },
  }), before);
  console.log(JSON.stringify({ workload: "allocation", applications: records.length, allocated: seats.size,
    unallocated: records.length - seats.size, accessibilityAssignments: accessible, newAssignments: result.allocated,
    seconds: +seconds.toFixed(3), assignmentsPerSecond: rate(result.allocated, seconds), identicalRerun: true }));
}

async function admitCards() {
  const start = performance.now();
  const enqueued = await enqueueAllocatedApplications();
  assert.ok(enqueued.totalJobs > 0, "No new allocated applications are available for the admit-card workload.");
  const queuedSeconds = secondsSince(start);
  const run = await pauseUntil("admit-card generation", () => prisma.admitCardGenerationRun.findUniqueOrThrow({
    where: { id: enqueued.generationRunId },
  }), value => value.status === "COMPLETED" || value.status === "COMPLETED_WITH_ERRORS");
  const seconds = secondsSince(start);
  assert.equal(run.failedJobs, 0);
  assert.equal(run.completedJobs, enqueued.totalJobs);
  const cards = await prisma.admitCard.findMany({
    where: { generationRunId: run.id },
    select: { objectKey: true, status: true, applicationId: true, createdAt: true, generatedAt: true },
  });
  assert.equal(cards.length, enqueued.totalJobs);
  assert.equal(new Set(cards.map(card => card.applicationId)).size, cards.length);
  assert.ok(cards.every(card => card.status === "READY" && card.objectKey && card.generatedAt && card.applicationId.startsWith("load-application-")));
  const duplicate = await prisma.admitCard.groupBy({
    by: ["applicationId"], where: { applicationId: { startsWith: "load-application-" }, status: { not: "INVALIDATED" } },
    _count: { _all: true },
  });
  assert.equal(duplicate.length, cards.length);
  assert.ok(duplicate.every(card => card._count._all === 1));
  const client = getObjectStorageClient();
  const bucket = process.env.ADMIT_CARDS_BUCKET;
  const keys: string[] = [];
  for await (const page of paginateListObjectsV2({ client }, { Bucket: bucket, Prefix: "admit-cards/load-application-" })) {
    keys.push(...(page.Contents ?? []).flatMap(item => item.Key ?? []));
  }
  assert.deepEqual(keys.sort(), cards.map(card => card.objectKey).sort());
  for (const index of new Set([0, cards.length - 1])) {
    const object = await client.send(new GetObjectCommand({ Bucket: bucket, Key: cards[index].objectKey! }));
    assert.equal(Buffer.from(await object.Body!.transformToByteArray()).subarray(0, 5).toString(), "%PDF-");
  }
  console.log(JSON.stringify({ workload: "admit cards", cards: cards.length, storedPdfs: keys.length,
    queueSeconds: +queuedSeconds.toFixed(3), seconds: +seconds.toFixed(3),
    cardsPerSecond: rate(cards.length, seconds), failures: run.failedJobs,
    enqueueToReady: latencyStats(cards.map(card => +card.generatedAt! - +card.createdAt)) }));
}

async function scanningAndScoring() {
  const count = option("sheets", 100);
  assert.ok(count <= 1_000, "Use at most 1,000 sheets in this live worker sample");
  const concurrency = option("concurrency", 8);
  assert.ok(concurrency <= Math.min(count, 64));
  const admin = process.env.SCENARIO10_ADMIN_TOKEN;
  assert.ok(admin, "Set a temporary PH_SCORING_ADMIN_TOKEN for the load Compose project.");
  const occupied = await prisma.examSession.findMany({ select: { dayNumber: true, shiftNumber: true } });
  const slot = [1, 2].flatMap(dayNumber => [1, 2, 3].map(shiftNumber => ({ dayNumber, shiftNumber })))
    .find(candidate => !occupied.some(session =>
      session.dayNumber === candidate.dayNumber && session.shiftNumber === candidate.shiftNumber));
  assert.ok(slot, "The live workload requires an unused exam-session slot.");
  const session = await prisma.examSession.create({ data: slot });
  const { token, tokenHash } = createScanningHubAccessToken();
  const clientBatchId = "load-live-" + randomUUID();
  await prisma.scanningHub.create({ data: { name: clientBatchId, tokenHash } });
  const manifest = { clientBatchId, examSessionId: session.id,
    logicalSheetIds: Array.from({ length: count }, (_, index) => `${clientBatchId}:${index + 1}`) };
  const submit = () => callApi<{ submissionId: string; duplicateSubmission: boolean }>("/api/scanning/batches", jsonPost(manifest), token);
  const batch = await submit();
  const image = await readFile("tests/fixtures/sample-candidate-photo.png");
  const sha256 = digest(image).digest("hex");
  const batchRoute = `/api/scanning/batches/${batch.submissionId}`;
  const upload = (index: number) => callApi<{ duplicate: boolean }>(
    `${batchRoute}/sheets/${encodeURIComponent(manifest.logicalSheetIds[index])}`, {
      method: "PUT", headers: { "content-type": "image/png", "content-length": String(image.length), "x-content-sha256": sha256 },
      body: Uint8Array.from(image),
    }, token
  );
  const timed = await timedRequests(count, concurrency, async index => assert.equal((await upload(index)).duplicate, false));
  console.log(JSON.stringify({ workload: "sheet uploads", bytesPerSheet: image.length, ...timed }));
  assert.equal(timed.failures, 0);
  const replay = await submit();
  assert.equal(replay.submissionId, batch.submissionId, "A replay must return the same submission");
  assert.equal(replay.duplicateSubmission, true, "A replay must be flagged as a duplicate");
  assert.equal((await upload(0)).duplicate, true);
  const progress = await callApi<{ uploadedSheetCount: number; missingSheetIds: string[]; uploadCompletedAt: string }>(batchRoute, {}, token);
  assert.equal(progress.uploadedSheetCount, count);
  assert.deepEqual(progress.missingSheetIds, []);
  assert.ok(progress.uploadCompletedAt);
  const sheets = await prisma.answerSheet.findMany({ where: { examSessionId: session.id }, orderBy: { logicalSheetId: "asc" } });
  assert.deepEqual(sheets.map(sheet => sheet.logicalSheetId), [...manifest.logicalSheetIds].sort());
  const client = getObjectStorageClient();
  const objectKeys = new Set<string>();
  for (const sheet of sheets) {
    assert.ok(sheet.objectKey && !objectKeys.has(sheet.objectKey));
    assert.equal(sheet.imageSha256, sha256);
    objectKeys.add(sheet.objectKey);
    const keys = [];
    for await (const page of paginateListObjectsV2({ client }, {
      Bucket: process.env.ANSWER_SHEETS_BUCKET, Prefix: `answer-sheets/${sheet.id}/`,
    })) keys.push(...(page.Contents ?? []).map(item => item.Key));
    assert.deepEqual(keys, [sheet.objectKey]);
  }
  for (const objectKey of objectKeys) {
    const object = await client.send(new GetObjectCommand({ Bucket: process.env.ANSWER_SHEETS_BUCKET, Key: objectKey }));
    assert.equal(digest(Buffer.from(await object.Body!.transformToByteArray())).digest("hex"), sha256);
  }
  const where = { answerSheet: { examSessionId: session.id } };
  await pauseUntil("upload scoring requests", () => prisma.scoringJob.count({ where: { ...where, scoringRunId: null } }), jobs => jobs === count);
  assert.equal(await prisma.answerSheetOutboxEvent.count({
    where: { ...where, eventType: "SCORING_REQUESTED", publishedAt: { not: null } },
  }), count);

  const answers = sheets.map((_, index) => Object.fromEntries(
    Array.from({ length: 50 + index % 5 }, (_, n) => [String(n + 1), "A"])
  ));
  await prisma.$transaction(sheets.map((sheet, index) => prisma.answerSheet.update({
    where: { id: sheet.id }, data: { candidateId: candidateId(index + 1), answers: answers[index] },
  })));
  const questions = Array.from({ length: 150 }, (_, n) => ({ questionNumber: n + 1, acceptedAnswers: ["A"], isDropped: false }));
  const key = await callApi<{ id: string }>("/api/scoring/answer-keys", jsonPost({
    examSessionId: session.id, revisionReason: "Live load-test key", questions,
  }), admin);
  const normalization = await callApi<{ id: string }>("/api/scoring/normalizations", jsonPost({
    reason: "Live load-test normalization", ...calculateCohortStatistics([{ examSessionId: session.id, questions, answers }]),
  }), admin);
  const scoringRequest = jsonPost({ examSessionId: session.id, answerKeyVersionId: key.id,
    normalizationVersionId: normalization.id, reason: "Live load-test scoring" });
  const start = performance.now();
  const run = await callApi<{ id: string }>("/api/scoring/runs", scoringRequest, admin);
  const scored = await pauseUntil("versioned scoring",
    () => callApi<{ status: string; completedJobs: number; failedJobs: number; skippedSheets: number }>(
      `/api/scoring/runs/${run.id}`, {}, admin
    ), value => value.status === "COMPLETED" || value.failedJobs > 0);
  const seconds = secondsSince(start);
  assert.deepEqual([scored.completedJobs, scored.failedJobs, scored.skippedSheets], [count, 0, 0]);
  assert.equal((await callApi<{ id: string }>("/api/scoring/runs", scoringRequest, admin)).id, run.id);
  const revisions = await prisma.scoringResultRevision.findMany({
    where: { scoringJob: { scoringRunId: run.id } },
  });
  assert.equal(revisions.length, count);
  assert.equal(new Set(revisions.map(result => result.answerSheetId)).size, count);
  const jobs = await prisma.scoringJob.findMany({
    where: { scoringRunId: run.id }, select: { createdAt: true, completedAt: true },
  });
  assert.equal(jobs.length, count);
  assert.ok(jobs.every(job => job.completedAt));
  for (const result of revisions) {
    const index = sheets.findIndex(sheet => sheet.id === result.answerSheetId);
    assert.equal(Number(result.rawMarks), 50 + index % 5);
    assert.equal(Number(result.normalizedMarks), Number(result.rawMarks));
    assert.equal(result.sourceImageSha256, sha256);
    assert.equal(result.answerKeyVersionId, key.id);
    assert.equal(result.normalizationVersionId, normalization.id);
  }
  const published = await callApi<{ publishedAt: string }>(`/api/scoring/runs/${run.id}/publish`, jsonPost({}), admin);
  assert.ok(published.publishedAt);
  console.log(JSON.stringify({ workload: "live scoring", sheets: count, distinctStoredObjects: objectKeys.size,
    uploadEvents: count, queuedUploadJobs: count, publishedRevisions: revisions.length,
    seconds: +seconds.toFixed(3), sheetsPerSecond: rate(count, seconds), failures: scored.failedJobs,
    enqueueToComplete: latencyStats(jobs.map(job => +job.completedAt! - +job.createdAt)) }));
}

async function main() {
  guardLoadStack();
  if (process.argv[2] === "allocation") await allocation();
  else if (process.argv[2] === "admit") await admitCards();
  else if (process.argv[2] === "scanning") await scanningAndScoring();
  else throw new Error("Choose allocation, admit or scanning");
}

void main().catch((error: unknown) => {
  console.error("Operational benchmark failed:", error instanceof Error ? error.message : "unknown error");
  process.exitCode = 1;
}).finally(async () => {
  await prisma.$disconnect();
  await pool.end().catch(() => {});
});
