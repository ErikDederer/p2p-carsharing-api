import { Controller, Get } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { type User } from '@prisma/client';
import { CurrentUser } from 'src/common/decorator/current-user.decorator';
import { PayoutsRepository } from './payouts.repository';

@ApiTags('Payouts')
@ApiBearerAuth()
@Controller('payouts')
export class PayoutsController {
  constructor(private readonly payoutsRepo: PayoutsRepository) {}

  @Get()
  @ApiOperation({ summary: "Get the current owner's payout history" })
  getMyPayouts(@CurrentUser() user: User) {
    return this.payoutsRepo.findByOwnerId(user.id);
  }
}
