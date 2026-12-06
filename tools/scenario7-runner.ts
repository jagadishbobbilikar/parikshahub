import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { resolve } from "node:path";
import app from "../apps/candidate-service/src/app";
import { pool, prisma } from "../apps/candidate-service/src/config/database";
import { ensureAnswerSheetsBucket, getObjectStorageClient } from "../apps/candidate-service/src/config/object-storage";
import { seedScenario7 } from "../apps/candidate-service/src/scripts/seed-scenario7";

const sessionId = "ecca8d6f-4387-459d-a936-4d2b016656c4";
const sheetCount = 10;
const halfway = sheetCount / 2;

const runSimulator = async (env: NodeJS.ProcessEnv, ...options: string[]) => {
  const child = spawn(process.execPath, [
    "--import", "tsx", resolve(__dirname, "scanning-hub-simulator.ts"),
    "--sheet-count", String(sheetCount), ...options,
  ], { env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout.on("data", chunk => { output += chunk.toString(); });
  child.stderr.on("data", chunk => { output += chunk.toString(); });
  const [code] = await once(child, "close");
  return { code, output };
};

const main = async () => {
  assert.ok(process.env.RABBITMQ_URL, "RABBITMQ_URL is required for Scenario 7");
  await ensureAnswerSheetsBucket(getObjectStorageClient());
  const { access, duplicateAccess } = await seedScenario7(sessionId);
  const batchId = `scenario7-runner-${randomUUID()}`;
  const server = app.listen(0, "127.0.0.1");
  let worker: ReturnType<typeof spawn> | undefined;
  try {
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    worker = spawn(process.execPath, ["--import", "tsx", resolve(__dirname, "../workers/scoring-worker/src/index.ts")], {
      windowsHide: true, stdio: ["ignore", "pipe", "ignore"],
    });
    const scoringWorker = worker;
    await new Promise<void>((ready, reject) => {
      const timer = setTimeout(() => reject(new Error("Scoring worker startup timed out")), 15_000);
      scoringWorker.once("error", () => { clearTimeout(timer); reject(new Error("Scoring worker failed to start")); });
      scoringWorker.once("exit", () => { clearTimeout(timer); reject(new Error("Scoring worker exited")); });
      scoringWorker.stdout!.on("data", (chunk: Buffer) => {
        if (chunk.toString().includes("Scoring worker consuming")) {
          clearTimeout(timer);
          ready();
        }
      });
    });

    const env = {
      ...process.env,
      SCANNING_HUB_URL: `http://127.0.0.1:${address.port}/api/scanning`,
      SCENARIO7_EXAM_SESSION_ID: sessionId,
      SCENARIO7_BATCH_ID: batchId,
      SCANNING_HUB_TOKEN: access.token,
    };
    const interrupted = await runSimulator({ ...env, SCANNING_HUB_DUPLICATE_TOKEN: "" }, "--fail-after", String(halfway));
    assert.equal(interrupted.code, 1, "The initial upload should stop halfway");
    assert.ok(interrupted.output.includes(`Simulated hub interruption after ${halfway} upload(s)`), "The initial upload did not report the expected interruption");
    const sheets = await prisma.answerSheet.groupBy({
      by: ["uploadStatus"],
      where: { examSessionId: sessionId, logicalSheetId: { startsWith: batchId + ":" } },
      _count: { _all: true },
    });
    assert.deepEqual(Object.fromEntries(sheets.map(row => [row.uploadStatus, row._count._all])), {
      PENDING: halfway, UPLOADED: halfway,
    });

    const verificationEnv = { ...env, SCANNING_HUB_DUPLICATE_TOKEN: duplicateAccess.token };
    const verify = async (alreadyUploaded: number) => {
      const result = await runSimulator(verificationEnv, "--verify", "true");
      assert.equal(result.code, 0, "Scanning simulator verification failed");
      assert.ok(result.output.includes(`${alreadyUploaded}/${sheetCount} sheets already uploaded`), "Unexpected persisted upload progress");
      assert.ok(result.output.includes("Second hub replayed the same batch twice"));
      const summary = result.output.split(/\r?\n/).find(line => line.startsWith('{"batch":'));
      assert.ok(summary, "The simulator did not report its database and storage assertions");
      return summary;
    };
    const resumed = await verify(halfway);
    const repeated = await verify(sheetCount);
    assert.equal(repeated, resumed, "Replaying the completed batch changed its verified identity or counts");
    console.log(resumed);
  } finally {
    worker?.kill();
    await new Promise<void>(resolveClose => server.close(() => resolveClose()));
  }
};

main().catch((error: unknown) => {
  console.error("Scenario 7 assertion failed:", error instanceof Error ? error.message : "Unknown error");
  process.exitCode = 1;
}).finally(async () => {
  await prisma.$disconnect();
  await pool.end().catch(() => {});
});
