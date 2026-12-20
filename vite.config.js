import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

// https://vite.dev/config/
export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
    {
      name: 'dev-html-rewrite',
      configureServer(server) {
        server.middlewares.use((req, res, next) => {
          if (req.url === '/' || req.url === '/index.html') {
            req.url = '/index.dev.html';
          }
          next();
        });
      }
    }
  ],
  build: {
    rollupOptions: {
      input: {
        main: './index.dev.html'
      }
    }
  },
  server: {
    proxy: {
      '/api': {
        // `npm run dev` in cloudflare-worker (wrangler dev)
        target: 'http://localhost:8787',
        changeOrigin: true,
      }
    }
  }
})
