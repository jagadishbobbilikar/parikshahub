import { resolve } from "node:path";
import {
  asRecord, candidateExchange, declareSubscription, evaluationExchange, hasText,
  InvalidPlatformEvent, notificationQueue, notificationRoute, publishConfirmed,
  publishedResultQueue, publishedResultRoute, type ResultNotification,
} from "../../../packages/shared/src/platform-events";
import { runProjection } from "../../../packages/shared/src/projection-service";

void runProjection({
  port: 3004,
  migrationPath: resolve(__dirname, "results.sql"),
  exchange: candidateExchange,
  route: publishedResultRoute,
  queue: publishedResultQueue,
  async receive(pool, payload) {
    const event = asRecord(payload);
    if (!event || event.schemaVersion !== 1 || event.eventType !== "RESULT_PUBLISHED" ||
        !hasText(event.eventId) || !hasText(event.examSessionId) || !hasText(event.scoringRunId) ||
        !hasText(event.answerSheetId) || !hasText(event.candidateId) ||
        !hasText(event.answerKeyVersionId) || !hasText(event.normalizationVersionId) ||
        !hasText(event.reason) || !hasText(event.rawMarks) || !hasText(event.normalizedMarks) ||
        typeof event.revision !== "number" || !Number.isInteger(event.revision) || event.revision < 1 ||
        !hasText(event.publishedAt) || !Number.isFinite(Date.parse(event.publishedAt))) {
      throw new InvalidPlatformEvent("Invalid published result event");
    }
    const notification: ResultNotification = {
      schemaVersion: 1, eventType: "RESULT_NOTIFICATION_REQUESTED", eventId: event.eventId,
      candidateId: event.candidateId, examSessionId: event.examSessionId, revision: event.revision,
    };
    await pool.query(
      `WITH inserted AS (
         INSERT INTO published_result
           (event_id, exam_session_id, scoring_run_id, answer_sheet_id, revision, published_at, payload)
         VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT DO NOTHING RETURNING event_id
       )
       INSERT INTO notification_outbox (event_id, payload) SELECT event_id, $8 FROM inserted`,
      [event.eventId, event.examSessionId, event.scoringRunId, event.answerSheetId,
        event.revision, event.publishedAt, JSON.stringify(event), JSON.stringify(notification)]
    );
  },
  async startPublisher(pool, channel) {
    await declareSubscription(channel, evaluationExchange, notificationRoute, notificationQueue);
    let current: Promise<void> | undefined;
    const publish = async () => {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const pending = await client.query<{ event_id: string; payload: ResultNotification }>(
          `SELECT event_id, payload FROM notification_outbox WHERE published_at IS NULL
           ORDER BY event_id LIMIT 100 FOR UPDATE SKIP LOCKED`
        );
        for (const event of pending.rows) {
          await publishConfirmed(channel, evaluationExchange, notificationRoute,
            Buffer.from(JSON.stringify(event.payload)), event.event_id);
        }
        await client.query("UPDATE notification_outbox SET published_at = now() WHERE event_id = ANY($1)",
          [pending.rows.map(event => event.event_id)]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    };
    const timer = setInterval(() => {
      if (current) return;
      current = publish().catch(error => console.error("Evaluation notification publication failed:", error.name))
        .finally(() => { current = undefined; });
    }, 500);
    return async () => { clearInterval(timer); await current; };
  },
  register(app, pool) {
    app.get("/api/evaluation/sessions/:sessionId/summary", async (request, response) => {
      const result = await pool.query(
        `SELECT count(*)::int AS "publishedRevisions", count(DISTINCT scoring_run_id)::int AS "publishedRuns",
                count(DISTINCT answer_sheet_id)::int AS "scoredSheets"
         FROM published_result WHERE exam_session_id = $1`, [request.params.sessionId]
      );
      response.json({ examSessionId: request.params.sessionId, ...result.rows[0] });
    });
  },
}).catch((error: unknown) => {
  console.error("Evaluation service failed:", error instanceof Error ? error.name : "unknown error");
  process.exitCode = 1;
});
