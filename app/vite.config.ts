import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  plugins: [react()],
  server: {
    port: 6162,
    proxy: {
      '/api': 'http://127.0.0.1:6161',
      '/files': 'http://127.0.0.1:6161',
    },
  },
  build: {
    outDir: 'dist',
    chunkSizeWarningLimit: 2500,
    // 手机浏览器内核跨度很大（系统浏览器、微信/QQ 内置、墨水屏自带浏览器）。
    // 默认 target 会保留 ?. / ?? / 类字段等新语法，老内核直接 SyntaxError ——
    // 整个 bundle 不执行，页面就停在空白或上一帧。降到 es2019 覆盖 iOS 13+ / Chrome 79+。
    target: ['es2019', 'safari13', 'chrome79', 'firefox78', 'edge79'],
  },
})
