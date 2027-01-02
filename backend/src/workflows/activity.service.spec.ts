import { BadRequestException } from '@nestjs/common';
import { Types } from 'mongoose';
import { ActivityService } from './activity.service';

const userId = new Types.ObjectId().toString();
const exec = <T>(value: T) => ({ exec: jest.fn().mockResolvedValue(value) });

function setup(rows: unknown[], workflowAgg: unknown[]) {
  const buckets = { find: jest.fn(() => ({ lean: () => exec(rows) })), updateOne: jest.fn(() => exec({})) };
  const workflows = { aggregate: jest.fn(() => exec(workflowAgg)) };
  const registry = { list: () => [{ key: 'gmail', name: 'Gmail', icon: 'logos:google-gmail' }, { key: 'slack', name: 'Slack', icon: 'logos:slack-icon' }] };
  return { service: new ActivityService(buckets as never, workflows as never, registry as never), buckets };
}

describe('ActivityService', () => {
  it('returns hours, all workflow apps (including unused) and workflow counts', async () => {
    const hour = new Date('2025-01-02T15:00:00Z');
    const { service } = setup(
      [{ hour, tasks: 3, apps: { gmail: 3 } }, { hour: new Date('2025-01-02T16:00:00Z'), tasks: 0, apps: {} }],
      [{ _id: null, total: 4, active: 2, apps: [['gmail', 'slack'], ['gmail']] }],
    );
    const result = await service.activity(userId, '2025-01-02T00:00:00Z', '2025-01-03T00:00:00Z');
    expect(result.hours).toEqual([[hour.getTime(), 3]]);
    expect(result.apps).toEqual([
      { key: 'gmail', name: 'Gmail', icon: 'logos:google-gmail', tasks: 3 },
      { key: 'slack', name: 'Slack', icon: 'logos:slack-icon', tasks: 0 },
    ]);
    expect(result.workflows).toEqual({ active: 2, total: 4 });
  });

  it('rejects inverted or oversized windows', async () => {
    const { service } = setup([], []);
    await expect(service.activity(userId, '2025-01-03T00:00:00Z', '2025-01-02T00:00:00Z')).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.activity(userId, '2025-01-01T00:00:00Z', '2025-03-01T00:00:00Z')).rejects.toBeInstanceOf(BadRequestException);
  });

  it('increments the hour bucket and ignores unsafe app keys', async () => {
    const { service, buckets } = setup([], []);
    await service.recordTask(userId, 'gmail', new Date('2025-01-02T15:42:10Z'));
    expect(buckets.updateOne).toHaveBeenCalledWith(
      { userId: new Types.ObjectId(userId), hour: new Date('2025-01-02T15:00:00Z') },
      { $inc: { tasks: 1, 'apps.gmail': 1 } },
      { upsert: true },
    );
    await service.recordTask(userId, '$bad.key', new Date());
    expect(buckets.updateOne).toHaveBeenCalledTimes(1);
  });
});
