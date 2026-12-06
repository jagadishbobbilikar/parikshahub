import { createHash } from "node:crypto";
import { parseArgs } from "node:util";
import { performance } from "node:perf_hooks";

export const candidateId = (number: number) => `load-candidate-${number}`;
export const applicationId = (number: number) => `load-application-${number}`;
export const sheetId = (number: number) => `load-lookup-sheet-${number}`;
export const fixtureToken = (number: number) => digest(candidateId(number)).digest("base64url");
export const digest = (value: string | Buffer) => createHash("sha256").update(value);
export const lookupSessionId = "load-lookup-session";
export const apiUrl = process.env.LOAD_TEST_API_URL ?? "http://candidate-service:3001";
export const guardLoadStack = () => {
  if (process.env.LOAD_TEST_ISOLATED !== "1" ||
      new URL(process.env.DATABASE_URL ?? "postgresql://invalid").hostname !== "postgres") {
    throw new Error("Run through the isolated load-test Compose override.");
  }
};
export const option = (name: string, fallback: number) => {
  const { values } = parseArgs({ strict: false, options: {
    [name]: { type: "string" },
  } });
  const value = Number(values[name] ?? fallback);
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`Invalid --${name}`);
  return value;
};

export const latencyStats = (latencies: number[]) => {
  if (!latencies.length) return { meanMs: 0, p95Ms: 0 };
  latencies.sort((a, b) => a - b);
  return {
    meanMs: +(latencies.reduce((sum, value) => sum + value, 0) / latencies.length).toFixed(2),
    p95Ms: +latencies[Math.ceil(latencies.length * .95) - 1].toFixed(2),
  };
};

export async function timedRequests(total: number, concurrency: number, execute: (index: number) => Promise<void>) {
  const latencies: number[] = [];
  const errors: Record<string, number> = {};
  let next = 0;
  const start = performance.now();
  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (next < total) {
      const index = next++;
      const begun = performance.now();
      try { await execute(index); } catch (error) {
        const kind = error instanceof Error ? error.message : "Unknown error";
        errors[kind] = (errors[kind] ?? 0) + 1;
      } finally {
        latencies.push(performance.now() - begun);
      }
    }
  }));
  const seconds = (performance.now() - start) / 1000;
  const failures = Object.values(errors).reduce((sum, count) => sum + count, 0);
  return {
    requests: total, concurrency, seconds: +seconds.toFixed(3),
    completedPerSecond: +(total / seconds).toFixed(2), successPerSecond: +((total - failures) / seconds).toFixed(2),
    ...latencyStats(latencies),
    failures, errorPercent: +(100 * failures / total).toFixed(2), errors,
  };
}

export async function callApi<T>(route: string, options: RequestInit = {}, token?: string): Promise<T> {
  const headers = new Headers(options.headers);
  if (token) headers.set("authorization", `Bearer ${token}`);
  const response = await fetch(apiUrl + route, { ...options, headers, signal: AbortSignal.timeout(15_000) });
  if (!response.ok) {
    await response.arrayBuffer();
    throw new Error(`HTTP ${response.status}`);
  }
  const body = await response.json() as { success: boolean; data: T };
  if (!body.success) throw new Error("Invalid API response");
  return body.data;
}

export const jsonPost = (body: object): RequestInit => ({
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
});
