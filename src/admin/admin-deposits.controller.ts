import {
  Body,
  Controller,
  Get,
  HttpCode,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { UserRole } from '@prisma/client';
import { Roles } from 'src/common/decorator/roles.decorator';
import { RolesGuard } from 'src/common/guards/roles.guard';
import { DepositsService } from 'src/deposits/deposits.service';
import { DepositsRepository } from 'src/deposits/deposits.repository';
import { CurrentUser } from 'src/common/decorator/current-user.decorator';
import type { AuthUser } from 'src/auth/auth.types';
import { CaptureDepositDto } from './dto/capture-deposit.dto';

@ApiTags('Admin — Deposits')
@ApiBearerAuth()
@UseGuards(RolesGuard)
@Roles(UserRole.admin)
@Controller('admin/deposits')
export class AdminDepositsController {
  constructor(
    private readonly depositsService: DepositsService,
    private readonly depositsRepo: DepositsRepository,
  ) {}

  // :bookingId, same reasoning as /admin/payouts/:bookingId/hold — that's
  // what a support tool actually has on hand.
  @Patch(':bookingId/capture')
  @ApiOperation({
    summary: 'Keep some or all of a deposit for damages',
    description:
      'Only for IN_PROGRESS / COMPLETED bookings. amount in cents (1..deposit), reason required; the rest is returned to the renter. Recorded in the deposit audit trail with the admin id. Put the payout on hold first (PATCH /admin/payouts/:bookingId/hold) so the deposit is not released while the claim is reviewed.',
  })
  capture(
    @Param('bookingId', ParseUUIDPipe) bookingId: string,
    @Body() dto: CaptureDepositDto,
    @CurrentUser() admin: AuthUser,
  ) {
    return this.depositsService.captureForDamage(
      bookingId,
      dto.amount,
      dto.reason,
      admin.id,
    );
  }

  @Get('problems')
  @ApiOperation({
    summary: 'Deposits whose release keeps failing or whose hold expired',
  })
  problems() {
    return this.depositsRepo.findWithProblems(100);
  }

  @Post(':bookingId/release')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Release / refund a deposit now (e.g. after a claim is dropped)',
  })
  async release(@Param('bookingId', ParseUUIDPipe) bookingId: string) {
    const deposit = await this.depositsRepo.findByBookingId(bookingId);
    if (!deposit) throw new NotFoundException('No deposit for this booking');
    await this.depositsService.releaseNow(bookingId);
    return this.depositsRepo.findByBookingId(bookingId);
  }
}
