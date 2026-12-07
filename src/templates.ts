import { ApiError } from './common/api-error.js';

const bad = (message: string) => new ApiError(400, 'BAD_REQUEST', message);

export interface TemplateInput {
  name: string;
  description: string | null;
  allergens: string | null;
  /** Whole VND. */
  originalPrice: number;
  salePrice: number;
}

/** Highest price a bag may list at: well above any real bag, low enough to catch a typo'd extra zero or two. */
export const MAX_PRICE_VND = 2_000_000;

function text(v: unknown, field: string, max: number): string | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== 'string' || v.length > max) throw bad(`${field} must be text of at most ${max} characters`);
  return v.trim() || null;
}

function price(v: unknown, field: string): number {
  if (!Number.isInteger(v) || (v as number) <= 0 || (v as number) > MAX_PRICE_VND)
    throw bad(`${field} must be a whole number of VND from 1 to ${MAX_PRICE_VND}`);
  return v as number;
}

/**
 * A bag template from a request body. `partial` (PATCH) accepts any subset; `existing` fills in what is missing so the
 * price rule (0 < sale ≤ original) is checked on the result, as the database will.
 */
export function parseTemplate(body: unknown, existing?: TemplateInput): TemplateInput {
  const b = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>;
  const has = (k: string) => Object.prototype.hasOwnProperty.call(b, k);
  if (!existing || has('name')) {
    if (typeof b.name !== 'string' || !b.name.trim() || b.name.trim().length > 80)
      throw bad('name is required (1-80 characters)');
  }
  const out: TemplateInput = {
    name: existing && !has('name') ? existing.name : (b.name as string).trim(),
    description: existing && !has('description') ? existing.description : text(b.description, 'description', 500),
    allergens: existing && !has('allergens') ? existing.allergens : text(b.allergens, 'allergens', 200),
    originalPrice: existing && !has('originalPrice') ? existing.originalPrice : price(b.originalPrice, 'originalPrice'),
    salePrice: existing && !has('salePrice') ? existing.salePrice : price(b.salePrice, 'salePrice'),
  };
  if (out.salePrice > out.originalPrice) throw bad('salePrice must not be above originalPrice');
  return out;
}
