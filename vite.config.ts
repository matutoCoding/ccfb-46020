import { defineConfig } from 'vite';

// 林业样地点云系统 —— 纯 TypeScript + 原生 WebGL2，无运行时第三方依赖
export default defineConfig({
  base: './',
  server: {
    host: '127.0.0.1',
    port: 5180,
    strictPort: false,
    // 开发期允许无头冒烟脚本访问
    headers: {
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'credentialless',
    },
  },
  build: {
    target: 'es2022',
    chunkSizeWarningLimit: 4000,
    rollupOptions: {
      output: {
        // worker 单独打包，主包保持精简
        manualChunks: undefined,
      },
    },
  },
  worker: {
    format: 'es',
  },
});
