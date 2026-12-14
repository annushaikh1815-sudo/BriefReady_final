import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from './src/app.js';
import { checkpointDb } from './src/db.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BASE_PORT = Number(process.env.PORT || 3030);
const HOST = process.env.HOST || '0.0.0.0';
const DB_PATH = process.env.BRIEFREADY_DB || path.join(__dirname, 'data', 'briefready.db');

let server;
try {
  server = createApp({ dbPath: DB_PATH });
} catch (err) {
  console.error('Failed to initialize BriefReady application or database:', err);
  process.exit(1);
}

function listenWithFallback(port, attemptsLeft = 10) {
  const onError = (err) => {
    if (err.code === 'EADDRINUSE' && attemptsLeft > 0) {
      console.warn(`Port ${port} is in use, trying ${port + 1}...`);
      listenWithFallback(port + 1, attemptsLeft - 1);
    } else if (err.code === 'EACCES') {
      console.error(`Permission denied binding to ${HOST}:${port}. Try a port >= 1024.`);
      process.exit(1);
    } else {
      console.error('Failed to start BriefReady server:', err);
      process.exit(1);
    }
  };

  server.once('error', onError);

  server.listen(port, HOST, () => {
    server.removeListener('error', onError);
    const localHint = HOST === '0.0.0.0' ? '127.0.0.1' : HOST;
    console.log(`BriefReady server running at http://${localHint}:${port} (bound to ${HOST})`);
  });
}

listenWithFallback(BASE_PORT);

function gracefulShutdown(signal) {
  console.log(`\nReceived ${signal}, shutting down cleanly...`);
  if (server?.db) {
    checkpointDb(server.db);
  }
  if (server) {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  } else {
    process.exit(0);
  }
}

process.on('SIGINT', () => gracefulShutdown('SIGINT'));
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('uncaughtException', (err) => {
  console.error('Uncaught exception:', err);
  gracefulShutdown('uncaughtException');
});
process.on('unhandledRejection', (reason) => {
  console.error('Unhandled rejection:', reason);
});
