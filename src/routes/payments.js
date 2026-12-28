const express = require('express');
const { pool } = require('../db/pool');
const { authenticate, requireRole } = require('../middleware/auth');
const { getRuntimeSettings } = require('../services/settingsService');
const { markOrderPaidIntoEscrow } = require('../services/escrowService');
const { logAudit } = require('../services/auditService');
const arifpay = require('../services/arifpayClient');

const router = express.Router();

/**
 * ArifPay Webhook Receiver (notifyUrl)
 * Per https://developer.arifpay.net/docs/webhook-shape:
 *  - Incoming payload is RAW JSON (not wrapped in { error, msg, data })
 *  - Must respond HTTP 200 OK
 *  - Cross-verify against ArifPay Verify API when key is configured
 *    (recommended-merchant-pattern: never blindly trust unverified payloads!)
 */
router.post('/payments/arifpay/webhook', async (req, res) => {
  const payload = req.body || {};
  const sessionId = payload.sessionId || payload.uuid || null;
  const nonce = payload.nonce || null;
  const transactionId = payload.transaction?.transactionId || payload.transactionId || null;
  const paymentMethod = payload.paymentMethod || payload.paymentType || null;
  const amount = payload.totalAmount !== undefined ? Number(payload.totalAmount) : null;
  const txStatus = String(payload.transaction?.transactionStatus || payload.transactionStatus || '').toUpperCase();

  let eventId = null;
  try {
    const [ins] = await pool.query(
      `INSERT INTO webhook_events
       (source, event_type, session_id, nonce, transaction_id, payment_method, amount, transaction_status, raw_payload_json, headers_json)
       VALUES ('ARIFPAY', 'PAYMENT_NOTIFY', ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        sessionId, nonce, transactionId, paymentMethod, amount, txStatus || 'UNKNOWN',
        JSON.stringify(payload),
        JSON.stringify({
          'user-agent': req.headers['user-agent'] || null,
          'content-type': req.headers['content-type'] || null,
          'x-forwarded-for': req.headers['x-forwarded-for'] || req.ip,
        }),
      ]
    );
    eventId = ins.insertId;

    const settings = await getRuntimeSettings();
    let verifiedViaApi = false;
    let effectiveStatus = txStatus;

    // Cross-verify against ArifPay Gateway API (Recommended Merchant Pattern)
    if (settings.hasArifpayApiKey && (sessionId || nonce)) {
      try {
        const verifyRes = sessionId
          ? await arifpay.verifyBySessionId(sessionId, settings)
          : await arifpay.verifyByNonce(nonce, settings);
        if (verifyRes.ok && verifyRes.data) {
          verifiedViaApi = true;
          effectiveStatus = String(
            verifyRes.data?.transaction?.transactionStatus ||
            verifyRes.data?.transactionStatus ||
            txStatus
          ).toUpperCase();
        }
      } catch (verifyErr) {
        await logAudit({
          actorRole: 'system',
          action: 'WEBHOOK_VERIFY_FAILED',
          entityType: 'webhook',
          entityId: eventId,
          transactionId: transactionId || nonce,
          details: { error: verifyErr.message },
        });
      }
    }

    let note = `Status=${effectiveStatus}`;
    if (effectiveStatus === 'SUCCESS' && (nonce || sessionId)) {
      // Only accept if verified via ArifPay Verify API when key is configured
      if (settings.hasArifpayApiKey && !verifiedViaApi) {
        note = 'Held: webhook claimed SUCCESS but ArifPay Verify API check did not confirm yet.';
      } else {
        const outcome = await markOrderPaidIntoEscrow({
          nonce,
          sessionId,
          transactionId,
          paymentMethod,
          source: verifiedViaApi ? 'ARIFPAY_WEBHOOK_VERIFIED' : 'ARIFPAY_WEBHOOK',
          isSimulated: false,
          rawPayload: payload,
          ipAddress: req.ip,
        });
        note = outcome.alreadyProcessed
          ? 'Already processed (idempotent).'
          : outcome.found
          ? `Order moved to escrow. Group filled=${Boolean(outcome.groupFilled)}`
          : 'No matching order found for nonce/sessionId.';
      }
    } else if (['FAILED', 'CANCELLED', 'CANCELED', 'EXPIRED'].includes(effectiveStatus) && (nonce || sessionId)) {
      const [orders] = await pool.query(
        `SELECT id, group_id FROM orders WHERE (arifpay_nonce = ? OR arifpay_session_id = ?) AND status = 'PENDING_PAYMENT'`,
        [nonce, sessionId]
      );
      for (const o of orders) {
        await pool.query(`UPDATE orders SET status = 'CANCELLED', arifpay_status = ? WHERE id = ?`, [effectiveStatus, o.id]);
        await pool.query(`UPDATE slot_reservations SET status = 'RELEASED' WHERE order_id = ? AND status = 'LOCKED'`, [o.id]);
        await pool.query(`UPDATE group_buys SET locked_count = GREATEST(0, locked_count - 1) WHERE id = ?`, [o.group_id]);
      }
      note = `Payment ${effectiveStatus}; released ${orders.length} slot reservation(s).`;
    }

    if (eventId) {
      await pool.query(
        `UPDATE webhook_events SET verified_via_api = ?, processed = 1, process_note = ? WHERE id = ?`,
        [verifiedViaApi ? 1 : 0, note, eventId]
      );
    }

    // ArifPay expects HTTP 200 OK
    return res.status(200).json({ received: true, event_id: eventId, note });
  } catch (err) {
    if (eventId) {
      await pool.query(`UPDATE webhook_events SET process_note = ? WHERE id = ?`, [err.message, eventId]).catch(() => {});
    }
    return res.status(200).json({ received: true, warning: err.message });
  }
});

/**
 * Admin tool: Verify any receipt number via ArifPay POST /api/checkout/getSessionByTransactionId
 */
router.post('/payments/arifpay/verify-receipt', authenticate, requireRole('admin'), async (req, res) => {
  try {
    const { transactionId, paymentType = 'TELEBIRR_USSD' } = req.body || {};
    if (!transactionId) return res.status(400).json({ error: 'transactionId is required.' });
    const result = await arifpay.verifyByTransactionId(String(transactionId).trim(), paymentType);
    res.json(result);
  } catch (err) {
    res.status(err.statusCode || 502).json({ error: err.message });
  }
});

module.exports = router;
