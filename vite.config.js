import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'

export default defineConfig({
  base: './',
  plugins: [vue()],
  // npm run dev 时，把覆盖网络中继和状态接口转发给 npm run server（默认 8080）。
  server: {
    host: true,
    proxy: {
      '/relay': { target: 'ws://127.0.0.1:8080', ws: true },
      '/api': 'http://127.0.0.1:8080',
    },
  },
})
