import { Controller, Get, HttpCode, HttpStatus, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { AuthUser } from 'src/auth/auth.types';
import { CurrentUser } from 'src/common/decorator/current-user.decorator';
import { ConnectService } from './connect.service';

@ApiTags('Connect')
@ApiBearerAuth()
@Controller('connect')
export class ConnectController {
  constructor(private readonly connectService: ConnectService) {}

  @Post('onboarding-link')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Get a Stripe Express onboarding link for the current owner',
  })
  createOnboardingLink(@CurrentUser() user: AuthUser) {
    return this.connectService.createOnboardingLink(user.id, user.email);
  }

  @Get('status')
  @ApiOperation({ summary: "Get the current owner's Stripe Connect status" })
  getStatus(@CurrentUser() user: AuthUser) {
    return this.connectService.getStatus(user.id);
  }
}
