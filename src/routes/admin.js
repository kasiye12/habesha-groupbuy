const express = require('express');
const ExcelJS = require('exceljs');
const { pool } = require('../db/pool');
const { authenticate, requireRole } = require('../middleware/auth');
const { getAdminSafeSettings, updateSettings } = require('../services/settingsService');
const { verifyDeliveryOtpAndSettle, refundOrder, runExpirySweep } = require('../services/escrowService');
const { logAudit } = require('../services/auditService');
const { getRuntimeSettings } = require('../services/settingsService');
const { sendNotification, notifyRole } = require('../services/notificationService');
const arifpay = require('../services/arifpayClient');
const telegram = require('../services/telegramService');

const router = express.Router();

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

// Rider & Admin shared endpoints for Logistics + Delivery OTP
router.get('/admin/orders', authenticate, requireRole('admin', 'rider'), async (req, res) => {
  try {
    const { status, zone, q } = req.query;
    const params = [];
    let where = '1=1';
    if (status && status !== 'all') {
      where += ' AND o.status = ?';
      params.push(String(status));
    }
    if (zone && zone !== 'all') {
      where += ' AND o.delivery_zone = ?';
      params.push(String(zone));
    }
    if (q && String(q).trim()) {
      where += ' AND (o.order_number LIKE ? OR g.code LIKE ? OR b.phone LIKE ? OR o.arifpay_transaction_id LIKE ?)';
      const like = `%${String(q).trim()}%`;
      params.push(like, like, like, like);
    }

    const [rows] = await pool.query(
      `SELECT o.id, o.order_number, o.group_id, o.product_id, o.buyer_id, o.vendor_id,
              o.items_subtotal, o.delivery_zone, o.delivery_fee, o.commission_rate,
              o.commission_amount, o.vendor_payout_amount, o.total_amount, o.delivery_address,
              o.status, o.arifpay_nonce, o.arifpay_session_id, o.arifpay_transaction_id,
              o.arifpay_payment_method, o.arifpay_status, o.payment_simulated,
              o.otp_attempts, o.otp_locked, o.delivery_attempts, o.dispute_status, o.dispute_reason,
              o.paid_at, o.confirmed_at, o.settled_at, o.refunded_at, o.created_at,
              p.title_en, p.title_am, g.code AS group_code, g.paid_count, g.target_size, g.status AS group_status,
              b.full_name AS buyer_name, b.phone AS buyer_phone,
              v.business_name AS vendor_name, v.bank_short_code AS vendor_bank
       FROM orders o
       JOIN products p ON p.id = o.product_id
       JOIN group_buys g ON g.id = o.group_id
       JOIN users b ON b.id = o.buyer_id
       JOIN users v ON v.id = o.vendor_id
       WHERE ${where}
       ORDER BY o.id DESC LIMIT 250`,
      params
    );
    res.json({ orders: rows });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/admin/orders/:id/logistics', authenticate, requireRole('admin', 'rider'), async (req, res) => {
  try {
    const { action } = req.body || {};
    const settings = await getRuntimeSettings();
    const [[order]] = await pool.query('SELECT * FROM orders WHERE id = ?', [req.params.id]);
    if (!order) return res.status(404).json({ error: 'Order not found' });

    if (action === 'PICKED_UP') {
      if (!['CONFIRMED_FOR_DISPATCH'].includes(order.status)) {
        return res.status(409).json({ error: `Cannot mark ${order.status} as PICKED_UP.` });
      }
      await pool.query(`UPDATE orders SET status = 'PICKED_UP', assigned_rider_id = ? WHERE id = ?`, [req.user.id, order.id]);
    } else if (action === 'OUT_FOR_DELIVERY') {
      if (!['CONFIRMED_FOR_DISPATCH', 'PICKED_UP', 'FAILED_ATTEMPT'].includes(order.status)) {
        return res.status(409).json({ error: `Cannot mark ${order.status} as OUT_FOR_DELIVERY.` });
      }
      await pool.query(`UPDATE orders SET status = 'OUT_FOR_DELIVERY', assigned_rider_id = ? WHERE id = ?`, [req.user.id, order.id]);
    } else if (action === 'FAILED_ATTEMPT') {
      const nextAttempts = Number(order.delivery_attempts) + 1;
      const nextStatus = nextAttempts >= settings.maxDeliveryAttempts ? 'RETURN_HOLD' : 'FAILED_ATTEMPT';
      await pool.query(
        `UPDATE orders SET delivery_attempts = ?, status = ? WHERE id = ?`,
        [nextAttempts, nextStatus, order.id]
      );
      await logAudit({
        actorId: req.user.id,
        actorRole: req.user.role,
        action: nextStatus === 'RETURN_HOLD' ? 'DELIVERY_RETURN_HOLD' : 'DELIVERY_FAILED_ATTEMPT',
        entityType: 'order',
        entityId: order.id,
        ipAddress: req.ip,
        details: { attempts: nextAttempts, max_attempts: settings.maxDeliveryAttempts },
      });
      await sendNotification({
        userId: order.buyer_id,
        category: 'DELIVERY',
        severity: nextStatus === 'RETURN_HOLD' ? 'urgent' : 'warning',
        title: nextStatus === 'RETURN_HOLD'
          ? `Delivery on Return Hold (${order.order_number})`
          : `Delivery Attempt #${nextAttempts} Failed (${order.order_number})`,
        titleAm: nextStatus === 'RETURN_HOLD'
          ? `ትዕዛዝዎ ወደ መመለስ ማቆያ ተላልፏል (${order.order_number})`
          : `የማድረስ ሙከራ #${nextAttempts} አልተሳካም (${order.order_number})`,
        message: nextStatus === 'RETURN_HOLD'
          ? 'Max delivery attempts reached. Contact support to reschedule or resolve.'
          : 'Rider could not reach you. Please keep your phone available for the next attempt.',
        actionView: 'orders',
        entityType: 'order',
        entityId: order.id,
      });
      if (nextStatus === 'RETURN_HOLD') {
        await notifyRole('admin', {
          category: 'DELIVERY',
          severity: 'warning',
          title: `RETURN_HOLD: ${order.order_number}`,
          message: `Failed ${nextAttempts}/${settings.maxDeliveryAttempts} delivery attempts. Review required.`,
          actionView: 'admin',
          actionTab: 'logistics',
          entityType: 'order',
          entityId: order.id,
        });
      }
      return res.json({ ok: true, status: nextStatus, delivery_attempts: nextAttempts });
    } else {
      return res.status(400).json({ error: 'Invalid logistics action.' });
    }

    await logAudit({
      actorId: req.user.id,
      actorRole: req.user.role,
      action: `LOGISTICS_${action}`,
      entityType: 'order',
      entityId: order.id,
      ipAddress: req.ip,
    });
    await sendNotification({
      userId: order.buyer_id,
      category: 'DELIVERY',
      severity: 'info',
      title: action === 'PICKED_UP'
        ? `Order Picked Up (${order.order_number})`
        : `Out for Delivery! (${order.order_number})`,
      titleAm: action === 'PICKED_UP'
        ? `ትዕዛዝዎ ተነስቷል (${order.order_number})`
        : `ትዕዛዝዎ በመንገድ ላይ ነው! (${order.order_number})`,
      message: action === 'PICKED_UP'
        ? 'Your rider picked up your order from the vendor.'
        : 'Your rider is on the way! Have your 6-digit Delivery OTP ready after inspecting the item.',
      actionView: 'orders',
      entityType: 'order',
      entityId: order.id,
    });
    res.json({ ok: true, status: action });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/admin/orders/:id/verify-otp', authenticate, requireRole('admin', 'rider'), async (req, res) => {
  try {
    const { otp } = req.body || {};
    const result = await verifyDeliveryOtpAndSettle({
      orderId: Number(req.params.id),
      otp,
      actor: req.user,
      ipAddress: req.ip,
      forceOverride: false,
    });
    res.json(result);
  } catch (err) {
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

// Admin-only routes below
router.use('/admin', authenticate, requireRole('admin'));

// ---- Payment Gateway & System Settings (NO hardcoded API keys!) ----
router.get('/admin/settings', async (_req, res) => {
  try {
    res.json(await getAdminSafeSettings());
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.put('/admin/settings', async (req, res) => {
  try {
    const updated = await updateSettings(req.body || {}, req.user.id);
    await logAudit({
      actorId: req.user.id,
      actorRole: req.user.role,
      action: 'ADMIN_SETTINGS_UPDATED',
      entityType: 'payment_settings',
      entityId: 1,
      ipAddress: req.ip,
      details: {
        arifpay_mode: updated.arifpay_mode,
        arifpay_base_url: updated.arifpay_base_url,
        has_arifpay_api_key: updated.has_arifpay_api_key,
        arifpay_api_key_masked: updated.arifpay_api_key_masked,
        simulator_enabled: updated.simulator_enabled,
        commission_percent: updated.commission_percent,
        slot_lock_minutes: updated.slot_lock_minutes,
        delivery_fee_addis: updated.delivery_fee_addis,
        delivery_fee_sebeta: updated.delivery_fee_sebeta,
      },
    });
    res.json(updated);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.post('/admin/settings/test-arifpay', async (req, res) => {
  try {
    const probe = await arifpay.testConnection();
    await logAudit({
      actorId: req.user.id,
      actorRole: req.user.role,
      action: 'ARIFPAY_CONNECTION_TEST',
      entityType: 'payment_settings',
      entityId: 1,
      ipAddress: req.ip,
      details: { reachable: probe.reachable, authenticated: probe.authenticated, httpStatus: probe.httpStatus, mode: probe.mode },
    });
    res.json(probe);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/admin/settings/test-telegram', async (req, res) => {
  try {
    const status = await telegram.getBotStatus();
    await logAudit({
      actorId: req.user.id,
      actorRole: req.user.role,
      action: 'TELEGRAM_BOT_TEST',
      entityType: 'payment_settings',
      entityId: 1,
      ipAddress: req.ip,
      details: { ok: status.ok, username: status.bot?.username || null },
    });
    res.json(status);
  } catch (err) {
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

router.post('/admin/settings/telegram-webhook', async (req, res) => {
  try {
    const result = await telegram.registerMiniAppWebhook(req.body?.public_url);
    await logAudit({
      actorId: req.user.id,
      actorRole: req.user.role,
      action: 'TELEGRAM_WEBHOOK_REGISTERED',
      entityType: 'payment_settings',
      entityId: 1,
      ipAddress: req.ip,
      details: { webhook_url: result.webhook_url, mini_app_url: result.mini_app_url, ok: result.ok },
    });
    res.json(result);
  } catch (err) {
    res.status(err.statusCode || 400).json({ error: err.message });
  }
});

// ---- KPI Overview ----
router.get('/admin/overview', async (_req, res) => {
  try {
    const [[kpis]] = await pool.query(
      `SELECT
        (SELECT COALESCE(SUM(total_amount),0) FROM orders WHERE status NOT IN ('PENDING_PAYMENT','CANCELLED')) AS gross_escrow_volume,
        (SELECT COALESCE(SUM(total_amount),0) FROM orders WHERE status IN ('ESCROW_HELD','CONFIRMED_FOR_DISPATCH','PICKED_UP','OUT_FOR_DELIVERY','FAILED_ATTEMPT','RETURN_HOLD','DISPUTED')) AS currently_held_escrow,
        (SELECT COALESCE(SUM(net_amount),0) FROM vendor_payouts) AS total_vendor_payouts,
        (SELECT COALESCE(SUM(commission_amount),0) FROM orders WHERE status = 'SETTLED') AS platform_commission_revenue,
        (SELECT COALESCE(SUM(delivery_fee),0) FROM orders WHERE status = 'SETTLED') AS delivery_fee_revenue,
        (SELECT COALESCE(SUM(total_amount),0) FROM orders WHERE status = 'REFUNDED') AS total_refunded,
        (SELECT COUNT(*) FROM products WHERE approval_status = 'PENDING_APPROVAL') AS pending_product_approvals,
        (SELECT COUNT(*) FROM orders WHERE dispute_status = 'OPEN') AS open_disputes,
        (SELECT COUNT(*) FROM orders WHERE status = 'REFUND_FAILED') AS failed_refunds,
        (SELECT COUNT(*) FROM group_buys WHERE status = 'OPEN') AS open_groups,
        (SELECT COUNT(*) FROM slot_reservations WHERE status = 'LOCKED' AND expires_at > NOW()) AS active_slot_locks,
        (SELECT COALESCE(SUM(CASE WHEN entry_type='DEBIT' THEN amount ELSE 0 END),0) FROM ledger_entries) AS total_ledger_debits,
        (SELECT COALESCE(SUM(CASE WHEN entry_type='CREDIT' THEN amount ELSE 0 END),0) FROM ledger_entries) AS total_ledger_credits`
    );
    kpis.ledger_balanced = Math.round(kpis.total_ledger_debits * 100) === Math.round(kpis.total_ledger_credits * 100);
    const settings = await getAdminSafeSettings();
    res.json({
      kpis,
      gateway: {
        configured: settings.has_arifpay_api_key,
        mode: settings.arifpay_mode,
        simulator_enabled: settings.simulator_enabled,
        masked_key: settings.arifpay_api_key_masked,
      },
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---- Product & Pricing Approvals ----
router.get('/admin/products', async (_req, res) => {
  try {
    const [rows] = await pool.query(
      `SELECT p.*, c.name_en AS category_name_en, c.name_am AS category_name_am,
              u.business_name AS vendor_name, u.full_name AS vendor_owner, u.vendor_status
       FROM products p
       JOIN categories c ON c.id = p.category_id
       JOIN users u ON u.id = p.vendor_id
       ORDER BY FIELD(p.approval_status, 'PENDING_APPROVAL', 'REJECTED', 'APPROVED'), p.id DESC`
    );
    res.json({ products: rows });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/admin/products/:id/review', async (req, res) => {
  try {
    const { decision, note, commission_percent_override } = req.body || {};
    if (!['APPROVED', 'REJECTED'].includes(decision)) {
      return res.status(400).json({ error: 'decision must be APPROVED or REJECTED.' });
    }
    await pool.query(
      `UPDATE products SET
        approval_status = ?,
        approval_note = ?,
        commission_percent_override = ?,
        approved_by = ?,
        approved_at = NOW()
       WHERE id = ?`,
      [
        decision,
        note || null,
        commission_percent_override !== undefined && commission_percent_override !== '' ? Number(commission_percent_override) : null,
        req.user.id,
        req.params.id,
      ]
    );
    const [[prodRow]] = await pool.query('SELECT vendor_id, title_en, title_am FROM products WHERE id = ?', [req.params.id]);
    await logAudit({
      actorId: req.user.id,
      actorRole: req.user.role,
      action: `PRODUCT_${decision}`,
      entityType: 'product',
      entityId: req.params.id,
      ipAddress: req.ip,
      details: { note, commission_percent_override },
    });
    if (prodRow) {
      await sendNotification({
        userId: prodRow.vendor_id,
        category: 'APPROVAL',
        severity: decision === 'APPROVED' ? 'success' : 'warning',
        title: decision === 'APPROVED' ? `Product Approved & Live!` : `Product Needs Changes`,
        titleAm: decision === 'APPROVED' ? `ምርትዎ ጸድቆ ለገበያ ቀርቧል!` : `ምርትዎ ማስተካከያ ይፈልጋል`,
        message: decision === 'APPROVED'
          ? `"${prodRow.title_en}" is now live for group buying.${commission_percent_override ? ` Custom commission: ${commission_percent_override}%.` : ''}`
          : `"${prodRow.title_en}" was rejected.${note ? ` Reason: ${note}` : ''}`,
        actionView: 'vendor',
        entityType: 'product',
        entityId: req.params.id,
      });
    }
    res.json({ ok: true, approval_status: decision });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---- Vendors & Suspension ----
router.get('/admin/vendors', async (_req, res) => {
  try {
    const [rows] = await pool.query(
      `SELECT id, full_name, business_name, phone, email, zone, bank_short_code, bank_account_number,
              vendor_status, created_at,
              (SELECT COUNT(*) FROM products p WHERE p.vendor_id = users.id) AS product_count,
              (SELECT COALESCE(SUM(net_amount),0) FROM vendor_payouts vp WHERE vp.vendor_id = users.id) AS payout_total,
              (SELECT a.referral_code FROM affiliate_vendor_referrals avr
               JOIN affiliates a ON a.id = avr.affiliate_id WHERE avr.vendor_id = users.id LIMIT 1) AS affiliate_code,
              (SELECT au.full_name FROM affiliate_vendor_referrals avr
               JOIN affiliates a ON a.id = avr.affiliate_id JOIN users au ON au.id = a.user_id
               WHERE avr.vendor_id = users.id LIMIT 1) AS affiliate_name
       FROM users WHERE role = 'vendor' ORDER BY id DESC`
    );
    res.json({ vendors: rows });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/admin/vendors/:id/status', async (req, res) => {
  try {
    const { status } = req.body || {};
    if (!['active', 'suspended'].includes(status)) {
      return res.status(400).json({ error: 'status must be active or suspended' });
    }
    await pool.query(`UPDATE users SET vendor_status = ? WHERE id = ? AND role = 'vendor'`, [status, req.params.id]);
    await logAudit({
      actorId: req.user.id,
      actorRole: req.user.role,
      action: `VENDOR_${status.toUpperCase()}`,
      entityType: 'user',
      entityId: req.params.id,
      ipAddress: req.ip,
    });
    await sendNotification({
      userId: Number(req.params.id),
      category: 'SYSTEM',
      severity: status === 'suspended' ? 'urgent' : 'success',
      title: status === 'suspended' ? 'Vendor Account Suspended' : 'Vendor Account Reinstated',
      titleAm: status === 'suspended' ? 'የሻጭ መለያዎ ታግዷል' : 'የሻጭ መለያዎ ተመልሶ ነቅቷል',
      message: status === 'suspended'
        ? 'Your products are temporarily hidden pending Admin review. Contact support.'
        : 'Your vendor account is active again and your approved products are live.',
      actionView: 'vendor',
      entityType: 'user',
      entityId: req.params.id,
    });
    // Notify referring affiliate worker if this vendor was referred
    const [[avr]] = await pool.query(
      `SELECT a.user_id AS affiliate_user_id, u.business_name, u.full_name
       FROM affiliate_vendor_referrals avr
       JOIN affiliates a ON a.id = avr.affiliate_id
       JOIN users u ON u.id = avr.vendor_id
       WHERE avr.vendor_id = ? LIMIT 1`,
      [req.params.id]
    );
    if (avr?.affiliate_user_id) {
      await sendNotification({
        userId: avr.affiliate_user_id,
        targetRole: 'affiliate',
        category: 'AFFILIATE',
        severity: status === 'suspended' ? 'warning' : 'success',
        title: `Referred Vendor ${status === 'suspended' ? 'Suspended' : 'Active'}`,
        message: `${avr.business_name || avr.full_name} is now ${status}.`,
        actionView: 'affiliate',
      });
    }
    res.json({ ok: true, vendor_status: status });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---- Admin Overrides: Unlock OTP, Resolve Dispute, Retry Refund ----
router.post('/admin/orders/:id/unlock-otp', async (req, res) => {
  try {
    const [[ord]] = await pool.query('SELECT id, order_number, buyer_id, assigned_rider_id FROM orders WHERE id = ?', [req.params.id]);
    await pool.query(`UPDATE orders SET otp_attempts = 0, otp_locked = 0 WHERE id = ?`, [req.params.id]);
    await logAudit({
      actorId: req.user.id,
      actorRole: req.user.role,
      action: 'ADMIN_UNLOCK_OTP',
      entityType: 'order',
      entityId: req.params.id,
      ipAddress: req.ip,
    });
    if (ord) {
      await sendNotification({
        userId: ord.buyer_id,
        category: 'DELIVERY',
        severity: 'info',
        title: `Delivery OTP Unlocked (${ord.order_number})`,
        message: 'Admin reset your Delivery OTP lock. You may now complete handover with the rider.',
        actionView: 'orders',
        entityType: 'order',
        entityId: ord.id,
      });
      if (ord.assigned_rider_id) {
        await sendNotification({
          userId: ord.assigned_rider_id,
          category: 'DELIVERY',
          severity: 'info',
          title: `OTP Unlocked — Ready to Retry (${ord.order_number})`,
          message: 'Admin unlocked this order OTP. You may re-verify with the buyer.',
          actionView: 'admin',
          actionTab: 'logistics',
          entityType: 'order',
          entityId: ord.id,
        });
      }
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/admin/orders/:id/resolve-dispute', async (req, res) => {
  try {
    const { resolution, note } = req.body || {};
    if (resolution === 'REFUND') {
      const result = await refundOrder({
        orderId: Number(req.params.id),
        reason: note || 'Dispute resolved in favor of buyer (Admin refund)',
        actor: req.user,
        ipAddress: req.ip,
      });
      return res.json(result);
    }
    if (resolution === 'RELEASE') {
      const result = await verifyDeliveryOtpAndSettle({
        orderId: Number(req.params.id),
        otp: null,
        actor: req.user,
        ipAddress: req.ip,
        forceOverride: true,
      });
      return res.json(result);
    }
    res.status(400).json({ error: 'resolution must be REFUND or RELEASE' });
  } catch (err) {
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

router.post('/admin/orders/:id/retry-refund', async (req, res) => {
  try {
    const result = await refundOrder({
      orderId: Number(req.params.id),
      reason: req.body?.reason || 'Admin manual refund retry',
      actor: req.user,
      ipAddress: req.ip,
    });
    res.json(result);
  } catch (err) {
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

// ---- Groups & Expiry Cron ----
router.get('/admin/groups', async (_req, res) => {
  try {
    const [rows] = await pool.query(
      `SELECT g.*, p.title_en, p.title_am, p.group_price, u.full_name AS creator_name,
              (SELECT COUNT(*) FROM slot_reservations sr
               WHERE sr.group_id = g.id AND sr.status = 'LOCKED' AND sr.expires_at > NOW()) AS active_locked_count
       FROM group_buys g
       JOIN products p ON p.id = g.product_id
       JOIN users u ON u.id = g.creator_id
       ORDER BY g.id DESC LIMIT 150`
    );
    res.json({ groups: rows });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/admin/groups/sweep', async (req, res) => {
  try {
    const result = await runExpirySweep();
    await logAudit({
      actorId: req.user.id,
      actorRole: req.user.role,
      action: 'MANUAL_EXPIRY_SWEEP',
      entityType: 'system',
      ipAddress: req.ip,
      details: result,
    });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---- Immutable Double-Entry Ledger ----
router.get('/admin/ledger', async (_req, res) => {
  try {
    const [entries] = await pool.query(
      `SELECT l.*, o.order_number
       FROM ledger_entries l
       LEFT JOIN orders o ON o.id = l.order_id
       ORDER BY l.id DESC LIMIT 300`
    );
    const [balances] = await pool.query(
      `SELECT account_code,
              SUM(CASE WHEN entry_type = 'DEBIT' THEN amount ELSE 0 END) AS total_debit,
              SUM(CASE WHEN entry_type = 'CREDIT' THEN amount ELSE 0 END) AS total_credit
       FROM ledger_entries GROUP BY account_code ORDER BY account_code`
    );
    const totalDebit = balances.reduce((s, b) => s + Number(b.total_debit), 0);
    const totalCredit = balances.reduce((s, b) => s + Number(b.total_credit), 0);
    res.json({
      entries,
      balances,
      trial_balance: {
        total_debit: Math.round(totalDebit * 100) / 100,
        total_credit: Math.round(totalCredit * 100) / 100,
        balanced: Math.round(totalDebit * 100) === Math.round(totalCredit * 100),
      },
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---- Daily Reconciliation Report ----
async function buildReconciliationRows(dateFilter) {
  const params = [];
  let where = `o.status NOT IN ('PENDING_PAYMENT','CANCELLED')`;
  if (dateFilter && /^\d{4}-\d{2}-\d{2}$/.test(dateFilter)) {
    where += ' AND DATE(COALESCE(o.paid_at, o.created_at)) = ?';
    params.push(dateFilter);
  }

  const [rows] = await pool.query(
    `SELECT o.id, o.order_number, o.arifpay_nonce, o.arifpay_session_id, o.arifpay_transaction_id,
            o.arifpay_payment_method, o.arifpay_status, o.payment_simulated, o.status,
            o.total_amount, o.commission_amount, o.delivery_fee, o.vendor_payout_amount,
            COALESCE((SELECT SUM(amount) FROM ledger_entries l WHERE l.order_id = o.id AND l.account_code = 'ESCROW_CASH' AND l.entry_type = 'DEBIT'), 0) AS ledger_inflow,
            COALESCE((SELECT SUM(amount) FROM ledger_entries l WHERE l.order_id = o.id AND l.account_code = 'ESCROW_CASH' AND l.entry_type = 'CREDIT'), 0) AS ledger_outflow,
            COALESCE(o.paid_at, o.created_at) AS tx_date
     FROM orders o
     WHERE ${where}
     ORDER BY o.id DESC LIMIT 500`,
    params
  );

  return rows.map((r) => {
    const inflow = Number(r.ledger_inflow);
    const total = Number(r.total_amount);
    const matched = Math.round(inflow * 100) === Math.round(total * 100);
    return {
      ...r,
      reconcile_status: r.payment_simulated
        ? (matched ? 'MATCHED_SIM' : 'MISMATCH')
        : (matched ? 'MATCHED' : 'MISMATCH'),
    };
  });
}

router.get('/admin/reconciliation', async (req, res) => {
  try {
    const rows = await buildReconciliationRows(req.query.date);
    res.json({
      date: req.query.date || 'all',
      summary: {
        total_records: rows.length,
        matched: rows.filter((r) => r.reconcile_status.startsWith('MATCHED')).length,
        mismatched: rows.filter((r) => r.reconcile_status === 'MISMATCH').length,
        total_expected: rows.reduce((s, r) => s + Number(r.total_amount), 0),
        total_ledger_inflow: rows.reduce((s, r) => s + Number(r.ledger_inflow), 0),
      },
      rows,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/admin/reconciliation/export', async (req, res) => {
  try {
    const rows = await buildReconciliationRows(req.query.date);
    const format = req.query.format === 'xlsx' ? 'xlsx' : 'csv';
    await sendExport(res, {
      format,
      filename: `arifpay-reconciliation-${req.query.date || 'all'}`,
      sheetName: 'Reconciliation',
      columns: [
        { header: 'Order Number', key: 'order_number', width: 22 },
        { header: 'ArifPay Nonce', key: 'arifpay_nonce', width: 26 },
        { header: 'Session ID', key: 'arifpay_session_id', width: 22 },
        { header: 'Transaction ID', key: 'arifpay_transaction_id', width: 22 },
        { header: 'Method', key: 'arifpay_payment_method', width: 16 },
        { header: 'Order Status', key: 'status', width: 22 },
        { header: 'Total (ETB)', key: 'total_amount', width: 14 },
        { header: 'Ledger Inflow (ETB)', key: 'ledger_inflow', width: 18 },
        { header: 'Ledger Outflow (ETB)', key: 'ledger_outflow', width: 18 },
        { header: 'Commission (ETB)', key: 'commission_amount', width: 16 },
        { header: 'Vendor Net (ETB)', key: 'vendor_payout_amount', width: 16 },
        { header: 'Reconcile Status', key: 'reconcile_status', width: 18 },
        { header: 'Timestamp', key: 'tx_date', width: 22 },
      ],
      rows,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---- Immutable Audit Logs ----
router.get('/admin/audit-logs', async (req, res) => {
  try {
    const { action, q } = req.query;
    const params = [];
    let where = '1=1';
    if (action && action !== 'all') {
      where += ' AND action = ?';
      params.push(String(action));
    }
    if (q && String(q).trim()) {
      where += ' AND (action LIKE ? OR transaction_id LIKE ? OR entity_id LIKE ?)';
      const like = `%${String(q).trim()}%`;
      params.push(like, like, like);
    }
    const [rows] = await pool.query(
      `SELECT a.*, u.full_name AS actor_name
       FROM audit_logs a LEFT JOIN users u ON u.id = a.actor_id
       WHERE ${where} ORDER BY a.id DESC LIMIT 300`,
      params
    );
    res.json({ logs: rows });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/admin/audit-logs/export', async (req, res) => {
  try {
    const [rows] = await pool.query(
      `SELECT a.id, a.created_at, a.action, a.actor_role, u.full_name AS actor_name,
              a.entity_type, a.entity_id, a.transaction_id, a.ip_address, a.details_json
       FROM audit_logs a LEFT JOIN users u ON u.id = a.actor_id
       ORDER BY a.id DESC LIMIT 2000`
    );
    const format = req.query.format === 'xlsx' ? 'xlsx' : 'csv';
    await sendExport(res, {
      format,
      filename: 'audit-logs',
      sheetName: 'Audit Logs',
      columns: [
        { header: 'ID', key: 'id', width: 10 },
        { header: 'Timestamp', key: 'created_at', width: 22 },
        { header: 'Action', key: 'action', width: 28 },
        { header: 'Role', key: 'actor_role', width: 14 },
        { header: 'Actor', key: 'actor_name', width: 22 },
        { header: 'Entity Type', key: 'entity_type', width: 18 },
        { header: 'Entity ID', key: 'entity_id', width: 16 },
        { header: 'Transaction ID', key: 'transaction_id', width: 26 },
        { header: 'IP', key: 'ip_address', width: 18 },
        { header: 'Details JSON', key: 'details_json', width: 45 },
      ],
      rows: rows.map((r) => ({
        ...r,
        details_json: typeof r.details_json === 'object' ? JSON.stringify(r.details_json) : r.details_json,
      })),
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---- ArifPay Webhook Inspector ----
router.get('/admin/webhooks', async (_req, res) => {
  try {
    const [rows] = await pool.query('SELECT * FROM webhook_events ORDER BY id DESC LIMIT 100');
    res.json({ webhooks: rows });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
