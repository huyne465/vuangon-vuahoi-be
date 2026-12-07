import { ApiError } from './common/api-error.js';

export interface ProfileInput {
  fullName: string;
  /** E.164, e.g. +84912345678. */
  phone: string;
}

// Vietnamese mobile numbers: 0 or (+)84, then 9 digits starting 3, 5, 7, 8 or 9.
const VN_MOBILE = /^(?:\+?84|0)([35789]\d{8})$/;

/** Validates `PUT /me/profile`. Only the name and phone are read: `isAdmin` and other fields are ignored. */
export function parseProfile(body: unknown): ProfileInput {
  const raw = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>;
  const fullName = typeof raw.fullName === 'string' ? raw.fullName.trim() : '';
  if (!fullName || fullName.length > 80) throw new ApiError(400, 'BAD_REQUEST', 'fullName must be 1-80 characters');
  const digits = typeof raw.phone === 'string' ? raw.phone.replace(/[\s.-]/g, '') : '';
  const match = VN_MOBILE.exec(digits);
  if (!match) throw new ApiError(400, 'BAD_REQUEST', 'phone must be a Vietnamese mobile number');
  return { fullName, phone: `+84${match[1]}` };
}
