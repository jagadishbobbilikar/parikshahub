import { resolve } from "node:path";
import { asRecord, candidateExchange, examIntakeQueue, hasText, InvalidPlatformEvent } from "../../../packages/shared/src/platform-events";
import { runProjection } from "../../../packages/shared/src/projection-service";

void runProjection({
  port: 3003,
  migrationPath: resolve(__dirname, "intake.sql"),
  exchange: candidateExchange,
  route: "score",
  queue: examIntakeQueue,
  async receive(pool, payload) {
    const event = asRecord(payload);
    if (!event || event.schemaVersion !== 1 || event.eventType !== "SCORING_REQUESTED" ||
        !hasText(event.answerSheetId) || !hasText(event.examSessionId) ||
        !hasText(event.uploadedAt) || !Number.isFinite(Date.parse(event.uploadedAt))) {
      throw new InvalidPlatformEvent("Invalid sheet intake event");
    }
    // A versioned scoring run can reference an already-intaken sheet.
    if (event.scoringRunId !== undefined) return;
    await pool.query(
      `INSERT INTO received_sheet (answer_sheet_id, exam_session_id, uploaded_at)
       VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
      [event.answerSheetId, event.examSessionId, event.uploadedAt]
    );
  },
  register(app, pool) {
    app.get("/api/exams/:sessionId/intake", async (request, response) => {
      const result = await pool.query(
        `SELECT count(*)::int AS "receivedSheets", max(uploaded_at) AS "lastUploadAt"
         FROM received_sheet WHERE exam_session_id = $1`, [request.params.sessionId]
      );
      response.json({ examSessionId: request.params.sessionId, ...result.rows[0] });
    });
  },
}).catch((error: unknown) => {
  console.error("Exam service failed:", error instanceof Error ? error.name : "unknown error");
  process.exitCode = 1;
});
