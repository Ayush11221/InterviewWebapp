/**
 * Worker process: runs BullMQ job handlers and the scheduled maintenance jobs. Same
 * image as the API, different command (`node dist/worker.js`).
 */
process.env.TZ = "UTC";

import { assertProductionConfig, productionWarnings } from "./core/config";
import { captureError, logger } from "./core/logger";
import { closeDb, initDbTypes } from "./db/kysely";
import { closeRedis } from "./integrations/redis";
import { registerAllJobs } from "./jobs";
import { closeQueues } from "./jobs/registry";
import { startWorkers } from "./jobs/runner";

async function main(): Promise<void> {
  for (const problem of assertProductionConfig()) logger.warn(`config: ${problem}`);
  for (const warning of productionWarnings()) logger.warn(`config: ${warning}`);
  await initDbTypes();
  registerAllJobs();

  const runner = await startWorkers();

  const shutdown = async () => {
    logger.info("worker shutting down");
    await runner.close();
    await closeQueues();
    await closeRedis();
    await closeDb();
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown());
  process.on("SIGINT", () => void shutdown());
}

main().catch((err) => {
  captureError(err, { where: "worker boot" });
  process.exit(1);
});
