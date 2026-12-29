const { pool } = require('../db/pool');
const { getRuntimeSettings } = require('./settingsService');
const { normalizeEthiopianPhone } = require('./arifpayClient');
const { logAudit } = require('./auditService');
const config = require('../config/env');

async function callTelegramApi(method, payload = null, settingsOverride = null) {
  const settings = settingsOverride || (await getRuntimeSettings());
  if (!settings.telegramBotToken) {
    const err = new Error('Telegram Bot Token is not configured in Admin Settings.');
    err.statusCode = 400;
    throw err;
  }
  const url = `https://api.telegram.org/bot${settings.telegramBotToken}/${method}`;
  const res = await fetch(url, {
    method: payload ? 'POST' : 'GET',
    headers: payload ? { 'Content-Type': 'application/json' } : undefined,
    body: payload ? JSON.stringify(payload) : undefined,
    signal: AbortSignal.timeout(12000),
  });
  const data = await res.json().catch(() => ({ ok: false, description: `HTTP ${res.status}` }));
  return { ok: Boolean(res.ok && data.ok), status: res.status, data };
}

let cachedBotMeta = { username: null, fetchedAt: 0 };

async function getCachedBotUsername() {
  if (cachedBotMeta.username && Date.now() - cachedBotMeta.fetchedAt < 10 * 60 * 1000) {
    return cachedBotMeta.username;
  }
  try {
    const info = await getBotStatus();
    if (info?.ok && info?.bot?.username) {
      cachedBotMeta = { username: info.bot.username, fetchedAt: Date.now() };
      return info.bot.username;
    }
  } catch (_) {}
  return cachedBotMeta.username;
}

async function getBotStatus() {
  const settings = await getRuntimeSettings();
  if (!settings.hasTelegramBotToken) {
    return {
      configured: false,
      message: 'No Telegram Bot Token saved. Paste your BotFather token above and save settings first.',
    };
  }
  const [me, wh] = await Promise.all([
    callTelegramApi('getMe', null, settings),
    callTelegramApi('getWebhookInfo', null, settings),
  ]);
  return {
    configured: true,
    ok: me.ok,
    bot: me.data?.result || null,
    webhook: wh.data?.result || null,
    message: me.ok
      ? `Connected to @${me.data.result.username} (${me.data.result.first_name})`
      : `Telegram API error: ${me.data?.description || 'Invalid token'}`,
  };
}

async function registerMiniAppWebhook(publicHttpsUrl) {
  const baseUrl = String(publicHttpsUrl || config.appBaseUrl || '').trim().replace(/\/+$/, '');
  if (!/^https:\/\/.+/i.test(baseUrl)) {
    const err = new Error(
      'Telegram requires an HTTPS URL (not http://localhost). Start an HTTPS tunnel (e.g. ngrok http 3080) or deploy on HTTPS, then enter that https:// URL.'
    );
    err.statusCode = 400;
    throw err;
  }

  const webhookUrl = `${baseUrl}/api/telegram/webhook`;
  const [whRes, menuRes] = await Promise.all([
    callTelegramApi('setWebhook', {
      url: webhookUrl,
      allowed_updates: ['message', 'callback_query'],
    }),
    callTelegramApi('setChatMenuButton', {
      menu_button: {
        type: 'web_app',
        text: 'Shop / ገበያ',
        web_app: { url: baseUrl },
      },
    }),
  ]);

  return {
    ok: Boolean(whRes.ok && menuRes.ok),
    webhook_url: webhookUrl,
    mini_app_url: baseUrl,
    webhook_response: whRes.data,
    menu_button_response: menuRes.data,
  };
}

async function resolveMiniAppUrl(reqBaseUrl) {
  const candidate = (reqBaseUrl || '').replace(/\/+$/, '');
  if (/^https:\/\/.+/i.test(candidate)) return candidate;
  try {
    const rt = await getRuntimeSettings();
    if (rt.notifyUrl && /^https:\/\/.+/i.test(rt.notifyUrl)) {
      return new URL(rt.notifyUrl).origin;
    }
  } catch (_) {}
  const fallback = (config.appBaseUrl || '').replace(/\/+$/, '');
  return /^https:\/\/.+/i.test(fallback) ? fallback : null;
}

/**
 * Handles incoming Telegram Bot Webhook updates:
 * - /start [group_CODE | prod_ID] -> sends bilingual welcome + inline WebApp button
 * - /orders -> sends quick link to My Orders tab
 * - contact message -> saves verified real Ethiopian phone number on user record for telebirr/M-Pesa
 */
async function handleBotUpdate(update, reqHostUrl = null) {
  const baseUrl = await resolveMiniAppUrl(reqHostUrl);

  // 0) Handle inline button callback_query clicks
  if (update?.callback_query) {
    const cq = update.callback_query;
    const chatId = cq.message?.chat?.id;
    const action = cq.data || '';
    await callTelegramApi('answerCallbackQuery', { callback_query_id: cq.id }).catch(() => {});
    if (!chatId) return { handled: true, action: 'callback_no_chat' };

    if (action === 'open_deals') {
      return sendLiveDeals(chatId, baseUrl);
    }
    if (action === 'share_phone') {
      await callTelegramApi('sendMessage', {
        chat_id: chatId,
        text: '📱 ለቴሌብር/ኤም-ፔሳ ክፍያ ስልክ ቁጥርዎን ያጋሩ / Tap below to share your phone number:',
        reply_markup: {
          keyboard: [[{ text: '📞 Share Phone Number / ስልክ ቁጥር አጋራ', request_contact: true }]],
          resize_keyboard: true,
          one_time_keyboard: true,
        },
      });
      return { handled: true, action: 'callback_share_phone' };
    }
    return { handled: true, action: `callback_${action}` };
  }

  const msg = update?.message;
  if (!msg || !msg.chat?.id) return { handled: false };

  const chatId = msg.chat.id;
  const from = msg.from || {};
  const tgId = String(from.id || chatId);
  const text = String(msg.text || '').trim();

  // 1) User shared their phone contact OR typed an Ethiopian phone number directly
  const typedPhoneMatch = !text.startsWith('/') && /^(?:\+?251|0)?[79]\d{8}$/.test(text.replace(/[\s-]/g, ''));
  if (msg.contact?.phone_number || typedPhoneMatch) {
    const rawPhone = msg.contact?.phone_number || text.replace(/[\s-]/g, '');
    const cleanPhone = `+${normalizeEthiopianPhone(rawPhone)}`;
    const [existing] = await pool.query('SELECT id FROM users WHERE phone = ? AND telegram_id != ?', [cleanPhone, tgId]);
    if (existing.length > 0) {
      await callTelegramApi('sendMessage', {
        chat_id: chatId,
        text: 'ይህ ስልክ ቁጥር ቀድሞ በሌላ አካውንት ተመዝግቧል። / This phone number is already linked to another account.',
      });
      return { handled: true, action: 'contact_conflict' };
    }
    const [upd] = await pool.query('UPDATE users SET phone = ?, telebirr_phone = COALESCE(telebirr_phone, ?) WHERE telegram_id = ?', [
      cleanPhone,
      cleanPhone,
      tgId,
    ]);
    await logAudit({
      actorRole: 'customer',
      action: 'TELEGRAM_CONTACT_SAVED',
      entityType: 'user',
      entityId: tgId,
      details: { phone: cleanPhone, updated: upd.affectedRows },
    });
    await callTelegramApi('sendMessage', {
      chat_id: chatId,
      text: `✅ ስልክ ቁጥርዎ (${cleanPhone}) ተመዝግቧል። አሁን በቴሌብር ወይም ኤም-ፔሳ መክፈል ይችላሉ።\nYour phone number (${cleanPhone}) is saved for telebirr / M-Pesa escrow checkout.`,
      reply_markup: baseUrl
        ? { inline_keyboard: [[{ text: '🛍️ Open Group-Buy / ገበያ ክፈት', web_app: { url: baseUrl } }]] }
        : undefined,
    });
    return { handled: true, action: 'contact_saved' };
  }

  // 2) /start [optional payload] (also accept bare "start" without slash)
  if (text.startsWith('/start') || /^start$/i.test(text)) {
    const payload = text.split(/\s+/)[1] || '';
    let launchUrl = baseUrl;
    let extraNote = '';
    let photoPreview = null;

    if (launchUrl && payload.startsWith('group_')) {
      const code = payload.slice(6).replace(/[^A-Za-z0-9_-]/g, '');
      if (code) {
        launchUrl = `${baseUrl}/?group=${encodeURIComponent(code)}`;
        extraNote = `\n\n👥 የተጋበዙት ቡድን: ${code}`;
        try {
          const [[g]] = await pool.query(
            `SELECT g.code, g.target_size, g.paid_count, g.location_name, p.title_en, p.title_am, p.group_price, p.regular_price, p.image_path
             FROM group_buys g JOIN products p ON p.id = g.product_id WHERE g.code = ? LIMIT 1`,
            [code]
          );
          if (g) {
            const left = Math.max(0, Number(g.target_size) - Number(g.paid_count));
            extraNote =
              `\n\n🔥 ${g.title_am}\n${g.title_en}` +
              `\n💰 Group Price: ${g.group_price} ETB (was ${g.regular_price} ETB)` +
              `\n👥 ${g.code} · ${left} slot${left === 1 ? '' : 's'} left` +
              (g.location_name ? `\n📍 ${g.location_name}` : '');
            if (g.image_path) photoPreview = `${baseUrl}${g.image_path.split('?')[0]}?v=${Date.now()}`;
          }
        } catch (_) {}
      }
    } else if (launchUrl && payload.startsWith('aff_')) {
      const code = payload.slice(4).replace(/[^A-Za-z0-9_-]/g, '');
      if (code) {
        launchUrl = `${baseUrl}/?aff=${encodeURIComponent(code)}`;
        extraNote = `\n\n🤝 የሻጭ ምዝገባ ግብዣ (Affiliate Code: ${code})\nRegister as a vendor using this link to join Hibret Gebeya!`;
      }
    } else if (launchUrl && payload.startsWith('ref_')) {
      const code = payload.slice(4).replace(/[^A-Za-z0-9_-]/g, '');
      if (code) {
        launchUrl = `${baseUrl}/?ref=${encodeURIComponent(code)}`;
        extraNote = `\n\n🎁 ከጓደኛዎ የተላከ ግብዣ (Referral Code: ${code})\nJoin & shop together at wholesale escrow-protected prices!`;
      }
    } else if (launchUrl && payload.startsWith('prod_')) {
      const pid = payload.slice(5).replace(/\D/g, '');
      if (pid) {
        launchUrl = `${baseUrl}/?product=${encodeURIComponent(pid)}`;
        try {
          const [[p]] = await pool.query(
            `SELECT title_en, title_am, group_price, regular_price, image_path FROM products WHERE id = ? LIMIT 1`,
            [pid]
          );
          if (p) {
            extraNote = `\n\n🔥 ${p.title_am}\n${p.title_en}\n💰 Group Price: ${p.group_price} ETB (was ${p.regular_price} ETB)`;
            if (p.image_path) photoPreview = `${baseUrl}${p.image_path.split('?')[0]}?v=${Date.now()}`;
          }
        } catch (_) {}
      }
    }

    const welcome =
      `እንኳን ወደ ህብረት ገበያ በደህና መጡ! 🛍️🛡️\n` +
      `Welcome to Hibret Gebeya (Addis Ababa & Sebeta Hawas)!\n\n` +
      `• በቡድን ይግዙ — በጅምላ ዋጋ ይቆጥቡ\n` +
      `• ክፍያዎ እስከ Delivery OTP ድረስ በአሪፍፔይ/ቴሌብር ኤስክሮው ይጠበቃል\n` +
      `• ቡድኑ ካልተሞላ በራስ-ሰር ገንዘብዎ ይመለሳል` +
      extraNote;

    const replyMarkup = launchUrl
      ? {
          inline_keyboard: [
            [{ text: '🛍️ Open Mini-App / ገበያ ክፈት', web_app: { url: launchUrl } }],
            [
              { text: '🔥 Open Groups / ቡድኖች', callback_data: 'open_deals' },
              { text: '📦 My Orders / ትዕዛዞቼ', web_app: { url: `${baseUrl}/?view=orders` } },
            ],
            [{ text: '📞 Save Phone (telebirr/M-Pesa)', callback_data: 'share_phone' }],
          ],
        }
      : {
          inline_keyboard: [
            [{ text: '🔥 Open Groups / ቡድኖች', callback_data: 'open_deals' }],
            [{ text: '📞 Save Phone (telebirr/M-Pesa)', callback_data: 'share_phone' }],
          ],
        };

    const messageText = launchUrl
      ? welcome
      : `${welcome}\n\n(Admin: register your HTTPS Mini-App URL in Admin → ArifPay API Settings to enable the Launch button.)`;

    if (photoPreview) {
      const photoRes = await callTelegramApi('sendPhoto', {
        chat_id: chatId,
        photo: photoPreview,
        caption: messageText,
        reply_markup: replyMarkup,
      });
      if (photoRes.ok) return { handled: true, action: 'start_photo', payload };
    }

    await callTelegramApi('sendMessage', {
      chat_id: chatId,
      text: messageText,
      reply_markup: replyMarkup,
    });
    return { handled: true, action: 'start', payload };
  }

  // 3) /orders
  if (text.startsWith('/orders')) {
    const [[user]] = await pool.query('SELECT id, full_name FROM users WHERE telegram_id = ?', [tgId]);
    if (!user) {
      await callTelegramApi('sendMessage', {
        chat_id: chatId,
        text: 'እስካሁን አልተመዘገቡም። እባክዎ /start ይጫኑና ገበያውን ይክፈቱ።',
        reply_markup: baseUrl
          ? { inline_keyboard: [[{ text: '🛍️ Open Shop', web_app: { url: baseUrl } }]] }
          : undefined,
      });
      return { handled: true, action: 'orders_guest' };
    }
    const [orders] = await pool.query(
      `SELECT order_number, status, total_amount FROM orders WHERE buyer_id = ? ORDER BY id DESC LIMIT 5`,
      [user.id]
    );
    const summary = orders.length
      ? orders.map((o) => `• ${o.order_number} — ${o.total_amount} ETB (${o.status})`).join('\n')
      : 'ምንም ትዕዛዝ የለም። / No orders yet.';

    await callTelegramApi('sendMessage', {
      chat_id: chatId,
      text: `📦 የእርስዎ ትዕዛዞች / Recent Orders:\n${summary}`,
      reply_markup: baseUrl
        ? { inline_keyboard: [[{ text: 'View OTP & Receipts / OTP ይመልከቱ', web_app: { url: `${baseUrl}/?view=orders` } }]] }
        : undefined,
    });
    return { handled: true, action: 'orders' };
  }

  // 4) /deals -> live open groups ending soon
  if (text.startsWith('/deals') || text.startsWith('/groups')) {
    return sendLiveDeals(chatId, baseUrl);
  }

  // 5) /phone -> prompt Telegram Contact share keyboard
  if (text.startsWith('/phone')) {
    await callTelegramApi('sendMessage', {
      chat_id: chatId,
      text: '📱 ለቴሌብር/ኤም-ፔሳ ክፍያ ስልክ ቁጥርዎን ያጋሩ:\nTap the button below to share your Ethiopian phone number:',
      reply_markup: {
        keyboard: [[{ text: '📞 Share Phone Number / ስልክ ቁጥር አጋራ', request_contact: true }]],
        resize_keyboard: true,
        one_time_keyboard: true,
      },
    });
    return { handled: true, action: 'phone_prompt' };
  }

  // Default help
  await callTelegramApi('sendMessage', {
    chat_id: chatId,
    text: 'Commands:\n/start — Open Hibret Gebeya Mini-App\n/orders — Check your escrow orders\n/phone — Save phone number for telebirr/M-Pesa',
    reply_markup: baseUrl
      ? { inline_keyboard: [[{ text: '🛍️ Open Mini-App', web_app: { url: baseUrl } }]] }
      : undefined,
  });
  return { handled: true, action: 'help' };
}

async function sendLiveDeals(chatId, baseUrl) {
  const [rows] = await pool.query(
    `SELECT g.code, g.target_size, g.paid_count, g.expires_at, p.title_en, p.title_am, p.group_price
     FROM group_buys g JOIN products p ON p.id = g.product_id
     WHERE g.status = 'OPEN' AND g.expires_at > NOW() AND p.approval_status = 'APPROVED'
     ORDER BY (g.target_size - g.paid_count) ASC, g.expires_at ASC LIMIT 5`
  );
  if (rows.length === 0) {
    await callTelegramApi('sendMessage', {
      chat_id: chatId,
      text: 'ምንም ክፍት ቡድን አልተገኘም። / No open groups right now — open the Mini-App to start one!',
      reply_markup: baseUrl
        ? { inline_keyboard: [[{ text: '🛍️ Open Mini-App', web_app: { url: baseUrl } }]] }
        : undefined,
    });
    return { handled: true, action: 'deals_empty' };
  }
  const lines = rows.map((g) => {
    const left = Math.max(0, Number(g.target_size) - Number(g.paid_count));
    return `• ${g.title_en} — ${g.group_price} ETB (${left} slot${left === 1 ? '' : 's'} left · ${g.code})`;
  });
  const buttons = baseUrl
    ? rows.map((g) => [{ text: `Join ${g.code} (${g.group_price} ETB)`, web_app: { url: `${baseUrl}/?group=${encodeURIComponent(g.code)}` } }])
    : [];
  await callTelegramApi('sendMessage', {
    chat_id: chatId,
    text: `🔥 Live Group-Buy Deals / ክፍት የቡድን ግዢዎች:\n\n${lines.join('\n')}`,
    reply_markup: buttons.length ? { inline_keyboard: buttons } : undefined,
  });
  return { handled: true, action: 'deals' };
}

module.exports = {
  callTelegramApi,
  getBotStatus,
  getCachedBotUsername,
  registerMiniAppWebhook,
  handleBotUpdate,
};
