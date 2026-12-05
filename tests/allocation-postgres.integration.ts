import { deepStrictEqual, equal, ok } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";

const rootDirectory = resolve(__dirname, "..");
const candidateDirectory = resolve(rootDirectory, "apps/candidate-service");
const candidateRequire = createRequire(
  resolve(candidateDirectory, "package.json")
);
const dotenv = candidateRequire("dotenv") as {
  config: (options: { path: string }) => { error?: Error };
};
const dotenvResult = dotenv.config({
  path: resolve(candidateDirectory, ".env"),
});

if (dotenvResult.error && !process.env.DATABASE_URL) {
  throw dotenvResult.error;
}

if (!process.env.DATABASE_URL) {
  throw new Error(
    "Set DATABASE_URL or provide apps/candidate-service/.env before running the PostgreSQL integration test"
  );
}

const baseDatabaseUrl = process.env.DATABASE_URL;
const schemaName = `allocation_it_${randomUUID().replace(/-/g, "")}`;
const schemaDatabaseUrl = new URL(baseDatabaseUrl);
schemaDatabaseUrl.searchParams.set("schema", schemaName);

interface ApplicationSeed {
  id: string;
  preferences: [string, string, string];
  requiresGroundFloor?: boolean;
  requiresScribe?: boolean;
  paymentStatus?: "PENDING" | "SUCCEEDED" | "FAILED" | "WAIVED";
  feeWaiverEligible?: boolean;
}

const applicationSeeds: ApplicationSeed[] = [
  {
    id: "app-a-first",
    preferences: ["Alpha", "Beta", "Gamma"],
    paymentStatus: "SUCCEEDED",
  },
  {
    id: "app-b-second",
    preferences: ["Beta", "Alpha", "Gamma"],
    paymentStatus: "SUCCEEDED",
  },
  {
    id: "app-c-third",
    preferences: ["Beta", "Delta", "Gamma"],
    paymentStatus: "SUCCEEDED",
  },
  {
    id: "app-d-ground-floor",
    preferences: ["Alpha", "Beta", "Gamma"],
    requiresGroundFloor: true,
    paymentStatus: "SUCCEEDED",
  },
  {
    id: "app-e-scribe",
    preferences: ["Gamma", "Alpha", "Beta"],
    requiresScribe: true,
    paymentStatus: "SUCCEEDED",
  },
  {
    id: "app-f-both",
    preferences: ["Gamma", "Alpha", "Beta"],
    requiresGroundFloor: true,
    requiresScribe: true,
    paymentStatus: "SUCCEEDED",
  },
  {
    id: "app-g-paid",
    preferences: ["Alpha", "Beta", "Gamma"],
    paymentStatus: "SUCCEEDED" as const,
  },
  {
    id: "app-h-waived",
    preferences: ["Alpha", "Beta", "Gamma"],
    paymentStatus: "WAIVED" as const,
    feeWaiverEligible: true,
  },
  {
    id: "app-i-unpaid",
    preferences: ["Alpha", "Beta", "Gamma"],
  },
  {
    id: "app-j-extra",
    preferences: ["Alpha", "Beta", "Gamma"],
    paymentStatus: "PENDING",
  },
  {
    id: "app-k-overflow",
    preferences: ["Beta", "Delta", "Alpha"],
    paymentStatus: "SUCCEEDED",
  },
  {
    id: "app-l-failed",
    preferences: ["Alpha", "Beta", "Gamma"],
    paymentStatus: "FAILED",
  },
  {
    id: "app-m-extra",
    preferences: ["Alpha", "Beta", "Gamma"],
    paymentStatus: "SUCCEEDED",
  },
  {
    id: "app-n-extra",
    preferences: ["Alpha", "Beta", "Gamma"],
    paymentStatus: "SUCCEEDED",
  },
  {
    id: "app-o-extra",
    preferences: ["Alpha", "Beta", "Gamma"],
    paymentStatus: "SUCCEEDED",
  },
];

const sessionSeeds = [
  { dayNumber: 1, shiftNumber: 1 },
  { dayNumber: 1, shiftNumber: 2 },
  { dayNumber: 2, shiftNumber: 3 },
];

type IntegrationDatabase =
  typeof import("../apps/candidate-service/src/config/database.js");

const snapshot = async (
  database: IntegrationDatabase,
  applicationIds: string[]
) =>
  database.prisma.applicationAllocation.findMany({
    where: { applicationId: { in: applicationIds } },
    select: {
      applicationId: true,
      status: true,
      seatId: true,
      preferenceRank: true,
      failureReason: true,
      application: {
        select: {
          districtPreference1: true,
          districtPreference2: true,
          districtPreference3: true,
          requiresGroundFloor: true,
          requiresScribe: true,
        },
      },
      seat: {
        select: {
          id: true,
          centreSessionId: true,
          groundFloorCompatible: true,
          scribeAvailable: true,
          centreSession: {
            select: {
              centre: {
                select: {
                  district: { select: { name: true } },
                },
              },
            },
          },
        },
      },
    },
    orderBy: { applicationId: "asc" },
  });

const seedApplications = async (database: IntegrationDatabase) => {
  const applications = new Map<
    string,
    Awaited<ReturnType<typeof database.prisma.application.create>>
  >();

  for (const [index, seed] of applicationSeeds.entries()) {
    const application = await database.prisma.application.create({
      data: {
        id: seed.id,
        applicationNumber: `${schemaName}-${seed.id}`,
        districtPreference1: seed.preferences[0],
        districtPreference2: seed.preferences[1],
        districtPreference3: seed.preferences[2],
        requiresGroundFloor: seed.requiresGroundFloor ?? false,
        requiresScribe: seed.requiresScribe ?? false,
        feeWaiverEligible: seed.feeWaiverEligible ?? false,
        status: "SUBMITTED",
        submittedAt: new Date(Date.UTC(2026, 0, 1, 0, index)),
        candidate: {
          create: {
            fullName: seed.id,
            email: `${seed.id}@allocation-test.invalid`,
            mobile: `+1555${String(index).padStart(7, "0")}`,
            dateOfBirth: new Date("2000-01-01T00:00:00.000Z"),
          },
        },
      },
    });
    applications.set(seed.id, application);

    if (seed.paymentStatus) {
      await database.prisma.payment.create({
        data: {
          applicationId: application.id,
          amountPaisa: seed.paymentStatus === "WAIVED" ? 0 : 50_000,
          status: seed.paymentStatus,
          idempotencyKey: `${schemaName}-${seed.id}-key`,
          gatewayOrderId: `${schemaName}-${seed.id}-order`,
        },
      });
    }
  }

  return applications;
};

const seedCapacity = async (database: IntegrationDatabase) => {
  const districts = new Map<string, string>();
  const districtNames = ["Alpha", "Beta", "Gamma", "Delta"];

  for (const name of districtNames) {
    const district = await database.prisma.examinationDistrict.create({
      data: { name },
    });
    districts.set(name, district.id);
  }

  const centres = new Map<string, string>();
  for (const name of districtNames) {
    const centre = await database.prisma.examinationCentre.create({
      data: {
        name: `${name} Centre`,
        districtId: districts.get(name)!,
      },
    });
    centres.set(name, centre.id);
  }

  const sessions = [];
  for (const sessionSeed of sessionSeeds) {
    sessions.push(
      await database.prisma.examSession.create({ data: sessionSeed })
    );
  }

  const centreSessions = new Map<string, string>();
  for (const [districtName, centreId] of centres) {
    for (const session of sessions) {
      const centreSession = await database.prisma.centreSession.create({
        data: {
          examinationCentreId: centreId,
          examSessionId: session.id,
        },
      });
      centreSessions.set(`${districtName}:${session.dayNumber}-${session.shiftNumber}`, centreSession.id);
    }
  }

  const alphaSessionId = centreSessions.get("Alpha:1-1");
  const gammaSessionId = centreSessions.get("Gamma:2-3");
  ok(alphaSessionId);
  ok(gammaSessionId);

  await database.prisma.examSeat.createMany({
    data: [
      ...Array.from({ length: 7 }, (_, index) => ({
        centreSessionId: alphaSessionId,
        seatNumber: index + 1,
      })),
      {
        centreSessionId: alphaSessionId,
        seatNumber: 8,
        groundFloorCompatible: true,
      },
      {
        centreSessionId: gammaSessionId,
        seatNumber: 1,
        scribeAvailable: true,
      },
      {
        centreSessionId: gammaSessionId,
        seatNumber: 2,
        groundFloorCompatible: true,
        scribeAvailable: true,
      },
      {
        centreSessionId: gammaSessionId,
        seatNumber: 3,
      },
    ],
  });

  return { alphaSessionId };
};

const assertAssignments = async (
  database: IntegrationDatabase,
  records: Awaited<ReturnType<typeof snapshot>>,
  expectedApplicationCount: number
) => {
  equal(records.length, expectedApplicationCount);
  equal(
    new Set(records.map((record) => record.applicationId)).size,
    expectedApplicationCount,
    "each application must have exactly one allocation row"
  );

  const allocated = records.filter((record) => record.status === "ALLOCATED");
  const unallocated = records.filter(
    (record) => record.status === "UNALLOCATED"
  );
  const seatIds = allocated.map((record) => record.seatId);
  equal(new Set(seatIds).size, allocated.length, "a seat cannot be assigned twice");

  const capacityBySession = new Map<string, number>();
  for (const seat of await database.prisma.examSeat.findMany({
    select: { centreSessionId: true },
  })) {
    capacityBySession.set(
      seat.centreSessionId,
      (capacityBySession.get(seat.centreSessionId) ?? 0) + 1
    );
  }

  const assignedBySession = new Map<string, number>();
  for (const record of allocated) {
    ok(record.seat);
    ok(record.preferenceRank);
    const sessionId = record.seat.centreSessionId;
    assignedBySession.set(
      sessionId,
      (assignedBySession.get(sessionId) ?? 0) + 1
    );
    ok(
      (assignedBySession.get(sessionId) ?? 0) <=
        (capacityBySession.get(sessionId) ?? 0),
      `capacity exceeded for centre session ${sessionId}`
    );

    const preferences = [
      record.application.districtPreference1,
      record.application.districtPreference2,
      record.application.districtPreference3,
    ];
    equal(
      record.seat.centreSession.centre.district.name,
      preferences[record.preferenceRank - 1],
      "seat district must match the preference rank"
    );
    if (record.application.requiresGroundFloor) {
      equal(record.seat.groundFloorCompatible, true);
    }
    if (record.application.requiresScribe) {
      equal(record.seat.scribeAvailable, true);
    }
  }

  for (const record of unallocated) {
    equal(record.seatId, null);
    ok(record.failureReason?.length, "unallocated applications need a reason");
  }
};

const run = async () => {
  const previousDatabaseUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = schemaDatabaseUrl.toString();

  let database: IntegrationDatabase | undefined;
  let schemaCreated = false;

  try {
    database = await import(
      "../apps/candidate-service/src/config/database.js"
    );
    await database.pool.query(`CREATE SCHEMA "${schemaName}"`);
    schemaCreated = true;

    const prismaCli = [
      resolve(candidateDirectory, "node_modules/prisma/build/index.js"),
      resolve(rootDirectory, "node_modules/prisma/build/index.js"),
    ].find(existsSync);
    if (!prismaCli) {
      throw new Error("Could not locate the installed Prisma CLI");
    }
    execFileSync(
      process.execPath,
      [prismaCli, "migrate", "deploy", "--schema", "prisma/schema.prisma"],
      {
        cwd: candidateDirectory,
        env: {
          ...process.env,
          DATABASE_URL: schemaDatabaseUrl.toString(),
        },
        stdio: "inherit",
      }
    );

    const { allocateSubmittedApplications } = await import(
      "../apps/candidate-service/src/services/allocation.service.js"
    );
    const applications = await seedApplications(database);
    const { alphaSessionId } = await seedCapacity(database);
    const applicationIds = Array.from(applications.keys());

    const firstRun = await allocateSubmittedApplications();
    equal(firstRun.allocated, 11);
    equal(firstRun.unallocated, 4);

    const initialRecords = await snapshot(database, applicationIds);
    await assertAssignments(database, initialRecords, applicationSeeds.length);
    const byId = new Map(
      initialRecords.map((record) => [record.applicationId, record])
    );

    equal(byId.get("app-a-first")?.preferenceRank, 1);
    equal(byId.get("app-b-second")?.preferenceRank, 2);
    equal(byId.get("app-c-third")?.preferenceRank, 3);
    equal(byId.get("app-k-overflow")?.status, "UNALLOCATED");
    equal(
      byId.get("app-k-overflow")?.failureReason,
      "NO_COMPATIBLE_SEAT_IN_PREFERRED_DISTRICTS"
    );
    equal(byId.get("app-g-paid")?.status, "ALLOCATED");
    equal(byId.get("app-h-waived")?.status, "ALLOCATED");
    equal(byId.get("app-i-unpaid")?.status, "UNALLOCATED");
    equal(byId.get("app-i-unpaid")?.failureReason, "PAYMENT_MISSING");
    equal(byId.get("app-j-extra")?.status, "UNALLOCATED");
    equal(byId.get("app-j-extra")?.failureReason, "PAYMENT_PENDING");
    equal(byId.get("app-l-failed")?.status, "UNALLOCATED");
    equal(byId.get("app-l-failed")?.failureReason, "PAYMENT_FAILED");

    const beforeRetry = initialRecords.map((record) => ({
      applicationId: record.applicationId,
      status: record.status,
      seatId: record.seatId,
      preferenceRank: record.preferenceRank,
      failureReason: record.failureReason,
    }));
    const repeatedRun = await allocateSubmittedApplications();
    equal(repeatedRun.allocated, 0);
    equal(repeatedRun.unallocated, 0);

    const repeatedRecords = await snapshot(database, applicationIds);
    deepStrictEqual(
      repeatedRecords.map((record) => ({
        applicationId: record.applicationId,
        status: record.status,
        seatId: record.seatId,
        preferenceRank: record.preferenceRank,
        failureReason: record.failureReason,
      })),
      beforeRetry,
      "a repeat run must preserve existing assignments"
    );

    await database.prisma.examSeat.create({
      data: {
        centreSessionId: alphaSessionId,
        seatNumber: 9,
      },
    });
    const capacityRetry = await allocateSubmittedApplications();
    equal(capacityRetry.allocated, 1);

    const finalRecords = await snapshot(database, applicationIds);
    await assertAssignments(database, finalRecords, applicationSeeds.length);
    const finalById = new Map(
      finalRecords.map((record) => [record.applicationId, record])
    );
    equal(finalById.get("app-k-overflow")?.status, "ALLOCATED");
    equal(finalById.get("app-k-overflow")?.preferenceRank, 3);

    for (const original of initialRecords) {
      if (original.applicationId === "app-k-overflow") continue;
      const final = finalById.get(original.applicationId);
      ok(final);
      deepStrictEqual(
        {
          status: final.status,
          seatId: final.seatId,
          preferenceRank: final.preferenceRank,
        },
        {
          status: original.status,
          seatId: original.seatId,
          preferenceRank: original.preferenceRank,
        },
        `existing assignment changed for ${original.applicationId}`
      );
    }

    console.log(
      JSON.stringify(
        {
          schema: schemaName,
          seededApplications: applicationSeeds.length,
          initialRun: firstRun,
          idempotentRerun: repeatedRun,
          afterAddingSeat: capacityRetry,
          paidApplicationAllocated:
            finalById.get("app-g-paid")?.status === "ALLOCATED",
          pendingApplicationAllocated:
            finalById.get("app-j-extra")?.status === "ALLOCATED",
          waivedApplicationAllocated:
            finalById.get("app-h-waived")?.status === "ALLOCATED",
          unpaidApplicationAllocated:
            finalById.get("app-i-unpaid")?.status === "ALLOCATED",
          failedPaymentApplicationAllocated:
            finalById.get("app-l-failed")?.status === "ALLOCATED",
          previouslyUnallocatedApplicationAllocated:
            finalById.get("app-k-overflow")?.status === "ALLOCATED",
        },
        null,
        2
      )
    );
  } finally {
    try {
      if (database) {
        try {
          await database.prisma.$disconnect();
        } finally {
          try {
            if (schemaCreated) {
              await database.pool.query(
                `DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`
              );
              const remainingSchema = await database.pool.query<{
                exists: boolean;
              }>(
                "SELECT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = $1) AS exists",
                [schemaName]
              );
              equal(remainingSchema.rows[0]?.exists, false);
            }
          } finally {
            await database.pool.end();
          }
        }
      }
    } finally {
      if (previousDatabaseUrl === undefined) {
        delete process.env.DATABASE_URL;
      } else {
        process.env.DATABASE_URL = previousDatabaseUrl;
      }
    }
  }
};

run().catch((error: unknown) => {
  console.error("PostgreSQL allocation integration test failed.", error);
  process.exitCode = 1;
});
