import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { UserRole } from '@prisma/client';
import type { AuthUser } from 'src/auth/auth.types';
import { ERROR_CODES } from 'src/common/errors/error-codes';
import { UpdateUserProfileData } from './users.update.profiles';
import { UsersRepository } from './users.repository';
import { CloudinaryService } from '../common/cloudinary/cloudinary.service';

@Injectable()
export class UsersService {
  constructor(
    private readonly repo: UsersRepository,
    private readonly cloudinary: CloudinaryService,
  ) {}

  // what fields we want to return when fetching user data
  private readonly userResponseSelect = {
    id: true,
    email: true,
    firstName: true,
    lastName: true,
    phone: true,
    avatarUrl: true,
    isBlocked: true,
    createdAt: true,
  };

  // get current user profile
  async findMe(userId: string) {
    const user = await this.repo.findById(userId);

    if (!user) {
      throw new NotFoundException('User not found');
    }

    return user;
  }

  // update user profile
  async updateMe(userId: string, data: UpdateUserProfileData) {
    // is the user exists?
    await this.findMe(userId);

    return this.repo.update(userId, data);
  }

  async updateAvatar(userId: string, buffer: Buffer) {
    await this.findMe(userId);
    const avatarUrl = await this.cloudinary.upload(buffer, {
      folder: 'avatars',
      public_id: userId,
      overwrite: true,
      transformation: [{ width: 400, height: 400, crop: 'fill' }],
    });
    return this.repo.update(userId, { avatarUrl });
  }

  async deleteAvatar(userId: string) {
    const user = await this.findMe(userId);
    if (user.avatarUrl) {
      await this.cloudinary.delete(user.avatarUrl);
    }
    return this.repo.update(userId, { avatarUrl: null });
  }

  // Email, phone and account flags of another user are visible only to
  // admins (and to the user themselves); everyone else gets the public
  // profile.
  async findById(id: string, viewer: AuthUser) {
    const canSeePrivate = viewer.role === UserRole.admin || viewer.id === id;
    const user = canSeePrivate
      ? await this.repo.findById(id)
      : await this.repo.findPublicById(id);

    if (!user) {
      throw new NotFoundException(`User with ID ${id} not found`);
    }

    return user;
  }

  async softDelete(userId: string) {
    await this.findMe(userId);
    const blockers = await this.repo.findDeletionBlockers(userId);
    if (blockers.length > 0) {
      throw new BadRequestException({
        code: ERROR_CODES.ACCOUNT_HAS_OBLIGATIONS,
        message:
          'The account still has active bookings or money in flight. Finish or cancel them first.',
        details: { blockers },
      });
    }
    return this.repo.softDelete(userId);
  }
}
