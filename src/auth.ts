import { CanActivate, ExecutionContext, Inject, Injectable, createParamDecorator } from '@nestjs/common';
import type { Request } from 'express';
import { createRemoteJWKSet, errors, jwtVerify, type JWTVerifyGetKey } from 'jose';
import { ApiError } from './common/api-error.js';
import { loadConfig } from './config.js';

/** The signed-in Supabase Auth user. Roles come from our tables (profiles, store members), never from the token. */
export interface AuthUser {
  id: string;
  email: string | null;
  /** Supabase's authenticator assurance level: aal2 means the session passed MFA (TOTP). */
  aal: 'aal1' | 'aal2';
  /** Unix seconds of the newest email-OTP sign-in in the token's `amr` claim, or null. */
  otpAt: number | null;
}

export const OTP_MAX_AGE_SECONDS = 300;

/** The newest `{method: 'otp', timestamp}` entry of Supabase's `amr` claim (unix seconds), or null. */
export function latestOtpAt(amr: unknown): number | null {
  if (!Array.isArray(amr)) return null;
  const times = amr.flatMap((e) =>
    e && typeof e === 'object' && (e as { method?: unknown }).method === 'otp' && Number.isFinite((e as { timestamp?: unknown }).timestamp)
      ? [(e as { timestamp: number }).timestamp]
      : [],
  );
  return times.length ? Math.max(...times) : null;
}

/** Supabase's public signing keys, fetched and cached by jose. Tests replace it with a local key set. */
export const JWKS = Symbol('JWKS');
export const jwksProvider = {
  provide: JWKS,
  useFactory: (): JWTVerifyGetKey => createRemoteJWKSet(new URL(`${loadConfig().authIssuer}/.well-known/jwks.json`)),
};

type AuthedRequest = Request & { user?: AuthUser };

/** Lets a request through only with a valid Supabase access token (`Authorization: Bearer <jwt>`). */
@Injectable()
export class AuthGuard implements CanActivate {
  private readonly issuer = loadConfig().authIssuer;

  constructor(@Inject(JWKS) private readonly jwks: JWTVerifyGetKey) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<AuthedRequest>();
    const token = /^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1];
    if (!token) throw new ApiError(401, 'UNAUTHENTICATED', 'missing bearer token');
    try {
      const { payload } = await jwtVerify(token, this.jwks, {
        issuer: this.issuer,
        audience: 'authenticated',
        requiredClaims: ['sub'],
      });
      req.user = {
        id: payload.sub!,
        email: typeof payload.email === 'string' ? payload.email : null,
        aal: payload.aal === 'aal2' ? 'aal2' : 'aal1',
        otpAt: latestOtpAt(payload.amr),
      };
      return true;
    } catch (e) {
      // Keys we could not fetch say nothing about the token: answer 503 so the app keeps the user signed in.
      if (!(e instanceof errors.JOSEError) || e instanceof errors.JWKSTimeout)
        throw new ApiError(503, 'SERVICE_UNAVAILABLE', 'cannot verify tokens right now');
      throw new ApiError(401, 'UNAUTHENTICATED', 'invalid or expired token');
    }
  }
}

export const CurrentUser = createParamDecorator(
  (_: unknown, ctx: ExecutionContext) => ctx.switchToHttp().getRequest<AuthedRequest>().user!,
);
