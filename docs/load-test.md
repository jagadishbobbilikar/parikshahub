# Load test results

Measured December 6, 2026, using the isolated `parikshahub-load` Docker
Compose project. The original walkthrough project stayed running. The
assessment asks for a scaled-down result-lookup test with measurements and
an explanation of where the system starts to struggle.

## Environment and method

- Windows host with 16 logical processors and 15.2 GiB of physical RAM.
  Docker's Linux VM reported 16 logical CPUs and 7.38 GiB RAM.
- Node.js 24.23.0, PostgreSQL 16.16, RabbitMQ, and Silo. One candidate API
  container, one scoring worker, and one admit-card worker. The load client
  and API communicated over the Compose network.
- Each result sample used 2,500 closed-loop authenticated HTTP requests
  after 100 warm-up requests. The client verified the expected candidate
  sheet ID, marks, and revision. Request latency includes authentication,
  database reads, HTTP transport, and JSON validation.
- Database seeding was timed separately. It created realistic synthetic
  applicant profiles, preferences, accessibility needs, and payment outcomes
  in 1,000-row transactions. Lookup results were prepublished synthetic
  database fixtures. Their provenance identifiers are test-only and have no
  stored images. The separate scanning run tested actual upload bytes,
  events, scoring, and publication.
- CPU and memory numbers are sampled peaks from Docker Stats. A CPU value
  of 100% represents one logical core. Samples can miss short spikes.

## Synthetic fixture preparation

| Total candidates | Added this step | Applications | Payments | Seats | Lookup revisions | Seed time |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1,000 | 1,000 | 1,000 | 1,000 | 1,260 | 1,000 | 2.43 s |
| 10,000 | 9,000 | 10,000 | 10,000 | 12,510 | 10,000 | 16.33 s |
| 50,000 | 40,000 | 50,000 | 50,000 | 62,520 | 50,000 | 66.05 s |
| 90,000 | 40,000 | 90,000 | 90,000 | 112,500 | 90,000 | 63.54 s |

All cohorts used 30 synthetic districts and centres. A final PostgreSQL
audit confirmed the record counts. The candidate database occupied 343 MB
after testing, including fixtures and PostgreSQL overhead.

## Authenticated result history

| Candidates | Concurrency | Duration (s) | Successful requests/s | Mean (ms) | p95 (ms) | Errors |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1,000 | 8 | 4.922 | 507.91 | 15.74 | 37.54 | 0% |
| 1,000 | 32 | 4.287 | 583.13 | 54.69 | 105.02 | 0% |
| 1,000 | 96 | 3.711 | 673.66 | 141.22 | 186.65 | 0% |
| 10,000 | 32 | 4.811 | 519.68 | 61.35 | 106.71 | 0% |
| 10,000 | 96 | 3.879 | 644.43 | 147.42 | 181.24 | 0% |
| 50,000 | 32 | 4.882 | 512.03 | 62.28 | 107.86 | 0% |
| 50,000 | 96 | 3.889 | 642.92 | 147.79 | 197.90 | 0% |
| 90,000 | 32 | 5.737 | 435.77 | 73.24 | 129.98 | 0% |
| 90,000 | 96 | 4.082 | 612.44 | 155.12 | 244.54 | 0% |
| 90,000 | 192 | 3.859 | 647.75 | 288.89 | 368.05 | 0% |

All 25,000 measured requests returned the expected lookup revision. At 90,000
candidates, doubling concurrency from 96 to 192 raised throughput about 6%
and p95 about 51%. That was the clearest sign of saturation in these
samples. Candidate API and PostgreSQL sampled lookup peaks were 141% and
151% CPU, with roughly 302 and 306 MiB of memory respectively. During
seeding, PostgreSQL reached 153% sampled CPU. The test did not isolate time
spent waiting on the database pool from query execution or API work.

The assessment's two million lookups in one hour corresponds to about 556
requests/s on average. That number is a workload reference. The measured
bursts lasted about four to six seconds and do not establish sustained
result-day capacity, performance over the public internet, or availability
with the candidate API stopped.

## Operational workloads

| Workload | Volume | Duration (s) | Throughput | Mean (ms) | p95 (ms) | Failures |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Seat allocation | 1,000 applications, 962 allocations | 11.436 | 84.12 assignments/s | — | — | 0 |
| Admit-card generation | 962 cards | 56.918 | 16.90 cards/s | 28,937.87 | 52,888.00 | 0 |
| Scanning uploads | 100 × 9,029-byte PNGs, concurrency 8 | 1.284 | 77.88 uploads/s | 100.89 | 151.84 | 0 (0%) |
| Versioned scoring | 100 sheets | 2.520 | 39.68 sheets/s | 1,442.13 | 2,176.00 | 0 |

The admit-card and scoring latency columns measure time from job creation
to durable completion, including queue wait. Admit-card duration includes
enqueueing, which took 1.03 seconds. Scoring duration runs from requesting
the run to observing completion. Fixture preparation and result publication
are outside that duration. Allocation is one service invocation, so only
its aggregate duration and throughput are reported. The admit worker
reached 130% sampled CPU and 322 MiB of memory. The scoring worker reached
189 MiB of sampled memory during the scanning/scoring workload.

### Integrity checks

- Allocation respected capacity, district preferences, and accessibility
  for all applicable records, including 82 accessible assignments. Payment
  eligibility explained all 38 unallocated applications. Every assigned
  seat was unique, and a second allocation run produced identical records.
- Exactly 962 active admit cards and 962 corresponding stored object keys
  were present. Two downloaded files were checked for the PDF signature.
- The measured scanning batch retained one object per logical sheet. All
  100 object SHA-256 checksums and byte counts matched the database.
  Replaying the manifest and an uploaded sheet did not create duplicates.
  The worker published 100 scan requests and produced 100 intake jobs and
  100 completed versioned scoring jobs in their respective flows.
- Recreating the scoring request returned the same run. The 100 published
  revisions had distinct sheets, expected marks, the source image checksum,
  and the run's answer-key and normalization versions.
- The isolated database also retained 100 uploads from an earlier harness
  attempt whose duplicate-response assertion was corrected. Those uploads
  were excluded from the operational numbers above.

The 900,000-candidate scale was not attempted. Large-cohort testing
focused on result lookups. Allocation and PDF generation were measured
only on the 1,000-applicant fixture, and real uploads and scoring only on
100 sheets. No throughput at the assessment's full scale is claimed.
The isolated load project was stopped after verification. Its volumes
were retained and the walkthrough stack remained up.

See [README load testing](../README.md#load-testing) for the commands.
