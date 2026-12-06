import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { config } from "dotenv";

const root = resolve(__dirname, "..");
const scenarios = [
  {
    number: "1",
    entry: "tools/scenario1-runner.ts",
    summary: "Live HTTP 504, one simulated charge, and one persisted success after the one-hour callback replay.",
  },
  {
    number: "2",
    entry: "tests/allocation-postgres.integration.ts",
    summary: "15 applicants checked for capacity, unique seats, district preferences, accessibility, and unchanged rerun assignments.",
  },
  {
    number: "4",
    entry: "tests/admit-card-recovery.integration.ts",
    summary: "Worker killed and restarted; four active cards, matched PDFs, and rejected access to invalidated cards.",
  },
  {
    number: "7",
    entry: "tools/scenario7-runner.ts",
    summary: "Resumed from 5/10 sheets; second hub replayed twice; 10 matching objects, events, and jobs after repeat verification.",
  },
  {
    number: "10",
    entry: "tools/scenario10-runner.ts",
    summary: "Baseline and revised runs published; three changes, one dropped question, recomputed statistics, and six authenticated revisions.",
  },
];

type Scenario = (typeof scenarios)[number];

const run = async ({ entry }: Scenario) =>
  new Promise<{ status: number | null; signal: string | null; diagnostics: string[] }>(done => {
    const child = spawn(process.execPath, ["--import", "tsx", resolve(root, entry)], {
      cwd: root,
      windowsHide: true,
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", chunk => { stderr = (stderr + chunk.toString()).slice(-16_384); });
    child.once("error", error => done({ status: null, signal: null, diagnostics: [error.name] }));
    child.once("close", (status, signal) => {
      // Child errors can include connection configuration. Only report recognized diagnostics.
      const diagnostics = [...(stderr.match(/\b(?:P\d{4}|ECONNREFUSED|ENOTFOUND|EACCES|ERR_[A-Z_]+|AssertionError|HTTP \d{3})\b/g) ?? [])];
      if (stderr.includes("unused exam-session slot") || stderr.includes("unused exam session slot")) {
        diagnostics.push("No unused fixture exam-session slot");
      }
      if (stderr.includes("RABBITMQ_URL is required")) diagnostics.push("RABBITMQ_URL is required");
      if (stderr.includes("Missing object-storage configuration")) diagnostics.push("Missing object-storage configuration");
      done({ status, signal, diagnostics: [...new Set(diagnostics)] });
    });
  });

const main = async () => {
  const selectors = process.argv.slice(2);
  const selector = selectors[0] ?? "all";
  const selected = selector === "all" ? scenarios : scenarios.filter(scenario => scenario.number === selector);
  if (selectors.length > 1 || selected.length === 0) {
    console.error("Usage: npm run scenario:run -- [all|1|2|4|7|10]");
    process.exitCode = 1;
    return;
  }

  process.env.DOTENV_CONFIG_PATH ??= resolve(root, "apps/candidate-service/.env");
  config({ path: process.env.DOTENV_CONFIG_PATH, quiet: true });
  const started = performance.now();
  let passed = 0;
  for (const scenario of selected) {
    console.log(`Running Scenario ${scenario.number}...`);
    const start = performance.now();
    const { status, signal, diagnostics } = await run(scenario);
    const duration = ((performance.now() - start) / 1000).toFixed(2);
    if (status === 0) {
      passed += 1;
      console.log(`PASS Scenario ${scenario.number} (${duration}s) — ${scenario.summary}`);
    } else {
      const outcome = signal ?? (status === null ? "could not start" : `exit ${status}`);
      const detail = diagnostics.length ? `; ${diagnostics.join(", ")}` : "";
      console.error(`FAIL Scenario ${scenario.number} (${duration}s; ${outcome}${detail}) — ${scenario.entry}`);
    }
  }
  console.log(`${passed}/${selected.length} scenarios passed in ${((performance.now() - started) / 1000).toFixed(2)}s.`);
  if (passed !== selected.length) process.exitCode = 1;
};

void main();
