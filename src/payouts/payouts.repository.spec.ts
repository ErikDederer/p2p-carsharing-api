import { Test, TestingModule } from '@nestjs/testing';
import { PrismaService } from 'prisma/prisma.service';
import { PayoutsRepository } from './payouts.repository';

describe('PayoutsRepository — findByOwnerId', () => {
  let repo: PayoutsRepository;
  let prisma: { transferRecord: { findMany: jest.Mock } };

  beforeEach(async () => {
    prisma = { transferRecord: { findMany: jest.fn().mockResolvedValue([]) } };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PayoutsRepository,
        { provide: PrismaService, useValue: prisma },
      ],
    }).compile();

    repo = module.get(PayoutsRepository);
  });

  it('includes booking.car and booking.payment so the dashboard has a label and a release date', async () => {
    await repo.findByOwnerId('owner1');

    expect(prisma.transferRecord.findMany).toHaveBeenCalledWith({
      where: { booking: { car: { ownerId: 'owner1' } } },
      include: { booking: { include: { car: true, payment: true } } },
      orderBy: { createdAt: 'desc' },
    });
  });
});
