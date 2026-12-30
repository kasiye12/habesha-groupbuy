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
const { isValidCoord, normalizeZoneLabel } = require('../services/geoService');
const {
  generateUniqueCode,
  ensureUserReferralCode,
  getReferralSettings,
  linkVendorToAffiliate,
  linkCustomerReferrer,
} = require('../services/referralService');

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
    const { full_name, phone, email, password, role, zone, address, business_name, language, referral_code, ref } = req.body || {};
    if (!full_name || !phone || !password) {
      return res.status(400).json({ error: 'Full name, phone number, and password are required.' });
    }
    const cleanPhone = `+${normalizeEthiopianPhone(phone)}`;
    const allowedRole = ['vendor', 'affiliate'].includes(role) ? role : 'customer';
    const [existing] = await pool.query('SELECT id FROM users WHERE phone = ?', [cleanPhone]);
    if (existing.length > 0) {
      return res.status(409).json({ error: 'An account with this phone number already exists.' });
    }

    const passwordHash = await bcrypt.hash(String(password), 10);
    const ownRefCode = allowedRole === 'customer'
      ? await generateUniqueCode('CUS', 'users', 'referral_code')
      : null;

    const [ins] = await pool.query(
      `INSERT INTO users (role, full_name, phone, email, password_hash, referral_code, language, zone, address, business_name)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        allowedRole,
        String(full_name).trim(),
        cleanPhone,
        email ? String(email).trim() : null,
        passwordHash,
        ownRefCode,
        language === 'en' ? 'en' : 'am',
        zone ? normalizeZoneLabel(zone) : 'addis_ababa',
        address ? String(address).trim() : null,
        allowedRole === 'vendor' ? (business_name || full_name) : null,
      ]
    );

    const refSettings = await getReferralSettings();
    let affiliateLinked = null;
    let customerLinked = null;
    const inboundCode = String(referral_code || ref || '').trim().toUpperCase();

    if (allowedRole === 'customer') {
      await pool.query('INSERT IGNORE INTO customer_referral_wallets (user_id) VALUES (?)', [ins.insertId]);
      if (inboundCode) {
        customerLinked = await linkCustomerReferrer({ newUserId: ins.insertId, referralCode: inboundCode, ipAddress: req.ip });
      }
    } else if (allowedRole === 'vendor' && inboundCode) {
      affiliateLinked = await linkVendorToAffiliate({ vendorId: ins.insertId, affiliateCode: inboundCode, ipAddress: req.ip });
    } else if (allowedRole === 'affiliate') {
      const affCode = await generateUniqueCode('AFF', 'affiliates', 'referral_code');
      const [affIns] = await pool.query(
        `INSERT INTO affiliates (user_id, referral_code, status, commission_rate, commission_duration, telebirr_phone)
         VALUES (?, ?, 'PENDING', ?, ?, ?)`,
        [ins.insertId, affCode, refSettings.affiliate_default_percent, refSettings.affiliate_default_duration, cleanPhone]
      );
      await pool.query('INSERT IGNORE INTO affiliate_wallets (affiliate_id) VALUES (?)', [affIns.insertId]);
      await notifyRole('admin', {
        category: 'AFFILIATE',
        severity: 'info',
        title: 'New Affiliate Worker Application',
        titleAm: 'አዲስ የአፊሊዬት ሰራተኛ ማመልከቻ',
        message: `${String(full_name).trim()} (${cleanPhone}) registered as an affiliate worker and awaits approval.`,
        actionView: 'admin',
        actionTab: 'affiliates',
        entityType: 'affiliate',
        entityId: affIns.insertId,
      });
    }

    const [[user]] = await pool.query(
      `SELECT id, role, full_name, phone, email, referral_code, language, zone, address, business_name, vendor_status FROM users WHERE id = ?`,
      [ins.insertId]
    );
    await logAudit({
      actorId: user.id,
      actorRole: user.role,
      action: 'USER_REGISTERED',
      entityType: 'user',
      entityId: user.id,
      ipAddress: req.ip,
      details: { role: user.role, phone: user.phone, referral_code_used: inboundCode || null },
    });

    if (user.role === 'vendor') {
      await notifyRole('admin', {
        category: 'APPROVAL',
        severity: 'info',
        title: 'New Vendor Registered',
        titleAm: 'አዲስ ሻጭ ተመዝግቧል',
        message: `${user.business_name || user.full_name} (${user.phone}) joined as a vendor${affiliateLinked ? ` via affiliate ${affiliateLinked.referralCode}` : ''}.`,
        messageAm: `${user.business_name || user.full_name} (${user.phone}) እንደ ሻጭ ተመዝግበዋል።`,
        actionView: 'admin',
        actionTab: 'vendors',
        entityType: 'user',
        entityId: user.id,
      });
      if (affiliateLinked) {
        await sendNotification({
          userId: affiliateLinked.affiliateUserId,
          targetRole: 'affiliate',
          category: 'AFFILIATE',
          severity: 'success',
          title: 'New Vendor Registered Under Your Link!',
          titleAm: 'በአገናኝዎ አዲስ ሻጭ ተመዝግቧል!',
          message: `${user.business_name || user.full_name} registered using your referral code (${affiliateLinked.referralCode}). Pending Admin approval.`,
          actionView: 'affiliate',
          entityType: 'user',
          entityId: user.id,
        });
      }
    }
    if (customerLinked) {
      await sendNotification({
        userId: customerLinked.referrerUserId,
        targetRole: 'customer',
        category: 'REFERRAL',
        severity: 'success',
        title: 'Friend Joined via Your Referral Link!',
        titleAm: 'ጓደኛዎ በግብዣ አገናኝዎ ተመዝግቧል!',
        message: `${user.full_name} joined! You will earn referral commission when they complete an eligible group-buy delivery.`,
        actionView: 'profile',
        entityType: 'user',
        entityId: user.id,
      });
    }

    await sendNotification({
      userId: user.id,
      category: 'SYSTEM',
      severity: 'success',
      title: 'Welcome to Hibret Gebeya!',
      titleAm: 'እንኳን ወደ ህብረት ገበያ በደህና መጡ!',
      message: user.role === 'vendor'
        ? 'Your vendor portal is ready. Upload products for Admin approval to start selling.'
        : user.role === 'affiliate'
          ? 'Your affiliate worker application is submitted. Once approved by Admin, your unique vendor referral link will activate.'
          : 'Join a group buy to save with ArifPay & telebirr escrow protection, and share your referral link to earn!',
      messageAm: user.role === 'vendor'
        ? 'የሻጭ ፖርታልዎ ዝግጁ ነው። ምርቶችዎን ለአድሚን ማረጋገጫ ያስገቡ።'
        : user.role === 'affiliate'
          ? 'የአፊሊዬት ማመልከቻዎ ገብቷል። አድሚን ካጸደቀው በኋላ የሻጭ መጋበዣ አገናኝዎ ይነቃል።'
          : 'በቡድን በመግዛት በአሪፍፔይ/ቴሌብር ኤስክሮው ጥበቃ ይቆጥቡ።',
      actionView: user.role === 'vendor' ? 'vendor' : user.role === 'affiliate' ? 'affiliate' : 'shop',
    });

    res.status(201).json({
      token: signToken(user),
      user,
      referral_linked: Boolean(affiliateLinked || customerLinked),
    });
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
    const { initData, referral_code } = req.body || {};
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
      const ownCode = await generateUniqueCode('CUS', 'users', 'referral_code');
      const [ins] = await pool.query(
        `INSERT INTO users (role, full_name, phone, password_hash, telegram_id, telegram_username, referral_code, language, zone)
         VALUES ('customer', ?, ?, ?, ?, ?, ?, ?, 'addis_ababa')`,
        [fullName, phonePlaceholder, dummyHash, tgId, tg.username || null, ownCode, tg.language_code === 'en' ? 'en' : 'am']
      );
      await pool.query('INSERT IGNORE INTO customer_referral_wallets (user_id) VALUES (?)', [ins.insertId]);
      const inboundRef = String(referral_code || '').replace(/^ref_/i, '').trim();
      if (inboundRef) {
        const linked = await linkCustomerReferrer({ newUserId: ins.insertId, referralCode: inboundRef, ipAddress: req.ip });
        if (linked) {
          await sendNotification({
            userId: linked.referrerUserId,
            targetRole: 'customer',
            category: 'REFERRAL',
            severity: 'success',
            title: 'Friend Joined via Telegram!',
            message: `${fullName} joined via your Telegram referral link.`,
            actionView: 'profile',
          });
        }
      }
      [[user]] = await pool.query('SELECT * FROM users WHERE id = ?', [ins.insertId]);
    }

    const { password_hash, ...safeUser } = user;
    res.json({ token: signToken(user), user: safeUser });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/auth/me', authenticate, async (req, res) => {
  if (req.user.role === 'customer' && !req.user.referral_code) {
    req.user.referral_code = await ensureUserReferralCode(req.user.id);
  }
  res.json({ user: req.user });
});

router.put('/auth/profile', authenticate, async (req, res) => {
  try {
    const {
      full_name, phone, email, language, zone, address, location_name, latitude, longitude,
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

    const safeZone = zone !== undefined && String(zone).trim() ? normalizeZoneLabel(zone, location_name || address) : null;
    const hasCoords = isValidCoord(latitude, longitude);

    await pool.query(
      `UPDATE users SET
        full_name = COALESCE(?, full_name),
        phone = COALESCE(?, phone),
        email = COALESCE(?, email),
        language = COALESCE(?, language),
        zone = COALESCE(?, zone),
        address = COALESCE(?, address),
        location_name = COALESCE(?, location_name),
        latitude = COALESCE(?, latitude),
        longitude = COALESCE(?, longitude),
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
        safeZone,
        address !== undefined ? address : null,
        location_name !== undefined ? String(location_name || '').trim().slice(0, 200) || null : null,
        hasCoords ? Number(latitude) : null,
        hasCoords ? Number(longitude) : null,
        business_name !== undefined ? business_name : null,
        bank_short_code !== undefined ? bank_short_code : null,
        bank_account_number !== undefined ? bank_account_number : null,
        bank_account_name !== undefined ? bank_account_name : null,
        telebirr_phone !== undefined ? telebirr_phone : null,
        req.user.id,
      ]
    );

    const [[updated]] = await pool.query(
      `SELECT id, role, full_name, phone, email, telegram_id, telegram_username, referral_code, language, zone,
              address, location_name, latitude, longitude, business_name, bank_short_code, bank_account_number,
              bank_account_name, telebirr_phone, vendor_status
       FROM users WHERE id = ?`,
      [req.user.id]
    );
    res.json({ user: updated });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
