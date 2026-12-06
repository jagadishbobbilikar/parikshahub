import { randomBytes, randomUUID, createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import type { Server } from "node:http";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import amqp from "amqplib";
import type { Express } from "express";
import {
  DeleteBucketCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  S3Client,
} from "@aws-sdk/client-s3";
import { Pool } from "pg";

const rootDirectory = resolve(__dirname, "..");
const candidateDirectory = resolve(rootDirectory, "apps/candidate-service");
const workerDirectory = resolve(rootDirectory, "workers/admit-card-worker");
const candidateRequire = createRequire(
  resolve(candidateDirectory, "package.json")
);
const dotenv = candidateRequire("dotenv") as {
  config: (options: { path: string }) => { error?: Error };
};
const envPath = resolve(candidateDirectory, ".env");
const dotenvResult = dotenv.config({ path: envPath });

if (dotenvResult.error && !process.env.DATABASE_URL) {
  throw dotenvResult.error;
}

const baseDatabaseUrlValue = process.env.DATABASE_URL;
const rabbitmqUrl = process.env.RABBITMQ_URL?.trim();
const s3Endpoint = process.env.S3_ENDPOINT?.trim();
const s3AccessKey = process.env.S3_ACCESS_KEY?.trim();
const s3SecretKey = process.env.S3_SECRET_KEY?.trim();

if (!baseDatabaseUrlValue || !rabbitmqUrl || !s3Endpoint || !s3AccessKey || !s3SecretKey) {
  throw new Error(
    "Set DATABASE_URL, RABBITMQ_URL, S3_ENDPOINT, S3_ACCESS_KEY, and S3_SECRET_KEY in the environment or candidate-service .env"
  );
}

const baseDatabaseUrl = new URL(baseDatabaseUrlValue);
baseDatabaseUrl.searchParams.delete("schema");
const schemaName = `admit_card_it_${randomUUID().replace(/-/g, "")}`;
const scopedDatabaseUrl = new URL(baseDatabaseUrl);
scopedDatabaseUrl.searchParams.set("schema", schemaName);
const scopedDatabaseUrlValue = scopedDatabaseUrl.toString();
const testId = randomUUID().replace(/-/g, "").slice(0, 16);
const photosBucket = `ph-it-${testId}-photos`;
const admitCardsBucket = `ph-it-${testId}-cards`;
const failedBucket = `ph-it-${testId}-missing`;
const exchange = `parikshahub.admit-card.it.${testId}`;
const queue = `admit-card.generate.it.${testId}`;
const deadQueue = `admit-card.dead.it.${testId}`;
const photoKey = "sample-candidates/sample-candidate-photo.png";
const testEnvironment: NodeJS.ProcessEnv = {
  ...process.env,
  DATABASE_URL: scopedDatabaseUrlValue,
  DOTENV_CONFIG_PATH: envPath,
  RABBITMQ_URL: rabbitmqUrl,
  S3_ENDPOINT: s3Endpoint,
  S3_ACCESS_KEY: s3AccessKey,
  S3_SECRET_KEY: s3SecretKey,
  CANDIDATE_PHOTOS_BUCKET: photosBucket,
  ADMIT_CARDS_BUCKET: admitCardsBucket,
  ADMIT_CARD_EXCHANGE: exchange,
  ADMIT_CARD_QUEUE: queue,
  ADMIT_CARD_DEAD_QUEUE: deadQueue,
  ADMIT_CARD_PREFETCH: "1",
  NODE_ENV: "test",
};

const prismaCli = resolve(rootDirectory, "node_modules/prisma/build/index.js");
const tsxCli = candidateRequire.resolve("tsx/cli");
const workerEntry = resolve(workerDirectory, "src/index.ts");
const s3 = new S3Client({
  endpoint: s3Endpoint,
  region: "us-east-1",
  forcePathStyle: true,
  credentials: {
    accessKeyId: s3AccessKey,
    secretAccessKey: s3SecretKey,
  },
});

type IntegrationDatabase =
  typeof import("../apps/candidate-service/src/config/database.js");

const runCli = (
  entry: string,
  args: string[],
  environment: NodeJS.ProcessEnv = testEnvironment
): string =>
  execFileSync(process.execPath, [tsxCli, entry, ...args], {
    cwd: rootDirectory,
    env: environment,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 60_000,
  });

const waitFor = async (
  description: string,
  condition: () => Promise<boolean>,
  timeoutMs = 60_000
): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await condition()) {
      return;
    }
    await sleep(250);
  }
  throw new Error(`Timed out waiting for ${description}`);
};

interface WorkerProcess {
  child: ChildProcess;
  output: () => string;
  waitForLog: (text: string) => Promise<void>;
}

const startWorker = (
  extraEnvironment: NodeJS.ProcessEnv = {}
): WorkerProcess => {
  const child = spawn(
    process.execPath,
    ["--import", "tsx", workerEntry, "worker"],
    {
      cwd: rootDirectory,
      env: { ...testEnvironment, ...extraEnvironment },
      stdio: ["ignore", "pipe", "pipe"],
    }
  );
  let captured = "";
  child.stdout?.on("data", (chunk: Buffer) => {
    captured += chunk.toString();
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    captured += chunk.toString();
  });
  return {
    child,
    output: () => captured,
    waitForLog: (text) =>
      waitFor(`worker startup (${text})`, async () => {
        if (child.exitCode !== null) {
          throw new Error(`Worker exited during startup:\n${captured}`);
        }
        return captured.includes(text);
      }, 30_000),
  };
};

const stopWorker = async (
  worker: WorkerProcess | undefined,
  force = false
): Promise<void> => {
  if (!worker || worker.child.exitCode !== null) {
    return;
  }

  worker.child.kill(force ? "SIGKILL" : "SIGTERM");
  await new Promise<void>((resolveExit, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Worker did not exit after termination:\n${worker.output()}`));
    }, 10_000);
    worker.child.once("exit", () => {
      clearTimeout(timer);
      resolveExit();
    });
  });
};

const deleteBucketAndObjects = async (bucket: string): Promise<void> => {
  let continuationToken: string | undefined;
  do {
    const page = await s3.send(
      new ListObjectsV2Command({
        Bucket: bucket,
        ContinuationToken: continuationToken,
      })
    );
    for (const object of page.Contents ?? []) {
      if (object.Key) {
        await s3.send(
          new DeleteObjectCommand({ Bucket: bucket, Key: object.Key })
        );
      }
    }
    continuationToken = page.IsTruncated
      ? page.NextContinuationToken
      : undefined;
  } while (continuationToken);

  await s3.send(new DeleteBucketCommand({ Bucket: bucket }));
};

const main = async (): Promise<void> => {
  const adminPool = new Pool({ connectionString: baseDatabaseUrl.toString() });
  let schemaCreated = false;
  let database: IntegrationDatabase | undefined;
  let server: Server | undefined;
  let failureWorker: WorkerProcess | undefined;
  let interruptedWorker: WorkerProcess | undefined;
  let photoWorker: WorkerProcess | undefined;
  let recoveryWorker: WorkerProcess | undefined;
  let concurrentWorker: WorkerProcess | undefined;
  let rabbitConnection: Awaited<ReturnType<typeof amqp.connect>> | undefined;
  let testBucketsCreated = false;

  try {
    await adminPool.query(`CREATE SCHEMA "${schemaName}"`);
    schemaCreated = true;

    execFileSync(
      process.execPath,
      [prismaCli, "migrate", "deploy", "--schema", "prisma/schema.prisma"],
      {
        cwd: candidateDirectory,
        env: testEnvironment,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 120_000,
      }
    );

    testBucketsCreated = true;
    runCli(
      resolve(candidateDirectory, "src/scripts/init-object-storage.ts"),
      []
    );
    runCli(
      resolve(candidateDirectory, "src/scripts/init-object-storage.ts"),
      []
    );
    runCli(
      resolve(candidateDirectory, "src/scripts/seed-admit-card-photo.ts"),
      []
    );

    process.env.DATABASE_URL = scopedDatabaseUrlValue;
    process.env.DOTENV_CONFIG_PATH = envPath;
    process.env.S3_ENDPOINT = s3Endpoint;
    process.env.S3_ACCESS_KEY = s3AccessKey;
    process.env.S3_SECRET_KEY = s3SecretKey;
    process.env.CANDIDATE_PHOTOS_BUCKET = photosBucket;
    process.env.ADMIT_CARDS_BUCKET = admitCardsBucket;
    database = await import("../apps/candidate-service/src/config/database.js");

    const district = await database.prisma.examinationDistrict.create({
      data: { name: `Admit card test district ${testId}` },
    });
    const centre = await database.prisma.examinationCentre.create({
      data: {
        name: `Admit card test centre ${testId}`,
        districtId: district.id,
      },
    });
    const session = await database.prisma.examSession.create({
      data: { dayNumber: 1, shiftNumber: 1 },
    });
    const centreSession = await database.prisma.centreSession.create({
      data: {
        examinationCentreId: centre.id,
        examSessionId: session.id,
      },
    });

    const applicationIds: string[] = [];
    const candidateTokens = new Map<string, string>();
    for (let index = 0; index < 4; index += 1) {
      const token = randomBytes(32).toString("base64url");
      const candidate = await database.prisma.candidate.create({
        data: {
          fullName: `Scenario 4 Test Candidate ${index + 1}`,
          email: `admit-card-${testId}-${index}@example.invalid`,
          mobile: `+1556${testId.slice(0, 8)}${index}`,
          dateOfBirth: new Date("2000-01-01T00:00:00.000Z"),
          photoObjectKey: photoKey,
          admitCardAccessTokenHash: createHash("sha256")
            .update(token)
            .digest("hex"),
        },
      });
      const application = await database.prisma.application.create({
        data: {
          applicationNumber: `AC-${testId}-${index}`,
          candidateId: candidate.id,
          districtPreference1: district.name,
          districtPreference2: district.name,
          districtPreference3: district.name,
          status: "SUBMITTED",
          submittedAt: new Date(),
          payment: {
            create: {
              amountPaisa: 50_000,
              status: "SUCCEEDED",
              idempotencyKey: `admit-card-${testId}-${index}-key`,
              gatewayOrderId: `admit-card-${testId}-${index}-order`,
            },
          },
        },
      });
      const seat = await database.prisma.examSeat.create({
        data: {
          centreSessionId: centreSession.id,
          seatNumber: index + 1,
          groundFloorCompatible: true,
          scribeAvailable: true,
        },
      });
      await database.prisma.applicationAllocation.create({
        data: {
          applicationId: application.id,
          seatId: seat.id,
          status: "ALLOCATED",
          preferenceRank: 1,
          allocatedAt: new Date(),
        },
      });
      applicationIds.push(application.id);
      candidateTokens.set(application.id, token);
    }

    const appModule = candidateRequire(
      resolve(candidateDirectory, "src/app.ts")
    ) as { default: Express };
    const httpServer = appModule.default.listen(0);
    server = httpServer;
    await new Promise<void>((resolveListen, reject) => {
      httpServer.once("listening", resolveListen);
      httpServer.once("error", reject);
    });
    const address = httpServer.address();
    if (!address || typeof address === "string") {
      throw new Error("Could not determine candidate-service test port");
    }
    const baseApiUrl = `http://127.0.0.1:${address.port}/api`;
    const firstApplicationId = applicationIds[0];
    const firstToken = candidateTokens.get(firstApplicationId);
    if (!firstToken) {
      throw new Error("Missing test candidate access token");
    }

    const enqueued = runCli(workerEntry, ["enqueue"]);
    if (!enqueued.includes("totalJobs: 4")) {
      throw new Error(`Expected four queued jobs; got:\n${enqueued}`);
    }
    const queuedStatus = await fetch(
      `${baseApiUrl}/applications/${firstApplicationId}/admit-card/status`,
      { headers: { Authorization: `Bearer ${firstToken}` } }
    );
    const queuedStatusBody = (await queuedStatus.json()) as {
      data?: { status?: string; downloadAvailable?: boolean };
    };
    if (
      queuedStatus.status !== 200 ||
      queuedStatusBody.data?.status !== "PENDING" ||
      queuedStatusBody.data.downloadAvailable !== false
    ) {
      throw new Error("Candidate status did not show a queued card as pending");
    }

    const failureEnvironment = {
      ADMIT_CARDS_BUCKET: failedBucket,
    };
    failureWorker = startWorker(failureEnvironment);
    await failureWorker.waitForLog(`consuming ${queue}`);
    try {
      await waitFor(
        "all jobs to fail against the missing output bucket",
        async () => {
          if (failureWorker!.child.exitCode !== null) {
            throw new Error(
              `Failure-test worker exited unexpectedly:\n${failureWorker!.output()}`
            );
          }
          return (
            (await database!.prisma.admitCard.count({
              where: { status: "FAILED" },
            })) === 4
          );
        },
        90_000
      );
    } catch (error) {
      const state = await database.prisma.admitCard.findMany({
        select: { status: true, attemptCount: true, lastError: true },
      });
      throw new Error(
        `${error instanceof Error ? error.message : String(error)}\nCard states: ${JSON.stringify(state)}\nWorker output:\n${failureWorker.output()}`
      );
    }
    const failedCards = await database.prisma.admitCard.findMany({
      select: { attemptCount: true, lastError: true },
    });
    if (failedCards.some((card) => card.attemptCount !== 4 || !card.lastError)) {
      throw new Error("Storage failures were not retried and recorded as expected");
    }
    await stopWorker(failureWorker);
    failureWorker = undefined;

    const retried = runCli(workerEntry, ["retry"]);
    if (!retried.includes("retried: 4")) {
      throw new Error(`Expected four failed jobs to be retried; got:\n${retried}`);
    }

    interruptedWorker = startWorker({
      ADMIT_CARD_TEST_LEASE_DURATION_MS: "1000",
      ADMIT_CARD_TEST_PAUSE_AFTER_CLAIM_MS: "60000",
    });
    await interruptedWorker.waitForLog(`consuming ${queue}`);
    await waitFor(
      "a card to be claimed before terminating its worker",
      async () =>
        (await database!.prisma.admitCard.count({
          where: {
            status: "PROCESSING",
            leaseExpiresAt: { gt: new Date() },
          },
        })) === 1,
      60_000
    );
    const interruptedCard = await database.prisma.admitCard.findFirstOrThrow({
      where: { status: "PROCESSING" },
      select: { id: true, applicationId: true },
    });
    const interruptedCandidateToken = candidateTokens.get(
      interruptedCard.applicationId
    );
    if (!interruptedCandidateToken) {
      throw new Error("Missing token for the processing candidate");
    }
    const processingStatus = await fetch(
      `${baseApiUrl}/applications/${interruptedCard.applicationId}/admit-card/status`,
      { headers: { Authorization: `Bearer ${interruptedCandidateToken}` } }
    );
    const processingStatusBody = (await processingStatus.json()) as {
      data?: { status?: string };
    };
    if (
      processingStatus.status !== 200 ||
      processingStatusBody.data?.status !== "PROCESSING"
    ) {
      throw new Error("Candidate status did not show an in-flight card");
    }

    photoWorker = startWorker({
      ADMIT_CARD_TEST_PAUSE_AFTER_PROCESS_MS: "60000",
    });
    await photoWorker.waitForLog(`consuming ${queue}`);
    await waitFor(
      "a second bulk card to become ready before the photo update",
      async () =>
        Boolean(
          await database!.prisma.admitCard.findFirst({
            where: {
              status: "READY",
              applicationId: { not: interruptedCard.applicationId },
            },
            select: { id: true },
          })
        ),
      60_000
    );
    const readyCardToReplace = await database.prisma.admitCard.findFirstOrThrow({
      where: {
        status: "READY",
        applicationId: { not: interruptedCard.applicationId },
      },
      select: { applicationId: true },
    });
    const replacementApplicationId = readyCardToReplace.applicationId;
    const replacementToken = candidateTokens.get(replacementApplicationId);
    if (!replacementToken) {
      throw new Error("Missing token for the photo-update candidate");
    }
    const oldCard = await database.prisma.admitCard.findUniqueOrThrow({
      where: {
        applicationId_version: {
          applicationId: replacementApplicationId,
          version: 1,
        },
      },
      select: { status: true, verificationToken: true, objectKey: true },
    });
    if (oldCard.status !== "READY" || !oldCard.objectKey) {
      throw new Error("Photo replacement target was not a generated card");
    }
    const photoBytes = await readFile(
      resolve(rootDirectory, "tests/fixtures/sample-candidate-photo.png")
    );
    const photoUpdateResponse = await fetch(
      `${baseApiUrl}/candidates/me/photo`,
      {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${replacementToken}`,
          "Content-Type": "image/png",
        },
        body: new Uint8Array(photoBytes),
      }
    );
    const photoUpdateBody = (await photoUpdateResponse.json()) as {
      data?: { photoUpdated?: boolean; admitCard?: { version?: number } | null };
    };
    if (
      photoUpdateResponse.status !== 202 ||
      photoUpdateBody.data?.photoUpdated !== true ||
      photoUpdateBody.data.admitCard?.version !== 2
    ) {
      throw new Error("Photo update did not queue an urgent replacement card");
    }
    const replacementCard = await database.prisma.admitCard.findUniqueOrThrow({
      where: {
        applicationId_version: {
          applicationId: replacementApplicationId,
          version: 2,
        },
      },
      select: { id: true, status: true, isUrgent: true },
    });
    if (
      replacementCard.status !== "PENDING" ||
      replacementCard.isUrgent !== true
    ) {
      throw new Error("Photo replacement was not persisted as urgent work");
    }

    const oldQrResponse = await fetch(
      `${baseApiUrl}/admit-cards/verify/${oldCard.verificationToken}`
    );
    const oldQrBody = (await oldQrResponse.json()) as {
      data?: { valid?: boolean };
    };
    if (oldQrBody.data?.valid !== false) {
      throw new Error("The replaced card's QR token remained valid");
    }

    const cardCounts = await database.prisma.admitCard.groupBy({
      by: ["applicationId"],
      _count: { _all: true },
    });
    if (
      cardCounts.length !== 4 ||
      cardCounts.some(
        (count) =>
          count._count._all !==
          (count.applicationId === replacementApplicationId ? 2 : 1)
      )
    ) {
      throw new Error("Photo update changed cards belonging to other candidates");
    }
    const activeCardCount = await database.prisma.admitCard.count({
      where: { status: { not: "INVALIDATED" } },
    });
    if (activeCardCount !== 4) {
      throw new Error("Photo replacement left duplicate active cards");
    }

    await waitFor(
      "urgent photo replacement to be published before the worker is killed",
      async () =>
        (await database!.prisma.admitCardOutboxEvent.count({
          where: {
            admitCardId: replacementCard.id,
            eventType: "URGENT_GENERATE",
            publishedAt: { not: null },
          },
        })) === 1
    );
    await stopWorker(interruptedWorker, true);
    interruptedWorker = undefined;
    await stopWorker(photoWorker, true);
    photoWorker = undefined;
    await waitFor(
      "the killed worker's processing lease to expire",
      async () => {
        const card = await database!.prisma.admitCard.findUniqueOrThrow({
          where: { id: interruptedCard.id },
          select: { status: true, leaseExpiresAt: true },
        });
        return (
          card.status === "PROCESSING" &&
          card.leaseExpiresAt !== null &&
          card.leaseExpiresAt <= new Date()
        );
      },
      10_000
    );

    recoveryWorker = startWorker({
      ADMIT_CARD_TEST_LEASE_DURATION_MS: "1000",
      ADMIT_CARD_TEST_PAUSE_AFTER_CLAIM_MS: "1500",
    });
    await recoveryWorker.waitForLog(`consuming ${queue}`);
    await waitFor(
      "the urgent replacement to be selected ahead of queued bulk cards",
      async () =>
        (
          await database!.prisma.admitCard.findUnique({
            where: { id: replacementCard.id },
            select: { status: true },
          })
        )?.status === "PROCESSING",
      30_000
    );
    const pendingBulkCards = await database.prisma.admitCard.count({
      where: {
        status: "PENDING",
        isUrgent: false,
        applicationId: { not: replacementApplicationId },
      },
    });
    if (pendingBulkCards === 0) {
      throw new Error("Urgent work was not selected ahead of pending bulk cards");
    }

    concurrentWorker = startWorker({
      ADMIT_CARD_TEST_LEASE_DURATION_MS: "1000",
      ADMIT_CARD_TEST_PAUSE_AFTER_CLAIM_MS: "1500",
    });
    await concurrentWorker.waitForLog(`consuming ${queue}`);
    await waitFor(
      "two workers to hold different processing cards concurrently",
      async () => {
        const processing = await database!.prisma.admitCard.findMany({
          where: {
            status: "PROCESSING",
            leaseExpiresAt: { gt: new Date() },
          },
          select: { id: true },
        });
        return processing.length >= 2 && new Set(processing.map(({ id }) => id)).size >= 2;
      },
      30_000
    );

    await waitFor(
      "all current cards to finish after worker restart",
      async () => {
        const unfinished = await database!.prisma.admitCard.count({
          where: { status: { in: ["PENDING", "PROCESSING"] } },
        });
        const ready = await database!.prisma.admitCard.count({
          where: { status: "READY" },
        });
        const invalidated = await database!.prisma.admitCard.count({
          where: { status: "INVALIDATED" },
        });
        return unfinished === 0 && ready === 4 && invalidated === 1;
      },
      90_000
    );
    await stopWorker(recoveryWorker);
    recoveryWorker = undefined;
    await stopWorker(concurrentWorker);
    concurrentWorker = undefined;

    const cards = await database.prisma.admitCard.findMany({
      orderBy: [{ applicationId: "asc" }, { version: "asc" }],
      select: {
        id: true,
        applicationId: true,
        generationRunId: true,
        status: true,
        version: true,
        isUrgent: true,
        objectKey: true,
        outputSizeBytes: true,
        outputSha256: true,
      },
    });
    if (cards.length !== 5) {
      throw new Error("Expected four bulk cards and one replacement card");
    }
    for (const applicationId of applicationIds) {
      const applicationCards = cards.filter(
        (card) => card.applicationId === applicationId
      );
      const expectedCount =
        applicationId === replacementApplicationId ? 2 : 1;
      if (applicationCards.length !== expectedCount) {
        throw new Error("An application is missing or has duplicate card versions");
      }
      const currentCard = applicationCards[applicationCards.length - 1];
      if (
        currentCard.status !== "READY" ||
        !currentCard.objectKey ||
        !currentCard.outputSizeBytes ||
        !currentCard.outputSha256
      ) {
        throw new Error("A current admit card is missing a stored PDF");
      }
      if (
        applicationId === replacementApplicationId &&
        (applicationCards[0].status !== "INVALIDATED" ||
          currentCard.version !== 2 ||
          !currentCard.isUrgent)
      ) {
        throw new Error("Photo replacement did not invalidate version one");
      }
    }
    const duplicateActiveCards = await database.prisma.admitCard.groupBy({
      by: ["applicationId"],
      where: { status: { not: "INVALIDATED" } },
      _count: { _all: true },
    });
    if (
      duplicateActiveCards.length !== 4 ||
      duplicateActiveCards.some(({ _count }) => _count._all !== 1)
    ) {
      throw new Error("There is not exactly one active admit card per application");
    }
    const run = await database.prisma.admitCardGenerationRun.findFirstOrThrow({
      where: { totalJobs: 4 },
    });
    if (
      run.status !== "COMPLETED" ||
      run.totalJobs !== 4 ||
      run.completedJobs !== 4 ||
      run.failedJobs !== 0
    ) {
      throw new Error("Generation run did not finish with the expected progress");
    }

    const storedKeys: string[] = [];
    let continuationToken: string | undefined;
    do {
      const page = await s3.send(
        new ListObjectsV2Command({
          Bucket: admitCardsBucket,
          Prefix: "admit-cards/",
          ContinuationToken: continuationToken,
        })
      );
      storedKeys.push(...(page.Contents ?? []).flatMap((item) => item.Key ?? []));
      continuationToken = page.IsTruncated
        ? page.NextContinuationToken
        : undefined;
    } while (continuationToken);
    const historicalCards = cards.filter((card) => card.status === "INVALIDATED");
    if (
      historicalCards.length !== 1 ||
      historicalCards[0].applicationId !== replacementApplicationId ||
      historicalCards[0].version !== 1 ||
      historicalCards[0].objectKey !== oldCard.objectKey
    ) {
      throw new Error("The historical PDF does not match the original photo-replaced card");
    }
    const expectedKeys = cards.map((card) => card.objectKey);
    const storedKeySet = new Set(storedKeys);
    if (
      storedKeySet.size !== storedKeys.length ||
      storedKeySet.size !== cards.length ||
      new Set(expectedKeys).size !== cards.length ||
      expectedKeys.some((key) => !key || !storedKeySet.has(key))
    ) {
      throw new Error("Stored PDFs do not match the active and historical card records one to one");
    }

    for (const card of cards) {
      const stored = await s3.send(new GetObjectCommand({
        Bucket: admitCardsBucket,
        Key: card.objectKey!,
      }));
      const bytes = Buffer.from(await stored.Body!.transformToByteArray());
      if (
        bytes.subarray(0, 5).toString("ascii") !== "%PDF-" ||
        bytes.length !== card.outputSizeBytes ||
        createHash("sha256").update(bytes).digest("hex") !== card.outputSha256
      ) {
        throw new Error(`Stored PDF did not match its ${card.status} card record (version ${card.version})`);
      }
    }
    console.log("Verified four active PDFs and the retained, invalidated version 1 PDF for the photo replacement. No unreferenced objects.");

    const unauthorized = await fetch(
      `${baseApiUrl}/applications/${firstApplicationId}/admit-card/status`
    );
    if (unauthorized.status !== 401) {
      throw new Error("Admit-card status endpoint did not require candidate authorization");
    }
    const statusResponse = await fetch(
      `${baseApiUrl}/applications/${firstApplicationId}/admit-card/status`,
      { headers: { Authorization: `Bearer ${firstToken}` } }
    );
    const statusBody = (await statusResponse.json()) as {
      data?: { status?: string; downloadAvailable?: boolean };
    };
    if (
      statusResponse.status !== 200 ||
      statusBody.data?.status !== "READY" ||
      statusBody.data.downloadAvailable !== true
    ) {
      throw new Error("Candidate admit-card status response was incorrect");
    }
    const otherApplicationId = applicationIds.find(
      (id) => id !== firstApplicationId
    );
    const otherToken = otherApplicationId
      ? candidateTokens.get(otherApplicationId)
      : undefined;
    const crossCandidateResponse = await fetch(
      `${baseApiUrl}/applications/${firstApplicationId}/admit-card/download`,
      { headers: { Authorization: `Bearer ${otherToken}` } }
    );
    if (crossCandidateResponse.status !== 404) {
      throw new Error("Candidate could access another candidate's admit card");
    }
    for (const card of cards.filter((entry) => entry.status === "READY")) {
      const token = candidateTokens.get(card.applicationId);
      const downloadResponse = await fetch(
        `${baseApiUrl}/applications/${card.applicationId}/admit-card/download`,
        { headers: { Authorization: `Bearer ${token}` } }
      );
      const pdf = Buffer.from(await downloadResponse.arrayBuffer());
      if (
        downloadResponse.status !== 200 ||
        pdf.subarray(0, 5).toString("ascii") !== "%PDF-" ||
        createHash("sha256").update(pdf).digest("hex") !== card.outputSha256
      ) {
        throw new Error("Candidate download did not return the active PDF");
      }
    }

    const readyCard = cards.find((card) => card.status === "READY");
    if (!readyCard) {
      throw new Error("No ready card was available for QR verification");
    }
    const readyToken = candidateTokens.get(readyCard.applicationId);
    if (!readyToken) {
      throw new Error("Missing token for the QR verification candidate");
    }
    const verificationToken = await database.prisma.admitCard.findUniqueOrThrow({
      where: { id: readyCard.id },
      select: { verificationToken: true },
    });
    const verificationResponse = await fetch(
      `${baseApiUrl}/admit-cards/verify/${verificationToken.verificationToken}`
    );
    const verificationBody = (await verificationResponse.json()) as {
      data?: { valid?: boolean; version?: number };
    };
    if (
      verificationBody.data?.valid !== true ||
      verificationBody.data.version !== readyCard.version ||
      Object.keys(verificationBody.data ?? {}).sort().join(",") !==
        "valid,version"
    ) {
      throw new Error("QR verification endpoint did not report the ready card");
    }
    const invalidatableCard = cards.find(
      (card) =>
        card.status === "READY" &&
        card.applicationId !== replacementApplicationId
    );
    if (!invalidatableCard) {
      throw new Error("No independent ready card was available to invalidate");
    }
    const invalidatableToken = candidateTokens.get(
      invalidatableCard.applicationId
    );
    if (!invalidatableToken) {
      throw new Error("Missing token for the invalidated card candidate");
    }
    const invalidatableVerificationToken =
      await database.prisma.admitCard.findUniqueOrThrow({
        where: { id: invalidatableCard.id },
        select: { verificationToken: true },
      });
    await database.prisma.admitCard.update({
      where: { id: invalidatableCard.id },
      data: { status: "INVALIDATED", invalidatedAt: new Date() },
    });
    const invalidatedResponse = await fetch(
      `${baseApiUrl}/admit-cards/verify/${invalidatableVerificationToken.verificationToken}`
    );
    const invalidatedBody = (await invalidatedResponse.json()) as {
      data?: { valid?: boolean };
    };
    const invalidatedDownload = await fetch(
      `${baseApiUrl}/applications/${invalidatableCard.applicationId}/admit-card/download`,
      { headers: { Authorization: `Bearer ${invalidatableToken}` } }
    );
    if (
      invalidatedBody.data?.valid !== false ||
      invalidatedDownload.status !== 410
    ) {
      throw new Error("Invalidated card remained downloadable or QR-valid");
    }

    const replacementCardToken = await database.prisma.admitCard.findUniqueOrThrow({
      where: { id: replacementCard.id },
      select: { verificationToken: true },
    });
    await database.prisma.application.update({
      where: { id: replacementApplicationId },
      data: { status: "WITHDRAWN" },
    });
    const withdrawnVerification = await fetch(
      `${baseApiUrl}/admit-cards/verify/${replacementCardToken.verificationToken}`
    );
    const withdrawnVerificationBody = (await withdrawnVerification.json()) as {
      data?: { valid?: boolean; version?: number | null };
    };
    const withdrawnDownload = await fetch(
      `${baseApiUrl}/applications/${replacementApplicationId}/admit-card/download`,
      { headers: { Authorization: `Bearer ${replacementToken}` } }
    );
    const withdrawnStatus = await fetch(
      `${baseApiUrl}/applications/${replacementApplicationId}/admit-card/status`,
      { headers: { Authorization: `Bearer ${replacementToken}` } }
    );
    const withdrawnStatusBody = (await withdrawnStatus.json()) as {
      data?: { status?: string; downloadAvailable?: boolean };
    };
    if (
      withdrawnVerificationBody.data?.valid !== false ||
      withdrawnDownload.status !== 410 ||
      withdrawnStatusBody.data?.status !== "INVALIDATED" ||
      withdrawnStatusBody.data.downloadAvailable !== false
    ) {
      throw new Error("Withdrawn application retained a valid admit card");
    }

    console.log(
      "Scenario 4 integration passed: bulk and urgent cards, expired-lease recovery, concurrent workers, candidate status/privacy, replacement invalidation, and withdrawal QR rejection."
    );
  } finally {
    await stopWorker(failureWorker).catch(() => undefined);
    await stopWorker(interruptedWorker, true).catch(() => undefined);
    await stopWorker(photoWorker, true).catch(() => undefined);
    await stopWorker(recoveryWorker).catch(() => undefined);
    await stopWorker(concurrentWorker).catch(() => undefined);

    if (server) {
      await new Promise<void>((resolveClose) => server!.close(() => resolveClose()));
    }
    if (database) {
      await database.prisma.$disconnect();
    }

    try {
      rabbitConnection = await amqp.connect(rabbitmqUrl);
      const channel = await rabbitConnection.createChannel();
      await channel.deleteQueue(queue);
      await channel.deleteQueue(deadQueue);
      await channel.deleteExchange(exchange);
      await channel.close();
    } catch {
      // The test may have failed before RabbitMQ topology was created.
    } finally {
      await rabbitConnection?.close().catch(() => undefined);
    }

    if (testBucketsCreated) {
      for (const bucket of [photosBucket, admitCardsBucket]) {
        await deleteBucketAndObjects(bucket).catch((error: unknown) => {
          console.error(`Could not clean test bucket ${bucket}.`, error);
        });
      }
    }
    await s3.send(new DeleteBucketCommand({ Bucket: failedBucket })).catch(
      () => undefined
    );
    s3.destroy();

    if (schemaCreated) {
      await adminPool.query(`DROP SCHEMA "${schemaName}" CASCADE`);
      const remaining = await adminPool.query(
        "SELECT schema_name FROM information_schema.schemata WHERE schema_name = $1",
        [schemaName]
      );
      if (remaining.rowCount !== 0) {
        throw new Error(`Temporary schema ${schemaName} was not removed`);
      }
    }
    await adminPool.end();
  }
};

main().catch((error: unknown) => {
  console.error("Scenario 4 integration failed.", error);
  process.exitCode = 1;
});
