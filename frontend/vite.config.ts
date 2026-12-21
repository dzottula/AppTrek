import { loadEnv } from 'vite';
import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

export default defineConfig(({ mode }) => {
  // The root .env holds API_PORT; fall back to the default published port.
  const env = loadEnv(mode, '..', 'API_PORT');
  const revision = loadEnv(mode, '..', 'BUILD_REVISION').BUILD_REVISION || 'development';
  if (revision !== 'development' && !/^[0-9a-f]{40}$/.test(revision)) {
    throw new Error('BUILD_REVISION must be a full Git SHA');
  }
  const apiPort = env.API_PORT || '8000';
  return {
    plugins: [react(), {
      name: 'apptrek-provenance',
      transformIndexHtml: {
        order: 'pre',
        handler: (html: string) => html.replace('%VITE_BUILD_REVISION%', revision),
      },
      generateBundle() {
        this.emitFile({ type: 'asset', fileName: 'version.json',
          source: JSON.stringify({ revision }) });
      },
    }],
    build: {
      rollupOptions: {
        output: {
          manualChunks(id: string) {
            if (!id.includes('node_modules')) return undefined;
            if (/node_modules[\\/](react|react-dom|scheduler)[\\/]/.test(id)) return 'vendor-react';
            if (/node_modules[\\/](react-router|react-router-dom|@remix-run|cookie|set-cookie-parser)[\\/]/.test(id)) return 'vendor-router';
            return 'vendor';
          },
        },
      },
    },
    server: {
      proxy: {
        '/api': {
          target: `http://127.0.0.1:${apiPort}`,
          changeOrigin: true,
        },
      },
    },
    test: {
      environment: 'jsdom',
      globals: true,
      setupFiles: './vitest.setup.ts',
      // Integration-test trees/providers under full-suite load exceed the default
      // 5000 ms; assertions are not weakened.
      testTimeout: 15000,
      hookTimeout: 15000,
    },
  };
});
