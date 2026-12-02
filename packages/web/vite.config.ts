import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

// @trellis/api is imported with `import type` only: no kernel code reaches the bundle.
export default defineConfig({
  plugins: [react()],
  resolve: { alias: { '@trellis/api': fileURLToPath(new URL('../kernel/src/server/apiTypes.ts', import.meta.url)) } },
  build: { outDir: 'dist', emptyOutDir: true, chunkSizeWarningLimit: 700 },
  test: { environment: 'jsdom', include: ['test/**/*.test.{ts,tsx}'] },
});
