import { BadRequestException, NotFoundException } from '@nestjs/common';
import { UserRole } from '@prisma/client';
import { UsersService } from './users.service';
import { UsersRepository } from './users.repository';
import { CloudinaryService } from '../common/cloudinary/cloudinary.service';

describe('UsersService.findById', () => {
  let service: UsersService;
  let repo: {
    findById: jest.Mock;
    findPublicById: jest.Mock;
    findDeletionBlockers: jest.Mock;
    softDelete: jest.Mock;
  };

  const target = 'target-id';
  const viewer = (id: string, role: UserRole) => ({
    id,
    email: `${id}@example.test`,
    role,
  });

  beforeEach(() => {
    repo = {
      findById: jest.fn().mockResolvedValue({ id: target, email: 'x' }),
      findPublicById: jest.fn().mockResolvedValue({ id: target }),
      findDeletionBlockers: jest.fn().mockResolvedValue([]),
      softDelete: jest.fn().mockResolvedValue({ id: target }),
    };
    service = new UsersService(
      repo as unknown as UsersRepository,
      {} as CloudinaryService,
    );
  });

  it('returns only the public profile to another regular user', async () => {
    await service.findById(target, viewer('someone-else', UserRole.user));

    expect(repo.findPublicById).toHaveBeenCalledWith(target);
    expect(repo.findById).not.toHaveBeenCalled();
  });

  it('returns the full profile to an admin', async () => {
    await service.findById(target, viewer('admin-id', UserRole.admin));

    expect(repo.findById).toHaveBeenCalledWith(target);
    expect(repo.findPublicById).not.toHaveBeenCalled();
  });

  it('returns the full profile to the user themselves', async () => {
    await service.findById(target, viewer(target, UserRole.user));

    expect(repo.findById).toHaveBeenCalledWith(target);
  });

  it('throws 404 for a missing or deleted user', async () => {
    repo.findPublicById.mockResolvedValue(null);

    await expect(
      service.findById(target, viewer('someone-else', UserRole.user)),
    ).rejects.toBeInstanceOf(NotFoundException);
  });
});

describe('UsersService.softDelete', () => {
  it('refuses while obligations remain, listing them', async () => {
    const repo = {
      findById: jest.fn().mockResolvedValue({ id: 'u1' }),
      findDeletionBlockers: jest
        .fn()
        .mockResolvedValue(['ACTIVE_BOOKINGS_AS_RENTER', 'PAYOUT_PENDING']),
      softDelete: jest.fn(),
    };
    const service = new UsersService(
      repo as unknown as UsersRepository,
      {} as CloudinaryService,
    );

    const err = await service.softDelete('u1').catch((e: unknown) => e);

    expect(err).toBeInstanceOf(BadRequestException);
    expect((err as BadRequestException).getResponse()).toMatchObject({
      code: 'ACCOUNT_HAS_OBLIGATIONS',
      details: { blockers: ['ACTIVE_BOOKINGS_AS_RENTER', 'PAYOUT_PENDING'] },
    });
    expect(repo.softDelete).not.toHaveBeenCalled();
  });

  it('deletes when nothing is pending', async () => {
    const repo = {
      findById: jest.fn().mockResolvedValue({ id: 'u1' }),
      findDeletionBlockers: jest.fn().mockResolvedValue([]),
      softDelete: jest.fn().mockResolvedValue({ id: 'u1' }),
    };
    const service = new UsersService(
      repo as unknown as UsersRepository,
      {} as CloudinaryService,
    );

    await service.softDelete('u1');

    expect(repo.softDelete).toHaveBeenCalledWith('u1');
  });
});

describe('UsersRepository.publicProfileSelect', () => {
  it('excludes contact details, account flags and the password hash', () => {
    const select = new UsersRepository({} as never).publicProfileSelect;
    expect(Object.keys(select).sort()).toEqual(
      ['avatarUrl', 'createdAt', 'firstName', 'id', 'lastName'].sort(),
    );
  });
});
