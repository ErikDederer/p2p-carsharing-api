import { Controller, Get } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { HealthService } from './health.service';
import { Public } from '../common/decorator/public.decorator';
import { SkipThrottle } from '@nestjs/throttler';

@ApiTags('Health')
@SkipThrottle({ global: true, auth: true })
@Controller('health')
export class HealthController {
  constructor(private readonly healthService: HealthService) {}

  @Public()
  @Get()
  @ApiOperation({ summary: 'Liveness probe' })
  check() {
    return this.healthService.check();
  }
}
