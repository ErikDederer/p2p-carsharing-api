import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  UseGuards,
  UsePipes,
} from '@nestjs/common';
import { SlotsService } from './slots.service';
import { CreateSlotDto } from './dto/create-slot.dto';
import { ZodValidationPipe } from 'nestjs-zod';
import {
  ApiTags,
  ApiOperation,
  ApiParam,
  ApiResponse,
  ApiBearerAuth,
} from '@nestjs/swagger';
import { CurrentUser } from 'src/common/decorator/current-user.decorator';
import type { AuthUser } from 'src/auth/auth.types';
import { JwtAuthGuard } from 'src/common/guards/jwt.guard';
@ApiTags('Slots')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('cars/:carId/slots')
export class SlotsController {
  constructor(private readonly slotsService: SlotsService) {}

  @Get()
  @ApiOperation({ summary: 'Get all slots for my car' })
  @ApiParam({ name: 'carId', description: 'ID of the car', type: String })
  @ApiResponse({ status: 200, description: 'List of slots.' })
  @ApiResponse({ status: 404, description: 'Car not found.' })
  getSlots(
    @Param('carId', ParseUUIDPipe) carId: string,
    @CurrentUser() user: AuthUser,
  ) {
    return this.slotsService.getSlots(carId, user.id);
  }

  @Post()
  @UsePipes(ZodValidationPipe)
  @ApiOperation({
    summary: 'Create a new slot for a specific car',
  })
  @ApiParam({
    name: 'carId',
    description: 'ID of the car to which the slot will be associated',
    type: String,
  })
  @ApiResponse({ status: 201, description: 'Slot created successfully.' })
  @ApiResponse({ status: 404, description: 'Car not found.' })
  @ApiResponse({ status: 400, description: 'Validation error (Zod).' })
  async create(
    @Param('carId', ParseUUIDPipe) carId: string,
    @Body() createSlotDto: CreateSlotDto,
    @CurrentUser() user: AuthUser,
  ) {
    return this.slotsService.create(carId, user.id, createSlotDto);
  }

  @Delete(':slotId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Delete my slot' })
  @ApiParam({ name: 'carId', description: 'ID of the car', type: String })
  @ApiParam({
    name: 'slotId',
    description: 'ID of the slot to delete',
    type: String,
  })
  @ApiResponse({ status: 204, description: 'Slot deleted successfully.' })
  @ApiResponse({ status: 403, description: 'Forbidden — not your slot.' })
  @ApiResponse({ status: 404, description: 'Slot not found.' })
  deleteSlot(
    @Param('carId', ParseUUIDPipe) carId: string,
    @Param('slotId', ParseUUIDPipe) slotId: string,
    @CurrentUser() user: AuthUser,
  ) {
    return this.slotsService.deleteSlot(carId, slotId, user.id);
  }
}
