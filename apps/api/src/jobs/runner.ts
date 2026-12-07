/**
 * Shared BullMQ worker & repeatable-schedule starter. Used by worker.ts in multi-container
 * deployments and optionally by index.ts when EMBED_WORKER=true.
 */
import { Worker } from "bullmq";
import { captureError, logger } from "../core/logger";
import { redisConnection } from "../integrations/redis";
import { QUEUES, enqueue, getHandler, type JobName } from "./registry";

const SCHEDULES: { name: JobName; everyMs: number }[] = [
  { name: "interview.sweep", everyMs: 60_000 },
  { name: "maintenance.lift-suspensions", everyMs: 5 * 60_000 },
  { name: "maintenance.purge-accounts", everyMs: 6 * 3600_000 },
  { name: "maintenance.retention", everyMs: 6 * 3600_000 },
];

export async function startWorkers(): Promise<{ close: () => Promise<void> }> {
  const workers = QUEUES.map(
    (queue) =>
      new Worker(
        queue,
        async (job) => {
          const handler = getHandler(job.name as JobName);
          if (!handler) throw new Error(`no handler for job ${job.name}`);
          await handler(job.data);
        },
        { connection: redisConnection(), concurrency: queue === "interview" ? 8 : 2 },
      ),
  );
  for (const w of workers) {
    w.on("failed", (job, err) => captureError(err, { job: job?.name, attempts: job?.attemptsMade }));
  }

  for (const s of SCHEDULES) await enqueue(s.name, {} as never, { repeat: { every: s.everyMs }, jobId: s.name });
  logger.info({ queues: QUEUES }, "worker started");

  return {
    close: async () => {
      await Promise.all(workers.map((w) => w.close()));
    },
  };
}
