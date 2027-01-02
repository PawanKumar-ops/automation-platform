import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Types } from 'mongoose';

export type UsageBucketDocument = HydratedDocument<UsageBucket>;

/**
 * Pre-aggregated task usage: one small document per user per UTC hour.
 * Every successful action step increments `tasks` and `apps.<appKey>` with a single
 * upsert, so the Activity screen reads at most ~744 tiny documents per month via one
 * index range scan instead of scanning run history (which expires after 30 days).
 */
@Schema({ versionKey: false, collection: 'usage_buckets' })
export class UsageBucket {
  @Prop({ type: Types.ObjectId, ref: 'User', required: true })
  userId!: Types.ObjectId;

  /** Start of the UTC hour. */
  @Prop({ required: true })
  hour!: Date;

  @Prop({ default: 0 })
  tasks!: number;

  /** Task count per app key, e.g. { gmail: 3 }. */
  @Prop({ type: Object, default: {} })
  apps!: Record<string, number>;
}

export const UsageBucketSchema = SchemaFactory.createForClass(UsageBucket);
// Upsert target and the Activity range query; covers both.
UsageBucketSchema.index({ userId: 1, hour: 1 }, { unique: true, name: 'user_hour' });
// Keep a little over a year (the Months view shows the current year).
UsageBucketSchema.index({ hour: 1 }, { expireAfterSeconds: 400 * 24 * 3600, name: 'usage_retention' });
