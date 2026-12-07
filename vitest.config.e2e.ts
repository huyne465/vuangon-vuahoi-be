import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: { tsconfigPaths: true },
  test: {
    globals: true,
    root: './',
    include: ['**/*.e2e-spec.ts'],
    // One file at a time: the files share one database, and background jobs (emails, no-shows, refunds) act on every
    // row they find. Races are still tested, inside each file, with parallel requests.
    fileParallelism: false,
    // Only builds image URLs in tests; the real value comes from the environment.
    env: { SUPABASE_URL: process.env.SUPABASE_URL ?? 'https://example.supabase.co' },
  },
});
