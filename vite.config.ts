import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  server: { watch: { ignored: ['**/.local/**', '**/data/**'] } },
  build: { sourcemap: false, rollupOptions: { output: { manualChunks: { three: ['three'], diagrams: ['@xyflow/react'] } } } },
});
