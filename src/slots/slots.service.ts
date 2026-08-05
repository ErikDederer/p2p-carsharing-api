import {
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from 'prisma/prisma.service';
import { CreateSlotDto } from './dto/create-slot.dto';

@Injectable()
export class SlotsService {
  constructor(private readonly prisma: PrismaService) {}

  async getSlots(carId: string, userId: string) {
    const car = await this.prisma.car.findUnique({
      where: { id: carId },
    });

    if (!car) {
      throw new NotFoundException(`Car with id ${carId} not found`);
    }

    if (car.ownerId !== userId) {
      throw new ForbiddenException('You are not the owner of this car');
    }

    return this.prisma.slot.findMany({
      where: { carId },
    });
  }

  async deleteSlot(carId: string, slotId: string, userId: string) {
    const slot = await this.prisma.slot.findUnique({
      where: { id: slotId },
      include: { car: true },
    });

    if (!slot) {
      throw new NotFoundException(`Slot with id ${slotId} not found`);
    }

    if (slot.carId !== carId) {
      throw new NotFoundException(`Slot does not belong to car ${carId}`);
    }

    if (slot.car.ownerId !== userId) {
      throw new ForbiddenException('You are not the owner of this slot');
    }

    return this.prisma.slot.delete({
      where: { id: slotId },
    });
  }

  async create(carId: string, userId: string, createSlotDto: CreateSlotDto) {
    const car = await this.prisma.car.findUnique({
      where: { id: carId },
    });

    if (!car) {
      throw new NotFoundException(`Car with id ${carId} not found`);
    }

    if (car.ownerId !== userId) {
      throw new ForbiddenException('You are not the owner of this car');
    }

    return this.prisma.slot.create({
      data: {
        carId,
        dateFrom: new Date(createSlotDto.dateFrom),
        dateTo: new Date(createSlotDto.dateTo),
        periodType: createSlotDto.type,
      },
    });
  }
}
