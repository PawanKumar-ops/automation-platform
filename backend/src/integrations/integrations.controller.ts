import { Body, Controller, Get, HttpCode, Param, Post, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { CurrentUser } from '../auth/decorators/current-user/current-user.decorator';
import type { AuthenticatedRequestUser } from '../auth/decorators/current-user/current-user.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth/jwt-auth.guard';
import {
  listDrives, listSpreadsheets, listWorksheetHeaders, listWorksheets,
} from '../engine/apps/google/sheets.app';
import { AppRegistry } from '../engine/core/app-registry';
import { StepTestDto } from './dto/step-test.dto';
import { interactive } from './http-errors';
import { StepRunner } from './step-runner.service';

/** Integration catalog: what every installed app can do. */
@Controller('integrations')
@UseGuards(JwtAuthGuard)
export class IntegrationsController {
  constructor(private readonly registry: AppRegistry, private readonly runner: StepRunner) {}

  @Get()
  list() {
    return this.registry.catalog();
  }

  @Get(':app')
  get(@Param('app') app: string) {
    return this.registry.catalog().find((item) => item.key === app) ?? this.registry.getApp(app);
  }

  /** Lists drives available to the selected Google Sheets connection. */
  @Post('google_sheets/drives')
  @HttpCode(200)
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  sheetsDrives(@CurrentUser() user: AuthenticatedRequestUser, @Body() body: StepTestDto) {
    return interactive(async () => {
      const auth = await this.runner.getAppAuth(user.userId, 'google_sheets', body.connectionId);
      return listDrives(auth);
    });
  }

  /** Lists accessible Google Spreadsheets (with optional drive, search, and pagination). */
  @Post('google_sheets/spreadsheets')
  @HttpCode(200)
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  sheetsSpreadsheets(@CurrentUser() user: AuthenticatedRequestUser, @Body() body: StepTestDto) {
    return interactive(async () => {
      const auth = await this.runner.getAppAuth(user.userId, 'google_sheets', body.connectionId);
      const input = body.input ?? {};
      return listSpreadsheets(auth, {
        driveId: typeof input.driveId === 'string' ? input.driveId : undefined,
        pageToken: typeof input.pageToken === 'string' ? input.pageToken : undefined,
        search: typeof input.search === 'string' ? input.search : undefined,
        pageSize: typeof input.pageSize === 'number' ? input.pageSize : undefined,
      });
    });
  }

  /** Lists worksheets for a selected spreadsheet. */
  @Post('google_sheets/worksheets')
  @HttpCode(200)
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  sheetsWorksheets(@CurrentUser() user: AuthenticatedRequestUser, @Body() body: StepTestDto) {
    return interactive(async () => {
      const auth = await this.runner.getAppAuth(user.userId, 'google_sheets', body.connectionId);
      return listWorksheets(auth, body.input?.spreadsheetId);
    });
  }

  /** Reads row 1 column headers for a selected spreadsheet and worksheet. */
  @Post('google_sheets/headers')
  @HttpCode(200)
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  sheetsHeaders(@CurrentUser() user: AuthenticatedRequestUser, @Body() body: StepTestDto) {
    return interactive(async () => {
      const auth = await this.runner.getAppAuth(user.userId, 'google_sheets', body.connectionId);
      return listWorksheetHeaders(auth, body.input?.spreadsheetId, body.input?.sheetName);
    });
  }

  /** Dynamic dropdown choices (calendars, worksheets, labels, folders...). */
  @Post(':app/options/:loader')
  @HttpCode(200)
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  options(@CurrentUser() user: AuthenticatedRequestUser, @Param('app') app: string, @Param('loader') loader: string, @Body() body: StepTestDto) {
    return interactive(() => this.runner.loadOptions(user.userId, app, loader, body.connectionId, body.input ?? {}));
  }

  /** Fetches recent real items for a trigger without starting anything (the builder "Test" tab). */
  @Post(':app/triggers/:trigger/test')
  @HttpCode(200)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  testTrigger(@CurrentUser() user: AuthenticatedRequestUser, @Param('app') app: string, @Param('trigger') trigger: string, @Body() body: StepTestDto) {
    return interactive(async () => {
      const items = await this.runner.poll(user.userId, { app, operation: trigger, connectionId: body.connectionId, input: body.input });
      const sample = this.registry.getTrigger(app, trigger).trigger.sample;
      return { items: items.slice(0, 3), usedSample: items.length === 0, sample };
    });
  }
}
