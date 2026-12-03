import path from "path"
import { fileURLToPath } from "url"
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'
import tailwindcss from '@tailwindcss/vite'
import { publicRouting } from './scripts/public-routing'
import { chunkRecovery } from './scripts/chunk-recovery'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

const manualChunkPackages: Record<string, string[]> = {
  'vendor-core': ['react', 'react-dom', 'react-router-dom', '@tanstack/react-query', 'zustand'],
  'vendor-ui': ['framer-motion', 'lucide-react', 'sonner', '@radix-ui/react-dialog', '@radix-ui/react-dropdown-menu', '@radix-ui/react-tabs'],
  'vendor-editor': ['@monaco-editor/react'],
  'vendor-monaco': ['monaco-editor'],
  'vendor-xlsx': ['xlsx'],
  'vendor-pdf': ['pdfjs-dist'],
  'vendor-sql-format': ['sql-formatter'],
  'vendor-diagram': ['@xyflow/react', 'dagre'],
  'vendor-markdown': ['react-markdown', 'remark-gfm'],
}

// https://vite.dev/config/
export default defineConfig({
  plugins: [react(), tailwindcss(), publicRouting(), chunkRecovery()],
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
  server: {
    proxy: {
      '/api': {
        target: 'http://localhost:3000',
        changeOrigin: true,
      },
    },
  },
  build: {
    manifest: true,
    // ponytail: monaco workers are already split; warn only when we exceed the current heavy-worker ceiling.
    chunkSizeWarningLimit: 7500,
    rollupOptions: {
      output: {
        manualChunks(id) {
          const normalizedId = id.replaceAll('\\', '/')
          // Keep Vite's shared preload helper out of lazy vendor chunks: otherwise
          // public dynamic imports statically pull in Monaco through that helper.
          if (normalizedId.includes('vite/preload-helper')) {
            return 'vendor-runtime'
          }
          for (const [chunkName, packageNames] of Object.entries(manualChunkPackages)) {
            if (packageNames.some((packageName) => normalizedId.includes(`/node_modules/${packageName}/`))) {
              return chunkName
            }
          }
        },
      }
    }
  },
  // @ts-expect-error Vitest config is accepted by Vite at runtime.
  test: {
    globals: true,
    environment: 'jsdom',
    include: ['src/**/*.test.{ts,tsx}'],
    setupFiles: './src/test/setup.ts',
    // The default "threads" pool breaks module resolution on Windows when the
    // project path contains spaces (e.g. "Data Explorer"); vmThreads is immune.
    pool: 'vmThreads',
    maxWorkers: 2,
    coverage: {
      provider: 'v8',
      include: ['src/**/*.{js,jsx,ts,tsx}'],
      exclude: ['**/*.{test,spec}.{js,jsx,ts,tsx}', '**/*.d.ts', 'src/test/**'],
      reporter: ['text', 'json-summary', 'json', 'lcov', 'html'],
      thresholds: {
        lines: 42.03,
        branches: 49.81,
        functions: 37.01,
        statements: 41.15,
        'src/core/services/api.service.ts': { branches: 90.17 },
        'src/core/utils/csv.ts': { branches: 93.75 },
        'src/presentation/modules/Query/QueryEditor.tsx': { branches: 65.14 },
      },
    },
  },
})
