import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { resolve } from 'path';

// 最小 Web 壳：开发态页面**直连**内核 http://127.0.0.1:26791（跨域由内核侧发 CORS，
// 见 ANTBOX.md §4.2）。这里刻意**不配 Vite /api 代理** —— 代理会把「传输端」细节
// 泄漏进构建配置，M4 换成宿主签名转发时又要返工。传输细节只允许活在
// src/lib/kernel-client.ts 的开发态实现里。
export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      '@': resolve(__dirname, 'src'),
    },
  },
  server: {
    port: 5173,
    // 与内核同一哲学：绑不上就明确失败，不静默换端口。
    // 静默漂移会让 README/rules 写的 5173 和 `ui:audit` 的默认地址一起失效。
    strictPort: true,
  },
  build: {
    target: 'esnext',
  },
});
