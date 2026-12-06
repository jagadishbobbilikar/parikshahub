import { resolve } from "node:path";

const start = async (): Promise<void> => {
  process.env.DOTENV_CONFIG_PATH =
    process.env.DOTENV_CONFIG_PATH ||
    resolve(__dirname, "../../../apps/candidate-service/.env");
  const { runScoringWorker } = await import("./worker.js");
  await runScoringWorker();
};

if (require.main === module) {
  start().catch((error: unknown) => {
    console.error("Scoring worker failed.", error);
    process.exitCode = 1;
  });
}
