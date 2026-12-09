import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';
import pkg from './package.json';

export default defineConfig({
  base: '/next/',
  resolve: {
    alias: {
      '@': resolve(__dirname, './src'),
    },
  },
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
  },
  test: {
    include: ['src/**/*.test.ts', 'src/**/*.test.tsx'],
    exclude: ['node_modules', 'dist'],
    environment: 'happy-dom',
    setupFiles: ['./src/test/setup.ts'],
    // Node 26's experimental Web Storage global would shadow happy-dom's `localStorage`.
    poolOptions: {
      forks: { execArgv: ['--no-experimental-webstorage'] },
      threads: { execArgv: ['--no-experimental-webstorage'] },
    },
  },
});
