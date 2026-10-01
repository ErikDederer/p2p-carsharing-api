import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { JwtAuthGuard } from 'src/common/guards/jwt.guard';
import { CurrentUser } from 'src/common/decorator/current-user.decorator';
import { BookingsService } from './bookings.service';
import { CreateBookingDto } from './dto/create-bookings.dto';

@ApiTags('Bookings')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('bookings')
export class BookingsController {
  constructor(private readonly bookingsService: BookingsService) {}

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Create a new booking' })
  @ApiResponse({ status: 201, description: 'Booking created' })
  @ApiResponse({
    status: 400,
    description: 'Validation error or slot unavailable',
  })
  createBooking(
    @CurrentUser() user: any, // Changed to any temporarily to safely check contract fields
    @Body() createBookingDto: CreateBookingDto,
  ) {
    // If your JWT payload uses 'sub', use user.sub here. If it uses 'id', keep user.id.
    const userId = user.id || user.sub;
    return this.bookingsService.createBooking(userId, createBookingDto);
  }

  @Get('/stats')
  @ApiOperation({ summary: 'Get booking counters for current user' })
  @ApiResponse({ status: 200, description: 'Booking stats' })
  getBookingStats(@CurrentUser() user: any) {
    const userId = user.id || user.sub;
    return this.bookingsService.getBookingStats(userId);
  }

  @Get('/my')
  @ApiOperation({ summary: 'Get my bookings as renter' })
  @ApiResponse({ status: 200, description: 'List of user bookings' })
  getMyBookings(@CurrentUser() user: any) {
    const userId = user.id || user.sub;
    return this.bookingsService.getMyBookings(userId);
  }

  @Get('/incoming')
  @ApiOperation({ summary: 'Get incoming bookings for my cars' })
  @ApiResponse({ status: 200, description: 'List of incoming bookings' })
  getIncomingBookings(@CurrentUser() user: any) {
    const userId = user.id || user.sub;
    return this.bookingsService.getIncomingBookings(userId);
  }

  // Must stay below the literal /stats, /my, /incoming routes above —
  // Nest matches GET routes in registration order, so a /:id registered
  // earlier would shadow them (e.g. swallow GET /bookings/my as id="my").
  @Get('/:id')
  @ApiOperation({
    summary: 'Get a single booking (renter or car owner only)',
  })
  @ApiResponse({
    status: 200,
    description: 'Booking with car, payment and deposit',
  })
  @ApiResponse({ status: 400, description: 'Invalid UUID' })
  @ApiResponse({ status: 403, description: 'Forbidden — not your booking' })
  @ApiResponse({ status: 404, description: 'Booking not found' })
  getBooking(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: any) {
    const userId = user.id || user.sub;
    return this.bookingsService.getBookingById(id, userId);
  }

  @Patch('/:id/confirm')
  @ApiOperation({ summary: 'Confirm a pending booking' })
  @ApiResponse({ status: 200, description: 'Booking confirmed' })
  @ApiResponse({ status: 400, description: 'Invalid UUID' })
  @ApiResponse({ status: 403, description: 'Forbidden — not your car' })
  @ApiResponse({ status: 404, description: 'Booking not found' })
  confirmBooking(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: any,
  ) {
    const userId = user.id || user.sub;
    return this.bookingsService.confirmBooking(id, userId);
  }

  @Patch('/:id/cancel')
  @ApiOperation({ summary: 'Cancel a booking' })
  @ApiResponse({ status: 200, description: 'Booking cancelled' })
  @ApiResponse({ status: 400, description: 'Invalid UUID' })
  @ApiResponse({ status: 403, description: 'Forbidden' })
  @ApiResponse({ status: 404, description: 'Booking not found' })
  cancelBooking(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: any,
  ) {
    const userId = user.id || user.sub;
    return this.bookingsService.cancelBooking(id, userId);
  }

  @Patch('/:id/pickup')
  @ApiOperation({
    summary: 'Hand the car over to the renter (owner only)',
    description:
      'CONFIRMED -> IN_PROGRESS. Requires the rental to be paid and, if the booking has a deposit, the deposit to be secured. Allowed from HANDOVER_EARLY_MINUTES before startAt. Repeating the call is a no-op.',
  })
  @ApiResponse({ status: 200, description: 'Booking is IN_PROGRESS' })
  @ApiResponse({
    status: 400,
    description:
      'BOOKING_INVALID_STATE | BOOKING_NOT_STARTED | BOOKING_NOT_PAID | BOOKING_DEPOSIT_MISSING',
  })
  @ApiResponse({ status: 403, description: 'Forbidden — not your car' })
  @ApiResponse({ status: 404, description: 'Booking not found' })
  pickUpBooking(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: any,
  ) {
    const userId = user.id || user.sub;
    return this.bookingsService.pickUpBooking(id, userId);
  }

  @Patch('/:id/complete')
  @ApiOperation({
    summary: 'Car returned — complete the booking (owner only)',
    description:
      'IN_PROGRESS (or CONFIRMED after startAt) -> COMPLETED; starts the payout hold window. Repeating the call is a no-op.',
  })
  @ApiResponse({ status: 200, description: 'Booking completed' })
  @ApiResponse({ status: 400, description: 'Invalid UUID' })
  @ApiResponse({ status: 403, description: 'Forbidden' })
  @ApiResponse({ status: 404, description: 'Booking not found' })
  completeBooking(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: any,
  ) {
    const userId = user.id || user.sub;
    return this.bookingsService.completeBooking(id, userId);
  }
}
