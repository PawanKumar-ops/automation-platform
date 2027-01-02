import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { AppRegistry } from '../engine/core/app-registry';
import { Workflow } from './schemas/workflow.schema';
import { UsageBucket } from './schemas/usage-bucket.schema';

const HOUR_MS = 3600 * 1000;
/** Longest range one request may read: a 31-day month plus timezone slack. */
const MAX_RANGE_MS = 33 * 24 * HOUR_MS;
const APP_KEY = /^[a-z0-9_-]{1,64}$/i;

export type ActivityResponse = {
  /** Non-empty hours only: [hour start epoch ms, tasks]. */
  hours: [number, number][];
  apps: { key: string; name: string; icon: string | null; tasks: number }[];
  workflows: { active: number; total: number };
};

@Injectable()
export class ActivityService {
  private readonly logger = new Logger(ActivityService.name);

  constructor(
    @InjectModel(UsageBucket.name) private readonly buckets: Model<UsageBucket>,
    @InjectModel(Workflow.name) private readonly workflows: Model<Workflow>,
    private readonly registry: AppRegistry,
  ) {}

  /** Count one task for the app. Fail-open: usage stats must never break a run. */
  async recordTask(userId: Types.ObjectId | string, app: string, at = new Date()): Promise<void> {
    if (!APP_KEY.test(app)) return;
    const hour = new Date(Math.floor(at.getTime() / HOUR_MS) * HOUR_MS);
    try {
      await this.buckets.updateOne(
        { userId: new Types.ObjectId(String(userId)), hour },
        { $inc: { tasks: 1, [`apps.${app}`]: 1 } },
        { upsert: true },
      ).exec();
    } catch (error) {
      this.logger.warn(`Usage increment failed for user ${String(userId)}: ${(error as Error).message}`);
    }
  }

  async activity(userId: string, fromRaw: string, toRaw: string): Promise<ActivityResponse> {
    const from = new Date(fromRaw);
    const to = new Date(toRaw);
    if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || to <= from || to.getTime() - from.getTime() > MAX_RANGE_MS) {
      throw new BadRequestException('from and to must be ISO dates less than 33 days apart');
    }
    const owner = new Types.ObjectId(userId);
    // Hour buckets are UTC; include any hour that overlaps the local range.
    const start = new Date(Math.floor(from.getTime() / HOUR_MS) * HOUR_MS);
    const [rows, counts] = await Promise.all([
      this.buckets.find({ userId: owner, hour: { $gte: start, $lt: to } }, { _id: 0, hour: 1, tasks: 1, apps: 1 }).lean().exec(),
      this.workflows.aggregate<{ _id: null; total: number; active: number }>([
        { $match: { userId: owner } },
        { $group: { _id: null, total: { $sum: 1 }, active: { $sum: { $cond: [{ $eq: ['$status', 'active'] }, 1, 0] } } } },
      ]).exec(),
    ]);

    const perApp = new Map<string, number>();
    const hours: [number, number][] = [];
    for (const row of rows) {
      if (!row.tasks) continue;
      hours.push([row.hour.getTime(), row.tasks]);
      for (const [key, n] of Object.entries(row.apps ?? {})) perApp.set(key, (perApp.get(key) ?? 0) + n);
    }
    const apps = [...perApp.entries()].filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]).map(([key, tasks]) => {
      const def = this.registry.list().find((app) => app.key === key);
      return { key, name: def?.name ?? key, icon: def?.icon ?? null, tasks };
    });
    return { hours, apps, workflows: { active: counts[0]?.active ?? 0, total: counts[0]?.total ?? 0 } };
  }
}
