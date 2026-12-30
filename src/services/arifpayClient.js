/**
 * ArifPay Payment Gateway Client
 * Implemented directly from the official specification at https://developer.arifpay.net/docs
 * and https://developer.arifpay.net/postman/ArifPay-Production.postman_collection.json
 *
 * ZERO hardcoded API keys: credentials are loaded dynamically from MySQL payment_settings
 * via Admin Settings on every request.
 */

const { getRuntimeSettings } = require('./settingsService');

function normalizeEthiopianPhone(phone) {
  if (!phone) return '251911000000';
  const digits = String(phone).replace(/\D/g, '');
  if (digits.startsWith('251') && digits.length === 12) return digits;
  if (digits.startsWith('0') && digits.length === 10) return `251${digits.slice(1)}`;
  if ((digits.startsWith('9') || digits.startsWith('7')) && digits.length === 9) return `251${digits}`;
  return digits;
}

function buildExpireDate(minutesFromNow = 60) {
  const dt = new Date(Date.now() + Math.max(15, minutesFromNow) * 60 * 1000);
  // ArifPay expects ISO local format like 2027-12-31T23:59:00
  return dt.toISOString().slice(0, 19);
}

async function arifpayRequest(path, { method = 'GET', body = null, settingsOverride = null, overrideUrl = null } = {}) {
  const settings = settingsOverride || (await getRuntimeSettings());

  if (!settings.arifpayApiKey) {
    const err = new Error(
      'ArifPay API key is not configured. Please add your ArifPay API key in Admin Settings → Payment Gateway.'
    );
    err.code = 'ARIFPAY_KEY_MISSING';
    err.statusCode = 400;
    throw err;
  }

  const url = overrideUrl || `${settings.arifpayBaseUrl}${path}`;
  const headers = {
    'Content-Type': 'application/json',
    'x-arifpay-key': settings.arifpayApiKey,
  };

  const startedAt = Date.now();
  let response;
  let rawText = '';
  try {
    response = await fetch(url, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(20000),
    });
    rawText = await response.text();
  } catch (networkErr) {
    const err = new Error(`ArifPay network error calling ${url}: ${networkErr.message}`);
    err.code = 'ARIFPAY_NETWORK_ERROR';
    err.statusCode = 502;
    err.details = { url, latencyMs: Date.now() - startedAt };
    throw err;
  }

  let parsed = null;
  try {
    parsed = rawText ? JSON.parse(rawText) : {};
  } catch {
    parsed = { raw: rawText };
  }

  return {
    ok: response.ok && parsed?.error !== true,
    httpStatus: response.status,
    latencyMs: Date.now() - startedAt,
    url,
    envelope: parsed,
    data: parsed?.data ?? null,
    msg: parsed?.msg ?? (response.ok ? 'OK' : `HTTP ${response.status}`),
    rawText,
  };
}

function buildCheckoutPayload({ order, product, buyer, settings, lang = 'EN', method = null }) {
  const payload = {
    cancelUrl: settings.cancelUrl,
    errorUrl: settings.errorUrl,
    notifyUrl: settings.notifyUrl,
    successUrl: settings.successUrl,
    phone: normalizeEthiopianPhone(buyer.phone),
    email: buyer.email || 'customer@habeshagroupbuy.et',
    nonce: order.arifpay_nonce,
    expireDate: buildExpireDate(Math.max(30, settings.slotLockMinutes + 15)),
    items: [
      {
        name: (lang === 'AM' ? product.title_am : product.title_en).slice(0, 80),
        quantity: Number(order.quantity),
        price: Number(order.unit_price),
        description: `Group-Buy Order ${order.order_number} (Escrow)`,
      },
    ],
    lang: lang === 'AM' ? 'AM' : 'EN',
  };

  if (Number(order.delivery_fee) > 0) {
    payload.items.push({
      name: `Delivery (${order.delivery_zone === 'sebeta_hawas' ? 'Sebeta Hawas' : order.delivery_zone === 'addis_ababa' ? 'Addis Ababa' : String(order.delivery_zone || 'Standard').replace(/_/g, ' ')})`,
      quantity: 1,
      price: Number(order.delivery_fee),
      description: 'Zone delivery fee',
    });
  }

  if (method && method !== 'HOSTED') {
    payload.paymentMethods = [method === 'TELEBIRR_USSD' ? 'TELEBIRR_USSD' : method];
  } else if (settings.paymentMethods?.length) {
    payload.paymentMethods = settings.paymentMethods;
  }

  if (settings.escrowAccountNumber && settings.escrowBankCode) {
    payload.beneficiaries = [
      {
        accountNumber: settings.escrowAccountNumber,
        bank: settings.escrowBankCode,
        amount: Number(order.total_amount),
      },
    ];
  }

  return payload;
}

/**
 * Create a Hosted Checkout Session
 * POST /api/checkout/session
 */
async function createCheckoutSession(args) {
  const settings = args.settings || (await getRuntimeSettings());
  const body = buildCheckoutPayload({ ...args, settings });
  const res = await arifpayRequest('/api/checkout/session', {
    method: 'POST',
    body,
    settingsOverride: settings,
  });
  return { ...res, requestBody: body };
}

/**
 * Direct Telebirr USSD push (creates session + pushes USSD prompt)
 * POST /api/checkout/telebirr-ussd/transfer/direct
 */
async function initiateTelebirrUssdDirect(args) {
  const settings = args.settings || (await getRuntimeSettings());
  const body = buildCheckoutPayload({ ...args, settings, method: 'TELEBIRR_USSD' });
  const res = await arifpayRequest('/api/checkout/telebirr-ussd/transfer/direct', {
    method: 'POST',
    body,
    settingsOverride: settings,
  });
  return { ...res, requestBody: body };
}

/**
 * Direct M-Pesa push (requires 2517xxxxxxxx phone)
 * POST /api/checkout/mpesa/transfer/direct
 */
async function initiateMpesaDirect(args) {
  const settings = args.settings || (await getRuntimeSettings());
  const body = buildCheckoutPayload({ ...args, settings, method: 'MPESA' });
  const res = await arifpayRequest('/api/checkout/mpesa/transfer/direct', {
    method: 'POST',
    body,
    settingsOverride: settings,
  });
  return { ...res, requestBody: body };
}

/**
 * Get Checkout Session
 * GET /api/checkout/session/{sessionId}
 */
async function getCheckoutSession(sessionId, settingsOverride = null) {
  return arifpayRequest(`/api/checkout/session/${encodeURIComponent(sessionId)}`, {
    method: 'GET',
    settingsOverride,
  });
}

/**
 * Verify Transaction by Session ID (recommended reconciliation method)
 * GET /api/verify/transaction?uuid={sessionId}
 */
async function verifyBySessionId(sessionId, settingsOverride = null) {
  return arifpayRequest(`/api/verify/transaction?uuid=${encodeURIComponent(sessionId)}`, {
    method: 'GET',
    settingsOverride,
  });
}

/**
 * Verify Transaction by Merchant Nonce
 * GET /api/checkout/getSessionByNonce/{nonce}
 */
async function verifyByNonce(nonce, settingsOverride = null) {
  return arifpayRequest(`/api/checkout/getSessionByNonce/${encodeURIComponent(nonce)}`, {
    method: 'GET',
    settingsOverride,
  });
}

/**
 * Verify Transaction by Receipt / Transaction ID
 * POST /api/checkout/getSessionByTransactionId
 */
async function verifyByTransactionId(transactionId, paymentType = 'TELEBIRR_USSD', settingsOverride = null) {
  return arifpayRequest('/api/checkout/getSessionByTransactionId', {
    method: 'POST',
    body: { transactionId, paymentType },
    settingsOverride,
  });
}

/**
 * Wallet-to-Bank Account Inquiry
 * Note: official ArifPay endpoint path has literal spelling "acount"
 * POST /api/checkout/b2b/acount/query?accountNumber=...&shortCodes=...
 */
async function queryBankAccount(accountNumber, shortCodes, settingsOverride = null) {
  const qs = new URLSearchParams({ accountNumber, shortCodes }).toString();
  return arifpayRequest(`/api/checkout/b2b/acount/query?${qs}`, {
    method: 'POST',
    settingsOverride,
  });
}

/**
 * Wallet-to-Bank Payout / Refund Transfer
 * POST /api/wallet-tobank/transfer (or Admin-configured Go-Live B2C URL)
 */
async function walletToBankTransfer({ nonce, amount, phone, email, accountNumber, shortCodes, description, settingsOverride = null }) {
  const settings = settingsOverride || (await getRuntimeSettings());
  const body = {
    cancelUrl: settings.cancelUrl,
    phone: normalizeEthiopianPhone(phone),
    email: email || 'payouts@habeshagroupbuy.et',
    nonce,
    errorUrl: settings.errorUrl,
    notifyUrl: settings.notifyUrl,
    successUrl: settings.successUrl,
    items: [
      {
        name: description || 'Wallet to Bank Transfer',
        quantity: 1,
        price: Number(amount),
        description: description || 'Group-Buy Escrow Settlement / Refund',
      },
    ],
    accountNumber,
    shortCodes,
  };

  const overrideUrl = settings.arifpayB2cUrl && /^https?:\/\//i.test(settings.arifpayB2cUrl)
    ? settings.arifpayB2cUrl
    : null;

  const res = await arifpayRequest('/api/wallet-tobank/transfer', {
    method: 'POST',
    body,
    settingsOverride: settings,
    overrideUrl,
  });
  return { ...res, requestBody: body };
}

/**
 * Live connectivity probe using the Admin-saved API key from MySQL.
 */
async function testConnection() {
  const settings = await getRuntimeSettings();
  if (!settings.hasArifpayApiKey) {
    return {
      configured: false,
      reachable: false,
      authenticated: false,
      mode: settings.arifpayMode,
      baseUrl: settings.arifpayBaseUrl,
      message: 'No ArifPay API key saved yet. Enter an API key above and save settings first.',
    };
  }

  try {
    // Use a protected checkout session route that strictly validates x-arifpay-key
    // (note: /api/verify/transaction may return HTTP 200 [] even when the key is invalid).
    const res = await arifpayRequest('/api/checkout/session/PROBE-CONNECTION-TEST', {
      method: 'GET',
      settingsOverride: settings,
    });
    const msgLower = String(res.msg || '').toLowerCase();
    const isKeyNotFound = res.httpStatus === 404 && msgLower.includes('api key');
    const isAuthError = res.httpStatus === 401 || res.httpStatus === 403 || isKeyNotFound;
    let message;
    if (isKeyNotFound) {
      message = `Gateway reached (${res.httpStatus}), but your ArifPay API key was NOT found. Generate a fresh key from the ArifPay dashboard, paste it above, and save (or enable Sandbox Webhook Simulator for local testing).`;
    } else if (res.httpStatus === 401) {
      message = `Gateway reached (401), but your API key is expired or unauthorized: ${res.msg}`;
    } else if (res.httpStatus === 403) {
      message = `Gateway reached (403 Forbidden). Note: ArifPay production (gateway.arifpay.net) requires IP whitelisting.`;
    } else {
      message = `Connected & authenticated with ArifPay (${res.httpStatus}, ${res.latencyMs}ms). Gateway responded: ${res.msg || 'OK'}`;
    }
    return {
      configured: true,
      reachable: true,
      authenticated: !isAuthError,
      mode: settings.arifpayMode,
      baseUrl: settings.arifpayBaseUrl,
      httpStatus: res.httpStatus,
      latencyMs: res.latencyMs,
      gatewayMsg: res.msg,
      rawResponse: res.envelope,
      message,
    };
  } catch (err) {
    return {
      configured: true,
      reachable: false,
      authenticated: false,
      mode: settings.arifpayMode,
      baseUrl: settings.arifpayBaseUrl,
      message: err.message,
    };
  }
}

module.exports = {
  normalizeEthiopianPhone,
  buildCheckoutPayload,
  createCheckoutSession,
  initiateTelebirrUssdDirect,
  initiateMpesaDirect,
  getCheckoutSession,
  verifyBySessionId,
  verifyByNonce,
  verifyByTransactionId,
  queryBankAccount,
  walletToBankTransfer,
  testConnection,
};
