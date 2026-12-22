import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { WorkflowEngine } from './workflow-engine.service';
import { runsWorkers } from './process-role';

const RECOVERY_INTERVAL_MS = 60 * 1000;

/**
 * Independent stuck-run recovery that does not depend on successful trigger polling.
 *
 * Runs an initial startup sweep and periodic sweeps on worker processes only
 * (`all` / `worker`, never `api`). Sweeps never overlap within a process, and
 * errors are logged without stopping future scheduled sweeps. The interval is
 * cleared cleanly on module destruction.
 */
@Injectable()
export class RecoveryScheduler implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RecoveryScheduler.name);
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(private readonly engine: WorkflowEngine) {}

  onModuleInit() {
    if (!runsWorkers()) return;
    // Startup sweep: recover runs stuck from before this process started.
    void this.runRecovery().catch((error) => {
      this.logger.error(`Startup stuck-run recovery failed: ${error instanceof Error ? error.message : String(error)}`);
    });
    this.timer = setInterval(() => void this.runRecovery(), RECOVERY_INTERVAL_MS);
  }

  onModuleDestroy() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private async runRecovery() {
    if (this.running) return;
    this.running = true;
    try {
      // Queued runs (saved but never enqueued) and stuck running runs (persistence
      // failures after BullMQ retries exhausted) are recovered independently of
      // trigger polling. Both operations are idempotent and safe to run together.
      await this.engine.requeueStuckRuns();
      await this.engine.reconcileStuckRunningRuns();
    } catch (error) {
      // The engine logs its own recovery errors; this is a guard against future
      // changes that might throw. Never let a recovery failure stop future sweeps.
      this.logger.error(`Stuck-run recovery failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      this.running = false;
    }
  }
}
