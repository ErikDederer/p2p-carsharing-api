import {
  Body,
  Controller,
  Param,
  ParseUUIDPipe,
  Patch,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { UserRole } from '@prisma/client';
import { Roles } from 'src/common/decorator/roles.decorator';
import { RolesGuard } from 'src/common/guards/roles.guard';
import { DepositsService } from 'src/deposits/deposits.service';
import { CaptureDepositDto } from './dto/capture-deposit.dto';

@ApiTags('Admin — Deposits')
@ApiBearerAuth()
@UseGuards(RolesGuard)
@Roles(UserRole.admin)
@Controller('admin/deposits')
export class AdminDepositsController {
  constructor(private readonly depositsService: DepositsService) {}

  // :bookingId, same reasoning as /admin/payouts/:bookingId/hold — that's
  // what a support tool actually has on hand.
  @Patch(':bookingId/capture')
  @ApiOperation({ summary: 'Capture some or all of a deposit for damages' })
  capture(
    @Param('bookingId', ParseUUIDPipe) bookingId: string,
    @Body() dto: CaptureDepositDto,
  ) {
    return this.depositsService.captureForDamage(bookingId, dto.amount);
  }
}
