import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { defineConfig, type Connect, type Plugin } from 'vite';

const base = '/chat-app/';

const oauthCallback: Connect.NextHandleFunction = (req, _res, next) => {
  if (req.url?.split('?')[0] === '/chat/oauth-callback') req.url = base + 'index.html';
  next();
};

function chatShell(): Plugin {
  let outDir: string;
  return {
    name: 'hlchat-shell',
    configResolved(config) {
      outDir = resolve(config.root, config.build.outDir);
    },
    configureServer(server) {
      server.middlewares.use(oauthCallback);
    },
    configurePreviewServer(server) {
      server.middlewares.use(oauthCallback);
    },
    writeBundle(_options, bundle) {
      const assets = Object.keys(bundle).filter(file => file.startsWith('assets/')).sort();
      for (const output of Object.values(bundle)) {
        if (output.type !== 'chunk') continue;
        const leak = Object.keys(output.modules).find(id =>
          /\/src\/(App\.tsx|components\/(?!chat\/|common\/)|services\/(apiClient|preferences)\.ts|i18n\/faceKiosk\.ts)/.test(id.replaceAll('\\', '/')));
        if (leak) throw new Error('Unexpected ERP module in HLchat: ' + leak);
      }
      const files = ['manifest.webmanifest', 'logo.svg', 'icon.svg', 'icon-192.png', 'icon-512.png', 'maskable-512.png', ...assets];
      const shell = [base, ...files.map(file => base + file)];
      const workerPath = resolve(outDir, 'sw.js');
      const worker = readFileSync(workerPath, 'utf8');
      const hash = createHash('sha256').update(worker);
      for (const file of ['index.html', ...files]) hash.update(readFileSync(resolve(outDir, file)));
      writeFileSync(workerPath, worker.replace('__BUILD_ID__', hash.digest('hex').slice(0, 16))
        .replace('__CHAT_SHELL__', JSON.stringify(shell)));
    },
  };
}

export default defineConfig({
  base,
  plugins: [react(), tailwindcss(), chatShell()],
  server: {
    port: 5173,
    proxy: {
      '/chat-api': { target: 'http://127.0.0.1:17656', ws: true },
    },
  },
});
