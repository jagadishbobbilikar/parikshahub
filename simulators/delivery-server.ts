import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import express from "express";
import { asRecord, hasText } from "../packages/shared/src/platform-events";

const mode = process.env.SIMULATOR_KIND;
if (mode !== "sms" && mode !== "whatsapp" && mode !== "department") {
  throw new Error("SIMULATOR_KIND must be sms, whatsapp or department");
}
const db = new DatabaseSync(process.env.SIMULATOR_DATABASE ?? ":memory:");
db.exec(`CREATE TABLE IF NOT EXISTS delivery (
  id TEXT PRIMARY KEY, payload_hash TEXT NOT NULL, state TEXT NOT NULL, visible_at INTEGER NOT NULL
)`);
const app = express();
const digest = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const findDelivery = db.prepare("SELECT payload_hash, state, visible_at FROM delivery WHERE id = ?");
const insertDelivery = db.prepare(
  "INSERT INTO delivery (id, payload_hash, state, visible_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING"
);

app.get("/health", (_request, response) => {
  db.prepare("SELECT 1").get();
  response.json({ ok: true, kind: mode });
});

if (mode === "department") {
  app.post("/selections", express.raw({ type: "application/json", limit: "16kb" }), (request, response) => {
    const secret = process.env.DEPARTMENT_WEBHOOK_SECRET;
    const signature = request.get("x-department-signature") ?? "";
    if (!secret || !/^[a-f0-9]{64}$/i.test(signature) || !Buffer.isBuffer(request.body)) {
      response.sendStatus(401);
      return;
    }
    const expected = createHmac("sha256", secret).update(request.body).digest();
    if (!timingSafeEqual(expected, Buffer.from(signature, "hex"))) {
      response.sendStatus(401);
      return;
    }
    if (process.env.SIMULATOR_UNAVAILABLE === "true") {
      response.sendStatus(503);
      return;
    }
    let event: Record<string, unknown> | undefined;
    try { event = asRecord(JSON.parse(request.body.toString())); } catch { /* invalid event */ }
    if (!event || !hasText(event.eventId) || !hasText(event.postId) ||
        (event.status !== "SELECTED" && event.status !== "WITHDRAWN")) {
      response.sendStatus(400);
      return;
    }
    const hash = digest(request.body);
    const saved = insertDelivery.run(event.eventId, hash, "DELIVERED", Date.now());
    if (findDelivery.get(event.eventId)?.payload_hash !== hash) {
      response.sendStatus(409);
      return;
    }
    response.json({ received: true, duplicate: saved.changes === 0 });
  });
} else {
  app.use(express.json({ limit: "16kb" }));
  let windowSecond = 0;
  let requests = 0;
  app.post("/deliveries", (request, response) => {
    const event = asRecord(request.body);
    if (!event || !hasText(event.deliveryId) || !hasText(event.recipientRef) || !hasText(event.message)) {
      response.sendStatus(400);
      return;
    }
    if (process.env.SIMULATOR_UNAVAILABLE === "true") {
      response.sendStatus(503);
      return;
    }
    const hash = digest(JSON.stringify([event.recipientRef, event.message]));
    const existing = findDelivery.get(event.deliveryId);
    if (existing) {
      response.sendStatus(existing.payload_hash === hash ? 202 : 409);
      return;
    }
    const now = Date.now();
    const nextSecond = Math.floor(now / 1000);
    if (nextSecond !== windowSecond) { windowSecond = nextSecond; requests = 0; }
    const rate = Number(process.env.SIMULATOR_RATE_LIMIT ?? (mode === "sms" ? 100 : 0));
    if (rate > 0 && requests >= rate) {
      response.set("Retry-After", "1").sendStatus(429);
      return;
    }
    requests += 1;
    const dropPercent = Number(process.env.SIMULATOR_DROP_PERCENT ?? 0);
    const lost = parseInt(digest(event.deliveryId).slice(0, 8), 16) % 100 < dropPercent;
    const receiptDelay = Math.max(0, Number(process.env.SIMULATOR_RECEIPT_DELAY_MS) || 0);
    insertDelivery.run(event.deliveryId, hash, lost ? "DROPPED" : "DELIVERED", now + receiptDelay);
    response.sendStatus(202);
  });
  app.get("/deliveries/:id", (request, response) => {
    const delivery = findDelivery.get(request.params.id);
    if (!delivery || delivery.state === "DROPPED") {
      response.sendStatus(404);
      return;
    }
    if (Number(delivery.visible_at) > Date.now()) {
      response.status(202).json({ status: "PENDING" });
      return;
    }
    response.json({ status: "DELIVERED" });
  });
}

const server = app.listen(3005);
const stop = () => server.close(() => db.close());
process.once("SIGINT", stop);
process.once("SIGTERM", stop);
