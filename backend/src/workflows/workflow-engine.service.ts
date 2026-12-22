import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Queue } from 'bullmq';
import { Model, Types, UpdateQuery } from 'mongoose';
import { randomUUID } from 'node:crypto';
import { AuthRequiredError, errorMessage, IntegrationError, isRetryable, PermanentIntegrationError, RateLimitError, TransientIntegrationError } from '../engine/core/errors';
import { TriggerItem } from '../engine/core/integration.types';
import { TemplateScope } from '../engine/core/template';
import { StepRunner, StepRef } from '../integrations/step-runner.service';
import { WORKFLOW_RUN_QUEUE, WorkflowRunJob } from '../queue/queue.constants';
import { ActionExecution, ActionExecutionDocument } from './schemas/action-execution.schema';
import { WorkflowRun, WorkflowRunDocument } from './schemas/workflow-run.schema';
import { Workflow, WorkflowDocument, WorkflowStep } from './schemas/workflow.schema';
import { TriggerScheduler } from './trigger-scheduler.service';

const POLL_LEASE_MS = 5 * 60 * 1000;
const MAX_NEW_ITEMS_PER_POLL = 50;
const SEEN_ID_CAP = 2000;
/** Transient failures (with growing backoff) before a workflow is turned off — roughly a day. */
const MAX_POLL_FAILURES = 10;
/** Bad configuration never fixes itself; turn off sooner. */
const MAX_PERMANENT_POLL_FAILURES = 3;
const MAX_POLL_BACKOFF_MS = 60 * 60 * 1000;
const STUCK_RUN_MS = 10 * 60 * 1000;
const RECOVERY_SWEEP_INTERVAL_MS = 60 * 1000;
const MAX_RECOVERY_BATCH = 100;
const MAX_OUTPUT_BYTES = 256 * 1024;
const MAX_INPUT_BYTES = 64 * 1024;
/** How long an action execution claim remains valid before it is considered stale. */
const CLAIM_TTL_MS = 2 * 60 * 1000;
/** How many recovery attempts are allowed before a run is marked blocked. */
const MAX_RECOVERY_ATTEMPTS = 3;
/** How long a recovery claim remains valid before another worker can reclaim it. */
const RECOVERY_CLAIM_TTL_MS = 5 * 60 * 1000;

export function toStepRef(step: WorkflowStep): StepRef {
  return { app: step.app, operation: step.operation, connectionId: step.connectionId?.toString(), input: step.input ?? {} };
}

function limitSize(value: Record<string, unknown>, maxBytes: number): Record<string, unknown> {
  const json = JSON.stringify(value ?? {});
  if (Buffer.byteLength(json) <= maxBytes) return value ?? {};
  return { _truncated: true, preview: json.slice(0, Math.floor(maxBytes / 4)) };
}

/**
 * Execution engine.
 * - Trigger system: `pollWorkflow` detects new events and de-duplicates them.
 * - Execution: `executeRun` runs actions strictly in order, persisting each step so a
 *   retry resumes after the last successful step instead of repeating it.
 */
@Injectable()
export class WorkflowEngine {
  private readonly logger = new Logger(WorkflowEngine.name);
  private nextRecoverySweepAt = 0;

  constructor(
    @InjectModel(Workflow.name) private readonly workflows: Model<Workflow>,
    @InjectModel(WorkflowRun.name) private readonly runs: Model<WorkflowRun>,
    @InjectModel(ActionExecution.name) private readonly actionExecutions: Model<ActionExecutionDocument>,
    @InjectQueue(WORKFLOW_RUN_QUEUE) private readonly runQueue: Queue<WorkflowRunJob>,
    private readonly runner: StepRunner,
    private readonly scheduler: TriggerScheduler,
  ) {}

  async pollWorkflow(workflowId: string): Promise<void> {
    if (!Types.ObjectId.isValid(workflowId)) return;
    const now = new Date();
    const lockOwner = randomUUID();
    const lockExpiry = new Date(now.getTime() + POLL_LEASE_MS);

    // Atomic acquisition: only one worker can win because the filter requires the
    // existing lease to be missing or already expired, and the update sets both the
    // expiry and a fresh ownership token in the same operation.
    const workflow = await this.workflows.findOneAndUpdate(
      {
        _id: workflowId,
        status: 'active',
        $and: [
          {
            $or: [
              { 'triggerState.pollLockUntil': { $exists: false } },
              { 'triggerState.pollLockUntil': null },
              { 'triggerState.pollLockUntil': { $type: 'date', $lte: now } },
              { 'triggerState.pollLockUntil': { $not: { $type: 'date' } } },
            ],
          },
          { $or: [{ 'triggerState.nextPollAt': { $exists: false } }, { 'triggerState.nextPollAt': { $lte: now } }] },
        ],
      },
      { $set: { 'triggerState.pollLockUntil': lockExpiry, 'triggerState.pollLockOwner': lockOwner } },
      { returnDocument: 'after', projection: { canvas: 0 } },
    ).exec();
    if (!workflow) {
      // A miss here normally means another worker holds the lease or the workflow is
      // backing off, so avoid doubling Mongo reads on the hottest path.
      return;
    }

    let leaseLost = false;
    let released = false;
    let renewalTimer: NodeJS.Timeout | null = null;
    let renewing = false;

    // Renew periodically while a long poll is in flight. Only the current owner can
    // extend, and only while the lease is still unexpired.
    const renewLease = async () => {
      if (renewing) return;
      renewing = true;
      try {
        const renewed = await this.workflows.findOneAndUpdate(
          {
            _id: workflow._id,
            'triggerState.pollLockOwner': lockOwner,
            'triggerState.pollLockUntil': { $gt: new Date() },
          },
          { $set: { 'triggerState.pollLockUntil': new Date(Date.now() + POLL_LEASE_MS) } },
        ).exec();
        if (!renewed) leaseLost = true;
      } catch (error) {
        leaseLost = true;
        this.logger.warn(`Workflow ${workflow.id} lease renewal failed: ${errorMessage(error)}`);
      } finally {
        renewing = false;
      }
    };

    try {
      renewalTimer = setInterval(renewLease, POLL_LEASE_MS / 2);

      // Backfill active workflows created before activationAt existed. Taking the
      // boundary before polling makes a failed first attempt safe to retry.
      const activationAt = workflow.triggerState.activationAt ?? now;
      if (!workflow.triggerState.activationAt) {
        await this.workflows.updateOne({ _id: workflow._id, 'triggerState.activationAt': { $exists: false } }, {
          $set: { 'triggerState.activationAt': activationAt },
        }).exec();
        workflow.triggerState.activationAt = activationAt;
      }

      const seeding = !workflow.triggerState.initialized;
      const seen = new Set(workflow.triggerState.seenIds);
      // Activation requires a trigger, so this only guards legacy or corrupted documents.
      if (!workflow.trigger) throw new Error('Workflow has no trigger');
      const triggerRef = toStepRef(workflow.trigger);
      const pollInput = withActivationBoundary(triggerRef, activationAt);
      const items = await this.runner.poll(
        workflow.userId.toString(),
        pollInput,
        seeding ? () => true : (id) => seen.has(id),
      );
      // Oldest first, so actions observe events in the order they happened.
      const fresh = seeding ? [] : items.filter((item) => !seen.has(item.id)).reverse().slice(0, MAX_NEW_ITEMS_PER_POLL);

      // Verify ownership before committing results. A worker that has lost its lease
      // must not persist cursor or scheduling state belonging to a newer owner.
      const stillOwner = await this.assertLeaseOwner(workflow._id, lockOwner);
      if (!stillOwner) {
        leaseLost = true;
        return;
      }

      for (const item of fresh) await this.createRun(workflow, item, false);

      const handled = seeding ? items.map((item) => item.id) : [...fresh].reverse().map((item) => item.id);
      const seenIds = [...new Set([...handled, ...workflow.triggerState.seenIds])].slice(0, SEEN_ID_CAP);
      const commitNow = new Date();
      const commit = await this.workflows.updateOne(
        { _id: workflow._id, 'triggerState.pollLockOwner': lockOwner, 'triggerState.pollLockUntil': { $gt: commitNow } },
        {
          $set: {
            'triggerState.initialized': true,
            'triggerState.seenIds': seenIds,
            'triggerState.lastPolledAt': now,
            'triggerState.lastSuccessAt': now,
            'triggerState.consecutiveFailures': 0,
          },
          $unset: {
            'triggerState.lastError': '',
            'triggerState.pollLockUntil': '',
            'triggerState.pollLockOwner': '',
            'triggerState.nextPollAt': '',
          },
        },
      ).exec();
      if (commit.matchedCount === 0) {
        leaseLost = true;
      } else {
        released = true;
      }

      if (fresh.length) this.logger.log(`Workflow ${workflow.id}: ${fresh.length} new trigger item(s)`);
      await this.requeueStuckRuns();
    } catch (error) {
      const recorded = await this.recordPollFailure(workflow, error, now, lockOwner).catch((recordError) => {
        this.logger.warn(`Workflow ${workflow.id} failure record failed: ${errorMessage(recordError)}`);
        return false;
      });
      if (recorded) released = true;
      else leaseLost = true;
    } finally {
      if (renewalTimer) clearInterval(renewalTimer);
      if (!released && !leaseLost) {
        await this.releaseLease(workflow._id, lockOwner);
        released = true;
      }
    }
  }

  /** Confirms this worker still holds an unexpired lease before committing results. */
  private async assertLeaseOwner(workflowId: Types.ObjectId, lockOwner: string): Promise<boolean> {
    const now = new Date();
    const doc = await this.workflows.findOne(
      { _id: workflowId, 'triggerState.pollLockOwner': lockOwner, 'triggerState.pollLockUntil': { $gt: now } },
      { _id: 1 },
    ).exec();
    return !!doc;
  }

  /** Releases the lease only when the stored ownership token matches. */
  private async releaseLease(workflowId: Types.ObjectId, lockOwner: string): Promise<void> {
    await this.workflows.updateOne(
      { _id: workflowId, 'triggerState.pollLockOwner': lockOwner },
      { $unset: { 'triggerState.pollLockUntil': '', 'triggerState.pollLockOwner': '' } },
    ).exec();
  }

  /** Creates a durable run (idempotent per trigger item) and enqueues it. */
  async createRun(workflow: WorkflowDocument, item: TriggerItem, manual: boolean): Promise<WorkflowRunDocument | null> {
    let run: WorkflowRunDocument;
    try {
      run = await this.runs.create({
        workflowId: workflow._id,
        userId: workflow.userId,
        workflowRevision: workflow.revision,
        triggerItemId: item.id,
        triggerData: limitSize(item.data, MAX_OUTPUT_BYTES),
        definition: workflow.steps,
        steps: workflow.steps.map((step) => ({ stepId: step.id, app: step.app, operation: step.operation, status: 'pending', attempts: 0 })),
        status: 'queued',
        manual,
      });
    } catch (error) {
      if (isDuplicateKey(error)) return null; // Already handled by an earlier poll.
      throw error;
    }
    await this.enqueue(run.id as string);
    return run;
  }

  async executeRun(runId: string, attemptsMade: number, maxAttempts: number): Promise<void> {
    const run = await this.runs.findById(runId).exec();
    if (!run || run.status === 'succeeded' || run.status === 'failed' || run.status === 'blocked') return;

    const scope: TemplateScope = { trigger: run.triggerData ?? {}, steps: {} };

    for (const [index, record] of run.steps.entries()) {
      if (record?.status === 'succeeded') {
        scope.steps[run.definition[index].id] = record.output ?? {};
      }
    }

    let firstExecutableIndex = run.steps.findIndex((record) => record?.status !== 'succeeded');
    if (firstExecutableIndex === -1) firstExecutableIndex = run.definition.length;

    if (firstExecutableIndex >= run.definition.length) {
      const now = new Date();
      await this.runs.updateOne({ _id: run._id }, { $set: { status: 'succeeded', startedAt: run.startedAt ?? now, finishedAt: now }, $unset: { error: '' } }).exec();
      await this.workflows.updateOne({ _id: run.workflowId }, { $set: { lastRunAt: now } }).exec();
      return;
    }

    const startedAt = run.startedAt ?? new Date();
    const firstPath = `steps.${firstExecutableIndex}`;
    await this.runs.updateOne({ _id: run._id }, {
      $set: {
        status: 'running',
        startedAt,
        [`${firstPath}.status`]: 'running',
        [`${firstPath}.startedAt`]: startedAt,
      },
      $inc: { [`${firstPath}.attempts`]: 1 },
    }).exec();

    for (let index = firstExecutableIndex; index < run.definition.length; index++) {
      if (run.steps[index]?.status === 'succeeded') continue;
      const step = run.definition[index];
      const path = `steps.${index}`;
      const idempotencyKey = `${run.id}:${step.id}`;
      const claimToken = randomUUID();
      const claimExpiry = new Date(Date.now() + CLAIM_TTL_MS);

      // Recovery: consult ActionExecution before dispatching to prevent duplicate
      // execution. A succeeded action is recovered from its stored output; an
      // ambiguous (outcome_unknown) or in-flight (executing + dispatch started)
      // action is not blindly redispatched.
      const existingExecution = await this.actionExecutions.findOne({
        runId: run.id as string,
        stepId: step.id,
      }).lean().exec();

      if (existingExecution?.state === 'succeeded') {
        scope.steps[step.id] = existingExecution.output ?? {};
        const now = new Date();
        await this.runs.updateOne({ _id: run._id }, {
          $set: {
            [`${path}.status`]: 'succeeded',
            [`${path}.output`]: limitSize(existingExecution.output ?? {}, MAX_OUTPUT_BYTES),
            [`${path}.finishedAt`]: now,
          },
          $unset: { [`${path}.error`]: '' },
        }).exec();
        continue;
      }

      if (existingExecution?.state === 'outcome_unknown'
        || (existingExecution?.state === 'executing' && !!existingExecution.dispatchMayHaveStartedAt)) {
        // Ambiguous outcome: persist a blocked state so the run is distinguishable
        // from ordinary failure, the BullMQ job does not retry endlessly, and
        // requeueStuckRuns() will not pick it up (it only queries status 'queued').
        const now = new Date();
        await this.runs.updateOne({ _id: run._id }, {
          $set: {
            status: 'blocked',
            error: `Step "${step.id}" (${step.app}.${step.operation}) has an ambiguous outcome; requires reconciliation`,
            finishedAt: now,
            [`${path}.status`]: 'blocked',
            [`${path}.error`]: `Ambiguous outcome; requires reconciliation`,
            [`${path}.finishedAt`]: now,
          },
        }).exec();
        this.logger.warn(`Run ${run.id} step ${step.id} has ambiguous outcome; run blocked`);
        return;
      }

      // Atomic claim: exactly one worker may obtain permission to dispatch this
      // logical action. Only a `pending` ActionExecution can be claimed; any other
      // state (executing, succeeded, failed, outcome_unknown) causes the claim to
      // fail, and the losing worker never calls the provider.
      let claimed: ActionExecutionDocument | null;
      try {
        claimed = await this.claimExecution(run.id as string, step.id, step, claimToken, claimExpiry);
      } catch (checkpointError) {
        // Claim write failed: the provider was never dispatched. Restore the step
        // to a retryable state and propagate so BullMQ retries.
        await this.runs.updateOne({ _id: run._id }, {
          $set: {
            [`${path}.status`]: 'pending',
            [`${path}.error`]: errorMessage(checkpointError),
            [`${path}.finishedAt`]: new Date(),
          },
        }).exec();
        // Nothing reached the provider, so once retries are exhausted the run must
        // end as failed instead of staying 'running' forever.
        if (attemptsMade + 1 >= maxAttempts) {
          await this.failRun(run, index, step, errorMessage(checkpointError));
          return;
        }
        throw checkpointError;
      }
      if (!claimed) {
        // Claim lost: another worker owns this action or it is not claimable.
        // Do not dispatch, do not overwrite, do not mark failed. The BullMQ job
        // completes without retry; a future attempt may re-claim if state resets.
        this.logger.warn(`Run ${run.id} step ${step.id} claim lost; not dispatching`);
        return;
      }

      // The external action was accepted by the provider. A later WorkflowRun
      // persistence failure must never reclassify this action as failed or cause
      // it to be redispatched; the ActionExecution record is the source of truth.
      let actionSucceeded = false;
      try {
        const { input, output } = await this.runner.runAction(run.userId.toString(), toStepRef(step), scope, idempotencyKey);
        const now = new Date();
        scope.steps[step.id] = output;
        actionSucceeded = true;

        // Record the confirmed success, verified against this worker's claim token.
        await this.recordExecutionSucceeded(run.id as string, step.id, step, output, claimToken).catch((recordError) => {
          this.logger.error(`ActionExecution success instrumentation failed for run ${run.id} step ${step.id}: ${errorMessage(recordError)}`);
        });

        const update: UpdateQuery<WorkflowRunDocument> = {
          $set: {
            [`${path}.status`]: 'succeeded',
            [`${path}.input`]: limitSize(input, MAX_INPUT_BYTES),
            [`${path}.output`]: limitSize(output, MAX_OUTPUT_BYTES),
            [`${path}.finishedAt`]: now,
          },
          $unset: { [`${path}.error`]: '' },
        };

        // Find next non-succeeded step rather than blindly index+1.
        let nextIndex = index + 1;
        while (nextIndex < run.definition.length && run.steps[nextIndex]?.status === 'succeeded') nextIndex++;

        if (nextIndex < run.definition.length) {
          const nextPath = `steps.${nextIndex}`;
          // Never overwrite a previously succeeded step with running; only set if not succeeded.
          if (run.steps[nextIndex]?.status !== 'succeeded') {
            update.$set[`${nextPath}.status`] = 'running';
            update.$set[`${nextPath}.startedAt`] = now;
            update.$inc = { [`${nextPath}.attempts`]: 1 };
          }
        } else {
          update.$set.status = 'succeeded';
          update.$set.finishedAt = now;
          update.$unset = { ...update.$unset, error: '' };
        }

        await this.runs.updateOne({ _id: run._id }, update).exec();
      } catch (error) {
        // The external action already succeeded. Never classify it as failed and
        // never dispatch it again. Mark the run step pending/recoverable and retry;
        // a retry recovers the stored ActionExecution output without redispatch.
        if (actionSucceeded) {
          await this.runs.updateOne({ _id: run._id }, {
            $set: { [`${path}.status`]: 'pending', [`${path}.error`]: `Run persistence failed after successful action: ${errorMessage(error)}`.slice(0, 1000), [`${path}.finishedAt`]: new Date() },
          }).exec();
          throw error;
        }
        // Instrumentation: record the error. Fail-open; never changes retry handling.
        // The retry decision mirrors the existing BullMQ logic below.
        const message = errorMessage(error);
        const final = !isRetryable(error) || attemptsMade + 1 >= maxAttempts;
        await this.recordExecutionError(run.id as string, step.id, step, error, !final, claimToken);

        await this.runs.updateOne({ _id: run._id }, {
          $set: { [`${path}.status`]: final ? 'failed' : 'pending', [`${path}.error`]: message, [`${path}.finishedAt`]: new Date() },
        }).exec();
        if (!final) throw error;
        await this.failRun(run, index, step, message);
        if (error instanceof AuthRequiredError) await this.disableWorkflow(run.workflowId, message);
        return;
      }
    }

    const finishedAt = new Date();
    await this.workflows.updateOne({ _id: run.workflowId }, { $set: { lastRunAt: finishedAt } }).exec();
  }

  /** Atomically claims exclusive permission to dispatch a logical action.
   * Only a `pending` ActionExecution can be claimed. The claim sets an ownership
   * token, expiry, and fencing counter in the same atomic operation as the
   * state transition to `executing`. Returns the claimed document or null if
   * another worker owns it (or it is not in a claimable state).
   */
  private async claimExecution(runId: string, stepId: string, step: WorkflowStep, claimToken: string, claimExpiry: Date): Promise<ActionExecutionDocument | null> {
    try {
      const claimed = await this.actionExecutions.findOneAndUpdate(
        { runId, stepId, state: 'pending' },
        [
          { $set: { attemptCount: { $add: [{ $ifNull: ['$attemptCount', 0] }, 1] } } },
          { $set: { dispatchMayHaveStartedAt: new Date() } },
          { $set: { state: 'executing' } },
          { $set: { 'lease.owner': claimToken, 'lease.until': claimExpiry, 'lease.fence': { $add: [{ $ifNull: ['$lease.fence', 0] }, 1] } } },
          { $set: { idempotencyKey: `${runId}:${stepId}`, provider: step.app, operation: step.operation } },
          { $set: { reconcile: { $ifNull: ['$reconcile', { status: 'not_required' }] } } },
        ],
        { upsert: true, new: true, returnDocument: 'after', updatePipeline: true },
      ).exec();

      if (!claimed || claimed.lease?.owner !== claimToken) {
        return null;
      }
      return claimed;
    } catch (error) {
      if (isDuplicateKey(error)) {
        // A competing worker won the (runId, stepId) unique index on a first-time
        // upsert. Re-read the document to determine who owns it and in what state,
        // then treat this worker as having lost the claim: it must never dispatch
        // or overwrite. E11000 is the authoritative loss signal; the re-read is
        // diagnostic only and cannot change that outcome (a re-read failure is
        // logged, not propagated, because the claim is already definitively lost).
        await this.rereadClaimAfterDuplicate(runId, stepId);
        return null;
      }
      // Any non-duplicate-key error (connection, validation, timeout, etc.) is
      // unrelated to claim ownership and must propagate so the caller can retry
      // the step; it is never mistaken for a lost claim.
      throw error;
    }
  }

  /**
   * Best-effort diagnostic re-read after a duplicate-key on the (runId, stepId)
   * claim upsert. Logs the winning document's state and lease owner so operators
   * can see which worker/state won. Never dispatches and never mutates; the
   * caller treats the claim as lost. A re-read failure is logged and swallowed
   * here only because E11000 already proved the claim was lost.
   */
  private async rereadClaimAfterDuplicate(runId: string, stepId: string): Promise<void> {
    try {
      const existing = await this.actionExecutions.findOne({ runId, stepId }).lean().exec();
      if (!existing) {
        this.logger.warn(`Run ${runId} step ${stepId} claim lost: duplicate key but no ActionExecution found on re-read`);
        return;
      }
      const owner = existing.lease?.owner ?? 'none';
      const expired = existing.lease?.until instanceof Date && existing.lease.until.getTime() <= Date.now();
      this.logger.warn(
        `Run ${runId} step ${stepId} claim lost to concurrent worker: state=${existing.state}, leaseOwner=${owner}, leaseExpired=${expired}, attemptCount=${existing.attemptCount ?? 0}`,
      );
    } catch (rereadError) {
      this.logger.warn(`Run ${runId} step ${stepId} claim-lost re-read failed (claim still lost): ${errorMessage(rereadError)}`);
    }
  }

  /** After a confirmed successful execution: store sanitized output and mark success,
   * unless an earlier attempt's outcome is still ambiguous. Terminal states are
   * preserved, and their output/reconcile/error metadata is not overwritten. Only
   * the worker that owns the claim (matching lease.owner) may complete it.
   */
  private async recordExecutionSucceeded(runId: string, stepId: string, _step: WorkflowStep, output: Record<string, unknown>, claimToken: string): Promise<void> {
    try {
      await this.actionExecutions.findOneAndUpdate(
        { runId, stepId, 'lease.owner': claimToken },
        [
          {
            $set: {
              state: {
                $cond: {
                  if: { $in: ['$state', ['succeeded', 'failed', 'outcome_unknown']] },
                  then: '$state',
                  else: 'succeeded',
                },
              },
              output: {
                $cond: {
                  if: { $in: ['$state', ['succeeded', 'failed', 'outcome_unknown']] },
                  then: '$output',
                  else: limitSize(output, MAX_OUTPUT_BYTES),
                },
              },
              'reconcile.status': {
                $cond: {
                  if: { $in: ['$state', ['succeeded', 'failed', 'outcome_unknown']] },
                  then: '$reconcile.status',
                  else: 'not_required',
                },
              },
              error: {
                $cond: {
                  if: { $in: ['$state', ['succeeded', 'failed', 'outcome_unknown']] },
                  then: '$error',
                  else: '$$REMOVE',
                },
              },
            },
          },
        ],
        { upsert: true, new: true, updatePipeline: true },
      ).exec();
    } catch (error) {
      this.logger.error(`ActionExecution success instrumentation failed for run ${runId} step ${stepId}: ${errorMessage(error)}`);
    }
  }

  /** After an error: record a safe code/message and the outcome. Retryability is not
   * execution certainty: a permanent error received after dispatch began is still
   * ambiguous (`outcome_unknown`). Only an error explicitly certified as pre-dispatch
   * (the provider could not have received it) may be recorded as a terminal `failed` or
   * retried-to `pending`. An existing terminal state is never regressed and its error
   * metadata is never overwritten. Only the worker that owns the claim may record.
   *
   * `willRetry` mirrors the existing BullMQ retry decision in `executeRun`; this method
   * does not independently reconstruct or modify retry policy. */
  private async recordExecutionError(
    runId: string,
    stepId: string,
    _step: WorkflowStep,
    error: unknown,
    willRetry: boolean,
    claimToken: string,
  ): Promise<void> {
    const safe = toSafeError(error);
    const certainty = error instanceof IntegrationError ? error.executionCertainty : undefined;
    const preDispatch = certainty === 'pre_dispatch';
    try {
      await this.actionExecutions.findOneAndUpdate(
        { runId, stepId, 'lease.owner': claimToken },
        [
          {
            $set: {
              state: {
                $cond: {
                  if: { $in: ['$state', ['succeeded', 'failed', 'outcome_unknown']] },
                  then: '$state',
                  else: {
                    $cond: {
                      if: { $eq: [preDispatch, true] },
                      then: willRetry ? 'pending' : 'failed',
                      else: 'outcome_unknown',
                    },
                  },
                },
              },
              error: {
                $cond: {
                  if: { $in: ['$state', ['succeeded', 'failed', 'outcome_unknown']] },
                  then: '$error',
                  else: {
                    message: { $literal: safe.message },
                    code: { $literal: safe.code },
                    retryable: safe.retryable,
                  },
                },
              },
            },
          },
        ],
        { upsert: true, new: true, updatePipeline: true },
      ).exec();
    } catch (error) {
      this.logger.error(`ActionExecution error instrumentation failed for run ${runId} step ${stepId}: ${errorMessage(error)}`);
    }
  }

  private async failRun(run: WorkflowRunDocument, failedIndex: number, step: WorkflowStep, message: string) {
    const skipped = Object.fromEntries(
      run.definition.slice(failedIndex + 1).map((_, offset) => [`steps.${failedIndex + 1 + offset}.status`, 'skipped']),
    );
    const finishedAt = new Date();
    await this.runs.updateOne({ _id: run._id }, {
      $set: { ...skipped, status: 'failed', error: `Step "${step.id}" (${step.app}.${step.operation}) failed: ${message}`.slice(0, 1000), finishedAt },
    }).exec();
    await this.workflows.updateOne({ _id: run.workflowId }, { $set: { lastRunAt: finishedAt } }).exec();
  }

  private async recordPollFailure(workflow: WorkflowDocument, error: unknown, now: Date, lockOwner: string): Promise<boolean> {
    const message = errorMessage(error);
    const failures = workflow.triggerState.consecutiveFailures + 1;
    const disable = error instanceof AuthRequiredError
      || (error instanceof PermanentIntegrationError && failures >= MAX_PERMANENT_POLL_FAILURES)
      || failures >= MAX_POLL_FAILURES;
    // Exponential backoff (interval × 2^n, capped at 1 h), or the provider's Retry-After.
    const intervalMs = workflow.pollIntervalSeconds * 1000;
    const backoffMs = error instanceof RateLimitError && error.retryAfterMs
      ? Math.min(Math.max(error.retryAfterMs, intervalMs), MAX_POLL_BACKOFF_MS)
      : Math.min(intervalMs * 2 ** (failures - 1), MAX_POLL_BACKOFF_MS);
    this.logger.warn(`Workflow ${workflow.id} poll failed (${failures}): ${message}`);
    const commitNow = new Date();
    const result = await this.workflows.updateOne(
      { _id: workflow._id, 'triggerState.pollLockOwner': lockOwner, 'triggerState.pollLockUntil': { $gt: commitNow } },
      {
        $set: {
          'triggerState.lastPolledAt': now,
          'triggerState.lastError': message,
          'triggerState.consecutiveFailures': failures,
          'triggerState.nextPollAt': new Date(now.getTime() + backoffMs),
          ...(disable ? { status: 'error', statusReason: error instanceof AuthRequiredError ? message : `Trigger failed ${failures} times in a row: ${message}` } : {}),
        },
        $unset: { 'triggerState.pollLockUntil': '', 'triggerState.pollLockOwner': '' },
      },
    ).exec();
    if (disable && result.matchedCount > 0) await this.scheduler.unschedule(workflow.id as string);
    return result.matchedCount > 0;
  }

  private async disableWorkflow(workflowId: Types.ObjectId, reason: string) {
    await this.workflows.updateOne({ _id: workflowId, status: 'active' }, { $set: { status: 'error', statusReason: reason } }).exec();
    await this.scheduler.unschedule(workflowId.toString());
  }

  /**
   * Runs saved but never enqueued (for example, Redis failed after Mongo committed).
   * Public so the independent RecoveryScheduler can invoke it outside of polling.
   * This is global and process-throttled: recovery work is independent of the workflow
   * being polled, and must not add one Mongo query to every successful poll.
   */
  async requeueStuckRuns() {
    const now = Date.now();
    if (now < this.nextRecoverySweepAt) return;
    this.nextRecoverySweepAt = now + RECOVERY_SWEEP_INTERVAL_MS;
    try {
      const stuck = await this.runs.find({ status: 'queued', createdAt: { $lt: new Date(now - STUCK_RUN_MS) } })
        .select('_id').limit(MAX_RECOVERY_BATCH).lean().exec();
      await Promise.all(stuck.map((run) => this.enqueue(String(run._id))));
    } catch (error) {
      // Recovery failure must not turn a healthy provider poll into a workflow failure.
      this.nextRecoverySweepAt = Math.min(this.nextRecoverySweepAt, Date.now() + 15_000);
      this.logger.error(`Queued run recovery failed: ${errorMessage(error)}`);
    }
  }

  private async enqueue(runId: string) {
    // Deterministic job id: BullMQ ignores duplicates while the job exists.
    await this.runQueue.add('run', { runId }, { jobId: `run-${runId}` });
  }

  /**
   * Reconcile stuck `running` runs whose WorkflowRun persistence repeatedly
   * failed after the external action already succeeded (for example, all BullMQ
   * retries exhausted). Recovery is reconciliation-only: it never calls the
   * provider, so a successful action is never redispatched. Each step is moved
   * to `succeeded` only when its ActionExecution already records success; a
   * step whose ActionExecution is terminal-but-not-success (`failed`,
   * `outcome_unknown`) marks the run `blocked`; a pending/executing/missing
   * ActionExecution is left untouched (ambiguous, not safe to act on). All
   * writes are guarded by `status: 'running'` so a run no longer running is
   * never overwritten, and the staleness filter avoids interfering with an
   * in-flight execution by another worker. Idempotent and safe across workers.
   */
  async reconcileStuckRunningRuns() {
    const now = Date.now();
    const stuck = await this.runs.find({
      status: 'running',
      updatedAt: { $lt: new Date(now - STUCK_RUN_MS) },
    })
      .select('_id status definition steps updatedAt recoveryAttempts')
      .limit(MAX_RECOVERY_BATCH)
      .lean()
      .exec();

    await Promise.all(stuck.map((run) => this.reconcileRunningRun(run)));
  }

  private async reconcileRunningRun(run: {
    _id: Types.ObjectId;
    id?: string;
    status: string;
    workflowId: Types.ObjectId;
    definition: { id: string; app: string; operation: string }[];
    steps?: { stepId: string; status: string; output?: Record<string, unknown> }[];
    updatedAt?: Date;
    recoveryAttempts?: number;
  }) {
    const updates: Record<string, unknown> = {};
    let markBlocked = false;
    let allSucceeded = true;

    for (let index = 0; index < run.definition.length; index++) {
      const step = run.definition[index];
      const path = `steps.${index}`;
      const runStep = run.steps?.[index];

      // Already recorded as succeeded; recover output into scope if needed.
      if (runStep?.status === 'succeeded') continue;

      const execution = await this.actionExecutions.findOne({
        runId: run._id,
        stepId: step.id,
      }).lean().exec();

      if (!execution || execution.state === 'pending' || execution.state === 'executing') {
        // Ambiguous: provider may or may not have been called. Do not dispatch
        // and do not mark terminal; leave the run as-is for reconcile later.
        allSucceeded = false;
        break;
      }

      if (execution.state === 'succeeded') {
        updates[`${path}.status`] = 'succeeded';
        updates[`${path}.output`] = limitSize(execution.output ?? {}, MAX_OUTPUT_BYTES);
        updates[`${path}.finishedAt`] = new Date();
        continue;
      }

      // Terminal but not success: failed or outcome_unknown -> blocked.
      markBlocked = true;
      updates[`${path}.status`] = 'blocked';
      updates[`${path}.error`] = `Step "${step.id}" (${step.app}.${step.operation}) has a terminal non-success outcome; requires reconciliation`;
      updates[`${path}.finishedAt`] = new Date();
      allSucceeded = false;
      break;
    }

    if (markBlocked) {
      await this.runs.updateOne({ _id: run._id, status: 'running' }, {
        $set: { ...updates, status: 'blocked', finishedAt: new Date() },
      }).exec();
      return;
    }

    if (allSucceeded) {
      // Every step confirmed succeeded (from WorkflowRun or ActionExecution).
      // Mark the run succeeded even when no step updates are needed.
      await this.runs.updateOne({ _id: run._id, status: 'running' }, {
        $set: { ...updates, status: 'succeeded', finishedAt: new Date() },
        $unset: { error: '' },
      }).exec();
      await this.workflows.updateOne({ _id: run.workflowId }, { $set: { lastRunAt: new Date() } }).exec();
      return;
    }

    // Partial: some steps succeeded (from ActionExecution or WorkflowRun),
    // others have no terminal ActionExecution and cannot be resolved here.
  // Persist any step updates, then schedule a fresh recovery job so executeRun
  // can resume execution without redispatching succeeded actions.
    if (Object.keys(updates).length > 0) {
      await this.runs.updateOne({ _id: run._id, status: 'running' }, {
        $set: updates,
      }).exec();
    }

    await this.recoverRun(run);
  }

  /**
   * Atomically claims recovery scheduling for a stuck running run. Only one
   * worker can win because the filter requires the existing claim to be missing
   * or already expired, and the update sets both the expiry and a fresh owner
   * token in the same operation. Returns true if this worker owns the claim.
   */
  private async claimRecovery(runId: Types.ObjectId, owner: string, until: Date): Promise<boolean> {
    const result = await this.runs.findOneAndUpdate(
      {
        _id: runId,
        status: 'running',
        $or: [
          { recoveryClaim: { $exists: false } },
          { recoveryClaim: null },
          { 'recoveryClaim.until': { $lte: new Date() } },
          { 'recoveryClaim.until': { $not: { $type: 'date' } } },
        ],
      },
      { $set: { recoveryClaim: { owner, until } } },
      { returnDocument: 'after' },
    ).exec();
    return !!result;
  }

  /**
   * Schedule a durable recovery job for a stuck running run. Uses a fresh,
   * unique BullMQ job ID (distinguishable from ordinary execution jobs) and
   * tracks recovery attempts in MongoDB. Never dispatches a provider action
   * itself — the enqueued job enters executeRun, which safely resumes from
   * succeeded ActionExecution records without redispatching.
   */
  async recoverRun(run: { _id: Types.ObjectId; id?: string; status: string; recoveryAttempts?: number }): Promise<void> {
    if (run.status !== 'running') return;

    const owner = randomUUID();
    const until = new Date(Date.now() + RECOVERY_CLAIM_TTL_MS);

    const claimed = await this.claimRecovery(run._id, owner, until);
    if (!claimed) return; // Another worker owns recovery for this run.

    try {
      const attempts = (run.recoveryAttempts ?? 0) + 1;

      if (attempts > MAX_RECOVERY_ATTEMPTS) {
        // Exhausted: mark blocked with diagnostic reason, release claim.
        await this.runs.updateOne({ _id: run._id, status: 'running', 'recoveryClaim.owner': owner }, {
          $set: { status: 'blocked', error: `Recovery attempts exhausted (${attempts}); requires manual reconciliation`, finishedAt: new Date() },
          $unset: { recoveryClaim: '' },
        }).exec();
        return;
      }

      // Increment attempts and attach job id to the claim. The claim stays
      // until TTL expiry to prevent duplicate enqueues while the BullMQ job
      // is in flight.
      const jobId = `run-${run.id ?? run._id.toString()}-recover-${randomUUID()}`;
      await this.runs.updateOne({ _id: run._id, status: 'running', 'recoveryClaim.owner': owner }, {
        $set: { recoveryAttempts: attempts, 'recoveryClaim.jobId': jobId },
      }).exec();

      // Fresh, unique job ID: BullMQ treats this as a new executable job even
      // if an earlier deterministic run-${runId} job is still retained as failed.
      await this.runQueue.add('run', { runId: run._id.toString() }, { jobId });
    } catch (error) {
      // Release the claim so another worker can retry recovery scheduling.
      await this.runs.updateOne({ _id: run._id, 'recoveryClaim.owner': owner }, {
        $unset: { recoveryClaim: '' },
      }).exec();
      throw error;
    }
  }
}

function isDuplicateKey(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && (error as { code?: number }).code === 11000;
}

/** Reduces an action error to a safe code/message for persistence: no secrets,
 * tokens, headers, or raw provider payloads. */
function toSafeError(error: unknown): { message: string; code: string; retryable: boolean } {
  const message = errorMessage(error);
  if (error instanceof TransientIntegrationError) return { message, code: 'TRANSIENT_INTEGRATION_ERROR', retryable: true };
  if (error instanceof RateLimitError) return { message, code: 'RATE_LIMIT_ERROR', retryable: true };
  if (error instanceof PermanentIntegrationError) return { message, code: 'PERMANENT_INTEGRATION_ERROR', retryable: false };
  if (error instanceof AuthRequiredError) return { message, code: 'AUTH_REQUIRED_ERROR', retryable: false };
  return { message, code: 'UNKNOWN_ERROR', retryable: true };
}

/** Gmail supports after: searches, so enforce activation time even if initial seeding fails. */
function withActivationBoundary(step: StepRef, activationAt?: Date): StepRef {
  if (!activationAt || step.app !== 'gmail' || step.operation !== 'new_email') return step;
  // Gmail's `after:` boundary has whole-second precision. Rounding up avoids
  // treating messages in the activation second as new.
  const afterSeconds = Math.ceil(activationAt.getTime() / 1000);
  const input = step.input ?? {};
  const query = String(input.query ?? '').trim();
  return { ...step, input: { ...input, query: [query, `after:${afterSeconds}`].filter(Boolean).join(' ') } };
}
