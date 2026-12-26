import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'path';

export default defineConfig({
  plugins: [react()],
  // Electron 生产模式通过 file:// 加载，必须用相对路径
  base: './',
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
      '@growth-partner/kernel': path.resolve(__dirname, '../../packages/kernel/src'),
      '@growth-partner/model-gateway': path.resolve(__dirname, '../../packages/model-gateway/src'),
      '@growth-partner/ui': path.resolve(__dirname, '../../packages/ui/src'),
    },
  },
  server: {
    port: 5173,
    proxy: {
      '/api': 'http://localhost:3001',
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
});
