import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  UploadedFiles,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { CreateCarDto } from './dto/car.create.dto';
import { UpdateCarDto } from './dto/car.update.dto';
import { FilesInterceptor } from '@nestjs/platform-express';
import { memoryStorage } from 'multer';
import { CarService } from './car.service';
import { JwtAuthGuard } from 'src/common/guards/jwt.guard';
import { CurrentUser } from 'src/common/decorator/current-user.decorator';
import { type User } from '@prisma/client';
import { Public } from '../common/decorator/public.decorator';
import { CarSearchDto } from './car.search.dto';
import { SearchCarsResponse } from './car.types';
import {
  ApiBearerAuth,
  ApiBody,
  ApiConsumes,
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';

@ApiTags('Cars')
@ApiBearerAuth()
@Controller('/cars')
export class CarController {
  constructor(private readonly carService: CarService) {}

  @Public()
  @Get()
  @ApiOperation({ summary: 'Search cars with filters' })
  @ApiResponse({ status: 200, description: 'Paginated list of cars' })
  search(@Query() dto: CarSearchDto): Promise<SearchCarsResponse> {
    return this.carService.search(dto);
  }

  @Get('/me')
  @UseGuards(JwtAuthGuard)
  @ApiOperation({ summary: 'Get my cars' })
  @ApiResponse({
    status: 200,
    description: 'List of cars owned by current user',
  })
  async getMyCars(@CurrentUser() user: User) {
    console.log('=== CARS ME: USER OBJECT ===', user);

    try {
      if (!user || !user.id) {
        console.error('ERROR: User or User ID is missing in request!');
        return [];
      }

      return await this.carService.findByOwnerId(user.id);
    } catch (error) {
      console.error('============ CARS ME ERROR DETECTED ============');
      console.error(error);
      console.error('================================================');
      throw error;
    }
  }

  @Public()
  @Get('/:id')
  @ApiOperation({ summary: 'Get car by ID' })
  @ApiResponse({ status: 200, description: 'Car details' })
  @ApiResponse({ status: 400, description: 'Invalid UUID' })
  @ApiResponse({ status: 404, description: 'Car not found' })
  getCarById(@Param('id', ParseUUIDPipe) id: string) {
    return this.carService.findById(id);
  }

  @Public()
  @Get('/:id/booked-dates')
  @ApiOperation({
    summary: 'Get availability calendar data for a car',
    description:
      'Returns occupied booking periods (PENDING, CONFIRMED and IN_PROGRESS) and availability slots (available and blocked) without private user data.',
  })
  @ApiResponse({
    status: 200,
    description: 'Object with bookings and slots arrays',
  })
  @ApiResponse({ status: 400, description: 'Invalid UUID' })
  @ApiResponse({ status: 404, description: 'Car not found' })
  getBookedDates(@Param('id', ParseUUIDPipe) id: string) {
    return this.carService.getBookedDates(id);
  }

  @Post()
  @UseGuards(JwtAuthGuard)
  @ApiOperation({ summary: 'Create a new car listing' })
  @ApiResponse({ status: 201, description: 'Car created' })
  @ApiResponse({ status: 400, description: 'Validation error' })
  createCar(@Body() dto: CreateCarDto, @CurrentUser() user: User) {
    return this.carService.create({ ...dto, ownerId: user.id });
  }

  @Delete('/:id')
  @UseGuards(JwtAuthGuard)
  @HttpCode(200)
  @ApiOperation({ summary: 'Delete (soft) a car listing' })
  @ApiResponse({ status: 200, description: 'Car deleted' })
  @ApiResponse({ status: 403, description: 'Forbidden — not your car' })
  @ApiResponse({ status: 404, description: 'Car not found' })
  async deleteCar(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: User,
  ) {
    const car = await this.carService.findById(id);
    if (car.ownerId !== user.id) {
      throw new ForbiddenException('You are not the owner of this car');
    }
    return this.carService.delete(id);
  }

  @Patch('/:id')
  @UseGuards(JwtAuthGuard)
  @ApiOperation({ summary: 'Update car listing' })
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        brand: { type: 'string', example: 'Volkswagen' },
        model: { type: 'string', example: 'Golf' },
        year: { type: 'number', example: 2022 },
        fuelType: {
          type: 'string',
          enum: ['petrol', 'diesel', 'electric', 'hybrid'],
        },
        transmission: {
          type: 'string',
          enum: ['manual', 'automatic'],
        },
        seats: { type: 'number', example: 5 },
        description: { type: 'string' },
        pricePerDay: { type: 'number', example: 55 },
        deposit: { type: 'number', example: 200 },
        lat: { type: 'number', example: 52.5219 },
        lng: { type: 'number', example: 13.4132 },
        address: { type: 'string', example: 'Alexanderplatz 1, Berlin' },
        carStatus: {
          type: 'string',
          enum: ['active', 'inactive'],
        },
      },
    },
  })
  @ApiResponse({ status: 200, description: 'Car updated' })
  @ApiResponse({ status: 400, description: 'Validation error' })
  @ApiResponse({ status: 403, description: 'Forbidden — not your car' })
  @ApiResponse({ status: 404, description: 'Car not found' })
  updateCar(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateCarDto,
    @CurrentUser() user: User,
  ) {
    return this.carService.updateCar(id, user.id, dto);
  }

  @Post('/:id/photos')
  @UseGuards(JwtAuthGuard)
  @UseInterceptors(
    FilesInterceptor('files', 10, {
      storage: memoryStorage(),
      limits: { fileSize: 10 * 1024 * 1024 },
      fileFilter: (
        _: unknown,
        file: Express.Multer.File,
        cb: (error: Error | null, acceptFile: boolean) => void,
      ) => {
        if (!file.mimetype.startsWith('image/')) {
          return cb(
            new BadRequestException('Only image files are allowed'),
            false,
          );
        }
        cb(null, true);
      },
    }),
  )
  @ApiOperation({ summary: 'Upload photos for a car (max 10)' })
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        files: {
          type: 'array',
          items: { type: 'string', format: 'binary' },
        },
      },
      required: ['files'],
    },
  })
  @ApiResponse({ status: 201, description: 'Photos uploaded' })
  @ApiResponse({ status: 400, description: 'Invalid file' })
  @ApiResponse({ status: 403, description: 'Not your car' })
  @ApiResponse({ status: 404, description: 'Car not found' })
  uploadPhotos(
    @Param('id', ParseUUIDPipe) carId: string,
    @CurrentUser() user: User,
    @UploadedFiles() files: Express.Multer.File[],
  ) {
    if (!files?.length)
      throw new BadRequestException('At least one file is required');
    return this.carService.uploadPhotos(
      carId,
      user.id,
      files.map((f) => f.buffer),
    );
  }

  @Delete('/:carId/photos/:photoId')
  @UseGuards(JwtAuthGuard)
  @HttpCode(200)
  @ApiOperation({ summary: 'Delete a car photo' })
  @ApiResponse({ status: 200, description: 'Photo deleted' })
  @ApiResponse({ status: 403, description: 'Not your car' })
  @ApiResponse({ status: 404, description: 'Photo not found' })
  deletePhoto(
    @Param('carId', ParseUUIDPipe) _carId: string,
    @Param('photoId', ParseUUIDPipe) photoId: string,
    @CurrentUser() user: User,
  ) {
    return this.carService.deletePhoto(photoId, user.id);
  }
}
