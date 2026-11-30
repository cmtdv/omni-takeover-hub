import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: {
      '@omni-hub/shared-types': fileURLToPath(new URL('./packages/shared-types/src/index.ts', import.meta.url)),
      '@omni-hub/dpapi-vault': fileURLToPath(new URL('./packages/dpapi-vault/src/index.ts', import.meta.url)),
      '@omni-hub/cdp-sidecar/secret-envelope': fileURLToPath(new URL('./packages/cdp-sidecar/src/secret-envelope.ts', import.meta.url)),
      '@omni-hub/cdp-sidecar': fileURLToPath(new URL('./packages/cdp-sidecar/src/index.ts', import.meta.url)),
    },
  },
});
