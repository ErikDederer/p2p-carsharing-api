import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { memoryStorage } from 'multer';
import {
  ApiBearerAuth,
  ApiBody,
  ApiConsumes,
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { JwtAuthGuard } from 'src/common/guards/jwt.guard';
import { CurrentUser } from 'src/common/decorator/current-user.decorator';
import { UsersService } from './users.service';
import type { AuthUser } from 'src/auth/auth.types';
import * as usersUpdateProfile from './users.update.profiles';
import { ZodValidationPipe } from 'src/common/pipes/zod-validation.pipe';

@ApiTags('Users')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('/users')
export class UsersController {
  constructor(private readonly usersService: UsersService) {}

  @Get('/me')
  @ApiOperation({ summary: 'Get current user profile' })
  @ApiResponse({ status: 200, description: 'Current user profile' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  async getMe(@CurrentUser() user: any) {
    return this.usersService.findMe(user.id);
  }

  @Patch('/me')
  @ApiOperation({ summary: 'Update current user profile' })
  @ApiResponse({ status: 200, description: 'Profile updated' })
  @ApiResponse({ status: 400, description: 'Validation error' })
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        firstName: { type: 'string', minLength: 2, example: 'John' },
        lastName: { type: 'string', minLength: 2, example: 'Doe' },
        phone: { type: 'string', example: '+12345678901' },
      },
    },
  })
  async updateMe(
    @CurrentUser() user: any,
    @Body(new ZodValidationPipe(usersUpdateProfile.updateUserSchema))
    dto: usersUpdateProfile.UpdateUserProfileData,
  ) {
    return this.usersService.updateMe(user.id, dto);
  }

  @Post('/me/avatar')
  @UseInterceptors(
    FileInterceptor('file', {
      storage: memoryStorage(),
      limits: { fileSize: 5 * 1024 * 1024 },
      fileFilter: (_, file, cb) => {
        if (!file.mimetype.startsWith('image/'))
          return cb(
            new BadRequestException('Only image files are allowed'),
            false,
          );
        cb(null, true);
      },
    }),
  )
  @ApiOperation({ summary: 'Upload avatar' })
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      properties: { file: { type: 'string', format: 'binary' } },
      required: ['file'],
    },
  })
  @ApiResponse({ status: 201, description: 'Avatar uploaded' })
  @ApiResponse({ status: 400, description: 'Invalid file type or size' })
  uploadAvatar(
    @CurrentUser() user: any,
    @UploadedFile() file: Express.Multer.File,
  ) {
    if (!file) throw new BadRequestException('File is required');
    return this.usersService.updateAvatar(user.id, file.buffer);
  }

  @Delete('/me/avatar')
  @HttpCode(200)
  @ApiOperation({ summary: 'Delete current user avatar' })
  @ApiResponse({ status: 200, description: 'Avatar deleted' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  deleteAvatar(@CurrentUser() user: any) {
    return this.usersService.deleteAvatar(user.id);
  }

  @Delete('/me')
  @HttpCode(200)
  @ApiOperation({ summary: 'Delete current user account (soft delete)' })
  @ApiResponse({ status: 200, description: 'Account deleted' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  deleteMe(@CurrentUser() user: any) {
    return this.usersService.softDelete(user.id);
  }

  @Post('/me/documents')
  @ApiOperation({ summary: 'Upload verification documents' })
  @ApiResponse({ status: 201, description: 'Documents uploaded' })
  uploadDocuments() {}

  @Get('/:id')
  @ApiOperation({ summary: 'Get user by ID' })
  @ApiResponse({
    status: 200,
    description:
      'Public profile (id, firstName, lastName, avatarUrl, createdAt); email, phone and isBlocked only for admins or the user themselves',
  })
  @ApiResponse({ status: 400, description: 'Invalid UUID' })
  @ApiResponse({ status: 404, description: 'User not found' })
  async getUserById(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthUser,
  ) {
    return this.usersService.findById(id, user);
  }
}
