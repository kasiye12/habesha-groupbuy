const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const config = require('../config/env');
const { pool } = require('../db/pool');
const { getRuntimeSettings } = require('../services/settingsService');

function signToken(user) {
  return jwt.sign(
    { sub: user.id, role: user.role, phone: user.phone },
    config.jwtSecret,
    { expiresIn: '7d' }
  );
}

async function authenticate(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : null;
  if (!token) {
    return res.status(401).json({ error: 'Authentication required' });
  }
  try {
    const decoded = jwt.verify(token, config.jwtSecret);
    const [[user]] = await pool.query(
      `SELECT id, role, full_name, phone, email, telegram_id, telegram_username, referral_code, referred_by_user_id,
              language, zone, address, location_name, latitude, longitude, business_name, bank_short_code,
              bank_account_number, bank_account_name, telebirr_phone, vendor_status, created_at
       FROM users WHERE id = ?`,
      [decoded.sub]
    );
    if (!user) return res.status(401).json({ error: 'User not found' });
    req.user = user;
    next();
  } catch {
    return res.status(401).json({ error: 'Invalid or expired token' });
  }
}

async function optionalAuth(req, _res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : null;
  if (!token) return next();
  try {
    const decoded = jwt.verify(token, config.jwtSecret);
    const [[user]] = await pool.query(
      `SELECT id, role, full_name, phone, language, zone, vendor_status FROM users WHERE id = ?`,
      [decoded.sub]
    );
    if (user) req.user = user;
  } catch (_) {}
  next();
}

function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.user) return res.status(401).json({ error: 'Authentication required' });
    if (!roles.includes(req.user.role)) {
      return res.status(403).json({ error: `Access denied. Requires role: ${roles.join(' or ')}` });
    }
    next();
  };
}

/**
 * Cryptographic verification of Telegram Mini-App WebApp initData
 * per https://core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app
 * Uses the Admin-configured Telegram Bot Token from MySQL!
 */
async function validateTelegramInitData(initData) {
  if (!initData || typeof initData !== 'string') return { valid: false, reason: 'Missing initData' };
  const settings = await getRuntimeSettings();
  if (!settings.telegramBotToken) {
    return { valid: false, reason: 'Telegram Bot Token is not yet configured in Admin Settings.' };
  }

  const params = new URLSearchParams(initData);
  const hash = params.get('hash');
  if (!hash) return { valid: false, reason: 'Missing Telegram initData hash' };
  params.delete('hash');

  const dataCheckString = Array.from(params.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');

  const secretKey = crypto.createHmac('sha256', 'WebAppData').update(settings.telegramBotToken).digest();
  const calculated = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest('hex');

  const hashBuf = Buffer.from(hash, 'hex');
  const calcBuf = Buffer.from(calculated, 'hex');
  if (hashBuf.length !== calcBuf.length || !crypto.timingSafeEqual(hashBuf, calcBuf)) {
    return { valid: false, reason: 'Invalid Telegram initData signature' };
  }

  const authDate = Number(params.get('auth_date') || 0);
  if (authDate && Date.now() / 1000 - authDate > 86400) {
    return { valid: false, reason: 'Telegram initData expired' };
  }

  let tgUser = null;
  try {
    tgUser = JSON.parse(params.get('user') || 'null');
  } catch {}
  return { valid: Boolean(tgUser?.id), tgUser };
}

module.exports = { signToken, authenticate, optionalAuth, requireRole, validateTelegramInitData };
