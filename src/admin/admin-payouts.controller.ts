import {
  Controller,
  Get,
  HttpCode,
  Param,
  Post,
  ParseUUIDPipe,
  Patch,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { UserRole } from '@prisma/client';
import { Roles } from 'src/common/decorator/roles.decorator';
import { RolesGuard } from 'src/common/guards/roles.guard';
import { AdminPayoutsService } from './admin-payouts.service';

@ApiTags('Admin — Payouts')
@ApiBearerAuth()
@UseGuards(RolesGuard)
@Roles(UserRole.admin)
@Controller('admin/payouts')
export class AdminPayoutsController {
  constructor(private readonly adminPayoutsService: AdminPayoutsService) {}

  // :bookingId, not an internal Payment/TransferRecord id — that's what an
  // admin/support tool actually has on hand, and a TransferRecord may not
  // exist yet (still inside the dispute window) when a hold is requested.
  @Patch(':bookingId/hold')
  @ApiOperation({ summary: 'Freeze a payout pending dispute resolution' })
  hold(@Param('bookingId', ParseUUIDPipe) bookingId: string) {
    return this.adminPayoutsService.hold(bookingId);
  }

  @Get('problems')
  @ApiOperation({
    summary: 'Failed, dead-lettered or stuck transfers (amounts still owed)',
  })
  problems() {
    return this.adminPayoutsService.problems();
  }

  @Post(':bookingId/retry')
  @HttpCode(200)
  @ApiOperation({ summary: 'Retry a FAILED / DEAD_LETTER transfer' })
  retry(@Param('bookingId', ParseUUIDPipe) bookingId: string) {
    return this.adminPayoutsService.retry(bookingId);
  }

  @Patch(':bookingId/release')
  @ApiOperation({ summary: 'Clear a payout hold' })
  release(@Param('bookingId', ParseUUIDPipe) bookingId: string) {
    return this.adminPayoutsService.release(bookingId);
  }
}
