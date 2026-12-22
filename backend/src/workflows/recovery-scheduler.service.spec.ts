import { WorkflowEngine } from './workflow-engine.service';
import { RecoveryScheduler } from './recovery-scheduler.service';

function makeEngine() {
  return { requeueStuckRuns: jest.fn(), reconcileStuckRunningRuns: jest.fn() } as unknown as WorkflowEngine;
}

describe('RecoveryScheduler (mocks, not real MongoDB)', () => {
  const originalRole = process.env.PROCESS_ROLE;
  afterEach(() => {
    process.env.PROCESS_ROLE = originalRole;
    jest.restoreAllMocks();
  });

  it('worker process runs a startup sweep and registers a periodic interval, cleared on destroy', async () => {
    process.env.PROCESS_ROLE = 'worker';
    const engine = makeEngine();
    const scheduler = new RecoveryScheduler(engine as never);
    const setIntervalSpy = jest.spyOn(globalThis, 'setInterval').mockImplementation((() => 123) as any);
    const clearIntervalSpy = jest.spyOn(globalThis, 'clearInterval');
    scheduler.onModuleInit();
    // runRecovery is async (fire-and-forget); flush the awaited microtask queue so
    // both recovery methods are invoked before asserting.
    await Promise.resolve();
    await Promise.resolve();
    // Startup sweep ran immediately (synchronously).
    expect(engine.requeueStuckRuns).toHaveBeenCalledTimes(1);
    expect(engine.reconcileStuckRunningRuns).toHaveBeenCalledTimes(1);
    // Periodic recovery registered at the 60s interval.
    expect(setIntervalSpy).toHaveBeenCalledTimes(1);
    expect(setIntervalSpy).toHaveBeenLastCalledWith(expect.any(Function), 60_000);
    scheduler.onModuleDestroy();
    expect(clearIntervalSpy).toHaveBeenCalledWith(123);
  });

  it('api-only process does not schedule any recovery', () => {
    process.env.PROCESS_ROLE = 'api';
    const engine = makeEngine();
    const scheduler = new RecoveryScheduler(engine as never);
    const setIntervalSpy = jest.spyOn(globalThis, 'setInterval');
    scheduler.onModuleInit();
    expect(engine.requeueStuckRuns).not.toHaveBeenCalled();
    expect(setIntervalSpy).not.toHaveBeenCalled();
  });

  it('sweeps do not overlap: a second run while one is in flight is skipped', async () => {
    process.env.PROCESS_ROLE = 'worker';
    const engine = makeEngine();
    let resolveFirst!: () => void;
    const first = new Promise<void>((resolve) => {
      resolveFirst = resolve;
    });
    (engine.requeueStuckRuns as jest.Mock).mockImplementation(() => first);
    const scheduler = new RecoveryScheduler(engine as never);
    const p1 = (scheduler as any).runRecovery();
    const p2 = (scheduler as any).runRecovery();
    await p2; // skipped because a sweep is already running
    expect(engine.requeueStuckRuns).toHaveBeenCalledTimes(1);
    resolveFirst();
    await p1;
  });

  it('recovery error is logged and does not stop future sweeps', async () => {
    process.env.PROCESS_ROLE = 'worker';
    const engine = makeEngine();
    (engine.requeueStuckRuns as jest.Mock).mockRejectedValueOnce(new Error('db down'));
    const scheduler = new RecoveryScheduler(engine as never);
    const errorSpy = jest.spyOn((scheduler as any).logger, 'error');
    await (scheduler as any).runRecovery();
    expect(errorSpy).toHaveBeenCalled();
    // The running flag is reset, so a subsequent sweep is still allowed.
    (engine.requeueStuckRuns as jest.Mock).mockResolvedValue(undefined);
    await (scheduler as any).runRecovery();
    expect(engine.requeueStuckRuns).toHaveBeenCalledTimes(2);
  });
});
