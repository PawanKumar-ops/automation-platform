import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Schema as MongooseSchema, Types } from 'mongoose';
import { WorkflowStep, WorkflowStepSchema } from './workflow.schema';
import { ActionExecutionLease, ActionExecutionLeaseSchema } from './action-execution.schema';

export type RunStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'blocked';
export type StepStatus = 'pending' | 'running' | 'succeeded' | 'failed' | 'skipped' | 'blocked';

@Schema({ _id: false, versionKey: false })
export class RunStep {
  @Prop({ required: true })
  stepId!: string;

  @Prop({ required: true })
  app!: string;

  @Prop({ required: true })
  operation!: string;

  @Prop({ required: true, enum: ['pending', 'running', 'succeeded', 'failed', 'skipped', 'blocked'], default: 'pending' })
  status!: StepStatus;

  @Prop({ default: 0 })
  attempts!: number;

  @Prop({ type: MongooseSchema.Types.Mixed })
  input?: Record<string, unknown>;

  @Prop({ type: MongooseSchema.Types.Mixed })
  output?: Record<string, unknown>;

  @Prop({ maxlength: 1000 })
  error?: string;

  @Prop()
  startedAt?: Date;

  @Prop()
  finishedAt?: Date;
}
export const RunStepSchema = SchemaFactory.createForClass(RunStep);

export type WorkflowRunDocument = HydratedDocument<WorkflowRun>;

@Schema({ timestamps: true, versionKey: false })
export class WorkflowRun {
  createdAt!: Date;
  updatedAt!: Date;

  @Prop({ type: Types.ObjectId, ref: 'Workflow', required: true })
  workflowId!: Types.ObjectId;

  @Prop({ type: Types.ObjectId, ref: 'User', required: true })
  userId!: Types.ObjectId;

  @Prop({ required: true })
  workflowRevision!: number;

  /** Trigger item id; unique per workflow so an event never runs twice. */
  @Prop({ required: true, maxlength: 600 })
  triggerItemId!: string;

  @Prop({ type: MongooseSchema.Types.Mixed, default: {} })
  triggerData!: Record<string, unknown>;

  /** Snapshot of the actions at trigger time, so edits never affect in-flight runs. */
  @Prop({ type: [WorkflowStepSchema], default: [] })
  definition!: WorkflowStep[];

  @Prop({ type: [RunStepSchema], default: [] })
  steps!: RunStep[];

  @Prop({ required: true, enum: ['queued', 'running', 'succeeded', 'failed', 'blocked'], default: 'queued', index: true })
  status!: RunStatus;

  @Prop({ default: false })
  manual!: boolean;

  @Prop({ maxlength: 1000 })
  error?: string;

  @Prop()
  startedAt?: Date;

  @Prop()
  finishedAt?: Date;

  /** Number of times recovery has been attempted for this run. Bounded by MAX_RECOVERY_ATTEMPTS. */
  @Prop({ default: 0 })
  recoveryAttempts!: number;

  /** Atomic claim for recovery scheduling: owner/token + expiry. Prevents competing workers
   * from enqueueing duplicate recovery jobs for the same run. */
  @Prop({ type: ActionExecutionLeaseSchema })
  recoveryClaim?: ActionExecutionLease;
}

export const WorkflowRunSchema = SchemaFactory.createForClass(WorkflowRun);
WorkflowRunSchema.index({ workflowId: 1, triggerItemId: 1 }, { unique: true, name: 'unique_workflow_item' });
WorkflowRunSchema.index({ userId: 1, workflowId: 1, createdAt: -1 }, { name: 'user_workflow_recent' });
// Cross-workflow run history, newest first.
WorkflowRunSchema.index({ userId: 1, createdAt: -1 }, { name: 'user_recent' });
// Lets every poll find runs that were saved but never enqueued without a collection scan.
WorkflowRunSchema.index({ workflowId: 1, status: 1, createdAt: 1 }, { name: 'workflow_status_created' });
// Lets recovery find stuck running runs without a collection scan.
WorkflowRunSchema.index({ status: 1, updatedAt: 1 }, { name: 'workflow_status_updated' });
// Run history retention (default 30 days). Change and re-create the index to adjust.
WorkflowRunSchema.index({ createdAt: 1 }, { expireAfterSeconds: 30 * 24 * 3600, name: 'run_retention' });
