import { readFile } from "node:fs/promises";
import amqp, { type ConfirmChannel } from "amqplib";
import express, { type Express } from "express";
import { Pool } from "pg";
import { consumePlatformEvents, declareSubscription } from "./platform-events";

interface Projection {
  port: number;
  migrationPath: string;
  exchange: string;
  route: string;
  queue: string;
  register: (app: Express, pool: Pool) => void;
  receive: (pool: Pool, event: unknown) => Promise<void>;
  startPublisher?: (pool: Pool, channel: ConfirmChannel) => Promise<() => Promise<void>>;
}

export const runProjection = async (projection: Projection) => {
  const databaseUrl = process.env.PROJECTION_DATABASE_URL;
  const rabbitUrl = process.env.RABBITMQ_URL;
  if (!databaseUrl || !rabbitUrl) throw new Error("Projection database and RabbitMQ settings are required");
  const pool = new Pool({ connectionString: databaseUrl });
  pool.on("error", error => console.error("Idle projection database client failed:", error.name));
  const broker = await amqp.connect(rabbitUrl);
  const channel = await broker.createConfirmChannel();
  let brokerReady = true;
  const disconnected = () => { brokerReady = false; };
  broker.on("error", disconnected);
  channel.on("error", disconnected);
  const stopped = new Promise<void>(resolve => {
    broker.once("close", resolve);
    channel.once("close", resolve);
    process.once("SIGTERM", resolve);
    process.once("SIGINT", resolve);
  });
  let stopPublisher: (() => Promise<void>) | undefined;
  try {
    await pool.query(await readFile(projection.migrationPath, "utf8"));
    await declareSubscription(channel, projection.exchange, projection.route, projection.queue);
    await consumePlatformEvents(channel, projection.queue, event => projection.receive(pool, event));
    stopPublisher = await projection.startPublisher?.(pool, channel);

    const app = express();
    app.get("/health", async (_request, response) => {
      try {
        if (!brokerReady) throw new Error("Broker unavailable");
        await pool.query("SELECT 1");
        response.json({ ok: true });
      } catch {
        response.status(503).json({ ok: false });
      }
    });
    projection.register(app, pool);
    const server = app.listen(projection.port);
    try {
      await stopped;
      if (!brokerReady) process.exitCode = 1;
    } finally {
      server.close();
    }
  } finally {
    await stopPublisher?.();
    await channel.close().catch(() => {});
    await broker.close().catch(() => {});
    await pool.end();
  }
};
