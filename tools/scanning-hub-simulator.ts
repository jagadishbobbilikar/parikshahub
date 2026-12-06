import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { GetObjectCommand, paginateListObjectsV2 } from "@aws-sdk/client-s3";

interface ApiResponse<T> {
  success: boolean;
  data?: T;
  message?: string;
}

interface BatchProgress {
  submissionId: string;
  expectedSheetCount: number;
  uploadedSheetCount: number;
  missingSheetIds: string[];
  uploadCompletedAt: string | null;
  queuedScoringJobCount: number;
}

interface BatchCreated {
  submissionId: string;
  duplicateSubmission: boolean;
}

const readOptions = (): Map<string, string> => {
  const options = new Map<string, string>();
  const args = process.argv.slice(2);
  for (let index = 0; index < args.length; index += 1) {
    const key = args[index];
    if (!key.startsWith("--") || index + 1 >= args.length) {
      throw new Error(`Expected an option and value, got "${key}"`);
    }
    options.set(key.slice(2), args[index + 1]);
    index += 1;
  }
  return options;
};

const request = async <T>(
  baseUrl: string,
  token: string,
  path: string,
  init: RequestInit
): Promise<{ status: number; data: T }> => {
  const response = await fetch(`${baseUrl}${path}`, {
    ...init,
    signal: AbortSignal.timeout(15_000),
    headers: {
      authorization: `Bearer ${token}`,
      ...init.headers,
    },
  });
  const body = (await response.json()) as ApiResponse<T>;
  if (!response.ok || !body.success || body.data === undefined) {
    throw new Error(body.message ?? `Scanning API returned ${response.status}`);
  }
  return { status: response.status, data: body.data };
};

const sheetBytes = (id: string) => Buffer.from(`scenario7-simulator-image-v1:${id}`, "utf8");
const checksum = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

const verifyPersistence = async (
  examSessionId: string,
  logicalSheetIds: string[],
  submissionIds: string[]
) => {
  const { prisma, pool } = await import("../apps/candidate-service/src/config/database.js");
  const { getAnswerSheetsBucket, getObjectStorageClient } =
    await import("../apps/candidate-service/src/config/object-storage.js");
  try {
    const batches = await prisma.uploadBatch.findMany({
      where: { submissions: { some: { id: { in: submissionIds } } } },
      include: { submissions: true, sheets: true },
    });
    assert.equal(batches.length, 1, "The submissions must share one canonical batch");
    const [batch] = batches;
    assert.equal(batch.examSessionId, examSessionId);
    assert.equal(batch.status, "UPLOAD_COMPLETE");
    assert.ok(batch.uploadCompletedAt);
    assert.equal(batch.expectedSheetCount, logicalSheetIds.length);
    assert.deepEqual(batch.submissions.map(({ id }) => id).sort(), [...submissionIds].sort());
    assert.equal(new Set(batch.submissions.map(({ hubId }) => hubId)).size, submissionIds.length);
    const sheets = await prisma.answerSheet.findMany({
      where: { id: { in: batch.sheets.map(({ answerSheetId }) => answerSheetId) } },
    });
    assert.deepEqual(sheets.map(({ logicalSheetId }) => logicalSheetId).sort(), [...logicalSheetIds].sort());
    const storage = getObjectStorageClient();
    const bucket = getAnswerSheetsBucket();
    for (const sheet of sheets) {
      const bytes = sheetBytes(sheet.logicalSheetId);
      assert.equal(sheet.examSessionId, examSessionId);
      assert.equal(sheet.uploadStatus, "UPLOADED");
      assert.equal(sheet.sizeBytes, bytes.length);
      assert.equal(sheet.imageSha256, checksum(bytes));
      assert.ok(sheet.uploadedAt && sheet.objectKey);
      const keys: string[] = [];
      for await (const page of paginateListObjectsV2({ client: storage }, {
        Bucket: bucket, Prefix: `answer-sheets/${sheet.id}/`,
      })) {
        keys.push(...(page.Contents ?? []).flatMap(item => item.Key ?? []));
      }
      assert.deepEqual(keys, [sheet.objectKey], "Each sheet must have one stored object");
      const image = await storage.send(new GetObjectCommand({ Bucket: bucket, Key: sheet.objectKey }));
      assert.ok(image.Body);
      assert.equal(checksum(await image.Body.transformToByteArray()), sheet.imageSha256);
    }
    const sheetFilter = { answerSheetId: { in: sheets.map(({ id }) => id) } };
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      const events = await prisma.answerSheetOutboxEvent.count({
        where: { ...sheetFilter, eventType: "SCORING_REQUESTED", publishedAt: { not: null } },
      });
      const jobs = await prisma.scoringJob.count({ where: sheetFilter });
      if (events >= sheets.length && jobs >= sheets.length) break;
      await delay(250);
    }
    for (const sheet of sheets) {
      const where = { answerSheetId: sheet.id };
      const events = await prisma.answerSheetOutboxEvent.findMany({ where: { ...where, eventType: "SCORING_REQUESTED" } });
      const jobs = await prisma.scoringJob.findMany({ where });
      assert.equal(events.length, 1, "Each sheet must emit one scoring event");
      assert.equal(events[0].revision, 1);
      assert.ok(events[0].publishedAt, "The scoring event must be published");
      assert.ok(events[0].payload && typeof events[0].payload === "object" && !Array.isArray(events[0].payload));
      assert.equal(events[0].payload.imageSha256, sheet.imageSha256);
      assert.equal(events[0].payload.objectKey, sheet.objectKey);
      assert.equal(jobs.length, 1, "Each sheet must have one scoring job");
      assert.equal(jobs[0].revision, 1);
      assert.equal(jobs[0].status, "QUEUED");
      assert.equal(jobs[0].sourceImageSha256, sheet.imageSha256);
    }
    assert.equal(await prisma.scoringResultRevision.count({ where: sheetFilter }), 0);
    console.log(JSON.stringify({ batch: batch.id, submissions: submissionIds.length,
      sheets: sheets.length, objects: sheets.length, publishedEvents: sheets.length,
      queuedJobs: sheets.length, scoredResults: 0 }));
  } finally {
    await prisma.$disconnect();
    await pool.end().catch(() => {});
  }
};

const getRequired = (
  options: Map<string, string>,
  option: string,
  environment: string
): string => {
  const value = options.get(option) ?? process.env[environment];
  if (!value?.trim()) {
    throw new Error(`Provide --${option} or set ${environment}`);
  }
  return value.trim();
};

const run = async (): Promise<void> => {
  const options = readOptions();
  const baseUrl = (
    options.get("base-url") ??
    process.env.SCANNING_HUB_URL ??
    "http://localhost:3001/api/scanning"
  ).replace(/\/+$/, "");
  const token = getRequired(options, "token", "SCANNING_HUB_TOKEN");
  const examSessionId = getRequired(
    options,
    "exam-session-id",
    "SCENARIO7_EXAM_SESSION_ID"
  );
  const batchId = getRequired(options, "batch-id", "SCENARIO7_BATCH_ID");
  const count = Number(options.get("sheet-count") ?? "5");
  if (!Number.isSafeInteger(count) || count < 1 || count > 10_000) {
    throw new Error("--sheet-count must be an integer from 1 to 10000");
  }
  if (batchId.length > 120) {
    throw new Error("--batch-id must be at most 120 characters");
  }
  const failAfterValue = options.get("fail-after");
  const failAfter =
    failAfterValue === undefined ? null : Number(failAfterValue);
  if (
    failAfter !== null &&
    (!Number.isSafeInteger(failAfter) || failAfter < 0 || failAfter > count)
  ) {
    throw new Error("--fail-after must be between zero and --sheet-count");
  }

  const logicalSheetIds = Array.from(
    { length: count },
    (_value, index) => `${batchId}:${index + 1}`
  );
  const manifest = {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ clientBatchId: batchId, examSessionId, logicalSheetIds }),
  };
  const getProgress = (hubToken: string, submissionId: string) =>
    request<BatchProgress>(baseUrl, hubToken, `/batches/${encodeURIComponent(submissionId)}`, { method: "GET" });
  const upload = async (hubToken: string, submissionId: string, logicalSheetId: string, duplicate: boolean) => {
    const bytes = sheetBytes(logicalSheetId);
    const result = await request<{ duplicate: boolean }>(
      baseUrl, hubToken, `/batches/${encodeURIComponent(submissionId)}/sheets/${encodeURIComponent(logicalSheetId)}`,
      {
        method: "PUT",
        headers: {
          "content-type": "application/octet-stream",
          "content-length": String(bytes.length),
          "x-content-sha256": checksum(bytes),
        },
        body: Uint8Array.from(bytes),
      }
    );
    assert.equal(result.data.duplicate, duplicate);
    assert.equal(result.status, duplicate ? 200 : 201);
  };
  const assertComplete = (progress: BatchProgress) => {
    assert.equal(progress.expectedSheetCount, count);
    assert.equal(progress.uploadedSheetCount, count);
    assert.deepEqual(progress.missingSheetIds, []);
    assert.ok(progress.uploadCompletedAt);
  };
  const created = await request<BatchCreated>(baseUrl, token, "/batches", manifest);
  const submissionId = created.data.submissionId;
  const progress = await getProgress(token, submissionId);
  assert.equal(progress.data.expectedSheetCount, count);
  assert.equal(progress.data.missingSheetIds.length + progress.data.uploadedSheetCount, count);
  console.log(
    `Batch ${batchId}: ${progress.data.uploadedSheetCount}/${progress.data.expectedSheetCount} sheets already uploaded`
  );

  let uploadedThisRun = 0;
  for (const logicalSheetId of progress.data.missingSheetIds) {
    if (failAfter !== null && uploadedThisRun >= failAfter) {
      const partial = (await getProgress(token, submissionId)).data;
      assert.equal(partial.uploadedSheetCount, progress.data.uploadedSheetCount + uploadedThisRun);
      assert.equal(partial.uploadCompletedAt, null);
      throw new Error(
        `Simulated hub interruption after ${uploadedThisRun} upload(s). Resume with the same --batch-id and --sheet-count.`
      );
    }

    await upload(token, submissionId, logicalSheetId, false);
    uploadedThisRun += 1;
    console.log(`Uploaded ${logicalSheetId}`);
  }

  const finalProgress = await getProgress(token, submissionId);
  assertComplete(finalProgress.data);
  console.log(
    `Upload status: ${finalProgress.data.uploadedSheetCount}/${finalProgress.data.expectedSheetCount}; uploadCompletedAt=${finalProgress.data.uploadCompletedAt ?? "pending"}; scoring jobs=${finalProgress.data.queuedScoringJobCount}`
  );

  const duplicateToken = options.get("duplicate-token") ?? process.env.SCANNING_HUB_DUPLICATE_TOKEN;
  const submissionIds = [submissionId];
  if (duplicateToken) {
    const first = await request<BatchCreated>(baseUrl, duplicateToken, "/batches", manifest);
    assert.notEqual(first.data.submissionId, submissionId);
    submissionIds.push(first.data.submissionId);
    const forbidden = await fetch(`${baseUrl}/batches/${encodeURIComponent(submissionId)}`, {
      headers: { authorization: `Bearer ${duplicateToken}` },
      signal: AbortSignal.timeout(15_000),
    });
    assert.equal(forbidden.status, 404, "The second hub must not access the first submission");
    for (const logicalSheetId of logicalSheetIds) {
      await upload(duplicateToken, first.data.submissionId, logicalSheetId, true);
    }
    const repeat = await request<BatchCreated>(baseUrl, duplicateToken, "/batches", manifest);
    assert.equal(repeat.status, 200);
    assert.equal(repeat.data.duplicateSubmission, true);
    assert.equal(repeat.data.submissionId, first.data.submissionId);
    for (const logicalSheetId of logicalSheetIds) {
      await upload(duplicateToken, repeat.data.submissionId, logicalSheetId, true);
    }
    const duplicate = (await getProgress(duplicateToken, repeat.data.submissionId)).data;
    assertComplete(duplicate);
    assert.equal(duplicate.uploadCompletedAt, finalProgress.data.uploadCompletedAt);
    console.log("Second hub replayed the same batch twice; every sheet was identified as a duplicate.");
  }
  if (options.get("verify") === "true") {
    assert.equal(submissionIds.length, 2, "Verification requires a second hub token");
    await verifyPersistence(examSessionId, logicalSheetIds, submissionIds);
  }
};

run().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
