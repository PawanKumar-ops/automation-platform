import { Controller, Get, Header, Query, UseGuards } from '@nestjs/common';
import { CurrentUser } from '../auth/decorators/current-user/current-user.decorator';
import type { AuthenticatedRequestUser } from '../auth/decorators/current-user/current-user.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth/jwt-auth.guard';
import { ActivityService } from './activity.service';

@Controller('activity')
@UseGuards(JwtAuthGuard)
export class ActivityController {
  constructor(private readonly activity: ActivityService) {}

  /** Task usage between two instants (the client's local week or month). */
  @Get()
  @Header('Cache-Control', 'private, max-age=30')
  get(@CurrentUser() user: AuthenticatedRequestUser, @Query('from') from: string, @Query('to') to: string) {
    return this.activity.activity(user.userId, from, to);
  }
}
