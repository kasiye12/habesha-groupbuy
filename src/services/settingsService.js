const { pool } = require('../db/pool');
const { encryptSecret, decryptSecret, maskSecret } = require('../config/crypto');
const config = require('../config/env');

const DEFAULT_BASE_URLS = {
  sandbox: 'https://gateway.arifpay.org',
  production: 'https://gateway.arifpay.net',
};

const ALL_PAYMENT_METHODS = [
  { code: 'TELEBIRR_USSD', label: 'telebirr (USSD Direct)', labelAm: 'ቴሌብር (USSD)', type: 'wallet' },
  { code: 'CBE', label: 'CBE / CBE Birr', labelAm: 'ሲቢኢ / ሲቢኢ ብር', type: 'bank' },
  { code: 'MPESA', label: 'M-Pesa Ethiopia', labelAm: 'ኤም-ፔሳ ኢትዮጵያ', type: 'wallet' },
  { code: 'AWASH', label: 'Awash Birr', labelAm: 'አዋሽ ብር', type: 'bank' },
  { code: 'BOA', label: 'Bank of Abyssinia', labelAm: 'አቢሲኒያ ባንክ', type: 'bank' },
  { code: 'YAYA', label: 'YaYa Wallet', labelAm: 'ያያ ዋሌት', type: 'wallet' },
  { code: 'KACHA', label: 'Kacha', labelAm: 'ካቻ', type: 'wallet' },
  { code: 'ZAMZAM', label: 'ZamZam Bank', labelAm: 'ዘምዘም ባንክ', type: 'bank' },
];

const SUPPORTED_BANKS = [
  { code: 'CBE', name: 'Commercial Bank of Ethiopia' },
  { code: 'AWB', name: 'Awash Bank' },
  { code: 'BOA', name: 'Bank of Abyssinia' },
  { code: 'DASHEN', name: 'Dashen Bank' },
  { code: 'WEGAGEN', name: 'Wegagen Bank' },
  { code: 'COOP', name: 'Cooperative Bank of Oromia' },
  { code: 'HIBRET', name: 'Hibret Bank' },
  { code: 'NIB', name: 'Nib International Bank' },
  { code: 'ABAY', name: 'Abay Bank' },
  { code: 'BERHAN', name: 'Berhan Bank' },
  { code: 'BUNNA', name: 'Bunna Bank' },
  { code: 'ZEMEN', name: 'Zemen Bank' },
  { code: 'ENAT', name: 'Enat Bank' },
  { code: 'ZAMZAM', name: 'ZamZam Bank' },
  { code: 'AHADU', name: 'Ahadu Bank' },
  { code: 'SIINQEE', name: 'Siinqee Bank' },
];

async function getRawRow() {
  const [rows] = await pool.query('SELECT * FROM payment_settings WHERE id = 1 LIMIT 1');
  if (rows.length > 0) return rows[0];
  await pool.query(
    `INSERT IGNORE INTO payment_settings (id, arifpay_mode, arifpay_base_url, payment_methods_json)
     VALUES (1, 'sandbox', ?, ?)`,
    [DEFAULT_BASE_URLS.sandbox, JSON.stringify(['TELEBIRR_USSD', 'CBE', 'MPESA', 'AWASH', 'BOA'])]
  );
  const [retry] = await pool.query('SELECT * FROM payment_settings WHERE id = 1 LIMIT 1');
  return retry[0];
}

function parseMethods(val) {
  if (Array.isArray(val)) return val;
  if (typeof val === 'string') {
    try {
      const parsed = JSON.parse(val);
      return Array.isArray(parsed) ? parsed : ['TELEBIRR_USSD', 'CBE', 'MPESA'];
    } catch {
      return ['TELEBIRR_USSD', 'CBE', 'MPESA'];
    }
  }
  return ['TELEBIRR_USSD', 'CBE', 'MPESA'];
}

async function getRuntimeSettings() {
  const row = await getRawRow();
  const apiKey = decryptSecret(row.arifpay_api_key_enc);
  const secretKey = decryptSecret(row.arifpay_secret_key_enc);
  const telegramBotToken = decryptSecret(row.telegram_bot_token_enc);
  const smsApiKey = decryptSecret(row.sms_api_key_enc);
  const mode = row.arifpay_mode || 'sandbox';
  const baseUrl = (row.arifpay_base_url || DEFAULT_BASE_URLS[mode] || DEFAULT_BASE_URLS.sandbox).replace(/\/+$/, '');

  return {
    arifpayApiKey: apiKey,
    hasArifpayApiKey: Boolean(apiKey),
    arifpaySecretKey: secretKey,
    hasArifpaySecretKey: Boolean(secretKey),
    arifpayMode: mode,
    arifpayBaseUrl: baseUrl,
    arifpayB2cUrl: row.arifpay_b2c_url || '',
    notifyUrl: row.notify_url || `${config.appBaseUrl}/api/payments/arifpay/webhook`,
    successUrl: row.success_url || `${config.appBaseUrl}/?payment=success`,
    cancelUrl: row.cancel_url || `${config.appBaseUrl}/?payment=cancel`,
    errorUrl: row.error_url || `${config.appBaseUrl}/?payment=error`,
    paymentMethods: parseMethods(row.payment_methods_json),
    escrowBankCode: row.escrow_bank_code || '',
    escrowAccountNumber: row.escrow_account_number || '',
    escrowAccountName: row.escrow_account_name || '',
    simulatorEnabled: Boolean(row.simulator_enabled),
    commissionPercent: Number(row.commission_percent ?? 8),
    slotLockMinutes: Number(row.slot_lock_minutes ?? 5),
    deliveryFeeAddis: Number(row.delivery_fee_addis ?? 60),
    deliveryFeeSebeta: Number(row.delivery_fee_sebeta ?? 95),
    maxDeliveryAttempts: Number(row.max_delivery_attempts ?? 2),
    maxOtpAttempts: Number(row.max_otp_attempts ?? 5),
    telegramBotToken,
    hasTelegramBotToken: Boolean(telegramBotToken),
    smsGatewayUrl: row.sms_gateway_url || '',
    smsApiKey,
    hasSmsApiKey: Boolean(smsApiKey),
    updatedAt: row.updated_at,
  };
}

async function getAdminSafeSettings() {
  const s = await getRuntimeSettings();
  return {
    has_arifpay_api_key: s.hasArifpayApiKey,
    arifpay_api_key_masked: maskSecret(s.arifpayApiKey),
    has_arifpay_secret_key: s.hasArifpaySecretKey,
    arifpay_secret_key_masked: maskSecret(s.arifpaySecretKey),
    arifpay_mode: s.arifpayMode,
    arifpay_base_url: s.arifpayBaseUrl,
    arifpay_b2c_url: s.arifpayB2cUrl,
    notify_url: s.notifyUrl,
    success_url: s.successUrl,
    cancel_url: s.cancelUrl,
    error_url: s.errorUrl,
    payment_methods: s.paymentMethods,
    escrow_bank_code: s.escrowBankCode,
    escrow_account_number: s.escrowAccountNumber,
    escrow_account_name: s.escrowAccountName,
    simulator_enabled: s.simulatorEnabled,
    commission_percent: s.commissionPercent,
    slot_lock_minutes: s.slotLockMinutes,
    delivery_fee_addis: s.deliveryFeeAddis,
    delivery_fee_sebeta: s.deliveryFeeSebeta,
    max_delivery_attempts: s.maxDeliveryAttempts,
    max_otp_attempts: s.maxOtpAttempts,
    has_telegram_bot_token: s.hasTelegramBotToken,
    telegram_bot_token_masked: maskSecret(s.telegramBotToken),
    sms_gateway_url: s.smsGatewayUrl,
    has_sms_api_key: s.hasSmsApiKey,
    sms_api_key_masked: maskSecret(s.smsApiKey),
    updated_at: s.updatedAt,
    catalog: {
      payment_methods: ALL_PAYMENT_METHODS,
      banks: SUPPORTED_BANKS,
      default_urls: DEFAULT_BASE_URLS,
    },
  };
}

async function getPublicConfig() {
  const s = await getRuntimeSettings();
  return {
    arifpay_configured: s.hasArifpayApiKey,
    arifpay_mode: s.arifpayMode,
    simulator_enabled: s.simulatorEnabled,
    payment_methods: ALL_PAYMENT_METHODS.filter((m) => s.paymentMethods.includes(m.code)),
    commission_percent: s.commissionPercent,
    slot_lock_minutes: s.slotLockMinutes,
    delivery_fees: {
      addis_ababa: s.deliveryFeeAddis,
      sebeta_hawas: s.deliveryFeeSebeta,
    },
    max_delivery_attempts: s.maxDeliveryAttempts,
    max_otp_attempts: s.maxOtpAttempts,
    banks: SUPPORTED_BANKS,
  };
}

async function updateSettings(payload, adminUserId) {
  const current = await getRawRow();

  const mode = ['sandbox', 'production', 'custom'].includes(payload.arifpay_mode)
    ? payload.arifpay_mode
    : current.arifpay_mode;

  let baseUrl = (payload.arifpay_base_url || '').trim().replace(/\/+$/, '');
  if (!baseUrl) {
    baseUrl = DEFAULT_BASE_URLS[mode] || current.arifpay_base_url || DEFAULT_BASE_URLS.sandbox;
  }
  if (!/^https?:\/\/.+/i.test(baseUrl)) {
    throw new Error('ArifPay Base URL must start with http:// or https://');
  }

  let apiKeyEnc = current.arifpay_api_key_enc;
  if (payload.clear_arifpay_api_key === true) {
    apiKeyEnc = null;
  } else if (typeof payload.arifpay_api_key === 'string' && payload.arifpay_api_key.trim().length > 0) {
    apiKeyEnc = encryptSecret(payload.arifpay_api_key.trim());
  }

  let secretKeyEnc = current.arifpay_secret_key_enc;
  if (payload.clear_arifpay_secret_key === true) {
    secretKeyEnc = null;
  } else if (typeof payload.arifpay_secret_key === 'string' && payload.arifpay_secret_key.trim().length > 0) {
    secretKeyEnc = encryptSecret(payload.arifpay_secret_key.trim());
  }

  let telegramEnc = current.telegram_bot_token_enc;
  if (payload.clear_telegram_bot_token === true) {
    telegramEnc = null;
  } else if (typeof payload.telegram_bot_token === 'string' && payload.telegram_bot_token.trim().length > 0) {
    telegramEnc = encryptSecret(payload.telegram_bot_token.trim());
  }

  let smsKeyEnc = current.sms_api_key_enc;
  if (payload.clear_sms_api_key === true) {
    smsKeyEnc = null;
  } else if (typeof payload.sms_api_key === 'string' && payload.sms_api_key.trim().length > 0) {
    smsKeyEnc = encryptSecret(payload.sms_api_key.trim());
  }

  const allowedMethodCodes = new Set(ALL_PAYMENT_METHODS.map((m) => m.code));
  const methods = Array.isArray(payload.payment_methods)
    ? payload.payment_methods.filter((c) => allowedMethodCodes.has(c))
    : parseMethods(current.payment_methods_json);

  const commissionPercent = Math.min(50, Math.max(0, Number(payload.commission_percent ?? current.commission_percent)));
  const slotLockMinutes = Math.min(15, Math.max(1, Math.round(Number(payload.slot_lock_minutes ?? current.slot_lock_minutes))));
  const deliveryFeeAddis = Math.max(0, Number(payload.delivery_fee_addis ?? current.delivery_fee_addis));
  const deliveryFeeSebeta = Math.max(0, Number(payload.delivery_fee_sebeta ?? current.delivery_fee_sebeta));
  const maxDeliveryAttempts = Math.min(5, Math.max(1, Math.round(Number(payload.max_delivery_attempts ?? current.max_delivery_attempts))));
  const maxOtpAttempts = Math.min(10, Math.max(3, Math.round(Number(payload.max_otp_attempts ?? current.max_otp_attempts))));

  await pool.query(
    `UPDATE payment_settings SET
      arifpay_api_key_enc = ?,
      arifpay_secret_key_enc = ?,
      arifpay_mode = ?,
      arifpay_base_url = ?,
      arifpay_b2c_url = ?,
      notify_url = ?,
      success_url = ?,
      cancel_url = ?,
      error_url = ?,
      payment_methods_json = ?,
      escrow_bank_code = ?,
      escrow_account_number = ?,
      escrow_account_name = ?,
      simulator_enabled = ?,
      commission_percent = ?,
      slot_lock_minutes = ?,
      delivery_fee_addis = ?,
      delivery_fee_sebeta = ?,
      max_delivery_attempts = ?,
      max_otp_attempts = ?,
      telegram_bot_token_enc = ?,
      sms_gateway_url = ?,
      sms_api_key_enc = ?,
      updated_by = ?
     WHERE id = 1`,
    [
      apiKeyEnc,
      secretKeyEnc,
      mode,
      baseUrl,
      (payload.arifpay_b2c_url ?? current.arifpay_b2c_url ?? '').trim() || null,
      (payload.notify_url ?? current.notify_url ?? '').trim() || null,
      (payload.success_url ?? current.success_url ?? '').trim() || null,
      (payload.cancel_url ?? current.cancel_url ?? '').trim() || null,
      (payload.error_url ?? current.error_url ?? '').trim() || null,
      JSON.stringify(methods.length ? methods : ['TELEBIRR_USSD']),
      (payload.escrow_bank_code ?? current.escrow_bank_code ?? '').trim() || null,
      (payload.escrow_account_number ?? current.escrow_account_number ?? '').trim() || null,
      (payload.escrow_account_name ?? current.escrow_account_name ?? '').trim() || null,
      payload.simulator_enabled !== undefined ? (payload.simulator_enabled ? 1 : 0) : current.simulator_enabled,
      commissionPercent,
      slotLockMinutes,
      deliveryFeeAddis,
      deliveryFeeSebeta,
      maxDeliveryAttempts,
      maxOtpAttempts,
      telegramEnc,
      (payload.sms_gateway_url ?? current.sms_gateway_url ?? '').trim() || null,
      smsKeyEnc,
      adminUserId || null,
    ]
  );

  return getAdminSafeSettings();
}

module.exports = {
  ALL_PAYMENT_METHODS,
  SUPPORTED_BANKS,
  DEFAULT_BASE_URLS,
  getRuntimeSettings,
  getAdminSafeSettings,
  getPublicConfig,
  updateSettings,
};
