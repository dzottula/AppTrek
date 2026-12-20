import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  server: {
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:8000',
        changeOrigin: true,
      },
    },
  },
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: './vitest.setup.ts',
    // Тяжёлое дерево/провайдеры интеграционных тестов под нагрузкой полного
    // прогона не укладываются в дефолтные 5000 мс; ассерты не ослабляются.
    testTimeout: 15000,
    hookTimeout: 15000,
  },
});
