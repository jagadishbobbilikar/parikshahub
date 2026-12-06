import { setTimeout as sleep } from "node:timers/promises";
import amqp, { type ConfirmChannel, type ConsumeMessage } from "amqplib";
import { pool, prisma } from "../../../apps/candidate-service/src/config/database";
import {
  declareSubscription, examIntakeQueue, publishedResultQueue, publishedResultRoute,
} from "../../../packages/shared/src/platform-events";
import {
  SCORING_DEAD_QUEUE,
  SCORING_EXCHANGE,
  SCORING_QUEUE,
  publishScoringOutboxBatch,
} from "./outbox-publisher";
import {
  createScoringJobIdempotently,
  InvalidScoringRequestError,
  isScoringRequestedMessage,
} from "./processor";
import {
  markVersionedJobFailedIdempotently,
  scoreVersionedJobIdempotently,
} from "./scoring-processor";

const TICK_MS = 500;
const MAX_DELIVERY_ATTEMPTS = 5;

const requiredRabbitUrl = (): string => {
  const url = process.env.RABBITMQ_URL?.trim();
  if (!url) {
    throw new Error("RABBITMQ_URL is required for the scoring worker");
  }
  return url;
};

const getPrefetchCount = (): number => {
  const value = Number(process.env.SCORING_PREFETCH ?? "10");
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error("SCORING_PREFETCH must be a positive integer");
  }
  return value;
};

const publishConfirmed = (
  channel: ConfirmChannel,
  routingKey: string,
  message: ConsumeMessage,
  attempt: number
): Promise<void> =>
  new Promise((resolve, reject) => {
    const headers = {
      ...message.properties.headers,
      "x-scenario7-attempt": attempt,
    };
    channel.publish(
      SCORING_EXCHANGE,
      routingKey,
      message.content,
      {
        persistent: true,
        contentType: "application/json",
        messageId: message.properties.messageId,
        headers,
      },
      (error) => (error ? reject(error) : resolve())
    );
  });

const readAttempt = (message: ConsumeMessage): number => {
  const value = message.properties.headers?.["x-scenario7-attempt"];
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : 0;
};

export const handleScoringMessage = async (
  channel: ConfirmChannel,
  message: ConsumeMessage
): Promise<void> => {
  let payload: unknown;
  try {
    payload = JSON.parse(message.content.toString("utf8"));
  } catch {
    await publishConfirmed(channel, "dead", message, readAttempt(message));
    channel.ack(message);
    return;
  }
  if (!isScoringRequestedMessage(payload)) {
    await publishConfirmed(channel, "dead", message, readAttempt(message));
    channel.ack(message);
    return;
  }

  try {
    await createScoringJobIdempotently(payload);
    if (payload.scoringJobId) {
      await scoreVersionedJobIdempotently(payload);
    }
    channel.ack(message);
  } catch (error) {
    if (error instanceof InvalidScoringRequestError) {
      await markVersionedJobFailedIdempotently(payload, error);
      console.error(
        `Scoring event ${payload.eventId} failed provenance validation.`,
        error
      );
      await publishConfirmed(channel, "dead", message, readAttempt(message));
      channel.ack(message);
      return;
    }

    const attempt = readAttempt(message) + 1;
    const routingKey = attempt >= MAX_DELIVERY_ATTEMPTS ? "dead" : "score";
    if (attempt >= MAX_DELIVERY_ATTEMPTS) {
      await markVersionedJobFailedIdempotently(payload, error);
    }
    console.error(
      `Scoring event ${payload.eventId} failed on attempt ${attempt}.`,
      error
    );
    await sleep(Math.min(30_000, 1_000 * 2 ** (attempt - 1)));
    await publishConfirmed(channel, routingKey, message, attempt);
    channel.ack(message);
  }
};

export const runScoringWorker = async (): Promise<void> => {
  const connection = await amqp.connect(requiredRabbitUrl());
  const channel = await connection.createConfirmChannel();

  await channel.assertExchange(SCORING_EXCHANGE, "direct", { durable: true });
  await channel.assertQueue(SCORING_DEAD_QUEUE, { durable: true });
  await channel.assertQueue(SCORING_QUEUE, {
    durable: true,
    arguments: {
      "x-dead-letter-exchange": SCORING_EXCHANGE,
      "x-dead-letter-routing-key": "dead",
    },
  });
  await channel.bindQueue(SCORING_QUEUE, SCORING_EXCHANGE, "score");
  await channel.bindQueue(SCORING_DEAD_QUEUE, SCORING_EXCHANGE, "dead");
  await declareSubscription(channel, SCORING_EXCHANGE, "score", examIntakeQueue);
  await declareSubscription(channel, SCORING_EXCHANGE, publishedResultRoute, publishedResultQueue);
  await channel.prefetch(getPrefetchCount());

  let tickRunning = false;
  const runMaintenance = async () => {
    if (tickRunning) {
      return;
    }
    tickRunning = true;
    try {
      const published = await publishScoringOutboxBatch(channel);
      if (published > 0) {
        console.log(`Published ${published} answer-sheet scoring event(s).`);
      }
    } catch (error) {
      console.error("Scoring queue maintenance failed.", error);
    } finally {
      tickRunning = false;
    }
  };

  await runMaintenance();
  const timer = setInterval(() => {
    void runMaintenance();
  }, TICK_MS);
  timer.unref();

  try {
    await channel.consume(
      SCORING_QUEUE,
      (message) => {
        if (message) {
          void handleScoringMessage(channel, message).catch((error: unknown) => {
            console.error("Scoring event handler failed.", error);
            try {
              channel.nack(message, false, true);
            } catch (nackError) {
              console.error("Could not requeue the scoring event.", nackError);
            }
          });
        }
      },
      { noAck: false }
    );
    console.log(`Scoring worker consuming ${SCORING_QUEUE}.`);
    await new Promise<void>((resolve, reject) => {
      connection.once("close", resolve);
      connection.once("error", reject);
      process.once("SIGINT", resolve);
      process.once("SIGTERM", resolve);
    });
  } finally {
    clearInterval(timer);
    try {
      await channel.close();
    } catch (error) {
      console.warn("Could not close the scoring RabbitMQ channel.", error);
    }
    try {
      await connection.close();
    } catch (error) {
      console.warn("Could not close the scoring RabbitMQ connection.", error);
    }
    try {
      await prisma.$disconnect();
    } finally {
      await pool.end();
    }
  }
};
