import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { pool, prisma } from "../apps/candidate-service/src/config/database";

const request = (url: string, init?: RequestInit) => fetch(url, {
  ...init, signal: AbortSignal.timeout(5_000),
});

const waitFor = async (description: string, expected: () => Promise<boolean>) => {
  const deadline = Date.now() + 30_000;
  do {
    if (await expected()) return;
    await sleep(300);
  } while (Date.now() < deadline);
  throw new Error(`Timed out: ${description}`);
};

const main = async () => {
  const intake = await prisma.answerSheet.groupBy({
    where: { logicalSheetId: { startsWith: "scenario7-runner-" }, uploadStatus: "UPLOADED" },
    by: ["examSessionId"],
    _count: { _all: true },
  });
  assert.ok(intake.length > 0, "Run Scenario 7 first");
  for (const session of intake) {
    await waitFor("exam intake projection", async () => {
      const response = await request(`http://exam-service:3003/api/exams/${session.examSessionId}/intake`);
      return response.ok && (await response.json()).receivedSheets === session._count._all;
    });
  }
  const results = await prisma.scoringResultRevision.findMany({
    where: { answerSheet: { logicalSheetId: { startsWith: "scenario10-runner-" } },
      scoringJob: { scoringRun: { publishedAt: { not: null } } } },
    select: { id: true, answerSheet: { select: { examSessionId: true } } },
  });
  assert.equal(results.length, 6, "Run baseline and revised Scenario 10 first");
  const examSessionId = results[0].answerSheet.examSessionId;
  await waitFor("evaluation publication projection", async () => {
    const response = await request(`http://evaluation-service:3004/api/evaluation/sessions/${examSessionId}/summary`);
    if (!response.ok) return false;
    const summary = await response.json();
    return summary.publishedRevisions === 6 && summary.publishedRuns === 2 && summary.scoredSheets === 3;
  });
  let smsDeliveries = 0;
  let fallbackDeliveries = 0;
  for (const { id } of results) {
    await waitFor("notification delivery receipt", async () => {
      const sms = await request(`http://sms-vendor:3005/deliveries/${id}:sms`);
      const whatsapp = await request(`http://whatsapp-vendor:3005/deliveries/${id}:whatsapp`);
      assert.ok(!(sms.status === 200 && whatsapp.status === 200), "Both channels delivered the same fixture notification");
      if (sms.status === 200) smsDeliveries += 1;
      if (whatsapp.status === 200) fallbackDeliveries += 1;
      return sms.status === 200 || whatsapp.status === 200;
    });
  }
  assert.equal(smsDeliveries + fallbackDeliveries, results.length);
  const secret = process.env.DEPARTMENT_WEBHOOK_SECRET;
  assert.ok(secret);
  const selection = JSON.stringify({ eventId: randomUUID(), postId: "fixture-post", status: "SELECTED" });
  const send = (signature: string, body = selection) => request("http://department:3005/selections", {
    method: "POST", headers: { "content-type": "application/json", "x-department-signature": signature }, body,
  });
  assert.equal((await send("")).status, 401);
  const signature = createHmac("sha256", secret).update(selection).digest("hex");
  for (const duplicate of [false, true]) {
    const response = await send(signature);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { received: true, duplicate });
  }
  console.log(JSON.stringify({ examReceipts: intake.reduce((sum, session) => sum + session._count._all, 0),
    publishedRevisions: results.length, smsDeliveries, fallbackDeliveries,
    signedDepartmentDeliveryDeduplicated: true }));
};

void main().catch(error => {
  console.error("Platform event verification failed:", error instanceof Error ? error.message : "unknown error");
  process.exitCode = 1;
}).finally(async () => {
  await prisma.$disconnect();
  await pool.end().catch(() => {});
});
