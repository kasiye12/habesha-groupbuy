const express = require('express');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const ExcelJS = require('exceljs');
const { pool, withTransaction } = require('../db/pool');
const { authenticate, requireRole } = require('../middleware/auth');
const { normalizeEthiopianPhone } = require('../services/arifpayClient');
const { logAudit } = require('../services/auditService');
const { sendNotification } = require('../services/notificationService');
const {
  generateUniqueCode,
  getReferralSettings,
  updateReferralSettings,
  ensureUserReferralCode,
  buildReferralLinks,
  requestCommissionPayout,
  processCommissionPayout,
} = require('../services/referralService');

const router = express.Router();

function reqOrigin(req) {
  const proto = req.headers['x-forwarded-proto'] || req.protocol;
  const host = req.headers['x-forwarded-host'] || req.get('host');
  return `${proto}://${host}`;
}

function roundMoney(n) {
  return Math.round((Number(n || 0) + Number.EPSILON) * 100) / 100;
}

function csvEscape(val) {
  if (val === null || val === undefined) return '';
  const s = typeof val === 'object' ? JSON.stringify(val) : String(val);
  if (/[",\n\r]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

async function sendExport(res, { format, filename, sheetName, columns, rows }) {
  if (format === 'xlsx') {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet(sheetName);
    ws.columns = columns.map((c) => ({ header: c.header, key: c.key, width: c.width || 22 }));
    rows.forEach((r) => ws.addRow(r));
    ws.getRow(1).font = { bold: true };
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}.xlsx"`);
    await wb.xlsx.write(res);
    return res.end();
  }
  const header = columns.map((c) => csvEscape(c.header)).join(',');
  const lines = rows.map((r) => columns.map((c) => csvEscape(r[c.key])).join(','));
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}.csv"`);
  return res.send(`\uFEFF${header}\n${lines.join('\n')}`);
}

// ============================================================
// 1. CUSTOMER REFERRAL ENDPOINTS
// ============================================================
router.get('/referrals/me', authenticate, async (req, res) => {
  try {
    const code = await ensureUserReferralCode(req.user.id);
    const settings = await getReferralSettings();
    const links = await buildReferralLinks({ type: 'customer', code, reqOrigin: reqOrigin(req) });

    await pool.query('INSERT IGNORE INTO customer_referral_wallets (user_id) VALUES (?)', [req.user.id]);
    const [[wallet]] = await pool.query('SELECT * FROM customer_referral_wallets WHERE user_id = ?', [req.user.id]);

    const [referred] = await pool.query(
      `SELECT cr.id, cr.referred_user_id, cr.referral_code_used, cr.status, cr.linked_at,
              u.full_name, u.zone,
              (SELECT COUNT(*) FROM orders o WHERE o.buyer_id = cr.referred_user_id AND o.status = 'SETTLED') AS completed_orders,
              (SELECT COALESCE(SUM(ct.commission_amount), 0) FROM commission_transactions ct
               WHERE ct.recipient_type = 'CUSTOMER_REFERRER' AND ct.recipient_user_id = ?
                 AND ct.source_buyer_id = cr.referred_user_id AND ct.status != 'REVERSED') AS total_commission_earned
       FROM customer_referrals cr
       JOIN users u ON u.id = cr.referred_user_id
       WHERE cr.referrer_user_id = ?
       ORDER BY cr.id DESC`,
      [req.user.id, req.user.id]
    );

    const [commissions] = await pool.query(
      `SELECT ct.*, u.full_name AS buyer_name
       FROM commission_transactions ct
       LEFT JOIN users u ON u.id = ct.source_buyer_id
       WHERE ct.recipient_type = 'CUSTOMER_REFERRER' AND ct.recipient_user_id = ?
       ORDER BY ct.id DESC LIMIT 100`,
      [req.user.id]
    );

    const [payouts] = await pool.query(
      `SELECT * FROM commission_payouts
       WHERE recipient_type = 'CUSTOMER_REFERRER' AND recipient_user_id = ?
       ORDER BY id DESC LIMIT 50`,
      [req.user.id]
    );

    res.json({
      referral_code: code,
      links,
      settings: {
        enabled: Boolean(settings.customer_referral_enabled),
        commission_percent: settings.customer_commission_percent,
        duration: settings.customer_commission_duration,
        min_commission: settings.customer_min_commission,
        max_commission: settings.customer_max_commission,
        min_order_amount: settings.customer_min_order_amount,
        min_withdrawal_amount: settings.min_withdrawal_amount,
        payout_mode: settings.payout_mode,
      },
      wallet: {
        pending_balance: Number(wallet?.pending_balance || 0),
        available_balance: Number(wallet?.available_balance || 0),
        reserved_for_payout: Number(wallet?.reserved_for_payout || 0),
        total_earned: Number(wallet?.total_earned || 0),
        total_paid: Number(wallet?.total_paid || 0),
        total_reversed: Number(wallet?.total_reversed || 0),
      },
      referred_customers: referred.map((r) => {
        const parts = String(r.full_name || '').trim().split(/\s+/);
        const masked = parts.length > 1 ? `${parts[0]} ${Array.from(parts[parts.length - 1])[0] || ''}.` : (parts[0] || 'Member');
        return {
          ...r,
          display_name: masked,
          completed_orders: Number(r.completed_orders || 0),
          total_commission_earned: Number(r.total_commission_earned || 0),
        };
      }),
      commissions,
      payouts,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/referrals/withdraw', authenticate, async (req, res) => {
  try {
    const { amount, bank_short_code, account_number, account_name, telebirr_phone } = req.body || {};
    const payout = await requestCommissionPayout({
      recipientType: 'CUSTOMER_REFERRER',
      user: req.user,
      amount,
      bankShortCode: bank_short_code,
      accountNumber: account_number,
      accountName: account_name,
      telebirrPhone: telebirr_phone,
      ipAddress: req.ip,
    });
    res.status(201).json({ ok: true, payout });
  } catch (err) {
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

// ============================================================
// 2. AFFILIATE WORKER CENTER ENDPOINTS
// ============================================================
async function loadAffiliateForUser(userId) {
  const [[aff]] = await pool.query('SELECT * FROM affiliates WHERE user_id = ? LIMIT 1', [userId]);
  return aff || null;
}

router.get('/affiliate/dashboard', authenticate, requireRole('affiliate', 'admin'), async (req, res) => {
  try {
    const targetAffId = req.user.role === 'admin' && req.query.affiliate_id ? Number(req.query.affiliate_id) : null;
    let aff;
    if (targetAffId) {
      [[aff]] = await pool.query('SELECT * FROM affiliates WHERE id = ? LIMIT 1', [targetAffId]);
    } else {
      aff = await loadAffiliateForUser(req.user.id);
    }

    if (!aff) {
      return res.json({ affiliate: null, message: 'No affiliate worker profile linked to this account yet.' });
    }

    await pool.query('INSERT IGNORE INTO affiliate_wallets (affiliate_id) VALUES (?)', [aff.id]);
    const [[wallet]] = await pool.query('SELECT * FROM affiliate_wallets WHERE affiliate_id = ?', [aff.id]);
    const [[activeAgreement]] = await pool.query(
      `SELECT * FROM affiliate_agreements
       WHERE affiliate_id = ? AND status = 'ACTIVE'
         AND starts_at <= NOW() AND (ends_at IS NULL OR ends_at >= NOW())
       ORDER BY id DESC LIMIT 1`,
      [aff.id]
    );
    const [agreements] = await pool.query(
      `SELECT * FROM affiliate_agreements WHERE affiliate_id = ? ORDER BY id DESC`,
      [aff.id]
    );
    const links = await buildReferralLinks({ type: 'affiliate', code: aff.referral_code, reqOrigin: reqOrigin(req) });
    const settings = await getReferralSettings();

    const [[stats]] = await pool.query(
      `SELECT
        (SELECT COUNT(*) FROM affiliate_vendor_referrals WHERE affiliate_id = ?) AS referred_vendors,
        (SELECT COUNT(*) FROM affiliate_vendor_referrals avr JOIN users u ON u.id = avr.vendor_id
         WHERE avr.affiliate_id = ? AND u.vendor_status = 'active') AS active_vendors,
        (SELECT COALESCE(SUM(o.items_subtotal), 0)
         FROM affiliate_vendor_referrals avr
         JOIN orders o ON o.vendor_id = avr.vendor_id
         WHERE avr.affiliate_id = ? AND o.status = 'SETTLED') AS total_vendor_sales,
        (SELECT COUNT(*)
         FROM affiliate_vendor_referrals avr
         JOIN orders o ON o.vendor_id = avr.vendor_id
         WHERE avr.affiliate_id = ? AND o.status = 'SETTLED') AS total_vendor_orders,
        (SELECT COALESCE(SUM(o.items_subtotal), 0)
         FROM affiliate_vendor_referrals avr
         JOIN orders o ON o.vendor_id = avr.vendor_id
         WHERE avr.affiliate_id = ? AND o.status IN ('ESCROW_HELD','CONFIRMED_FOR_DISPATCH','PICKED_UP','OUT_FOR_DELIVERY')) AS pending_escrow_sales`,
      [aff.id, aff.id, aff.id, aff.id, aff.id]
    );

    res.json({
      affiliate: aff,
      active_agreement: activeAgreement || null,
      agreements,
      links,
      settings: {
        min_withdrawal_amount: settings.min_withdrawal_amount,
        payout_mode: settings.payout_mode,
      },
      wallet: {
        pending_balance: Number(wallet?.pending_balance || 0),
        available_balance: Number(wallet?.available_balance || 0),
        reserved_for_payout: Number(wallet?.reserved_for_payout || 0),
        total_earned: Number(wallet?.total_earned || 0),
        total_paid: Number(wallet?.total_paid || 0),
        total_reversed: Number(wallet?.total_reversed || 0),
      },
      stats: {
        referred_vendors: Number(stats?.referred_vendors || 0),
        active_vendors: Number(stats?.active_vendors || 0),
        total_vendor_sales: Number(stats?.total_vendor_sales || 0),
        total_vendor_orders: Number(stats?.total_vendor_orders || 0),
        pending_escrow_sales: Number(stats?.pending_escrow_sales || 0),
      },
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/affiliate/vendors', authenticate, requireRole('affiliate', 'admin'), async (req, res) => {
  try {
    const aff = req.user.role === 'admin' && req.query.affiliate_id
      ? { id: Number(req.query.affiliate_id) }
      : await loadAffiliateForUser(req.user.id);
    if (!aff) return res.json({ vendors: [] });

    const [rows] = await pool.query(
      `SELECT avr.id, avr.vendor_id, avr.referral_code_used, avr.status AS referral_status, avr.linked_at,
              u.full_name, u.business_name, u.zone, u.vendor_status, u.created_at AS vendor_joined_at,
              (SELECT COUNT(*) FROM products p WHERE p.vendor_id = avr.vendor_id) AS product_count,
              (SELECT COUNT(*) FROM products p WHERE p.vendor_id = avr.vendor_id AND p.approval_status = 'APPROVED') AS approved_products,
              (SELECT COUNT(*) FROM orders o WHERE o.vendor_id = avr.vendor_id AND o.status = 'SETTLED') AS settled_orders,
              (SELECT COALESCE(SUM(o.items_subtotal), 0) FROM orders o WHERE o.vendor_id = avr.vendor_id AND o.status = 'SETTLED') AS total_sales,
              (SELECT COALESCE(SUM(ct.commission_amount), 0) FROM commission_transactions ct
               WHERE ct.affiliate_id = avr.affiliate_id AND ct.source_vendor_id = avr.vendor_id AND ct.status != 'REVERSED') AS commission_earned
       FROM affiliate_vendor_referrals avr
       JOIN users u ON u.id = avr.vendor_id
       WHERE avr.affiliate_id = ?
       ORDER BY avr.id DESC`,
      [aff.id]
    );
    res.json({ vendors: rows });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/affiliate/commissions', authenticate, requireRole('affiliate', 'admin'), async (req, res) => {
  try {
    const aff = req.user.role === 'admin' && req.query.affiliate_id
      ? { id: Number(req.query.affiliate_id) }
      : await loadAffiliateForUser(req.user.id);
    if (!aff) return res.json({ commissions: [] });

    const [rows] = await pool.query(
      `SELECT ct.*, v.business_name AS vendor_name, v.full_name AS vendor_owner
       FROM commission_transactions ct
       LEFT JOIN users v ON v.id = ct.source_vendor_id
       WHERE ct.affiliate_id = ? AND ct.recipient_type = 'AFFILIATE'
       ORDER BY ct.id DESC LIMIT 200`,
      [aff.id]
    );
    res.json({ commissions: rows });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/affiliate/payouts', authenticate, requireRole('affiliate', 'admin'), async (req, res) => {
  try {
    const aff = req.user.role === 'admin' && req.query.affiliate_id
      ? { id: Number(req.query.affiliate_id) }
      : await loadAffiliateForUser(req.user.id);
    if (!aff) return res.json({ payouts: [] });

    const [rows] = await pool.query(
      `SELECT * FROM commission_payouts WHERE affiliate_id = ? AND recipient_type = 'AFFILIATE' ORDER BY id DESC LIMIT 100`,
      [aff.id]
    );
    res.json({ payouts: rows });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.put('/affiliate/payout-account', authenticate, requireRole('affiliate'), async (req, res) => {
  try {
    const aff = await loadAffiliateForUser(req.user.id);
    if (!aff) return res.status(404).json({ error: 'Affiliate profile not found.' });
    const { bank_short_code, bank_account_number, bank_account_name, telebirr_phone } = req.body || {};
    await pool.query(
      `UPDATE affiliates SET bank_short_code = ?, bank_account_number = ?, bank_account_name = ?, telebirr_phone = ?
       WHERE id = ?`,
      [bank_short_code || null, bank_account_number || null, bank_account_name || null, telebirr_phone || null, aff.id]
    );
    const [[updated]] = await pool.query('SELECT * FROM affiliates WHERE id = ?', [aff.id]);
    res.json({ ok: true, affiliate: updated });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/affiliate/withdraw', authenticate, requireRole('affiliate'), async (req, res) => {
  try {
    const aff = await loadAffiliateForUser(req.user.id);
    if (!aff) return res.status(404).json({ error: 'Affiliate profile not found.' });
    if (aff.status !== 'ACTIVE') {
      return res.status(403).json({ error: `Your affiliate account is ${aff.status}. Only ACTIVE affiliates can withdraw.` });
    }
    const { amount, bank_short_code, account_number, account_name, telebirr_phone } = req.body || {};
    const payout = await requestCommissionPayout({
      recipientType: 'AFFILIATE',
      user: req.user,
      affiliate: aff,
      amount,
      bankShortCode: bank_short_code,
      accountNumber: account_number,
      accountName: account_name,
      telebirrPhone: telebirr_phone,
      ipAddress: req.ip,
    });
    res.status(201).json({ ok: true, payout });
  } catch (err) {
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

// ============================================================
// 3. ADMIN AFFILIATE & REFERRAL MANAGEMENT ENDPOINTS
// ============================================================
router.get('/admin/referrals/settings', authenticate, requireRole('admin'), async (_req, res) => {
  try {
    const settings = await getReferralSettings();
    res.json({ settings });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.put('/admin/referrals/settings', authenticate, requireRole('admin'), async (req, res) => {
  try {
    const settings = await updateReferralSettings(req.body || {}, req.user, req.ip);
    res.json({ ok: true, settings, message: 'Commission settings saved. Applies to future settled orders only.' });
  } catch (err) {
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

router.get('/admin/affiliates', authenticate, requireRole('admin'), async (req, res) => {
  try {
    const [rows] = await pool.query(
      `SELECT a.*, u.full_name, u.phone, u.email, u.zone,
              COALESCE(aw.available_balance, 0) AS available_balance,
              COALESCE(aw.reserved_for_payout, 0) AS reserved_for_payout,
              COALESCE(aw.total_earned, 0) AS total_earned,
              COALESCE(aw.total_paid, 0) AS total_paid,
              COALESCE(aw.total_reversed, 0) AS total_reversed,
              (SELECT COUNT(*) FROM affiliate_vendor_referrals avr WHERE avr.affiliate_id = a.id) AS vendor_count,
              (SELECT COALESCE(SUM(o.items_subtotal), 0)
               FROM affiliate_vendor_referrals avr JOIN orders o ON o.vendor_id = avr.vendor_id
               WHERE avr.affiliate_id = a.id AND o.status = 'SETTLED') AS vendor_sales,
              (SELECT ag.agreement_number FROM affiliate_agreements ag
               WHERE ag.affiliate_id = a.id AND ag.status = 'ACTIVE' ORDER BY ag.id DESC LIMIT 1) AS active_agreement_number,
              (SELECT ag.ends_at FROM affiliate_agreements ag
               WHERE ag.affiliate_id = a.id AND ag.status = 'ACTIVE' ORDER BY ag.id DESC LIMIT 1) AS active_agreement_ends_at
       FROM affiliates a
       JOIN users u ON u.id = a.user_id
       LEFT JOIN affiliate_wallets aw ON aw.affiliate_id = a.id
       ORDER BY a.id DESC`
    );

    const items = await Promise.all(
      rows.map(async (r) => ({
        ...r,
        links: await buildReferralLinks({ type: 'affiliate', code: r.referral_code, reqOrigin: reqOrigin(req) }),
      }))
    );

    res.json({ affiliates: items });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/admin/affiliates', authenticate, requireRole('admin'), async (req, res) => {
  try {
    const {
      full_name, phone, email, password, zone, company_note,
      commission_rate, commission_duration = 'CONTINUOUS', payment_condition,
      status = 'ACTIVE', agreement_title, agreement_ends_at, agreement_terms,
      bank_short_code, bank_account_number, bank_account_name, telebirr_phone,
    } = req.body || {};

    if (!full_name || !phone || !password) {
      return res.status(400).json({ error: 'Full name, phone number, and password are required.' });
    }
    const cleanPhone = `+${normalizeEthiopianPhone(phone)}`;
    const defaults = await getReferralSettings();
    const rate = commission_rate !== undefined && commission_rate !== '' ? roundMoney(commission_rate) : defaults.affiliate_default_percent;

    const created = await withTransaction(async (conn) => {
      const [exists] = await conn.query('SELECT id FROM users WHERE phone = ? LIMIT 1', [cleanPhone]);
      if (exists.length > 0) {
        const err = new Error('An account with this phone number already exists.');
        err.statusCode = 409;
        throw err;
      }
      const pwHash = await bcrypt.hash(String(password), 10);
      const [uIns] = await conn.query(
        `INSERT INTO users (role, full_name, phone, email, password_hash, language, zone, telebirr_phone, bank_short_code, bank_account_number, bank_account_name)
         VALUES ('affiliate', ?, ?, ?, ?, 'am', ?, ?, ?, ?, ?)`,
        [
          String(full_name).trim(), cleanPhone, email ? String(email).trim() : null, pwHash,
          String(zone || '').trim().slice(0, 100) || 'addis_ababa',
          telebirr_phone || cleanPhone, bank_short_code || null, bank_account_number || null, bank_account_name || null,
        ]
      );

      const affCode = await generateUniqueCode('AFF', 'affiliates', 'referral_code', conn);
      const validStatus = ['PENDING', 'ACTIVE', 'SUSPENDED', 'TERMINATED'].includes(status) ? status : 'ACTIVE';
      const validDur = ['ONE_TIME', 'CONTINUOUS', 'AGREEMENT_BASED'].includes(commission_duration) ? commission_duration : 'CONTINUOUS';

      const [aIns] = await conn.query(
        `INSERT INTO affiliates
         (user_id, referral_code, company_note, status, commission_rate, commission_duration, payment_condition,
          bank_short_code, bank_account_number, bank_account_name, telebirr_phone, approved_by, approved_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, IF(? = 'ACTIVE', NOW(), NULL))`,
        [
          uIns.insertId, affCode, company_note || null, validStatus, rate, validDur,
          payment_condition || 'Payable after verified payment & Delivery OTP',
          bank_short_code || null, bank_account_number || null, bank_account_name || null, telebirr_phone || cleanPhone,
          validStatus === 'ACTIVE' ? req.user.id : null, validStatus,
        ]
      );

      await conn.query('INSERT INTO affiliate_wallets (affiliate_id) VALUES (?)', [aIns.insertId]);

      const agmtNum = `AGR-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
      await conn.query(
        `INSERT INTO affiliate_agreements
         (affiliate_id, agreement_number, title, commission_rate, duration_type, starts_at, ends_at, payment_condition, terms_text, status, created_by)
         VALUES (?, ?, ?, ?, ?, NOW(), ?, ?, ?, 'ACTIVE', ?)`,
        [
          aIns.insertId, agmtNum,
          agreement_title || `Standard Affiliate Agreement — ${String(full_name).trim()}`,
          rate, validDur,
          agreement_ends_at ? new Date(agreement_ends_at) : null,
          payment_condition || 'Payable after verified payment & Delivery OTP',
          agreement_terms || 'Continuous commission earned on every OTP-verified sale by referred vendors during agreement term.',
          req.user.id,
        ]
      );

      await logAudit(
        {
          actorId: req.user.id,
          actorRole: req.user.role,
          action: 'AFFILIATE_CREATED',
          entityType: 'affiliate',
          entityId: aIns.insertId,
          ipAddress: req.ip,
          details: { referral_code: affCode, commission_rate: rate, duration: validDur, status: validStatus },
        },
        conn
      );

      const [[aff]] = await conn.query('SELECT * FROM affiliates WHERE id = ?', [aIns.insertId]);
      return aff;
    });

    const links = await buildReferralLinks({ type: 'affiliate', code: created.referral_code, reqOrigin: reqOrigin(req) });
    res.status(201).json({ ok: true, affiliate: created, links });
  } catch (err) {
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

router.put('/admin/affiliates/:id', authenticate, requireRole('admin'), async (req, res) => {
  try {
    const affId = Number(req.params.id);
    const [[existing]] = await pool.query('SELECT * FROM affiliates WHERE id = ? LIMIT 1', [affId]);
    if (!existing) return res.status(404).json({ error: 'Affiliate not found.' });

    const { status, commission_rate, commission_duration, payment_condition, company_note, status_note } = req.body || {};
    const nextStatus = ['PENDING', 'ACTIVE', 'SUSPENDED', 'TERMINATED'].includes(status) ? status : existing.status;
    const nextRate = commission_rate !== undefined && commission_rate !== '' ? roundMoney(commission_rate) : existing.commission_rate;
    const nextDur = ['ONE_TIME', 'CONTINUOUS', 'AGREEMENT_BASED'].includes(commission_duration) ? commission_duration : existing.commission_duration;

    await pool.query(
      `UPDATE affiliates SET
        status = ?,
        commission_rate = ?,
        commission_duration = ?,
        payment_condition = COALESCE(?, payment_condition),
        company_note = COALESCE(?, company_note),
        status_note = COALESCE(?, status_note),
        approved_by = IF(? = 'ACTIVE' AND approved_by IS NULL, ?, approved_by),
        approved_at = IF(? = 'ACTIVE' AND approved_at IS NULL, NOW(), approved_at)
       WHERE id = ?`,
      [
        nextStatus, nextRate, nextDur, payment_condition ?? null, company_note ?? null, status_note ?? null,
        nextStatus, req.user.id, nextStatus, affId,
      ]
    );

    if (nextStatus === 'TERMINATED') {
      await pool.query(`UPDATE affiliate_agreements SET status = 'TERMINATED' WHERE affiliate_id = ? AND status = 'ACTIVE'`, [affId]);
      await pool.query(`UPDATE affiliate_vendor_referrals SET status = 'TERMINATED' WHERE affiliate_id = ? AND status = 'ACTIVE'`, [affId]);
    }

    await logAudit({
      actorId: req.user.id,
      actorRole: req.user.role,
      action: 'AFFILIATE_UPDATED',
      entityType: 'affiliate',
      entityId: affId,
      ipAddress: req.ip,
      details: { previous_status: existing.status, status: nextStatus, commission_rate: nextRate, commission_duration: nextDur, status_note },
    });

    await sendNotification({
      userId: existing.user_id,
      targetRole: 'affiliate',
      category: 'AFFILIATE',
      severity: nextStatus === 'ACTIVE' ? 'success' : nextStatus === 'PENDING' ? 'info' : 'urgent',
      title: `Affiliate Account Status: ${nextStatus}`,
      message: `Rate: ${nextRate}% (${nextDur}).${status_note ? ` Note: ${status_note}` : ''}`,
      actionView: 'affiliate',
    });

    const [[fresh]] = await pool.query('SELECT * FROM affiliates WHERE id = ?', [affId]);
    res.json({ ok: true, affiliate: fresh });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/admin/affiliates/:id/agreements', authenticate, requireRole('admin'), async (req, res) => {
  try {
    const affId = Number(req.params.id);
    const { title, commission_rate, duration_type = 'CONTINUOUS', starts_at, ends_at, payment_condition, terms_text, supersede_active = true } = req.body || {};
    const [[aff]] = await pool.query('SELECT * FROM affiliates WHERE id = ? LIMIT 1', [affId]);
    if (!aff) return res.status(404).json({ error: 'Affiliate not found.' });

    const rate = commission_rate !== undefined && commission_rate !== '' ? roundMoney(commission_rate) : Number(aff.commission_rate);
    const validDur = ['ONE_TIME', 'CONTINUOUS', 'AGREEMENT_BASED'].includes(duration_type) ? duration_type : aff.commission_duration;
    const agmtNum = `AGR-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;

    await withTransaction(async (conn) => {
      if (supersede_active) {
        await conn.query(
          `UPDATE affiliate_agreements SET status = 'SUPERSEDED' WHERE affiliate_id = ? AND status = 'ACTIVE'`,
          [affId]
        );
      }
      await conn.query(
        `INSERT INTO affiliate_agreements
         (affiliate_id, agreement_number, title, commission_rate, duration_type, starts_at, ends_at, payment_condition, terms_text, status, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?)`,
        [
          affId, agmtNum, title || `Agreement ${agmtNum}`, rate, validDur,
          starts_at ? new Date(starts_at) : new Date(),
          ends_at ? new Date(ends_at) : null,
          payment_condition || aff.payment_condition,
          terms_text || null, req.user.id,
        ]
      );
      await conn.query(
        `UPDATE affiliates SET commission_rate = ?, commission_duration = ? WHERE id = ?`,
        [rate, validDur, affId]
      );
      await logAudit(
        {
          actorId: req.user.id,
          actorRole: req.user.role,
          action: 'AFFILIATE_AGREEMENT_CREATED',
          entityType: 'affiliate',
          entityId: affId,
          ipAddress: req.ip,
          details: { agreement_number: agmtNum, commission_rate: rate, duration_type: validDur, ends_at: ends_at || null },
        },
        conn
      );
    });

    await sendNotification({
      userId: aff.user_id,
      targetRole: 'affiliate',
      category: 'AFFILIATE',
      severity: 'info',
      title: `New Commission Agreement (${agmtNum})`,
      message: `Updated terms: ${rate}% (${validDur}). Applies to future settled orders.`,
      actionView: 'affiliate',
    });

    res.status(201).json({ ok: true, agreement_number: agmtNum });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/admin/affiliates/:id/report', authenticate, requireRole('admin'), async (req, res) => {
  try {
    const affId = Number(req.params.id);
    const [[affiliate]] = await pool.query(
      `SELECT a.*, u.full_name, u.phone, u.email, u.zone FROM affiliates a JOIN users u ON u.id = a.user_id WHERE a.id = ? LIMIT 1`,
      [affId]
    );
    if (!affiliate) return res.status(404).json({ error: 'Affiliate not found.' });

    const [[wallet]] = await pool.query('SELECT * FROM affiliate_wallets WHERE affiliate_id = ?', [affId]);
    const [agreements] = await pool.query('SELECT * FROM affiliate_agreements WHERE affiliate_id = ? ORDER BY id DESC', [affId]);
    const [vendors] = await pool.query(
      `SELECT avr.*, u.business_name, u.full_name, u.phone, u.vendor_status,
              (SELECT COUNT(*) FROM orders o WHERE o.vendor_id = avr.vendor_id AND o.status = 'SETTLED') AS settled_orders,
              (SELECT COALESCE(SUM(o.items_subtotal), 0) FROM orders o WHERE o.vendor_id = avr.vendor_id AND o.status = 'SETTLED') AS total_sales,
              (SELECT COALESCE(SUM(ct.commission_amount), 0) FROM commission_transactions ct
               WHERE ct.affiliate_id = avr.affiliate_id AND ct.source_vendor_id = avr.vendor_id AND ct.status != 'REVERSED') AS commission_earned
       FROM affiliate_vendor_referrals avr JOIN users u ON u.id = avr.vendor_id
       WHERE avr.affiliate_id = ? ORDER BY avr.id DESC`,
      [affId]
    );
    const [commissions] = await pool.query(
      `SELECT ct.*, v.business_name AS vendor_name FROM commission_transactions ct
       LEFT JOIN users v ON v.id = ct.source_vendor_id
       WHERE ct.affiliate_id = ? AND ct.recipient_type = 'AFFILIATE' ORDER BY ct.id DESC LIMIT 100`,
      [affId]
    );
    const [payouts] = await pool.query(
      `SELECT * FROM commission_payouts WHERE affiliate_id = ? ORDER BY id DESC LIMIT 50`,
      [affId]
    );

    res.json({ affiliate, wallet, agreements, vendors, commissions, payouts });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/admin/customer-referrals', authenticate, requireRole('admin'), async (_req, res) => {
  try {
    const [rows] = await pool.query(
      `SELECT cr.*,
              r.full_name AS referrer_name, r.phone AS referrer_phone, r.referral_code AS referrer_code,
              d.full_name AS referred_name, d.phone AS referred_phone,
              (SELECT COUNT(*) FROM orders o WHERE o.buyer_id = cr.referred_user_id AND o.status = 'SETTLED') AS settled_orders,
              (SELECT COALESCE(SUM(o.items_subtotal), 0) FROM orders o WHERE o.buyer_id = cr.referred_user_id AND o.status = 'SETTLED') AS total_spend,
              (SELECT COALESCE(SUM(ct.commission_amount), 0) FROM commission_transactions ct
               WHERE ct.recipient_type = 'CUSTOMER_REFERRER' AND ct.recipient_user_id = cr.referrer_user_id
                 AND ct.source_buyer_id = cr.referred_user_id AND ct.status != 'REVERSED') AS commission_earned
       FROM customer_referrals cr
       JOIN users r ON r.id = cr.referrer_user_id
       JOIN users d ON d.id = cr.referred_user_id
       ORDER BY cr.id DESC LIMIT 200`
    );
    const [[summary]] = await pool.query(
      `SELECT
        (SELECT COUNT(*) FROM customer_referrals) AS total_relationships,
        (SELECT COALESCE(SUM(total_earned), 0) FROM customer_referral_wallets) AS total_earned,
        (SELECT COALESCE(SUM(available_balance), 0) FROM customer_referral_wallets) AS total_available,
        (SELECT COALESCE(SUM(total_paid), 0) FROM customer_referral_wallets) AS total_paid`
    );
    res.json({ summary, referrals: rows });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/admin/commissions', authenticate, requireRole('admin'), async (req, res) => {
  try {
    const { recipient_type, status } = req.query;
    const params = [];
    let where = '1=1';
    if (['AFFILIATE', 'CUSTOMER_REFERRER'].includes(recipient_type)) {
      where += ' AND ct.recipient_type = ?';
      params.push(recipient_type);
    }
    if (['PENDING', 'PAYABLE', 'PAID', 'REVERSED'].includes(status)) {
      where += ' AND ct.status = ?';
      params.push(status);
    }
    const [rows] = await pool.query(
      `SELECT ct.*, ru.full_name AS recipient_name, ru.phone AS recipient_phone,
              vu.business_name AS vendor_name, bu.full_name AS buyer_name
       FROM commission_transactions ct
       JOIN users ru ON ru.id = ct.recipient_user_id
       LEFT JOIN users vu ON vu.id = ct.source_vendor_id
       LEFT JOIN users bu ON bu.id = ct.source_buyer_id
       WHERE ${where}
       ORDER BY ct.id DESC LIMIT 250`,
      params
    );
    res.json({ commissions: rows });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/admin/commission-payouts', authenticate, requireRole('admin'), async (_req, res) => {
  try {
    const [rows] = await pool.query(
      `SELECT cp.*, u.full_name AS recipient_name, u.phone AS recipient_phone, u.role AS recipient_role
       FROM commission_payouts cp
       JOIN users u ON u.id = cp.recipient_user_id
       ORDER BY (cp.status = 'PENDING') DESC, cp.id DESC LIMIT 200`
    );
    res.json({ payouts: rows });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/admin/commission-payouts/:id/action', authenticate, requireRole('admin'), async (req, res) => {
  try {
    const { action, admin_note } = req.body || {};
    const updated = await processCommissionPayout({
      payoutId: Number(req.params.id),
      action,
      adminUser: req.user,
      adminNote: admin_note || '',
      ipAddress: req.ip,
    });
    res.json({ ok: true, payout: updated });
  } catch (err) {
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

// One-click approve affiliate + auto-create initial active agreement if missing
router.post('/admin/affiliates/:id/approve', authenticate, requireRole('admin'), async (req, res) => {
  try {
    const affId = Number(req.params.id);
    const [[aff]] = await pool.query('SELECT a.*, u.full_name FROM affiliates a JOIN users u ON u.id = a.user_id WHERE a.id = ? LIMIT 1', [affId]);
    if (!aff) return res.status(404).json({ error: 'Affiliate not found.' });

    let agreementCreated = null;
    await withTransaction(async (conn) => {
      await conn.query(
        `UPDATE affiliates SET status = 'ACTIVE', approved_by = ?, approved_at = NOW() WHERE id = ?`,
        [req.user.id, affId]
      );
      const [[existingAgmt]] = await conn.query(
        `SELECT id, agreement_number FROM affiliate_agreements WHERE affiliate_id = ? AND status = 'ACTIVE' LIMIT 1`,
        [affId]
      );
      if (!existingAgmt) {
        const agmtNum = `AGR-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
        await conn.query(
          `INSERT INTO affiliate_agreements
           (affiliate_id, agreement_number, title, commission_rate, duration_type, starts_at, payment_condition, terms_text, status, created_by)
           VALUES (?, ?, ?, ?, ?, NOW(), ?, ?, 'ACTIVE', ?)`,
          [
            affId, agmtNum, `Standard Affiliate Agreement — ${aff.full_name}`,
            Number(aff.commission_rate), aff.commission_duration,
            aff.payment_condition || 'Payable after verified payment & Delivery OTP',
            'Continuous commission earned on every OTP-verified sale by referred vendors during agreement term.',
            req.user.id,
          ]
        );
        agreementCreated = agmtNum;
      }
      await logAudit(
        {
          actorId: req.user.id,
          actorRole: req.user.role,
          action: 'AFFILIATE_APPROVED',
          entityType: 'affiliate',
          entityId: affId,
          ipAddress: req.ip,
          details: { referral_code: aff.referral_code, agreement_created: agreementCreated },
        },
        conn
      );
    });

    await sendNotification({
      userId: aff.user_id,
      targetRole: 'affiliate',
      category: 'AFFILIATE',
      severity: 'success',
      title: 'Affiliate Account Approved!',
      titleAm: 'የአፊሊዬት መለያዎ ጸድቋል!',
      message: `Your affiliate code ${aff.referral_code} is now ACTIVE (${Number(aff.commission_rate)}% ${aff.commission_duration}).${agreementCreated ? ` Agreement: ${agreementCreated}.` : ''}`,
      actionView: 'affiliate',
    });

    res.json({ ok: true, status: 'ACTIVE', agreement_created: agreementCreated });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Manually link an existing vendor to an affiliate worker
router.post('/admin/affiliates/:id/link-vendor', authenticate, requireRole('admin'), async (req, res) => {
  try {
    const affId = Number(req.params.id);
    const { vendor_id, note = '' } = req.body || {};
    if (!vendor_id) return res.status(400).json({ error: 'vendor_id is required.' });

    const [[aff]] = await pool.query('SELECT * FROM affiliates WHERE id = ? LIMIT 1', [affId]);
    if (!aff) return res.status(404).json({ error: 'Affiliate not found.' });
    const [[vendor]] = await pool.query(`SELECT id, full_name, business_name, role FROM users WHERE id = ? AND role = 'vendor' LIMIT 1`, [Number(vendor_id)]);
    if (!vendor) return res.status(404).json({ error: 'Vendor not found.' });

    const [dup] = await pool.query('SELECT id, affiliate_id FROM affiliate_vendor_referrals WHERE vendor_id = ? LIMIT 1', [vendor.id]);
    if (dup.length > 0) {
      return res.status(409).json({ error: `This vendor is already linked to Affiliate #${dup[0].affiliate_id}.` });
    }

    const [[activeAgmt]] = await pool.query(
      `SELECT id FROM affiliate_agreements WHERE affiliate_id = ? AND status = 'ACTIVE' ORDER BY id DESC LIMIT 1`,
      [affId]
    );
    const [ins] = await pool.query(
      `INSERT INTO affiliate_vendor_referrals (affiliate_id, vendor_id, agreement_id, referral_code_used, status, note)
       VALUES (?, ?, ?, ?, 'ACTIVE', ?)`,
      [affId, vendor.id, activeAgmt?.id || null, aff.referral_code, note || 'Linked by Admin']
    );
    await logAudit({
      actorId: req.user.id,
      actorRole: req.user.role,
      action: 'VENDOR_LINKED_TO_AFFILIATE_BY_ADMIN',
      entityType: 'affiliate_vendor_referral',
      entityId: ins.insertId,
      ipAddress: req.ip,
      details: { affiliate_id: affId, vendor_id: vendor.id, note },
    });
    await sendNotification({
      userId: aff.user_id,
      targetRole: 'affiliate',
      category: 'AFFILIATE',
      severity: 'success',
      title: 'Vendor Linked to Your Account',
      message: `${vendor.business_name || vendor.full_name} was linked to your affiliate account (${aff.referral_code}).`,
      actionView: 'affiliate',
    });

    res.status(201).json({ ok: true, referral_id: ins.insertId });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Export Commission Transactions (CSV / XLSX)
router.get('/admin/commissions/export', authenticate, requireRole('admin'), async (req, res) => {
  try {
    const format = req.query.format === 'xlsx' ? 'xlsx' : 'csv';
    const [rows] = await pool.query(
      `SELECT ct.id, ct.order_number, ct.recipient_type, ru.full_name AS recipient_name, ru.phone AS recipient_phone,
              vu.business_name AS vendor_name, bu.full_name AS buyer_name,
              ct.base_amount, ct.rate_percent, ct.commission_amount, ct.duration_type,
              ct.status, ct.payment_method, ct.payment_transaction_id, ct.is_simulated,
              ct.reversed_reason, ct.created_at
       FROM commission_transactions ct
       JOIN users ru ON ru.id = ct.recipient_user_id
       LEFT JOIN users vu ON vu.id = ct.source_vendor_id
       LEFT JOIN users bu ON bu.id = ct.source_buyer_id
       ORDER BY ct.id DESC LIMIT 2000`
    );
    await sendExport(res, {
      format,
      filename: 'commission-transactions',
      sheetName: 'Commissions',
      columns: [
        { header: 'ID', key: 'id', width: 8 },
        { header: 'Order #', key: 'order_number', width: 22 },
        { header: 'Type', key: 'recipient_type', width: 18 },
        { header: 'Recipient', key: 'recipient_name', width: 20 },
        { header: 'Phone', key: 'recipient_phone', width: 16 },
        { header: 'Vendor', key: 'vendor_name', width: 22 },
        { header: 'Buyer', key: 'buyer_name', width: 20 },
        { header: 'Base (ETB)', key: 'base_amount', width: 14 },
        { header: 'Rate (%)', key: 'rate_percent', width: 10 },
        { header: 'Commission (ETB)', key: 'commission_amount', width: 16 },
        { header: 'Duration', key: 'duration_type', width: 16 },
        { header: 'Status', key: 'status', width: 12 },
        { header: 'Payment Method', key: 'payment_method', width: 16 },
        { header: 'Transaction ID', key: 'payment_transaction_id', width: 22 },
        { header: 'Simulated', key: 'is_simulated', width: 10 },
        { header: 'Reversed Reason', key: 'reversed_reason', width: 24 },
        { header: 'Created At', key: 'created_at', width: 22 },
      ],
      rows,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Export Commission Payouts (CSV / XLSX)
router.get('/admin/commission-payouts/export', authenticate, requireRole('admin'), async (req, res) => {
  try {
    const format = req.query.format === 'xlsx' ? 'xlsx' : 'csv';
    const [rows] = await pool.query(
      `SELECT cp.payout_number, cp.recipient_type, u.full_name AS recipient_name, u.phone AS recipient_phone,
              cp.amount, cp.bank_short_code, cp.account_number, cp.telebirr_phone,
              cp.payout_mode, cp.status, cp.gateway_status, cp.is_simulated,
              cp.admin_note, cp.requested_at, cp.processed_at
       FROM commission_payouts cp
       JOIN users u ON u.id = cp.recipient_user_id
       ORDER BY cp.id DESC LIMIT 2000`
    );
    await sendExport(res, {
      format,
      filename: 'commission-payouts',
      sheetName: 'Payouts',
      columns: [
        { header: 'Payout #', key: 'payout_number', width: 22 },
        { header: 'Type', key: 'recipient_type', width: 18 },
        { header: 'Recipient', key: 'recipient_name', width: 20 },
        { header: 'Phone', key: 'recipient_phone', width: 16 },
        { header: 'Amount (ETB)', key: 'amount', width: 14 },
        { header: 'Bank', key: 'bank_short_code', width: 10 },
        { header: 'Account #', key: 'account_number', width: 20 },
        { header: 'telebirr', key: 'telebirr_phone', width: 16 },
        { header: 'Mode', key: 'payout_mode', width: 16 },
        { header: 'Status', key: 'status', width: 12 },
        { header: 'Gateway Status', key: 'gateway_status', width: 16 },
        { header: 'Simulated', key: 'is_simulated', width: 10 },
        { header: 'Admin Note', key: 'admin_note', width: 28 },
        { header: 'Requested At', key: 'requested_at', width: 22 },
        { header: 'Processed At', key: 'processed_at', width: 22 },
      ],
      rows,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
