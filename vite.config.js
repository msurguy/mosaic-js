import { defineConfig } from 'vite';

// Served from https://msurguy.github.io/mosaic-js/ on GitHub Pages, so assets
// need the repo name as their base. Override with BASE_PATH for other hosts.
export default defineConfig({
  base: process.env.BASE_PATH ?? '/mosaic-js/',
});
