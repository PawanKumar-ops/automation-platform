import { Controller, Get, Header, Query, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { CurrentUser } from '../auth/decorators/current-user/current-user.decorator';
import type { AuthenticatedRequestUser } from '../auth/decorators/current-user/current-user.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth/jwt-auth.guard';
import { ActivityService } from './activity.service';
import { ActivityQueryDto } from './dto/workflow.dto';

@Controller('activity')
@UseGuards(JwtAuthGuard)
export class ActivityController {
  constructor(private readonly activity: ActivityService) {}

  /** Task usage between two instants (the client's local week or month). */
  @Get()
  // Tapping through days/months issues quick, cheap reads; allow more than the global default.
  @Throttle({ default: { limit: 120, ttl: 60_000 } })
  @Header('Cache-Control', 'private, max-age=30')
  get(@CurrentUser() user: AuthenticatedRequestUser, @Query() query: ActivityQueryDto) {
    return this.activity.activity(user.userId, query.from, query.to);
  }
}
