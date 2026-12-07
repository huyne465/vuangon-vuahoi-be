import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: { tsconfigPaths: true },
  test: {
    globals: true,
    root: './',
    include: ['**/*.e2e-spec.ts'],
    // Only builds image URLs in tests; the real value comes from the environment.
    env: { SUPABASE_URL: process.env.SUPABASE_URL ?? 'https://example.supabase.co' },
  },
});
