import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: {
      // workers-oauth-provider imports WorkerEntrypoint from the Workers runtime.
      // Unit tests run in Node, so point that import at a tiny stub.
      'cloudflare:workers': resolve(import.meta.dirname, 'test/stubs/cloudflare-workers.ts'),
    },
  },
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts'],
    setupFiles: ['test/setup.ts'],
    server: { deps: { inline: ['@cloudflare/workers-oauth-provider'] } },
  },
});
