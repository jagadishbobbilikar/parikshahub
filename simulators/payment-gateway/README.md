# Payment Gateway Simulator

This local simulator stores gateway order statuses in memory and sends signed callbacks to the candidate service. It does not connect to a real payment gateway. Restarting the simulator clears all gateway state.

## Requirements and configuration

- Node.js 24 (Node.js 22 or newer is required by the existing candidate-service toolchain).
- Candidate service available at `http://localhost:3001`.
- Set `GATEWAY_WEBHOOK_SECRET` for both the candidate service and simulator server.
- The candidate service queries `http://localhost:3002/api/gateway/orders` by default. Override this base URL with `PAYMENT_GATEWAY_STATUS_URL` if needed.
- The simulator listens on port `3002` by default. Set `PAYMENT_GATEWAY_SIMULATOR_PORT` to change it.
- The simulator CLI uses the same base URL by default; override it with `PAYMENT_GATEWAY_SIMULATOR_URL` if needed.

No new dependencies are required. The server uses Node.js built-ins, and the CLI uses the existing `tsx` dependency from the candidate-service workspace.

## Install

From the repository root, install workspace dependencies if they are not already installed:

```powershell
npm install
```

## Start the simulator

In a dedicated PowerShell window:

```powershell
$env:GATEWAY_WEBHOOK_SECRET = "<same secret configured for candidate service>"
npm exec --workspace=candidate-service -- tsx ../../simulators/payment-gateway/src/server.ts
```

The simulator exposes:

- `GET /api/gateway/orders/:gatewayOrderId/status` — returns `PENDING`, `SUCCEEDED`, `FAILED`, or `UNKNOWN`.
- `PUT /api/gateway/orders/:gatewayOrderId/status` — sets an in-memory status for testing. For `SUCCEEDED` or `FAILED`, include `paymentId` and `amountPaisa`; gateway event/payment IDs are generated if omitted.
- `PUT /api/gateway/orders/:gatewayOrderId/fault` accepts `statusDelayMs`. Set it above the candidate service's five-second timeout to reproduce HTTP 504 on a status query. Set it to zero to clear the fault.
- `GET /api/gateway/orders/:gatewayOrderId/charges` reports the simulated capture made by a successful simulation for that order. Callback deliveries reuse the capture and the event ID.
- `POST /api/gateway/orders/:gatewayOrderId/simulate` — accepts `paymentId`, `amountPaisa`, `eventType`, and optional `delayMs`, `deliveries`, or `deliveryDelaysMs`; records the outcome and sends the signed callback.

Unknown order IDs return `UNKNOWN`.

## Initiate and reconcile a payment

Use an existing submitted application ID. From PowerShell at the repository root:

```powershell
$init = Invoke-RestMethod `
  -Method Post `
  -Uri "http://localhost:3001/api/payments/initiate" `
  -ContentType "application/json" `
  -Body (@{ applicationId = "<submitted-application-id>" } | ConvertTo-Json)
```

Register the initiated order as pending:

```powershell
npm exec --workspace=candidate-service -- tsx ../../simulators/payment-gateway/src/index.ts pending $init.data.gatewayOrderId
```

Query the candidate-service payment status:

```powershell
Invoke-RestMethod -Uri "http://localhost:3001/api/payments/$($init.data.paymentId)/status"
```

The endpoint returns the local payment and the latest gateway status. A simulator query timeout responds with HTTP 504 and the unchanged local payment; it does not mark the payment failed.

## Simulate gateway outcomes

Run these commands from the repository root. The CLI executes in the candidate-service workspace, so the simulator script path starts with `../../`.

Simulate success:

```powershell
npm exec --workspace=candidate-service -- tsx ../../simulators/payment-gateway/src/index.ts success $init.data.paymentId $init.data.gatewayOrderId $init.data.amountPaisa
```

Simulate failure after a five-second delay:

```powershell
npm exec --workspace=candidate-service -- tsx ../../simulators/payment-gateway/src/index.ts failure $init.data.paymentId $init.data.gatewayOrderId $init.data.amountPaisa 5000
```

The `delayMs` value leaves the gateway order `PENDING` until the delayed final outcome is sent. To simulate a duplicate callback, set `deliveries` to `2`; each delivery reuses the same event ID and payload:

```powershell
npm exec --workspace=candidate-service -- tsx ../../simulators/payment-gateway/src/index.ts success $init.data.paymentId $init.data.gatewayOrderId $init.data.amountPaisa 0 2
```

For per-delivery timing, use `deliveryDelaysMs`. The first entry must be `0`; later entries are non-decreasing delays in milliseconds measured after the first callback is delivered. The list determines the number of deliveries, and if `deliveries` is also supplied it must match the list length. Do not combine this option with a non-zero `delayMs`.

This sends one callback immediately and schedules an identical duplicate one hour later. The POST response returns after the immediate delivery and reports the number of scheduled deliveries:

```powershell
Invoke-RestMethod `
  -Method Post `
  -Uri "http://localhost:3002/api/gateway/orders/$($init.data.gatewayOrderId)/simulate" `
  -ContentType "application/json" `
  -Body (@{
    paymentId = $init.data.paymentId
    amountPaisa = $init.data.amountPaisa
    eventType = "PAYMENT_SUCCEEDED"
    deliveryDelaysMs = @(0, 3600000)
  } | ConvertTo-Json)
```

The delayed callback reuses the original event ID and payload. A failed scheduled delivery is logged with its event ID; it is not automatically retried. Scheduled deliveries are in-memory and are lost if the simulator process exits or restarts.

The local Scenario 1 runner enables manual-clock mode on its loopback
simulator. It advances the clock with `POST /api/gateway/clock/advance` and
`{ "milliseconds": 3600000 }` to verify the delayed delivery without waiting
an hour. The standalone simulator uses real time.

Query the simulator directly:

```powershell
npm exec --workspace=candidate-service -- tsx ../../simulators/payment-gateway/src/index.ts status $init.data.gatewayOrderId
```

For a status-only final outcome (to simulate a callback that was not delivered), set the status without invoking the callback:

```powershell
Invoke-RestMethod `
  -Method Put `
  -Uri "http://localhost:3002/api/gateway/orders/$($init.data.gatewayOrderId)/status" `
  -ContentType "application/json" `
  -Body (@{
    status = "SUCCEEDED"
    paymentId = $init.data.paymentId
    amountPaisa = $init.data.amountPaisa
  } | ConvertTo-Json)
```
