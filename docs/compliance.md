# Assessment compliance

**Completed** means the relevant implemented requirement was verified at
the stated scope. **Partial** means a requirement has a working subset,
known defect or scale limit. **Missing** means this submission has no
verified implementation or submission artifact.

## Scenarios

| # | Status | Evidence or gap |
| ---: | --- | --- |
| 1 | Completed | Live timeout, payment idempotency and simulated hour-late callback. |
| 2 | Partial | Deterministic, capacity-safe and accessible allocation verified at 15 applicants and measured at 1,000. Full 900,000 scale untested. |
| 3 | Missing | Centre cancellation workflow, reassignment and notification. |
| 4 | Partial | Actual kill and recovery proved with four candidates, plus 962 cards measured without interruption. Full 900,000 scale untested. |
| 5 | Completed | Isolated harness checks scoped photo regeneration, priority and invalidated QR. |
| 6 | Partial | Candidate status and download work during generation. Thousands of concurrent downloads untested. |
| 7 | Completed | Live interruption, resume and cross-hub replay. Mid-stream interruption is covered by a focused test. |
| 8 | Missing | Manual review queue and review-release policy. |
| 9 | Missing | Paid objection adjudication and exactly-once refund. |
| 10 | Partial | Mandatory one-shift runner passes. The revision regression verifies a 52.50 → 53.75 comparison across an unpublished draft. Multi-shift orchestration is manual. |
| 11 | Partial | Versioned worker retries and deduplication exist. Scoring process kill under the 300,000-sheet workload is unverified. |
| 12 | Partial | Manual publication and independent aggregate projection. Scheduled release and independent authenticated candidate result lookup are missing. |
| 13 | Partial | Simulator proves silent-drop fallback and receipt handling. Full-scale delivery and vendor guarantees are unverified. |
| 14 | Partial | New normalization and result versions are possible. Rank recomputation and durable selection updates to departments are missing. |
| 15 | Missing | No offline attendance reconciliation or absent-sheet gate. |
| 16 | Partial | SHA-256 checks and invalid scoring events can be rejected or dead-lettered. Corrupt-image review and alerts remain open. |
| 17 | Partial | Versioned envelopes are validated. Old and new formats have not been run side by side. |
| 18 | Missing | Merit list and deterministic rebuild are unimplemented. |

All five mandatory runner commands passed on the implemented fixtures.
The Partial entries record the difference between fixture verification
and the full scenario wording.

## Invariants

| # | Status | Evidence or gap |
| ---: | --- | --- |
| 1 | Partial | Exam payment idempotency verified. Objection refunds missing. |
| 2 | Completed | Unique physical seats and per-centre-session capacity checked on fixtures. |
| 3 | Partial | One seat per allocated eligible applicant and identical reruns verified. Insufficient compatible capacity leaves an applicant unallocated. |
| 4 | Partial | Verified upload and scoring deduplication. No proof across all crash points or corrupt-sheet handling. |
| 5 | Completed | Result versions and source checksums persisted and verified in implemented scenarios. |
| 6 | Partial | Publication checks completed current runs. Exact announced release minute missing. |
| 7 | Partial | Published history stays immutable. New explanations compare against the last published result. Department notifications lack a producer. |
| 8 | Partial | Replaced and withdrawn admit cards fail QR/download checks. Selection revocation missing. |
| 9 | Partial | Per-channel simulator deduplication and fallback verified. Exhausted retries can dead-letter and full reach is unproven. |
| 10 | Partial | Candidate and hub scoped routes verified. Legacy routes and unverified identities need hardening before public operation. |

## Deliverables and handoff

| Item | Status | Evidence or remaining action |
| --- | --- | --- |
| Public repository and history | Partial | The public branch cloned anonymously at `883db5d`. The pending walkthrough, load tools and final documentation still need to be added to the submission commit. |
| One-command local platform and role walkthrough | Completed | Fresh anonymous GitHub checkout at `883db5d` built and started in a separate Compose project. The frontend returned HTTP 200. Manual candidate steps and local role-token instructions are documented. |
| Three services and separate queue workers | Completed | Candidate, exam, evaluation, and admit-card, scoring and notification workers. |
| Mandatory automated tests and scenario runner | Completed | All 77 automated tests passed in the working tree after the revision fix, including all 21 focused Scenario 10 tests. The earlier clean checkout passed all five live scenarios in 71.39 seconds. Scale boundaries are listed above. |
| Randomized invariant testing | Missing | Current focused and integration tests use curated fixtures. |
| Result lookup load test and measured numbers | Completed | 25,000 measured requests across up to 90,000 synthetic candidates. [Load report](load-test.md) |
| README, solution, interface and operations documentation | Completed | [README](../README.md), [solution](solution.md), [OpenAPI](openapi.yaml), [events](events.md), [operations](operations.md). |
| Local execution in lieu of public deployment | Completed | The candidate reports that Algohire confirmed by email that local execution and a walkthrough video are acceptable. This handoff follows the terms of that clarification. Local role access is documented. |
| Public walkthrough video, at most three minutes | Missing | A reviewable video link has not been provided. Include the end-to-end candidate path and a live Scenario 4 worker termination. |
| Submission form and résumé | Missing | Submit the repository and walkthrough video links plus the résumé. Follow the candidate's email clarification for the live URL field. Verify public links in a signed-out browser. |

Provide the walkthrough video link before submission.
The historical revision explanation and the fix are documented in
[solution.md](solution.md#revision-history-comparison). Production-scale
guarantees and other incomplete scenarios are explicitly out of scope for
the implemented fixtures.
