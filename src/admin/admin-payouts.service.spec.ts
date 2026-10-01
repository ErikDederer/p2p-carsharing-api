import { PayoutsRepository } from 'src/payouts/payouts.repository';
import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { PaymentStatus } from '@prisma/client';
import { PrismaService } from 'prisma/prisma.service';
import { AdminPayoutsService } from './admin-payouts.service';

describe('AdminPayoutsService', () => {
  let service: AdminPayoutsService;
  let prisma: { payment: { findUnique: jest.Mock; update: jest.Mock } };

  beforeEach(async () => {
    prisma = { payment: { findUnique: jest.fn(), update: jest.fn() } };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AdminPayoutsService,
        { provide: PrismaService, useValue: prisma },
        { provide: PayoutsRepository, useValue: {} },
      ],
    }).compile();

    service = module.get(AdminPayoutsService);
  });

  describe('hold', () => {
    it('throws NotFoundException when there is no payment for the booking', async () => {
      prisma.payment.findUnique.mockResolvedValue(null);

      await expect(service.hold('booking1')).rejects.toThrow(NotFoundException);
    });

    it('moves a HELD payment to ON_HOLD', async () => {
      prisma.payment.findUnique.mockResolvedValue({
        id: 'payment1',
        status: PaymentStatus.HELD,
      });
      prisma.payment.update.mockResolvedValue({
        id: 'payment1',
        status: PaymentStatus.ON_HOLD,
      });

      const result = await service.hold('booking1');

      expect(prisma.payment.update).toHaveBeenCalledWith({
        where: { id: 'payment1' },
        data: { status: PaymentStatus.ON_HOLD },
      });
      expect(result.status).toBe(PaymentStatus.ON_HOLD);
    });

    it.each([
      PaymentStatus.CREATED,
      PaymentStatus.TRANSFERRED,
      PaymentStatus.ON_HOLD,
      PaymentStatus.REFUNDED,
    ])('refuses to hold a payment in status %s', async (status) => {
      prisma.payment.findUnique.mockResolvedValue({ id: 'payment1', status });

      await expect(service.hold('booking1')).rejects.toThrow(
        BadRequestException,
      );
      expect(prisma.payment.update).not.toHaveBeenCalled();
    });
  });

  describe('release', () => {
    it('throws NotFoundException when there is no payment for the booking', async () => {
      prisma.payment.findUnique.mockResolvedValue(null);

      await expect(service.release('booking1')).rejects.toThrow(
        NotFoundException,
      );
    });

    it('moves an ON_HOLD payment back to HELD and resets the dispute window to now', async () => {
      prisma.payment.findUnique.mockResolvedValue({
        id: 'payment1',
        status: PaymentStatus.ON_HOLD,
      });
      prisma.payment.update.mockResolvedValue({
        id: 'payment1',
        status: PaymentStatus.HELD,
      });

      const before = Date.now();
      await service.release('booking1');

      const call = prisma.payment.update.mock.calls[0][0];
      expect(call.where).toEqual({ id: 'payment1' });
      expect(call.data.status).toBe(PaymentStatus.HELD);
      const disputeWindowEndsAt: Date = call.data.disputeWindowEndsAt;
      expect(disputeWindowEndsAt.getTime()).toBeGreaterThanOrEqual(before);
      expect(disputeWindowEndsAt.getTime()).toBeLessThan(before + 5000);
    });

    it.each([
      PaymentStatus.HELD,
      PaymentStatus.CREATED,
      PaymentStatus.TRANSFERRED,
    ])('refuses to release a payment in status %s', async (status) => {
      prisma.payment.findUnique.mockResolvedValue({ id: 'payment1', status });

      await expect(service.release('booking1')).rejects.toThrow(
        BadRequestException,
      );
      expect(prisma.payment.update).not.toHaveBeenCalled();
    });
  });
});
