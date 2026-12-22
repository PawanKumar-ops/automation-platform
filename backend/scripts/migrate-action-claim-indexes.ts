import 'reflect-metadata';
import mongoose, { Model } from 'mongoose';
import { ActionExecution, ActionExecutionSchema } from '../src/workflows/schemas/action-execution.schema';
import { WorkflowRun, WorkflowRunSchema } from '../src/workflows/schemas/workflow-run.schema';

interface IndexSpec {
  modelName: string;
  keys: Record<string, 1>;
  name: string;
}

const ACTION_EXECUTION_SPEC: IndexSpec = { modelName: 'ActionExecution', keys: { runId: 1, stepId: 1 }, name: 'unique_run_step' };
const WORKFLOW_RUN_SPEC: IndexSpec = { modelName: 'WorkflowRun', keys: { workflowId: 1, triggerItemId: 1 }, name: 'unique_workflow_item' };

export interface MigrationLogger {
  log(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export interface MigrationModels {
  actionExecution: Model<any>;
  workflowRun: Model<any>;
}

export interface MigrationResult {
  exitCode: 0 | 1;
  duplicatesFound: boolean;
  created: string[];
  verified: string[];
}

export class MigrationError extends Error {}

function sameKeyPattern(actual: Record<string, unknown> | undefined, expected: Record<string, number>): boolean {
  if (!actual) return false;
  const actualKeys = Object.keys(actual).sort();
  const expectedKeys = Object.keys(expected).sort();
  if (actualKeys.length !== expectedKeys.length) return false;
  return expectedKeys.every((key) => actual[key] === expected[key]);
}

function formatKeys(keys: Record<string, number>): string {
  return `{ ${Object.entries(keys).map(([field, direction]) => `${field}: ${direction}`).join(', ')} }`;
}

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function groupByKeys(keys: Record<string, unknown>): Record<string, string> {
  const id: Record<string, string> = {};
  for (const field of Object.keys(keys)) id[field] = `$${field}`;
  return id;
}

export async function countDuplicateGroups(model: Model<any>, keys: Record<string, unknown>): Promise<number> {
  const [result] = await model.aggregate([
    { $group: { _id: groupByKeys(keys), count: { $sum: 1 } } },
    { $match: { count: { $gt: 1 } } },
    { $count: 'total' },
  ]).exec();
  return (result as { total?: number } | undefined)?.total ?? 0;
}

export interface DuplicateGroup {
  key: Record<string, unknown>;
  count: number;
  sampleIds: string[];
}

export async function listDuplicateGroups(
  model: Model<any>,
  keys: Record<string, unknown>,
  limit: number,
): Promise<DuplicateGroup[]> {
  const rows = await model.aggregate([
    { $group: { _id: groupByKeys(keys), count: { $sum: 1 }, docs: { $push: '$_id' } } },
    { $match: { count: { $gt: 1 } } },
    { $sort: { count: -1 } },
    { $limit: limit },
  ]).exec();
  return rows.map((row) => ({
    key: (row._id ?? {}) as Record<string, unknown>,
    count: row.count as number,
    sampleIds: (row.docs ?? []).slice(0, 3).map((id: unknown) => String(id)),
  }));
}

function formatDuplicateGroup(group: DuplicateGroup, label: string): string {
  const key = Object.keys(group.key).map((field) => `${field}=${String(group.key[field])}`).join(', ');
  return `  [${label}] { ${key} } count=${group.count} exampleIds=${group.sampleIds.join(', ')}`;
}

export async function ensureUniqueIndex(model: Model<any>, spec: IndexSpec): Promise<{ created: boolean; indexName: string }> {
  const indexes = await model.listIndexes();
  const alreadyUnique = indexes.find((index) => index.unique === true && sameKeyPattern(index.key as Record<string, unknown>, spec.keys));
  if (alreadyUnique) return { created: false, indexName: alreadyUnique.name };

  // An index with our name or key pattern exists but is not unique (or has
  // different keys under our name). Refuse to drop/modify it: the task forbids
  // dropping unrelated indexes and silently modifying schema state.
  const conflicting = indexes.find((index) => index.name === spec.name || sameKeyPattern(index.key as Record<string, unknown>, spec.keys));
  if (conflicting) {
    throw new MigrationError(
      `Cannot create unique index "${spec.name}" on ${spec.modelName}: an index with the same name or key pattern already exists but is not unique ` +
        `(name=${conflicting.name}, key=${JSON.stringify(conflicting.key)}, unique=${conflicting.unique}). ` +
        'Refusing to drop or modify it; resolve manually and rerun.',
    );
  }

  try {
    // `createIndex` exists on the runtime Model but is not present on every
    // mongoose Model typings version; cast to the structural signature.
    const creator = model as unknown as { createIndex(keys: Record<string, number>, options: Record<string, unknown>): Promise<unknown> };
    await creator.createIndex(spec.keys, { unique: true, name: spec.name });
    return { created: true, indexName: spec.name };
  } catch (error) {
    throw new MigrationError(`Failed to create unique index "${spec.name}" on ${spec.modelName}: ${describeError(error)}`);
  }
}

export async function verifyUniqueIndex(model: Model<any>, spec: IndexSpec): Promise<string> {
  const indexes = await model.listIndexes();
  const unique = indexes.find((index) => index.unique === true && sameKeyPattern(index.key as Record<string, unknown>, spec.keys));
  if (unique) return unique.name;

  const withKeys = indexes.filter((index) => sameKeyPattern(index.key as Record<string, unknown>, spec.keys));
  const detail = withKeys.length
    ? `index/indices with these keys exist but none are unique: ${withKeys.map((index) => `${index.name}(unique=${index.unique})`).join(', ')}`
    : 'no index with these keys exists';
  throw new MigrationError(`Verification failed for ${spec.modelName}: expected a unique index on ${formatKeys(spec.keys)}. ${detail}.`);
}

const defaultLogger: MigrationLogger = {
  log: (message) => process.stdout.write(`${message}\n`),
  warn: (message) => process.stderr.write(`WARN: ${message}\n`),
  error: (message) => process.stderr.write(`ERROR: ${message}\n`),
};

export async function runIndexMigration(
  models: MigrationModels,
  opts: { verifyOnly?: boolean; logger?: MigrationLogger; duplicateSampleLimit?: number } = {},
): Promise<MigrationResult> {
  const { actionExecution, workflowRun } = models;
  const { verifyOnly = false, duplicateSampleLimit = 100 } = opts;
  const logger: MigrationLogger = opts.logger ?? defaultLogger;

  // 1. Duplicate detection always runs before any index work. Abort (non-zero)
  // without modifying or deleting anything if duplicates exist.
  logger.log('Checking for duplicate documents before index creation...');
  const actionDuplicates = await countDuplicateGroups(actionExecution, ACTION_EXECUTION_SPEC.keys);
  const runDuplicates = await countDuplicateGroups(workflowRun, WORKFLOW_RUN_SPEC.keys);

  if (actionDuplicates > 0 || runDuplicates > 0) {
    logger.error('ABORT: duplicate documents detected. No records were modified or deleted.');
    if (actionDuplicates > 0) {
      logger.error(`  ActionExecution: ${actionDuplicates} duplicate (runId, stepId) group(s):`);
      for (const group of await listDuplicateGroups(actionExecution, ACTION_EXECUTION_SPEC.keys, duplicateSampleLimit)) {
        logger.error(formatDuplicateGroup(group, 'runId/stepId'));
      }
    }
    if (runDuplicates > 0) {
      logger.error(`  WorkflowRun: ${runDuplicates} duplicate (workflowId, triggerItemId) group(s):`);
      for (const group of await listDuplicateGroups(workflowRun, WORKFLOW_RUN_SPEC.keys, duplicateSampleLimit)) {
        logger.error(formatDuplicateGroup(group, 'workflowId/triggerItemId'));
      }
    }
    logger.error('Resolve duplicates manually, then rerun. Migration made no changes.');
    return { exitCode: 1, duplicatesFound: true, created: [], verified: [] };
  }
  logger.log('No duplicate documents found.');

  if (verifyOnly) {
    const verified: string[] = [];
    try {
      verified.push(await verifyUniqueIndex(actionExecution, ACTION_EXECUTION_SPEC));
      verified.push(await verifyUniqueIndex(workflowRun, WORKFLOW_RUN_SPEC));
    } catch (error) {
      logger.error(`Verification failed: ${describeError(error)}`);
      return { exitCode: 1, duplicatesFound: false, created: [], verified: [] };
    }
    logger.log(`Verified unique indexes: ${verified.join(', ')}`);
    return { exitCode: 0, duplicatesFound: false, created: [], verified };
  }

  // 2. Create only the two missing unique indexes via the Model API. Never
  // syncIndexes()/createIndexes(): those would drop/alter unrelated indexes.
  const created: string[] = [];
  try {
    const action = await ensureUniqueIndex(actionExecution, ACTION_EXECUTION_SPEC);
    if (action.created) created.push(`ActionExecution.${action.indexName}`);
    const run = await ensureUniqueIndex(workflowRun, WORKFLOW_RUN_SPEC);
    if (run.created) created.push(`WorkflowRun.${run.indexName}`);
  } catch (error) {
    logger.error(`Index creation failed: ${describeError(error)}`);
    return { exitCode: 1, duplicatesFound: false, created, verified: [] };
  }

  // 3. Verify each index exists with the expected keys and unique: true.
  const verified: string[] = [];
  try {
    verified.push(await verifyUniqueIndex(actionExecution, ACTION_EXECUTION_SPEC));
    verified.push(await verifyUniqueIndex(workflowRun, WORKFLOW_RUN_SPEC));
  } catch (error) {
    logger.error(`Verification failed after creation: ${describeError(error)}`);
    return { exitCode: 1, duplicatesFound: false, created, verified: [] };
  }

  logger.log(created.length > 0 ? `Created missing indexes: ${created.join(', ')}` : 'All required unique indexes already present.');
  logger.log(`Verified unique indexes: ${verified.join(', ')}`);
  return { exitCode: 0, duplicatesFound: false, created, verified };
}

function databaseName(connection: mongoose.Connection): string {
  try {
    return (connection as unknown as { db?: { databaseName?: string } }).db?.databaseName ?? '(unknown)';
  } catch {
    return '(unknown)';
  }
}

async function main(): Promise<void> {
  const uri = process.env.MONGODB_URI?.trim();
  if (!uri) {
    process.stderr.write('MONGODB_URI is required to manage action-claim indexes.\n');
    process.exitCode = 1;
    return;
  }

  const verifyOnly = process.argv.includes('--verify-only');
  const logger: MigrationLogger = {
    log: (message) => process.stdout.write(`${message}\n`),
    warn: (message) => process.stderr.write(`WARN: ${message}\n`),
    error: (message) => process.stderr.write(`ERROR: ${message}\n`),
  };

  const connection = await mongoose.createConnection(uri).asPromise();
  try {
    const actionExecution = connection.model(ActionExecution.name, ActionExecutionSchema);
    const workflowRun = connection.model(WorkflowRun.name, WorkflowRunSchema);
    logger.log(`Target database: ${databaseName(connection)} (${verifyOnly ? 'verify-only' : 'migrate'})`);
    const result = await runIndexMigration({ actionExecution, workflowRun }, { verifyOnly, logger });
    process.exitCode = result.exitCode;
  } catch (error) {
    logger.error(`Migration failed: ${describeError(error)}`);
    process.exitCode = 1;
  } finally {
    await connection.close();
  }
}

if (require.main === module) {
  main().catch(() => {
    process.exitCode = 1;
  });
}
