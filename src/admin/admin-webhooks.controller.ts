import {
  Controller,
  Get,
  HttpCode,
  NotFoundException,
  Param,
  ParseEnumPipe,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiQuery,
  ApiTags,
} from '@nestjs/swagger';
import { UserRole, WebhookEventStatus } from '@prisma/client';
import { Roles } from 'src/common/decorator/roles.decorator';
import { RolesGuard } from 'src/common/guards/roles.guard';
import { WebhookEventsRepository } from 'src/payments/webhook-events.repository';
import { WebhookProcessorService } from 'src/payments/webhook-processor.service';
import { PaymentReconciliationService } from 'src/payments/payment-reconciliation.service';

@ApiTags('Admin — Stripe webhooks')
@ApiBearerAuth()
@UseGuards(RolesGuard)
@Roles(UserRole.admin)
@Controller('admin')
export class AdminWebhooksController {
  constructor(
    private readonly events: WebhookEventsRepository,
    private readonly processor: WebhookProcessorService,
    private readonly reconciliation: PaymentReconciliationService,
  ) {}

  @Get('webhook-events')
  @ApiOperation({ summary: 'List received Stripe events (latest 100)' })
  @ApiQuery({ name: 'status', enum: WebhookEventStatus, required: false })
  list(
    @Query('status', new ParseEnumPipe(WebhookEventStatus, { optional: true }))
    status?: WebhookEventStatus,
  ) {
    return this.events.list(status, 100);
  }

  @Post('webhook-events/:id/retry')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Requeue a FAILED / DEAD_LETTER event and process it now',
  })
  async retry(@Param('id', ParseUUIDPipe) id: string) {
    const requeued = await this.events.requeue(id);
    if (!requeued) {
      throw new NotFoundException(
        'No FAILED or DEAD_LETTER event with this id',
      );
    }
    await this.processor.process(id);
    return this.events.findById(id);
  }

  @Post('payments/:bookingId/reconcile')
  @HttpCode(200)
  @ApiOperation({
    summary: "Re-sync a booking's payment, refunds and deposit from Stripe",
  })
  reconcile(@Param('bookingId', ParseUUIDPipe) bookingId: string) {
    return this.reconciliation.reconcileBooking(bookingId);
  }
}
