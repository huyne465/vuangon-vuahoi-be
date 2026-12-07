import { BadRequestException, ForbiddenException, HttpException, NotFoundException } from '@nestjs/common';
import { ApiError, toErrorResponse } from './api-error.js';

describe('toErrorResponse', () => {
  it('keeps the status, code and message of an ApiError', () => {
    expect(toErrorResponse(new ApiError(409, 'BAD_REQUEST', 'slug taken'))).toEqual({
      status: 409,
      body: { code: 'BAD_REQUEST', message: 'slug taken' },
    });
  });

  it('maps Nest HTTP exceptions to a code by status', () => {
    expect(toErrorResponse(new NotFoundException('Cannot GET /x')).body).toEqual({
      code: 'NOT_FOUND',
      message: 'Cannot GET /x',
    });
    expect(toErrorResponse(new ForbiddenException()).body.code).toBe('FORBIDDEN');
    expect(toErrorResponse(new BadRequestException()).body.code).toBe('BAD_REQUEST');
  });

  it('treats an unmapped 4xx as BAD_REQUEST with its own status', () => {
    expect(toErrorResponse(new HttpException('nope', 422))).toEqual({
      status: 422,
      body: { code: 'BAD_REQUEST', message: 'nope' },
    });
  });

  it('hides the details of unexpected errors behind INTERNAL_ERROR', () => {
    expect(toErrorResponse(new Error('connection string postgres://u:pw@h'))).toEqual({
      status: 500,
      body: { code: 'INTERNAL_ERROR', message: 'Internal server error' },
    });
  });
});
