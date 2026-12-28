const express = require('express');
const { handleBotUpdate } = require('../services/telegramService');

const router = express.Router();

/**
 * Telegram Bot Webhook endpoint (registered via Admin Settings -> Register Mini-App Webhook).
 * Always responds HTTP 200 OK so Telegram doesn't repeatedly retry non-critical failures.
 */
router.post('/telegram/webhook', async (req, res) => {
  try {
    const proto = req.headers['x-forwarded-proto'] || req.protocol;
    const host = req.headers['x-forwarded-host'] || req.get('host');
    const reqUrl = host ? `${proto}://${host}` : null;
    const result = await handleBotUpdate(req.body || {}, reqUrl);
    return res.status(200).json({ ok: true, ...result });
  } catch (err) {
    console.error('[telegram webhook error]', err.message);
    return res.status(200).json({ ok: false, error: err.message });
  }
});

module.exports = router;
