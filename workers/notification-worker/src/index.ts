import amqp from "amqplib";
import express from "express";
import {
  asRecord, consumePlatformEvents, declareSubscription, evaluationExchange, hasText,
  InvalidPlatformEvent, notificationQueue, notificationRoute,
} from "../../../packages/shared/src/platform-events";

const deliver = async (baseUrl: string, deliveryId: string, candidateId: string, message: string) => {
  const send = await fetch(baseUrl + "/deliveries", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ deliveryId, recipientRef: candidateId, message }),
    signal: AbortSignal.timeout(5_000),
  });
  await send.arrayBuffer();
  if (send.status !== 202) throw new Error("Notification vendor did not accept the request");
  const receipt = await fetch(baseUrl + "/deliveries/" + encodeURIComponent(deliveryId), {
    signal: AbortSignal.timeout(5_000),
  });
  await receipt.arrayBuffer();
  if (receipt.status !== 200 && receipt.status !== 202 && receipt.status !== 404) {
    throw new Error("Notification vendor receipt is unavailable");
  }
  return receipt.status;
};

const main = async () => {
  const rabbitUrl = process.env.RABBITMQ_URL;
  const sms = process.env.SMS_VENDOR_URL;
  const whatsapp = process.env.WHATSAPP_VENDOR_URL;
  if (!rabbitUrl || !sms || !whatsapp) throw new Error("Notification broker and vendor settings are required");
  const broker = await amqp.connect(rabbitUrl);
  const channel = await broker.createConfirmChannel();
  const stopped = new Promise<void>(resolve => {
    broker.once("close", resolve);
    channel.once("close", resolve);
    process.once("SIGTERM", resolve);
    process.once("SIGINT", resolve);
  });
  let ready = true;
  broker.on("error", () => { ready = false; });
  channel.on("error", () => { ready = false; });
  try {
    await declareSubscription(channel, evaluationExchange, notificationRoute, notificationQueue);
    await consumePlatformEvents(channel, notificationQueue, async payload => {
      const event = asRecord(payload);
      if (!event || event.schemaVersion !== 1 || event.eventType !== "RESULT_NOTIFICATION_REQUESTED" ||
          !hasText(event.eventId) || !hasText(event.candidateId) || !hasText(event.examSessionId) ||
          typeof event.revision !== "number" || !Number.isInteger(event.revision) || event.revision < 1) {
        throw new InvalidPlatformEvent("Invalid notification event");
      }
      const message = `Result revision ${event.revision} is available for exam ${event.examSessionId}.`;
      const smsStatus = await deliver(sms, event.eventId + ":sms", event.candidateId, message);
      if (smsStatus === 200) return;
      if (smsStatus === 202) throw new Error("SMS receipt is pending");
      const fallback = await deliver(whatsapp, event.eventId + ":whatsapp", event.candidateId, message);
      if (fallback !== 200) throw new Error("WhatsApp receipt is pending or missing");
    });
    const app = express();
    app.get("/health", (_request, response) => response.status(ready ? 200 : 503).json({ ok: ready }));
    const server = app.listen(3006);
    try {
      await stopped;
      if (!ready) process.exitCode = 1;
    } finally {
      server.close();
    }
  } finally {
    await channel.close().catch(() => {});
    await broker.close().catch(() => {});
  }
};

void main().catch(error => {
  console.error("Notification worker failed:", error instanceof Error ? error.name : "unknown error");
  process.exitCode = 1;
});
