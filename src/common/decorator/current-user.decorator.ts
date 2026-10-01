import { createParamDecorator, ExecutionContext } from '@nestjs/common';
import type { AuthUser } from 'src/auth/auth.types';

export const CurrentUser = createParamDecorator(
  (_: unknown, ctx: ExecutionContext): AuthUser => {
    const request = ctx.switchToHttp().getRequest<{ user: AuthUser }>();
    return request.user;
  },
);
