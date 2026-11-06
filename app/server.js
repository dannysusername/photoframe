'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Fastify = require('fastify');

const cfg = require('./lib/config');
const db = require('./lib/db');
const state = require('./lib/state');
const pipeline = require('./lib/pipeline');
const library = require('./lib/library');
const backfill = require('./lib/backfill');

const PUBLIC = path.join(__dirname, 'public');

/** A short hash of everything the shell loads. */
function assetVersion() {
  const h = crypto.createHash('sha256');
  const walk = (dir) => {
    for (const name of fs.readdirSync(dir).sort()) {
      const abs = path.join(dir, name);
      const st = fs.statSync(abs);
      if (st.isDirectory()) walk(abs);
      else if (/\.(js|css)$/.test(name)) { h.update(name); h.update(fs.readFileSync(abs)); }
    }
  };
  try { walk(PUBLIC); } catch { return String(Date.now()); }
  return h.digest('hex').slice(0, 10);
}

function renderShell() {
  const html = fs.readFileSync(path.join(PUBLIC, 'index.html'), 'utf8');
  return html.split('__ASSETS__').join(assetVersion());
}

async function build(opts) {
  const app = Fastify({
    logger: (opts && opts.logger !== undefined) ? opts.logger : {
      level: process.env.LOG_LEVEL || 'info',
      // journald already stamps time and unit; keep our lines terse.
      base: undefined,
    },
    bodyLimit: 2 * 1024 * 1024,
    trustProxy: false,
    disableRequestLogging: true,
  });

  db.open();
  await pipeline.sweepStaging();

  await app.register(require('@fastify/multipart'), {
    // Per-file truncation is handled in the pipeline so one oversized file in a
    // drag-and-drop of 200 gets a clear message instead of failing the batch.
    throwFileSizeLimit: false,
    limits: {
      fileSize: cfg.MAX_UPLOAD_BYTES,
      files: 5000,
      fieldSize: 1024 * 1024,
    },
  });

  await app.register(require('@fastify/static'), {
    root: path.join(__dirname, 'public'),
    prefix: '/',
    index: false,
    setHeaders(res, filePath) {
      // The app shell must never be served stale after a deploy; assets are
      // versioned by query string in the HTML.
      if (/\.(html)$/.test(filePath)) res.setHeader('Cache-Control', 'no-cache');
      // Every reference to these carries a content hash, so a year is safe and
      // a changed file is a different URL rather than a stale cache entry.
      else res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    },
  });

  await app.register(require('./routes/api'));

  // Tie the database lifetime to the server's: without this a test harness (or
  // a reload) leaves prepared statements alive with no environment behind them.
  app.addHook('onClose', async () => { db.close(); });

  // The app shell carries ?v=<hash> on every asset. Deriving the hash from the
  // asset bytes at start-up - rather than a number someone has to remember to
  // bump - is what makes "deployed but the browser is still running the old
  // JavaScript" impossible. Assets stay cacheable for a year; the shell does not.
  const shell = renderShell();
  const sendShell = async (req, reply) => reply.header('Cache-Control', 'no-store').type('text/html').send(shell);
  app.get('/', sendShell);
  app.get('/display', sendShell);

  app.setNotFoundHandler((req, reply) => {
    if (req.url.startsWith('/api/') || req.url.startsWith('/img/')) {
      return reply.code(404).send({ error: 'Not found' });
    }
    return reply.header('Cache-Control', 'no-store').type('text/html').send(shell);
  });

  app.setErrorHandler((err, req, reply) => {
    req.log.error({ err, url: req.url }, 'request failed');
    const code = err.statusCode && err.statusCode >= 400 ? err.statusCode : 500;
    reply.code(code).send({ error: code === 500 ? 'Something went wrong on the frame.' : err.message });
  });

  state.init();

  // The background date pass. Kicked off after the server is listening and
  // deliberately not awaited: it yields to uploads and must never delay boot.
  setTimeout(() => { try { backfill.start(); } catch { /* never fatal */ } }, 3000).unref?.();

  return app;
}

async function main() {
  const app = await build();

  const shutdown = async (signal) => {
    app.log.info({ signal }, 'shutting down');
    try { await app.close(); } catch { }
    try { db.close(); } catch { }
    process.exit(0);
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('unhandledRejection', (err) => app.log.error({ err }, 'unhandled rejection'));

  await app.listen({ port: cfg.PORT, host: cfg.HOST });
  // Started here rather than in build(), so a test that builds the app does not
  // go out to the internet for a forecast.
  require('./lib/weather').start();
  require('./lib/hurricanes').start();
  require('./lib/garbage').start();
  app.log.info(
    { port: cfg.PORT, root: cfg.ROOT, photos: library.countReady() },
    'photoframe server ready'
  );
}

if (require.main === module) {
  main().catch((err) => {
    console.error('fatal:', err);
    process.exit(1);
  });
}

module.exports = { build };
