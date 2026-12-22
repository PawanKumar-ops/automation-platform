import type { Model } from 'mongoose';
import { runIndexMigration, type MigrationLogger, type MigrationModels } from './migrate-action-claim-indexes';

interface IndexDoc {
  name: string;
  key: Record<string, number>;
  unique: boolean;
}

interface MockModel {
  aggregate: jest.Mock;
  listIndexes: jest.Mock;
  createIndex: jest.Mock;
  deleteMany: jest.Mock;
  updateMany: jest.Mock;
  deleteOne: jest.Mock;
  updateOne: jest.Mock;
}

function makeLogger() {
  const lines: string[] = [];
  const log = jest.fn((message: string) => lines.push(`LOG ${message}`));
  const warn = jest.fn((message: string) => lines.push(`WARN ${message}`));
  const error = jest.fn((message: string) => lines.push(`ERROR ${message}`));
  const logger: MigrationLogger = { log, warn, error };
  return { logger, log, warn, error, lines };
}

function makeIndexModel(initial: IndexDoc[] = []): MockModel {
  const indexes = initial.map((index) => ({ ...index }));
  return {
    aggregate: jest.fn((pipeline: unknown[]) => ({
      exec: async () => {
        const stages = pipeline as Array<Record<string, unknown>>;
        if (stages.some((stage) => '$count' in stage)) return [{ total: 0 }];
        if (stages.some((stage) => '$limit' in stage)) return [];
        return [];
      },
    })),
    listIndexes: jest.fn(async () => indexes.map((index) => ({ ...index }))),
    createIndex: jest.fn(async (keys: Record<string, number>, options: Record<string, unknown>) => {
      indexes.push({ name: options.name as string, key: keys, unique: options.unique as boolean });
      return options.name;
    }),
    deleteMany: jest.fn(),
    updateMany: jest.fn(),
    deleteOne: jest.fn(),
    updateOne: jest.fn(),
  };
}

function makeDuplicateModel(rows: Array<{ _id: Record<string, unknown>; count: number; docs: string[] }>, total: number): MockModel {
  return {
    aggregate: jest.fn((pipeline: unknown[]) => ({
      exec: async () => {
        const stages = pipeline as Array<Record<string, unknown>>;
        if (stages.some((stage) => '$count' in stage)) return [{ total }];
        if (stages.some((stage) => '$limit' in stage)) return rows;
        return [];
      },
    })),
    listIndexes: jest.fn(async () => []),
    createIndex: jest.fn(),
    deleteMany: jest.fn(),
    updateMany: jest.fn(),
    deleteOne: jest.fn(),
    updateOne: jest.fn(),
  };
}

const asModel = (model: MockModel) => model as unknown as Model<any>;
const asModels = (actionExecution: MockModel, workflowRun: MockModel): MigrationModels => ({ actionExecution: asModel(actionExecution), workflowRun: asModel(workflowRun) });

describe('migrate-action-claim-indexes (mocks, not real MongoDB)', () => {
  it('creates missing unique indexes and preserves unrelated indexes', async () => {
    const actionExecution = makeIndexModel([{ name: 'unrelated_action_status', key: { status: 1 }, unique: false }]);
    const workflowRun = makeIndexModel([]);
    const { logger, lines } = makeLogger();

    const result = await runIndexMigration(asModels(actionExecution, workflowRun), { logger });

    expect(result.exitCode).toBe(0);
    expect(result.duplicatesFound).toBe(false);
    expect(result.created).toEqual(['ActionExecution.unique_run_step', 'WorkflowRun.unique_workflow_item']);
    expect(result.verified).toEqual(['unique_run_step', 'unique_workflow_item']);

    // Both unique indexes created with the exact keys/options.
    expect(actionExecution.createIndex).toHaveBeenCalledWith({ runId: 1, stepId: 1 }, { unique: true, name: 'unique_run_step' });
    expect(workflowRun.createIndex).toHaveBeenCalledWith({ workflowId: 1, triggerItemId: 1 }, { unique: true, name: 'unique_workflow_item' });
    // The unrelated index was NOT created/dropped/recreated.
    expect(actionExecution.createIndex).not.toHaveBeenCalledWith({ status: 1 }, expect.anything());

    // Unrelated index still present after migration (never dropped).
    const finalActionIndexes: IndexDoc[] = await actionExecution.listIndexes();
    expect(finalActionIndexes.some((index: IndexDoc) => index.name === 'unrelated_action_status')).toBe(true);
    expect(lines.join('\n')).toContain('Created missing indexes');
  });

  it('accepts existing correct unique indexes without recreating them', async () => {
    const actionExecution = makeIndexModel([{ name: 'unique_run_step', key: { runId: 1, stepId: 1 }, unique: true }]);
    const workflowRun = makeIndexModel([{ name: 'unique_workflow_item', key: { workflowId: 1, triggerItemId: 1 }, unique: true }]);
    const { logger } = makeLogger();

    const result = await runIndexMigration(asModels(actionExecution, workflowRun), { logger });

    expect(result.exitCode).toBe(0);
    expect(result.created).toEqual([]);
    expect(result.verified).toEqual(['unique_run_step', 'unique_workflow_item']);
    expect(actionExecution.createIndex).not.toHaveBeenCalled();
    expect(workflowRun.createIndex).not.toHaveBeenCalled();
  });

  it('aborts without deleting or modifying data when duplicates exist', async () => {
    const actionExecution = makeDuplicateModel(
      [{ _id: { runId: 'run-1', stepId: 's1' }, count: 2, docs: ['65f000000000000000000001', '65f000000000000000000002'] }],
      1,
    );
    const workflowRun = makeIndexModel([]);
    const { logger, lines } = makeLogger();

    const result = await runIndexMigration(asModels(actionExecution, workflowRun), { logger });

    expect(result.exitCode).toBe(1);
    expect(result.duplicatesFound).toBe(true);
    expect(result.created).toEqual([]);
    // No index creation attempted.
    expect(actionExecution.createIndex).not.toHaveBeenCalled();
    expect(workflowRun.createIndex).not.toHaveBeenCalled();
    // No destructive or mutating operations on user records.
    for (const model of [actionExecution, workflowRun]) {
      expect(model.deleteMany).not.toHaveBeenCalled();
      expect(model.updateMany).not.toHaveBeenCalled();
      expect(model.deleteOne).not.toHaveBeenCalled();
      expect(model.updateOne).not.toHaveBeenCalled();
    }
    const output = lines.join('\n');
    expect(output).toContain('ABORT: duplicate documents detected');
    expect(output).toContain('runId=run-1');
    expect(output).toContain('stepId=s1');
    expect(output).toContain('No records were modified or deleted');
  });

  it('verify-only fails when an expected index is not unique', async () => {
    const actionExecution = makeIndexModel([{ name: 'unique_run_step', key: { runId: 1, stepId: 1 }, unique: true }]);
    // WorkflowRun has the key pattern but NOT unique -> verification must fail.
    const workflowRun = makeIndexModel([{ name: 'unique_workflow_item', key: { workflowId: 1, triggerItemId: 1 }, unique: false }]);
    const { logger, error } = makeLogger();

    const result = await runIndexMigration(asModels(actionExecution, workflowRun), { logger, verifyOnly: true });

    expect(result.exitCode).toBe(1);
    expect(result.verified).toEqual([]);
    expect(workflowRun.createIndex).not.toHaveBeenCalled();
    const output = error.mock.calls.map((call) => call[0]).join('\n');
    expect(output).toContain('Verification failed');
    expect(output).toContain('none are unique');
  });

  it('refuses to create over a non-unique index with the same key pattern (does not drop it)', async () => {
    const actionExecution = makeIndexModel([{ name: 'unique_run_step', key: { runId: 1, stepId: 1 }, unique: false }]);
    const workflowRun = makeIndexModel([{ name: 'unique_workflow_item', key: { workflowId: 1, triggerItemId: 1 }, unique: true }]);
    const { logger, error } = makeLogger();

    const result = await runIndexMigration(asModels(actionExecution, workflowRun), { logger });

    expect(result.exitCode).toBe(1);
    expect(actionExecution.createIndex).not.toHaveBeenCalled();
    expect(workflowRun.createIndex).not.toHaveBeenCalled();
    const output = error.mock.calls.map((call) => call[0]).join('\n');
    expect(output).toContain('Refusing to drop or modify it');
  });
});
