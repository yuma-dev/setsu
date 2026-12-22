// the studio's own ui (canvas, rails, panels). the frames inside it load setsu from the app's vite on 5173
import { realpathSync } from "node:fs";
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  root: path.join(here, 'ui'),
  plugins: [react()],
  // the app's vite owns node_modules/.vite, sharing it makes each one re-optimize over the other
  cacheDir: path.join(here, 'local', 'vite-cache'),
  server: {
    host: '127.0.0.1',
    port: 5174,
    strictPort: true,
    fs: { allow: [path.resolve(here, '..'), realpathSync(path.join(here, '..', "node_modules/@fontsource-variable/inter"))] },
  },
});
