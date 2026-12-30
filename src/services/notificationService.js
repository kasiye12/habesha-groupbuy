const { pool } = require('../db/pool');
const { getRuntimeSettings } = require('./settingsService');

const SEVERITY_ICON = {
  info: 'ℹ️',
  success: '✅',
  warning: '⚠️',
  urgent: '🚨',
};

const VALID_CATEGORIES = new Set([
  'PAYMENT', 'GROUP', 'ORDER', 'DELIVERY', 'DISPUTE', 'APPROVAL', 'PAYOUT', 'REFUND',
  'AFFILIATE', 'REFERRAL', 'COMMISSION', 'SYSTEM',
]);
const VALID_SEVERITIES = new Set(['info', 'success', 'warning', 'urgent']);
const VALID_ROLES = new Set(['customer', 'vendor', 'rider', 'admin', 'affiliate']);

function resolvePublicOrigin(settings) {
  if (settings?.notifyUrl && /^https:\/\/.+/i.test(settings.notifyUrl)) {
    try { return new URL(settings.notifyUrl).origin; } catch (_) {}
  }
  return null;
}

/**
 * Core role-aware multi-channel notification dispatcher.
 * Always writes one IN_APP record (for the Notification Center & unread badge),
 * then best-effort dispatches via Telegram Bot (if user linked) or SMS fallback.
 */
async function sendNotification(
  {
    userId,
    targetRole = null,
    category = 'SYSTEM',
    severity = 'info',
    title,
    titleAm = null,
    message,
    messageAm = null,
    actionView = null,
    actionTab = null,
    entityType = null,
    entityId = null,
    meta = {},
    skipExternal = false,
  },
  conn = pool
) {
  const safeCat = VALID_CATEGORIES.has(category) ? category : 'SYSTEM';
  const safeSev = VALID_SEVERITIES.has(severity) ? severity : 'info';
  let resolvedRole = VALID_ROLES.has(targetRole) ? targetRole : null;
  let user = null;

  if (userId) {
    try {
      const [[u]] = await conn.query(
        'SELECT id, role, phone, telegram_id, language FROM users WHERE id = ? LIMIT 1',
        [userId]
      );
      user = u || null;
      if (user && !resolvedRole) resolvedRole = user.role;
    } catch (_) {}
  }

  const [ins] = await conn.query(
    `INSERT INTO notifications
     (user_id, target_role, channel, category, severity, title, title_am, message, message_am,
      action_view, action_tab, entity_type, entity_id, is_read, status, meta_json)
     VALUES (?, ?, 'IN_APP', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'SENT', ?)`,
    [
      userId || null,
      resolvedRole,
      safeCat,
      safeSev,
      String(title || 'Notification').slice(0, 180),
      titleAm ? String(titleAm).slice(0, 180) : null,
      String(message || ''),
      messageAm ? String(messageAm) : null,
      actionView || null,
      actionTab || null,
      entityType || null,
      entityId !== null && entityId !== undefined ? String(entityId) : null,
      JSON.stringify(meta || {}),
    ]
  );

  if (skipExternal || !user) return { id: ins.insertId };

  // Best-effort Telegram / SMS delivery outside the critical DB path
  try {
    const settings = await getRuntimeSettings();
    const icon = SEVERITY_ICON[safeSev] || '🔔';
    const isAm = user.language === 'am';
    const tgTitle = isAm && titleAm ? titleAm : title;
    const tgBody = isAm && messageAm ? messageAm : message;
    const origin = resolvePublicOrigin(settings);

    let telegramSent = false;
    if (user.telegram_id && settings.telegramBotToken) {
      const launchUrl = origin && actionView ? `${origin}/?view=${encodeURIComponent(actionView)}` : origin;
      const bodyPayload = {
        chat_id: user.telegram_id,
        text: `${icon} ${tgTitle}\n${tgBody}`,
      };
      if (launchUrl) {
        bodyPayload.reply_markup = {
          inline_keyboard: [[{ text: 'Open in Mini-App / ክፈት', web_app: { url: launchUrl } }]],
        };
      }
      try {
        const res = await fetch(`https://api.telegram.org/bot${settings.telegramBotToken}/sendMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(bodyPayload),
          signal: AbortSignal.timeout(5000),
        });
        telegramSent = Boolean(res.ok);
        await pool.query(
          `INSERT INTO notifications
           (user_id, target_role, channel, category, severity, title, message, entity_type, entity_id, is_read, status, meta_json)
           VALUES (?, ?, 'TELEGRAM', ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
          [
            userId, resolvedRole, safeCat, safeSev, String(title).slice(0, 180), String(message),
            entityType || null, entityId ? String(entityId) : null,
            res.ok ? 'SENT' : 'FAILED', JSON.stringify({ http_status: res.status }),
          ]
        );
      } catch (err) {
        await pool.query(
          `INSERT INTO notifications
           (user_id, target_role, channel, category, severity, title, message, entity_type, entity_id, is_read, status, meta_json)
           VALUES (?, ?, 'TELEGRAM', ?, ?, ?, ?, ?, ?, 1, 'FAILED', ?)`,
          [
            userId, resolvedRole, safeCat, safeSev, String(title).slice(0, 180), String(message),
            entityType || null, entityId ? String(entityId) : null, JSON.stringify({ error: err.message }),
          ]
        );
      }
    }

    // Fall back to SMS if Telegram is unlinked OR failed to deliver
    if (!telegramSent && user.phone && !/^\+251000/.test(user.phone) && settings.smsGatewayUrl && settings.smsApiKey) {
      try {
        const res = await fetch(settings.smsGatewayUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${settings.smsApiKey}`,
          },
          body: JSON.stringify({ to: user.phone, message: `${tgTitle}: ${tgBody}` }),
          signal: AbortSignal.timeout(5000),
        });
        await pool.query(
          `INSERT INTO notifications
           (user_id, target_role, channel, category, severity, title, message, entity_type, entity_id, is_read, status, meta_json)
           VALUES (?, ?, 'SMS', ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
          [
            userId, resolvedRole, safeCat, safeSev, String(title).slice(0, 180), String(message),
            entityType || null, entityId ? String(entityId) : null,
            res.ok ? 'SENT' : 'FAILED', JSON.stringify({ http_status: res.status }),
          ]
        );
      } catch (err) {
        await pool.query(
          `INSERT INTO notifications
           (user_id, target_role, channel, category, severity, title, message, entity_type, entity_id, is_read, status, meta_json)
           VALUES (?, ?, 'SMS', ?, ?, ?, ?, ?, ?, 1, 'FAILED', ?)`,
          [
            userId, resolvedRole, safeCat, safeSev, String(title).slice(0, 180), String(message),
            entityType || null, entityId ? String(entityId) : null, JSON.stringify({ error: err.message }),
          ]
        );
      }
    }
  } catch (_) {
    // Non-fatal
  }
  return { id: ins.insertId };
}

/**
 * Send a structured notification to ALL active users matching a specific role (or 'all').
 */
async function notifyRole(role, payload) {
  let rows;
  if (role === 'all') {
    [rows] = await pool.query('SELECT id, role FROM users');
  } else if (VALID_ROLES.has(role)) {
    const extra = role === 'vendor' ? " AND vendor_status = 'active'" : '';
    [rows] = await pool.query(`SELECT id, role FROM users WHERE role = ?${extra}`, [role]);
  } else {
    return { sent: 0 };
  }

  let sent = 0;
  for (const u of rows) {
    try {
      await sendNotification({ ...payload, userId: u.id, targetRole: u.role });
      sent += 1;
    } catch (_) {}
  }
  return { sent, target_role: role };
}

async function notifyUsers(userIds, payload) {
  const uniqueIds = [...new Set((userIds || []).filter(Boolean))];
  let sent = 0;
  for (const uid of uniqueIds) {
    try {
      await sendNotification({ ...payload, userId: uid });
      sent += 1;
    } catch (_) {}
  }
  return { sent };
}

module.exports = {
  VALID_CATEGORIES,
  VALID_SEVERITIES,
  VALID_ROLES,
  sendNotification,
  notifyRole,
  notifyUsers,
};
