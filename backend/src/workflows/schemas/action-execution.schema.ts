import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Schema as MongooseSchema, Types } from 'mongoose';

export type ActionExecutionState = 'pending' | 'executing' | 'succeeded' | 'failed' | 'outcome_unknown';

export type ActionReconcileStatus =
  | 'not_required'
  | 'pending'
  | 'in_progress'
  | 'resolved'
  | 'unresolved';

@Schema({ _id: false })
export class ActionExecutionLease {
  @Prop()
  owner?: string;

  @Prop()
  until?: Date;

  /** Fencing value; guards terminal writes against stale workers. */
  @Prop({ default: 0 })
  fence!: number;
}
export const ActionExecutionLeaseSchema = SchemaFactory.createForClass(ActionExecutionLease);

@Schema({ _id: false })
export class ActionExecutionError {
  @Prop({ required: true })
  message!: string;

  @Prop()
  code?: string;

  @Prop({ default: false })
  retryable!: boolean;
}
export const ActionExecutionErrorSchema = SchemaFactory.createForClass(ActionExecutionError);

@Schema({ _id: false })
export class ActionExecutionReconcile {
  @Prop({ required: true, enum: ['not_required', 'pending', 'in_progress', 'resolved', 'unresolved'], default: 'not_required' })
  status!: ActionReconcileStatus;

  @Prop({ default: 0 })
  attempts!: number;

  @Prop()
  lastCheckedAt?: Date;

  @Prop()
  method?: string;

  @Prop()
  resolvedAt?: Date;
}
export const ActionExecutionReconcileSchema = SchemaFactory.createForClass(ActionExecutionReconcile);

export type ActionExecutionDocument = HydratedDocument<ActionExecution>;

/**
 * One document per logical workflow step execution, keyed by (runId, stepId).
 * The attempt count is local bookkeeping and is deliberately NOT part of the
 * logical idempotency key (`${runId}:${stepId}`), so retries share a single
 * provider-facing identity. A manual replay run receives a new runId and thus a
 * new action identity.
 */
@Schema({ timestamps: true, versionKey: false })
export class ActionExecution {
  @Prop({ type: Types.ObjectId, ref: 'WorkflowRun', required: true })
  runId!: Types.ObjectId;

  @Prop({ required: true })
  stepId!: string;

  /** Stable logical idempotency key: `${runId}:${stepId}`. Never includes the attempt count. */
  @Prop({ required: true })
  idempotencyKey!: string;

  /** App key, e.g. `gmail`. */
  @Prop({ required: true })
  provider!: string;

  /** Action/trigger operation, e.g. `send_email`. */
  @Prop({ required: true })
  operation!: string;

  @Prop({ required: true, enum: ['pending', 'executing', 'succeeded', 'failed', 'outcome_unknown'], default: 'pending' })
  state!: ActionExecutionState;

  /** Local attempt counter. Bookkeeping only; not part of the provider idempotency key. */
  @Prop({ default: 0 })
  attemptCount!: number;

  /** Set when dispatch may have reached the provider; distinguishes "never dispatched" from "outcome unknown". */
  @Prop()
  dispatchMayHaveStartedAt?: Date;

  @Prop({ type: ActionExecutionLeaseSchema })
  lease?: ActionExecutionLease;

  /** Provider artifact id (event id, file id, message id, sheet range/row), once known. */
  @Prop()
  providerReference?: string;

  /**
   * Provider output. Kept as Mixed to match the existing WorkflowRun step-output
   * convention; writers should apply the same limitSize sanitization
   * (256 KB, truncated to {_truncated, preview}) before persisting.
   */
  @Prop({ type: MongooseSchema.Types.Mixed })
  output?: Record<string, unknown>;

  @Prop({ type: ActionExecutionErrorSchema })
  error?: ActionExecutionError;

  @Prop({ type: ActionExecutionReconcileSchema })
  reconcile?: ActionExecutionReconcile;

  /** Optional retention hint. No TTL index; unresolved records are not auto-deleted. */
  @Prop()
  expiresAt?: Date;
}

export const ActionExecutionSchema = SchemaFactory.createForClass(ActionExecution);

// The only index: one logical action per (runId, stepId).
ActionExecutionSchema.index({ runId: 1, stepId: 1 }, { unique: true, name: 'unique_run_step' });