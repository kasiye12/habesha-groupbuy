const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const dotenv = require('dotenv');

const rootDir = path.resolve(__dirname, '../..');
const envPath = path.join(rootDir, '.env');

if (fs.existsSync(envPath)) {
  dotenv.config({ path: envPath });
} else {
  dotenv.config();
}

function getOrWarn(name, fallback) {
  if (process.env[name]) return process.env[name];
  if (fallback !== undefined) return fallback;
  return '';
}

const config = {
  port: Number(process.env.PORT || 3080),
  nodeEnv: process.env.NODE_ENV || 'development',
  appBaseUrl: (process.env.APP_BASE_URL || `http://localhost:${process.env.PORT || 3080}`).replace(/\/+$/, ''),
  db: {
    host: getOrWarn('DB_HOST', '127.0.0.1'),
    port: Number(process.env.DB_PORT || 3306),
    user: getOrWarn('DB_USER', 'root'),
    password: getOrWarn('DB_PASSWORD', ''),
    database: getOrWarn('DB_NAME', 'habesha_groupbuy'),
  },
  jwtSecret: getOrWarn('JWT_SECRET', crypto.randomBytes(32).toString('hex')),
  settingsEncKey: getOrWarn('SETTINGS_ENC_KEY', ''),
};

if (!config.settingsEncKey) {
  console.warn('[config] SETTINGS_ENC_KEY is not set; generating ephemeral key for this process only.');
  config.settingsEncKey = crypto.randomBytes(32).toString('hex');
}

module.exports = config;
