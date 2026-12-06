import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { HeadObjectCommand } from "@aws-sdk/client-s3";
import app from "../apps/candidate-service/src/app";
import { pool, prisma } from "../apps/candidate-service/src/config/database";
import {
  getAnswerSheetsBucket,
  getObjectStorageClient,
} from "../apps/candidate-service/src/config/object-storage";
import { seedScenario10 } from "../apps/candidate-service/src/scripts/seed-scenario10";

const sessionId = "e6e17fdd-b52e-4f5c-9826-a74c4500bf10";
const namespace = "scenario10-runner";
const candidateNumbers = [1, 2, 3];
const expectedMarks = [[55, 43.75, 49.5], [51.25, 48.75, 51.75]];
const expectedStatistics = [[49.4167, 4.5932], [50.5833, 1.3123]];
type Seed = Awaited<ReturnType<typeof seedScenario10>>;
type Api = <T>(path: string, options?: { body?: object; token?: string }) => Promise<T>;

interface Run {
  id: string;
  status: string;
  totalJobs: number;
  completedJobs: number;
  failedJobs: number;
  skippedSheets: number;
  publishedAt: string | null;
}

interface HistoryEntry {
  revision: number;
  rawMarks: string;
  normalizedMarks: string;
  reason: string;
  answerSheet: { logicalSheetId: string };
  answerKeyVersion: { versionNumber: number };
  normalizationVersion: { versionNumber: number };
}

const verifyKeyChanges = async (baseline: Seed, revised: Seed) => {
  const keys = await Promise.all([baseline, revised].map(({ key }) =>
    prisma.answerKeyQuestion.findMany({ where: { answerKeyVersionId: key.id }, orderBy: { questionNumber: "asc" } })
  ));
  assert.equal(keys[0].length, 150);
  assert.equal(keys[1].length, 150);
  const changed: Array<[number, string[], string[]]> = [];
  const dropped: number[] = [];
  for (const [index, before] of keys[0].entries()) {
    const after = keys[1][index];
    assert.equal(after.questionNumber, before.questionNumber);
    assert.equal(before.isDropped, false);
    if (after.isDropped) {
      assert.deepEqual(after.acceptedAnswers, []);
      dropped.push(after.questionNumber);
    } else if (JSON.stringify(before.acceptedAnswers) !== JSON.stringify(after.acceptedAnswers)) {
      changed.push([after.questionNumber, before.acceptedAnswers, after.acceptedAnswers]);
    }
  }
  assert.deepEqual(changed, [[1, ["A"], ["B"]], [2, ["B"], ["C"]], [3, ["C"], ["A"]]]);
  assert.deepEqual(dropped, [4]);
};

const score = async (api: Api, seed: Seed, stage: number) => {
  const reason = stage === 0 ? "Scenario 10 runner baseline" : "Scenario 10 runner revised key";
  const body = {
    examSessionId: sessionId,
    answerKeyVersionId: seed.key.id,
    normalizationVersionId: seed.normalization.id,
    reason,
  };
  const [run, repeat] = await Promise.all([
    api<Run>("/runs", { body }),
    api<Run>("/runs", { body }),
  ]);
  assert.equal(repeat.id, run.id, "Duplicate requests must resolve to one scoring run");
  const deadline = Date.now() + 45_000;
  let progress: Run;
  do {
    progress = await api<Run>("/runs/" + run.id);
    if (progress.status === "COMPLETED" || progress.failedJobs > 0) break;
    await delay(400);
  } while (Date.now() < deadline);
  assert.equal(progress.status, "COMPLETED", `Run ${run.id} did not complete`);
  assert.deepEqual([progress.totalJobs, progress.completedJobs, progress.failedJobs, progress.skippedSheets], [3, 3, 0, 0]);
  const jobs = await prisma.scoringJob.findMany({
    where: { scoringRunId: run.id },
    include: { answerSheet: true },
  });
  assert.equal(jobs.length, 3);
  for (const number of candidateNumbers) {
    const matching = jobs.filter(job => job.answerSheet.logicalSheetId === `${namespace}-${sessionId}-${number}`);
    assert.equal(matching.length, 1);
    const [job] = matching;
    assert.equal(job.status, "COMPLETED");
    const results = await prisma.scoringResultRevision.findMany({ where: { scoringJobId: job.id } });
    assert.equal(results.length, 1);
    assert.equal(results[0].answerKeyVersionId, seed.key.id);
    assert.equal(results[0].normalizationVersionId, seed.normalization.id);
  }
  const published = await api<Run>(`/runs/${run.id}/publish`, { body: {} });
  assert.ok(published.publishedAt);
  const again = await api<Run>(`/runs/${run.id}/publish`, { body: {} });
  assert.equal(again.publishedAt, published.publishedAt);
  return run.id;
};

const verifyHistory = async (api: Api, baseline: Seed, revised?: Seed) => {
  const current = revised ?? baseline;
  for (const [index, token] of current.tokens.entries()) {
    const logicalSheetId = `${namespace}-${sessionId}-${index + 1}`;
    const history = await api<HistoryEntry[]>("/results/history", { token });
    const stages = revised ? [baseline, revised] : [baseline];
    // A repeat invocation already has the published revised result.
    assert.ok(revised ? history.length === 2 : history.length === 1 || history.length === 2);
    for (const [stage, seed] of stages.entries()) {
      const entry = history.find(row => row.revision === stage + 1);
      assert.ok(entry);
      assert.equal(entry.answerSheet.logicalSheetId, logicalSheetId);
      assert.equal(Number(entry.rawMarks), expectedMarks[stage][index]);
      assert.equal(Number(entry.normalizedMarks), expectedMarks[stage][index]);
      assert.equal(entry.answerKeyVersion.versionNumber, stage + 1);
      assert.equal(entry.normalizationVersion.versionNumber, seed.normalization.versionNumber);
      assert.match(entry.reason, stage === 0 ? /Initial answer key version/ : /Previous result revision 1 was preserved/);
    }
  }
};

const verifyStatistics = (seed: Seed, stage: number) => {
  const [mean, deviation] = expectedStatistics[stage];
  const stats = seed.normalization;
  assert.equal(Number(stats.overallMean), mean);
  assert.equal(Number(stats.overallStandardDeviation), deviation);
  assert.equal(stats.shiftStatistics.length, 1);
  const [shift] = stats.shiftStatistics;
  assert.equal(shift.examSessionId, sessionId);
  assert.equal(Number(shift.shiftMean), mean);
  assert.equal(Number(shift.shiftStandardDeviation), deviation);
};

const main = async () => {
  assert.ok(process.env.RABBITMQ_URL, "RABBITMQ_URL is required");
  getAnswerSheetsBucket();
  const adminToken = randomBytes(32).toString("base64url");
  process.env.SCENARIO10_ADMIN_TOKEN = adminToken;
  const server = app.listen(0, "127.0.0.1");
  let worker: ReturnType<typeof spawn> | undefined;
  try {
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const base = `http://127.0.0.1:${address.port}/api/scoring`;
    const api: Api = async (path, { body, token = adminToken } = {}) => {
      const response = await fetch(base + path, {
        method: body ? "POST" : "GET",
        headers: { authorization: "Bearer " + token, "content-type": "application/json" },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(10_000),
      });
      assert.ok(response.ok, `${path} returned HTTP ${response.status}`);
      return (await response.json()).data;
    };
    worker = spawn(process.execPath, ["--import", "tsx", resolve(__dirname, "../workers/scoring-worker/src/index.ts")], {
      windowsHide: true, stdio: ["ignore", "pipe", "ignore"],
    });
    await new Promise<void>((resolveReady, reject) => {
      const timeout = setTimeout(() => reject(new Error("Scoring worker startup timed out")), 15_000);
      worker!.once("error", () => { clearTimeout(timeout); reject(new Error("Could not start scoring worker")); });
      worker!.once("exit", () => { clearTimeout(timeout); reject(new Error("Scoring worker exited before readiness")); });
      worker!.stdout!.on("data", (chunk: Buffer) => {
        if (chunk.toString().includes("Scoring worker consuming")) {
          clearTimeout(timeout);
          resolveReady();
        }
      });
    });
    const sessions = await prisma.examSession.findMany({
      select: { id: true, dayNumber: true, shiftNumber: true },
    });
    if (!sessions.some(session => session.id === sessionId)) {
      const slots = [2, 1].flatMap(dayNumber => [3, 2, 1].map(shiftNumber => ({ dayNumber, shiftNumber })));
      const available = slots.find(slot => !sessions.some(session =>
        session.dayNumber === slot.dayNumber && session.shiftNumber === slot.shiftNumber
      ));
      assert.ok(available, "Scenario 10 runner requires one unused exam session slot on its first execution");
      await prisma.examSession.create({ data: { id: sessionId, ...available } });
    }
    const baseline = await seedScenario10(sessionId, "initial", namespace);
    verifyStatistics(baseline, 0);
    const baselineRun = await score(api, baseline, 0);
    await verifyHistory(api, baseline);
    const revised = await seedScenario10(sessionId, "revise", namespace);
    verifyStatistics(revised, 1);
    assert.ok(revised.normalization.versionNumber > baseline.normalization.versionNumber);
    await verifyKeyChanges(baseline, revised);
    const revisedRun = await score(api, revised, 1);
    await verifyHistory(api, baseline, revised);
    const unauthenticated = await fetch(base + "/results/history", { signal: AbortSignal.timeout(10_000) });
    assert.equal(unauthenticated.status, 401);
    const sheets = await prisma.answerSheet.findMany({ where: { examSessionId: sessionId } });
    assert.equal(sheets.length, 3);
    for (const sheet of sheets) {
      assert.ok(sheet.objectKey);
      const image = await getObjectStorageClient().send(new HeadObjectCommand({
        Bucket: getAnswerSheetsBucket(), Key: sheet.objectKey,
      }));
      assert.ok(image.ContentLength);
    }
    assert.equal(await prisma.candidate.count({ where: { email: { startsWith: namespace + "-" } } }), 3);
    assert.equal(await prisma.answerKeyVersion.count({ where: { examSessionId: sessionId } }), 2);
    assert.equal(await prisma.shiftNormalizationStatistic.count({ where: { examSessionId: sessionId } }), 2);
    assert.equal(await prisma.scoringRun.count({ where: { examSessionId: sessionId } }), 2);
    assert.equal(await prisma.scoringJob.count({ where: { answerSheet: { examSessionId: sessionId } } }), 6);
    console.log(JSON.stringify({ sessionId, baselineRun, revisedRun, jobs: 6, publishedRevisions: 6 }));
  } finally {
    if (worker && worker.exitCode === null) worker.kill();
    server.close();
  }
};

main().catch((error: unknown) => {
  if (error instanceof assert.AssertionError) {
    console.error(error.message);
  } else {
    const code = error instanceof Error && "code" in error && typeof error.code === "string" &&
      /^P\d{4}$/.test(error.code) ? ` (${error.code})` : "";
    console.error("Scenario 10 runner failed: " + (error instanceof Error ? error.name : "unknown error") + code);
  }
  process.exitCode = 1;
}).finally(async () => {
  await prisma.$disconnect();
  await pool.end().catch(() => {});
});
