const express = require('express');
const bcrypt = require('bcryptjs');
const { rateLimit } = require('express-rate-limit');
const { pool } = require('../db/pool');
const { sha256, generateNumericOtp } = require('../config/crypto');
const { signToken, authenticate, validateTelegramInitData } = require('../middleware/auth');
const { getPublicConfig, getRuntimeSettings } = require('../services/settingsService');
const { logAudit } = require('../services/auditService');
const { sendNotification, notifyRole } = require('../services/notificationService');
const { normalizeEthiopianPhone } = require('../services/arifpayClient');
const { getCachedBotUsername } = require('../services/telegramService');

const router = express.Router();

const otpLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { error: 'Too many OTP requests. Please wait a few minutes.' },
});

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { error: 'Too many authentication attempts. Please try again shortly.' },
});

router.get('/config/public', async (_req, res) => {
  try {
    const cfg = await getPublicConfig();
    const rt = await getRuntimeSettings();
    const botUsername = rt.hasTelegramBotToken ? await getCachedBotUsername() : null;
    let publicAppUrl = null;
    if (rt.notifyUrl && /^https:\/\/.+/i.test(rt.notifyUrl)) {
      try { publicAppUrl = new URL(rt.notifyUrl).origin; } catch (_) {}
    }
    res.json({
      ...cfg,
      telegram_configured: rt.hasTelegramBotToken,
      telegram_bot_username: botUsername || null,
      public_app_url: publicAppUrl,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/auth/register', authLimiter, async (req, res) => {
  try {
    const { full_name, phone, email, password, role, zone, address, business_name, language } = req.body || {};
    if (!full_name || !phone || !password) {
      return res.status(400).json({ error: 'Full name, phone number, and password are required.' });
    }
    const cleanPhone = `+${normalizeEthiopianPhone(phone)}`;
    const allowedRole = role === 'vendor' ? 'vendor' : 'customer';
    const [existing] = await pool.query('SELECT id FROM users WHERE phone = ?', [cleanPhone]);
    if (existing.length > 0) {
      return res.status(409).json({ error: 'An account with this phone number already exists.' });
    }

    const passwordHash = await bcrypt.hash(String(password), 10);
    const [ins] = await pool.query(
      `INSERT INTO users (role, full_name, phone, email, password_hash, language, zone, address, business_name)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        allowedRole,
        String(full_name).trim(),
        cleanPhone,
        email ? String(email).trim() : null,
        passwordHash,
        language === 'en' ? 'en' : 'am',
        zone === 'sebeta_hawas' ? 'sebeta_hawas' : 'addis_ababa',
        address ? String(address).trim() : null,
        allowedRole === 'vendor' ? (business_name || full_name) : null,
      ]
    );

    const [[user]] = await pool.query(
      `SELECT id, role, full_name, phone, email, language, zone, address, business_name, vendor_status FROM users WHERE id = ?`,
      [ins.insertId]
    );
    await logAudit({
      actorId: user.id,
      actorRole: user.role,
      action: 'USER_REGISTERED',
      entityType: 'user',
      entityId: user.id,
      ipAddress: req.ip,
      details: { role: user.role, phone: user.phone },
    });

    if (user.role === 'vendor') {
      await notifyRole('admin', {
        category: 'APPROVAL',
        severity: 'info',
        title: 'New Vendor Registered',
        titleAm: 'አዲስ ሻጭ ተመዝግቧል',
        message: `${user.business_name || user.full_name} (${user.phone}) joined as a vendor.`,
        messageAm: `${user.business_name || user.full_name} (${user.phone}) እንደ ሻጭ ተመዝግበዋል።`,
        actionView: 'admin',
        actionTab: 'vendors',
        entityType: 'user',
        entityId: user.id,
      });
    }

    await sendNotification({
      userId: user.id,
      category: 'SYSTEM',
      severity: 'success',
      title: 'Welcome to Habesha Group-Buy!',
      titleAm: 'እንኳን ወደ ሐበሻ ግሩፕ-ባይ በደህና መጡ!',
      message: user.role === 'vendor'
        ? 'Your vendor portal is ready. Upload products for Admin approval to start selling.'
        : 'Join a group buy to save with ArifPay & telebirr escrow protection.',
      messageAm: user.role === 'vendor'
        ? 'የሻጭ ፖርታልዎ ዝግጁ ነው። ምርቶችዎን ለአድሚን ማረጋገጫ ያስገቡ።'
        : 'በቡድን በመግዛት በአሪፍፔይ/ቴሌብር ኤስክሮው ጥበቃ ይቆጥቡ።',
      actionView: user.role === 'vendor' ? 'vendor' : 'shop',
    });

    res.status(201).json({ token: signToken(user), user });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/auth/login', authLimiter, async (req, res) => {
  try {
    const { identifier, phone, email, password } = req.body || {};
    const loginId = String(identifier || phone || email || '').trim();
    if (!loginId || !password) {
      return res.status(400).json({ error: 'Phone/email and password are required.' });
    }

    let normalizedPhone = loginId;
    if (!loginId.includes('@')) {
      normalizedPhone = `+${normalizeEthiopianPhone(loginId)}`;
    }

    const [[user]] = await pool.query(
      `SELECT * FROM users WHERE phone = ? OR phone = ? OR email = ? LIMIT 1`,
      [loginId, normalizedPhone, loginId]
    );
    if (!user) return res.status(401).json({ error: 'Invalid credentials.' });

    const ok = await bcrypt.compare(String(password), user.password_hash);
    if (!ok) return res.status(401).json({ error: 'Invalid credentials.' });

    const { password_hash, ...safeUser } = user;
    await logAudit({
      actorId: user.id,
      actorRole: user.role,
      action: 'USER_LOGIN',
      entityType: 'user',
      entityId: user.id,
      ipAddress: req.ip,
    });
    res.json({ token: signToken(user), user: safeUser });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/auth/otp/request', otpLimiter, async (req, res) => {
  try {
    const { phone } = req.body || {};
    if (!phone) return res.status(400).json({ error: 'Phone number is required.' });
    const cleanPhone = `+${normalizeEthiopianPhone(phone)}`;
    const code = generateNumericOtp(6);
    await pool.query(
      `INSERT INTO phone_otps (phone, code_hash, expires_at) VALUES (?, ?, DATE_ADD(NOW(), INTERVAL 5 MINUTE))`,
      [cleanPhone, sha256(code)]
    );

    const settings = await getRuntimeSettings();
    const [[existingUser]] = await pool.query('SELECT id FROM users WHERE phone = ?', [cleanPhone]);
    if (existingUser) {
      await sendNotification({
        userId: existingUser.id,
        title: 'Login OTP',
        message: `Your login code is ${code} (valid 5 min).`,
      });
    }

    // Only expose dev preview OTP when SMS gateway is not configured and not production
    const response = {
      ok: true,
      phone: cleanPhone,
      message: 'OTP generated and valid for 5 minutes.',
    };
    if (process.env.NODE_ENV !== 'production' && !settings.hasSmsApiKey) {
      response.dev_otp_preview = code;
    }
    res.json(response);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/auth/otp/verify', otpLimiter, async (req, res) => {
  try {
    const { phone, code, full_name } = req.body || {};
    if (!phone || !code) return res.status(400).json({ error: 'Phone and OTP code are required.' });
    const cleanPhone = `+${normalizeEthiopianPhone(phone)}`;

    const [[otpRow]] = await pool.query(
      `SELECT * FROM phone_otps WHERE phone = ? AND consumed = 0 ORDER BY id DESC LIMIT 1`,
      [cleanPhone]
    );
    if (!otpRow || new Date(otpRow.expires_at).getTime() <= Date.now()) {
      return res.status(400).json({ error: 'OTP expired or not requested.' });
    }
    if (otpRow.attempts >= 5) {
      return res.status(423).json({ error: 'OTP locked after too many failed attempts. Request a new code.' });
    }
    if (sha256(String(code).trim()) !== otpRow.code_hash) {
      await pool.query('UPDATE phone_otps SET attempts = attempts + 1 WHERE id = ?', [otpRow.id]);
      return res.status(400).json({ error: 'Invalid OTP code.' });
    }

    await pool.query('UPDATE phone_otps SET consumed = 1 WHERE id = ?', [otpRow.id]);

    let [[user]] = await pool.query('SELECT * FROM users WHERE phone = ?', [cleanPhone]);
    if (!user) {
      const dummyHash = await bcrypt.hash(sha256(Date.now() + cleanPhone), 10);
      const [ins] = await pool.query(
        `INSERT INTO users (role, full_name, phone, password_hash, language, zone)
         VALUES ('customer', ?, ?, ?, 'am', 'addis_ababa')`,
        [full_name || `Shopper ${cleanPhone.slice(-4)}`, cleanPhone, dummyHash]
      );
      [[user]] = await pool.query('SELECT * FROM users WHERE id = ?', [ins.insertId]);
    }

    const { password_hash, ...safeUser } = user;
    res.json({ token: signToken(user), user: safeUser });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/auth/telegram', async (req, res) => {
  try {
    const { initData } = req.body || {};
    const verification = await validateTelegramInitData(initData);
    if (!verification.valid) {
      return res.status(401).json({ error: verification.reason || 'Telegram authentication failed.' });
    }

    const tg = verification.tgUser;
    const tgId = String(tg.id);
    let [[user]] = await pool.query('SELECT * FROM users WHERE telegram_id = ?', [tgId]);
    if (!user) {
      const fullName = [tg.first_name, tg.last_name].filter(Boolean).join(' ') || `TG User ${tgId.slice(-4)}`;
      const phonePlaceholder = `+251000${tgId.slice(-6).padStart(6, '0')}`;
      const dummyHash = await bcrypt.hash(sha256(tgId + Date.now()), 10);
      const [ins] = await pool.query(
        `INSERT INTO users (role, full_name, phone, password_hash, telegram_id, telegram_username, language, zone)
         VALUES ('customer', ?, ?, ?, ?, ?, ?, 'addis_ababa')`,
        [fullName, phonePlaceholder, dummyHash, tgId, tg.username || null, tg.language_code === 'en' ? 'en' : 'am']
      );
      [[user]] = await pool.query('SELECT * FROM users WHERE id = ?', [ins.insertId]);
    }

    const { password_hash, ...safeUser } = user;
    res.json({ token: signToken(user), user: safeUser });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/auth/me', authenticate, async (req, res) => {
  res.json({ user: req.user });
});

router.put('/auth/profile', authenticate, async (req, res) => {
  try {
    const {
      full_name, phone, email, language, zone, address,
      business_name, bank_short_code, bank_account_number, bank_account_name, telebirr_phone,
    } = req.body || {};

    let normalizedPhone = null;
    if (phone && String(phone).trim()) {
      normalizedPhone = `+${normalizeEthiopianPhone(phone)}`;
      const [conflict] = await pool.query('SELECT id FROM users WHERE phone = ? AND id != ?', [normalizedPhone, req.user.id]);
      if (conflict.length > 0) {
        return res.status(409).json({ error: 'That phone number is already linked to another account.' });
      }
    }

    await pool.query(
      `UPDATE users SET
        full_name = COALESCE(?, full_name),
        phone = COALESCE(?, phone),
        email = COALESCE(?, email),
        language = COALESCE(?, language),
        zone = COALESCE(?, zone),
        address = COALESCE(?, address),
        business_name = COALESCE(?, business_name),
        bank_short_code = COALESCE(?, bank_short_code),
        bank_account_number = COALESCE(?, bank_account_number),
        bank_account_name = COALESCE(?, bank_account_name),
        telebirr_phone = COALESCE(?, telebirr_phone)
       WHERE id = ?`,
      [
        full_name || null,
        normalizedPhone,
        email !== undefined ? email : null,
        ['am', 'en'].includes(language) ? language : null,
        ['addis_ababa', 'sebeta_hawas'].includes(zone) ? zone : null,
        address !== undefined ? address : null,
        business_name !== undefined ? business_name : null,
        bank_short_code !== undefined ? bank_short_code : null,
        bank_account_number !== undefined ? bank_account_number : null,
        bank_account_name !== undefined ? bank_account_name : null,
        telebirr_phone !== undefined ? telebirr_phone : null,
        req.user.id,
      ]
    );

    const [[updated]] = await pool.query(
      `SELECT id, role, full_name, phone, email, telegram_id, telegram_username, language, zone,
              address, business_name, bank_short_code, bank_account_number, bank_account_name,
              telebirr_phone, vendor_status
       FROM users WHERE id = ?`,
      [req.user.id]
    );
    res.json({ user: updated });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
