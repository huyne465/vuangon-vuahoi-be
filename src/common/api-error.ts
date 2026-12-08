import { ArgumentsHost, Catch, ExceptionFilter, HttpException, Logger } from '@nestjs/common';
import type { Response } from 'express';

// Codes the app keys its messages on. Feature tasks add their own.
export type ErrorCode =
  | 'PROFILE_REQUIRED'
  | 'BAG_UNAVAILABLE'
  | 'STOCK_UNAVAILABLE'
  | 'IDEMPOTENCY_CONFLICT'
  | 'RESERVATION_NOT_FOUND'
  | 'CANCEL_WINDOW_CLOSED'
  | 'CANCEL_NOT_ALLOWED'
  | 'REAUTH_REQUIRED'
  | 'ALREADY_PICKED_UP'
  | 'PICKUP_WINDOW_CLOSED'
  | 'RESERVATION_CANCELLED'
  | 'PAYMENT_PENDING'
  | 'PAYMENT_METHOD_UNAVAILABLE'
  | 'PAYMENT_NOT_ALLOWED'
  | 'PAYOUT_EXCEEDS_BALANCE'
  | 'PAYMENT_NOT_REFUND_DUE'
  | 'NOT_PICKED_UP'
  | 'ISSUE_WINDOW_CLOSED'
  | 'ISSUE_EXISTS'
  | 'ISSUE_RESOLVED'
  | 'BAD_PHOTO'
  | 'APPLICATION_PENDING'
  | 'ALREADY_SELLER'
  | 'NOT_PENDING'
  | 'BAD_REQUEST'
  | 'UNAUTHENTICATED'
  | 'FORBIDDEN'
  | 'MFA_REQUIRED'
  | 'STORE_SLUG_CONFLICT'
  | 'TEMPLATE_NAME_CONFLICT'
  | 'TEMPLATE_ARCHIVED'
  | 'LISTING_EXISTS'
  | 'LISTING_CLOSED'
  | 'LISTING_HAS_BOOKINGS'
  | 'QUANTITY_BELOW_BOOKED'
  | 'UNSUPPORTED_IMAGE_TYPE'
  | 'USER_NOT_FOUND'
  | 'NOTHING_TO_SETTLE'
  | 'NOT_FOUND'
  | 'PAYLOAD_TOO_LARGE'
  | 'RATE_LIMITED'
  | 'SERVICE_UNAVAILABLE'
  | 'INTERNAL_ERROR';

/** A known failure: the client reads `code`, `message` is for developers. */
export class ApiError extends HttpException {
  constructor(
    status: number,
    readonly code: ErrorCode,
    message: string = code,
  ) {
    super(message, status);
  }
}

const CODE_BY_STATUS: Partial<Record<number, ErrorCode>> = {
  400: 'BAD_REQUEST',
  401: 'UNAUTHENTICATED',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  413: 'PAYLOAD_TOO_LARGE',
  429: 'RATE_LIMITED',
  503: 'SERVICE_UNAVAILABLE',
};

export function toErrorResponse(e: unknown): {
  status: number;
  body: { code: ErrorCode; message: string };
} {
  if (e instanceof ApiError) return { status: e.getStatus(), body: { code: e.code, message: e.message } };
  if (e instanceof HttpException) {
    const status = e.getStatus();
    const code = CODE_BY_STATUS[status] ?? (status < 500 ? 'BAD_REQUEST' : 'INTERNAL_ERROR');
    return { status, body: { code, message: e.message } };
  }
  return { status: 500, body: { code: 'INTERNAL_ERROR', message: 'Internal server error' } };
}

/** Every error leaves the API as `{code, message}`; unexpected ones are logged, not echoed. */
@Catch()
export class ApiErrorFilter implements ExceptionFilter {
  private readonly logger = new Logger('ApiError');

  catch(e: unknown, host: ArgumentsHost) {
    const { status, body } = toErrorResponse(e);
    if (status >= 500) this.logger.error(e instanceof Error ? e.stack : String(e));
    host.switchToHttp().getResponse<Response>().status(status).json(body);
  }
}
