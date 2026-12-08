import { ApiError } from './common/api-error.js';

export const STORE_CANCEL_REASONS = ['sold_out', 'closed', 'other'] as const;
export type StoreCancelReason = (typeof STORE_CANCEL_REASONS)[number];

export function parseStoreCancel(body: unknown): { reason: StoreCancelReason; note: string | null } {
  const { reason, note } = (body ?? {}) as Record<string, unknown>;
  if (!STORE_CANCEL_REASONS.includes(reason as StoreCancelReason))
    throw new ApiError(400, 'BAD_REQUEST', `reason must be one of ${STORE_CANCEL_REASONS.join(', ')}`);
  if (note !== undefined && note !== null && (typeof note !== 'string' || note.length > 500))
    throw new ApiError(400, 'BAD_REQUEST', 'note must be text of at most 500 characters');
  return { reason: reason as StoreCancelReason, note: typeof note === 'string' && note.trim() ? note.trim() : null };
}
