# Scenario 2: Examination Centre Allocation

The allocation worker processes `SUBMITTED` applications in preference-rank
passes, then by `submittedAt` and application ID. Seat rows represent capacity;
unique application and seat constraints, deterministic seat ordering, batch
transactions, and a PostgreSQL advisory lock support repeatable allocation.

## Payment eligibility assumption

An application is eligible for a seat only when it is submitted and has either:

- a related `Payment` with status `SUCCEEDED`; or
- `feeWaiverEligible = true` and a related `Payment` with status `WAIVED`.

Missing payments, `PENDING` and `FAILED` payments, and `WAIVED` payments without
the application eligibility flag are recorded as `UNALLOCATED` with a
payment-specific failure reason. A successful/eligible payment without a
compatible available seat is recorded with
`NO_COMPATIBLE_SEAT_IN_PREFERRED_DISTRICTS`.

The payment relation is optional on `Application`; allocation must therefore
explicitly handle a missing related row. The payment initiation flow records
fee waivers as `WAIVED` payments when `feeWaiverEligible` is true.

Run the isolated PostgreSQL integration test with
`npm run test:allocation:postgres`. It creates a unique temporary schema,
applies migrations, seeds the scenario, and drops the schema during cleanup.

## Scenario 4: Background Admit Card Generation

Only submitted applications with an `ALLOCATED` seat are queued. The enqueue
command pages through applications in batches and, within a database
transaction, creates one versioned card and its outbox event. A unique
`(applicationId, version)` constraint prevents duplicate versions, while a
partial unique index allows only one non-invalidated card per application.
Persistent run counters track completed and failed jobs without scanning all
cards on every completion. The persisted enqueue-completion marker keeps runs
nonterminal while pages are still being produced; enqueue failures are recorded
and become terminal errors only after all successfully created jobs finish.
Apply the enqueue-completion migration with prior producers stopped, then run
enqueue again to pick up any eligible applications missing a version-one card.

The worker publishes outbox rows to a durable RabbitMQ exchange and queue
using publisher confirms. Publishing and retry state are persisted in
PostgreSQL, so a crash between publish and marking an event published can
produce a duplicate message; the database claim makes that delivery
idempotent. Multiple workers coordinate through an expiring lease token.
Lease renewal, failure recording, and completion are fenced by the current
token and unexpired lease. Each attempt writes to a unique object key, and
only the active lease can make that key the card's current output.

The generation queue supports message priority. Bulk jobs are priority 0;
individual replacements are priority 10 and are selected before pending bulk
messages. Work already being generated is not preempted. The worker keeps
prefetch at one so it does not hold a backlog of bulk messages ahead of an
urgent replacement.

The worker reads the candidate photo from the configured S3-compatible
candidate-photo bucket, generates a PDF with the candidate, application,
centre, seat, day, shift, and QR verification URL, then stores it in the
admit-card bucket. Missing or unsupported photos are recorded as permanent
failures rather than silently omitted. Transient errors are retried with
bounded exponential backoff; exhausted or permanent failures are marked
`FAILED`, recorded with a reason, and emitted to a durable dead-letter queue.
Failed cards can be retried in batches.

The local configuration uses `S3_ENDPOINT`, `S3_ACCESS_KEY`, `S3_SECRET_KEY`,
`CANDIDATE_PHOTOS_BUCKET`, and `ADMIT_CARDS_BUCKET`. The idempotent storage
initialization script creates both buckets. The local sample-photo script
uploads a synthetic portrait for manual testing. Generated objects use
attempt-specific names; a stale worker can leave an orphaned object, but
cannot overwrite the database pointer to a newer result. Orphan cleanup is
not implemented.

Candidate status and download endpoints require the bearer capability issued
once at registration. Only a token hash is stored; queries also scope the
application to that candidate. QR verification is public but returns only
validity and card version. `PUT /api/candidates/me/photo` accepts a raw PNG or
JPEG upload using the candidate's bearer token. For an eligible application
that already has a card, the update stores the new photo in the existing
photo bucket, invalidates the prior card, creates a new version and urgent
outbox event, and leaves other candidates untouched. QR verification and
downloads reject invalidated cards, withdrawn/rejected applications, and
applications without an allocated seat.

This is not identity verification: registration does not verify an email or
phone number, token recovery/rotation is not implemented, and there is no
application withdrawal-management endpoint. An authorized administrative
workflow must set an application's status to `WITHDRAWN`. RabbitMQ rejects
redeclaration of an existing queue with different arguments; if the generation
queue predates priority support, operators must safely drain and redeclare it.
The worker does not purge or delete queue messages.

`npm run test:scenario4:integration` creates an isolated PostgreSQL schema,
temporary S3 buckets, and temporary RabbitMQ topology. It verifies storage
failure retries, kills a worker with a card in `PROCESSING`, restarts workers
to exercise lease expiry and recovery, checks concurrent processing and urgent
priority, verifies candidate-scoped status and photo replacement, and checks
that invalidated and withdrawn cards fail QR verification. This small
integration test is not a performance benchmark; generation throughput for
900,000 candidates remains unmeasured.

## Service boundaries and publication events

The candidate service owns the authoritative application, payment, scanning,
and scoring records. Keeping the existing candidate APIs and scoring workers
on that data preserves the invariants exercised by the mandatory scenarios.
The exam service owns a sheet-intake projection. The evaluation service owns
published result revisions and their notification outbox. Each projection has
its own PostgreSQL instance and consumes RabbitMQ events without using the
candidate database. The new HTTP endpoints expose aggregate counts.

The scoring worker publishes the candidate outbox with broker confirmation.
`SCORING_REQUESTED` feeds scoring and the exam intake projection.
`RESULT_PUBLISHED` is written in the transaction that publishes a run and
feeds evaluation. Evaluation inserts the result and its notification outbox
row atomically. Stable event and delivery IDs make retries safe at the
projections and simulator endpoints. The notification worker checks SMS
receipts, falls back to WhatsApp on a silent drop, and dead-letters messages
after bounded retries. Selection changes still lack a producer for the signed
department endpoint.

Scenario 10 recomputes normalization for one shift in its demo and runner.
The statistics helper pools raw marks across supplied cohorts, while live
multi-shift orchestration still requires a board-provided normalization
version. Scheduled publication, projection rebuild tooling, and full-scale
load verification are outside the implemented scope.
