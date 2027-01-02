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
  private appInfo?: Map<string, { name: string; icon: string | null }>;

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
      // One pass over the user's workflows: counts plus every app they use (trigger and actions).
      this.workflows.aggregate<{ _id: null; total: number; active: number; apps: string[][] }>([
        { $match: { userId: owner } },
        { $project: { status: 1, apps: { $setUnion: [
          { $cond: [{ $ifNull: ['$trigger.app', false] }, ['$trigger.app'], []] },
          { $ifNull: ['$steps.app', []] },
        ] } } },
        { $group: {
          _id: null,
          total: { $sum: 1 },
          active: { $sum: { $cond: [{ $eq: ['$status', 'active'] }, 1, 0] } },
          apps: { $addToSet: '$apps' },
        } },
      ]).exec(),
    ]);

    const perApp = new Map<string, number>();
    // Every app used in a workflow is listed, even before it has consumed a task.
    for (const app of (counts[0]?.apps ?? []).flat()) if (typeof app === 'string' && app) perApp.set(app, 0);
    const hours: [number, number][] = [];
    for (const row of rows) {
      if (!row.tasks) continue;
      hours.push([row.hour.getTime(), row.tasks]);
      for (const [key, n] of Object.entries(row.apps ?? {})) perApp.set(key, (perApp.get(key) ?? 0) + n);
    }
    const info = this.appCatalog();
    const apps = [...perApp.entries()]
      .map(([key, tasks]) => ({ key, name: info.get(key)?.name ?? key, icon: info.get(key)?.icon ?? null, tasks }))
      .sort((a, b) => b.tasks - a.tasks || a.name.localeCompare(b.name));
    return { hours, apps, workflows: { active: counts[0]?.active ?? 0, total: counts[0]?.total ?? 0 } };
  }

  private appCatalog() {
    this.appInfo ??= new Map(this.registry.list().map((app) => [app.key, { name: app.name, icon: app.icon ?? null }]));
    return this.appInfo;
  }
}
