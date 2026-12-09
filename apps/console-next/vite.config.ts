import { resolve } from 'node:path';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
import pkg from './package.json';

const backendUrl = process.env.VITE_BACKEND_URL ?? 'http://localhost:3000';

export default defineConfig({
  base: '/next/',
  plugins: [react()],
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
  },
  resolve: {
    alias: {
      '@': resolve(__dirname, './src'),
    },
  },
  server: {
    host: '0.0.0.0',
    port: 5174,
    strictPort: true,
    fs: { allow: [resolve(__dirname, '../..')] },
    proxy: {
      '/api': { target: backendUrl },
      // Trailing slash: Vite matches proxy keys with `url.startsWith(context)`,
      // so a bare '/term' would also capture '/terminal/<name>' (#75 boundary review).
      '/term/': { target: backendUrl, ws: true },
    },
  },
});
