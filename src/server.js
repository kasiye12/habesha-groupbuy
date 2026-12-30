const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const config = require('./config/env');
const { pool } = require('./db/pool');
const { initDatabase } = require('./db/init');
const { runExpirySweep } = require('./services/escrowService');

const authRoutes = require('./routes/auth');
const catalogRoutes = require('./routes/catalog');
const orderRoutes = require('./routes/orders');
const paymentRoutes = require('./routes/payments');
const telegramRoutes = require('./routes/telegram');
const notificationRoutes = require('./routes/notifications');
const referralRoutes = require('./routes/referrals');
const vendorRoutes = require('./routes/vendor');
const adminRoutes = require('./routes/admin');

const app = express();
app.set('trust proxy', 1);

app.use(
  helmet({
    frameguard: false,
    crossOriginOpenerPolicy: false,
    crossOriginResourcePolicy: { policy: 'cross-origin' },
    referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'", 'https://telegram.org'],
        styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
        fontSrc: ["'self'", 'https://fonts.gstatic.com', 'data:'],
        imgSrc: ["'self'", 'data:', 'https:'],
        connectSrc: ["'self'", 'https://gateway.arifpay.org', 'https://gateway.arifpay.net'],
        frameAncestors: ["'self'", 'https://web.telegram.org', 'https://*.telegram.org', 'https://t.me'],
      },
    },
  })
);
app.use(cors());
app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: true }));

// Attach request correlation ID for observability & audit debugging
app.use((req, res, next) => {
  const reqId = req.headers['x-request-id'] || crypto.randomBytes(6).toString('hex');
  req.requestId = reqId;
  res.setHeader('X-Request-Id', reqId);
  next();
});

// Readiness & liveness health endpoint verifying live MySQL connectivity
app.get('/api/health', async (_req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({
      ok: true,
      service: 'habesha-groupbuy',
      db: 'connected',
      uptime_seconds: Math.round(process.uptime()),
      time: new Date().toISOString(),
    });
  } catch (err) {
    res.status(503).json({ ok: false, service: 'habesha-groupbuy', db: 'disconnected', error: err.message });
  }
});

app.use('/api', authRoutes);
app.use('/api', catalogRoutes);
app.use('/api', orderRoutes);
app.use('/api', paymentRoutes);
app.use('/api', telegramRoutes);
app.use('/api', notificationRoutes);
app.use('/api', referralRoutes);
app.use('/api', vendorRoutes);
app.use('/api', adminRoutes);

const publicDir = path.resolve(__dirname, '../public');
const indexHtmlPath = path.join(publicDir, 'index.html');

function escapeHtmlAttr(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function getVersionedUploadUrl(baseUrl, imagePath) {
  if (!imagePath) return '';
  const clean = String(imagePath).split('?')[0];
  let v = '';
  try {
    const st = fs.statSync(path.join(publicDir, clean));
    v = `?v=${Math.floor(st.mtimeMs / 1000)}`;
  } catch {}
  return `${baseUrl}${clean}${v}`;
}

// Inject Open Graph preview tags (including real product photo) for shared Telegram/WhatsApp links
app.get('/', async (req, res, next) => {
  try {
    const groupCode = req.query.group ? String(req.query.group).trim() : '';
    const productId = req.query.product ? Number(req.query.product) : 0;
    if (!groupCode && !productId) return next();

    const proto = req.headers['x-forwarded-proto'] || req.protocol;
    const host = req.headers['x-forwarded-host'] || req.get('host');
    const baseUrl = `${proto}://${host}`;

    let ogTitle = 'Hibret Gebeya — ህብረት ገበያ';
    let ogDesc = 'Buy together and unlock wholesale prices with ArifPay & telebirr escrow.';
    let ogImage = `${baseUrl}/assets/hibret-gebeya-logo.png`;

    if (groupCode) {
      const [[g]] = await pool.query(
        `SELECT g.code, g.target_size, g.paid_count, g.location_name, p.title_en, p.title_am, p.group_price, p.regular_price, p.image_path
         FROM group_buys g JOIN products p ON p.id = g.product_id WHERE g.code = ? LIMIT 1`,
        [groupCode]
      );
      if (g) {
        const left = Math.max(0, Number(g.target_size) - Number(g.paid_count));
        ogTitle = `${g.title_en} — ${g.group_price} ETB (${left} slot${left === 1 ? '' : 's'} left!)`;
        ogDesc = `Join group ${g.code}${g.location_name ? ` near ${g.location_name}` : ''} (was ${g.regular_price} ETB). Protected by ArifPay/telebirr Escrow.`;
        if (g.image_path) ogImage = getVersionedUploadUrl(baseUrl, g.image_path);
      }
    } else if (productId) {
      const [[p]] = await pool.query(
        `SELECT title_en, title_am, group_price, regular_price, image_path FROM products WHERE id = ? LIMIT 1`,
        [productId]
      );
      if (p) {
        ogTitle = `${p.title_en} — ${p.group_price} ETB Group Price`;
        ogDesc = `Save vs ${p.regular_price} ETB regular price. Protected by ArifPay/telebirr Escrow.`;
        if (p.image_path) ogImage = getVersionedUploadUrl(baseUrl, p.image_path);
      }
    }

    const html = fs.readFileSync(indexHtmlPath, 'utf8');
    const ogTags = [
      `<meta property="og:type" content="website" />`,
      `<meta property="og:title" content="${escapeHtmlAttr(ogTitle)}" />`,
      `<meta property="og:description" content="${escapeHtmlAttr(ogDesc)}" />`,
      `<meta property="og:image" content="${escapeHtmlAttr(ogImage)}" />`,
      `<meta name="twitter:card" content="summary_large_image" />`,
      `<meta name="twitter:title" content="${escapeHtmlAttr(ogTitle)}" />`,
      `<meta name="twitter:description" content="${escapeHtmlAttr(ogDesc)}" />`,
      `<meta name="twitter:image" content="${escapeHtmlAttr(ogImage)}" />`,
    ].join('\n  ');

    res.setHeader('Cache-Control', 'no-cache');
    return res.send(html.replace('</head>', `  ${ogTags}\n</head>`));
  } catch (err) {
    return next();
  }
});

app.use(express.static(publicDir, {
  maxAge: '5m',
  setHeaders: (res, filePath) => {
    if (filePath.endsWith('index.html')) {
      res.setHeader('Cache-Control', 'no-cache');
    }
  },
}));

app.get('/{*splat}', (req, res, next) => {
  if (req.path.startsWith('/api/')) return res.status(404).json({ error: 'API endpoint not found' });
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(indexHtmlPath);
});

// Global error handler
app.use((err, _req, res, _next) => {
  console.error('[server error]', err);
  res.status(err.statusCode || 500).json({ error: err.message || 'Internal server error' });
});

async function start() {
  await initDatabase({ seed: true });

  // Background expiry & auto-refund cron worker every 30 seconds
  const sweepTimer = setInterval(async () => {
    try {
      const result = await runExpirySweep();
      if (result.releasedLocks || result.expiredGroups || result.refundedOrders) {
        console.log('[cron:expiry]', result);
      }
    } catch (err) {
      console.error('[cron:expiry error]', err.message);
    }
  }, 30 * 1000);
  sweepTimer.unref();

  const server = app.listen(config.port, () => {
    console.log(`Hibret Gebeya Platform running at http://localhost:${config.port}`);
    console.log('ArifPay API keys are NOT hardcoded — configure them in Admin Settings UI.');
  });

  const shutdown = (signal) => {
    console.log(`[server] Received ${signal}, shutting down gracefully...`);
    clearInterval(sweepTimer);
    server.close(async () => {
      try { await pool.end(); } catch (_) {}
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 8000).unref();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('unhandledRejection', (reason) => {
    console.error('[server unhandledRejection]', reason);
  });
}

if (require.main === module) {
  start().catch((err) => {
    console.error('Fatal startup error:', err);
    process.exit(1);
  });
}

module.exports = { app, start };
