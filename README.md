# Hibret Gebeya (ህብረት ገበያ) — Social Group-Buy Escrow Platform

Social group-buying e-commerce platform for **Addis Ababa & Sebeta Hawas, Ethiopia**, built as a **Telegram Mini-App & responsive bilingual (Amharic / English) Web App** with **ArifPay** (`telebirr`, CBE, M-Pesa, Awash, BOA) escrow holding, Delivery OTP auto-split payouts, automated expiry refunds, creator location distance matching, and role-based notifications.

> **Zero hardcoded API keys:** ArifPay API keys, Secret Key, Telegram Bot Token, and SMS credentials are **never** hardcoded in source code or `.env`. Add them through **Admin → ArifPay API Settings**; they are stored encrypted with **AES-256-GCM** inside MySQL `payment_settings`.

## Quick Start (Local + Free Telegram Mini-App Tunnel)

```bash
cd /home/ks/Documents/habesha-groupbuy
npm install
npm run init-db     # creates DB, schema, immutability triggers, sample catalog
./start.sh          # starts Node server + free Cloudflare HTTPS tunnel + registers @HabeshaGroupBuyBot webhook
```

Manual run:
```bash
npm start
# Optional free HTTPS tunnel for Telegram Mini-App:
~/.local/bin/cloudflared tunnel --url http://localhost:3080
```

## Demo Accounts

| Role | Identifier | Password |
| :--- | :--- | :--- |
| **Admin** | `admin@habeshagroupbuy.et` | `Admin@2026` |
| **Vendor** | `+251911000002` | `Vendor@2026` |
| **Rider** | `+251911000004` | `Rider@2026` |
| **Buyer** | `+251911000005` | `Buyer@2026` |

## ArifPay Integration (`https://developer.arifpay.net/docs`)

1. Sign in as **Admin → ArifPay API Settings**.
2. Choose **Sandbox** (`https://gateway.arifpay.org`) or **Production** (`https://gateway.arifpay.net`).
3. Paste your ArifPay API key (`x-arifpay-key`), click **Save Settings to MySQL**, then **Test ArifPay Connection**.
4. Optional: toggle **Enable Sandbox Webhook Simulator** for local end-to-end testing without charging real funds.

Implemented endpoints:
- `POST /api/checkout/session` (hosted checkout)
- `POST /api/checkout/telebirr-ussd/transfer/direct` & `POST /api/checkout/mpesa/transfer/direct`
- `GET /api/verify/transaction?uuid={sessionId}`, `GET /api/checkout/getSessionByNonce/{nonce}`, `POST /api/checkout/getSessionByTransactionId`
- `POST /api/checkout/b2b/acount/query` (bank inquiry) & `POST /api/wallet-tobank/transfer` (payout/refund)
- `POST /api/payments/arifpay/webhook` (raw JSON webhook returning `200 OK`, cross-verified via Verify API)

## Key Features

- **Customer App & Telegram Mini-App:** Amharic/English toggle, 4 categories (Food/Groceries with expiry date, Home Goods, Clothing/Shoes, Electronics with warranty), real studio WebP images (`<150 KB`), live countdown timers, **Near Me** creator location & Haversine distance sorting, deep-link photo previews (`?group=CODE` & `t.me/<bot>?start=group_CODE`), Delivery OTP display, dispute/freeze escrow button, receipt modal.
- **Vendor Portal:** Product upload with automatic WebP compression, Admin-approval gate, dispatchable order queue, ArifPay bank account inquiry, payout history.
- **Admin & Rider Terminal:** Encrypted ArifPay & Telegram settings, product approval queue, logistics state machine (`PICKED_UP → OUT_FOR_DELIVERY → SETTLED / RETURN_HOLD`), rate-limited 6-digit Delivery OTP verification (locks after 5 wrong tries), dispute resolution, failed-refund retry, vendor suspension, daily reconciliation report, immutable double-entry ledger, audit logs, one-click **CSV / Excel (`.xlsx`)** exports.
- **Role-Based Notifications:** Header bell badge (`🔔`), `<dialog>` Notification Center with unread/category filters & deep links, Telegram Bot + SMS fallback, and **Admin → Broadcast Alerts** targeting `all`, `customer`, `vendor`, `rider`, or `admin`.

## Production Deployment (Docker)

```bash
cp .env.example .env
# Edit .env with strong JWT_SECRET, SETTINGS_ENC_KEY, DB_PASSWORD, and your HTTPS APP_BASE_URL
docker compose up -d --build
```

## Automated Daily MySQL Backups

```bash
chmod +x scripts/backup-db.sh
./scripts/backup-db.sh
# Cron (daily at 02:00 UTC):
# 0 2 * * * /home/ks/Documents/habesha-groupbuy/scripts/backup-db.sh >> /var/log/hgb-backup.log 2>&1
```

## Verification Suite

```bash
npm test   # runs 9-part E2E & security test suite (race conditions, OTP lockout, ledger immutability, exports)
```
