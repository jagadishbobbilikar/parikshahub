import { setTimeout as sleep } from "node:timers/promises";
import amqp, { type ConfirmChannel, type ConsumeMessage } from "amqplib";
import { pool, prisma } from "../../../apps/candidate-service/src/config/database";
import {
  ADMIT_CARD_DEAD_QUEUE,
  ADMIT_CARD_QUEUE,
  getAdmitCardExchange,
  publishOutboxBatch,
} from "./outbox-publisher";
import {
  isAdmitCardJobMessage,
  processAdmitCardJob,
  recoverExpiredAdmitCardLeases,
} from "./processor";

const TICK_MS = 500;

const getTestPauseMs = (): number => {
  if (process.env.NODE_ENV !== "test") {
    return 0;
  }
  const value = Number(process.env.ADMIT_CARD_TEST_PAUSE_AFTER_PROCESS_MS ?? "0");
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
};

const getPrefetchCount = (): number => {
  const value = Number(process.env.ADMIT_CARD_PREFETCH ?? "1");
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error("ADMIT_CARD_PREFETCH must be a positive integer");
  }
  return value;
};

const requiredRabbitUrl = (): string => {
  const url = process.env.RABBITMQ_URL?.trim();
  if (!url) {
    throw new Error("RABBITMQ_URL is required for the admit-card worker");
  }
  return url;
};

const handleMessage = async (
  channel: ConfirmChannel,
  message: ConsumeMessage
): Promise<void> => {
  let payload: unknown;
  try {
    payload = JSON.parse(message.content.toString("utf8"));
  } catch {
    channel.nack(message, false, false);
    return;
  }

  if (!isAdmitCardJobMessage(payload)) {
    channel.nack(message, false, false);
    return;
  }

  try {
    await processAdmitCardJob(payload);
    const pauseMs = getTestPauseMs();
    if (pauseMs > 0) {
      await sleep(pauseMs);
    }
    channel.ack(message);
  } catch (error) {
    console.error(`Admit-card job ${payload.cardId} could not be processed.`, error);
    await sleep(1_000);
    channel.nack(message, false, true);
  }
};

export const runAdmitCardWorker = async (): Promise<void> => {
  const connection = await amqp.connect(requiredRabbitUrl());
  const channel = await connection.createConfirmChannel();
  const queue = process.env.ADMIT_CARD_QUEUE?.trim() || ADMIT_CARD_QUEUE;
  const deadQueue =
    process.env.ADMIT_CARD_DEAD_QUEUE?.trim() || ADMIT_CARD_DEAD_QUEUE;
  const exchangeName = getAdmitCardExchange();

  await channel.assertExchange(exchangeName, "direct", {
    durable: true,
  });
  await channel.assertQueue(deadQueue, { durable: true });
  await channel.assertQueue(queue, {
    durable: true,
    arguments: {
      "x-dead-letter-exchange": exchangeName,
      "x-dead-letter-routing-key": "dead",
      "x-max-priority": 10,
    },
  });
  await channel.bindQueue(queue, exchangeName, "generate");
  await channel.bindQueue(deadQueue, exchangeName, "dead");
  await channel.prefetch(getPrefetchCount());

  let tickRunning = false;
  const runMaintenance = async () => {
    if (tickRunning) {
      return;
    }
    tickRunning = true;
    try {
      const recovered = await recoverExpiredAdmitCardLeases();
      const published = await publishOutboxBatch(channel);
      if (recovered > 0 || published > 0) {
        console.log(
          `Admit-card maintenance: recovered=${recovered}, published=${published}`
        );
      }
    } catch (error) {
      console.error("Admit-card queue maintenance failed.", error);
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
      queue,
      (message) => {
        if (message) {
          void handleMessage(channel, message).catch((error: unknown) => {
            console.error("Admit-card message handler failed.", error);
          });
        }
      },
      { noAck: false }
    );
    console.log(`Admit-card worker consuming ${queue}.`);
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
      console.warn("Could not close the admit-card RabbitMQ channel.", error);
    }
    try {
      await connection.close();
    } catch (error) {
      console.warn("Could not close the admit-card RabbitMQ connection.", error);
    }
    try {
      await prisma.$disconnect();
    } finally {
      await pool.end();
    }
  }
};
