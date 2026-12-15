import { defineConfig } from 'tsup';

/** Dual CJS + ESM output for the runtime client and the schema-only subpath. */
export default defineConfig({
  entry: ['src/index.ts', 'src/schema/index.ts'],
  format: ['cjs', 'esm'],
  dts: true,
  sourcemap: true,
  clean: true,
  target: 'node22',
});
