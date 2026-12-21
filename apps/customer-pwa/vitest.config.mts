import { defineConfig } from 'vitest/config';

// Render checks for customer pages in happy-dom (no browser download needed).
export default defineConfig({
  esbuild: { jsx: 'automatic' },
  test: { environment: 'happy-dom', include: ['test/**/*.test.{ts,tsx}'] },
});
