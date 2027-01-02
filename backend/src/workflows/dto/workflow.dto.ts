import { Type } from 'class-transformer';
import {
  ArrayMaxSize, IsArray, IsDateString, IsIn, IsInt, IsMongoId, IsObject, IsOptional, IsString, Matches, Max, MaxLength, Min, MinLength, ValidateNested,
} from 'class-validator';

export class WorkflowStepDto {
  @IsString()
  @Matches(/^[a-zA-Z0-9_-]{1,40}$/)
  id!: string;

  @IsString()
  @Matches(/^[a-z0-9_-]{1,64}$/)
  app!: string;

  @IsString()
  @Matches(/^[a-z0-9_-]{1,64}$/)
  operation!: string;

  @IsOptional()
  @IsMongoId()
  connectionId?: string;

  @IsOptional()
  @IsObject()
  input?: Record<string, unknown>;
}

export class CreateWorkflowDto {
  @IsString()
  @MinLength(1)
  @MaxLength(120)
  name!: string;

  @IsOptional()
  @IsMongoId()
  folderId?: string | null;

  /** Omitted (or null) for a draft whose trigger is not set up yet. */
  @IsOptional()
  @ValidateNested()
  @Type(() => WorkflowStepDto)
  trigger?: WorkflowStepDto | null;

  @IsOptional()
  @IsObject()
  canvas?: Record<string, unknown>;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(25)
  @ValidateNested({ each: true })
  @Type(() => WorkflowStepDto)
  steps?: WorkflowStepDto[];

  @IsOptional()
  @IsInt()
  @Min(60)
  @Max(86_400)
  pollIntervalSeconds?: number;
}

export class UpdateWorkflowDto {
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(120)
  name?: string;

  @IsOptional()
  @IsMongoId()
  folderId?: string | null;

  /** `null` clears the definition while a draft is incomplete. */
  @IsOptional()
  @ValidateNested()
  @Type(() => WorkflowStepDto)
  trigger?: WorkflowStepDto | null;

  @IsOptional()
  @IsObject()
  canvas?: Record<string, unknown>;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(25)
  @ValidateNested({ each: true })
  @Type(() => WorkflowStepDto)
  steps?: WorkflowStepDto[];

  @IsOptional()
  @IsInt()
  @Min(60)
  @Max(86_400)
  pollIntervalSeconds?: number;
}

/** Filters for the cross-workflow run history (like Zapier's Zap history). */
export class RunHistoryDto {
  @IsOptional()
  @IsIn(['succeeded', 'failed', 'running', 'blocked'])
  status?: 'succeeded' | 'failed' | 'running' | 'blocked';

  @IsOptional()
  @IsMongoId()
  workflowId?: string;

  /** Comma-separated workflow ids (up to 50). */
  @IsOptional()
  @Matches(/^[a-f0-9]{24}(,[a-f0-9]{24}){0,49}$/)
  workflowIds?: string;

  @IsOptional()
  @IsDateString()
  from?: string;

  @IsOptional()
  @IsDateString()
  to?: string;

  /** Cursor: only runs created before this time. */
  @IsOptional()
  @IsDateString()
  before?: string;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  search?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(50)
  limit?: number;
}

export class ReconcileRunDto {
  @IsIn(['mark_failed', 'retry_step'])
  action!: 'mark_failed' | 'retry_step';
}

export class ListRunsDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}

/** Activity window: the client's local day or month as ISO instants. */
export class ActivityQueryDto {
  @IsDateString({ strict: true })
  from!: string;

  @IsDateString({ strict: true })
  to!: string;
}
