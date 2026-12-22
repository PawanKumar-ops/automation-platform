import { ActionExecutionSchema } from './action-execution.schema';

interface IndexEntry {
  fields: Record<string, 1 | -1>;
  options: Record<string, unknown>;
}

function findIndex(fields: Record<string, 1 | -1>): IndexEntry {
  const entry = ActionExecutionSchema.indexes().find(([keys]) => {
    const o = keys as Record<string, 1 | -1>;
    return Object.keys(o).length === Object.keys(fields).length && Object.keys(fields).every((k) => o[k] === fields[k]);
  });
  if (!entry) throw new Error(`Missing index on ${JSON.stringify(fields)}`);
  const [keys, options] = entry as [Record<string, 1 | -1>, Record<string, unknown>];
  return { fields: keys, options };
}

const p = (name: string) => ActionExecutionSchema.path(name) as any;
const topRequired = (name: string) => ActionExecutionSchema.requiredPaths().includes(name);

describe('ActionExecution schema', () => {
  it('has exactly one unique compound index on (runId, stepId)', () => {
    expect(ActionExecutionSchema.indexes()).toHaveLength(1);
    const { fields, options } = findIndex({ runId: 1, stepId: 1 });
    expect(fields).toEqual({ runId: 1, stepId: 1 });
    expect(options.unique).toBe(true);
    expect(options.name).toBe('unique_run_step');
  });

  it('requires the identity fields (runId, stepId, idempotencyKey, provider, operation, state)', () => {
    for (const field of ['runId', 'stepId', 'idempotencyKey', 'provider', 'operation', 'state']) {
      expect(topRequired(field)).toBe(true);
    }
  });

  it('defines the state enum with pending default', () => {
    expect(p('state').enumValues).toEqual(['pending', 'executing', 'succeeded', 'failed', 'outcome_unknown']);
    expect(p('state').defaultValue).toBe('pending');
  });

  it('defaults attemptCount to 0', () => {
    expect(p('attemptCount').defaultValue).toBe(0);
  });

  it('defines the nested lease with fence default 0 and optional owner/until', () => {
    expect(p('lease.fence').defaultValue).toBe(0);
    expect(p('lease.owner').instance).toBe('String');
    expect(p('lease.owner').isRequired).toBeFalsy();
    expect(p('lease.until').instance).toBe('Date');
  });

  it('defines provider and operation as required strings', () => {
    expect(p('provider').instance).toBe('String');
    expect(p('operation').instance).toBe('String');
    expect(topRequired('provider')).toBe(true);
    expect(topRequired('operation')).toBe(true);
  });

  it('makes dispatchMayHaveStartedAt and expiresAt optional dates', () => {
    expect(p('dispatchMayHaveStartedAt').instance).toBe('Date');
    expect(p('expiresAt').instance).toBe('Date');
    expect(topRequired('dispatchMayHaveStartedAt')).toBe(false);
    expect(topRequired('expiresAt')).toBe(false);
  });

  it('defines the reconciliation enum, defaults, and optional timestamps', () => {
    expect(p('reconcile.status').enumValues).toEqual(['not_required', 'pending', 'in_progress', 'resolved', 'unresolved']);
    expect(p('reconcile.status').defaultValue).toBe('not_required');
    expect(p('reconcile.attempts').defaultValue).toBe(0);
    expect(p('reconcile.lastCheckedAt').instance).toBe('Date');
    expect(p('reconcile.resolvedAt').instance).toBe('Date');
  });

  it('stores output as Mixed and error as a typed subdocument', () => {
    expect(p('output').instance).toBe('Mixed');
    expect(p('error').instance).toBe('Embedded');
    expect(p('error.message').isRequired).toBe(true);
    expect(p('error.code').instance).toBe('String');
    expect(p('error.retryable').defaultValue).toBe(false);
  });

  it('uses timestamps and disables the version key', () => {
    expect(ActionExecutionSchema.options.timestamps).toBe(true);
    expect(ActionExecutionSchema.options.versionKey).toBe(false);
  });
});