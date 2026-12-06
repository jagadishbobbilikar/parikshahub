# ParikshaHub

A distributed examination and recruitment management
platform built as part of the Algohire Software Engineer
Full Stack take-home assessment.

## Walkthrough Video

[Watch the final assessment walkthrough (2 minutes 55 seconds)](https://drive.google.com/file/d/1qL6fc2-bxSf11KpTA820Zmd8dcsYu9xq/view?usp=sharing)

## Technology Stack

- React + Vite
- Node.js
- Express
- TypeScript
- PostgreSQL
- Prisma
- Redis
- RabbitMQ
- Silo (S3-compatible object storage)
- Docker Compose

## Core Modules

- Candidate Management
- Payment Processing
- Examination Centre Allocation
- Admit Card Generation
- Answer Sheet Processing
- Evaluation and Normalization
- Result Publication
- Notifications

## Project Status

The local platform implements the five mandatory assessment workflows at
fixture scale. Full-scale allocation and admit-card recovery at 900,000
candidates remain unverified.

| Submission item | Location |
| --- | --- |
| Public repository | [ParikshaHub on GitHub](https://github.com/jagadishbobbilikar/parikshahub) |
| Deployment for review | Local execution and a walkthrough video per the candidate's email clarification from Algohire |
| Walkthrough video | [Watch on Google Drive (2:55)](https://drive.google.com/file/d/1qL6fc2-bxSf11KpTA820Zmd8dcsYu9xq/view?usp=sharing) |

## Documentation

- [Solution and scenario evidence](docs/solution.md)
- [HTTP API specification](docs/openapi.yaml)
- [Events and queues](docs/events.md)
- [Operations guide](docs/operations.md)
- [Measured load-test results](docs/load-test.md)
- [Assessment compliance checklist](docs/compliance.md)

## Start with Docker Compose

From a fresh clone with Docker and Docker Compose installed:

```powershell
git clone --branch master https://github.com/jagadishbobbilikar/parikshahub.git
cd parikshahub
docker compose up -d --build --wait
```

The root `compose.yaml` uses the `parikshahub-platform` project and its own
volumes. The infrastructure-only file at `infrastructure/docker-compose.yml`
remains available for host-based development. The root stack starts
PostgreSQL, RabbitMQ, Redis, Silo, the candidate, exam, and evaluation services,
the payment, SMS, WhatsApp, and department simulators, and the admit-card,
scoring, and notification workers. The startup job uses
`prisma migrate deploy` against the stack's internal PostgreSQL service,
creates the storage buckets, and seeds a small baseline scoring fixture.
On later starts, the job reuses the stack's stored data. No host database URL
is passed into the migration job.

The candidate API, gateway simulator, exam service, and evaluation service
use loopback ports 13001, 13002, 13003, and 13004. Set `PH_CANDIDATE_PORT`,
`PH_GATEWAY_PORT`, `PH_EXAM_PORT`, or `PH_EVALUATION_PORT` if a port is
occupied. Internal services use Compose DNS names.
The React portal is at **http://localhost:14173**. Set `PH_FRONTEND_PORT` to
change its published port. It proxies API calls over the Compose network.
The default credentials are for local development. For a new volume, the
stack accepts `PH_DB_PASSWORD`, `PH_RABBITMQ_PASSWORD`,
`PH_S3_ACCESS_KEY`, `PH_S3_SECRET_KEY`, and `PH_GATEWAY_WEBHOOK_SECRET`
as process environment overrides. Use URL-safe values for the database and
broker passwords. Set `PH_SCORING_ADMIN_TOKEN` to enable manual access to
the container's scoring admin API.

```powershell
docker compose ps -a
Invoke-RestMethod http://localhost:13001/health
Invoke-RestMethod http://localhost:13002/api/gateway/orders/health/status
Invoke-RestMethod http://localhost:13003/health
Invoke-RestMethod http://localhost:13004/health
docker compose run --rm --no-deps scenario-runner all
docker compose run --rm --no-deps --entrypoint node scenario-runner --import tsx tools/verify-platform-events.ts
docker compose run --rm --no-deps scenario-runner 7
docker compose run --rm allocation-worker
docker compose stop
```

Run the full automated test suite in the built image. The unit gateway test
expects the localhost callback URL. The override is scoped to this test
container and does not change the running gateway.

```powershell
docker compose run --rm --no-deps -e PAYMENT_GATEWAY_CALLBACK_URL=http://localhost:3001/api/payments/callback --entrypoint npm scenario-runner test
```

To add workers during a local run:

```powershell
docker compose up -d --scale admit-card-worker=2 --scale scoring-worker=2 --scale notification-worker=2
```

The runner launches its test APIs inside its container and uses the
containerized data stores and broker. The allocation worker is a one-shot
job. The scanning simulator is available as an on-demand Compose service
and is exercised by Scenario 7. Redis is provisioned for later application
integration.

### Frontend workflows

| Route | Access and workflow |
| --- | --- |
| `/` | Register, save the one-time candidate token, submit district and accessibility preferences, and check exam allocation. |
| `/payment` | Use the candidate token to initiate the exam fee or refresh its persisted status. The local stack enables a simulator-only success action; set `PH_ENABLE_DEMO_PAYMENTS=false` to disable it. |
| `/admit-card` | Check generation status, upload a portrait, and download the active PDF as the candidate. |
| `/results` | Read published marks, answer-key and normalization versions, and the reason for each revision. |
| `/admin` | Use the configured `PH_SCORING_ADMIN_TOKEN` to see allocation totals, queue cards, and monitor generation runs. Run allocation separately with the allocation worker. |
| `/admin/scoring` | Use the administrator token to choose existing key and normalization versions, start runs, and publish completed results. |
| `/scanning` | Enter the submitting hub's token and a batch submission ID to check upload progress. |
| `/verify` | Check a card's verification token without candidate credentials. |

For host-based frontend development with the API already listening on port
3001, run `npm.cmd run dev --workspace=frontend` and open the Vite URL.
Set `CANDIDATE_API_URL` in the shell when the backend address differs.
The candidate and administrator tokens are stored in the current browser
tab's session storage until sign-out. There is no password-based recovery
for a lost candidate token.

For a local reviewer, register a synthetic candidate in the portal and
retain the issued token. Set a private `PH_SCORING_ADMIN_TOKEN` in the
shell before starting Compose to enable the administrator role. The
manual walkthrough provisions a hub and explains how to capture its
token. Use the local role instructions for the walkthrough.

### Manual walkthrough using an existing paid application

Use the running Compose stack and the candidate token issued at registration.
The application must be submitted and paid or validly waived. The setup
command adds six seats each for Mahabubnagar, Medchal, and Hyderabad in a
dedicated exam slot, including ground-floor, scribe, and combined seats. It
uses the application's stored district spelling because allocation matches
district names exactly. Repeat setup to confirm the same configuration.

```powershell
# For a container built before this command was added. A new image already contains it.
docker compose -p parikshahub-platform cp tools/demo-walkthrough.ts candidate-service:/app/tools/demo-walkthrough.ts

docker compose -p parikshahub-platform exec -T candidate-service node --import tsx tools/demo-walkthrough.ts setup
docker compose -p parikshahub-platform run --rm --no-deps allocation-worker
docker compose -p parikshahub-platform exec -T candidate-service node --import tsx tools/demo-walkthrough.ts status
```

If there is more than one eligible application, append the target application
ID to each walkthrough command. Use the same application throughout. Keep the
configured administrator token stable, since the command derives its
walkthrough hub token from it. The one-shot allocation worker evaluates all
eligible applications in the running stack.

1. At [the portal](http://localhost:14173), open **Application** and click
   **Refresh application** to show the district, centre, day, shift, and seat.
   Open **Payment** to show the completed fee.
2. Open **Admit card** and upload a portrait if the candidate has none.
   In **Administration**, sign in with the configured operator token and
   click **Queue admit cards**. Refresh operations until the run completes.
   Return to **Admit card**, refresh its status, and click **Download PDF**.

   ```powershell
   $AdminToken = (docker compose -p parikshahub-platform exec -T candidate-service printenv SCENARIO10_ADMIN_TOKEN).Trim()
   Set-Clipboard -Value $AdminToken
   ```

3. Upload the walkthrough fixture using the command below. It uses the real
   scanning API, verifies the stored checksum and attaches synthetic answer
   responses to the existing candidate's uploaded sheet. Repeating the
   command reuses the same batch. To show progress in **Scanning hub**, enter
   the returned submission ID and the privately captured hub token.

   ```powershell
   docker compose -p parikshahub-platform exec -T candidate-service node --import tsx tools/demo-walkthrough.ts scan
   $HubToken = (docker compose -p parikshahub-platform exec -T candidate-service node --import tsx tools/demo-walkthrough.ts hub-token).Trim()
   Set-Clipboard -Value $HubToken
   ```

4. In **Scoring**, select the day and shift printed by setup. Choose
   **Walkthrough initial key** and **Walkthrough initial normalization**.
   Enter a reason, queue the run, refresh until complete, then click
   **Publish results** and confirm. Candidate **Results** should show
   **52.50** raw and normalized marks.
5. Prepare the revised inputs only after publishing the baseline:

   ```powershell
   docker compose -p parikshahub-platform exec -T candidate-service node --import tsx tools/demo-walkthrough.ts revise
   ```

   Refresh sessions in **Scoring**, explicitly select the **Walkthrough
   revised key** and **Walkthrough revised normalization**, enter a new
   reason, and queue, refresh, and publish the revised run. Candidate
   **Results** should show both published versions and their reasons, with
   the revised raw and normalized marks at **53.75**. The revised key
   changes questions 1–3 and drops question 4. This example has one
   candidate in one shift, so the unit-deviation fallback gives normalized
   marks equal to raw marks.

### Service ownership and event flow

| Component | Responsibility |
| --- | --- |
| Candidate service and its workers | Own applications, payment state, allocation, admit cards, scanning, scoring inputs, and authoritative published revisions. Preserve the existing candidate history API. |
| Exam service | Consume accepted-sheet scoring requests and build a deduplicated intake ledger in its own PostgreSQL instance. `GET /api/exams/:sessionId/intake` reports received sheets. |
| Evaluation service | Consume published revisions into its own PostgreSQL read model and enqueue notification requests in the same transaction. `GET /api/evaluation/sessions/:sessionId/summary` reports publication counts. |
| Notification worker | Consume evaluation requests, send deduplicated simulator messages, check receipts, and fall back to WhatsApp on an SMS silent drop. Use bounded backoff and a dead-letter queue. |

The candidate publication transaction writes versioned `RESULT_PUBLISHED`
events to the existing outbox. The scoring worker's confirmed publisher sends
them to the evaluation queue, and publishes scan intake events to the scoring
and exam queues. The exam and evaluation services use only their own databases.
The evaluation outbox publishes `RESULT_NOTIFICATION_REQUESTED` events.
The receiving simulators persist deduplication keys in their own volumes.
Only aggregate counts are exposed by the new read-model endpoints.

SMS defaults to 100 requests per second and a deterministic 2% silent drop
rate. Set `PH_SMS_RATE_LIMIT`, `PH_SMS_DROP_PERCENT`, or `PH_SMS_UNAVAILABLE`
before startup to exercise faults. Set `PH_WHATSAPP_RECEIPT_DELAY_MS` or
`PH_WHATSAPP_UNAVAILABLE` for WhatsApp. The department simulator accepts
signed, idempotent selection updates and can return HTTP 503 when
`PH_DEPARTMENT_UNAVAILABLE=true`. It is exercised with a synthetic signed
selection in the event verification script. Automated selection and
department notification workflows remain pending.

The event verification command follows the five-scenario run. It checks
the intake and publication read models, the vendor receipts, and signed
department event deduplication. For a deterministic fallback check in a
fresh test project, start it with `PH_SMS_DROP_PERCENT=100` and
`PH_WHATSAPP_RECEIPT_DELAY_MS=750` in the shell environment. The worker
uses synthetic recipient identifiers and sends no real messages.

## Mandatory scenario runner

From the project root, run all five mandatory scenarios or select one by number:

```powershell
npm.cmd run scenario:run
npm.cmd run scenario:run -- 7
```

`all` is also accepted. The supported numbers are `1`, `2`, `4`, `7`, and
`10`. Use `npm` where the npm shell shim is available. Each scenario reports
PASS or FAIL, its duration, and the checks covered on success. An invalid
selection or any failed scenario returns a nonzero exit code.

Use a local, migrated development database. The runner reads temporary
environment settings or the existing candidate-service environment file.
Configure `DATABASE_URL`, and for the queue and storage scenarios also
`RABBITMQ_URL`, `S3_ENDPOINT`, `S3_ACCESS_KEY`, `S3_SECRET_KEY`,
`CANDIDATE_PHOTOS_BUCKET`, `ADMIT_CARDS_BUCKET`, and `ANSWER_SHEETS_BUCKET`.
Start the dependencies with
`docker compose -f infrastructure/docker-compose.yml up -d`.
The runner takes care of its API processes and workers. Run it sequentially
against a local stack without unrelated scoring work on the same queue.

Scenarios 2 and 4 migrate and clean up uniquely named temporary schemas.
Scenario 4 also creates and removes its own queues and buckets. Scenarios 1
and 7 retain synthetic fixture records for each execution. Scenario 7 uses a
dedicated session and pair of hubs, interrupts a fresh batch at five sheets,
resumes it, and verifies the completed batch twice. Scenario 10 reuses its
dedicated session and published runs. Scenarios 7 and 10 each reserve an
unused exam-session slot on their first run. The main database schema is not
migrated by the runner.

## Load testing

The load override uses a separate Compose project, volumes, broker, storage,
and loopback ports 23001–23004 and 24173. Run these commands in a separate
terminal. Keep the command's explicit project name if the walkthrough
stack is running.

```powershell
$LoadCompose = @("-p", "parikshahub-load", "-f", "compose.yaml", "-f", "infrastructure/compose.load.yaml")
$env:PH_SCORING_ADMIN_TOKEN = [guid]::NewGuid().ToString("N") + [guid]::NewGuid().ToString("N")
docker compose @LoadCompose up -d --build --wait

function Invoke-LoadTool {
  docker compose @LoadCompose run --rm --no-deps --entrypoint node scenario-runner --import tsx @args
}

Invoke-LoadTool tools/load/seed.ts --candidates 1000
Invoke-LoadTool tools/load/results.ts --candidates 1000 --requests 2500 --concurrency 32
Invoke-LoadTool tools/load/operations.ts allocation
Invoke-LoadTool tools/load/operations.ts admit
Invoke-LoadTool tools/load/operations.ts scanning --sheets 100 --concurrency 8

Invoke-LoadTool tools/load/seed.ts --candidates 10000
Invoke-LoadTool tools/load/results.ts --candidates 10000 --requests 2500 --concurrency 96
Invoke-LoadTool tools/load/seed.ts --candidates 50000
Invoke-LoadTool tools/load/results.ts --candidates 50000 --requests 2500 --concurrency 96
Invoke-LoadTool tools/load/seed.ts --candidates 90000
Invoke-LoadTool tools/load/results.ts --candidates 90000 --requests 2500 --concurrency 96

docker stats --no-stream parikshahub-load-candidate-service-1 parikshahub-load-postgres-1
docker compose @LoadCompose stop
```

The generator extends the same synthetic cohort in batches. Run the
allocation and PDF workloads before expanding beyond 1,000 candidates.
Those workloads time new work, so use a fresh isolated project for a clean
worker rerun. The live scan sample requires an unused exam session. Result
lookup fixtures are prepublished database rows with synthetic provenance.
The separate live upload and scoring workload verifies real stored objects
and worker-generated results. See [measured load-test results](docs/load-test.md).

## Scenario 1: Payment Timeout and Duplicate Callback

Run `npm run scenario1:run` (or `npm.cmd run scenario1:run` in Windows
PowerShell) with a migrated local PostgreSQL database. The runner starts the
candidate API and gateway simulator on loopback ports, creates a fresh
synthetic applicant through the API, and retains the fixture records.
It injects a gateway status delay to produce a real HTTP timeout, then uses
the simulator clock to deliver an identical success callback one hour later.
It checks the simulator's charge records, the application's payment status
and event history, and repeated payment initiation. No real payments occur.
The [gateway simulator guide](simulators/payment-gateway/README.md) describes
the manual fault and callback controls.

## Scenario 2: Examination Centre Allocation

Apply the candidate-service database migration with:

```powershell
npm exec --workspace=candidate-service -- prisma migrate dev --schema prisma/schema.prisma
```

Run the allocation worker from the project root with:

```powershell
npm run allocation:run
```

Run its focused automated tests with:

```powershell
npm run test:scenario2
```

Run the PostgreSQL integration test with:

```powershell
npm run test:allocation:postgres
```

It applies migrations and seeds a uniquely named temporary PostgreSQL schema,
then drops that schema after the test.

The worker reads `DATABASE_URL` from `apps/candidate-service/.env` unless it is
already set in the environment. Before running it, configure the 30 districts,
450 centres, the 2-day/3-shift schedule, centre sessions, and physical seats.
Each `ExamSeat` row represents one seat; its ground-floor and scribe flags
determine accessibility. Application district preferences must match
`ExaminationDistrict.name`. Submitted applications without a compatible
available seat are recorded as unallocated and can be reconsidered on a later
run if capacity is added.

Allocation eligibility requires a `SUBMITTED` application and either a
`SUCCEEDED` payment or both `feeWaiverEligible = true` and a `WAIVED` payment.
Missing, `PENDING`, or `FAILED` payments (and waivers without the eligibility
flag) are not assigned seats; their allocation record explains why.

## Scenario 4: Background Admit Card Generation

The local development stack provides PostgreSQL, RabbitMQ, and Silo, an
S3-compatible object store:

```powershell
docker compose -f infrastructure/docker-compose.yml up -d
```

Add these values to `apps/candidate-service/.env`. Use the local Compose
credentials for Silo and RabbitMQ; do not use these development credentials
outside the local stack.

```dotenv
RABBITMQ_URL=amqp://<rabbitmq-user>:<rabbitmq-password>@localhost:5672
S3_ENDPOINT=http://localhost:9000
S3_ACCESS_KEY=<silo-access-key>
S3_SECRET_KEY=<silo-secret-key>
CANDIDATE_PHOTOS_BUCKET=parikshahub-candidate-photos
ADMIT_CARDS_BUCKET=parikshahub-admit-cards
PUBLIC_API_BASE_URL=http://localhost:3001
```

Apply the candidate-service migrations, initialize both buckets, and upload
the synthetic local test portrait:

```powershell
npm exec --workspace=candidate-service -- prisma migrate deploy --schema prisma/schema.prisma
npm run admit-cards:init-storage
npm run admit-cards:seed-photo
```

The photo seed command uploads
`sample-candidates/sample-candidate-photo.png` to the candidate photo bucket.
Applications must have an allocated seat and a `photoObjectKey` that points to
a real PNG or JPEG in that bucket; missing photos fail explicitly.

Start the candidate service and durable queue worker in separate terminals.
Once the service is available, enqueue eligible applications:

```powershell
npm run start --workspace=candidate-service
npm run admit-cards:worker
npm run admit-cards:enqueue
```

Failed cards can be retried with:

```powershell
npm run admit-cards:retry
```

The worker publishes transactional outbox events to a durable RabbitMQ queue,
uses database leases to coordinate multiple worker instances, and stores each
attempt under a unique S3 object key. A card becomes `READY` only after the PDF
is stored and the active lease is still valid. Transient failures use
exponential backoff; exhausted or permanent failures are recorded as `FAILED`
and sent to the dead-letter queue. The generation queue uses priorities:
bulk jobs have priority 0 and individual replacements have priority 10.
Already-running work is not interrupted.
Generation runs remain nonterminal until enqueueing is finished and every
created job is terminal; partial enqueue failures are reflected after those
jobs finish.

Candidate status and download requests require the one-time bearer token
returned during candidate registration:

- `GET /api/applications/:applicationId/admit-card/status`
- `GET /api/applications/:applicationId/admit-card/download`
- `PUT /api/candidates/me/photo` (raw PNG/JPEG body; regenerates only the
  authenticated candidate's allocated application card)
- `GET /api/admit-cards/verify/:token` (QR verification; returns validity and
  version only)

Replacement creates a new card version and invalidates the old version.
Verification and downloads also reject cards whose application is rejected or
withdrawn, or no longer has an allocated seat. The application schema supports
`WITHDRAWN`; an administrative withdrawal workflow is not part of this service.

The bearer token is a capability, not verified identity. Registration does not
verify an email address, and token recovery is not implemented. Do not share
the token. Scenario 4 has not been benchmarked at 900,000 candidates; the
integration test below verifies recovery and idempotency on a small local
dataset only.

The worker declares `x-max-priority=10` on `admit-card.generate.v1`. RabbitMQ
does not allow changing arguments on an existing queue. If an older queue
already exists without priority support, stop publishers/workers and safely
drain its messages before redeclaring it; do not purge the queue. The worker
does not automate this migration.

Run the PostgreSQL, RabbitMQ, and S3 worker termination/restart integration
test with:

```powershell
npm run test:scenario4:integration
```

It uses a temporary PostgreSQL schema, unique RabbitMQ queues/exchange, and
temporary S3 buckets, then removes them during cleanup. It exercises failed
storage retries, a killed PROCESSING lease, restart recovery, concurrent
workers, priority selection, photo replacement, candidate-scoped status,
invalidated/withdrawn QR rejection, and no missing or duplicate active cards.
It requires the local services above and the Scenario 4 environment variables
in the candidate service environment.

## Scenario 7: Resumable Answer-Sheet Upload

Scenario 7 uses the candidate-service PostgreSQL database, RabbitMQ, and a
separate S3-compatible bucket for answer-sheet images. Configure
`apps/candidate-service/.env` with the service values from Scenario 4 plus:

```dotenv
ANSWER_SHEETS_BUCKET=parikshahub-answer-sheets
```

Apply the additive Scenario 7 migration, create the answer-sheet bucket, and
provision a scanning hub. Hub creation prints a one-time bearer token; store it
securely because only its hash is persisted:

```powershell
npm exec --workspace=candidate-service -- prisma migrate deploy --schema prisma/schema.prisma
npm run scanning:storage:init
npm run scenario7:seed
```

The seed reserves an unused exam-session slot and creates two isolated hubs.
Store `SCENARIO7_EXAM_SESSION_ID`, `SCANNING_HUB_TOKEN`, and
`SCANNING_HUB_DUPLICATE_TOKEN` securely in the local environment. Keep the same
session, tokens, and batch ID for repeat runs. Start the candidate service
and scoring worker in separate terminals:

```powershell
npm run start --workspace=candidate-service
npm run scoring:worker
```

Run the simulator with a stable batch ID. It creates deterministic logical
sheet IDs and sample upload bytes, so it can be re-run with the same batch ID
after an interruption. `--fail-after` simulates the hub stopping after the
specified number of newly uploaded sheets; rerun without that flag to resume.
Completed sheets are queried from the persisted progress endpoint and skipped.

```powershell
npm run scenario7:run -- --batch-id s7-demo-001 --sheet-count 10 --fail-after 5
npm run scenario7:run -- --batch-id s7-demo-001 --sheet-count 10 --verify true
```

The interruption command intentionally exits with code 1 after confirming
partial progress. The verification command resumes, replays the completed
manifest and its sheet uploads twice as the second hub, and checks that the
second hub cannot access the first hub's submission. With `--verify true`,
the runner also queries PostgreSQL and object storage using the same local
configuration as the API. It checks the canonical batch, persisted progress,
one stored object with matching SHA-256 per sheet, and one published scoring
request and one queued job per sheet. Run the verification command again with
the same settings to check repeatability. Use `npm.cmd` in Windows
PowerShell if the npm script shim is blocked.

The batch manifest is identified by its exam session and sorted stable logical
sheet IDs, not by a client batch ID or image hash. Images are SHA-256 checked
while streaming to the separate bucket. Upload completion is reported
independently from scoring-job creation. A transactional outbox publishes
versioned scoring requests; the worker creates at most one queued job per
sheet revision and does not run the scoring/normalisation engine, which is
outside Scenario 7. Scenario 10 attaches immutable answer-key and
normalization versions to each scoring job and result revision, preserving the
source image provenance. Duplicate broker deliveries are safe to redeliver;
failed events are retried and eventually sent to the scoring dead-letter queue.

The hub-authenticated API is:

- `POST /api/scanning/batches` with `clientBatchId`, `examSessionId`, and a
  unique `logicalSheetIds` manifest.
- `GET /api/scanning/batches/:submissionId` for hub-scoped progress and missing
  sheet IDs.
- `PUT /api/scanning/batches/:submissionId/sheets/:logicalSheetId` with raw
  image bytes, `Content-Length`, `Content-Type`, and `X-Content-SHA256`.

Run the focused Scenario 7 unit tests with:

```powershell
npm run test:scenario7
```

The simulator uses a small deterministic payload for exercising resumability;
it is not a throughput benchmark and does not simulate 200,000 nightly scans.

## Scenario 10: Revised Answer Key and Re-scoring

Scenario 10 stores immutable 150-question answer-key versions (including
multiple accepted answers and dropped questions), versioned shift/overall
normalization statistics, idempotent scoring runs, and immutable candidate
result revisions. The worker preserves the source image hash and both version
IDs. Candidate history is hidden until an administrator publishes a fully
completed run; runs with failed or unscorable uploaded sheets cannot be
published.

After review and explicit approval of the new additive migration, apply it
without changing the earlier Scenario 4 or 7 migrations:

```powershell
npm exec --workspace=candidate-service -- prisma migrate deploy --schema prisma/schema.prisma
```

Configure the same local PostgreSQL/RabbitMQ/S3 settings used by Scenario 7,
including `ANSWER_SHEETS_BUCKET`, and initialize the bucket. Select a local
exam session (for example, the ID printed by `npm run scenario7:seed`) and
seed the demonstration records. The initial seed uploads three synthetic
images, creates candidate access tokens, and creates the initial key and
normalization version. It does not change `.env`:

```powershell
npm run scanning:storage:init
$env:SCENARIO10_EXAM_SESSION_ID = "<local-exam-session-id>"
npm run scenario10:seed
```

Set `SCENARIO10_ADMIN_TOKEN` in the candidate-service process environment; do
not commit or print it. Start the service and scoring worker in separate
terminals. The scoring worker also needs the existing `RABBITMQ_URL` and
`DATABASE_URL` configuration:

```powershell
$env:SCENARIO10_ADMIN_TOKEN = "<local-admin-token>"
npm run start --workspace=candidate-service
npm run scoring:worker
```

Use the initial IDs printed by the seed command to call the authenticated
APIs:

- `POST /api/scoring/runs` with `examSessionId`, `answerKeyVersionId`,
  `normalizationVersionId`, and a reason. The response includes total and
  skipped sheet counts.
- `GET /api/scoring/runs/:runId` to poll queued, completed, and failed jobs.
- `POST /api/scoring/runs/:runId/publish` only after the run is complete and
  the latest key/normalization versions are selected.
- `GET /api/scoring/answer-keys?examSessionId=:id` and
  `GET /api/scoring/normalizations/:normalizationVersionId` to inspect versions.
- `GET /api/scoring/results/history` with the selected candidate's bearer
  token to view published revisions and their explanations.

After the initial run is complete and published, create the revised key and
normalization version from the same seed data:

```powershell
$env:SCENARIO10_DEMO_STAGE = "revise"
npm run scenario10:seed
```

Use the version 2 IDs it prints to submit and publish the second run. The
seeded revision changes the correct answers for questions 1, 2, and 3, drops
question 4, and carries separate shift and overall normalization statistics.
The `scenario10:seed` command requires an already migrated local database and
reachable S3-compatible storage; this repository does not apply the migration
automatically.

The initial and revised run requests use this PowerShell pattern (substitute
the IDs printed by the corresponding seed stage):

```powershell
$api = "http://localhost:3001/api/scoring"
$adminHeaders = @{ Authorization = "Bearer $env:SCENARIO10_ADMIN_TOKEN" }
$runBody = @{
  examSessionId = "<exam-session-id>"
  answerKeyVersionId = "<answer-key-version-id>"
  normalizationVersionId = "<normalization-version-id>"
  reason = "Scenario 10 scoring"
} | ConvertTo-Json
$run = Invoke-RestMethod -Uri "$api/runs" -Method Post `
  -Headers $adminHeaders -ContentType "application/json" -Body $runBody
$runId = $run.data.id
do {
  Start-Sleep -Seconds 1
  $progress = Invoke-RestMethod -Uri "$api/runs/$runId" `
    -Headers $adminHeaders
} while ($progress.data.status -eq "QUEUED" -or
         $progress.data.status -eq "RUNNING")
if ($progress.data.status -ne "COMPLETED") {
  throw "Scoring run did not complete successfully"
}
Invoke-RestMethod -Uri "$api/runs/$runId/publish" -Method Post `
  -Headers $adminHeaders -ContentType "application/json" -Body "{}"
```

After publishing version 1, set `SCENARIO10_DEMO_STAGE=revise`, run the seed
command again, and repeat the same request/poll/publish sequence with its
version 2 IDs. Finally, query candidate history with one of the candidate
tokens printed by the seed:

```powershell
$candidateHeaders = @{ Authorization = "Bearer <candidate-token>" }
Invoke-RestMethod -Uri "$api/results/history" -Headers $candidateHeaders
```

Focused Scenario 10 tests:

```powershell
npm run test:scenario10
```

Run the automated Scenario 10 workflow with `npm run scenario10:run` (or
`npm.cmd run scenario10:run` in Windows PowerShell). Use a migrated local
database, RabbitMQ and S3-compatible storage with the same database, broker and
storage settings as the seed and scoring worker. The runner starts a loopback
API and a scoring worker, reserves an unused exam-session slot on its first
execution, and retains that session and the `scenario10-runner` fixture
identities for repeat runs. It retries API requests
to verify duplicate prevention and checks each candidate's authenticated history.
It uses the configured scoring queue, so run it against a local development stack.

The demo scores persisted responses for eligible uploaded sheets against the
stored stage key before creating a normalization version. It uses population
standard deviation (divide by the number of scores). Overall statistics pool
individual raw marks, giving each eligible sheet equal weight. The demo supplies
one shift, so the shift and pooled statistics coincide, and its normalized
marks equal its raw marks. Statistics are stored to four decimals. A deviation
that rounds to zero uses a unit deviation, so a constant shift maps to the
overall mean. Final normalized marks are rounded to two decimals. Empty
cohorts are rejected. For an exam spanning multiple shifts, the normalization
API still accepts a board-provided version containing all applicable shifts.
The demo supplies structured responses and requires persisted candidate ownership.
