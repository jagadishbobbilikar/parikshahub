import { setTimeout as delay } from "node:timers/promises";
import type { ConfirmChannel, ConsumeMessage } from "amqplib";

export const candidateExchange = "parikshahub.scoring.v1";
export const evaluationExchange = "parikshahub.evaluation.v1";
export const examIntakeQueue = "exam.intake.v1";
export const publishedResultQueue = "evaluation.published.v1";
export const notificationQueue = "notifications.result.v1";
export const publishedResultRoute = "result.published";
export const notificationRoute = "notification.requested";

export interface PublishedResult {
  schemaVersion: 1;
  eventType: "RESULT_PUBLISHED";
  eventId: string;
  examSessionId: string;
  scoringRunId: string;
  answerSheetId: string;
  candidateId: string;
  revision: number;
  rawMarks: string;
  normalizedMarks: string;
  answerKeyVersionId: string;
  normalizationVersionId: string;
  reason: string;
  publishedAt: string;
}

export interface ResultNotification {
  schemaVersion: 1;
  eventType: "RESULT_NOTIFICATION_REQUESTED";
  eventId: string;
  examSessionId: string;
  candidateId: string;
  revision: number;
}

export const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;

export const hasText = (value: unknown): value is string => typeof value === "string" && value.length > 0;

export const declareSubscription = async (
  channel: ConfirmChannel, exchange: string, route: string, queue: string
) => {
  await channel.assertExchange(exchange, "direct", { durable: true });
  await channel.assertQueue(queue, { durable: true });
  await channel.assertQueue(queue + ".dead", { durable: true });
  await channel.bindQueue(queue, exchange, route);
};

export const publishConfirmed = (
  channel: ConfirmChannel, exchange: string, route: string, content: Buffer,
  messageId?: string, headers?: Record<string, unknown>
) => new Promise<void>((resolve, reject) => {
  channel.publish(exchange, route, content, {
    persistent: true, contentType: "application/json", messageId, headers,
  }, error => error ? reject(error) : resolve());
});

export class InvalidPlatformEvent extends Error {}

export const consumePlatformEvents = async (
  channel: ConfirmChannel, queue: string, handle: (event: unknown) => Promise<void>
) => {
  await channel.prefetch(8);
  const consume = async (message: ConsumeMessage) => {
    try {
      let event: unknown;
      try {
        event = JSON.parse(message.content.toString());
      } catch {
        throw new InvalidPlatformEvent("Invalid JSON");
      }
      await handle(event);
      channel.ack(message);
    } catch (error) {
      const previous = message.properties.headers?.["x-platform-attempt"];
      const attempt = (typeof previous === "number" ? previous : 0) + 1;
      const terminal = error instanceof InvalidPlatformEvent || attempt >= 6;
      if (!terminal) await delay(Math.min(15_000, 500 * 2 ** (attempt - 1)));
      await publishConfirmed(channel, "", terminal ? queue + ".dead" : queue,
        message.content, message.properties.messageId, { "x-platform-attempt": attempt });
      channel.ack(message);
    }
  };
  await channel.consume(queue, message => {
    if (message) void consume(message).catch(() => {
      try { channel.nack(message, false, true); } catch { /* broker redelivers on channel close */ }
    });
  });
};
