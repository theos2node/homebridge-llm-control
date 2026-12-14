import { isDeepStrictEqual } from 'node:util';
import { Logger } from 'homebridge';

export type OneShotJobAction =
  | {
      type: 'set_hb_entity';
      entityId: string;
      on?: boolean;
      brightness?: number;
    }
  | {
      type: 'restart_homebridge';
      reason: string;
    };

export type OneShotJob = {
  id: string;
  createdAt: string;
  runAt: string; // ISO timestamp
  action: OneShotJobAction;
};

export type JobExecutor = (job: OneShotJob) => Promise<void>;
export type JobsProvider = () => OneShotJob[];
export type JobsPersister = (nextJobs: OneShotJob[]) => Promise<void>;

export class JobScheduler {
  private timers = new Map<string, { timer: NodeJS.Timeout; job: OneShotJob }>();

  constructor(private readonly log: Logger) {}

  stop(): void {
    for (const { timer } of this.timers.values()) {
      clearTimeout(timer);
    }
    this.timers.clear();
  }

  sync(getJobs: JobsProvider, persistJobs: JobsPersister, executor: JobExecutor): void {
    const jobs = getJobs();
    const now = Date.now();

    // Drop jobs in the past (or with invalid timestamps) deterministically.
    const nextJobs = jobs.filter((job) => {
      const runAt = Date.parse(job.runAt);
      return Number.isFinite(runAt) && runAt > now;
    });
    if (nextJobs.length !== jobs.length) {
      void this.removeJobs(getJobs, persistJobs, (job) => !(Date.parse(job.runAt) > now));
    }

    const wanted = new Map(nextJobs.map((job) => [job.id, job]));

    // Cancel removed jobs and stale revisions, including action-only edits.
    for (const [id, { timer, job }] of this.timers.entries()) {
      if (!isDeepStrictEqual(wanted.get(id), job)) {
        clearTimeout(timer);
        this.timers.delete(id);
      }
    }

    // Schedule new timers.
    for (const current of nextJobs) {
      if (this.timers.has(current.id)) {
        continue;
      }

      const job = structuredClone(current);
      const runAt = Date.parse(job.runAt);
      // Node timers max around 24.8 days due to int32 (implementation-dependent). Clamp by chaining.
      const scheduleNext = (): void => {
        const remainingMs = runAt - Date.now();
        if (remainingMs <= 0) {
          void this.runJob(job, getJobs, persistJobs, executor);
          return;
        }

        const chunkMs = Math.min(remainingMs, 2_000_000_000);
        const timer = setTimeout(() => {
          if (this.timers.get(job.id)?.timer !== timer) return;
          this.timers.delete(job.id);
          scheduleNext();
        }, chunkMs);
        this.timers.set(job.id, { timer, job });
      };

      scheduleNext();
    }
  }

  private async runJob(job: OneShotJob, getJobs: JobsProvider, persistJobs: JobsPersister, executor: JobExecutor): Promise<void> {
    if (!getJobs().some((candidate) => isDeepStrictEqual(candidate, job))) return;
    try {
      await executor(job);
    } catch (error) {
      this.log.warn(`[LLMControl] Job ${job.id} failed: ${(error as Error).message}`);
    } finally {
      // A new revision may have replaced this job while the action was running.
      await this.removeJobs(getJobs, persistJobs, (candidate) => isDeepStrictEqual(candidate, job));
    }
  }

  private async removeJobs(getJobs: JobsProvider, persistJobs: JobsPersister,
    remove: (job: OneShotJob) => boolean): Promise<void> {
    for (const attempt of [1, 2]) {
      try {
        // Re-read state so a retry cannot erase jobs added during a failed write.
        await persistJobs(getJobs().filter((job) => !remove(job)));
        return;
      } catch (error) {
        this.log.warn(`[LLMControl] Saving scheduled jobs failed (attempt ${attempt}/2): ${String(error)}`);
      }
    }
  }
}
