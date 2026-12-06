import { randomUUID } from "node:crypto";
import type { ConfirmChannel } from "amqplib";
import { prisma } from "../../../apps/candidate-service/src/config/database";
import { Prisma } from "../../../apps/candidate-service/src/generated/prisma/client";
import { candidateExchange, publishedResultRoute } from "../../../packages/shared/src/platform-events";

export const SCORING_EXCHANGE = candidateExchange;
export const SCORING_QUEUE = "answer-sheet.scoring.v1";
export const SCORING_DEAD_QUEUE = "answer-sheet.scoring.dead.v1";

interface OutboxRow {
  id: string;
  eventType: string;
  payload: unknown;
  attempts: number;
}

interface LeasedOutboxEvent extends OutboxRow {
  leaseToken: string;
}

const publishConfirmed = (
  channel: ConfirmChannel,
  routingKey: string,
  body: Buffer,
  messageId: string
): Promise<void> =>
  new Promise((resolve, reject) => {
    channel.publish(
      SCORING_EXCHANGE,
      routingKey,
      body,
      {
        persistent: true,
        contentType: "application/json",
        messageId,
      },
      (error) => (error ? reject(error) : resolve())
    );
  });

const retryDelay = (attempt: number): number =>
  Math.min(30_000, 1_000 * 2 ** Math.min(attempt - 1, 5));

const claimOutboxEvents = async (
  batchSize: number,
  leaseDurationMs: number
): Promise<LeasedOutboxEvent[]> =>
  prisma.$transaction(async (tx) => {
    const databaseUrl = process.env.DATABASE_URL;
    if (!databaseUrl) {
      throw new Error("DATABASE_URL is required to publish scoring events");
    }
    const schema = new URL(databaseUrl).searchParams.get("schema") ?? "public";
    const outboxTable = Prisma.raw(
      `"${schema.replace(/"/g, '""')}"."AnswerSheetOutboxEvent"`
    );
    const rows = await tx.$queryRaw<OutboxRow[]>(Prisma.sql`
      SELECT "id", "eventType", "payload", "attempts"
      FROM ${outboxTable}
      WHERE "publishedAt" IS NULL
        AND "availableAt" <= NOW()
        AND ("leaseExpiresAt" IS NULL OR "leaseExpiresAt" <= NOW())
      ORDER BY "createdAt", "id"
      LIMIT ${batchSize}
      FOR UPDATE SKIP LOCKED
    `);
    const leaseExpiresAt = new Date(Date.now() + leaseDurationMs);
    const leased: LeasedOutboxEvent[] = [];
    for (const row of rows) {
      const leaseToken = randomUUID();
      await tx.answerSheetOutboxEvent.update({
        where: { id: row.id },
        data: {
          leaseToken,
          leaseExpiresAt,
          attempts: { increment: 1 },
        },
      });
      leased.push({ ...row, leaseToken });
    }
    return leased;
  });

export const publishScoringOutboxBatch = async (
  channel: ConfirmChannel,
  batchSize = 100
): Promise<number> => {
  const events = await claimOutboxEvents(batchSize, 30_000);
  let published = 0;
  for (const event of events) {
    try {
      await publishConfirmed(
        channel,
        event.eventType === "RESULT_PUBLISHED" ? publishedResultRoute : "score",
        Buffer.from(JSON.stringify(event.payload)),
        event.id
      );
    } catch (error) {
      await prisma.answerSheetOutboxEvent.updateMany({
        where: { id: event.id, leaseToken: event.leaseToken },
        data: {
          availableAt: new Date(Date.now() + retryDelay(event.attempts)),
          leaseToken: null,
          leaseExpiresAt: null,
        },
      });
      console.error(
        `Could not publish scoring outbox event ${event.id}.`,
        error
      );
      continue;
    }

    await prisma.answerSheetOutboxEvent.updateMany({
      where: { id: event.id, leaseToken: event.leaseToken },
      data: {
        publishedAt: new Date(),
        leaseToken: null,
        leaseExpiresAt: null,
      },
    });
    published += 1;
  }
  return published;
};
