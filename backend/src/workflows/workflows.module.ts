import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { ConnectionsModule } from '../connections/connections.module';
import { IntegrationsModule } from '../integrations/integrations.module';
import { QueueModule } from '../queue/queue.module';
import { TriggerPollProcessor } from './processors/trigger-poll.processor';
import { WorkflowRunProcessor } from './processors/workflow-run.processor';
import { runsWorkers } from './process-role';
import { ActionExecution, ActionExecutionSchema } from './schemas/action-execution.schema';
import { WorkflowRun, WorkflowRunSchema } from './schemas/workflow-run.schema';
import { Workflow, WorkflowSchema } from './schemas/workflow.schema';
import { Folder, FolderSchema } from './schemas/folder.schema';
import { TriggerScheduler } from './trigger-scheduler.service';
import { WorkflowEngine } from './workflow-engine.service';
import { WorkflowsController } from './workflows.controller';
import { WorkflowsService } from './workflows.service';
import { RecoveryScheduler } from './recovery-scheduler.service';
import { FoldersController } from './folders.controller';
import { FoldersService } from './folders.service';
import { ActivityController } from './activity.controller';
import { ActivityService } from './activity.service';
import { UsageBucket, UsageBucketSchema } from './schemas/usage-bucket.schema';

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: Workflow.name, schema: WorkflowSchema },
      { name: Folder.name, schema: FolderSchema },
      { name: WorkflowRun.name, schema: WorkflowRunSchema },
      { name: ActionExecution.name, schema: ActionExecutionSchema },
      { name: UsageBucket.name, schema: UsageBucketSchema },
    ]),
    QueueModule,
    ConnectionsModule,
    IntegrationsModule,
  ],
  controllers: [WorkflowsController, FoldersController, ActivityController],
  providers: [
    TriggerScheduler,
    RecoveryScheduler,
    WorkflowEngine,
    WorkflowsService,
    FoldersService,
    ActivityService,
    // Workers only run where PROCESS_ROLE allows (all | worker).
    ...(runsWorkers() ? [TriggerPollProcessor, WorkflowRunProcessor] : []),
  ],
})
export class WorkflowsModule {}
