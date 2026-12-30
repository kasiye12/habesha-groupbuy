const express = require('express');
const crypto = require('crypto');
const { rateLimit } = require('express-rate-limit');
const { pool } = require('../db/pool');
const { authenticate } = require('../middleware/auth');
const { getRuntimeSettings } = require('../services/settingsService');
const {
  reserveSlotAndCreateOrder,
  markOrderPaidIntoEscrow,
  getDecryptedOrderOtp,
} = require('../services/escrowService');
const { logAudit } = require('../services/auditService');
const { sendNotification, notifyRole } = require('../services/notificationService');
const arifpay = require('../services/arifpayClient');

const router = express.Router();

const checkoutLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 20,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { error: 'Too many checkout requests. Please wait a moment.' },
});

/**
 * Start a new group or join an existing group, pessimistically lock 1 slot,
 * and initiate payment via ArifPay (using Admin-configured API key from MySQL).
 */
router.post('/orders/checkout', authenticate, checkoutLimiter, async (req, res) => {
  try {
    // Enforce RBAC: only customer accounts may start or join group buys
    if (req.user.role !== 'customer') {
      return res.status(403).json({
        error: `Only customer accounts can start or join group buys (you are signed in as "${req.user.role}"). Please sign in with a customer account.`,
        code: 'ROLE_NOT_CUSTOMER',
      });
    }

    const {
      product_id,
      group_id,
      delivery_zone,
      delivery_address,
      delivery_lat = null,
      delivery_lng = null,
      payment_method = 'TELEBIRR_USSD',
      lang = 'am',
      creator_lat = null,
      creator_lng = null,
      creator_location_name = '',
    } = req.body || {};

    if (!product_id) return res.status(400).json({ error: 'product_id is required.' });

    const settings = await getRuntimeSettings();
    if (!settings.hasArifpayApiKey && !settings.simulatorEnabled) {
      return res.status(400).json({
        error: 'ArifPay API key is not configured yet. Please open Admin Settings → Payment Gateway to enter your ArifPay API key (or enable Sandbox Simulator for testing).',
        code: 'ARIFPAY_KEY_MISSING',
      });
    }

    const { order, product, group, lockExpiresAt } = await reserveSlotAndCreateOrder({
      userId: req.user.id,
      productId: Number(product_id),
      groupId: group_id ? Number(group_id) : null,
      deliveryZone: delivery_zone || req.user.zone || 'addis_ababa',
      deliveryAddress: delivery_address || req.user.address || '',
      deliveryLat: delivery_lat ?? creator_lat ?? req.user.latitude ?? null,
      deliveryLng: delivery_lng ?? creator_lng ?? req.user.longitude ?? null,
      paymentMethod: payment_method,
      creatorLat: creator_lat ?? delivery_lat ?? req.user.latitude ?? null,
      creatorLng: creator_lng ?? delivery_lng ?? req.user.longitude ?? null,
      creatorLocationName: creator_location_name || delivery_address || req.user.location_name || '',
      ipAddress: req.ip,
    });

    // If Admin explicitly enabled simulator mode (and no live call requested)
    if (settings.simulatorEnabled && !settings.hasArifpayApiKey) {
      const simSessionId = `SIM-${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
      await pool.query(
        `UPDATE orders SET arifpay_session_id = ?, arifpay_status = 'PENDING_SIM', payment_simulated = 1 WHERE id = ?`,
        [simSessionId, order.id]
      );
      await pool.query(
        `INSERT INTO payment_transactions
         (order_id, direction, gateway, nonce, session_id, payment_method, amount, status, is_simulated, raw_response_json)
         VALUES (?, 'INBOUND', 'SIMULATOR', ?, ?, ?, ?, 'PENDING', 1, ?)`,
        [order.id, order.arifpay_nonce, simSessionId, payment_method, order.total_amount, JSON.stringify({ simulated: true })]
      );

      return res.status(201).json({
        mode: 'SIMULATOR',
        order: { ...order, arifpay_session_id: simSessionId, payment_simulated: 1 },
        group: { id: group.id, code: group.code, target_size: group.target_size },
        lock_expires_at: lockExpiresAt.toISOString(),
        message: 'Slot reserved! Sandbox Simulator is enabled in Admin Settings — confirm simulated payment to test escrow hold.',
      });
    }

    // Real ArifPay API call using Admin-configured API key from MySQL
    try {
      let apiRes;
      if (payment_method === 'TELEBIRR_USSD') {
        apiRes = await arifpay.initiateTelebirrUssdDirect({
          order, product, buyer: req.user, settings, lang: lang === 'en' ? 'EN' : 'AM',
        });
      } else if (payment_method === 'MPESA') {
        apiRes = await arifpay.initiateMpesaDirect({
          order, product, buyer: req.user, settings, lang: lang === 'en' ? 'EN' : 'AM',
        });
      } else {
        apiRes = await arifpay.createCheckoutSession({
          order, product, buyer: req.user, settings, lang: lang === 'en' ? 'EN' : 'AM', method: payment_method,
        });
      }

      const sessionId = apiRes.data?.sessionId || apiRes.data?.uuid || null;
      const paymentUrl = apiRes.data?.paymentUrl || apiRes.data?.checkoutUrl || null;
      const txStatus = apiRes.data?.transaction?.transactionStatus || (apiRes.ok ? 'PENDING' : 'INIT_FAILED');

      await pool.query(
        `UPDATE orders SET
          arifpay_session_id = ?,
          arifpay_payment_url = ?,
          arifpay_status = ?
         WHERE id = ?`,
        [sessionId, paymentUrl, txStatus, order.id]
      );

      await pool.query(
        `INSERT INTO payment_transactions
         (order_id, direction, gateway, nonce, session_id, payment_method, amount, status, is_simulated, raw_request_json, raw_response_json, error_message)
         VALUES (?, 'INBOUND', 'ARIFPAY', ?, ?, ?, ?, ?, 0, ?, ?, ?)`,
        [
          order.id, order.arifpay_nonce, sessionId, payment_method, order.total_amount,
          txStatus, JSON.stringify(apiRes.requestBody), JSON.stringify(apiRes.envelope),
          apiRes.ok ? null : apiRes.msg,
        ]
      );

      if (!apiRes.ok) {
        // Release slot lock cleanly when ArifPay session creation fails
        await pool.query(`UPDATE slot_reservations SET status = 'RELEASED' WHERE order_id = ?`, [order.id]);
        await pool.query(`UPDATE group_buys SET locked_count = GREATEST(0, locked_count - 1) WHERE id = ?`, [group.id]);
        await pool.query(`UPDATE orders SET status = 'CANCELLED' WHERE id = ?`, [order.id]);
        return res.status(502).json({
          error: `ArifPay gateway returned ${apiRes.httpStatus}: ${apiRes.msg}`,
          gateway_response: apiRes.envelope,
          endpoint: apiRes.url,
          simulator_available: settings.simulatorEnabled,
        });
      }

      return res.status(201).json({
        mode: 'ARIFPAY',
        arifpay_mode: settings.arifpayMode,
        order: { ...order, arifpay_session_id: sessionId, arifpay_payment_url: paymentUrl, arifpay_status: txStatus },
        group: { id: group.id, code: group.code, target_size: group.target_size },
        session_id: sessionId,
        payment_url: paymentUrl,
        lock_expires_at: lockExpiresAt.toISOString(),
        gateway_message: apiRes.msg,
        simulator_available: settings.simulatorEnabled,
      });
    } catch (gwErr) {
      await pool.query(`UPDATE slot_reservations SET status = 'RELEASED' WHERE order_id = ?`, [order.id]);
      await pool.query(`UPDATE group_buys SET locked_count = GREATEST(0, locked_count - 1) WHERE id = ?`, [group.id]);
      await pool.query(`UPDATE orders SET status = 'CANCELLED' WHERE id = ?`, [order.id]);
      return res.status(gwErr.statusCode || 502).json({
        error: gwErr.message,
        code: gwErr.code,
        simulator_available: settings.simulatorEnabled,
      });
    }
  } catch (err) {
    res.status(err.statusCode || 500).json({
      error: err.message,
      code: err.code,
      existing_order_id: err.existingOrderId || null,
    });
  }
});

/**
 * Simulator payment confirmation — strictly gated by Admin Settings `simulator_enabled` flag!
 */
router.post('/orders/:id/simulate-payment', authenticate, async (req, res) => {
  try {
    const settings = await getRuntimeSettings();
    if (!settings.simulatorEnabled) {
      return res.status(403).json({
        error: 'Sandbox Simulator is disabled. Enable it in Admin Settings → Payment Gateway to simulate webhook callbacks.',
      });
    }
    const [[order]] = await pool.query('SELECT * FROM orders WHERE id = ?', [req.params.id]);
    if (!order) return res.status(404).json({ error: 'Order not found' });
    if (order.buyer_id !== req.user.id && req.user.role !== 'admin') {
      return res.status(403).json({ error: 'Not authorized for this order.' });
    }

    const fakeTxId = `SIM-TXN-${Date.now().toString(36).toUpperCase()}`;
    const payload = {
      uuid: order.arifpay_session_id,
      sessionId: order.arifpay_session_id,
      nonce: order.arifpay_nonce,
      phone: req.user.phone,
      paymentMethod: order.arifpay_payment_method || 'TELEBIRR_USSD',
      totalAmount: Number(order.total_amount),
      transactionStatus: 'SUCCESS',
      transaction: { transactionId: fakeTxId, transactionStatus: 'SUCCESS' },
      simulated: true,
    };

    await pool.query(
      `INSERT INTO webhook_events
       (source, event_type, session_id, nonce, transaction_id, payment_method, amount, transaction_status, raw_payload_json, verified_via_api, processed, process_note)
       VALUES ('SIMULATOR', 'PAYMENT_NOTIFY', ?, ?, ?, ?, ?, 'SUCCESS', ?, 0, 1, 'Simulated via Admin-enabled test mode')`,
      [order.arifpay_session_id, order.arifpay_nonce, fakeTxId, payload.paymentMethod, order.total_amount, JSON.stringify(payload)]
    );

    const outcome = await markOrderPaidIntoEscrow({
      nonce: order.arifpay_nonce,
      sessionId: order.arifpay_session_id,
      transactionId: fakeTxId,
      paymentMethod: payload.paymentMethod,
      source: 'SIMULATOR',
      isSimulated: true,
      rawPayload: payload,
      ipAddress: req.ip,
    });

    res.json({
      ok: true,
      simulated: true,
      transaction_id: fakeTxId,
      group_filled: outcome.groupFilled || false,
      status: outcome.order?.status || 'ESCROW_HELD',
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * Actively verify an order's payment status against ArifPay Verify API
 * (Per ArifPay docs: /docs/recommended-merchant-pattern)
 */
router.post('/orders/:id/verify-payment', authenticate, async (req, res) => {
  try {
    const [[order]] = await pool.query('SELECT * FROM orders WHERE id = ?', [req.params.id]);
    if (!order) return res.status(404).json({ error: 'Order not found' });
    if (order.buyer_id !== req.user.id && order.vendor_id !== req.user.id && req.user.role !== 'admin') {
      return res.status(403).json({ error: 'Access denied' });
    }

    let verifyRes;
    if (order.arifpay_session_id && !order.payment_simulated) {
      verifyRes = await arifpay.verifyBySessionId(order.arifpay_session_id);
    } else if (order.arifpay_nonce && !order.payment_simulated) {
      verifyRes = await arifpay.verifyByNonce(order.arifpay_nonce);
    } else {
      return res.json({
        order_status: order.status,
        arifpay_status: order.arifpay_status,
        simulated: Boolean(order.payment_simulated),
        message: 'Order uses Simulator mode (no live ArifPay session to query).',
      });
    }

    const remoteStatus =
      verifyRes.data?.transaction?.transactionStatus ||
      verifyRes.data?.transactionStatus ||
      verifyRes.data?.status ||
      'UNKNOWN';
    const remoteTxId =
      verifyRes.data?.transaction?.transactionId ||
      verifyRes.data?.transactionId ||
      null;

    if (String(remoteStatus).toUpperCase() === 'SUCCESS') {
      await markOrderPaidIntoEscrow({
        nonce: order.arifpay_nonce,
        sessionId: order.arifpay_session_id,
        transactionId: remoteTxId,
        paymentMethod: verifyRes.data?.paymentMethod || order.arifpay_payment_method,
        source: 'ARIFPAY_VERIFY_API',
        isSimulated: false,
        rawPayload: verifyRes.envelope,
        ipAddress: req.ip,
      });
    }

    const [[fresh]] = await pool.query('SELECT status, arifpay_status, arifpay_transaction_id FROM orders WHERE id = ?', [order.id]);
    res.json({
      gateway_status: remoteStatus,
      gateway_msg: verifyRes.msg,
      http_status: verifyRes.httpStatus,
      order_status: fresh.status,
      transaction_id: fresh.arifpay_transaction_id || remoteTxId,
      raw: verifyRes.envelope,
    });
  } catch (err) {
    res.status(err.statusCode || 502).json({ error: err.message });
  }
});

router.get('/orders/my', authenticate, async (req, res) => {
  try {
    const [rows] = await pool.query(
      `SELECT o.*, p.title_en, p.title_am, p.image_path, p.warranty_months, p.expiry_date,
              g.code AS group_code, g.status AS group_status, g.target_size, g.paid_count, g.expires_at AS group_expires_at,
              (SELECT COUNT(*) FROM slot_reservations sr
               WHERE sr.group_id = g.id AND sr.status = 'LOCKED' AND sr.expires_at > NOW()) AS group_locked_count,
              u.business_name AS vendor_name
       FROM orders o
       JOIN products p ON p.id = o.product_id
       JOIN group_buys g ON g.id = o.group_id
       JOIN users u ON u.id = o.vendor_id
       WHERE o.buyer_id = ?
       ORDER BY o.id DESC`,
      [req.user.id]
    );

    const orders = rows.map((r) => {
      const canSeeOtp = ['CONFIRMED_FOR_DISPATCH', 'PICKED_UP', 'OUT_FOR_DELIVERY', 'FAILED_ATTEMPT', 'RETURN_HOLD', 'DISPUTED'].includes(r.status);
      const otpCode = canSeeOtp ? getDecryptedOrderOtp(r) : null;
      const { otp_code_hash, otp_display_enc, ...safe } = r;
      return { ...safe, delivery_otp: otpCode };
    });

    res.json({ orders });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/orders/:id', authenticate, async (req, res) => {
  try {
    const [[row]] = await pool.query(
      `SELECT o.*, p.title_en, p.title_am, p.image_path, p.warranty_months, p.expiry_date,
              g.code AS group_code, g.status AS group_status, g.target_size, g.paid_count, g.expires_at AS group_expires_at,
              b.full_name AS buyer_name, b.phone AS buyer_phone,
              v.business_name AS vendor_name
       FROM orders o
       JOIN products p ON p.id = o.product_id
       JOIN group_buys g ON g.id = o.group_id
       JOIN users b ON b.id = o.buyer_id
       JOIN users v ON v.id = o.vendor_id
       WHERE o.id = ?`,
      [req.params.id]
    );
    if (!row) return res.status(404).json({ error: 'Order not found' });
    const allowed =
      row.buyer_id === req.user.id ||
      row.vendor_id === req.user.id ||
      req.user.role === 'admin' ||
      req.user.role === 'rider';
    if (!allowed) return res.status(403).json({ error: 'Access denied' });

    const { otp_code_hash, otp_display_enc, ...safe } = row;
    if (row.buyer_id === req.user.id && ['CONFIRMED_FOR_DISPATCH', 'PICKED_UP', 'OUT_FOR_DELIVERY', 'FAILED_ATTEMPT', 'RETURN_HOLD', 'DISPUTED'].includes(row.status)) {
      safe.delivery_otp = getDecryptedOrderOtp(row);
    }
    res.json({ order: safe });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * Buyer Dispute / Reject Delivery — freezes escrow until Admin review
 */
router.post('/orders/:id/dispute', authenticate, async (req, res) => {
  try {
    const { reason } = req.body || {};
    if (!reason || String(reason).trim().length < 5) {
      return res.status(400).json({ error: 'Please describe the issue (damaged, expired, wrong item, etc.).' });
    }
    const [[order]] = await pool.query('SELECT * FROM orders WHERE id = ?', [req.params.id]);
    if (!order || order.buyer_id !== req.user.id) {
      return res.status(404).json({ error: 'Order not found.' });
    }
    if (!['CONFIRMED_FOR_DISPATCH', 'PICKED_UP', 'OUT_FOR_DELIVERY', 'FAILED_ATTEMPT', 'RETURN_HOLD'].includes(order.status)) {
      return res.status(409).json({ error: 'Dispute can only be opened on active dispatch/delivery orders.' });
    }
    await pool.query(
      `UPDATE orders SET status = 'DISPUTED', dispute_status = 'OPEN', dispute_reason = ? WHERE id = ?`,
      [String(reason).trim(), order.id]
    );
    await logAudit({
      actorId: req.user.id,
      actorRole: 'customer',
      action: 'ORDER_DISPUTE_OPENED',
      entityType: 'order',
      entityId: order.id,
      ipAddress: req.ip,
      details: { order_number: order.order_number, reason: String(reason).trim() },
    });

    // Role-based dispute alerts: Customer confirmation, Vendor notice, Rider STOP, Admin URGENT
    await sendNotification({
      userId: order.buyer_id,
      category: 'DISPUTE',
      severity: 'warning',
      title: `Dispute Opened (${order.order_number})`,
      titleAm: `ቅሬታ ተከፍቷል (${order.order_number})`,
      message: 'Your escrow funds are frozen safely until Admin resolves the dispute. Do not share your Delivery OTP.',
      messageAm: 'አድሚን እስኪወስን ድረስ ክፍያዎ በኤስክሮው ተይዟል። የማረጋገጫ OTP አይስጡ።',
      actionView: 'orders',
      entityType: 'order',
      entityId: order.id,
    });
    await sendNotification({
      userId: order.vendor_id,
      category: 'DISPUTE',
      severity: 'warning',
      title: `Escrow Frozen — Buyer Dispute (${order.order_number})`,
      titleAm: `ክፍያ ታግዷል — የገዢ ቅሬታ (${order.order_number})`,
      message: `Reason: ${String(reason).trim()}`,
      actionView: 'vendor',
      entityType: 'order',
      entityId: order.id,
    });
    if (order.assigned_rider_id) {
      await sendNotification({
        userId: order.assigned_rider_id,
        category: 'DISPUTE',
        severity: 'urgent',
        title: `HOLD Handover — Disputed Order (${order.order_number})`,
        message: 'Buyer rejected/disputed this order. Do not release item until Admin instructions.',
        actionView: 'admin',
        actionTab: 'logistics',
        entityType: 'order',
        entityId: order.id,
      });
    }
    await notifyRole('admin', {
      category: 'DISPUTE',
      severity: 'urgent',
      title: `URGENT Dispute: ${order.order_number}`,
      titleAm: `አስቸኳይ ቅሬታ: ${order.order_number}`,
      message: `Buyer froze ${order.total_amount} ETB in escrow. Reason: ${String(reason).trim()}`,
      actionView: 'admin',
      actionTab: 'logistics',
      entityType: 'order',
      entityId: order.id,
    });

    res.json({ ok: true, status: 'DISPUTED', message: 'Escrow frozen pending Admin dispute review.' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
