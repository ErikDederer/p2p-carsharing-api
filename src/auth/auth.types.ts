import type { UserRole } from '@prisma/client';

export interface UserResponse {
  id: string;
  email: string;
  firstName: string | null;
  lastName: string | null;
  phone: string | null;
  avatarUrl: string | null;
  createdAt: Date;
}

export interface AuthResponse {
  accessToken: string;
  refreshToken: string;
  user: UserResponse;
}

// What JwtStrategy puts on request.user. Deliberately narrow: never the
// full User row, so the password hash and other internal columns can't
// leak through a controller that echoes or logs it.
export interface AuthUser {
  id: string;
  email: string;
  role: UserRole;
}
