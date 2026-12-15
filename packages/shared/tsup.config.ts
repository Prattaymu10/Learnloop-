import { defineConfig } from 'tsup';

/**
 * Dual CJS + ESM output:
 *  - NestJS (CommonJS) resolves the `require` condition -> dist/index.js
 *  - Vite/TanStack Start (ESM, SSR) resolves the `import` condition -> dist/index.mjs
 */
export default defineConfig({
  entry: ['src/index.ts'],
  format: ['cjs', 'esm'],
  dts: true,
  sourcemap: true,
  clean: true,
  target: 'node22',
});
