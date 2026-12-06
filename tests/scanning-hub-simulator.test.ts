import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { resolve } from "node:path";

const candidateRequire = createRequire(
  resolve(process.cwd(), "apps/candidate-service/package.json")
);
const tsxCli = candidateRequire.resolve("tsx/cli");
const simulatorPath = resolve(process.cwd(), "tools/scanning-hub-simulator.ts");

interface Progress {
  submissionId: string;
  expectedSheetCount: number;
  uploadedSheetCount: number;
  missingSheetIds: string[];
  uploadCompletedAt: string | null;
  queuedScoringJobCount: number;
}

const sendJson = (
  response: ServerResponse,
  statusCode: number,
  body: unknown
): void => {
  response.writeHead(statusCode, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
};

const readJson = async (request: IncomingMessage): Promise<unknown> => {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
};

const runSimulator = (
  baseUrl: string,
  failAfter: boolean
): Promise<{ code: number | null; output: string }> =>
  new Promise((resolvePromise, rejectPromise) => {
    const args = [
      tsxCli,
      simulatorPath,
      "--base-url",
      baseUrl,
      "--token",
      "simulator-test-token",
      "--exam-session-id",
      "exam-session-test",
      "--batch-id",
      "restart-test",
      "--sheet-count",
      "3",
    ];
    if (failAfter) {
      args.push("--fail-after", "1");
    }

    const child = spawn(process.execPath, args, {
      cwd: process.cwd(),
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      output += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      output += chunk;
    });
    child.once("error", rejectPromise);
    child.once("close", (code) => resolvePromise({ code, output }));
  });

describe("Scenario 7 scanning hub simulator restart", () => {
  let server: Server;
  let baseUrl: string;
  let uploadedIds: Set<string>;
  let uploadRequests: string[];
  let hasSubmission: boolean;
  const logicalSheetIds = [
    "restart-test:1",
    "restart-test:2",
    "restart-test:3",
  ];

  const progress = (): Progress => ({
    submissionId: "submission-1",
    expectedSheetCount: logicalSheetIds.length,
    uploadedSheetCount: uploadedIds.size,
    missingSheetIds: logicalSheetIds.filter((id) => !uploadedIds.has(id)),
    uploadCompletedAt:
      uploadedIds.size === logicalSheetIds.length
        ? "2026-04-01T00:00:00.000Z"
        : null,
    queuedScoringJobCount: 0,
  });

  beforeAll(async () => {
    uploadedIds = new Set();
    uploadRequests = [];
    hasSubmission = false;
    server = createServer(async (request, response) => {
      try {
        const url = new URL(request.url ?? "/", "http://localhost");
        if (request.method === "POST" && url.pathname === "/api/scanning/batches") {
          await readJson(request);
          const duplicateSubmission = hasSubmission;
          hasSubmission = true;
          sendJson(response, duplicateSubmission ? 200 : 201, {
            success: true,
            data: {
              ...progress(),
              duplicateSubmission,
            },
          });
          return;
        }
        if (
          request.method === "GET" &&
          url.pathname === "/api/scanning/batches/submission-1"
        ) {
          sendJson(response, 200, { success: true, data: progress() });
          return;
        }
        const match = url.pathname.match(
          /^\/api\/scanning\/batches\/submission-1\/sheets\/(.+)$/
        );
        if (request.method === "PUT" && match) {
          const logicalSheetId = decodeURIComponent(match[1]);
          for await (const _chunk of request) {
            // Consume the request body as the upload API would.
          }
          uploadRequests.push(logicalSheetId);
          uploadedIds.add(logicalSheetId);
          sendJson(response, 201, {
            success: true,
            data: { duplicate: false },
          });
          return;
        }
        sendJson(response, 404, { success: false, message: "not found" });
      } catch (error) {
        sendJson(response, 500, {
          success: false,
          message: error instanceof Error ? error.message : "request failed",
        });
      }
    });

    await new Promise<void>((resolvePromise, rejectPromise) => {
      server.once("error", rejectPromise);
      server.listen(0, "127.0.0.1", resolvePromise);
    });
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Simulator test server did not bind to a TCP port");
    }
    baseUrl = `http://127.0.0.1:${address.port}/api/scanning`;
  });

  afterAll(async () => {
    await new Promise<void>((resolvePromise, rejectPromise) => {
      server.close((error) => (error ? rejectPromise(error) : resolvePromise()));
    });
  });

  it("restarts the simulator and uploads only sheets still reported missing", async () => {
    const interrupted = await runSimulator(baseUrl, true);
    expect(interrupted.code).toBe(1);
    expect(interrupted.output).toContain("Simulated hub interruption");
    expect(uploadRequests).toEqual(["restart-test:1"]);

    const resumed = await runSimulator(baseUrl, false);
    expect(resumed.code).toBe(0);
    expect(resumed.output).toContain("1/3 sheets already uploaded");
    expect(uploadRequests).toEqual(logicalSheetIds);
    expect(uploadRequests).toHaveLength(new Set(uploadRequests).size);
    expect(hasSubmission).toBe(true);
  }, 20_000);
});
