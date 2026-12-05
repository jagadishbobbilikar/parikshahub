import { resolve } from "node:path";

const start = async () => {
  process.env.DOTENV_CONFIG_PATH =
    process.env.DOTENV_CONFIG_PATH ||
    resolve(__dirname, "../../../apps/candidate-service/.env");

  const { runAllocationWorker } = await import("./worker.js");
  const result = await runAllocationWorker();
  console.log("Allocation completed.", result);
};

if (require.main === module) {
  start().catch((error: unknown) => {
    console.error("Allocation worker failed.", error);
    process.exitCode = 1;
  });
}
