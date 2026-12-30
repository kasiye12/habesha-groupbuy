const crypto = require('crypto');
const { pool, withTransaction } = require('../db/pool');
const { encryptSecret, decryptSecret, sha256, generateNumericOtp, generateNonce } = require('../config/crypto');
const { getRuntimeSettings } = require('./settingsService');
const { logAudit, postJournalEntry } = require('./auditService');
const { sendNotification, notifyRole } = require('./notificationService');
const { isValidCoord, inferCoordinates, normalizeZoneLabel, resolveDeliveryFee } = require('./geoService');
const { accrueCommissionsForSettledOrder, reverseCommissionsForOrder } = require('./referralService');
const arifpay = require('./arifpayClient');

function roundMoney(n) {
  return Math.round((Number(n) + Number.EPSILON) * 100) / 100;
}

/**
 * Release any expired LOCKED slot reservations for a group (called inside transaction with group row locked!).
 */
async function releaseExpiredLocksForGroup(conn, groupId) {
  const [expired] = await conn.query(
    `SELECT id, order_id FROM slot_reservations
     WHERE group_id = ? AND status = 'LOCKED' AND expires_at <= NOW()
     FOR UPDATE`,
    [groupId]
  );

  if (expired.length === 0) return 0;

  for (const r of expired) {
    await conn.query(`UPDATE slot_reservations SET status = 'EXPIRED' WHERE id = ?`, [r.id]);
    await conn.query(
      `UPDATE orders SET status = 'CANCELLED' WHERE id = ? AND status = 'PENDING_PAYMENT'`,
      [r.order_id]
    );
  }

  await conn.query(
    `UPDATE group_buys SET locked_count = GREATEST(0, locked_count - ?) WHERE id = ?`,
    [expired.length, groupId]
  );
  return expired.length;
}

/**
 * Atomically create (or join) a group and pessimistically lock 1 slot for `slot_lock_minutes`
 * using MySQL SELECT ... FOR UPDATE to prevent the last-slot race condition.
 */
async function reserveSlotAndCreateOrder({
  userId,
  productId,
  groupId = null,
  deliveryZone = 'addis_ababa',
  deliveryAddress = '',
  deliveryLat = null,
  deliveryLng = null,
  paymentMethod = 'TELEBIRR_USSD',
  creatorLat = null,
  creatorLng = null,
  creatorLocationName = '',
  ipAddress = null,
}) {
  const settings = await getRuntimeSettings();
  const zone = normalizeZoneLabel(deliveryZone, creatorLocationName || deliveryAddress);
  const effLat = isValidCoord(deliveryLat, deliveryLng) ? Number(deliveryLat) : (isValidCoord(creatorLat, creatorLng) ? Number(creatorLat) : null);
  const effLng = isValidCoord(deliveryLat, deliveryLng) ? Number(deliveryLng) : (isValidCoord(creatorLat, creatorLng) ? Number(creatorLng) : null);
  const deliveryFee = resolveDeliveryFee(zone, effLat, effLng, settings);

  const result = await withTransaction(async (conn) => {
    const [[product]] = await conn.query(
      `SELECT p.*, u.vendor_status FROM products p
       JOIN users u ON u.id = p.vendor_id
       WHERE p.id = ? FOR UPDATE`,
      [productId]
    );

    if (!product || !product.is_active || product.approval_status !== 'APPROVED') {
      const err = new Error('Product is not available for purchase.');
      err.statusCode = 404;
      throw err;
    }
    if (product.vendor_status === 'suspended') {
      const err = new Error('This vendor is currently suspended.');
      err.statusCode = 403;
      throw err;
    }
    if (Number(product.vendor_id) === Number(userId)) {
      const err = new Error('Vendors cannot purchase their own products.');
      err.statusCode = 403;
      err.code = 'CANNOT_BUY_OWN_PRODUCT';
      throw err;
    }
    if (product.stock_qty < 1) {
      const err = new Error('Product is out of stock.');
      err.statusCode = 409;
      throw err;
    }

    let group;
    if (groupId) {
      const [gRows] = await conn.query('SELECT * FROM group_buys WHERE id = ? FOR UPDATE', [groupId]);
      group = gRows[0];
      if (!group || Number(group.product_id) !== Number(product.id)) {
        const err = new Error('Group buy not found for this product.');
        err.statusCode = 404;
        throw err;
      }

      // Clean expired locks BEFORE checking duplicate membership or capacity
      await releaseExpiredLocksForGroup(conn, group.id);
      const [[refreshed]] = await conn.query('SELECT * FROM group_buys WHERE id = ? FOR UPDATE', [group.id]);
      group = refreshed;

      if (group.status !== 'OPEN' || new Date(group.expires_at).getTime() <= Date.now()) {
        const err = new Error('This group buy is no longer open.');
        err.statusCode = 409;
        throw err;
      }

      // Prevent the same customer from rejoining the same group (paid or active pending slot)
      const [existingOrders] = await conn.query(
        `SELECT id, order_number, status FROM orders
         WHERE group_id = ? AND buyer_id = ?
           AND status NOT IN ('CANCELLED', 'REFUNDED')
         LIMIT 1 FOR UPDATE`,
        [group.id, userId]
      );
      if (existingOrders.length > 0) {
        const ex = existingOrders[0];
        const isPending = ex.status === 'PENDING_PAYMENT';
        const err = new Error(
          isPending
            ? `You already have a pending reservation (${ex.order_number}) in this group. Complete or verify it in My Orders instead of rejoining.`
            : `You have already joined this group (Order ${ex.order_number}). Each customer can only hold one slot per group.`
        );
        err.statusCode = 409;
        err.code = isPending ? 'ALREADY_IN_GROUP_PENDING' : 'ALREADY_IN_GROUP';
        err.existingOrderId = ex.id;
        throw err;
      }

      const [existingRes] = await conn.query(
        `SELECT id, order_id, status FROM slot_reservations
         WHERE group_id = ? AND user_id = ? AND status IN ('LOCKED', 'PAID')
         LIMIT 1 FOR UPDATE`,
        [group.id, userId]
      );
      if (existingRes.length > 0) {
        const err = new Error('You already hold a slot in this group and cannot rejoin it.');
        err.statusCode = 409;
        err.code = 'ALREADY_IN_GROUP';
        err.existingOrderId = existingRes[0].order_id;
        throw err;
      }

      const occupied = Number(group.paid_count) + Number(group.locked_count);
      if (occupied >= Number(group.target_size)) {
        const err = new Error('All slots in this group are currently paid or temporarily reserved. Please try another group or start a new one.');
        err.statusCode = 409;
        err.code = 'GROUP_SLOT_FULL';
        throw err;
      }
    } else {
      // Create a new group with creator's location & coordinates for proximity matching
      const code = `GRP-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
      const inferred = inferCoordinates(creatorLocationName || deliveryAddress, zone);
      const finalLat = isValidCoord(creatorLat, creatorLng) ? Number(creatorLat) : inferred.lat;
      const finalLng = isValidCoord(creatorLat, creatorLng) ? Number(creatorLng) : inferred.lng;
      const finalLocName = String(creatorLocationName || deliveryAddress || inferred.name).trim().slice(0, 200);
      const [ins] = await conn.query(
        `INSERT INTO group_buys
         (code, product_id, creator_id, target_size, paid_count, locked_count, status,
          location_name, location_zone, latitude, longitude, expires_at)
         VALUES (?, ?, ?, ?, 0, 0, 'OPEN', ?, ?, ?, ?, DATE_ADD(NOW(), INTERVAL ? HOUR))`,
        [code, product.id, userId, product.target_group_size, finalLocName, zone, finalLat, finalLng, Number(product.group_duration_hours)]
      );
      const [[created]] = await conn.query('SELECT * FROM group_buys WHERE id = ? FOR UPDATE', [ins.insertId]);
      group = created;
    }

    // Reserve slot + create order
    const itemsSubtotal = roundMoney(product.group_price);
    const commissionRate = product.commission_percent_override !== null
      ? Number(product.commission_percent_override)
      : settings.commissionPercent;
    const commissionAmount = roundMoney((itemsSubtotal * commissionRate) / 100);
    const vendorPayoutAmount = roundMoney(itemsSubtotal - commissionAmount);
    const totalAmount = roundMoney(itemsSubtotal + deliveryFee);

    const orderNumber = `ORD-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
    const nonce = generateNonce('HGB');
    const lockExpiresAt = new Date(Date.now() + settings.slotLockMinutes * 60 * 1000);

    const [orderIns] = await conn.query(
      `INSERT INTO orders
       (order_number, group_id, product_id, buyer_id, vendor_id, quantity, unit_price,
        items_subtotal, delivery_zone, delivery_fee, delivery_lat, delivery_lng, commission_rate, commission_amount,
        vendor_payout_amount, total_amount, delivery_address, status, arifpay_nonce,
        arifpay_payment_method, arifpay_status)
       VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING_PAYMENT', ?, ?, 'PENDING')`,
      [
        orderNumber, group.id, product.id, userId, product.vendor_id,
        product.group_price, itemsSubtotal, zone, deliveryFee, effLat, effLng, commissionRate,
        commissionAmount, vendorPayoutAmount, totalAmount, deliveryAddress || null,
        nonce, paymentMethod,
      ]
    );

    await conn.query(
      `INSERT INTO slot_reservations (group_id, user_id, order_id, nonce, status, expires_at)
       VALUES (?, ?, ?, ?, 'LOCKED', DATE_ADD(NOW(), INTERVAL ? MINUTE))`,
      [group.id, userId, orderIns.insertId, nonce, settings.slotLockMinutes]
    );

    await conn.query(
      `UPDATE group_buys SET locked_count = locked_count + 1 WHERE id = ?`,
      [group.id]
    );

    await logAudit(
      {
        actorId: userId,
        actorRole: 'customer',
        action: 'SLOT_RESERVED',
        entityType: 'order',
        entityId: orderIns.insertId,
        transactionId: nonce,
        ipAddress,
        details: {
          group_id: group.id,
          group_code: group.code,
          total_amount: totalAmount,
          payment_method: paymentMethod,
          lock_expires_at: lockExpiresAt.toISOString(),
        },
      },
      conn
    );

    const [[order]] = await conn.query('SELECT * FROM orders WHERE id = ?', [orderIns.insertId]);
    return { order, product, group, lockExpiresAt };
  });

  return result;
}

/**
 * Transition an order into ESCROW_HELD after verified payment (webhook or verify API).
 * Strictly idempotent. Automatically fills the group & generates Delivery OTPs when paid_count == target_size!
 */
async function markOrderPaidIntoEscrow({
  nonce = null,
  sessionId = null,
  transactionId = null,
  paymentMethod = null,
  source = 'ARIFPAY',
  isSimulated = false,
  rawPayload = {},
  ipAddress = null,
}) {
  const notificationsToSend = [];

  const outcome = await withTransaction(async (conn) => {
    let orderRows;
    if (nonce) {
      [orderRows] = await conn.query('SELECT * FROM orders WHERE arifpay_nonce = ? FOR UPDATE', [nonce]);
    } else if (sessionId) {
      [orderRows] = await conn.query('SELECT * FROM orders WHERE arifpay_session_id = ? FOR UPDATE', [sessionId]);
    } else {
      throw new Error('nonce or sessionId is required to confirm payment');
    }

    if (orderRows.length === 0) {
      return { found: false, alreadyProcessed: false };
    }

    const order = orderRows[0];
    if (order.status !== 'PENDING_PAYMENT' && order.status !== 'CANCELLED') {
      return { found: true, alreadyProcessed: true, order };
    }

    // Lock group and product
    const [[group]] = await conn.query('SELECT * FROM group_buys WHERE id = ? FOR UPDATE', [order.group_id]);
    const [[product]] = await conn.query('SELECT * FROM products WHERE id = ? FOR UPDATE', [order.product_id]);

    // Check reservation
    const [resRows] = await conn.query(
      'SELECT * FROM slot_reservations WHERE order_id = ? FOR UPDATE',
      [order.id]
    );
    const reservation = resRows[0];
    const wasLocked = reservation && reservation.status === 'LOCKED';

    // Handle edge case where group already filled/expired before late webhook
    if (group.status !== 'OPEN' || Number(group.paid_count) >= Number(group.target_size)) {
      await conn.query(
        `UPDATE orders SET status = 'REFUND_PENDING', arifpay_transaction_id = ?, arifpay_status = 'LATE_SUCCESS_REFUND',
         payment_simulated = ?, paid_at = NOW() WHERE id = ?`,
        [transactionId || order.arifpay_transaction_id, isSimulated ? 1 : 0, order.id]
      );
      if (wasLocked) {
        await conn.query(`UPDATE slot_reservations SET status = 'RELEASED' WHERE id = ?`, [reservation.id]);
        await conn.query(`UPDATE group_buys SET locked_count = GREATEST(0, locked_count - 1) WHERE id = ?`, [group.id]);
      }
      await postJournalEntry(conn, {
        orderId: order.id,
        description: `Late payment received after group closed — pending refund (${order.order_number})`,
        referenceType: 'LATE_PAYMENT_ESCROW',
        referenceId: transactionId || order.arifpay_nonce,
        lines: [
          { account: 'ESCROW_CASH', type: 'DEBIT', amount: order.total_amount },
          { account: 'ESCROW_LIABILITY', type: 'CREDIT', amount: order.total_amount },
        ],
      });
      return { found: true, latePayment: true, orderId: order.id };
    }

    // Mark order as ESCROW_HELD
    await conn.query(
      `UPDATE orders SET
        status = 'ESCROW_HELD',
        arifpay_session_id = COALESCE(?, arifpay_session_id),
        arifpay_transaction_id = COALESCE(?, arifpay_transaction_id),
        arifpay_payment_method = COALESCE(?, arifpay_payment_method),
        arifpay_status = 'SUCCESS',
        payment_simulated = ?,
        paid_at = NOW()
       WHERE id = ?`,
      [sessionId, transactionId, paymentMethod, isSimulated ? 1 : 0, order.id]
    );

    if (reservation) {
      await conn.query(`UPDATE slot_reservations SET status = 'PAID' WHERE id = ?`, [reservation.id]);
    }

    await conn.query(
      `UPDATE group_buys SET
        paid_count = paid_count + 1,
        locked_count = GREATEST(0, locked_count - ?)
       WHERE id = ?`,
      [wasLocked ? 1 : 0, group.id]
    );

    await conn.query(
      `UPDATE products SET stock_qty = GREATEST(0, stock_qty - ?) WHERE id = ?`,
      [order.quantity, order.product_id]
    );

    // Record payment transaction
    await conn.query(
      `INSERT INTO payment_transactions
       (order_id, direction, gateway, nonce, session_id, transaction_id, payment_method, amount, status, is_simulated, raw_response_json, verified_at)
       VALUES (?, 'INBOUND', ?, ?, ?, ?, ?, ?, 'SUCCESS', ?, ?, NOW())`,
      [
        order.id,
        isSimulated ? 'SIMULATOR' : 'ARIFPAY',
        order.arifpay_nonce,
        sessionId || order.arifpay_session_id,
        transactionId || null,
        paymentMethod || order.arifpay_payment_method,
        order.total_amount,
        isSimulated ? 1 : 0,
        JSON.stringify(rawPayload),
      ]
    );

    // Double-entry ledger: Funds enter Platform Escrow (NOT vendor!)
    await postJournalEntry(conn, {
      orderId: order.id,
      description: `Escrow Hold for ${order.order_number} (${source}${isSimulated ? ' SIMULATED' : ''})`,
      referenceType: 'ESCROW_HOLD',
      referenceId: transactionId || sessionId || order.arifpay_nonce,
      lines: [
        { account: 'ESCROW_CASH', type: 'DEBIT', amount: order.total_amount },
        { account: 'ESCROW_LIABILITY', type: 'CREDIT', amount: order.total_amount },
      ],
    });

    await logAudit(
      {
        actorId: order.buyer_id,
        actorRole: 'system',
        action: 'PAYMENT_ESCROW_HELD',
        entityType: 'order',
        entityId: order.id,
        transactionId: transactionId || order.arifpay_nonce,
        ipAddress,
        details: {
          order_number: order.order_number,
          group_id: group.id,
          amount: order.total_amount,
          source,
          is_simulated: isSimulated,
        },
      },
      conn
    );

    notificationsToSend.push({
      userId: order.buyer_id,
      category: 'PAYMENT',
      severity: 'success',
      title: 'Payment Held in Escrow',
      titleAm: 'ክፍያዎ በኤስክሮው ተይዟል',
      message: `Order ${order.order_number}: ${order.total_amount} ETB safely held in escrow for "${product.title_en}".`,
      messageAm: `ትዕዛዝ ${order.order_number}: ${order.total_amount} ብር ለ"${product.title_am}" በኤስክሮው በደህንነት ተይዟል።`,
      actionView: 'orders',
      entityType: 'order',
      entityId: order.id,
      meta: { orderId: order.id, groupId: group.id },
    });

    // Check if group is now FILLED!
    const [[updatedGroup]] = await conn.query('SELECT * FROM group_buys WHERE id = ? FOR UPDATE', [group.id]);
    let groupFilled = false;
    if (Number(updatedGroup.paid_count) >= Number(updatedGroup.target_size)) {
      groupFilled = true;
      await conn.query(
        `UPDATE group_buys SET status = 'FILLED', filled_at = NOW(), resolved_at = NOW() WHERE id = ?`,
        [group.id]
      );

      // Confirm all ESCROW_HELD orders in this group and generate unique 6-digit Delivery OTPs
      const [groupOrders] = await conn.query(
        `SELECT * FROM orders WHERE group_id = ? AND status = 'ESCROW_HELD' FOR UPDATE`,
        [group.id]
      );

      for (const go of groupOrders) {
        const otp = generateNumericOtp(6);
        await conn.query(
          `UPDATE orders SET
            status = 'CONFIRMED_FOR_DISPATCH',
            otp_code_hash = ?,
            otp_display_enc = ?,
            otp_attempts = 0,
            otp_locked = 0,
            confirmed_at = NOW()
           WHERE id = ?`,
          [sha256(otp), encryptSecret(otp), go.id]
        );
        await logAudit(
          {
            actorRole: 'system',
            action: 'GROUP_FILLED_ORDER_CONFIRMED',
            entityType: 'order',
            entityId: go.id,
            transactionId: go.arifpay_transaction_id || go.arifpay_nonce,
            details: { group_id: group.id, group_code: group.code },
          },
          conn
        );
        notificationsToSend.push({
          userId: go.buyer_id,
          category: 'GROUP',
          severity: 'success',
          title: 'Group Filled! Delivery OTP Ready',
          titleAm: 'ቡድኑ ተሞልቷል! Delivery OTP ዝግጁ ነው',
          message: `Group ${group.code} is complete! Order ${go.order_number} is confirmed for dispatch. View your unique 6-digit Delivery OTP in My Orders.`,
          messageAm: `ቡድን ${group.code} ተሞልቷል! ትዕዛዝ ${go.order_number} ለማድረስ ተረጋግጧል። የ 6 አሃዝ OTP ኮድዎን በትዕዛዞቼ ውስጥ ይመልከቱ።`,
          actionView: 'orders',
          entityType: 'order',
          entityId: go.id,
          meta: { orderId: go.id, groupId: group.id },
        });
      }

      notificationsToSend.push({
        userId: product.vendor_id,
        category: 'ORDER',
        severity: 'success',
        title: `Group Filled — Ready to Dispatch (${group.code})`,
        titleAm: `ቡድን ተሞልቷል — ለማድረስ ዝግጁ (${group.code})`,
        message: `${groupOrders.length} paid orders for "${product.title_en}" are confirmed for dispatch.`,
        messageAm: `${groupOrders.length} የተከፈለባቸው ትዕዛዞች (${product.title_am}) ለማድረስ ዝግጁ ናቸው።`,
        actionView: 'vendor',
        entityType: 'group_buy',
        entityId: group.id,
        meta: { groupId: group.id },
      });
      notificationsToSend.push({
        roleBroadcast: 'rider',
        category: 'DELIVERY',
        severity: 'info',
        title: `New Dispatch Batch Ready (${group.code})`,
        titleAm: `አዲስ የሚደርሱ ትዕዛዞች ዝግጁ ናቸው (${group.code})`,
        message: `${groupOrders.length} order(s) for "${product.title_en}" are ready for pickup.`,
        actionView: 'admin',
        actionTab: 'logistics',
        entityType: 'group_buy',
        entityId: group.id,
      });
      notificationsToSend.push({
        roleBroadcast: 'admin',
        category: 'GROUP',
        severity: 'success',
        title: `Group Filled: ${group.code}`,
        message: `${groupOrders.length} orders for "${product.title_en}" moved to CONFIRMED_FOR_DISPATCH.`,
        actionView: 'admin',
        actionTab: 'logistics',
        entityType: 'group_buy',
        entityId: group.id,
      });
    } else if (Number(updatedGroup.target_size) - Number(updatedGroup.paid_count) === 1) {
      // Notify ALL paid buyers in this group (plus creator), not only the creator!
      const [paidBuyers] = await conn.query(
        `SELECT DISTINCT buyer_id FROM orders WHERE group_id = ? AND status = 'ESCROW_HELD'`,
        [group.id]
      );
      const notifyIds = [...new Set([group.creator_id, ...paidBuyers.map((b) => b.buyer_id)].filter(Boolean))];
      for (const uid of notifyIds) {
        notificationsToSend.push({
          userId: uid,
          category: 'GROUP',
          severity: 'warning',
          title: 'Only 1 slot left!',
          titleAm: '1 ቦታ ብቻ ቀረ!',
          message: `Group ${group.code} for "${product.title_en}" needs 1 more buyer to unlock wholesale price! Share now.`,
          messageAm: `ቡድን ${group.code} (${product.title_am}) 1 ገዢ ብቻ ይፈልጋል! አሁን ያጋሩ።`,
          actionView: 'groups',
          entityType: 'group_buy',
          entityId: group.id,
          meta: { groupId: group.id },
        });
      }
    }

    const [[finalOrder]] = await conn.query('SELECT * FROM orders WHERE id = ?', [order.id]);
    return { found: true, alreadyProcessed: false, groupFilled, order: finalOrder };
  });

  // Fire notifications outside the DB lock
  for (const n of notificationsToSend) {
    if (n.roleBroadcast) {
      const { roleBroadcast, ...rest } = n;
      await notifyRole(roleBroadcast, rest);
    } else {
      await sendNotification(n);
    }
  }
  return outcome;
}

/**
 * Verify buyer's Delivery OTP (rate-limited: max_otp_attempts) and execute Auto-Split escrow release!
 */
async function verifyDeliveryOtpAndSettle({ orderId, otp, actor, ipAddress = null, forceOverride = false }) {
  const settings = await getRuntimeSettings();
  const cleanOtp = String(otp || '').trim();

  const txResult = await withTransaction(async (conn) => {
    const [[order]] = await conn.query('SELECT * FROM orders WHERE id = ? FOR UPDATE', [orderId]);
    if (!order) {
      const err = new Error('Order not found.');
      err.statusCode = 404;
      throw err;
    }

    if (order.status === 'SETTLED') {
      const err = new Error('Order is already settled.');
      err.statusCode = 409;
      throw err;
    }
    if (order.status === 'DISPUTED' && !forceOverride) {
      const err = new Error('Escrow is frozen because of an open dispute. Resolve dispute in Admin Panel first.');
      err.statusCode = 409;
      throw err;
    }
    if (!['CONFIRMED_FOR_DISPATCH', 'PICKED_UP', 'OUT_FOR_DELIVERY', 'FAILED_ATTEMPT', 'RETURN_HOLD', 'DISPUTED'].includes(order.status)) {
      const err = new Error(`Order status "${order.status}" cannot be settled with OTP.`);
      err.statusCode = 409;
      throw err;
    }

    if (!forceOverride) {
      if (order.otp_locked) {
        const err = new Error('OTP locked due to too many failed attempts. Admin override required.');
        err.statusCode = 423;
        throw err;
      }
      if (!order.otp_code_hash || !cleanOtp) {
        const err = new Error('Please enter the 6-digit Delivery Confirmation OTP.');
        err.statusCode = 400;
        throw err;
      }

      if (sha256(cleanOtp) !== order.otp_code_hash) {
        const nextAttempts = Number(order.otp_attempts) + 1;
        const locked = nextAttempts >= settings.maxOtpAttempts ? 1 : 0;
        await conn.query(
          `UPDATE orders SET otp_attempts = ?, otp_locked = ? WHERE id = ?`,
          [nextAttempts, locked, order.id]
        );
        await logAudit(
          {
            actorId: actor.id,
            actorRole: actor.role,
            action: locked ? 'DELIVERY_OTP_LOCKED' : 'DELIVERY_OTP_FAILED',
            entityType: 'order',
            entityId: order.id,
            ipAddress,
            details: { attempts: nextAttempts, max_attempts: settings.maxOtpAttempts },
          },
          conn
        );
        const remaining = Math.max(0, settings.maxOtpAttempts - nextAttempts);
        const err = new Error(
          locked
            ? `OTP locked after ${nextAttempts} failed attempts. Contact Admin to unlock or resolve.`
            : `Invalid OTP. ${remaining} attempt(s) remaining.`
        );
        err.statusCode = locked ? 423 : 400;
        // Return instead of throwing so the transaction COMMITS otp_attempts, otp_locked, and the audit log.
        return { otpError: err };
      }
    }

    // Fetch vendor payout info
    const [[vendor]] = await conn.query('SELECT * FROM users WHERE id = ?', [order.vendor_id]);
    const payoutNonce = generateNonce('PAYOUT');

    // Compute exact balanced split
    const total = roundMoney(order.total_amount);
    const commission = roundMoney(order.commission_amount);
    const delivery = roundMoney(order.delivery_fee);
    const vendorNet = roundMoney(total - commission - delivery);

    await conn.query(
      `UPDATE orders SET
        status = 'SETTLED',
        otp_verified_at = NOW(),
        settled_at = NOW(),
        dispute_status = IF(dispute_status = 'OPEN', 'RESOLVED_RELEASE', dispute_status)
       WHERE id = ?`,
      [order.id]
    );

    // Double-entry Auto-Split: Release Escrow Liability into Platform Commission + Delivery + Vendor Payable
    await postJournalEntry(conn, {
      orderId: order.id,
      description: `Escrow Auto-Split Settlement for ${order.order_number}${forceOverride ? ' (Admin Override)' : ''}`,
      referenceType: 'AUTO_SPLIT_SETTLEMENT',
      referenceId: payoutNonce,
      createdBy: actor.id,
      lines: [
        { account: 'ESCROW_LIABILITY', type: 'DEBIT', amount: total },
        { account: 'PLATFORM_REVENUE', type: 'CREDIT', amount: commission },
        { account: 'DELIVERY_FEE_REVENUE', type: 'CREDIT', amount: delivery },
        { account: 'VENDOR_PAYABLE', type: 'CREDIT', amount: vendorNet },
      ],
    });

    await conn.query(
      `INSERT INTO vendor_payouts
       (order_id, vendor_id, gross_amount, commission_amount, net_amount, bank_short_code, account_number, arifpay_nonce, arifpay_status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'QUEUED')`,
      [
        order.id, vendor.id, order.items_subtotal, commission, vendorNet,
        vendor.bank_short_code || null, vendor.bank_account_number || null, payoutNonce,
      ]
    );

    await logAudit(
      {
        actorId: actor.id,
        actorRole: actor.role,
        action: forceOverride ? 'ADMIN_OVERRIDE_SETTLE' : 'DELIVERY_OTP_VERIFIED_SETTLED',
        entityType: 'order',
        entityId: order.id,
        transactionId: payoutNonce,
        ipAddress,
        details: {
          order_number: order.order_number,
          commission,
          delivery_fee: delivery,
          vendor_payout: vendorNet,
        },
      },
      conn
    );

    // Automatically calculate & accrue Affiliate + Customer Referral commissions on OTP settlement
    const commResult = await accrueCommissionsForSettledOrder(conn, { order, actor, ipAddress });

    return { order, vendor, payoutNonce, vendorNet, commission, delivery, commissions: commResult };
  });

  if (txResult.otpError) {
    if (txResult.otpError.statusCode === 423) {
      await notifyRole('admin', {
        category: 'DELIVERY',
        severity: 'urgent',
        title: `OTP LOCKED on Order #${orderId}`,
        titleAm: `የትዕዛዝ #${orderId} OTP ተቆልፏል`,
        message: `Delivery OTP locked after max failed attempts by ${actor.role}. Manual unlock or review required.`,
        actionView: 'admin',
        actionTab: 'logistics',
        entityType: 'order',
        entityId: orderId,
      });
    }
    throw txResult.otpError;
  }

  // Execute outbound payout via ArifPay Wallet-to-Bank API (outside lock!)
  let payoutStatus = 'QUEUED';
  let payoutMessage = 'Vendor payout queued (configure ArifPay API key & vendor bank details for live disbursement).';
  let isSimulated = false;

  const { order, vendor, payoutNonce, vendorNet } = txResult;

  if (settings.hasArifpayApiKey && vendor.bank_short_code && vendor.bank_account_number && !settings.simulatorEnabled) {
    try {
      const transferRes = await arifpay.walletToBankTransfer({
        nonce: payoutNonce,
        amount: vendorNet,
        phone: vendor.telebirr_phone || vendor.phone,
        email: vendor.email,
        accountNumber: vendor.bank_account_number,
        shortCodes: vendor.bank_short_code,
        description: `Group-Buy Payout ${order.order_number}`,
        settingsOverride: settings,
      });
      payoutStatus = transferRes.ok ? 'DISBURSED' : 'PAYOUT_FAILED';
      payoutMessage = transferRes.msg || (transferRes.ok ? 'Disbursed via ArifPay' : 'ArifPay transfer failed');

      await pool.query(
        `INSERT INTO payment_transactions
         (order_id, direction, gateway, nonce, payment_method, amount, status, is_simulated, raw_request_json, raw_response_json, error_message, verified_at)
         VALUES (?, 'OUTBOUND_PAYOUT', 'ARIFPAY', ?, ?, ?, ?, 0, ?, ?, ?, NOW())`,
        [
          order.id, payoutNonce, vendor.bank_short_code, vendorNet, payoutStatus,
          JSON.stringify(transferRes.requestBody), JSON.stringify(transferRes.envelope),
          transferRes.ok ? null : payoutMessage,
        ]
      );
      if (transferRes.ok) {
        await withTransaction(async (conn) => {
          await postJournalEntry(conn, {
            orderId: order.id,
            description: `Vendor bank payout disbursed via ArifPay (${order.order_number})`,
            referenceType: 'VENDOR_DISBURSEMENT',
            referenceId: payoutNonce,
            createdBy: actor.id,
            lines: [
              { account: 'VENDOR_PAYABLE', type: 'DEBIT', amount: vendorNet },
              { account: 'ESCROW_CASH', type: 'CREDIT', amount: vendorNet },
            ],
          });
        });
      }
    } catch (err) {
      payoutStatus = 'PAYOUT_FAILED';
      payoutMessage = err.message;
    }
  } else if (settings.simulatorEnabled) {
    payoutStatus = 'DISBURSED';
    isSimulated = true;
    payoutMessage = 'Auto-split vendor payout completed in Simulator mode.';
    await withTransaction(async (conn) => {
      await postJournalEntry(conn, {
        orderId: order.id,
        description: `Vendor payout simulated (${order.order_number})`,
        referenceType: 'VENDOR_DISBURSEMENT_SIM',
        referenceId: payoutNonce,
        createdBy: actor.id,
        lines: [
          { account: 'VENDOR_PAYABLE', type: 'DEBIT', amount: vendorNet },
          { account: 'ESCROW_CASH', type: 'CREDIT', amount: vendorNet },
        ],
      });
      await conn.query(
        `INSERT INTO payment_transactions
         (order_id, direction, gateway, nonce, payment_method, amount, status, is_simulated, raw_response_json, verified_at)
         VALUES (?, 'OUTBOUND_PAYOUT', 'SIMULATOR', ?, ?, ?, 'DISBURSED', 1, ?, NOW())`,
        [order.id, payoutNonce, vendor.bank_short_code || 'TELEBIRR', vendorNet, JSON.stringify({ simulated: true })]
      );
    });
  }

  await pool.query(
    `UPDATE vendor_payouts SET arifpay_status = ?, is_simulated = ?, error_message = ?, settled_at = IF(? = 'DISBURSED', NOW(), NULL)
     WHERE order_id = ?`,
    [payoutStatus, isSimulated ? 1 : 0, payoutStatus === 'PAYOUT_FAILED' ? payoutMessage : null, payoutStatus, order.id]
  );

  await sendNotification({
    userId: vendor.id,
    category: 'PAYOUT',
    severity: payoutStatus === 'PAYOUT_FAILED' ? 'urgent' : 'success',
    title: 'Escrow Released — Payout Update',
    titleAm: 'ክፍያ ተለቋል',
    message: `Order ${order.order_number} delivered! Net payout ${vendorNet} ETB (Commission: ${txResult.commission} ETB). Status: ${payoutStatus}.`,
    messageAm: `ትዕዛዝ ${order.order_number} ደርሷል! የተጣራ ክፍያ ${vendorNet} ብር (ኮሚሽን: ${txResult.commission} ብር)። ሁኔታ: ${payoutStatus}።`,
    actionView: 'vendor',
    entityType: 'order',
    entityId: order.id,
    meta: { orderId: order.id, payoutStatus },
  });
  await sendNotification({
    userId: order.buyer_id,
    category: 'ORDER',
    severity: 'success',
    title: 'Delivery Confirmed',
    titleAm: 'ትዕዛዝዎ ደርሷል',
    message: `Thank you! Order ${order.order_number} delivery OTP confirmed and completed.`,
    messageAm: `እናመሰግናለን! ትዕዛዝ ${order.order_number} በOTP ተረጋግጦ ተጠናቋል።`,
    actionView: 'orders',
    entityType: 'order',
    entityId: order.id,
    meta: { orderId: order.id },
  });
  if (payoutStatus === 'PAYOUT_FAILED') {
    await notifyRole('admin', {
      category: 'PAYOUT',
      severity: 'urgent',
      title: `Vendor Payout FAILED (${order.order_number})`,
      message: `${vendorNet} ETB payout failed: ${payoutMessage}`,
      actionView: 'admin',
      actionTab: 'reconciliation',
      entityType: 'order',
      entityId: order.id,
    });
  }

  // Send referral / affiliate commission notifications outside DB lock
  for (const cn of txResult.commissions?.notifications || []) {
    try { await sendNotification(cn); } catch (_) {}
  }

  return {
    order_id: order.id,
    order_number: order.order_number,
    status: 'SETTLED',
    commission_amount: txResult.commission,
    delivery_fee: txResult.delivery,
    vendor_payout_amount: vendorNet,
    payout_status: payoutStatus,
    payout_simulated: isSimulated,
    payout_message: payoutMessage,
    commissions_created: txResult.commissions?.created || [],
  };
}

/**
 * Refund a single escrow order (auto-refund on group expiry, late payment, or admin dispute resolution).
 */
async function refundOrder({ orderId, reason = 'Group expired unfilled', actor = { id: null, role: 'system' }, ipAddress = null }) {
  const settings = await getRuntimeSettings();
  const refundNonce = generateNonce('RFND');

  const [[order]] = await pool.query(
    `SELECT o.*, u.phone AS buyer_phone, u.email AS buyer_email, u.bank_short_code AS buyer_bank, u.bank_account_number AS buyer_acct
     FROM orders o JOIN users u ON u.id = o.buyer_id WHERE o.id = ?`,
    [orderId]
  );
  if (!order) {
    const err = new Error('Order not found.');
    err.statusCode = 404;
    throw err;
  }
  if (order.status === 'REFUNDED') {
    return { alreadyRefunded: true, orderId: order.id, status: 'REFUNDED' };
  }
  if (!['ESCROW_HELD', 'CONFIRMED_FOR_DISPATCH', 'REFUND_PENDING', 'REFUND_FAILED', 'DISPUTED', 'RETURN_HOLD'].includes(order.status)) {
    const err = new Error(`Order status "${order.status}" cannot be refunded.`);
    err.statusCode = 409;
    throw err;
  }

  let refundOk = false;
  let isSimulated = false;
  let gatewayMsg = '';
  let rawResp = {};

  if (settings.simulatorEnabled || order.payment_simulated) {
    refundOk = true;
    isSimulated = true;
    gatewayMsg = 'Refund executed in Simulator mode.';
    rawResp = { simulated: true, reason, nonce: refundNonce };
  } else if (settings.hasArifpayApiKey && order.buyer_bank && order.buyer_acct) {
    try {
      const res = await arifpay.walletToBankTransfer({
        nonce: refundNonce,
        amount: order.total_amount,
        phone: order.buyer_phone,
        email: order.buyer_email,
        accountNumber: order.buyer_acct,
        shortCodes: order.buyer_bank,
        description: `Refund ${order.order_number}: ${reason}`,
        settingsOverride: settings,
      });
      refundOk = res.ok;
      gatewayMsg = res.msg;
      rawResp = res.envelope;
    } catch (err) {
      refundOk = false;
      gatewayMsg = err.message;
      rawResp = { error: err.message };
    }
  } else {
    refundOk = false;
    gatewayMsg = settings.hasArifpayApiKey
      ? 'Buyer bank/wallet refund account missing — queued for manual ArifPay refund retry.'
      : 'ArifPay API key not configured — queued for manual refund retry once configured.';
    rawResp = { pending: true, reason: gatewayMsg };
  }

  let reversalNotifications = [];
  await withTransaction(async (conn) => {
    const nextStatus = refundOk ? 'REFUNDED' : 'REFUND_FAILED';
    await conn.query(
      `UPDATE orders SET
        status = ?,
        arifpay_status = ?,
        dispute_status = IF(dispute_status = 'OPEN', 'RESOLVED_REFUND', dispute_status),
        dispute_resolution = IF(dispute_status = 'OPEN', ?, dispute_resolution),
        otp_code_hash = IF(? = 'REFUNDED', NULL, otp_code_hash),
        otp_display_enc = IF(? = 'REFUNDED', NULL, otp_display_enc),
        otp_locked = IF(? = 'REFUNDED', 0, otp_locked),
        refunded_at = IF(? = 'REFUNDED', NOW(), refunded_at)
       WHERE id = ?`,
      [nextStatus, refundOk ? 'REFUNDED' : 'REFUND_FAILED', reason, nextStatus, nextStatus, nextStatus, nextStatus, order.id]
    );

    if (refundOk) {
      await postJournalEntry(conn, {
        orderId: order.id,
        description: `Auto-Refund for ${order.order_number}: ${reason}`,
        referenceType: isSimulated ? 'AUTO_REFUND_SIM' : 'AUTO_REFUND',
        referenceId: refundNonce,
        createdBy: actor.id,
        lines: [
          { account: 'ESCROW_LIABILITY', type: 'DEBIT', amount: order.total_amount },
          { account: 'ESCROW_CASH', type: 'CREDIT', amount: order.total_amount },
        ],
      });
      await conn.query(
        `UPDATE products SET stock_qty = stock_qty + ? WHERE id = ?`,
        [order.quantity, order.product_id]
      );
      // Reverse any Affiliate / Customer Referral commissions tied to this refunded order
      const rev = await reverseCommissionsForOrder(conn, { order, reason, actor, ipAddress });
      reversalNotifications = rev.notifications || [];
    }

    await conn.query(
      `INSERT INTO payment_transactions
       (order_id, direction, gateway, nonce, payment_method, amount, status, is_simulated, raw_response_json, error_message, verified_at)
       VALUES (?, 'OUTBOUND_REFUND', ?, ?, ?, ?, ?, ?, ?, ?, NOW())`,
      [
        order.id, isSimulated ? 'SIMULATOR' : 'ARIFPAY', refundNonce,
        order.buyer_bank || order.arifpay_payment_method || 'TELEBIRR_USSD',
        order.total_amount, refundOk ? 'REFUNDED' : 'REFUND_FAILED',
        isSimulated ? 1 : 0, JSON.stringify(rawResp), refundOk ? null : gatewayMsg,
      ]
    );

    await logAudit(
      {
        actorId: actor.id,
        actorRole: actor.role,
        action: refundOk ? 'ORDER_REFUNDED' : 'ORDER_REFUND_FAILED',
        entityType: 'order',
        entityId: order.id,
        transactionId: refundNonce,
        ipAddress,
        details: { order_number: order.order_number, amount: order.total_amount, reason, is_simulated: isSimulated, message: gatewayMsg },
      },
      conn
    );
  });

  await sendNotification({
    userId: order.buyer_id,
    category: 'REFUND',
    severity: refundOk ? 'success' : 'urgent',
    title: refundOk ? 'Auto-Refund Completed' : 'Refund Pending Manual Review',
    titleAm: refundOk ? 'ገንዘብዎ ተመልሷል' : 'ተመላሽ ክፍያ ግምገማ ይፈልጋል',
    message: refundOk
      ? `${order.total_amount} ETB for order ${order.order_number} has been refunded (${reason}).`
      : `Refund for order ${order.order_number} requires attention: ${gatewayMsg}`,
    messageAm: refundOk
      ? `ለትዕዛዝ ${order.order_number} ${order.total_amount} ብር ተመልሶልዎታል (${reason})።`
      : `ለትዕዛዝ ${order.order_number} ተመላሽ ክፍያ ማጣራት ይፈልጋል፡ ${gatewayMsg}`,
    actionView: 'orders',
    entityType: 'order',
    entityId: order.id,
    meta: { orderId: order.id, status: refundOk ? 'REFUNDED' : 'REFUND_FAILED' },
  });
  if (!refundOk) {
    await notifyRole('admin', {
      category: 'REFUND',
      severity: 'urgent',
      title: `Auto-Refund FAILED (${order.order_number})`,
      message: `${order.total_amount} ETB refund failed: ${gatewayMsg}. Retry in Admin Logistics.`,
      actionView: 'admin',
      actionTab: 'logistics',
      entityType: 'order',
      entityId: order.id,
    });
  }
  for (const rn of reversalNotifications) {
    try { await sendNotification(rn); } catch (_) {}
  }

  return { orderId: order.id, status: refundOk ? 'REFUNDED' : 'REFUND_FAILED', isSimulated, message: gatewayMsg };
}

/**
 * Scheduled Expiry & Auto-Refund Sweep Worker
 */
async function runExpirySweep() {
  let releasedLocks = 0;
  let expiredGroups = 0;
  let refundedOrders = 0;
  let failedRefunds = 0;

  // 1. Release expired unpaid slot reservations
  const [openGroupsWithLocks] = await pool.query(
    `SELECT DISTINCT group_id FROM slot_reservations WHERE status = 'LOCKED' AND expires_at <= NOW()`
  );
  for (const row of openGroupsWithLocks) {
    await withTransaction(async (conn) => {
      const [[g]] = await conn.query('SELECT id FROM group_buys WHERE id = ? FOR UPDATE', [row.group_id]);
      if (g) releasedLocks += await releaseExpiredLocksForGroup(conn, g.id);
    });
  }

  // 2. Expire open groups whose countdown timer hit 00:00 and paid_count < target_size
  const [dueGroups] = await pool.query(
    `SELECT id, code FROM group_buys WHERE status = 'OPEN' AND expires_at <= NOW()`
  );

  for (const dg of dueGroups) {
    const orderIdsToRefund = await withTransaction(async (conn) => {
      const [[g]] = await conn.query('SELECT * FROM group_buys WHERE id = ? FOR UPDATE', [dg.id]);
      if (!g || g.status !== 'OPEN') return [];
      await releaseExpiredLocksForGroup(conn, g.id);
      if (Number(g.paid_count) >= Number(g.target_size)) return [];

      await conn.query(
        `UPDATE group_buys SET status = 'EXPIRED', resolved_at = NOW() WHERE id = ?`,
        [g.id]
      );
      await logAudit(
        {
          actorRole: 'system',
          action: 'GROUP_EXPIRED_UNFILLED',
          entityType: 'group_buy',
          entityId: g.id,
          details: { code: g.code, paid_count: g.paid_count, target_size: g.target_size },
        },
        conn
      );
      const [paidOrders] = await conn.query(
        `SELECT id FROM orders WHERE group_id = ? AND status = 'ESCROW_HELD'`,
        [g.id]
      );
      return paidOrders.map((o) => o.id);
    });

    expiredGroups += 1;
    for (const oid of orderIdsToRefund) {
      try {
        const rf = await refundOrder({ orderId: oid, reason: `Group ${dg.code} expired unfilled` });
        if (rf.status === 'REFUNDED') refundedOrders += 1;
        else failedRefunds += 1;
      } catch (_) {
        failedRefunds += 1;
      }
    }
  }

  return { releasedLocks, expiredGroups, refundedOrders, failedRefunds, ranAt: new Date().toISOString() };
}

function getDecryptedOrderOtp(orderRow) {
  if (!orderRow?.otp_display_enc) return null;
  return decryptSecret(orderRow.otp_display_enc);
}

module.exports = {
  releaseExpiredLocksForGroup,
  reserveSlotAndCreateOrder,
  markOrderPaidIntoEscrow,
  verifyDeliveryOtpAndSettle,
  refundOrder,
  runExpirySweep,
  getDecryptedOrderOtp,
};
