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
