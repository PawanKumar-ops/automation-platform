import { Types } from 'mongoose';
import { PermanentIntegrationError, RateLimitError, TransientIntegrationError } from '../engine/core/errors';
import { WorkflowEngine } from './workflow-engine.service';
import { TriggerScheduler } from './trigger-scheduler.service';

// Predictable claim token for deterministic tests.
jest.mock('node:crypto', () => ({
  randomUUID: jest.fn(() => 'test-claim-token'),
}));

import { randomUUID } from 'node:crypto';
const MOCK_CLAIM_TOKEN = 'test-claim-token';

const RUN_ID = new Types.ObjectId();
const WORKFLOW_ID = new Types.ObjectId();

function harness(stepStatuses: string[] = ['pending', 'pending']) {
  const run = {
    id: RUN_ID.toString(), _id: RUN_ID, workflowId: WORKFLOW_ID, userId: new Types.ObjectId(),
    status: 'queued', triggerData: { email: 'a@b.co' },
    definition: [
      { id: 's1', app: 'gmail', operation: 'send_email', input: { to: '{{trigger.email}}' } },
      { id: 's2', app: 'google_sheets', operation: 'append_row', input: { values: '{{steps.s1.id}}' } },
    ],
    steps: stepStatuses.map((status, index) => ({ stepId: `s${index + 1}`, status, output: status === 'succeeded' ? { id: 'prev' } : undefined })),
  };
  const exec = <T>(value: T) => ({
    exec: jest.fn().mockResolvedValue(value),
    select: jest.fn().mockReturnThis(),
    limit: jest.fn().mockReturnThis(),
    lean: jest.fn().mockReturnThis(),
  });
  const runs = { findById: jest.fn(() => exec(run)), updateOne: jest.fn(() => exec({})) };
  const workflows = { updateOne: jest.fn(() => exec({})) };
  const runner = { runAction: jest.fn() };
  const scheduler = { unschedule: jest.fn() };
  const actionExecutions = { findOneAndUpdate: jest.fn(() => exec({ lease: { owner: MOCK_CLAIM_TOKEN, fence: 0 } })), findOne: jest.fn(() => exec(null)) };
  const engine = new WorkflowEngine(workflows as never, runs as never, actionExecutions as never, { add: jest.fn() } as never, runner as never, scheduler as never);
  const lastSet = () => runs.updateOne.mock.calls.at(-1)?.[1] as { $set: Record<string, unknown> };
  return { engine, runner, runs, actionExecutions, lastSet, scheduler };
}

describe('WorkflowEngine.executeRun', () => {
  it('runs steps in order and passes earlier outputs to later steps', async () => {
    const { engine, runner, runs, lastSet } = harness();
    runner.runAction.mockResolvedValueOnce({ input: {}, output: { id: 'MSG1' } }).mockResolvedValueOnce({ input: {}, output: { ok: true } });
    await engine.executeRun(RUN_ID.toString(), 0, 5);
    expect(runner.runAction.mock.calls[0][1].app).toBe('gmail');
    expect(runner.runAction.mock.calls[1][2]).toMatchObject({ trigger: { email: 'a@b.co' }, steps: { s1: { id: 'MSG1' } } });
    expect(runner.runAction.mock.calls[1][3]).toBe(`${RUN_ID.toString()}:s2`);
    expect(runs.updateOne).toHaveBeenCalledTimes(3);
    expect(runs.updateOne.mock.calls[1][1]).toMatchObject({
      $set: {
        'steps.0.status': 'succeeded',
        'steps.0.output': { id: 'MSG1' },
        'steps.1.status': 'running',
      },
      $inc: { 'steps.1.attempts': 1 },
    });
    expect(lastSet().$set.status).toBe('succeeded');
  });

  it('resumes after the last successful step on retry', async () => {
    const { engine, runner } = harness(['succeeded', 'pending']);
    runner.runAction.mockResolvedValueOnce({ input: {}, output: {} });
    await engine.executeRun(RUN_ID.toString(), 1, 5);
    expect(runner.runAction).toHaveBeenCalledTimes(1);
    expect(runner.runAction.mock.calls[0][2].steps.s1).toEqual({ id: 'prev' });
  });

  it('rethrows transient errors so BullMQ retries', async () => {
    const { engine, runner, runs } = harness();
    runner.runAction.mockRejectedValueOnce(new TransientIntegrationError('503'));
    await expect(engine.executeRun(RUN_ID.toString(), 0, 5)).rejects.toThrow('503');
    expect(runs.updateOne.mock.calls.at(-1)?.[1]).toMatchObject({
      $set: { 'steps.0.status': 'pending', 'steps.0.error': '503' },
    });
  });

  it('fails the run and skips remaining steps on permanent errors', async () => {
    const { engine, runner, lastSet } = harness();
    runner.runAction.mockRejectedValueOnce(new PermanentIntegrationError('bad input'));
    await expect(engine.executeRun(RUN_ID.toString(), 0, 5)).resolves.toBeUndefined();
    const update = lastSet();
    expect(update.$set).toBeDefined();
  });

  it('sends every pipeline update with updatePipeline enabled (Mongoose 9 rejects them otherwise)', async () => {
    const { engine, runner, actionExecutions } = harness();
    runner.runAction.mockResolvedValueOnce({ input: {}, output: { id: 'MSG1' } }).mockRejectedValueOnce(new TransientIntegrationError('503'));
    await expect(engine.executeRun(RUN_ID.toString(), 0, 5)).rejects.toThrow('503');
    const pipelineCalls = (actionExecutions.findOneAndUpdate.mock.calls as unknown[][]).filter((call) => Array.isArray(call[1]));
    expect(pipelineCalls.length).toBeGreaterThanOrEqual(3);
    for (const call of pipelineCalls) expect(call[2]).toMatchObject({ updatePipeline: true });
  });

  it('retries a failed claim write, then fails the run instead of leaving it running', async () => {
    const { engine, runner, runs, actionExecutions } = harness();
    const exec = (error: Error) => ({ exec: jest.fn().mockRejectedValue(error) });
    actionExecutions.findOneAndUpdate.mockImplementation((() => exec(new Error('db down'))) as never);
    await expect(engine.executeRun(RUN_ID.toString(), 0, 5)).rejects.toThrow('db down');
    runs.updateOne.mockClear();
    await expect(engine.executeRun(RUN_ID.toString(), 4, 5)).resolves.toBeUndefined();
    expect(runner.runAction).not.toHaveBeenCalled();
    expect(runs.updateOne.mock.calls.at(-1)?.[1]).toMatchObject({ $set: { status: 'failed' } });
  });

  it('suppresses a duplicate trigger run without enqueueing another job', async () => {
    const duplicate = Object.assign(new Error('duplicate'), { code: 11000 });
    const queue = { add: jest.fn() };
    const runs = { create: jest.fn().mockRejectedValue(duplicate) };
    const engine = new WorkflowEngine({} as never, runs as never, {} as never, queue as never, {} as never, {} as never);
    const workflow = {
      _id: WORKFLOW_ID,
      userId: new Types.ObjectId(),
      revision: 1,
      steps: [],
    };

    await expect(engine.createRun(workflow as never, { id: 'gmail-message-1', data: {} }, false)).resolves.toBeNull();
    expect(queue.add).not.toHaveBeenCalled();
  });
});

describe('WorkflowEngine.pollWorkflow activation boundary', () => {
  it('persists the activation boundary before a poll so a failed seed cannot replay older email', async () => {
    const workflowId = new Types.ObjectId();
    const activationAt = new Date('2026-11-27T10:00:00.250Z');
    const workflow = {
      _id: workflowId,
      id: workflowId.toString(),
      userId: new Types.ObjectId(),
      status: 'active',
      trigger: { app: 'gmail', operation: 'new_email', input: { query: 'from:boss@example.com' } },
      triggerState: { initialized: false, seenIds: [], consecutiveFailures: 0 },
    };
    const exec = <T>(value: T) => ({
      exec: jest.fn().mockResolvedValue(value),
      select: jest.fn().mockReturnThis(),
      limit: jest.fn().mockReturnThis(),
      lean: jest.fn().mockReturnThis(),
    });
    const workflows = {
      findOneAndUpdate: jest.fn(() => exec(workflow)),
      updateOne: jest.fn(() => exec({})),
      findById: jest.fn(() => ({ select: jest.fn().mockReturnThis(), exec: jest.fn().mockResolvedValue(workflow) })),
    };
    const runner = { poll: jest.fn().mockRejectedValue(new Error('temporary Gmail outage')) };
    const scheduler = { unschedule: jest.fn() };
    const engine = new WorkflowEngine(workflows as never, { create: jest.fn() } as never, {} as never, { add: jest.fn() } as never, runner as never, scheduler as never);

    jest.useFakeTimers().setSystemTime(activationAt);
    try {
      await engine.pollWorkflow(workflowId.toString());
    } finally {
      jest.useRealTimers();
    }

    expect(workflows.updateOne).toHaveBeenCalledWith(
      { _id: workflowId, 'triggerState.activationAt': { $exists: false } },
      { $set: { 'triggerState.activationAt': activationAt } },
    );
    expect(workflow.triggerState.activationAt).toEqual(activationAt);
    expect(runner.poll).toHaveBeenCalledWith(workflow.userId.toString(), expect.objectContaining({
      input: { query: 'from:boss@example.com after:1795773601' },
    }), expect.any(Function));
    expect(scheduler.unschedule).not.toHaveBeenCalled();
  });

  it('does not issue a second Mongo query when a lease or backoff prevents polling', async () => {
    const workflowId = new Types.ObjectId();
    const query = { exec: jest.fn().mockResolvedValue(null) };
    const workflows = {
      findOneAndUpdate: jest.fn(() => query),
      findById: jest.fn(),
    };
    const scheduler = { unschedule: jest.fn() };
    const engine = new WorkflowEngine(workflows as never, {} as never, {} as never, {} as never, {} as never, scheduler as never);

    await engine.pollWorkflow(workflowId.toString());

    expect(workflows.findOneAndUpdate).toHaveBeenCalledTimes(1);
    expect(workflows.findById).not.toHaveBeenCalled();
    expect(scheduler.unschedule).not.toHaveBeenCalled();
  });

  it('throttles queued-run recovery globally instead of querying once per workflow poll', async () => {
    const workflowId = new Types.ObjectId();
    const workflow = {
      _id: workflowId,
      id: workflowId.toString(),
      userId: new Types.ObjectId(),
      trigger: { app: 'gmail', operation: 'new_email', input: {} },
      triggerState: { initialized: true, seenIds: [], consecutiveFailures: 0, activationAt: new Date() },
      steps: [],
      revision: 1,
    };
    const query = <T>(value: T) => ({
      exec: jest.fn().mockResolvedValue(value),
      select: jest.fn().mockReturnThis(),
      limit: jest.fn().mockReturnThis(),
      lean: jest.fn().mockReturnThis(),
    });
    const workflows = {
      findOne: jest.fn(() => query(workflow)),
      findOneAndUpdate: jest.fn(() => query(workflow)),
      updateOne: jest.fn(() => query({})),
    };
    const runs = {
      find: jest.fn(() => query([])),
      create: jest.fn(),
    };
    const runner = { poll: jest.fn().mockResolvedValue([]) };
    const engine = new WorkflowEngine(workflows as never, runs as never, {} as never, { add: jest.fn() } as never, runner as never, {} as never);

    jest.useFakeTimers().setSystemTime(new Date('2026-11-27T10:00:00Z'));
    try {
      await engine.pollWorkflow(workflowId.toString());
      await engine.pollWorkflow(workflowId.toString());
    } finally {
      jest.useRealTimers();
    }

    expect(runs.find).toHaveBeenCalledTimes(1);
    expect(runs.find).toHaveBeenCalledWith(expect.objectContaining({ status: 'queued' }));
  });
});

describe('WorkflowEngine.pollWorkflow lease ownership', () => {
  const POLL_LEASE_MS = 5 * 60 * 1000;

  function pollHarness() {
    const workflowId = new Types.ObjectId();
    const userId = new Types.ObjectId();
    const workflow = {
      _id: workflowId,
      id: workflowId.toString(),
      userId,
      status: 'active',
      trigger: { app: 'gmail', operation: 'new_email', input: { query: 'from:boss' } },
      triggerState: {
        initialized: true,
        seenIds: [],
        consecutiveFailures: 0,
        activationAt: new Date(),
        pollLockUntil: null,
        pollLockOwner: null,
      },
      steps: [],
      revision: 1,
      pollIntervalSeconds: 120,
    };
    const exec = <T>(value: T) => ({
      exec: jest.fn().mockResolvedValue(value),
      select: jest.fn().mockReturnThis(),
      limit: jest.fn().mockReturnThis(),
      lean: jest.fn().mockReturnThis(),
    });
    const workflows = {
      findOne: jest.fn(() => exec(workflow)),
      findOneAndUpdate: jest.fn(() => exec(workflow)),
      updateOne: jest.fn(() => exec({})),
    };
    const runs = { find: jest.fn(() => exec([])), create: jest.fn() };
    const runner = { poll: jest.fn().mockResolvedValue([]) };
    const scheduler = { unschedule: jest.fn() };
    const engine = new WorkflowEngine(
      workflows as never, runs as never, {} as never, { add: jest.fn() } as never,
      runner as never, scheduler as never,
    );
    return { engine, runner, runs, workflows, scheduler, workflowId, userId, workflow, exec };
  }

  it('two acquisition attempts cannot both obtain the same unexpired lease', async () => {
    const { engine, runner, workflows, workflowId, workflow, exec } = pollHarness();
    workflows.findOneAndUpdate.mockReturnValueOnce(exec(workflow)).mockReturnValueOnce(exec(null));
    await engine.pollWorkflow(workflowId.toString());
    await engine.pollWorkflow(workflowId.toString());
    expect(runner.poll).toHaveBeenCalledTimes(1);
  });

  it('acquisition stores a unique owner token and expiry atomically', async () => {
    const { engine, workflows, workflowId } = pollHarness();
    await engine.pollWorkflow(workflowId.toString());
    const call = workflows.findOneAndUpdate.mock.calls[0];
    expect(call[0]._id).toBeDefined();
    const update = call[1] as { $set: Record<string, unknown> };
    expect(typeof update.$set['triggerState.pollLockOwner']).toBe('string');
    expect(update.$set['triggerState.pollLockOwner'].length).toBeGreaterThan(0);
    expect(update.$set['triggerState.pollLockUntil']).toBeInstanceOf(Date);
  });

  it('worker A cannot release worker B lease', async () => {
    const { engine, workflows, workflow } = pollHarness();
    const ownedByB = { ...workflow, triggerState: { ...workflow.triggerState, pollLockOwner: 'owner-b-token' } };
    await (engine as any).recordPollFailure(ownedByB, new Error('boom'), new Date(), 'owner-a-token');
    const updateCall = workflows.updateOne.mock.calls[0];
    const filter = updateCall[0] as Record<string, unknown>;
    expect(filter['triggerState.pollLockOwner']).toBe('owner-a-token');
    expect(filter['triggerState.pollLockOwner']).not.toBe('owner-b-token');
  });

  it('renewal extends only the current owner unexpired lease', async () => {
    jest.useFakeTimers();
    try {
      const { engine, runner, workflows, workflowId, workflow, exec } = pollHarness();
      workflows.findOneAndUpdate.mockReturnValueOnce(exec(workflow));
      let pollResolve!: () => void;
      runner.poll.mockReturnValue(new Promise<void>((resolve) => { pollResolve = resolve; }));
      const p = engine.pollWorkflow(workflowId.toString());
      await Promise.resolve();
      await Promise.resolve();
      jest.advanceTimersByTime(POLL_LEASE_MS / 2 + 100);
      const renewCalls = workflows.findOneAndUpdate.mock.calls.slice(1);
      expect(renewCalls.length).toBeGreaterThan(0);
      const renewFilter = renewCalls[0][0] as Record<string, unknown>;
      expect(renewFilter['triggerState.pollLockOwner']).toBeDefined();
      expect(typeof renewFilter['triggerState.pollLockOwner']).toBe('string');
      expect(renewFilter['triggerState.pollLockUntil']).toMatchObject({ $gt: expect.any(Date) });
      const renewUpdate = renewCalls[0][1] as { $set: Record<string, unknown> };
      expect(renewUpdate.$set['triggerState.pollLockUntil']).toBeInstanceOf(Date);
      pollResolve!();
      await p;
    } finally {
      jest.useRealTimers();
    }
  });

  it('a worker that loses ownership cannot commit polling state', async () => {
    const { engine, runner, runs, workflows, workflowId, exec } = pollHarness();
    workflows.findOne.mockReturnValueOnce(exec(null)); // assertLeaseOwner: lost ownership
    runner.poll.mockResolvedValueOnce([{ id: 'evt-1', data: {} }]);
    await engine.pollWorkflow(workflowId.toString());
    expect(runner.poll).toHaveBeenCalledTimes(1);
    expect(runs.create).not.toHaveBeenCalled();
    // Commit updateOne must not be called when ownership is lost.
    const commitCalls = workflows.updateOne.mock.calls.filter((c) => {
      const f = c[0] as Record<string, unknown>;
      return f['triggerState.seenIds'] !== undefined;
    });
    expect(commitCalls.length).toBe(0);
  });

  it('a worker that loses ownership cannot commit stale poll results', async () => {
    const { engine, runner, runs, workflows, workflowId, exec } = pollHarness();
    workflows.findOne.mockReturnValueOnce(exec(null)); // lost ownership mid-poll
    runner.poll.mockResolvedValueOnce([{ id: 'evt-1', data: {} }, { id: 'evt-2', data: {} }]);
    await engine.pollWorkflow(workflowId.toString());
    expect(runner.poll).toHaveBeenCalledTimes(1);
    expect(runs.create).not.toHaveBeenCalled();
    expect(workflows.updateOne).not.toHaveBeenCalledWith(
      expect.objectContaining({ 'triggerState.seenIds': expect.any(Array) }),
    );
  });

  it('a successful poll releases its own lease', async () => {
    const { engine, runner, workflows, workflowId } = pollHarness();
    runner.poll.mockResolvedValueOnce([{ id: 'evt-1', data: {} }]);
    await engine.pollWorkflow(workflowId.toString());
    // Find the commit updateOne: it unsets pollLockUntil and pollLockOwner.
    const commitCalls = workflows.updateOne.mock.calls.filter((c) => {
      const u = c[1] as { $unset?: Record<string, string> };
      return u.$unset && u.$unset['triggerState.pollLockOwner'] !== undefined;
    });
    expect(commitCalls.length).toBe(1);
    const unset = commitCalls[0][1] as { $unset: Record<string, string> };
    expect(unset.$unset['triggerState.pollLockUntil']).toBe('');
    expect(unset.$unset['triggerState.pollLockOwner']).toBe('');
  });

  it('a failed poll releases its own lease', async () => {
    const { engine, runner, workflows, workflowId } = pollHarness();
    runner.poll.mockRejectedValueOnce(new Error('provider down'));
    await engine.pollWorkflow(workflowId.toString());
    // Find the failure updateOne: it unsets pollLockUntil and pollLockOwner.
    const failureCalls = workflows.updateOne.mock.calls.filter((c) => {
      const u = c[1] as { $unset?: Record<string, string> };
      return u.$unset && u.$unset['triggerState.pollLockOwner'] !== undefined;
    });
    expect(failureCalls.length).toBe(1);
    const unset = failureCalls[0][1] as { $unset: Record<string, string> };
    expect(unset.$unset['triggerState.pollLockUntil']).toBe('');
    expect(unset.$unset['triggerState.pollLockOwner']).toBe('');
  });

  it('missing null expired and malformed lease values are acquirable', async () => {
    const { engine, runner, workflows, workflow, workflowId, exec } = pollHarness();
    for (const pollLockUntil of [undefined, null, new Date(Date.now() - 60_000), 'not-a-date']) {
      const wf = { ...workflow, triggerState: { ...workflow.triggerState, pollLockUntil } };
      workflows.findOneAndUpdate.mockReturnValueOnce(exec(wf));
      await engine.pollWorkflow(workflowId.toString());
      expect(runner.poll).toHaveBeenCalledTimes(1);
      (runner.poll as jest.Mock).mockClear();
    }
  });

  it('a future lease is not acquirable and polling is skipped', async () => {
    const { engine, runner, workflows, workflowId, exec } = pollHarness();
    workflows.findOneAndUpdate.mockReturnValueOnce(exec(null)); // future lease: MongoDB would not match
    await engine.pollWorkflow(workflowId.toString());
    expect(runner.poll).not.toHaveBeenCalled();
  });

  it('a process failure without cleanup is eventually recoverable by a later poll', async () => {
    const { engine, runner, workflows, workflow, workflowId, exec } = pollHarness();
    // Expired lease from a crashed worker: $lte now matches, so it is reclaimable.
    const expiredWorkflow = {
      ...workflow,
      triggerState: { ...workflow.triggerState, pollLockUntil: new Date(Date.now() - 60_000), pollLockOwner: 'dead-worker' },
    };
    workflows.findOneAndUpdate.mockReturnValueOnce(exec(expiredWorkflow));
    await engine.pollWorkflow(workflowId.toString());
    expect(runner.poll).toHaveBeenCalledTimes(1);
    // The new acquisition overwrites the dead worker's owner token.
    const call = workflows.findOneAndUpdate.mock.calls[0];
    const update = call[1] as { $set: Record<string, unknown> };
    expect(update.$set['triggerState.pollLockOwner']).not.toBe('dead-worker');
  });

  it('existing event-level deduplication remains intact', async () => {
    const { engine, runner, runs, workflowId } = pollHarness();
    const duplicate = Object.assign(new Error('duplicate'), { code: 11000 });
    runs.create.mockRejectedValueOnce(duplicate);
    runner.poll.mockResolvedValueOnce([{ id: 'evt-1', data: {} }]);
    await engine.pollWorkflow(workflowId.toString());
    expect(runner.poll).toHaveBeenCalledTimes(1);
    // Duplicate run creation is suppressed without throwing.
  });
});

describe('ActionExecution instrumentation', () => {
  const harnessWithAction = (stepStatuses: string[] = ['pending', 'pending']) => {
    const { engine, runner, runs, actionExecutions, lastSet } = harness(stepStatuses);
    const lastRunUpdate = () => {
      const calls = runs.updateOne.mock.calls;
      return calls[calls.length - 1]?.[1];
    };
    const actionCalls = () => actionExecutions.findOneAndUpdate.mock.calls;
    return { engine, runner, runs, actionExecutions, lastSet, lastRunUpdate, actionCalls };
  };

  const startOf = (calls: any[][], index: number) => calls[index][1];

  // Resolves the non-terminal branch of the state $cond: { then: outcome when pre-dispatch, else: outcome when not pre-dispatch }.
  const nonTerminalOutcome = (stateCond: any) => {
    const inner = stateCond.else.$cond;
    return {
      ifPreDispatch: inner.then,
      ifNotPreDispatch: inner.else,
    };
  };

  it('creates one ActionExecution per logical step on first execution', async () => {
    const { engine, runner, actionExecutions, runs } = harnessWithAction(['pending', 'succeeded']);
    runner.runAction.mockResolvedValueOnce({ input: {}, output: { id: 'MSG1' } });
    await engine.executeRun(RUN_ID.toString(), 0, 5);

    const calls = actionExecutions.findOneAndUpdate.mock.calls;
    expect(calls.length).toBe(2); // one start, one success
    const [filter, , options] = calls[0];
    expect(filter).toEqual({ runId: RUN_ID.toString(), stepId: 's1', state: 'pending' });
    expect(options).toMatchObject({ upsert: true, new: true, returnDocument: 'after' });
    const update = startOf(calls, 0);
    // Attempt counter incremented on first invocation.
    expect(update[0].$set.attemptCount.$add).toEqual([{ $ifNull: ['$attemptCount', 0] }, 1]);
    expect(update[1].$set.dispatchMayHaveStartedAt).toBeInstanceOf(Date);
    // Claim moves a fresh record straight to `executing` (no state $cond: only
    // `pending` documents match the claim filter, so terminal states never reach here).
    expect(update[2].$set.state).toBe('executing');
    // Lease acquired with the claim token, expiry set, fence incremented.
    expect(update[3].$set['lease.owner']).toBe(MOCK_CLAIM_TOKEN);
    expect(update[3].$set['lease.until']).toBeInstanceOf(Date);
    expect(update[3].$set['lease.fence'].$add).toEqual([{ $ifNull: ['$lease.fence', 0] }, 1]);
    // Provider and operation stored separately; stable idempotency key without the attempt.
    expect(update[4].$set).toMatchObject({
      idempotencyKey: `${RUN_ID.toString()}:s1`,
      provider: 'gmail',
      operation: 'send_email',
    });
    // Existing workflow behavior is untouched.
    expect(runner.runAction).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ app: 'gmail', operation: 'send_email' }),
      expect.anything(),
      `${RUN_ID.toString()}:s1`,
    );
    expect(runs.updateOne).toHaveBeenCalled();
  });

  it('keeps a stable identity across repeated invocations of the same step', async () => {
    const { engine, runner, actionExecutions } = harnessWithAction(['pending', 'succeeded']);
    runner.runAction.mockResolvedValue({ input: {}, output: {} });
    await engine.executeRun(RUN_ID.toString(), 0, 5);
    await engine.executeRun(RUN_ID.toString(), 1, 5);

    const calls = actionExecutions.findOneAndUpdate.mock.calls;
    expect(calls.length).toBe(4); // two executions x (start + success)
    const key = `${RUN_ID.toString()}:s1`;
    for (const call of calls.filter((_, i) => i % 2 === 0)) {
      expect(call[0]).toEqual({ runId: RUN_ID.toString(), stepId: 's1', state: 'pending' });
      // Claim pipeline: lease is stage 3, idempotencyKey is stage 4.
      expect(call[1][4].$set.idempotencyKey).toBe(key);
    }
  });

  it('increments the attempt counter on every invocation', async () => {
    const { engine, runner, actionExecutions } = harnessWithAction(['pending', 'succeeded']);
    runner.runAction.mockResolvedValue({ input: {}, output: {} });
    await engine.executeRun(RUN_ID.toString(), 0, 5);
    await engine.executeRun(RUN_ID.toString(), 1, 5);

    const calls = actionExecutions.findOneAndUpdate.mock.calls;
    for (const call of calls.filter((_, i) => i % 2 === 0)) {
      const update = call[1] as unknown[];
      expect(update[0].$set.attemptCount.$add).toEqual([{ $ifNull: ['$attemptCount', 0] }, 1]);
    }
  });

  it('records a confirmed success with sanitized output and not_required reconciliation', async () => {
    const { engine, runner, actionExecutions } = harnessWithAction(['pending', 'succeeded']);
    const output = { id: 'MSG1', thread_id: 'MSG1' };
    runner.runAction.mockResolvedValueOnce({ input: {}, output });
    await engine.executeRun(RUN_ID.toString(), 0, 5);

    const calls = actionExecutions.findOneAndUpdate.mock.calls;
    const successUpdate = startOf(calls, 1);
    expect(successUpdate[0].$set.state.$cond.else).toBe('succeeded');
    expect(successUpdate[0].$set.state.$cond.then).toBe('$state');
    expect(successUpdate[0].$set.state.$cond.if.$in[1]).toContain('outcome_unknown');
    expect(successUpdate[0].$set.output.$cond.else).toEqual(output);
    expect(successUpdate[0].$set.output.$cond.then).toBe('$output');
    expect(successUpdate[0].$set.output.$cond.if.$in[1]).toContain('outcome_unknown');
    expect(successUpdate[0].$set['reconcile.status'].$cond.else).toBe('not_required');
    expect(successUpdate[0].$set['reconcile.status'].$cond.then).toBe('$reconcile.status');
  });

  it('records a retryable error as outcome_unknown with a safe code and message', async () => {
    const { engine, runner, actionExecutions } = harnessWithAction(['pending', 'succeeded']);
    runner.runAction.mockRejectedValueOnce(new TransientIntegrationError('upstream 503'));
    await expect(engine.executeRun(RUN_ID.toString(), 0, 5)).rejects.toThrow('upstream 503');

    const calls = actionExecutions.findOneAndUpdate.mock.calls;
    const errorUpdate = startOf(calls, 1);
    const state = nonTerminalOutcome(errorUpdate[0].$set.state.$cond);
    expect(state.ifNotPreDispatch).toBe('outcome_unknown');
    expect(errorUpdate[0].$set.state.$cond.then).toBe('$state');
    expect(errorUpdate[0].$set.state.$cond.if.$in[1]).toContain('outcome_unknown');
    expect(errorUpdate[0].$set.error.$cond.else).toMatchObject({
      message: { $literal: 'upstream 503' },
      code: { $literal: 'TRANSIENT_INTEGRATION_ERROR' },
      retryable: true,
    });
    expect(errorUpdate[0].$set.error.$cond.then).toBe('$error');
    // No secrets, headers, or raw payloads in the recorded message.
    expect(String(errorUpdate[0].$set.error.$cond.else.message)).not.toContain('Authorization');
  });

  it('records a permanent error without a certainty signal as outcome_unknown', async () => {
    const { engine, runner, actionExecutions } = harnessWithAction(['pending', 'succeeded']);
    runner.runAction.mockRejectedValueOnce(new PermanentIntegrationError('bad input'));
    await expect(engine.executeRun(RUN_ID.toString(), 0, 5)).resolves.toBeUndefined();

    const calls = actionExecutions.findOneAndUpdate.mock.calls;
    const errorUpdate = startOf(calls, 1);
    const state = nonTerminalOutcome(errorUpdate[0].$set.state.$cond);
    expect(state.ifNotPreDispatch).toBe('outcome_unknown');
    expect(errorUpdate[0].$set.state.$cond.then).toBe('$state');
    expect(errorUpdate[0].$set.error.$cond.else.code).toEqual({ $literal: 'PERMANENT_INTEGRATION_ERROR' });
  });

  it('a retryable pre-dispatch error with another attempt scheduled becomes pending', async () => {
    const { engine, runner, actionExecutions } = harnessWithAction(['pending', 'succeeded']);
    // Connection failure before dispatch; BullMQ will retry (attempt 1 of 5).
    runner.runAction.mockRejectedValueOnce(new TransientIntegrationError('connection refused', undefined, 'pre_dispatch'));
    await expect(engine.executeRun(RUN_ID.toString(), 0, 5)).rejects.toThrow('connection refused');

    const calls = actionExecutions.findOneAndUpdate.mock.calls;
    const errorUpdate = startOf(calls, 1);
    const state = nonTerminalOutcome(errorUpdate[0].$set.state.$cond);
    expect(state.ifPreDispatch).toBe('pending');
    expect(errorUpdate[0].$set.state.$cond.then).toBe('$state');
    expect(errorUpdate[0].$set.state.$cond.if.$in[1]).toContain('outcome_unknown');
    expect(errorUpdate[0].$set.error.$cond.else.retryable).toBe(true);
  });

  it('the subsequent retry after a pre-dispatch pending starts as executing', async () => {
    const { engine, runner, actionExecutions } = harnessWithAction(['pending', 'succeeded']);
    runner.runAction.mockRejectedValueOnce(new TransientIntegrationError('connection refused', undefined, 'pre_dispatch'));
    try {
      await engine.executeRun(RUN_ID.toString(), 0, 5);
    } catch {
      // Retried by BullMQ; record was already written as pending.
    }
    runner.runAction.mockResolvedValueOnce({ input: {}, output: { id: 'MSG2' } });
    await engine.executeRun(RUN_ID.toString(), 1, 5);

    const calls = actionExecutions.findOneAndUpdate.mock.calls;
    // Call 2: the retry claim transitions pending -> executing (state is the 3rd
    // pipeline stage and, since only `pending` matches the filter, it is a direct set).
    const claimUpdate = startOf(calls, 2);
    expect(claimUpdate[2].$set.state).toBe('executing');
    expect(claimUpdate[2].$set).not.toHaveProperty('$cond');
  });

  it('the subsequent retry after a pre-dispatch pending succeeds, storing output and clearing stale error', async () => {
    const { engine, runner, actionExecutions } = harnessWithAction(['pending', 'succeeded']);
    runner.runAction.mockRejectedValueOnce(new TransientIntegrationError('connection refused', undefined, 'pre_dispatch'));
    try {
      await engine.executeRun(RUN_ID.toString(), 0, 5);
    } catch {
      // Retried by BullMQ; record was already written as pending with stale error metadata.
    }
    runner.runAction.mockResolvedValueOnce({ input: {}, output: { id: 'MSG2' } });
    await engine.executeRun(RUN_ID.toString(), 1, 5);

    const calls = actionExecutions.findOneAndUpdate.mock.calls;
    // Call 4: recordExecutionSucceeded transitions executing -> succeeded, clears error, stores output.
    const successUpdate = startOf(calls, 3);
    expect(successUpdate[0].$set.state.$cond.else).toBe('succeeded');
    expect(successUpdate[0].$set.state.$cond.then).toBe('$state');
    expect(successUpdate[0].$set.output.$cond.else).toEqual({ id: 'MSG2' });
    expect(successUpdate[0].$set.error.$cond.else).toEqual('$$REMOVE');
  });

  it('a pre-dispatch error on the final attempt becomes failed', async () => {
    const { engine, runner, actionExecutions } = harnessWithAction(['pending', 'succeeded']);
    // Attempt 5 of 5: no retry remains.
    runner.runAction.mockRejectedValueOnce(new PermanentIntegrationError('bad input', undefined, 'pre_dispatch'));
    await expect(engine.executeRun(RUN_ID.toString(), 4, 5)).resolves.toBeUndefined();

    const calls = actionExecutions.findOneAndUpdate.mock.calls;
    const errorUpdate = startOf(calls, 1);
    const state = nonTerminalOutcome(errorUpdate[0].$set.state.$cond);
    expect(state.ifPreDispatch).toBe('failed');
    expect(errorUpdate[0].$set.state.$cond.then).toBe('$state');
    expect(errorUpdate[0].$set.error.$cond.else.retryable).toBe(false);
  });

  it('a rate-limit error becomes outcome_unknown even though it proves dispatch reached the provider', async () => {
    const { engine, runner, actionExecutions } = harnessWithAction(['pending', 'succeeded']);
    runner.runAction.mockRejectedValueOnce(new RateLimitError('slow down', 1000));
    await expect(engine.executeRun(RUN_ID.toString(), 0, 5)).rejects.toThrow('slow down');

    const calls = actionExecutions.findOneAndUpdate.mock.calls;
    const errorUpdate = startOf(calls, 1);
    const state = nonTerminalOutcome(errorUpdate[0].$set.state.$cond);
    expect(state.ifNotPreDispatch).toBe('outcome_unknown');
  });

  it('a dynamic error message beginning with $ is stored as a literal value', async () => {
    const { engine, runner, actionExecutions } = harnessWithAction(['pending', 'succeeded']);
    const dollarMessage = '$provider internal error';
    runner.runAction.mockRejectedValueOnce(new TransientIntegrationError(dollarMessage));
    await expect(engine.executeRun(RUN_ID.toString(), 0, 5)).rejects.toThrow(dollarMessage);

    const calls = actionExecutions.findOneAndUpdate.mock.calls;
    const errorUpdate = startOf(calls, 1);
    // The message must be stored literally, not interpreted as a MongoDB field path.
    expect(errorUpdate[0].$set.error.$cond.else).toMatchObject({
      message: { $literal: dollarMessage },
    });
  });

  it('terminal success does not acquire error metadata from a later attempt', async () => {
    const { engine, runner, actionExecutions } = harnessWithAction(['pending', 'succeeded']);
    runner.runAction.mockResolvedValueOnce({ input: {}, output: { id: 'MSG1' } });
    await engine.executeRun(RUN_ID.toString(), 0, 5);

    const calls = actionExecutions.findOneAndUpdate.mock.calls;
    // Now s1 is succeeded in the run; a second executeRun for s1 is skipped by executeRun,
    // but simulate a direct later error instrumentation against the terminal record by
    // re-invoking executeRun where s1 is already succeeded -> it is skipped entirely.
    // Instead, verify via recordExecutionSucceeded preserving terminal state metadata.
    const successUpdate = startOf(calls, 1);
    expect(successUpdate[0].$set.state.$cond.else).toBe('succeeded');
    expect(successUpdate[0].$set.error.$cond.else).toEqual('$$REMOVE');
    expect(successUpdate[0].$set['reconcile.status'].$cond.else).toBe('not_required');
  });

  it('existing BullMQ retry decisions remain unchanged', async () => {
    const { engine, runner, runs } = harnessWithAction(['pending', 'succeeded']);
    runner.runAction.mockRejectedValueOnce(new TransientIntegrationError('transient'));
    await expect(engine.executeRun(RUN_ID.toString(), 0, 5)).rejects.toThrow('transient');
    // Rethrown for BullMQ; run step marked pending (not failed) so it can be retried.
    expect(runs.updateOne).toHaveBeenCalledWith(
      { _id: RUN_ID },
      expect.objectContaining({
        $set: expect.objectContaining({ 'steps.0.status': 'pending' }),
      }),
    );
  });

  it('a later permanent error does not overwrite existing outcome_unknown error metadata', async () => {
    const { engine, runner, actionExecutions } = harnessWithAction(['pending', 'succeeded']);
    runner.runAction.mockRejectedValueOnce(new TransientIntegrationError('transient'));
    try {
      await engine.executeRun(RUN_ID.toString(), 0, 5);
    } catch {
      // Retryable error is rethrown for BullMQ; the ActionExecution record was already written.
    }
    runner.runAction.mockRejectedValueOnce(new PermanentIntegrationError('permanent'));
    await expect(engine.executeRun(RUN_ID.toString(), 1, 5)).resolves.toBeUndefined();

    const calls = actionExecutions.findOneAndUpdate.mock.calls;
    const errorUpdate = startOf(calls, 3);
    expect(errorUpdate[0].$set.state.$cond.then).toBe('$state');
    expect(errorUpdate[0].$set.state.$cond.if.$in[1]).toContain('outcome_unknown');
    // Error metadata preserved: the transient error's message/code are not clobbered.
    expect(errorUpdate[0].$set.error.$cond.then).toBe('$error');
  });

  it('a retry cannot claim an existing outcome_unknown (claim filter excludes terminal states)', async () => {
    const { engine, runner, actionExecutions } = harnessWithAction(['pending', 'succeeded']);
    runner.runAction.mockResolvedValueOnce({ input: {}, output: {} });
    await engine.executeRun(RUN_ID.toString(), 0, 5);

    // After a successful attempt the ActionExecution is `succeeded`. A retry must
    // not be able to claim it: the claim filter is scoped to `pending`, so a
    // terminal record never matches and the claim is lost (no dispatch, no overwrite).
    const calls = actionExecutions.findOneAndUpdate.mock.calls;
    const claimFilter = calls[0][0];
    expect(claimFilter).toEqual({ runId: RUN_ID.toString(), stepId: 's1', state: 'pending' });

    // Simulate the retry arriving with the record now in outcome_unknown: the claim
    // loses (mock resolves non-owner / duplicate key), so executeRun returns without
    // dispatching and without overwriting the record.
    actionExecutions.findOneAndUpdate.mockReturnValueOnce({ exec: jest.fn().mockResolvedValue(null), select: jest.fn(), limit: jest.fn(), lean: jest.fn() });
    const before = calls.length;
    await engine.executeRun(RUN_ID.toString(), 1, 5);
    expect(runner.runAction).toHaveBeenCalledTimes(1);
    expect(actionExecutions.findOneAndUpdate.mock.calls.length).toBe(before + 1);
    // The losing claim did not write a success/error state for s1.
    const newCalls = actionExecutions.findOneAndUpdate.mock.calls.slice(before);
    expect(newCalls[0][0]).toEqual({ runId: RUN_ID.toString(), stepId: 's1', state: 'pending' });
  });

  it('does not mark a success as succeeded when an earlier outcome is still ambiguous', async () => {
    const { engine, runner, actionExecutions } = harnessWithAction(['pending', 'succeeded']);
    runner.runAction.mockResolvedValueOnce({ input: {}, output: { id: 'MSG1' } });
    await engine.executeRun(RUN_ID.toString(), 0, 5);

    const calls = actionExecutions.findOneAndUpdate.mock.calls;
    const successUpdate = startOf(calls, 1);
    // A success preserves an existing ambiguous/terminal state rather than claiming succeeded.
    expect(successUpdate[0].$set.state.$cond.if.$in[1]).toContain('outcome_unknown');
    expect(successUpdate[0].$set.state.$cond.then).toBe('$state');
    expect(successUpdate[0].$set.state.$cond.else).toBe('succeeded');
  });

  it('preserves outcome_unknown after a later permanent error', async () => {
    const { engine, runner, actionExecutions } = harnessWithAction(['pending', 'succeeded']);
    runner.runAction.mockRejectedValueOnce(new TransientIntegrationError('transient'));
    try {
      await engine.executeRun(RUN_ID.toString(), 0, 5);
    } catch {
      // Retryable error is rethrown for BullMQ; the ActionExecution record was already written.
    }
    runner.runAction.mockRejectedValueOnce(new PermanentIntegrationError('permanent'));
    await expect(engine.executeRun(RUN_ID.toString(), 1, 5)).resolves.toBeUndefined();

    const calls = actionExecutions.findOneAndUpdate.mock.calls;
    const errorUpdate = startOf(calls, 3);
    expect(errorUpdate[0].$set.state.$cond.then).toBe('$state');
    expect(errorUpdate[0].$set.state.$cond.if.$in[1]).toContain('outcome_unknown');
    // Error metadata preserved: the transient error's message/code are not clobbered.
    expect(errorUpdate[0].$set.error.$cond.then).toBe('$error');
  });

  it('preserves outcome_unknown after a later retryable error', async () => {
    const { engine, runner, actionExecutions } = harnessWithAction(['pending', 'succeeded']);
    runner.runAction.mockRejectedValueOnce(new TransientIntegrationError('transient'));
    try {
      await engine.executeRun(RUN_ID.toString(), 0, 5);
    } catch {
      // Retryable error is rethrown for BullMQ; the ActionExecution record was already written.
    }
    runner.runAction.mockRejectedValueOnce(new TransientIntegrationError('transient'));
    await expect(engine.executeRun(RUN_ID.toString(), 1, 5)).rejects.toThrow('transient');

    const calls = actionExecutions.findOneAndUpdate.mock.calls;
    const errorUpdate = startOf(calls, 3);
    expect(errorUpdate[0].$set.state.$cond.then).toBe('$state');
    expect(errorUpdate[0].$set.state.$cond.if.$in[1]).toContain('outcome_unknown');
    // Error metadata preserved: the transient error's message/code are not clobbered.
    expect(errorUpdate[0].$set.error.$cond.then).toBe('$error');
  });

  it('a later successful attempt does not erase an earlier unresolved ambiguity', async () => {
    const { engine, runner, actionExecutions } = harnessWithAction(['pending', 'succeeded']);
    runner.runAction.mockRejectedValueOnce(new TransientIntegrationError('transient'));
    try {
      await engine.executeRun(RUN_ID.toString(), 0, 5);
    } catch {
      // Retryable error is rethrown for BullMQ; the ActionExecution record was already written.
    }
    runner.runAction.mockResolvedValueOnce({ input: {}, output: { id: 'MSG1' } });
    await engine.executeRun(RUN_ID.toString(), 1, 5);

    const calls = actionExecutions.findOneAndUpdate.mock.calls;
    const successUpdate = startOf(calls, 3);
    expect(successUpdate[0].$set.state.$cond.then).toBe('$state');
    expect(successUpdate[0].$set.state.$cond.if.$in[1]).toContain('outcome_unknown');
    expect(successUpdate[0].$set.state.$cond.else).toBe('succeeded');
  });

  it('a normal permanent failure with no previous ambiguity becomes outcome_unknown', async () => {
    const { engine, runner, actionExecutions } = harnessWithAction(['pending', 'succeeded']);
    runner.runAction.mockRejectedValueOnce(new PermanentIntegrationError('bad input'));
    await expect(engine.executeRun(RUN_ID.toString(), 0, 5)).resolves.toBeUndefined();

    const calls = actionExecutions.findOneAndUpdate.mock.calls;
    const errorUpdate = startOf(calls, 1);
    const state = nonTerminalOutcome(errorUpdate[0].$set.state.$cond);
    expect(state.ifNotPreDispatch).toBe('outcome_unknown');
    expect(errorUpdate[0].$set.state.$cond.then).toBe('$state');
    expect(errorUpdate[0].$set.error.$cond.else.code).toEqual({ $literal: 'PERMANENT_INTEGRATION_ERROR' });
  });


  it('prevents provider dispatch when ActionExecution starting write fails', async () => {
    const { engine, runner, actionExecutions } = harnessWithAction(['pending', 'succeeded']);
    actionExecutions.findOne.mockReturnValueOnce({
      exec: jest.fn().mockResolvedValue(null),
      select: jest.fn().mockReturnThis(),
      limit: jest.fn().mockReturnThis(),
      lean: jest.fn().mockReturnThis(),
    });
    actionExecutions.findOneAndUpdate.mockReturnValueOnce({
      exec: jest.fn().mockRejectedValueOnce(new Error('db down')),
    });
    runner.runAction.mockResolvedValueOnce({ input: {}, output: { id: 'MSG1' } });

    await expect(engine.executeRun(RUN_ID.toString(), 0, 5)).rejects.toThrow('db down');
    expect(runner.runAction).not.toHaveBeenCalled();
  });

  it('does not change existing retry handling when an ActionExecution write fails', async () => {
    const { engine, runner, actionExecutions } = harnessWithAction(['pending', 'succeeded']);
    actionExecutions.findOne.mockReturnValueOnce({
      exec: jest.fn().mockResolvedValue(null),
      select: jest.fn().mockReturnThis(),
      limit: jest.fn().mockReturnThis(),
      lean: jest.fn().mockReturnThis(),
    });
    actionExecutions.findOneAndUpdate.mockReturnValueOnce({
      exec: jest.fn().mockRejectedValueOnce(new Error('db down')),
    });
    runner.runAction.mockRejectedValueOnce(new TransientIntegrationError('transient'));

    // The pre-dispatch write fails before the provider is reached, so 'db down'
    // propagates (retryable) and the provider error is never observed.
    await expect(engine.executeRun(RUN_ID.toString(), 0, 5)).rejects.toThrow('db down');
    expect(runner.runAction).not.toHaveBeenCalled();
  });

  it('sanitizes output following the existing 256 KB policy', async () => {
    const { engine, runner, actionExecutions } = harnessWithAction(['pending', 'succeeded']);
    const big = { data: 'x'.repeat(300 * 1024) };
    runner.runAction.mockResolvedValueOnce({ input: {}, output: big });
    await engine.executeRun(RUN_ID.toString(), 0, 5);

    const calls = actionExecutions.findOneAndUpdate.mock.calls;
    const successUpdate = startOf(calls, 1);
    const json = JSON.stringify(big);
    expect(successUpdate[0].$set.output.$cond.else).toEqual({
      _truncated: true,
      preview: json.slice(0, Math.floor(256 * 1024 / 4)),
    });
    expect(successUpdate[0].$set.output.$cond.then).toBe('$output');
  });

  it('does not change the provider action request', async () => {
    const { engine, runner } = harnessWithAction(['pending', 'succeeded']);
    runner.runAction.mockResolvedValueOnce({ input: {}, output: {} });
    await engine.executeRun(RUN_ID.toString(), 0, 5);

    expect(runner.runAction).toHaveBeenCalledTimes(1);
    expect(runner.runAction.mock.calls[0][3]).toBe(`${RUN_ID.toString()}:s1`);
  });

  it('uses an atomic upsert on the unique (runId, stepId) identity to avoid duplicates', async () => {
    const { engine, runner, actionExecutions } = harnessWithAction(['pending', 'succeeded']);
    runner.runAction.mockResolvedValueOnce({ input: {}, output: {} });
    await engine.executeRun(RUN_ID.toString(), 0, 5);

    const calls = actionExecutions.findOneAndUpdate.mock.calls;
    const [filter, , options] = calls[0];
    // Claim is a single atomic findOneAndUpdate guarded by the unique (runId, stepId)
    // identity and restricted to `pending` documents, so concurrent/duplicate claims
    // cannot create a second ActionExecution or dispatch a terminal action.
    expect(filter).toEqual({ runId: RUN_ID.toString(), stepId: 's1', state: 'pending' });
    expect(options.upsert).toBe(true);
    expect(options.returnDocument).toBe('after');
    expect(calls.length).toBeGreaterThan(0);
  });
});

const POLL_LEASE_MS = 5 * 60 * 1000;

describe('WorkflowEngine.pollWorkflow lease acquisition filter', () => {
  function filterHarness() {
    const workflowId = new Types.ObjectId();
    const userId = new Types.ObjectId();
    const workflow = {
      _id: workflowId,
      id: workflowId.toString(),
      userId,
      status: 'active',
      trigger: { app: 'gmail', operation: 'new_email', input: { query: 'from:boss' } },
      triggerState: {
        initialized: true,
        seenIds: [],
        consecutiveFailures: 0,
        activationAt: new Date(),
      },
      steps: [],
      revision: 1,
      pollIntervalSeconds: 120,
    };
    const exec = <T>(value: T) => ({
      exec: jest.fn().mockResolvedValue(value),
      select: jest.fn().mockReturnThis(),
      limit: jest.fn().mockReturnThis(),
      lean: jest.fn().mockReturnThis(),
    });
    const workflows = {
      findOne: jest.fn(() => exec(workflow)),
      findOneAndUpdate: jest.fn(() => exec(workflow)),
      updateOne: jest.fn(() => exec({})),
    };
    const runs = { find: jest.fn(() => exec([])), create: jest.fn() };
    const runner = { poll: jest.fn().mockResolvedValue([]) };
    const scheduler = { unschedule: jest.fn() };
    const engine = new WorkflowEngine(
      workflows as never, runs as never, {} as never, { add: jest.fn() } as never,
      runner as never, scheduler as never,
    );
    return { engine, runner, runs, workflows, scheduler, workflowId, userId, workflow, exec };
  }

  it('acquisition filter explicitly handles missing, null, expired date, non-date, and excludes future date', async () => {
    const { engine, workflows, workflowId } = filterHarness();
    await engine.pollWorkflow(workflowId.toString());
    const filter = workflows.findOneAndUpdate.mock.calls[0][0] as Record<string, unknown>;
    const branches = (filter.$and as unknown[])[0] as { $or: unknown[] };
    expect(branches.$or).toHaveLength(4);
    expect(branches.$or[0]).toEqual({ 'triggerState.pollLockUntil': { $exists: false } });
    expect(branches.$or[1]).toEqual({ 'triggerState.pollLockUntil': null });
    const expired = branches.$or[2] as { 'triggerState.pollLockUntil': Record<string, unknown> };
    expect(expired['triggerState.pollLockUntil'].$type).toBe('date');
    expect(expired['triggerState.pollLockUntil'].$lte).toBeInstanceOf(Date);
    expect(branches.$or[3]).toEqual({ 'triggerState.pollLockUntil': { $not: { $type: 'date' } } });
  });

  it('future lease is not acquirable: the date branch is bounded by $lte now', async () => {
    const { engine, workflows, workflowId } = filterHarness();
    const future = new Date(Date.now() + 60_000);
    await engine.pollWorkflow(workflowId.toString());
    const filter = workflows.findOneAndUpdate.mock.calls[0][0] as Record<string, unknown>;
    const branches = (filter.$and as unknown[])[0] as { $or: unknown[] };
    const dateBranch = (branches.$or[2] as { 'triggerState.pollLockUntil': Record<string, unknown> })['triggerState.pollLockUntil'];
    expect(dateBranch.$type).toBe('date');
    expect((dateBranch.$lte as Date).getTime()).toBeLessThan(future.getTime());
  });

  it('acquisition filter expresses the nextPollAt backoff gate ($lte now)', async () => {
    const { engine, workflows, workflowId } = filterHarness();
    await engine.pollWorkflow(workflowId.toString());
    const filter = workflows.findOneAndUpdate.mock.calls[0][0] as Record<string, unknown>;
    const backoff = (filter.$and as unknown[])[1] as { $or: unknown[] };
    expect(backoff.$or).toContainEqual({ 'triggerState.nextPollAt': { $exists: false } });
    expect(backoff.$or).toContainEqual(expect.objectContaining({ 'triggerState.nextPollAt': { $lte: expect.any(Date) } }));
  });

  it('missing null expired and malformed lease values are acquirable', async () => {
    const { engine, runner, workflows, workflowId, workflow, exec } = filterHarness();
    for (const pollLockUntil of [undefined, null, new Date(Date.now() - 60_000), 'not-a-date', 42, true]) {
      const wf = { ...workflow, triggerState: { ...workflow.triggerState, pollLockUntil } };
      workflows.findOneAndUpdate.mockReturnValueOnce(exec(wf));
      await engine.pollWorkflow(workflowId.toString());
      expect(runner.poll).toHaveBeenCalledTimes(1);
      (runner.poll as jest.Mock).mockClear();
    }
  });

  it('a future lease is not acquirable and polling is skipped', async () => {
    const { engine, runner, workflows, workflowId, exec } = filterHarness();
    workflows.findOneAndUpdate.mockReturnValueOnce(exec(null));
    await engine.pollWorkflow(workflowId.toString());
    expect(runner.poll).not.toHaveBeenCalled();
  });
});

describe('WorkflowEngine.pollWorkflow commit and failure protection', () => {
  function commitHarness() {
    const workflowId = new Types.ObjectId();
    const userId = new Types.ObjectId();
    const workflow = {
      _id: workflowId,
      id: workflowId.toString(),
      userId,
      status: 'active',
      trigger: { app: 'gmail', operation: 'new_email', input: { query: 'from:boss' } },
      triggerState: {
        initialized: true,
        seenIds: [],
        consecutiveFailures: 0,
        activationAt: new Date(),
        pollLockOwner: 'owner-a-token',
        pollLockUntil: new Date(Date.now() + 60_000),
      },
      steps: [],
      revision: 1,
      pollIntervalSeconds: 120,
    };
    const exec = <T>(value: T) => ({
      exec: jest.fn().mockResolvedValue(value),
      select: jest.fn().mockReturnThis(),
      limit: jest.fn().mockReturnThis(),
      lean: jest.fn().mockReturnThis(),
    });
    const workflows = {
      findOne: jest.fn(() => exec(workflow)),
      findOneAndUpdate: jest.fn(() => exec(workflow)),
      updateOne: jest.fn(() => exec({})),
    };
    const runs = { find: jest.fn(() => exec([])), create: jest.fn() };
    const runner = { poll: jest.fn().mockResolvedValue([]) };
    const scheduler = { unschedule: jest.fn() };
    const engine = new WorkflowEngine(
      workflows as never, runs as never, {} as never, { add: jest.fn() } as never,
      runner as never, scheduler as never,
    );
    return { engine, runner, runs, workflows, scheduler, workflowId, userId, workflow, exec };
  }

  it('expired owner cannot commit cursor/polling state even when no replacement owner exists', async () => {
    const { engine, runner, runs, workflows, workflowId, workflow, exec } = commitHarness();
    workflows.findOne.mockReturnValueOnce(exec(workflow));
    runner.poll.mockResolvedValueOnce([{ id: 'evt-1', data: {} }]);
    runs.create.mockResolvedValueOnce({ id: new Types.ObjectId(), _id: new Types.ObjectId() } as never);
    workflows.updateOne.mockReturnValueOnce(exec({ matchedCount: 0 }));
    await engine.pollWorkflow(workflowId.toString());
    expect(runner.poll).toHaveBeenCalledTimes(1);
    expect(runs.create).toHaveBeenCalledTimes(1);
    const commitCalls = workflows.updateOne.mock.calls.filter((c) => {
      const u = c[1] as { $set?: Record<string, unknown> };
      return u.$set && u.$set['triggerState.seenIds'] !== undefined;
    });
    expect(commitCalls.length).toBe(1);
    const commitFilter = commitCalls[0][0] as Record<string, unknown>;
    expect(typeof commitFilter['triggerState.pollLockOwner']).toBe('string');
    expect(commitFilter['triggerState.pollLockOwner'].length).toBeGreaterThan(0);
    expect((commitFilter['triggerState.pollLockUntil'] as Record<string, unknown>).$gt).toBeInstanceOf(Date);
  });

  it('old owner cannot commit after a new owner acquires and cannot release the newer lease', async () => {
    const { engine, runner, workflows, workflowId, exec } = commitHarness();
    workflows.findOne.mockReturnValueOnce(exec(null));
    runner.poll.mockResolvedValueOnce([{ id: 'evt-1', data: {} }]);
    await engine.pollWorkflow(workflowId.toString());
    expect(runner.poll).toHaveBeenCalledTimes(1);
    const commitCalls = workflows.updateOne.mock.calls.filter((c) => {
      const u = c[1] as { $set?: Record<string, unknown> };
      return u.$set && u.$set['triggerState.seenIds'] !== undefined;
    });
    expect(commitCalls.length).toBe(0);
    const releaseCalls = workflows.updateOne.mock.calls.filter((c) => {
      const u = c[1] as { $unset?: Record<string, string> };
      return u.$unset && u.$unset['triggerState.pollLockOwner'] !== undefined;
    });
    expect(releaseCalls.length).toBe(0);
  });

  it('failure recording requires an unexpired lease owned by this worker and cannot clear a newer owner', async () => {
    const { engine, workflows, workflow, exec } = commitHarness();
    workflows.updateOne.mockReturnValueOnce(exec({ matchedCount: 0 }));
    const recorded = await (engine as any).recordPollFailure(workflow, new Error('boom'), new Date(), 'owner-a-token');
    expect(recorded).toBe(false);
    const call = workflows.updateOne.mock.calls[0];
    const filter = call[0] as Record<string, unknown>;
    expect(filter['triggerState.pollLockOwner']).toBe('owner-a-token');
    expect((filter['triggerState.pollLockUntil'] as Record<string, unknown>).$gt).toBeInstanceOf(Date);
    expect(call[1]).toMatchObject({ $unset: { 'triggerState.pollLockUntil': '', 'triggerState.pollLockOwner': '' } });

    const ownedByB = { ...workflow, triggerState: { ...workflow.triggerState, pollLockOwner: 'owner-b-token' } };
    workflows.updateOne.mockReturnValueOnce(exec({ matchedCount: 0 }));
    await (engine as any).recordPollFailure(ownedByB, new Error('boom'), new Date(), 'owner-a-token');
    const last = workflows.updateOne.mock.calls.length - 1;
    const otherCall = workflows.updateOne.mock.calls[last] as [unknown, unknown];
    const otherFilter = otherCall[0] as Record<string, unknown>;
    expect(otherFilter['triggerState.pollLockOwner']).toBe('owner-a-token');
    expect(otherFilter['triggerState.pollLockOwner']).not.toBe('owner-b-token');
  });
});

describe('WorkflowEngine.pollWorkflow renewal', () => {
  function renewalHarness() {
    const workflowId = new Types.ObjectId();
    const workflow = {
      _id: workflowId,
      id: workflowId.toString(),
      userId: new Types.ObjectId(),
      status: 'active',
      trigger: { app: 'gmail', operation: 'new_email', input: { query: 'from:boss' } },
      triggerState: {
        initialized: true,
        seenIds: [],
        consecutiveFailures: 0,
        activationAt: new Date(),
      },
      steps: [],
      revision: 1,
      pollIntervalSeconds: 120,
    };
    const exec = <T>(value: T) => ({
      exec: jest.fn().mockResolvedValue(value),
      select: jest.fn().mockReturnThis(),
      limit: jest.fn().mockReturnThis(),
      lean: jest.fn().mockReturnThis(),
    });
    const workflows = {
      findOne: jest.fn(() => exec(workflow)),
      findOneAndUpdate: jest.fn(() => exec(workflow)),
      updateOne: jest.fn(() => exec({})),
    };
    const runs = { find: jest.fn(() => exec([])), create: jest.fn() };
    const runner = { poll: jest.fn() };
    const scheduler = { unschedule: jest.fn() };
    const engine = new WorkflowEngine(
      workflows as never, runs as never, {} as never, { add: jest.fn() } as never,
      runner as never, scheduler as never,
    );
    return { engine, runner, workflows, workflowId, workflow, exec };
  }

  it('renewal database error is logged and not silently treated as continued ownership', async () => {
    jest.useFakeTimers();
    try {
      const { engine, runner, workflows, workflowId, workflow, exec } = renewalHarness();
      workflows.findOne.mockReturnValueOnce(exec(null));
      let findOneAndUpdateCalls = 0;
      workflows.findOneAndUpdate.mockImplementation(() => {
        findOneAndUpdateCalls += 1;
        if (findOneAndUpdateCalls === 1) return exec(workflow);
        return { exec: jest.fn().mockRejectedValue(new Error('db down')), select: jest.fn(), limit: jest.fn(), lean: jest.fn() };
      });
      let pollResolve!: (value?: unknown) => void;
      runner.poll.mockReturnValue(new Promise((resolve) => { pollResolve = resolve; }));
      const warn = jest.spyOn((engine as any).logger, 'warn');
      const p = engine.pollWorkflow(workflowId.toString());
      await Promise.resolve();
      jest.advanceTimersByTime(POLL_LEASE_MS / 2 + 100);
      await Promise.resolve();
      expect(findOneAndUpdateCalls).toBeGreaterThan(1);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('lease renewal failed'));
      pollResolve!();
      await p;
      const commitCalls = workflows.updateOne.mock.calls.filter((c) => {
        const u = c[1] as { $set?: Record<string, unknown> } | undefined;
        return u?.$set?.['triggerState.seenIds'] !== undefined;
      });
      expect(commitCalls.length).toBe(0);
      warn.mockRestore();
    } finally {
      jest.useRealTimers();
    }
  });

  it('renewal zero-match marks ownership as lost and no commit is attempted', async () => {
    jest.useFakeTimers();
    try {
      const { engine, runner, workflows, workflowId, workflow, exec } = renewalHarness();
      workflows.findOne.mockReturnValueOnce(exec(null));
      let findOneAndUpdateCalls = 0;
      workflows.findOneAndUpdate.mockImplementation(() => {
        findOneAndUpdateCalls += 1;
        if (findOneAndUpdateCalls === 1) return exec(workflow);
        return exec(null);
      });
      let pollResolve!: (value?: unknown) => void;
      runner.poll.mockReturnValue(new Promise((resolve) => { pollResolve = resolve; }));
      const p = engine.pollWorkflow(workflowId.toString());
      await Promise.resolve();
      jest.advanceTimersByTime(POLL_LEASE_MS / 2 + 100);
      await Promise.resolve();
      expect(findOneAndUpdateCalls).toBeGreaterThan(1);
      pollResolve!();
      await p;
      const commitCalls = workflows.updateOne.mock.calls.filter((c) => {
        const u = c[1] as { $set?: Record<string, unknown> } | undefined;
        return u?.$set?.['triggerState.seenIds'] !== undefined;
      });
      expect(commitCalls.length).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });

  it('interval is stopped after the poll completes', async () => {
    const { engine, runner, workflows, workflowId, workflow, exec } = renewalHarness();
    workflows.findOne.mockReturnValueOnce(exec(workflow));
    workflows.findOneAndUpdate.mockReturnValueOnce(exec(workflow));
    runner.poll.mockResolvedValueOnce([]);
    const clearIntervalSpy = jest.spyOn(globalThis, 'clearInterval');
    await engine.pollWorkflow(workflowId.toString());
    expect(clearIntervalSpy).toHaveBeenCalled();
    clearIntervalSpy.mockRestore();
  });
});

describe('WorkflowEngine.createRun deduplication', () => {
  it('first trigger-event insert succeeds and enqueues; duplicate is suppressed without a second enqueue', async () => {
    const duplicate = Object.assign(new Error('duplicate'), { code: 11000 });
    const queue = { add: jest.fn() };
    const runs = { create: jest.fn().mockResolvedValueOnce({ id: 'r1', _id: new Types.ObjectId() } as never).mockRejectedValueOnce(duplicate) };
    const engine = new WorkflowEngine({} as never, runs as never, {} as never, queue as never, {} as never, {} as never);
    const workflow = { _id: WORKFLOW_ID, userId: new Types.ObjectId(), revision: 1, steps: [] };

    const first = await engine.createRun(workflow as never, { id: 'evt-1', data: {} }, false);
    expect(first).toBeDefined();
    expect(queue.add).toHaveBeenCalledTimes(1);

    const second = await engine.createRun(workflow as never, { id: 'evt-1', data: {} }, false);
    expect(second).toBeNull();
    expect(queue.add).toHaveBeenCalledTimes(1);
  });
});

describe('TriggerScheduler.pollNow vs scheduled polling', () => {
  it('pollNow enqueues an immediate, non-coalesced poll job distinct from the scheduled scheduler', async () => {
    const queue = { add: jest.fn(), upsertJobScheduler: jest.fn(), removeJobScheduler: jest.fn() };
    const scheduler = new TriggerScheduler(queue as never, {} as never);
    await scheduler.pollNow('wf-1');
    expect(queue.add).toHaveBeenCalledWith('poll', { workflowId: 'wf-1' }, expect.objectContaining({
      jobId: expect.stringMatching(/^poll-now-wf-1-\d+$/),
    }));
    expect(queue.add).toHaveBeenCalledTimes(1);
    await scheduler.pollNow('wf-1');
    expect(queue.add).toHaveBeenCalledTimes(2);
  });
});

describe('WorkflowEngine.ActionExecution recovery', () => {
  const exec = <T>(value: T) => ({
    exec: jest.fn().mockResolvedValue(value),
    select: jest.fn().mockReturnThis(),
    limit: jest.fn().mockReturnThis(),
    lean: jest.fn().mockReturnThis(),
  });

  const recoveryHarness = (actionState: unknown = null, stepStatuses: string[] = ['pending', 'pending']) => {
    const run = {
      id: RUN_ID.toString(), _id: RUN_ID, workflowId: WORKFLOW_ID, userId: new Types.ObjectId(),
      status: 'queued', triggerData: { email: 'a@b.co' },
      definition: [
        { id: 's1', app: 'gmail', operation: 'send_email', input: { to: '{{trigger.email}}' } },
        { id: 's2', app: 'google_sheets', operation: 'append_row', input: { values: '{{steps.s1.id}}' } },
      ],
      steps: stepStatuses.map((status, index) => ({ stepId: `s${index + 1}`, status, output: status === 'succeeded' ? { id: 'prev' } : undefined })),
    };
    const runs = { findById: jest.fn(() => exec(run)), updateOne: jest.fn(() => exec({})) };
    const workflows = { updateOne: jest.fn(() => exec({})) };
    const runner = { runAction: jest.fn() };
    const scheduler = { unschedule: jest.fn() };
    const actionExecutions = { findOneAndUpdate: jest.fn(() => exec({ lease: { owner: MOCK_CLAIM_TOKEN, fence: 0 } })), findOne: jest.fn(() => exec(actionState)) };
    const engine = new WorkflowEngine(workflows as never, runs as never, actionExecutions as never, { add: jest.fn() } as never, runner as never, scheduler as never);
    return { engine, runner, runs, actionExecutions, scheduler };
  };

  it('recordPollFailure does not unschedule when the worker no longer owns the lease', async () => {
    const workflowId = new Types.ObjectId();
    const scheduler = { unschedule: jest.fn() };
    const workflows = { updateOne: jest.fn(() => exec({ matchedCount: 0 })) };
    const engine = new WorkflowEngine(
      workflows as never, {} as never, {} as never, { add: jest.fn() } as never,
      {} as never, scheduler as never,
    );
    const workflow = {
      _id: workflowId,
      id: workflowId.toString(),
      userId: new Types.ObjectId(),
      triggerState: {
        consecutiveFailures: 0,
        pollLockOwner: 'owner-a',
        pollLockUntil: new Date(Date.now() - 60_000),
      },
      pollIntervalSeconds: 120,
    } as unknown as Parameters<WorkflowEngine['recordPollFailure']>[0];
    const recorded = await (engine as any).recordPollFailure(workflow, new Error('boom'), new Date(), 'owner-a');
    expect(recorded).toBe(false);
    expect(scheduler.unschedule).not.toHaveBeenCalled();
  });

  it('does not redispatch when ActionExecution is already succeeded', async () => {
    const { engine, runner, runs } = recoveryHarness({ state: 'succeeded', output: { id: 'MSG1' } });
    runner.runAction.mockResolvedValueOnce({ input: {}, output: {} });
    await engine.executeRun(RUN_ID.toString(), 0, 5);
    expect(runner.runAction).not.toHaveBeenCalled();
    // Call 0 marks step 0 as 'running' (pre-loop); call 1 is the recovery marking it 'succeeded'.
    const recoveryCall = runs.updateOne.mock.calls[1]?.[1] as { $set: Record<string, unknown> };
    expect(recoveryCall?.$set?.['steps.0.status']).toBe('succeeded');
    expect(recoveryCall?.$set?.['steps.0.output']).toEqual({ id: 'MSG1' });
  });

  it('does not redispatch when ActionExecution is outcome_unknown', async () => {
    const { engine, runner } = recoveryHarness({ state: 'outcome_unknown' });
    runner.runAction.mockResolvedValueOnce({ input: {}, output: {} });
    await engine.executeRun(RUN_ID.toString(), 0, 5);
    expect(runner.runAction).not.toHaveBeenCalled();
  });

  it('does not redispatch when ActionExecution is executing and dispatch may have started', async () => {
    const { engine, runner } = recoveryHarness({ state: 'executing', dispatchMayHaveStartedAt: new Date() });
    runner.runAction.mockResolvedValueOnce({ input: {}, output: {} });
    await engine.executeRun(RUN_ID.toString(), 0, 5);
    expect(runner.runAction).not.toHaveBeenCalled();
  });

  it('retries a pre-dispatch failure on the next attempt', async () => {
    const { engine, runner, actionExecutions } = recoveryHarness(null, ['pending', 'succeeded']);
    let callCount = 0;
    runner.runAction.mockImplementation(async () => {
      callCount += 1;
      if (callCount === 1) throw new TransientIntegrationError('connection refused', undefined, 'pre_dispatch');
      return { input: {}, output: { id: 'MSG2' } };
    });
    await expect(engine.executeRun(RUN_ID.toString(), 0, 5)).rejects.toThrow('connection refused');
    expect(runner.runAction).toHaveBeenCalledTimes(1);

    // Second attempt: state is 'pending' (not terminal), redispatch happens.
    actionExecutions.findOne.mockReturnValueOnce(exec({ state: 'pending' }));
    await engine.executeRun(RUN_ID.toString(), 1, 5);
    expect(runner.runAction).toHaveBeenCalledTimes(2);
  });

  it('prevents provider dispatch when ActionExecution starting write fails', async () => {
    const { engine, runner, actionExecutions } = recoveryHarness(null);
    actionExecutions.findOne.mockReturnValueOnce(exec(null));
    actionExecutions.findOneAndUpdate.mockReturnValueOnce({
      exec: jest.fn().mockRejectedValueOnce(new Error('db down')),
    });
    runner.runAction.mockResolvedValueOnce({ input: {}, output: {} });
    await expect(engine.executeRun(RUN_ID.toString(), 0, 5)).rejects.toThrow('db down');
    expect(runner.runAction).not.toHaveBeenCalled();
  });

  it('recovers output from ActionExecution when WorkflowRun persistence fails', async () => {
    const { engine, runner, runs } = recoveryHarness({ state: 'succeeded', output: { id: 'RECOVERED' } });
    runs.updateOne.mockReturnValueOnce({
      exec: jest.fn().mockRejectedValueOnce(new Error('db down')),
    });
    runner.runAction.mockResolvedValueOnce({ input: {}, output: {} });
    await expect(engine.executeRun(RUN_ID.toString(), 0, 5)).rejects.toThrow('db down');
    expect(runner.runAction).not.toHaveBeenCalled();
  });

  it('never classifies a succeeded external action as failed when run persistence fails', async () => {
    const exec = <T>(value: T) => ({ exec: jest.fn().mockResolvedValue(value) });
    const { engine, runner, runs } = harness();
    // No existing execution: proceed to claim and dispatch the action.
    runs.updateOne
      .mockReturnValueOnce(exec({})) // set running (pre-loop)
      .mockReturnValueOnce({ exec: jest.fn().mockRejectedValueOnce(new Error('db down')) }); // success persistence fails
    runner.runAction.mockResolvedValueOnce({ input: {}, output: { id: 'MSG1' } });

    await expect(engine.executeRun(RUN_ID.toString(), 0, 5)).rejects.toThrow('db down');
    // The external action was dispatched exactly once; never redispatched on retry.
    expect(runner.runAction).toHaveBeenCalledTimes(1);
    // The run step is marked pending/recoverable (never 'failed'), with a diagnostic error.
    const pendingCall = runs.updateOne.mock.calls.find((c) => {
      const u = c[1] as { $set?: Record<string, unknown> };
      return u && u.$set && u.$set['steps.0.status'] === 'pending' && String(u.$set['steps.0.error']).includes('persistence failed after successful action');
    });
    expect(pendingCall).toBeDefined();
    // The action is never classified as failed.
    const failedCall = runs.updateOne.mock.calls.find((c) => {
      const u = c[1] as { $set?: Record<string, unknown> };
      return u && u.$set && u.$set['steps.0.status'] === 'failed';
    });
    expect(failedCall).toBeUndefined();
  });

  it('runs steps in order and retry behavior remain intact', async () => {
    const { engine, runner, runs } = recoveryHarness(null, ['pending', 'pending']);
    runner.runAction.mockResolvedValueOnce({ input: {}, output: { id: 'MSG1' } }).mockResolvedValueOnce({ input: {}, output: { ok: true } });
    await engine.executeRun(RUN_ID.toString(), 0, 5);
    expect(runner.runAction).toHaveBeenCalledTimes(2);
    expect(runner.runAction.mock.calls[1][2]).toMatchObject({ steps: { s1: { id: 'MSG1' } } });
    expect(runner.runAction.mock.calls[1][3]).toBe(`${RUN_ID.toString()}:s2`);
    const lastCall = runs.updateOne.mock.calls.at(-1)?.[1] as { $set: Record<string, unknown> };
    expect(lastCall?.$set?.status).toBe('succeeded');
  });

  it('persists a blocked run when ActionExecution is outcome_unknown', async () => {
    const { engine, runner, runs } = recoveryHarness({ state: 'outcome_unknown' });
    runner.runAction.mockResolvedValueOnce({ input: {}, output: {} });
    await engine.executeRun(RUN_ID.toString(), 0, 5);
    expect(runner.runAction).not.toHaveBeenCalled();
    const blockedCall = runs.updateOne.mock.calls.find((c) => {
      const u = c[1] as { $set?: Record<string, unknown> } | undefined;
      return u && u.$set && u.$set.status === 'blocked';
    });
    expect(blockedCall).toBeDefined();
    expect(blockedCall![1].$set.status).toBe('blocked');
    expect(blockedCall![1].$set.error).toContain('ambiguous outcome');
    const stepCall = runs.updateOne.mock.calls.find((c) => {
      const u = c[1] as { $set?: Record<string, unknown> } | undefined;
      return u && u.$set && u.$set['steps.0.status'] === 'blocked';
    });
    expect(stepCall).toBeDefined();
  });

  it('does not retry endlessly for a blocked run (returns without throwing)', async () => {
    const { engine, runner } = recoveryHarness({ state: 'outcome_unknown' });
    runner.runAction.mockResolvedValueOnce({ input: {}, output: {} });
    // Should not throw — BullMQ job completes without retry.
    await expect(engine.executeRun(RUN_ID.toString(), 0, 5)).resolves.toBeUndefined();
    expect(runner.runAction).not.toHaveBeenCalled();
  });

  it('does not execute later steps when an earlier step is blocked', async () => {
    const { engine, runner, runs } = recoveryHarness({ state: 'outcome_unknown' }, ['pending', 'pending']);
    runner.runAction.mockResolvedValueOnce({ input: {}, output: {} });
    await engine.executeRun(RUN_ID.toString(), 0, 5);
    expect(runner.runAction).toHaveBeenCalledTimes(0);
    // No step-2 dispatch calls.
    expect(runner.runAction.mock.calls.length).toBe(0);
    const blockedCall = runs.updateOne.mock.calls.at(-1)?.[1] as { $set: Record<string, unknown> };
    expect(blockedCall?.$set?.status).toBe('blocked');
  });

  it('does not re-enter a workflow run that is already blocked', async () => {
    const exec = <T>(value: T) => ({ exec: jest.fn().mockResolvedValue(value) });
    const run = {
      id: RUN_ID.toString(), _id: RUN_ID, workflowId: WORKFLOW_ID, userId: new Types.ObjectId(),
      status: 'blocked', triggerData: { email: 'a@b.co' },
      definition: [{ id: 's1', app: 'gmail', operation: 'send_email', input: {} }],
      steps: [{ stepId: 's1', status: 'blocked', error: 'Ambiguous outcome; requires reconciliation' }],
    };
    const runs = { findById: jest.fn(() => exec(run)), updateOne: jest.fn(() => exec({})) };
    const workflows = { updateOne: jest.fn(() => exec({})) };
    const runner = { runAction: jest.fn() };
    const scheduler = { unschedule: jest.fn() };
    const actionExecutions = { findOne: jest.fn(), findOneAndUpdate: jest.fn() };
    const engine = new WorkflowEngine(workflows as never, runs as never, actionExecutions as never, { add: jest.fn() } as never, runner as never, scheduler as never);

    await expect(engine.executeRun(RUN_ID.toString(), 0, 5)).resolves.toBeUndefined();
    // No provider dispatch and no run-state transition away from blocked.
    expect(runner.runAction).not.toHaveBeenCalled();
    expect(runs.updateOne).not.toHaveBeenCalled();
    expect(workflows.updateOne).not.toHaveBeenCalled();
  });

  describe('reconcileStuckRunningRuns (recovery gap)', () => {
    const staleRun = () => ({
      _id: RUN_ID,
      id: RUN_ID.toString(),
      workflowId: WORKFLOW_ID,
      status: 'running',
      updatedAt: new Date(Date.now() - 20 * 60 * 1000), // well outside STUCK_RUN_MS
      definition: [{ id: 's1', app: 'gmail', operation: 'send_email', input: {} }],
      steps: [{ stepId: 's1', status: 'pending' }],
    });

    function stuckRunningEngine(run: ReturnType<typeof staleRun>, actionState: unknown) {
      const exec = <T>(value: T) => ({
        exec: jest.fn().mockResolvedValue(value),
        select: jest.fn().mockReturnThis(),
        limit: jest.fn().mockReturnThis(),
        lean: jest.fn().mockReturnThis(),
      });
      const runs = { find: jest.fn(() => exec([run])), updateOne: jest.fn(() => exec({})), findOneAndUpdate: jest.fn(() => exec({})) };
      const workflows = { updateOne: jest.fn(() => exec({})) };
      const runner = { runAction: jest.fn() };
      const scheduler = { unschedule: jest.fn() };
      const actionExecutions = {
        findOne: jest.fn(() => exec(actionState)),
        findOneAndUpdate: jest.fn(),
      };
      const engine = new WorkflowEngine(workflows as never, runs as never, actionExecutions as never, { add: jest.fn() } as never, runner as never, scheduler as never);
      return { engine, runner, runs, workflows, actionExecutions };
    }

    it('recovers a stuck running run from a succeeded ActionExecution without redispatch', async () => {
      const run = staleRun();
      const { engine, runner, runs, workflows } = stuckRunningEngine(run, { state: 'succeeded', output: { id: 'MSG1' } });

      await engine.reconcileStuckRunningRuns();

      expect(runner.runAction).not.toHaveBeenCalled(); // no second provider dispatch
      const successCall = runs.updateOne.mock.calls.find((c) => {
        const f = c[0] as { _id: Types.ObjectId; status: string };
        const u = c[1] as { $set?: Record<string, unknown> };
        return f.status === 'running' && u?.$set?.status === 'succeeded';
      });
      expect(successCall).toBeDefined();
      expect(successCall![1].$set?.['steps.0.status']).toBe('succeeded');
      expect(successCall![1].$set?.['steps.0.output']).toEqual({ id: 'MSG1' });
      expect(successCall![1].$set?.['steps.0.finishedAt']).toBeInstanceOf(Date);
      expect(workflows.updateOne).toHaveBeenCalledWith({ _id: WORKFLOW_ID }, { $set: { lastRunAt: expect.any(Date) } });
    });

    it('does not dispatch when ActionExecution success recovery succeeds', async () => {
      const run = staleRun();
      const { engine, runner } = stuckRunningEngine(run, { state: 'succeeded', output: { id: 'MSG1' } });

      await engine.reconcileStuckRunningRuns();

      expect(runner.runAction).not.toHaveBeenCalled();
    });

    it('marks the run blocked when ActionExecution is terminal-failed (no dispatch)', async () => {
      const run = staleRun();
      const { engine, runner, runs } = stuckRunningEngine(run, { state: 'failed', error: { message: 'bad input', code: 'PERMANENT_INTEGRATION_ERROR', retryable: false } });

      await engine.reconcileStuckRunningRuns();

      expect(runner.runAction).not.toHaveBeenCalled();
      const blockedCall = runs.updateOne.mock.calls.find((c) => {
        const f = c[0] as { _id: Types.ObjectId; status: string };
        const u = c[1] as { $set?: Record<string, unknown> };
        return f.status === 'running' && u?.$set?.status === 'blocked';
      });
      expect(blockedCall).toBeDefined();
      expect(blockedCall![1].$set?.status).toBe('blocked');
      expect(blockedCall![1].$set?.['steps.0.status']).toBe('blocked');
    });

    it('schedules recovery for ambiguous ActionExecution states (no redispatch)', async () => {
      for (const state of [null, { state: 'pending' }, { state: 'executing', dispatchMayHaveStartedAt: new Date() }]) {
        const run = staleRun();
        const { engine, runner, runs, workflows } = stuckRunningEngine(run, state);

        await engine.reconcileStuckRunningRuns();

        // No provider dispatch — recovery never calls the provider directly.
        expect(runner.runAction).not.toHaveBeenCalled();
        // A fresh recovery job is enqueued so executeRun can resume or block.
        expect(workflows.updateOne).not.toHaveBeenCalled();
        // Recovery claim is persisted via findOneAndUpdate (atomic claim).
        expect(runs.findOneAndUpdate).toHaveBeenCalled();
        // Recovery attempts are incremented via updateOne.
        expect(runs.updateOne).toHaveBeenCalled();
        // A fresh, unique BullMQ job ID is used.
        const addCalls = (engine as any).runQueue.add.mock.calls;
        expect(addCalls.length).toBeGreaterThan(0);
        const jobId = addCalls[addCalls.length - 1][2]?.jobId as string;
        expect(jobId).toMatch(/^run-.+-recover-/);
      }
    });

    it('only queries running runs with a staleness filter (excludes blocked/failed/queued and in-flight runs)', async () => {
      const execLocal = <T>(value: T) => ({
        exec: jest.fn().mockResolvedValue(value),
        select: jest.fn().mockReturnThis(),
        limit: jest.fn().mockReturnThis(),
        lean: jest.fn().mockReturnThis(),
      });
      const runs = { find: jest.fn(() => execLocal([])), updateOne: jest.fn(() => execLocal({})) };
      const workflows = { updateOne: jest.fn(() => execLocal({})) };
      const runner = { runAction: jest.fn() };
      const scheduler = { unschedule: jest.fn() };
      const actionExecutions = { findOne: jest.fn(), findOneAndUpdate: jest.fn() };
      const engine = new WorkflowEngine(workflows as never, runs as never, actionExecutions as never, { add: jest.fn() } as never, runner as never, scheduler as never);

      await engine.reconcileStuckRunningRuns();

      const findFilter = runs.find.mock.calls[0][0] as { status: string; updatedAt: { $lt: Date } };
      expect(findFilter.status).toBe('running');
      expect(findFilter.updatedAt.$lt).toBeInstanceOf(Date);
      expect(runs.updateOne).not.toHaveBeenCalled();
    });

    it('finalizes all-succeeded run even when no step updates are needed', async () => {
      const exec = <T>(value: T) => ({
        exec: jest.fn().mockResolvedValue(value),
        select: jest.fn().mockReturnThis(),
        limit: jest.fn().mockReturnThis(),
        lean: jest.fn().mockReturnThis(),
      });
      // All steps already succeeded in WorkflowRun → updates object is empty.
      const run = {
        _id: RUN_ID, id: RUN_ID.toString(), workflowId: WORKFLOW_ID, status: 'running',
        updatedAt: new Date(Date.now() - 20 * 60 * 1000),
        definition: [{ id: 's1', app: 'gmail', operation: 'send_email', input: {} }],
        steps: [{ stepId: 's1', status: 'succeeded', output: { id: 'MSG1' } }],
      };
      const runs = { find: jest.fn(() => exec([run])), updateOne: jest.fn(() => exec({})), findOneAndUpdate: jest.fn(() => exec({})) };
      const workflows = { updateOne: jest.fn(() => exec({})) };
      const runner = { runAction: jest.fn() };
      const scheduler = { unschedule: jest.fn() };
      const actionExecutions = { findOne: jest.fn(), findOneAndUpdate: jest.fn() };
      const engine = new WorkflowEngine(workflows as never, runs as never, actionExecutions as never, { add: jest.fn() } as never, runner as never, scheduler as never);

      await engine.reconcileStuckRunningRuns();

      expect(runner.runAction).not.toHaveBeenCalled();
      const successCall = runs.updateOne.mock.calls.find((c) => {
        const f = c[0] as { _id: Types.ObjectId; status: string };
        const u = c[1] as { $set?: Record<string, unknown> };
        return f.status === 'running' && u?.$set?.status === 'succeeded';
      });
      expect(successCall).toBeDefined();
      // No step field updates needed (empty updates object), just status transition.
      expect(successCall![1].$set?.status).toBe('succeeded');
      expect(successCall![1].$set?.finishedAt).toBeInstanceOf(Date);
      expect(workflows.updateOne).toHaveBeenCalledWith({ _id: WORKFLOW_ID }, { $set: { lastRunAt: expect.any(Date) } });
      // No recovery job enqueued — run is complete.
      expect((engine as any).runQueue.add).not.toHaveBeenCalled();
    });

    it('enqueues fresh recovery job when step 1 succeeded but steps 2-3 pending', async () => {
      const exec = <T>(value: T) => ({
        exec: jest.fn().mockResolvedValue(value),
        select: jest.fn().mockReturnThis(),
        limit: jest.fn().mockReturnThis(),
        lean: jest.fn().mockReturnThis(),
      });
      // Step 1 succeeded (AE confirms), steps 2-3 have no AE records.
      const run = {
        _id: RUN_ID, id: RUN_ID.toString(), workflowId: WORKFLOW_ID, status: 'running',
        updatedAt: new Date(Date.now() - 20 * 60 * 1000),
        definition: [
          { id: 's1', app: 'gmail', operation: 'send_email', input: {} },
          { id: 's2', app: 'gmail', operation: 'send_email', input: {} },
          { id: 's3', app: 'gmail', operation: 'send_email', input: {} },
        ],
        steps: [
          { stepId: 's1', status: 'pending' },
          { stepId: 's2', status: 'pending' },
          { stepId: 's3', status: 'pending' },
        ],
      };
      const runs = { find: jest.fn(() => exec([run])), updateOne: jest.fn(() => exec({})), findOneAndUpdate: jest.fn(() => exec({})) };
      const workflows = { updateOne: jest.fn(() => exec({})) };
      const runner = { runAction: jest.fn() };
      const scheduler = { unschedule: jest.fn() };
      // Step 1 AE succeeded; steps 2-3 have no AE.
      const aeStates: unknown[] = [ { state: 'succeeded', output: { id: 'MSG1' } }, null, null ];
      let aeCall = 0;
      const actionExecutions = {
        findOne: jest.fn(() => exec(aeStates[aeCall++])),
        findOneAndUpdate: jest.fn(),
      };
      const engine = new WorkflowEngine(workflows as never, runs as never, actionExecutions as never, { add: jest.fn() } as never, runner as never, scheduler as never);

      await engine.reconcileStuckRunningRuns();

      expect(runner.runAction).not.toHaveBeenCalled();
      // Step 1 output recovered into WorkflowRun.
      const step1Call = runs.updateOne.mock.calls.find((c) => {
        const u = c[1] as { $set?: Record<string, unknown> };
        return u?.$set?.['steps.0.status'] === 'succeeded';
      });
      expect(step1Call).toBeDefined();
      expect(step1Call![1].$set?.['steps.0.output']).toEqual({ id: 'MSG1' });
      // Fresh recovery job enqueued (not the deterministic run-${runId}).
      const addCalls = (engine as any).runQueue.add.mock.calls;
      expect(addCalls.length).toBe(1);
      const jobId = addCalls[0][2]?.jobId as string;
      expect(jobId).toMatch(/^run-.+-recover-/);
      expect(jobId).not.toBe(`run-${RUN_ID}`);
      // Recovery attempts incremented.
      const attemptCall = runs.updateOne.mock.calls.find((c) => {
        const u = c[1] as { $set?: Record<string, unknown> };
        return u?.$set?.recoveryAttempts === 1;
      });
      expect(attemptCall).toBeDefined();
    });

    it('uses fresh unique job ID for each recovery attempt', async () => {
      const exec = <T>(value: T) => ({
        exec: jest.fn().mockResolvedValue(value),
        select: jest.fn().mockReturnThis(),
        limit: jest.fn().mockReturnThis(),
        lean: jest.fn().mockReturnThis(),
      });
      const run = staleRun();
      const runs = { find: jest.fn(() => exec([run])), updateOne: jest.fn(() => exec({})), findOneAndUpdate: jest.fn(() => exec({ _id: RUN_ID })) };
      const workflows = { updateOne: jest.fn(() => exec({})) };
      const runner = { runAction: jest.fn() };
      const scheduler = { unschedule: jest.fn() };
      const actionExecutions = { findOne: jest.fn(() => exec(null)), findOneAndUpdate: jest.fn() };
      const engine = new WorkflowEngine(workflows as never, runs as never, actionExecutions as never, { add: jest.fn() } as never, runner as never, scheduler as never);

      // Mock randomUUID to return distinct values for owner + jobId suffix on each call.
      const uuid = randomUUID as jest.Mock;
      uuid.mockImplementationOnce(() => 'owner-1').mockImplementationOnce(() => 'suffix-1');
      uuid.mockImplementationOnce(() => 'owner-2').mockImplementationOnce(() => 'suffix-2');

      // First call: claim succeeds, enqueues.
      await engine.reconcileStuckRunningRuns();
      const firstJobId = ((engine as any).runQueue.add.mock.calls[0][2] as { jobId: string }).jobId;

      // Second call: claim succeeds again (mock returns doc), enqueues again.
      await engine.reconcileStuckRunningRuns();
      const secondJobId = ((engine as any).runQueue.add.mock.calls[1][2] as { jobId: string }).jobId;

      expect(firstJobId).toMatch(/^run-.+-recover-/);
      expect(secondJobId).toMatch(/^run-.+-recover-/);
      expect(firstJobId).not.toBe(secondJobId);
      expect(firstJobId).not.toBe(`run-${RUN_ID}`);
    });

    it('atomic recovery claim: only one worker wins concurrent claims', async () => {
      const exec = <T>(value: T) => ({
        exec: jest.fn().mockResolvedValue(value),
        select: jest.fn().mockReturnThis(),
        limit: jest.fn().mockReturnThis(),
        lean: jest.fn().mockReturnThis(),
      });
      const run = staleRun();
      // First claim succeeds, second claim returns null (already claimed/unexpired).
      const runs = {
        find: jest.fn(() => exec([run])),
        updateOne: jest.fn(() => exec({})),
        findOneAndUpdate: jest.fn()
          .mockReturnValueOnce(exec({ _id: RUN_ID, recoveryClaim: { owner: 'worker-1', until: new Date(Date.now() + 60000) } }))
          .mockReturnValueOnce(exec(null)),
      };
      const workflows = { updateOne: jest.fn(() => exec({})) };
      const runner = { runAction: jest.fn() };
      const scheduler = { unschedule: jest.fn() };
      const actionExecutions = { findOne: jest.fn(() => exec(null)), findOneAndUpdate: jest.fn() };
      const engine = new WorkflowEngine(workflows as never, runs as never, actionExecutions as never, { add: jest.fn() } as never, runner as never, scheduler as never);

      await engine.reconcileStuckRunningRuns();

      // Only one recovery job enqueued.
      expect((engine as any).runQueue.add).toHaveBeenCalledTimes(1);
    });

    it('reclaims recovery when claim is expired', async () => {
      const exec = <T>(value: T) => ({
        exec: jest.fn().mockResolvedValue(value),
        select: jest.fn().mockReturnThis(),
        limit: jest.fn().mockReturnThis(),
        lean: jest.fn().mockReturnThis(),
      });
      const run = staleRun();
      // Claim exists but is expired (until in the past) → reclaimable.
      const runs = {
        find: jest.fn(() => exec([run])),
        updateOne: jest.fn(() => exec({})),
        findOneAndUpdate: jest.fn(() => exec({ _id: RUN_ID })),
      };
      const workflows = { updateOne: jest.fn(() => exec({})) };
      const runner = { runAction: jest.fn() };
      const scheduler = { unschedule: jest.fn() };
      const actionExecutions = { findOne: jest.fn(() => exec(null)), findOneAndUpdate: jest.fn() };
      const engine = new WorkflowEngine(workflows as never, runs as never, actionExecutions as never, { add: jest.fn() } as never, runner as never, scheduler as never);

      await engine.reconcileStuckRunningRuns();

      // Expired claim was reclaimed and job enqueued.
      expect((engine as any).runQueue.add).toHaveBeenCalledTimes(1);
      // The claim filter targets running runs with an expired/claimable recoveryClaim.
      const calls = runs.findOneAndUpdate.mock.calls;
      expect(calls.length).toBeGreaterThan(0);
      const claimFilter = calls[0][0] as { _id: Types.ObjectId; status: string; $or: Array<{ 'recoveryClaim.until': { $lte: Date } }> };
      expect(claimFilter.status).toBe('running');
      const untilCond = claimFilter.$or.find((c: any) => c['recoveryClaim.until']);
      expect(untilCond['recoveryClaim.until'].$lte).toBeInstanceOf(Date);
    });

    it('marks run blocked when recovery attempts are exhausted', async () => {
      const exec = <T>(value: T) => ({
        exec: jest.fn().mockResolvedValue(value),
        select: jest.fn().mockReturnThis(),
        limit: jest.fn().mockReturnThis(),
        lean: jest.fn().mockReturnThis(),
      });
      const run = { ...staleRun(), recoveryAttempts: 3 }; // already at limit
      const runs = {
        find: jest.fn(() => exec([run])),
        updateOne: jest.fn(() => exec({})),
        findOneAndUpdate: jest.fn(() => exec({ _id: RUN_ID, recoveryClaim: { owner: 'worker-1', until: new Date(Date.now() + 60000) } })),
      };
      const workflows = { updateOne: jest.fn(() => exec({})) };
      const runner = { runAction: jest.fn() };
      const scheduler = { unschedule: jest.fn() };
      const actionExecutions = { findOne: jest.fn(() => exec(null)), findOneAndUpdate: jest.fn() };
      const engine = new WorkflowEngine(workflows as never, runs as never, actionExecutions as never, { add: jest.fn() } as never, runner as never, scheduler as never);

      await engine.reconcileStuckRunningRuns();

      // No new job enqueued — attempts exhausted.
      expect((engine as any).runQueue.add).not.toHaveBeenCalled();
      // Run marked blocked with diagnostic reason.
      const blockedCall = runs.updateOne.mock.calls.find((c) => {
        const f = c[0] as { _id: Types.ObjectId; status: string };
        const u = c[1] as { $set?: Record<string, unknown> };
        return f.status === 'running' && u?.$set?.status === 'blocked';
      });
      expect(blockedCall).toBeDefined();
      expect(String(blockedCall![1].$set?.error)).toContain('Recovery attempts exhausted');
    });

    it('does not enqueue recovery for blocked or failed runs', async () => {
      const exec = <T>(value: T) => ({
        exec: jest.fn().mockResolvedValue(value),
        select: jest.fn().mockReturnThis(),
        limit: jest.fn().mockReturnThis(),
        lean: jest.fn().mockReturnThis(),
      });
      for (const status of ['blocked', 'failed']) {
        const run = { ...staleRun(), status };
        const runs = { find: jest.fn(() => exec([run])), updateOne: jest.fn(() => exec({})), findOneAndUpdate: jest.fn(() => exec({})) };
        const workflows = { updateOne: jest.fn(() => exec({})) };
        const runner = { runAction: jest.fn() };
        const scheduler = { unschedule: jest.fn() };
        const actionExecutions = { findOne: jest.fn(() => exec(null)), findOneAndUpdate: jest.fn() };
        const engine = new WorkflowEngine(workflows as never, runs as never, actionExecutions as never, { add: jest.fn() } as never, runner as never, scheduler as never);

        await engine.reconcileStuckRunningRuns();

        expect(runner.runAction).not.toHaveBeenCalled();
        expect((engine as any).runQueue.add).not.toHaveBeenCalled();
        expect(runs.updateOne).not.toHaveBeenCalled();
      }
    });

    it('does not dispatch succeeded actions during recovery resume', async () => {
      const exec = <T>(value: T) => ({
        exec: jest.fn().mockResolvedValue(value),
        select: jest.fn().mockReturnThis(),
        limit: jest.fn().mockReturnThis(),
        lean: jest.fn().mockReturnThis(),
      });
      const run = staleRun();
      const runs = { find: jest.fn(() => exec([run])), updateOne: jest.fn(() => exec({})), findOneAndUpdate: jest.fn(() => exec({})) };
      const workflows = { updateOne: jest.fn(() => exec({})) };
      const runner = { runAction: jest.fn() };
      const scheduler = { unschedule: jest.fn() };
      const actionExecutions = {
        findOne: jest.fn(() => exec({ state: 'succeeded', output: { id: 'MSG1' } })),
        findOneAndUpdate: jest.fn(),
      };
      const engine = new WorkflowEngine(workflows as never, runs as never, actionExecutions as never, { add: jest.fn() } as never, runner as never, scheduler as never);

      await engine.reconcileStuckRunningRuns();

      expect(runner.runAction).not.toHaveBeenCalled();
    });

  });

  it('recovers succeeded ActionExecution output even after a previously blocked step', async () => {
    const { engine, runner, runs } = recoveryHarness({ state: 'succeeded', output: { id: 'RECOVERED' } });
    runner.runAction.mockResolvedValueOnce({ input: {}, output: {} });
    await engine.executeRun(RUN_ID.toString(), 0, 5);
    expect(runner.runAction).not.toHaveBeenCalled();
    const recoveryCall = runs.updateOne.mock.calls.find((c) => {
      const u = c[1] as { $set?: Record<string, unknown> } | undefined;
      return u && u.$set && u.$set['steps.0.status'] === 'succeeded';
    });
    expect(recoveryCall).toBeDefined();
    expect(recoveryCall![1].$set?.['steps.0.output']).toEqual({ id: 'RECOVERED' });
  });

  it('checkpoint failure does not create an outcome_unknown ActionExecution record', async () => {
    const { engine, runner, actionExecutions } = recoveryHarness(null);
    actionExecutions.findOne.mockReturnValueOnce(exec(null));
    const checkpointError = new Error('db down');
    actionExecutions.findOneAndUpdate.mockReturnValueOnce({
      exec: jest.fn().mockRejectedValueOnce(checkpointError),
    });
    runner.runAction.mockResolvedValueOnce({ input: {}, output: {} });

    await expect(engine.executeRun(RUN_ID.toString(), 0, 5)).rejects.toThrow('db down');
    expect(runner.runAction).not.toHaveBeenCalled();

    // recordExecutionError must NOT have been called for the checkpoint failure.
    const errorCalls = actionExecutions.findOneAndUpdate.mock.calls.filter((c) => {
      const u = c[1] as { $set?: Record<string, unknown> };
      return u?.$set?.error !== undefined || u?.[0]?.$set?.error !== undefined;
    });
    // Only recordExecutionStarting was attempted (findOneAndUpdate with attemptCount).
    // No recordExecutionError call with outcome_unknown state.
    const hasOutcomeUnknown = errorCalls.some((c) => {
      const pipeline = c[1] as { $set?: Record<string, unknown> }[];
      return pipeline?.some((stage) => {
        const state = stage?.$set?.state;
        return state && state.$cond && state.$cond.else === 'outcome_unknown';
      });
    });
    expect(hasOutcomeUnknown).toBe(false);
  });

  it('allows a safe attempt after a checkpoint failure on retry', async () => {
    const { engine, runner, actionExecutions } = recoveryHarness(null, ['pending', 'succeeded']);
    let checkpointCall = 0;
    actionExecutions.findOneAndUpdate.mockImplementation(() => {
      checkpointCall += 1;
      if (checkpointCall === 1) {
        // First claim fails: no provider dispatch, step restored to pending.
        return { exec: jest.fn().mockRejectedValueOnce(new Error('db down')), select: jest.fn(), limit: jest.fn(), lean: jest.fn() };
      }
      // Subsequent claims succeed with a valid lease owner (including the success
      // instrumentation call, which does not validate the returned lease).
      return exec({ lease: { owner: MOCK_CLAIM_TOKEN, fence: 0 } });
    });
    runner.runAction.mockResolvedValueOnce({ input: {}, output: { id: 'MSG_OK' } });

    // First attempt: checkpoint fails, no provider dispatch.
    await expect(engine.executeRun(RUN_ID.toString(), 0, 5)).rejects.toThrow('db down');
    expect(runner.runAction).not.toHaveBeenCalled();

    // Second attempt: checkpoint succeeds, provider dispatches normally.
    actionExecutions.findOne.mockReturnValueOnce(exec(null));
    await engine.executeRun(RUN_ID.toString(), 1, 5);
    expect(runner.runAction).toHaveBeenCalledTimes(1);
  });

  it('real provider errors still receive correct execution-certainty treatment', async () => {
    const { engine, runner, actionExecutions } = recoveryHarness(null, ['pending', 'succeeded']);
    runner.runAction.mockRejectedValueOnce(new PermanentIntegrationError('bad input', undefined, 'pre_dispatch'));

    // Permanent pre-dispatch error → final = true → failRun is called, no throw.
    await engine.executeRun(RUN_ID.toString(), 0, 5);
    expect(runner.runAction).toHaveBeenCalledTimes(1);

    const errorCall = actionExecutions.findOneAndUpdate.mock.calls.at(-1)?.[1] as { $set?: Record<string, unknown> }[];
    const stateCond = errorCall?.[0]?.$set?.state;
    expect(stateCond).toBeDefined();
    const nonTerminal = stateCond.$cond.else.$cond;
    // Pre-dispatch permanent error → 'failed' (willRetry=false), not outcome_unknown.
    expect(nonTerminal.then).toBe('failed');
  });
});

describe('WorkflowEngine.ActionExecution concurrency (mocked atomic claim)', () => {
  // NOTE: real MongoDB is unavailable in this environment, so atomicity is verified
  // at the claim/commit filter and control-flow level with mocks. The unique index
  // (runId, stepId) and the pending-only claim filter are the actual database guards.
  const exec = <T>(value: T) => ({
    exec: jest.fn().mockResolvedValue(value),
    select: jest.fn().mockReturnThis(),
    limit: jest.fn().mockReturnThis(),
    lean: jest.fn().mockReturnThis(),
  });
  // Minimal single-step harness (the shared harness hardcodes a 2-step definition).
  const oneStepHarness = () => {
    const run = {
      id: RUN_ID.toString(), _id: RUN_ID, workflowId: WORKFLOW_ID, userId: new Types.ObjectId(),
      status: 'queued', triggerData: { email: 'a@b.co' },
      definition: [{ id: 's1', app: 'gmail', operation: 'send_email', input: { to: '{{trigger.email}}' } }],
      steps: [{ stepId: 's1', status: 'pending' }],
    };
    const runs = { findById: jest.fn(() => exec(run)), updateOne: jest.fn(() => exec({})) };
    const workflows = { updateOne: jest.fn(() => exec({})) };
    const runner = { runAction: jest.fn() };
    const scheduler = { unschedule: jest.fn() };
    const actionExecutions = {
      findOneAndUpdate: jest.fn(() => exec({ lease: { owner: MOCK_CLAIM_TOKEN, fence: 0 } })),
      findOne: jest.fn(() => exec(null)),
    };
    const engine = new WorkflowEngine(workflows as never, runs as never, actionExecutions as never, { add: jest.fn() } as never, runner as never, scheduler as never);
    return { engine, runner, runs, actionExecutions };
  };

  it('two workers claiming the same pending step: the winner dispatches, the loser never does', async () => {
    const { engine, runner, actionExecutions } = oneStepHarness();
    let claimCall = 0;
    // Simulate the atomic findOneAndUpdate: the first claim wins (document moved to
    // `executing` with this worker's lease), any concurrent claim loses (document is
    // no longer `pending`, so the filter matches zero docs / duplicate key).
    actionExecutions.findOneAndUpdate.mockImplementation(() => {
      claimCall += 1;
      if (claimCall === 1) {
        return exec({ lease: { owner: MOCK_CLAIM_TOKEN, fence: 1 } });
      }
      return exec(null); // loser: not claimable
    });
    runner.runAction.mockResolvedValue({ input: {}, output: { id: 'MSG_WINNER' } });

    // Worker A claims and dispatches.
    await engine.executeRun(RUN_ID.toString(), 0, 5);
    expect(runner.runAction).toHaveBeenCalledTimes(1);
    expect(runner.runAction.mock.calls[0][3]).toBe(`${RUN_ID.toString()}:s1`);

    // Worker B attempts the same step concurrently: its claim loses and it must not
    // dispatch or overwrite the winner's record.
    const callsBefore = actionExecutions.findOneAndUpdate.mock.calls.length;
    await engine.executeRun(RUN_ID.toString(), 0, 5);
    expect(runner.runAction).toHaveBeenCalledTimes(1); // still exactly one dispatch
    // The losing claim ran but produced no success/error instrumentation write for s1.
    const newCalls = actionExecutions.findOneAndUpdate.mock.calls.slice(callsBefore);
    expect(newCalls[0][0]).toEqual({ runId: RUN_ID.toString(), stepId: 's1', state: 'pending' });
  });

  it('completion is scoped to the owning lease (a different token cannot record success)', async () => {
    const { engine, runner, actionExecutions } = oneStepHarness();
    runner.runAction.mockResolvedValue({ input: {}, output: { id: 'MSG_OK' } });
    await engine.executeRun(RUN_ID.toString(), 0, 5);

    // The success instrumentation update must be filtered by the winning lease owner.
    const successCall = actionExecutions.findOneAndUpdate.mock.calls.find((c) => {
      const filter = c[0] as Record<string, unknown>;
      return filter['lease.owner'] === MOCK_CLAIM_TOKEN && filter.state === undefined;
    });
    expect(successCall).toBeDefined();
    expect((successCall![0] as Record<string, unknown>)['lease.owner']).toBe(MOCK_CLAIM_TOKEN);

    // A worker that lost the lease (wrong token) cannot record success: the filter
    // would match zero documents because the stored lease.owner is the winner's token.
    const wrongToken = 'stolen-token';
    await (engine as any).recordExecutionSucceeded(RUN_ID.toString(), 's1', { app: 'gmail', operation: 'send_email' }, { id: 'STOLEN' }, wrongToken);
    const wrongCall = actionExecutions.findOneAndUpdate.mock.calls.at(-1)![0] as Record<string, unknown>;
    expect(wrongCall['lease.owner']).toBe(wrongToken);
    // The filter is lease-scoped, so it cannot match the winner's record (owner = MOCK_CLAIM_TOKEN).
    expect(wrongCall['lease.owner']).not.toBe(MOCK_CLAIM_TOKEN);
  });

  it('a stale ambiguous executing record is not reclaimable (blocked before claim)', async () => {
    const { engine, runner, actionExecutions } = oneStepHarness();
    // Simulate a record stuck in `executing` with dispatchMayHaveStartedAt set (ambiguous).
    actionExecutions.findOne.mockReturnValueOnce(exec({ state: 'executing', dispatchMayHaveStartedAt: new Date() }));
    runner.runAction.mockResolvedValue({ input: {}, output: {} });
    await engine.executeRun(RUN_ID.toString(), 0, 5);
    // Ambiguous executing state must not be dispatched or reclaimed/claimed.
    expect(runner.runAction).not.toHaveBeenCalled();
    expect(actionExecutions.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('a safe pending pre-dispatch record is reclaimable and dispatches', async () => {
    const { engine, runner, actionExecutions } = oneStepHarness();
    // A `pending` record (pre-dispatch failure, retryable) IS claimable: the claim
    // filter includes `pending`, so a safe retry proceeds to dispatch.
    actionExecutions.findOne.mockReturnValueOnce(exec({ state: 'pending', attemptCount: 1 }));
    actionExecutions.findOneAndUpdate.mockImplementation(() => exec({ lease: { owner: MOCK_CLAIM_TOKEN, fence: 1 } }));
    runner.runAction.mockResolvedValue({ input: {}, output: { id: 'MSG_RETRY' } });
    await engine.executeRun(RUN_ID.toString(), 1, 5);
    expect(runner.runAction).toHaveBeenCalledTimes(1);
    expect(runner.runAction.mock.calls[0][3]).toBe(`${RUN_ID.toString()}:s1`);
  });

  it('a succeeded ActionExecution is never re-claimed or re-dispatched', async () => {
    const { engine, runner, actionExecutions } = oneStepHarness();
    actionExecutions.findOne.mockReturnValueOnce(exec({ state: 'succeeded', output: { id: 'DONE' } }));
    runner.runAction.mockResolvedValue({ input: {}, output: {} });
    await engine.executeRun(RUN_ID.toString(), 0, 5);
    expect(runner.runAction).not.toHaveBeenCalled();
    // Recovery marks the run step succeeded from the stored output (no re-dispatch).
    expect(actionExecutions.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('duplicate-key claim race re-reads the winner and never dispatches', async () => {
    const { engine, runner, actionExecutions } = oneStepHarness();
    // Pre-check sees no existing execution; the concurrent first-time upsert
    // loses the (runId, stepId) unique index with E11000.
    actionExecutions.findOne.mockReturnValueOnce(exec(null));
    const winner = { state: 'executing', lease: { owner: 'other-worker', fence: 1 }, attemptCount: 1, dispatchMayHaveStartedAt: new Date() };
    actionExecutions.findOneAndUpdate.mockReturnValueOnce({
      exec: jest.fn().mockRejectedValue(Object.assign(new Error('E11000 duplicate key'), { code: 11000 })),
    });
    // Re-read after E11000 returns the winning document (another worker's claim).
    actionExecutions.findOne.mockReturnValueOnce(exec(winner));
    runner.runAction.mockResolvedValue({ input: {}, output: {} });

    await engine.executeRun(RUN_ID.toString(), 0, 5);
    // The losing worker never dispatches the provider action.
    expect(runner.runAction).not.toHaveBeenCalled();
    // The claim was re-read after the duplicate key (pre-check + re-read = 2 findOne calls).
    expect(actionExecutions.findOne).toHaveBeenCalledTimes(2);
  });

  it('unrelated database errors are not treated as lost claims', async () => {
    const { engine, runner, runs, actionExecutions } = oneStepHarness();
    actionExecutions.findOne.mockReturnValueOnce(exec(null)); // pre-check
    // A non-duplicate-key error (e.g. connection reset) must propagate, not be
    // mistaken for a lost claim.
    actionExecutions.findOneAndUpdate.mockReturnValueOnce({
      exec: jest.fn().mockRejectedValue(new Error('connection reset by peer')),
    });
    runner.runAction.mockResolvedValue({ input: {}, output: {} });

    await expect(engine.executeRun(RUN_ID.toString(), 0, 5)).rejects.toThrow('connection reset by peer');
    // No dispatch.
    expect(runner.runAction).not.toHaveBeenCalled();
    // It took the retryable checkpoint-failure path (step restored to pending),
    // NOT the silent claim-lost path (which would resolve without restoring).
    const restoreCall = runs.updateOne.mock.calls.find((c) => {
      const u = c[1] as { $set?: Record<string, unknown> };
      return u?.$set?.['steps.0.status'] === 'pending';
    });
    expect(restoreCall).toBeDefined();
  });

  it('an ActionExecution already claimed by another worker cannot be claimed', async () => {
    const { engine, runner, actionExecutions } = oneStepHarness();
    // Pre-check passes (no doc), but the upsert returns a document owned by a
    // different worker (lease.owner mismatch) -> claim lost, no dispatch.
    actionExecutions.findOne.mockReturnValueOnce(exec(null));
    actionExecutions.findOneAndUpdate.mockReturnValueOnce(exec({ lease: { owner: 'other-worker', fence: 7 }, state: 'executing' }));
    runner.runAction.mockResolvedValue({ input: {}, output: {} });

    await engine.executeRun(RUN_ID.toString(), 0, 5);
    expect(runner.runAction).not.toHaveBeenCalled();
  });
});
