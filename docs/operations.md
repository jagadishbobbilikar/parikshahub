# Operations

## Verified deployment

The verified deployment is local Docker Compose. PostgreSQL, RabbitMQ,
Redis, Silo and vendor simulators are internal. The frontend and API
ports bind to loopback. The candidate, exam and evaluation services own
separate PostgreSQL stores. Startup migrates the Compose candidate
database, creates private buckets and prepares a baseline fixture.
The candidate reports that Algohire confirmed by email that local execution
and a walkthrough video are acceptable in lieu of public deployment.

Use the [README](../README.md) for startup, health checks, the scenario
runner and shutdown. Scale queue consumers independently with:

```powershell
docker compose up -d --scale admit-card-worker=2 --scale scoring-worker=2
docker compose up -d --scale notification-worker=2
docker compose exec -T rabbitmq rabbitmqctl -q list_queues name messages_ready messages_unacknowledged consumers
```

Allocation is serialized by a database advisory lock. It is run on demand
as a job. Adding allocation processes will not increase throughput.

## Capacity and bottlenecks

| Workload | Measured | Operational implication |
| --- | --- | --- |
| Candidate lookups | 90,000-candidate cohort, 612 req/s at concurrency 96 and 648 req/s at 192. p95 rose from 245 to 368 ms. | Latency rises faster than throughput at the upper load point. Start by checking DB query and pool wait, API CPU, and p95 before adding read capacity. These were short bursts. |
| Admit cards | One worker generated 962 PDFs at 16.9 cards/s, including queueing. p95 enqueue-to-ready was 52.9 s. | Pre-generate before release. Track the oldest job and measured drain rate. Scale worker count and verify that Postgres and Silo keep up before planning a release. |
| Allocation | 962 assignments from 1,000 applications at about 84 assignments/s. | Per-candidate database work and the single allocation lock limit scale. |
| Scan and score | 100 small PNGs uploaded at 77.9/s and scored at 39.7/s. | Larger images, parsing, network variation and concurrent workloads were untested. |

The exam target of two million lookups in one hour averages about 556/sec
before burst headroom. The measured burst capacity does not establish that
one instance can sustain result day. Generating 900,000 cards at the
measured single-worker rate would take roughly 15 hours if the rate held.
That is a planning extrapolation. Full-scale allocation, PDF generation,
result lookups and notification throughput were not verified.
See [load test results](load-test.md) for exact measurements.

The proposed public topology is a static frontend behind HTTPS, stateless
API replicas, dedicated worker pools, separately managed PostgreSQL,
RabbitMQ, and private object storage. Redis is present in local Compose and
is not currently on the lookup path. Evaluation serves aggregate counts
after scoring stops. Authenticated candidate detail still needs the
candidate service. Scheduled publication, automatic projection rebuilds,
and production failover are open.

## Failure recovery and release checks

- **Admit release:** Check candidate payment eligibility, seat assignment,
  portrait presence, storage errors, failed jobs and queue age. Workers
  recover expired leases after a kill. Use the scoped retry command for
  failed cards once the cause is resolved. Older versions remain invalid
  even if the corresponding object stays in private storage.
- **Scoring and publication:** Confirm all eligible sheets were scored and
  the intended latest key and normalization versions are current. The API
  rejects failed, skipped, incomplete, or stale runs. Corrections publish a
  new immutable revision. New explanations compare against the last
  published result. [Revision-history comparison](solution.md#revision-history-comparison)
- **Money:** Terminal success is reconciled idempotently from a signed
  callback or a matching status query. Investigate provider disagreement
  with order and event IDs. Keep the event ledger when replaying callbacks.
- **Queue draining:** Stop new work at the producer, leave consumers running,
  check ready/unacknowledged counts and oldest unpublished outbox age, and
  investigate dead-letter items. Restart a single worker to check recovery.
  Preserve volumes with `docker compose stop`.
- **Backups:** Back up the candidate and projection PostgreSQL databases
  together with broker/storage configuration and versioned objects. Test
  restore before a release. Restore automation is pending.

## Monitoring and security

Track request rate, p95, timeout and 5xx rates, PostgreSQL pool wait/locks
and free disk, oldest pending jobs, outbox age, dead-letter counts, bucket
errors, and notification receipts. Practical initial alerts include
missing consumers with ready messages, any unexpected dead-letter item,
publication with failed jobs, and rising p95 alongside stable throughput.
These are operator checks and proposed alerts, with no hosted dashboard
or pager integration configured.

Use HTTPS and distinct credentials outside local development. The portal
uses a candidate capability token and separate hub/admin tokens. Keep
private buckets and restrict direct API ingress. The legacy payment and
application routes have weaker access controls and should be blocked or
hardened before exposure. Disable simulated payments and vendor fault
controls in a public deployment that uses real integrations.

## Illustrative monthly budget

For a small hosted **demo**, assumed budgets are ₹6,000 for compute,
₹4,000 for databases and broker, and ₹2,000 for storage, backups and
monitoring. This gives **₹12,000/month** before taxes, traffic and messaging,
using planning assumptions rather than a provider quote. An exam-scale
budget requires retained image/PDF bytes, download egress, chosen replica
counts, availability targets and vendor contracts. Model SMS and WhatsApp
separately as attempted deliveries multiplied by their per-message rates.
