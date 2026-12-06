import assert from "node:assert/strict";
import { callApi, fixtureToken, guardLoadStack, option, sheetId, timedRequests } from "./common";

interface Result {
  rawMarks: string;
  normalizedMarks: string;
  revision: number;
  answerSheet: { logicalSheetId: string };
}

async function main() {
  guardLoadStack();
  const cohort = option("candidates", 1_000);
  const requests = option("requests", 2_000);
  const concurrency = option("concurrency", 16);
  assert.ok(concurrency <= requests && concurrency <= 256, "Concurrency must be at most 256 and no more than requests");
  const lookup = async (index: number) => {
    const number = (index * 7919) % cohort + 1;
    const history = await callApi<Result[]>("/api/scoring/results/history", {}, fixtureToken(number));
    // The separate worker benchmark can publish another exam for the same synthetic candidate.
    const result = history.filter(row => row.answerSheet.logicalSheetId.startsWith("load-lookup-sheet-"));
    const expectedMarks = 35 + number % 105;
    if (result.length !== 1 || result[0].answerSheet.logicalSheetId !== sheetId(number) ||
        result[0].revision !== 1 || Number(result[0].rawMarks) !== expectedMarks ||
        Number(result[0].normalizedMarks) !== expectedMarks) {
      throw new Error("Incorrect or cross-candidate result");
    }
  };
  const warmup = await timedRequests(100, Math.min(concurrency, 16), lookup);
  assert.equal(warmup.failures, 0, "Warm-up failed. Check the seeded cohort and candidate API.");
  const sample = await timedRequests(requests, concurrency, lookup);
  console.log(JSON.stringify({ workload: "authenticated result history", cohort, ...sample }));
  if (sample.failures) process.exitCode = 1;
}

void main().catch(error => {
  console.error("Result benchmark failed:", error instanceof Error ? error.message : "unknown error");
  process.exitCode = 1;
});
