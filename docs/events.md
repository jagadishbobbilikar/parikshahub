# Events and queues

RabbitMQ messages use durable direct exchanges and persistent JSON delivery.
Delivery is at least once. PostgreSQL rows, stable version keys, and vendor
idempotency keys determine whether a repeated delivery changes state.

| Exchange / routing key | Queue | Producer → consumer | Contract and failure handling |
| --- | --- | --- | --- |
| `parikshahub.admit-card.v1 / generate` | `admit-card.generate.v1` | Candidate admit-card outbox → admit-card workers | `GENERATE` or `URGENT_GENERATE`. Priority 0 for bulk and 10 for replacements, with `x-max-priority=10`. A worker claims a database lease. Expiry permits recovery. Handler failures retry with backoff and become terminal at four attempts, or immediately for permanent input failures. |
| `parikshahub.admit-card.v1 / dead` | `admit-card.dead.v1` | Admit worker and broker → operator | Terminal failures or rejected invalid queue payloads. Published outbox failures remain pending with backoff. |
| `parikshahub.scoring.v1 / score` | `answer-sheet.scoring.v1` | Scanning or scoring-run transaction → scoring worker | `SCORING_REQUESTED` v1. Intake creates one queue job per sheet/revision. With a scoring run, the worker computes marks and persists one immutable result revision. Retries use `x-scenario7-attempt`, exponential backoff, and at most five attempts. |
| `parikshahub.scoring.v1 / score` | `exam.intake.v1` | Same scoring publisher → exam service | Only initial intake events count. Versioned scoring events are acknowledged without increasing intake. The ledger deduplicates by sheet ID. |
| `parikshahub.scoring.v1 / dead` | `answer-sheet.scoring.dead.v1` | Scoring worker or broker → operator | Invalid JSON, schema or provenance failures, or exhausted retries. |
| `parikshahub.scoring.v1 / result.published` | `evaluation.published.v1` | Candidate publication outbox → evaluation service | `RESULT_PUBLISHED` v1. One event per result revision. Evaluation inserts its projection and notification outbox together, deduplicating by event ID and sheet/revision. |
| `parikshahub.evaluation.v1 / notification.requested` | `notifications.result.v1` | Evaluation notification outbox → notification worker | `RESULT_NOTIFICATION_REQUESTED` v1. The worker checks an SMS receipt, falls back to WhatsApp after a silent drop, and retries pending or unavailable deliveries. |
| Default exchange / queue name | `exam.intake.v1.dead`, `evaluation.published.v1.dead`, `notifications.result.v1.dead` | Shared projection/notification consumer → operator | Invalid messages are dead-lettered immediately. Other errors retry up to six attempts with `x-platform-attempt` and capped exponential backoff. Republish is confirmed before acknowledging the prior delivery. |

The candidate outbox publisher leases rows with `FOR UPDATE SKIP LOCKED`,
uses broker confirms, and records publication in PostgreSQL. A crash between
confirm and marking the row may replay it. The evaluation publisher also
uses row locking and confirms. Restarting a publisher resumes pending rows.
Allocation runs as a one-shot CLI and has no broker queue.

## Message payloads

| Message | JSON fields and version |
| --- | --- |
| Admit-card command | `cardId`, `applicationId`, `generationRunId`, `version`, `isUrgent`. Failure records can include `failureReason` and `attemptCount`. The outbox event type determines priority and routing. The topology is v1 and the body has no separate schema-version field. |
| `SCORING_REQUESTED` | `schemaVersion: 1`, `eventType`, `eventId`, `answerSheetId`, `logicalSheetId`, `examSessionId`, `traceId`, `imageSha256`, `objectKey`, `uploadedAt`. A versioned scoring run also supplies `scoringJobId`, `scoringJobRevision`, `scoringRunId`, `answerKeyVersionId` and `normalizationVersionId`. |
| `RESULT_PUBLISHED` | `schemaVersion: 1`, `eventType`, `eventId` (result revision ID), `examSessionId`, `scoringRunId`, `answerSheetId`, opaque `candidateId`, numeric `revision`, decimal-string `rawMarks` and `normalizedMarks`, `answerKeyVersionId`, `normalizationVersionId`, `reason`, ISO `publishedAt`. |
| `RESULT_NOTIFICATION_REQUESTED` | `schemaVersion: 1`, `eventType`, `eventId` (same result revision ID), `examSessionId`, opaque `candidateId`, numeric `revision`. The worker uses `eventId:sms` and `eventId:whatsapp` as simulator delivery IDs. |

Scan trace IDs, scoring run IDs, and result revision IDs support correlation
within their flows. Full request-to-event tracing and mixed-version rolling
deployment have not been established.

## Signed HTTP callbacks

The payment simulator signs the dot-joined values
`gatewayEventId.paymentId.gatewayOrderId.gatewayPaymentId.amountPaisa.eventType`
with HMAC-SHA256. Send the hex digest in `X-Gateway-Signature`. A repeated
event ID is acknowledged without another charge or state transition. Payment
events are database audit records and HTTP callbacks, rather than broker jobs.

The department simulator receives `POST /selections` with JSON containing
`eventId`, `postId` and `status` (`SELECTED` or `WITHDRAWN`). A receiver
computes HMAC-SHA256 over the **exact raw request bytes** with its configured
shared secret and compares the hex `X-Department-Signature` against it in
constant time. Verify before trusting the body. Store the event ID and body
hash atomically. Identical replays return HTTP 200 with `duplicate: true`.
A reused ID with different content returns HTTP 409. Invalid signatures
return HTTP 401. A configured outage returns HTTP 503. The current
implementation has a receiver and a signed replay test. A selection
producer and durable department delivery queue remain missing.
