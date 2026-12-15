import http from 'node:http';
import path from 'node:path';
import express from 'express';
import dotenv from 'dotenv';
import { createServer as createViteServer } from 'vite';
import { ensureStorageDirectories } from './server/config/constants.ts';
import { getDb } from './server/db/database.ts';
import { createApiRouter } from './server/routes/api.ts';
import { realtimeHub } from './server/realtime/wsHub.ts';
import { whatsappManager } from './server/whatsapp/baileysEngine.ts';
import { ensureMenuVoiceAsset, ensureWelcomeVoiceAssets } from './server/whatsapp/onboarding.ts';

dotenv.config();

process.on('uncaughtException', (err) => {
  console.error('[BWD-XMD] Uncaught exception kept alive:', err?.stack || err?.message || err);
});

process.on('unhandledRejection', (reason) => {
  console.error('[BWD-XMD] Unhandled rejection kept alive:', reason);
});

async function bootstrapServer() {
  ensureStorageDirectories();
  getDb();

  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '10mb' }));
  app.use(express.urlencoded({ extended: true }));

  app.use('/api', createApiRouter());

  if (process.env.NODE_ENV === 'production') {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  } else {
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false, allowedHosts: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  const server = http.createServer(app);
  realtimeHub.attach(server);

  const port = Number(process.env.PORT || 3000);
  server.listen(port, '0.0.0.0', () => {
    console.log(`[BWD-XMD] Server running on http://0.0.0.0:${port}`);
    // Pre-verify welcome & menu voice assets and permanently restore all paired WhatsApp sessions
    void ensureWelcomeVoiceAssets().catch(() => {});
    void ensureMenuVoiceAsset().catch(() => {});
    void whatsappManager.initializeAndRestore();
  });
}

void bootstrapServer();
