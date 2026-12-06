import { randomUUID } from "node:crypto";
import type { ConfirmChannel } from "amqplib";
import { prisma } from "../../../apps/candidate-service/src/config/database";
import { Prisma } from "../../../apps/candidate-service/src/generated/prisma/client";

export const ADMIT_CARD_EXCHANGE = "parikshahub.admit-card.v1";
export const ADMIT_CARD_QUEUE = "admit-card.generate.v1";
export const ADMIT_CARD_DEAD_QUEUE = "admit-card.dead.v1";

export const getAdmitCardExchange = (): string =>
  process.env.ADMIT_CARD_EXCHANGE?.trim() || ADMIT_CARD_EXCHANGE;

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
  exchange: string,
  routingKey: string,
  body: Buffer,
  messageId: string,
  priority: number
): Promise<void> =>
  new Promise((resolve, reject) => {
    channel.publish(
      exchange,
      routingKey,
      body,
      {
        persistent: true,
        contentType: "application/json",
        messageId,
        priority,
      },
      (error) => (error ? reject(error) : resolve())
    );
  });

const claimOutboxEvents = async (
  batchSize: number,
  leaseDurationMs: number
): Promise<LeasedOutboxEvent[]> =>
  prisma.$transaction(async (tx) => {
    const databaseUrl = process.env.DATABASE_URL;
    if (!databaseUrl) {
      throw new Error("DATABASE_URL is required to publish admit-card events");
    }
    const schema = new URL(databaseUrl).searchParams.get("schema") ?? "public";
    const outboxTable = Prisma.raw(
      `"${schema.replace(/"/g, '""')}"."AdmitCardOutboxEvent"`
    );
    const urgentRows = await tx.$queryRaw<OutboxRow[]>(Prisma.sql`
      SELECT "id", "eventType", "payload", "attempts"
      FROM ${outboxTable}
      WHERE "publishedAt" IS NULL
        AND "availableAt" <= NOW()
        AND "eventType" = 'URGENT_GENERATE'
        AND ("leaseExpiresAt" IS NULL OR "leaseExpiresAt" <= NOW())
      ORDER BY "createdAt", "id"
      LIMIT ${batchSize}
      FOR UPDATE SKIP LOCKED
    `);
    const remaining = batchSize - urgentRows.length;
    const bulkRows =
      remaining === 0
        ? []
        : await tx.$queryRaw<OutboxRow[]>(Prisma.sql`
            SELECT "id", "eventType", "payload", "attempts"
            FROM ${outboxTable}
            WHERE "publishedAt" IS NULL
              AND "availableAt" <= NOW()
              AND "eventType" <> 'URGENT_GENERATE'
              AND ("leaseExpiresAt" IS NULL OR "leaseExpiresAt" <= NOW())
            ORDER BY "createdAt", "id"
            LIMIT ${remaining}
            FOR UPDATE SKIP LOCKED
          `);
    const rows = [...urgentRows, ...bulkRows];

    const leaseExpiresAt = new Date(Date.now() + leaseDurationMs);
    const leased: LeasedOutboxEvent[] = [];
    for (const row of rows) {
      const leaseToken = randomUUID();
      await tx.admitCardOutboxEvent.update({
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

const retryDelay = (attempt: number): number =>
  Math.min(30_000, 1_000 * 2 ** Math.min(attempt - 1, 5));

export const publishOutboxBatch = async (
  channel: ConfirmChannel,
  batchSize = 50
): Promise<number> => {
  const events = await claimOutboxEvents(batchSize, 30_000);
  const exchange = getAdmitCardExchange();
  let published = 0;

  for (const event of events) {
    try {
      const routingKey =
        event.eventType === "DEAD_LETTER" ? "dead" : "generate";
      await publishConfirmed(
        channel,
        exchange,
        routingKey,
        Buffer.from(JSON.stringify(event.payload)),
        event.id,
        event.eventType === "URGENT_GENERATE" ? 10 : 0
      );
      await prisma.admitCardOutboxEvent.updateMany({
        where: { id: event.id, leaseToken: event.leaseToken },
        data: {
          publishedAt: new Date(),
          leaseToken: null,
          leaseExpiresAt: null,
        },
      });
      published += 1;
    } catch (error) {
      await prisma.admitCardOutboxEvent.updateMany({
        where: { id: event.id, leaseToken: event.leaseToken },
        data: {
          availableAt: new Date(Date.now() + retryDelay(event.attempts)),
          leaseToken: null,
          leaseExpiresAt: null,
        },
      });
      console.error(`Could not publish admit-card outbox event ${event.id}.`, error);
    }
  }

  return published;
};
