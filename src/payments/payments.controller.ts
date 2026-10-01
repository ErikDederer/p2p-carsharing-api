import { Body, Controller, HttpCode, HttpStatus, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { AuthUser } from 'src/auth/auth.types';
import { CurrentUser } from 'src/common/decorator/current-user.decorator';
import { DepositsService } from 'src/deposits/deposits.service';
import { PaymentsService } from './payments.service';
import { CheckoutDto } from './dto/checkout.dto';

@ApiTags('Payments')
@ApiBearerAuth()
@Controller('payments')
export class PaymentsController {
  constructor(
    private readonly paymentsService: PaymentsService,
    private readonly depositsService: DepositsService,
  ) {}

  @Post('checkout')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({
    summary:
      'Create (or resume) the PaymentIntent for a confirmed booking, plus its deposit hold if the car has one',
  })
  async checkout(@Body() dto: CheckoutDto, @CurrentUser() user: AuthUser) {
    const [payment, deposit] = await Promise.all([
      this.paymentsService.checkout(dto.bookingId, user.id),
      this.depositsService.ensureDeposit(dto.bookingId, user.id),
    ]);

    return { payment, deposit };
  }
}
