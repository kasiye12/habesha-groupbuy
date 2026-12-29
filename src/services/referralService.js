const crypto = require('crypto');
const { pool, withTransaction } = require('../db/pool');
const { generateNonce } = require('../config/crypto');
const { logAudit, postJournalEntry } = require('./auditService');
const { sendNotification, notifyRole } = require('./notificationService');
const { getRuntimeSettings } = require('./settingsService');
const arifpay = require('./arifpayClient');

function roundMoney(n) {
  return Math.round((Number(n || 0) + Number.EPSILON) * 100) / 100;
}

function makeCode(prefix) {
  return `${prefix}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
}

async function generateUniqueCode(prefix, table, column, conn = pool) {
  for (let i = 0; i < 12; i++) {
    const candidate = makeCode(prefix);
    const [rows] = await conn.query(`SELECT id FROM ${table} WHERE ${column} = ? LIMIT 1`, [candidate]);
    if (rows.length === 0) return candidate;
  }
  return `${prefix}-${Date.now().toString(36).toUpperCase().slice(-6)}`;
}

async function getReferralSettings(conn = pool) {
  const [[row]] = await conn.query('SELECT * FROM referral_settings WHERE id = 1 LIMIT 1');
  if (!row) {
    return {
      customer_referral_enabled: 1,
      customer_commission_percent: 2.0,
      customer_commission_duration: 'CONTINUOUS',
      customer_min_commission: 0.0,
      customer_max_commission: null,
      customer_min_order_amount: 0.0,
      affiliate_default_percent: 5.0,
      affiliate_default_duration: 'CONTINUOUS',
      min_withdrawal_amount: 100.0,
      payout_mode: 'ADMIN_APPROVED',
      require_payment_verified: 1,
      effective_from: new Date().toISOString(),
    };
  }
  return {
    ...row,
    customer_referral_enabled: Number(row.customer_referral_enabled) ? 1 : 0,
    customer_commission_percent: Number(row.customer_commission_percent),
    customer_min_commission: Number(row.customer_min_commission || 0),
    customer_max_commission: row.customer_max_commission !== null ? Number(row.customer_max_commission) : null,
    customer_min_order_amount: Number(row.customer_min_order_amount || 0),
    affiliate_default_percent: Number(row.affiliate_default_percent),
    min_withdrawal_amount: Number(row.min_withdrawal_amount || 0),
    require_payment_verified: Number(row.require_payment_verified) ? 1 : 0,
  };
}

async function updateReferralSettings(payload, adminUser, ipAddress = null) {
  const current = await getReferralSettings();
  const next = {
    customer_referral_enabled:
      payload.customer_referral_enabled !== undefined ? (payload.customer_referral_enabled ? 1 : 0) : current.customer_referral_enabled,
    customer_commission_percent:
      payload.customer_commission_percent !== undefined ? roundMoney(payload.customer_commission_percent) : current.customer_commission_percent,
    customer_commission_duration: ['ONE_TIME', 'CONTINUOUS'].includes(payload.customer_commission_duration)
      ? payload.customer_commission_duration
      : current.customer_commission_duration,
    customer_min_commission:
      payload.customer_min_commission !== undefined ? roundMoney(payload.customer_min_commission) : current.customer_min_commission,
    customer_max_commission:
      payload.customer_max_commission === '' || payload.customer_max_commission === null
        ? null
        : payload.customer_max_commission !== undefined
          ? roundMoney(payload.customer_max_commission)
          : current.customer_max_commission,
    customer_min_order_amount:
      payload.customer_min_order_amount !== undefined ? roundMoney(payload.customer_min_order_amount) : current.customer_min_order_amount,
    affiliate_default_percent:
      payload.affiliate_default_percent !== undefined ? roundMoney(payload.affiliate_default_percent) : current.affiliate_default_percent,
    affiliate_default_duration: ['ONE_TIME', 'CONTINUOUS', 'AGREEMENT_BASED'].includes(payload.affiliate_default_duration)
      ? payload.affiliate_default_duration
      : current.affiliate_default_duration,
    min_withdrawal_amount:
      payload.min_withdrawal_amount !== undefined ? roundMoney(payload.min_withdrawal_amount) : current.min_withdrawal_amount,
    payout_mode: ['ADMIN_APPROVED', 'AUTOMATIC'].includes(payload.payout_mode) ? payload.payout_mode : current.payout_mode,
    require_payment_verified:
      payload.require_payment_verified !== undefined ? (payload.require_payment_verified ? 1 : 0) : current.require_payment_verified,
    effective_from: payload.effective_from ? new Date(payload.effective_from) : new Date(),
  };

  if (next.customer_commission_percent < 0 || next.customer_commission_percent > 50) {
    const err = new Error('Customer referral commission percentage must be between 0 and 50.');
    err.statusCode = 400;
    throw err;
  }
  if (next.affiliate_default_percent < 0 || next.affiliate_default_percent > 50) {
    const err = new Error('Affiliate default commission percentage must be between 0 and 50.');
    err.statusCode = 400;
    throw err;
  }
  if (next.customer_max_commission !== null && next.customer_max_commission < next.customer_min_commission) {
    const err = new Error('Max customer commission cannot be less than min customer commission.');
    err.statusCode = 400;
    throw err;
  }

  await pool.query(
    `UPDATE referral_settings SET
      customer_referral_enabled = ?,
      customer_commission_percent = ?,
      customer_commission_duration = ?,
      customer_min_commission = ?,
      customer_max_commission = ?,
      customer_min_order_amount = ?,
      affiliate_default_percent = ?,
      affiliate_default_duration = ?,
      min_withdrawal_amount = ?,
      payout_mode = ?,
      require_payment_verified = ?,
      effective_from = ?,
      updated_by = ?
     WHERE id = 1`,
    [
      next.customer_referral_enabled,
      next.customer_commission_percent,
      next.customer_commission_duration,
      next.customer_min_commission,
      next.customer_max_commission,
      next.customer_min_order_amount,
      next.affiliate_default_percent,
      next.affiliate_default_duration,
      next.min_withdrawal_amount,
      next.payout_mode,
      next.require_payment_verified,
      next.effective_from,
      adminUser.id,
    ]
  );

  await logAudit({
    actorId: adminUser.id,
    actorRole: adminUser.role,
    action: 'REFERRAL_SETTINGS_UPDATED',
    entityType: 'referral_settings',
    entityId: '1',
    ipAddress,
    details: { previous: current, next, policy: 'Applies prospectively; existing commission_transactions unchanged.' },
  });

  return getReferralSettings();
}

async function ensureUserReferralCode(userId, conn = pool) {
  const [[u]] = await conn.query('SELECT id, role, referral_code FROM users WHERE id = ? LIMIT 1', [userId]);
  if (!u) return null;
  if (u.referral_code) {
    if (u.role === 'customer') {
      await conn.query('INSERT IGNORE INTO customer_referral_wallets (user_id) VALUES (?)', [u.id]);
    }
    return u.referral_code;
  }
  const code = await generateUniqueCode('CUS', 'users', 'referral_code', conn);
  await conn.query('UPDATE users SET referral_code = ? WHERE id = ? AND referral_code IS NULL', [code, u.id]);
  if (u.role === 'customer') {
    await conn.query('INSERT IGNORE INTO customer_referral_wallets (user_id) VALUES (?)', [u.id]);
  }
  return code;
}

async function getPublicOrigin() {
  try {
    const rt = await getRuntimeSettings();
    if (rt.notifyUrl && /^https:\/\/.+/i.test(rt.notifyUrl)) {
      return new URL(rt.notifyUrl).origin;
    }
  } catch (_) {}
  return null;
}

async function buildReferralLinks({ type, code, reqOrigin = null }) {
  const origin = ((await getPublicOrigin()) || reqOrigin || 'http://localhost:3080').replace(/\/+$/, '');
  const param = type === 'affiliate' ? 'aff' : 'ref';
  const webUrl = `${origin}/?${param}=${encodeURIComponent(code)}`;
  let telegramUrl = null;
  try {
    const { getCachedBotUsername } = require('./telegramService');
    const rt = await getRuntimeSettings();
    if (rt.hasTelegramBotToken) {
      const botUser = await getCachedBotUsername();
      if (botUser) {
        telegramUrl = `https://t.me/${botUser}?start=${param}_${encodeURIComponent(code)}`;
      }
    }
  } catch (_) {}
  return { code, web_url: webUrl, telegram_url: telegramUrl };
}

/**
 * Link a newly registered vendor to an ACTIVE affiliate worker.
 */
async function linkVendorToAffiliate({ vendorId, affiliateCode, ipAddress = null }, conn = pool) {
  const cleanCode = String(affiliateCode || '').trim().toUpperCase();
  if (!cleanCode) return null;

  const [[aff]] = await conn.query(
    `SELECT a.*, u.full_name AS affiliate_name
     FROM affiliates a JOIN users u ON u.id = a.user_id
     WHERE UPPER(a.referral_code) = ? LIMIT 1`,
    [cleanCode]
  );
  if (!aff || aff.status !== 'ACTIVE') return null;

  const [existing] = await conn.query(
    'SELECT id FROM affiliate_vendor_referrals WHERE vendor_id = ? LIMIT 1',
    [vendorId]
  );
  if (existing.length > 0) return null;

  const [[activeAgreement]] = await conn.query(
    `SELECT id FROM affiliate_agreements
     WHERE affiliate_id = ? AND status = 'ACTIVE'
       AND starts_at <= NOW() AND (ends_at IS NULL OR ends_at >= NOW())
     ORDER BY id DESC LIMIT 1`,
    [aff.id]
  );

  const [ins] = await conn.query(
    `INSERT INTO affiliate_vendor_referrals (affiliate_id, vendor_id, agreement_id, referral_code_used, status)
     VALUES (?, ?, ?, ?, 'ACTIVE')`,
    [aff.id, vendorId, activeAgreement?.id || null, aff.referral_code]
  );

  await logAudit(
    {
      actorId: vendorId,
      actorRole: 'vendor',
      action: 'VENDOR_REFERRED_BY_AFFILIATE',
      entityType: 'affiliate_vendor_referral',
      entityId: ins.insertId,
      ipAddress,
      details: { affiliate_id: aff.id, referral_code: aff.referral_code, agreement_id: activeAgreement?.id || null },
    },
    conn
  );

  return { affiliateId: aff.id, affiliateUserId: aff.user_id, referralCode: aff.referral_code };
}

/**
 * Link a newly registered customer to an existing referring customer.
 */
async function linkCustomerReferrer({ newUserId, referralCode, ipAddress = null }, conn = pool) {
  const cleanCode = String(referralCode || '').trim().toUpperCase();
  if (!cleanCode) return null;

  const settings = await getReferralSettings(conn);
  if (!settings.customer_referral_enabled) return null;

  const [[referrer]] = await conn.query(
    `SELECT id, full_name, referral_code, role FROM users
     WHERE UPPER(referral_code) = ? AND id != ? LIMIT 1`,
    [cleanCode, newUserId]
  );
  if (!referrer) return null;

  const [existing] = await conn.query(
    'SELECT id FROM customer_referrals WHERE referred_user_id = ? LIMIT 1',
    [newUserId]
  );
  if (existing.length > 0) return null;

  const [ins] = await conn.query(
    `INSERT INTO customer_referrals (referrer_user_id, referred_user_id, referral_code_used, status)
     VALUES (?, ?, ?, 'ACTIVE')`,
    [referrer.id, newUserId, referrer.referral_code]
  );
  await conn.query('UPDATE users SET referred_by_user_id = ? WHERE id = ?', [referrer.id, newUserId]);
  await conn.query('INSERT IGNORE INTO customer_referral_wallets (user_id) VALUES (?)', [referrer.id]);

  await logAudit(
    {
      actorId: newUserId,
      actorRole: 'customer',
      action: 'CUSTOMER_REFERRED',
      entityType: 'customer_referral',
      entityId: ins.insertId,
      ipAddress,
      details: { referrer_user_id: referrer.id, referral_code: referrer.referral_code },
    },
    conn
  );

  return { referrerUserId: referrer.id, referralCode: referrer.referral_code };
}

/**
 * Automatically calculate and accrue Affiliate + Customer Referral commissions
 * INSIDE the Delivery OTP settlement transaction.
 * Guarantees:
 *  - Verified payment check
 *  - Duplicate prevention via UNIQUE (order_id, recipient_type)
 *  - One-time vs Continuous / Agreement-based duration rules
 *  - Balanced double-entry ledger entries
 */
async function accrueCommissionsForSettledOrder(conn, { order, actor, ipAddress = null }) {
  const settings = await getReferralSettings(conn);
  const notifications = [];
  const created = [];

  // Security check: Only eligible paid orders confirmed via Delivery OTP
  if (settings.require_payment_verified && !order.paid_at) {
    return { created, notifications, skipped: 'Order payment not verified' };
  }

  const baseAmount = roundMoney(order.items_subtotal);
  if (baseAmount <= 0) return { created, notifications };

  // 1) AFFILIATE VENDOR REFERRAL COMMISSION (independent of customer referral)
  const [[vendorRef]] = await conn.query(
    `SELECT avr.*, a.user_id AS affiliate_user_id, a.status AS aff_status,
            a.commission_rate AS aff_rate, a.commission_duration AS aff_duration,
            a.referral_code AS aff_code
     FROM affiliate_vendor_referrals avr
     JOIN affiliates a ON a.id = avr.affiliate_id
     WHERE avr.vendor_id = ? AND avr.status = 'ACTIVE' AND a.status = 'ACTIVE'
     LIMIT 1`,
    [order.vendor_id]
  );

  if (vendorRef) {
    // Prefer latest ACTIVE agreement within validity window
    const [[activeAgreement]] = await conn.query(
      `SELECT * FROM affiliate_agreements
       WHERE affiliate_id = ? AND status = 'ACTIVE'
         AND starts_at <= NOW() AND (ends_at IS NULL OR ends_at >= NOW())
       ORDER BY id DESC LIMIT 1`,
      [vendorRef.affiliate_id]
    );

    const effectiveDuration = activeAgreement?.duration_type || vendorRef.aff_duration || settings.affiliate_default_duration;
    const effectiveRate = roundMoney(
      activeAgreement ? activeAgreement.commission_rate : (vendorRef.aff_rate ?? settings.affiliate_default_percent)
    );
    const agreementValid =
      effectiveDuration !== 'AGREEMENT_BASED' || Boolean(activeAgreement);

    // Check one-time eligibility
    let eligible = agreementValid && effectiveRate > 0;
    if (eligible && effectiveDuration === 'ONE_TIME') {
      const [[prev]] = await conn.query(
        `SELECT COUNT(*) AS cnt FROM commission_transactions
         WHERE affiliate_id = ? AND source_vendor_id = ? AND recipient_type = 'AFFILIATE' AND status != 'REVERSED'`,
        [vendorRef.affiliate_id, order.vendor_id]
      );
      if (Number(prev.cnt) > 0) eligible = false;
    }

    // Duplicate prevention check
    if (eligible) {
      const [[dup]] = await conn.query(
        `SELECT id FROM commission_transactions WHERE order_id = ? AND recipient_type = 'AFFILIATE' LIMIT 1`,
        [order.id]
      );
      if (!dup) {
        const commAmt = roundMoney((baseAmount * effectiveRate) / 100);
        if (commAmt > 0) {
          const [cIns] = await conn.query(
            `INSERT INTO commission_transactions
             (order_id, order_number, recipient_type, recipient_user_id, affiliate_id, agreement_id,
              source_vendor_id, source_buyer_id, base_amount, rate_percent, commission_amount,
              duration_type, status, payment_method, payment_transaction_id, is_simulated,
              effective_policy_note, settled_at)
             VALUES (?, ?, 'AFFILIATE', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PAYABLE', ?, ?, ?, ?, NOW())`,
            [
              order.id, order.order_number, vendorRef.affiliate_user_id, vendorRef.affiliate_id,
              activeAgreement?.id || vendorRef.agreement_id || null,
              order.vendor_id, order.buyer_id, baseAmount, effectiveRate, commAmt,
              effectiveDuration, order.arifpay_payment_method || null, order.arifpay_transaction_id || null,
              order.payment_simulated ? 1 : 0,
              activeAgreement ? `Agreement ${activeAgreement.agreement_number} (${effectiveRate}%)` : `Affiliate profile rate (${effectiveRate}%)`,
            ]
          );

          await conn.query(`INSERT IGNORE INTO affiliate_wallets (affiliate_id) VALUES (?)`, [vendorRef.affiliate_id]);
          await conn.query(
            `UPDATE affiliate_wallets
             SET available_balance = available_balance + ?,
                 total_earned = total_earned + ?
             WHERE affiliate_id = ?`,
            [commAmt, commAmt, vendorRef.affiliate_id]
          );

          await postJournalEntry(conn, {
            orderId: order.id,
            description: `Affiliate Commission (${effectiveRate}%) for ${order.order_number}`,
            referenceType: 'AFFILIATE_COMMISSION',
            referenceId: `COMM-${cIns.insertId}`,
            createdBy: actor?.id || null,
            lines: [
              { account: 'AFFILIATE_COMMISSION_EXPENSE', type: 'DEBIT', amount: commAmt },
              { account: 'AFFILIATE_PAYABLE', type: 'CREDIT', amount: commAmt },
            ],
          });

          await logAudit(
            {
              actorId: actor?.id || null,
              actorRole: actor?.role || 'system',
              action: 'AFFILIATE_COMMISSION_EARNED',
              entityType: 'commission_transaction',
              entityId: cIns.insertId,
              transactionId: order.arifpay_transaction_id || order.order_number,
              ipAddress,
              details: {
                order_number: order.order_number,
                affiliate_id: vendorRef.affiliate_id,
                vendor_id: order.vendor_id,
                base_amount: baseAmount,
                rate_percent: effectiveRate,
                commission_amount: commAmt,
                duration_type: effectiveDuration,
              },
            },
            conn
          );

          created.push({ type: 'AFFILIATE', id: cIns.insertId, amount: commAmt, rate: effectiveRate });
          notifications.push({
            userId: vendorRef.affiliate_user_id,
            targetRole: 'affiliate',
            category: 'COMMISSION',
            severity: 'success',
            title: `Affiliate Commission Earned (+${commAmt} ETB)`,
            titleAm: `የአፊሊዬት ኮሚሽን አግኝተዋል (+${commAmt} ብር)`,
            message: `Referred vendor completed order ${order.order_number} (${baseAmount} ETB × ${effectiveRate}% = ${commAmt} ETB).`,
            messageAm: `ያመጡት ሻጭ ትዕዛዝ ${order.order_number} አጠናቋል (${baseAmount} ብር × ${effectiveRate}% = ${commAmt} ብር)።`,
            actionView: 'affiliate',
            entityType: 'commission_transaction',
            entityId: cIns.insertId,
          });
        }
      }
    }
  }

  // 2) CUSTOMER REFERRAL COMMISSION (independent of affiliate settings)
  if (settings.customer_referral_enabled && baseAmount >= settings.customer_min_order_amount) {
    const [[custRef]] = await conn.query(
      `SELECT cr.* FROM customer_referrals cr
       WHERE cr.referred_user_id = ? AND cr.status = 'ACTIVE'
       LIMIT 1`,
      [order.buyer_id]
    );

    if (custRef) {
      let eligible = settings.customer_commission_percent > 0;
      if (eligible && settings.customer_commission_duration === 'ONE_TIME') {
        const [[prev]] = await conn.query(
          `SELECT COUNT(*) AS cnt FROM commission_transactions
           WHERE recipient_type = 'CUSTOMER_REFERRER'
             AND recipient_user_id = ? AND source_buyer_id = ? AND status != 'REVERSED'`,
          [custRef.referrer_user_id, order.buyer_id]
        );
        if (Number(prev.cnt) > 0) eligible = false;
      }

      if (eligible) {
        const [[dup]] = await conn.query(
          `SELECT id FROM commission_transactions WHERE order_id = ? AND recipient_type = 'CUSTOMER_REFERRER' LIMIT 1`,
          [order.id]
        );
        if (!dup) {
          let commAmt = roundMoney((baseAmount * settings.customer_commission_percent) / 100);
          if (settings.customer_min_commission > 0 && commAmt < settings.customer_min_commission) {
            commAmt = roundMoney(settings.customer_min_commission);
          }
          if (settings.customer_max_commission !== null && commAmt > settings.customer_max_commission) {
            commAmt = roundMoney(settings.customer_max_commission);
          }

          if (commAmt > 0) {
            const [cIns] = await conn.query(
              `INSERT INTO commission_transactions
               (order_id, order_number, recipient_type, recipient_user_id, affiliate_id, agreement_id,
                source_vendor_id, source_buyer_id, base_amount, rate_percent, commission_amount,
                duration_type, status, payment_method, payment_transaction_id, is_simulated,
                effective_policy_note, settled_at)
               VALUES (?, ?, 'CUSTOMER_REFERRER', ?, NULL, NULL, ?, ?, ?, ?, ?, ?, 'PAYABLE', ?, ?, ?, ?, NOW())`,
              [
                order.id, order.order_number, custRef.referrer_user_id,
                order.vendor_id, order.buyer_id, baseAmount, settings.customer_commission_percent, commAmt,
                settings.customer_commission_duration, order.arifpay_payment_method || null,
                order.arifpay_transaction_id || null, order.payment_simulated ? 1 : 0,
                `Global customer referral rate (${settings.customer_commission_percent}%, ${settings.customer_commission_duration})`,
              ]
            );

            await conn.query(
              `INSERT IGNORE INTO customer_referral_wallets (user_id) VALUES (?)`,
              [custRef.referrer_user_id]
            );
            await conn.query(
              `UPDATE customer_referral_wallets
               SET available_balance = available_balance + ?,
                   total_earned = total_earned + ?
               WHERE user_id = ?`,
              [commAmt, commAmt, custRef.referrer_user_id]
            );

            await postJournalEntry(conn, {
              orderId: order.id,
              description: `Customer Referral Commission (${settings.customer_commission_percent}%) for ${order.order_number}`,
              referenceType: 'CUSTOMER_REFERRAL_COMMISSION',
              referenceId: `COMM-${cIns.insertId}`,
              createdBy: actor?.id || null,
              lines: [
                { account: 'CUSTOMER_REFERRAL_EXPENSE', type: 'DEBIT', amount: commAmt },
                { account: 'CUSTOMER_REFERRAL_PAYABLE', type: 'CREDIT', amount: commAmt },
              ],
            });

            await logAudit(
              {
                actorId: actor?.id || null,
                actorRole: actor?.role || 'system',
                action: 'CUSTOMER_REFERRAL_COMMISSION_EARNED',
                entityType: 'commission_transaction',
                entityId: cIns.insertId,
                transactionId: order.arifpay_transaction_id || order.order_number,
                ipAddress,
                details: {
                  order_number: order.order_number,
                  referrer_user_id: custRef.referrer_user_id,
                  referred_buyer_id: order.buyer_id,
                  base_amount: baseAmount,
                  rate_percent: settings.customer_commission_percent,
                  commission_amount: commAmt,
                  duration_type: settings.customer_commission_duration,
                },
              },
              conn
            );

            created.push({ type: 'CUSTOMER_REFERRER', id: cIns.insertId, amount: commAmt, rate: settings.customer_commission_percent });
            notifications.push({
              userId: custRef.referrer_user_id,
              targetRole: 'customer',
              category: 'REFERRAL',
              severity: 'success',
              title: `Referral Bonus Earned (+${commAmt} ETB)`,
              titleAm: `የግብዣ ቦነስ አግኝተዋል (+${commAmt} ብር)`,
              message: `A friend you invited completed order ${order.order_number}. You earned ${commAmt} ETB (${settings.customer_commission_percent}%)!`,
              messageAm: `የጋበዙት ደንበኛ ትዕዛዝ ${order.order_number} አጠናቋል። ${commAmt} ብር (${settings.customer_commission_percent}%) አግኝተዋል!`,
              actionView: 'profile',
              entityType: 'commission_transaction',
              entityId: cIns.insertId,
            });
          }
        }
      }
    }
  }

  return { created, notifications };
}

/**
 * Reverse any PENDING/PAYABLE commissions associated with a refunded order.
 */
async function reverseCommissionsForOrder(conn, { order, reason = 'Order refunded', actor = { id: null, role: 'system' }, ipAddress = null }) {
  const [rows] = await conn.query(
    `SELECT * FROM commission_transactions
     WHERE order_id = ? AND status IN ('PENDING', 'PAYABLE')
     FOR UPDATE`,
    [order.id]
  );

  const notifications = [];
  let reversedCount = 0;

  for (const c of rows) {
    const amt = roundMoney(c.commission_amount);
    await conn.query(
      `UPDATE commission_transactions
       SET status = 'REVERSED', reversed_reason = ?, reversed_at = NOW()
       WHERE id = ?`,
      [String(reason).slice(0, 300), c.id]
    );

    if (c.recipient_type === 'AFFILIATE' && c.affiliate_id) {
      await conn.query(
        `UPDATE affiliate_wallets
         SET available_balance = GREATEST(0, available_balance - ?),
             total_reversed = total_reversed + ?
         WHERE affiliate_id = ?`,
        [amt, amt, c.affiliate_id]
      );
      await postJournalEntry(conn, {
        orderId: order.id,
        description: `Reverse Affiliate Commission (${order.order_number}): ${reason}`,
        referenceType: 'AFFILIATE_COMMISSION_REVERSAL',
        referenceId: `COMM-REV-${c.id}`,
        createdBy: actor?.id || null,
        lines: [
          { account: 'AFFILIATE_PAYABLE', type: 'DEBIT', amount: amt },
          { account: 'AFFILIATE_COMMISSION_EXPENSE', type: 'CREDIT', amount: amt },
        ],
      });
    } else {
      await conn.query(
        `UPDATE customer_referral_wallets
         SET available_balance = GREATEST(0, available_balance - ?),
             total_reversed = total_reversed + ?
         WHERE user_id = ?`,
        [amt, amt, c.recipient_user_id]
      );
      await postJournalEntry(conn, {
        orderId: order.id,
        description: `Reverse Customer Referral Commission (${order.order_number}): ${reason}`,
        referenceType: 'CUSTOMER_REFERRAL_REVERSAL',
        referenceId: `COMM-REV-${c.id}`,
        createdBy: actor?.id || null,
        lines: [
          { account: 'CUSTOMER_REFERRAL_PAYABLE', type: 'DEBIT', amount: amt },
          { account: 'CUSTOMER_REFERRAL_EXPENSE', type: 'CREDIT', amount: amt },
        ],
      });
    }

    await logAudit(
      {
        actorId: actor?.id || null,
        actorRole: actor?.role || 'system',
        action: 'COMMISSION_REVERSED',
        entityType: 'commission_transaction',
        entityId: c.id,
        transactionId: order.order_number,
        ipAddress,
        details: { order_id: order.id, recipient_type: c.recipient_type, amount: amt, reason },
      },
      conn
    );

    notifications.push({
      userId: c.recipient_user_id,
      category: 'COMMISSION',
      severity: 'warning',
      title: `Commission Reversed (-${amt} ETB)`,
      titleAm: `ኮሚሽን ተመልሷል (-${amt} ብር)`,
      message: `Commission for order ${order.order_number} was reversed because the order was refunded (${reason}).`,
      actionView: c.recipient_type === 'AFFILIATE' ? 'affiliate' : 'profile',
      entityType: 'commission_transaction',
      entityId: c.id,
    });
    reversedCount += 1;
  }

  return { reversedCount, notifications };
}

/**
 * Submit a commission withdrawal request (Affiliate or Customer Referrer).
 * Moves funds from available_balance -> reserved_for_payout atomically.
 */
async function requestCommissionPayout({
  recipientType,
  user,
  affiliate = null,
  amount,
  bankShortCode,
  accountNumber,
  accountName,
  telebirrPhone,
  ipAddress = null,
}) {
  const settings = await getReferralSettings();
  const reqAmt = roundMoney(amount);

  if (!Number.isFinite(reqAmt) || reqAmt <= 0) {
    const err = new Error('Withdrawal amount must be greater than zero.');
    err.statusCode = 400;
    throw err;
  }
  if (reqAmt < settings.min_withdrawal_amount) {
    const err = new Error(`Minimum withdrawal amount is ${settings.min_withdrawal_amount.toFixed(2)} ETB.`);
    err.statusCode = 400;
    throw err;
  }

  const finalBank = bankShortCode || affiliate?.bank_short_code || user.bank_short_code || null;
  const finalAcct = accountNumber || affiliate?.bank_account_number || user.bank_account_number || null;
  const finalName = accountName || affiliate?.bank_account_name || user.bank_account_name || user.full_name;
  const finalPhone = telebirrPhone || affiliate?.telebirr_phone || user.telebirr_phone || user.phone;

  if (!finalAcct && !finalPhone) {
    const err = new Error('Please provide a bank account number or telebirr phone number for payout.');
    err.statusCode = 400;
    throw err;
  }

  const payout = await withTransaction(async (conn) => {
    if (recipientType === 'AFFILIATE') {
      await conn.query('INSERT IGNORE INTO affiliate_wallets (affiliate_id) VALUES (?)', [affiliate.id]);
      const [[w]] = await conn.query('SELECT * FROM affiliate_wallets WHERE affiliate_id = ? FOR UPDATE', [affiliate.id]);
      if (Number(w.available_balance) < reqAmt) {
        const err = new Error(`Insufficient balance. Available: ${Number(w.available_balance).toFixed(2)} ETB.`);
        err.statusCode = 409;
        throw err;
      }
      await conn.query(
        `UPDATE affiliate_wallets
         SET available_balance = available_balance - ?, reserved_for_payout = reserved_for_payout + ?
         WHERE affiliate_id = ?`,
        [reqAmt, reqAmt, affiliate.id]
      );
    } else {
      await conn.query('INSERT IGNORE INTO customer_referral_wallets (user_id) VALUES (?)', [user.id]);
      const [[w]] = await conn.query('SELECT * FROM customer_referral_wallets WHERE user_id = ? FOR UPDATE', [user.id]);
      if (Number(w.available_balance) < reqAmt) {
        const err = new Error(`Insufficient balance. Available: ${Number(w.available_balance).toFixed(2)} ETB.`);
        err.statusCode = 409;
        throw err;
      }
      await conn.query(
        `UPDATE customer_referral_wallets
         SET available_balance = available_balance - ?, reserved_for_payout = reserved_for_payout + ?
         WHERE user_id = ?`,
        [reqAmt, reqAmt, user.id]
      );
    }

    const payoutNumber = `PAY-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
    const nonce = generateNonce('COMM-PAY');
    const [ins] = await conn.query(
      `INSERT INTO commission_payouts
       (payout_number, recipient_type, recipient_user_id, affiliate_id, amount,
        bank_short_code, account_number, account_name, telebirr_phone, payout_mode, status, gateway_nonce)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', ?)`,
      [
        payoutNumber, recipientType, user.id, affiliate?.id || null, reqAmt,
        finalBank, finalAcct, finalName, finalPhone, settings.payout_mode, nonce,
      ]
    );

    await logAudit(
      {
        actorId: user.id,
        actorRole: user.role,
        action: 'COMMISSION_PAYOUT_REQUESTED',
        entityType: 'commission_payout',
        entityId: ins.insertId,
        transactionId: nonce,
        ipAddress,
        details: { payout_number: payoutNumber, recipient_type: recipientType, amount: reqAmt, payout_mode: settings.payout_mode },
      },
      conn
    );

    const [[created]] = await conn.query('SELECT * FROM commission_payouts WHERE id = ?', [ins.insertId]);
    return created;
  });

  if (settings.payout_mode === 'AUTOMATIC') {
    try {
      return await processCommissionPayout({
        payoutId: payout.id,
        action: 'APPROVE_PAY',
        adminUser: { id: null, role: 'system' },
        adminNote: 'Auto-disbursed per centralized AUTOMATIC payout policy',
        ipAddress,
      });
    } catch (_) {
      return payout;
    }
  }

  await notifyRole('admin', {
    category: 'PAYOUT',
    severity: 'info',
    title: `Commission Withdrawal Request (${payout.payout_number})`,
    titleAm: `የኮሚሽን ክፍያ ጥያቄ (${payout.payout_number})`,
    message: `${user.full_name} (${recipientType}) requested ${reqAmt} ETB withdrawal.`,
    actionView: 'admin',
    actionTab: 'commission_payouts',
    entityType: 'commission_payout',
    entityId: payout.id,
  });

  return payout;
}

/**
 * Admin approves/pays or rejects a commission payout request.
 */
async function processCommissionPayout({ payoutId, action, adminUser, adminNote = '', ipAddress = null }) {
  const settings = await getRuntimeSettings();
  const [[payout]] = await pool.query(
    `SELECT cp.*, u.email AS user_email, u.phone AS user_phone
     FROM commission_payouts cp JOIN users u ON u.id = cp.recipient_user_id
     WHERE cp.id = ? LIMIT 1`,
    [payoutId]
  );
  if (!payout) {
    const err = new Error('Commission payout request not found.');
    err.statusCode = 404;
    throw err;
  }
  if (!['PENDING', 'FAILED'].includes(payout.status)) {
    const err = new Error(`Payout is already ${payout.status}.`);
    err.statusCode = 409;
    throw err;
  }

  const amt = roundMoney(payout.amount);

  if (action === 'REJECT') {
    const updated = await withTransaction(async (conn) => {
      await conn.query(
        `UPDATE commission_payouts SET status = 'REJECTED', admin_note = ?, processed_at = NOW(), processed_by = ? WHERE id = ?`,
        [adminNote || 'Rejected by Admin', adminUser?.id || null, payout.id]
      );
      if (payout.recipient_type === 'AFFILIATE' && payout.affiliate_id) {
        await conn.query(
          `UPDATE affiliate_wallets
           SET reserved_for_payout = GREATEST(0, reserved_for_payout - ?),
               available_balance = available_balance + ?
           WHERE affiliate_id = ?`,
          [amt, amt, payout.affiliate_id]
        );
      } else {
        await conn.query(
          `UPDATE customer_referral_wallets
           SET reserved_for_payout = GREATEST(0, reserved_for_payout - ?),
               available_balance = available_balance + ?
           WHERE user_id = ?`,
          [amt, amt, payout.recipient_user_id]
        );
      }
      await logAudit(
        {
          actorId: adminUser?.id || null,
          actorRole: adminUser?.role || 'admin',
          action: 'COMMISSION_PAYOUT_REJECTED',
          entityType: 'commission_payout',
          entityId: payout.id,
          transactionId: payout.gateway_nonce,
          ipAddress,
          details: { amount: amt, note: adminNote },
        },
        conn
      );
      const [[fresh]] = await conn.query('SELECT * FROM commission_payouts WHERE id = ?', [payout.id]);
      return fresh;
    });

    await sendNotification({
      userId: payout.recipient_user_id,
      category: 'PAYOUT',
      severity: 'warning',
      title: `Withdrawal Rejected (${payout.payout_number})`,
      message: `${amt} ETB was returned to your available balance. Note: ${adminNote || 'Rejected by Admin'}.`,
      actionView: payout.recipient_type === 'AFFILIATE' ? 'affiliate' : 'profile',
    });
    return updated;
  }

  if (action !== 'APPROVE_PAY') {
    const err = new Error('Invalid action. Must be APPROVE_PAY or REJECT.');
    err.statusCode = 400;
    throw err;
  }

  let gatewayStatus = 'PAID_MANUAL';
  let isSimulated = false;
  let payOk = true;
  let payNote = adminNote || 'Approved & settled';

  if (settings.simulatorEnabled) {
    gatewayStatus = 'DISBURSED_SIM';
    isSimulated = true;
    payNote = adminNote || 'Disbursed via Sandbox Simulator';
  } else if (settings.hasArifpayApiKey && payout.bank_short_code && payout.account_number) {
    try {
      const transfer = await arifpay.walletToBankTransfer({
        nonce: payout.gateway_nonce,
        amount: amt,
        phone: payout.telebirr_phone || payout.user_phone,
        email: payout.user_email,
        accountNumber: payout.account_number,
        shortCodes: payout.bank_short_code,
        description: `Commission Payout ${payout.payout_number}`,
        settingsOverride: settings,
      });
      payOk = transfer.ok;
      gatewayStatus = transfer.ok ? 'DISBURSED' : 'PAYOUT_FAILED';
      payNote = transfer.msg || payNote;
    } catch (err) {
      payOk = false;
      gatewayStatus = 'PAYOUT_FAILED';
      payNote = err.message;
    }
  }

  const updated = await withTransaction(async (conn) => {
    const nextStatus = payOk ? 'PAID' : 'FAILED';
    await conn.query(
      `UPDATE commission_payouts
       SET status = ?, gateway_status = ?, is_simulated = ?, admin_note = ?, processed_at = NOW(), processed_by = ?
       WHERE id = ?`,
      [nextStatus, gatewayStatus, isSimulated ? 1 : 0, String(payNote).slice(0, 300), adminUser?.id || null, payout.id]
    );

    if (payOk) {
      if (payout.recipient_type === 'AFFILIATE' && payout.affiliate_id) {
        await conn.query(
          `UPDATE affiliate_wallets
           SET reserved_for_payout = GREATEST(0, reserved_for_payout - ?),
               total_paid = total_paid + ?
           WHERE affiliate_id = ?`,
          [amt, amt, payout.affiliate_id]
        );
        await postJournalEntry(conn, {
          description: `Affiliate Commission Payout (${payout.payout_number})`,
          referenceType: isSimulated ? 'AFFILIATE_PAYOUT_SIM' : 'AFFILIATE_PAYOUT',
          referenceId: payout.gateway_nonce,
          createdBy: adminUser?.id || null,
          lines: [
            { account: 'AFFILIATE_PAYABLE', type: 'DEBIT', amount: amt },
            { account: 'ESCROW_CASH', type: 'CREDIT', amount: amt },
          ],
        });
      } else {
        await conn.query(
          `UPDATE customer_referral_wallets
           SET reserved_for_payout = GREATEST(0, reserved_for_payout - ?),
               total_paid = total_paid + ?
           WHERE user_id = ?`,
          [amt, amt, payout.recipient_user_id]
        );
        await postJournalEntry(conn, {
          description: `Customer Referral Payout (${payout.payout_number})`,
          referenceType: isSimulated ? 'CUSTOMER_REFERRAL_PAYOUT_SIM' : 'CUSTOMER_REFERRAL_PAYOUT',
          referenceId: payout.gateway_nonce,
          createdBy: adminUser?.id || null,
          lines: [
            { account: 'CUSTOMER_REFERRAL_PAYABLE', type: 'DEBIT', amount: amt },
            { account: 'ESCROW_CASH', type: 'CREDIT', amount: amt },
          ],
        });
      }
    }

    await logAudit(
      {
        actorId: adminUser?.id || null,
        actorRole: adminUser?.role || 'admin',
        action: payOk ? 'COMMISSION_PAYOUT_PAID' : 'COMMISSION_PAYOUT_FAILED',
        entityType: 'commission_payout',
        entityId: payout.id,
        transactionId: payout.gateway_nonce,
        ipAddress,
        details: { payout_number: payout.payout_number, amount: amt, gateway_status: gatewayStatus, is_simulated: isSimulated, note: payNote },
      },
      conn
    );

    const [[fresh]] = await conn.query('SELECT * FROM commission_payouts WHERE id = ?', [payout.id]);
    return fresh;
  });

  await sendNotification({
    userId: payout.recipient_user_id,
    category: 'PAYOUT',
    severity: payOk ? 'success' : 'urgent',
    title: payOk ? `Commission Paid (${payout.payout_number})` : `Commission Payout Failed (${payout.payout_number})`,
    titleAm: payOk ? `የኮሚሽን ክፍያ ተፈጽሟል (${payout.payout_number})` : `የኮሚሽን ክፍያ አልተሳካም (${payout.payout_number})`,
    message: payOk
      ? `${amt} ETB has been paid to your account (${isSimulated ? 'Simulated' : gatewayStatus}).`
      : `Payout failed: ${payNote}`,
    actionView: payout.recipient_type === 'AFFILIATE' ? 'affiliate' : 'profile',
  });

  return updated;
}

module.exports = {
  generateUniqueCode,
  getReferralSettings,
  updateReferralSettings,
  ensureUserReferralCode,
  buildReferralLinks,
  linkVendorToAffiliate,
  linkCustomerReferrer,
  accrueCommissionsForSettledOrder,
  reverseCommissionsForOrder,
  requestCommissionPayout,
  processCommissionPayout,
};
