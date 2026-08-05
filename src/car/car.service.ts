import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from 'prisma/prisma.service';
import { CarRepository } from './car.repository';
import { CreateCarDto } from './dto/car.create.dto';
import { UpdateCarDto } from './dto/car.update.dto';
import { SlotsService } from 'src/slots/slots.service';
import { CarSearchDto } from './car.search.dto';
import { SearchCarsResponse } from './car.types';
import { CloudinaryService } from 'src/common/cloudinary/cloudinary.service';

@Injectable()
export class CarService {
  constructor(
    private readonly repo: CarRepository,
    private readonly slotsService: SlotsService,
    private readonly cloudinary: CloudinaryService,
    private readonly prisma: PrismaService,
  ) {}

  async findAll() {
    return await this.repo.findAll();
  }

  async findById(id: string) {
    const car = await this.repo.findById(id);
    if (!car) {
      throw new NotFoundException(`Car with id ${id} not found`);
    }
    return car;
  }

  async getBookedDates(id: string) {
    await this.findById(id);

    return this.repo.findBookedDates(id);
  }

  async search(dto: CarSearchDto): Promise<SearchCarsResponse> {
    return this.repo.search(dto);
  }

  async delete(id: string) {
    const car = await this.repo.findById(id);
    if (!car) {
      throw new NotFoundException(`Car with id ${id} not found`);
    }
    return this.repo.softDelete(id);
  }

  async findByOwnerId(ownerId: string) {
    return this.repo.findByOwnerId(ownerId);
  }

  async create(dto: CreateCarDto & { ownerId: string }) {
    const owner = await this.prisma.user.findUnique({
      where: { id: dto.ownerId },
      select: { phone: true },
    });
    if (!owner?.phone) {
      throw new BadRequestException(
        'You must add a phone number before listing a car',
      );
    }
    return this.repo.create(dto);
  }

  async updateCar(id: string, userId: string, dto: UpdateCarDto) {
    const car = await this.findById(id);
    if (car.ownerId !== userId) {
      throw new ForbiddenException('You are not the owner of this car');
    }
    return this.repo.update(id, dto);
  }

  async deletePhoto(photoId: string, userId: string) {
    const photo = await this.repo.findPhotoById(photoId);
    if (!photo)
      throw new NotFoundException(`Photo with id ${photoId} not found`);

    const car = await this.findById(photo.carId);
    if (car.ownerId !== userId) {
      throw new ForbiddenException('You are not the owner of this car');
    }

    await this.cloudinary.delete(photo.carPhotoUrl);
    return this.repo.deletePhoto(photoId);
  }

  async uploadPhotos(carId: string, userId: string, buffers: Buffer[]) {
    const car = await this.findById(carId);
    if (car.ownerId !== userId) {
      throw new ForbiddenException('You are not the owner of this car');
    }
    const urls = await Promise.all(
      buffers.map((buffer) =>
        this.cloudinary.upload(buffer, { folder: `cars/${carId}` }),
      ),
    );
    return this.prisma.carPhoto.createMany({
      data: urls.map((carPhotoUrl) => ({ carId, carPhotoUrl })),
    });
  }
}
