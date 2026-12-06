import { resolve } from "node:path";

const start = async (): Promise<void> => {
  process.env.DOTENV_CONFIG_PATH =
    process.env.DOTENV_CONFIG_PATH ||
    resolve(__dirname, "../../../apps/candidate-service/.env");

  const [command, argument] = process.argv.slice(2);
  const jobs = await import("./jobs.js");

  if (command === "enqueue") {
    console.log("Admit-card generation run created.", await jobs.enqueueAllocatedApplications());
    return;
  }
  if (command === "retry") {
    console.log("Failed admit-card job retry requested.", await jobs.retryFailedAdmitCards(argument));
    return;
  }
  if (command && command !== "worker") {
    throw new Error("Usage: admit-card-worker [worker|enqueue|retry [applicationId]]");
  }

  const { runAdmitCardWorker } = await import("./worker.js");
  await runAdmitCardWorker();
};

if (require.main === module) {
  start().catch((error: unknown) => {
    console.error("Admit-card worker failed.", error);
    process.exitCode = 1;
  });
}
