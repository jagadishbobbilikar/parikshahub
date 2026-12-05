# ParikshaHub

A distributed examination and recruitment management
platform built as part of the Algohire Software Engineer
Full Stack take-home assessment.

## Technology Stack

- React + Vite
- Node.js
- Express
- TypeScript
- PostgreSQL
- Prisma
- Redis
- RabbitMQ
- MinIO
- Docker Compose

## Core Modules

- Candidate Management
- Payment Processing
- Examination Centre Allocation
- Admit Card Generation
- Answer Sheet Processing
- Evaluation and Normalization
- Answer Key Objections
- Result Publication
- Notifications

## Project Status

Under Development.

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
