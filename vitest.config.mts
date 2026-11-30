import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: {
      '@omni-hub/shared-types': fileURLToPath(new URL('./packages/shared-types/src/index.ts', import.meta.url)),
      '@omni-hub/dpapi-vault': fileURLToPath(new URL('./packages/dpapi-vault/src/index.ts', import.meta.url)),
    },
  },
});
