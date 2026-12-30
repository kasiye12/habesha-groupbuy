const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const mysql = require('mysql2/promise');
const bcrypt = require('bcryptjs');
const config = require('../config/env');

async function generateDemoProductImage(filename, bgHex, accentHex, labelEn, labelAm) {
  const uploadsDir = path.resolve(__dirname, '../../public/uploads');
  fs.mkdirSync(uploadsDir, { recursive: true });
  const outPath = path.join(uploadsDir, filename);
  if (fs.existsSync(outPath)) return `/uploads/${filename}`;
  try {
    const sharp = require('sharp');
    const svg = `<svg width="640" height="480" xmlns="http://www.w3.org/2000/svg">
      <defs>
        <linearGradient id="g" x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stop-color="${bgHex}" />
          <stop offset="100%" stop-color="${accentHex}" />
        </linearGradient>
      </defs>
      <rect width="640" height="480" fill="url(#g)" />
      <circle cx="520" cy="110" r="110" fill="rgba(255,255,255,0.12)" />
      <circle cx="110" cy="390" r="140" fill="rgba(255,255,255,0.08)" />
      <rect x="44" y="44" width="160" height="38" rx="19" fill="rgba(0,0,0,0.28)" />
      <text x="124" y="69" font-family="DejaVu Sans, sans-serif" font-size="16" font-weight="700" fill="#ffffff" text-anchor="middle">GROUP BUY</text>
      <text x="320" y="232" font-family="DejaVu Sans, sans-serif" font-size="38" font-weight="700" fill="#ffffff" text-anchor="middle">${labelEn}</text>
      <text x="320" y="286" font-family="DejaVu Sans, sans-serif" font-size="24" fill="rgba(255,255,255,0.9)" text-anchor="middle">${labelAm}</text>
    </svg>`;
    await sharp(Buffer.from(svg)).webp({ quality: 82 }).toFile(outPath);
    return `/uploads/${filename}`;
  } catch (err) {
    return null;
  }
}

async function initDatabase({ seed = true } = {}) {
  const adminConn = await mysql.createConnection({
    host: config.db.host,
    port: config.db.port,
    user: config.db.user,
    password: config.db.password,
    multipleStatements: true,
    charset: 'utf8mb4',
  });

  await adminConn.query(
    `CREATE DATABASE IF NOT EXISTS \`${config.db.database}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;`
  );
  await adminConn.end();

  const conn = await mysql.createConnection({
    host: config.db.host,
    port: config.db.port,
    user: config.db.user,
    password: config.db.password,
    database: config.db.database,
    multipleStatements: true,
    charset: 'utf8mb4',
  });

  try {
    const schemaPath = path.join(__dirname, 'schema.sql');
    const schemaSql = fs.readFileSync(schemaPath, 'utf8');
    await conn.query(schemaSql);

    // Idempotent column migration for existing DBs (group creator location + coordinates)
    const groupCols = [
      ['location_name', 'VARCHAR(200) NULL AFTER status'],
      ['location_zone', 'VARCHAR(100) NULL AFTER location_name'],
      ['latitude', 'DECIMAL(10,7) NULL AFTER location_zone'],
      ['longitude', 'DECIMAL(10,7) NULL AFTER latitude'],
    ];
    for (const [colName, colDef] of groupCols) {
      const [exists] = await conn.query(
        `SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'group_buys' AND COLUMN_NAME = ?`,
        [config.db.database, colName]
      );
      if (exists.length === 0) {
        await conn.query(`ALTER TABLE group_buys ADD COLUMN ${colName} ${colDef}`);
      }
    }

    // Idempotent column migration for role-based Notification Center
    const notifCols = [
      ['target_role', "ENUM('customer', 'vendor', 'rider', 'admin') NULL AFTER user_id"],
      ['category', "ENUM('PAYMENT', 'GROUP', 'ORDER', 'DELIVERY', 'DISPUTE', 'APPROVAL', 'PAYOUT', 'REFUND', 'SYSTEM') NOT NULL DEFAULT 'SYSTEM' AFTER channel"],
      ['severity', "ENUM('info', 'success', 'warning', 'urgent') NOT NULL DEFAULT 'info' AFTER category"],
      ['title_am', 'VARCHAR(180) NULL AFTER title'],
      ['message_am', 'TEXT NULL AFTER message'],
      ['action_view', 'VARCHAR(40) NULL AFTER message_am'],
      ['action_tab', 'VARCHAR(40) NULL AFTER action_view'],
      ['entity_type', 'VARCHAR(40) NULL AFTER action_tab'],
      ['entity_id', 'VARCHAR(64) NULL AFTER entity_type'],
      ['is_read', 'TINYINT(1) NOT NULL DEFAULT 0 AFTER entity_id'],
      ['read_at', 'DATETIME NULL AFTER is_read'],
    ];
    for (const [colName, colDef] of notifCols) {
      const [exists] = await conn.query(
        `SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'notifications' AND COLUMN_NAME = ?`,
        [config.db.database, colName]
      );
      if (exists.length === 0) {
        await conn.query(`ALTER TABLE notifications ADD COLUMN ${colName} ${colDef}`);
      }
    }

    // Idempotent composite index migration for duplicate-join enforcement queries
    const extraIndexes = [
      ['orders', 'idx_orders_group_buyer', 'CREATE INDEX idx_orders_group_buyer ON orders (group_id, buyer_id, status)'],
      ['slot_reservations', 'idx_res_group_user', 'CREATE INDEX idx_res_group_user ON slot_reservations (group_id, user_id, status)'],
    ];
    for (const [tableName, indexName, createSql] of extraIndexes) {
      const [idxExists] = await conn.query(
        `SELECT INDEX_NAME FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND INDEX_NAME = ?`,
        [config.db.database, tableName, indexName]
      );
      if (idxExists.length === 0) {
        await conn.query(createSql);
      }
    }

    // Idempotent migrations for Section 5: Affiliate Worker & Customer Referral System
    await conn.query(
      `ALTER TABLE users MODIFY COLUMN role ENUM('customer', 'vendor', 'admin', 'rider', 'affiliate') NOT NULL DEFAULT 'customer'`
    );
    const userRefCols = [
      ['referral_code', 'VARCHAR(32) NULL UNIQUE AFTER telegram_username'],
      ['referred_by_user_id', 'BIGINT UNSIGNED NULL AFTER referral_code'],
    ];
    for (const [colName, colDef] of userRefCols) {
      const [exists] = await conn.query(
        `SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'users' AND COLUMN_NAME = ?`,
        [config.db.database, colName]
      );
      if (exists.length === 0) {
        await conn.query(`ALTER TABLE users ADD COLUMN ${colName} ${colDef}`);
      }
    }
    await conn.query(
      `ALTER TABLE ledger_entries MODIFY COLUMN account_code ENUM(
        'ESCROW_CASH','ESCROW_LIABILITY','PLATFORM_REVENUE','VENDOR_PAYABLE',
        'DELIVERY_FEE_REVENUE','REFUND_CLEARING',
        'AFFILIATE_COMMISSION_EXPENSE','AFFILIATE_PAYABLE',
        'CUSTOMER_REFERRAL_EXPENSE','CUSTOMER_REFERRAL_PAYABLE'
      ) NOT NULL`
    );
    await conn.query(
      `ALTER TABLE notifications MODIFY COLUMN target_role ENUM('customer', 'vendor', 'rider', 'admin', 'affiliate') NULL`
    );
    await conn.query(
      `ALTER TABLE notifications MODIFY COLUMN category ENUM(
        'PAYMENT','GROUP','ORDER','DELIVERY','DISPUTE','APPROVAL','PAYOUT','REFUND',
        'AFFILIATE','REFERRAL','COMMISSION','SYSTEM'
      ) NOT NULL DEFAULT 'SYSTEM'`
    );

    // Ensure singleton referral_settings row exists
    await conn.query(
      `INSERT IGNORE INTO referral_settings
       (id, customer_referral_enabled, customer_commission_percent, customer_commission_duration,
        customer_min_commission, customer_max_commission, customer_min_order_amount,
        affiliate_default_percent, affiliate_default_duration, min_withdrawal_amount,
        payout_mode, require_payment_verified, effective_from)
       VALUES (1, 1, 2.00, 'CONTINUOUS', 0.00, NULL, 0.00, 5.00, 'CONTINUOUS', 100.00, 'ADMIN_APPROVED', 1, NOW())`
    );

    // Backfill referral_code & wallet for every existing customer
    const [customersWithoutCode] = await conn.query(
      `SELECT id FROM users WHERE role = 'customer' AND (referral_code IS NULL OR referral_code = '')`
    );
    for (const c of customersWithoutCode) {
      const code = `CUS-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
      await conn.query(`UPDATE users SET referral_code = ? WHERE id = ? AND referral_code IS NULL`, [code, c.id]);
      await conn.query(`INSERT IGNORE INTO customer_referral_wallets (user_id) VALUES (?)`, [c.id]);
    }
    await conn.query(
      `INSERT IGNORE INTO customer_referral_wallets (user_id)
       SELECT id FROM users WHERE role = 'customer'`
    );

    // Idempotent migration: remove 2-zone ENUM limits so ANY map location is supported
    await conn.query(`ALTER TABLE users MODIFY COLUMN zone VARCHAR(100) NOT NULL DEFAULT 'addis_ababa'`);
    await conn.query(`ALTER TABLE group_buys MODIFY COLUMN location_name VARCHAR(200) NULL`);
    await conn.query(`ALTER TABLE group_buys MODIFY COLUMN location_zone VARCHAR(100) NULL`);
    await conn.query(`ALTER TABLE orders MODIFY COLUMN delivery_zone VARCHAR(100) NOT NULL DEFAULT 'addis_ababa'`);

    const userLocCols = [
      ['location_name', 'VARCHAR(200) NULL AFTER address'],
      ['latitude', 'DECIMAL(10,7) NULL AFTER location_name'],
      ['longitude', 'DECIMAL(10,7) NULL AFTER latitude'],
    ];
    for (const [colName, colDef] of userLocCols) {
      const [exists] = await conn.query(
        `SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'users' AND COLUMN_NAME = ?`,
        [config.db.database, colName]
      );
      if (exists.length === 0) {
        await conn.query(`ALTER TABLE users ADD COLUMN ${colName} ${colDef}`);
      }
    }

    const orderLocCols = [
      ['delivery_lat', 'DECIMAL(10,7) NULL AFTER delivery_fee'],
      ['delivery_lng', 'DECIMAL(10,7) NULL AFTER delivery_lat'],
    ];
    for (const [colName, colDef] of orderLocCols) {
      const [exists] = await conn.query(
        `SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'orders' AND COLUMN_NAME = ?`,
        [config.db.database, colName]
      );
      if (exists.length === 0) {
        await conn.query(`ALTER TABLE orders ADD COLUMN ${colName} ${colDef}`);
      }
    }

    // Install immutability triggers on double-entry ledger & audit logs
    const triggers = [
      {
        name: 'trg_ledger_no_update',
        sql: `CREATE TRIGGER trg_ledger_no_update BEFORE UPDATE ON ledger_entries FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'ledger_entries is immutable and cannot be updated';`,
      },
      {
        name: 'trg_ledger_no_delete',
        sql: `CREATE TRIGGER trg_ledger_no_delete BEFORE DELETE ON ledger_entries FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'ledger_entries is immutable and cannot be deleted';`,
      },
      {
        name: 'trg_audit_no_update',
        sql: `CREATE TRIGGER trg_audit_no_update BEFORE UPDATE ON audit_logs FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'audit_logs is immutable and cannot be updated';`,
      },
      {
        name: 'trg_audit_no_delete',
        sql: `CREATE TRIGGER trg_audit_no_delete BEFORE DELETE ON audit_logs FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'audit_logs is immutable and cannot be deleted';`,
      },
    ];

    for (const trg of triggers) {
      const [existing] = await conn.query(
        `SELECT TRIGGER_NAME FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = ? AND TRIGGER_NAME = ?`,
        [config.db.database, trg.name]
      );
      if (existing.length === 0) {
        await conn.query(trg.sql);
      }
    }

    // Ensure single payment_settings row exists (NO hardcoded API key!)
    await conn.query(
      `INSERT IGNORE INTO payment_settings
       (id, arifpay_api_key_enc, arifpay_secret_key_enc, arifpay_mode, arifpay_base_url,
        notify_url, success_url, cancel_url, error_url, payment_methods_json,
        simulator_enabled, commission_percent, slot_lock_minutes, delivery_fee_addis,
        delivery_fee_sebeta, max_delivery_attempts, max_otp_attempts)
       VALUES (1, NULL, NULL, 'sandbox', 'https://gateway.arifpay.org',
        ?, ?, ?, ?, ?,
        0, 8.00, 5, 60.00, 95.00, 2, 5)`,
      [
        `${config.appBaseUrl}/api/payments/arifpay/webhook`,
        `${config.appBaseUrl}/?payment=success`,
        `${config.appBaseUrl}/?payment=cancel`,
        `${config.appBaseUrl}/?payment=error`,
        JSON.stringify(['TELEBIRR_USSD', 'CBE', 'MPESA', 'AWASH', 'BOA']),
      ]
    );

    if (seed) {
      // Seed 4 core SRS categories
      const categories = [
        ['food_groceries', 'Food / Groceries', 'ምግብ / ግሮሰሪ', '🌾', 1, 0, 1],
        ['home_goods', 'Home Goods', 'የቤት ዕቃዎች', '🏠', 0, 0, 2],
        ['clothing_shoes', 'Clothing / Shoes', 'ልብስ / ጫማ', '👟', 0, 0, 3],
        ['electronics', 'Electronics', 'ኤሌክትሮኒክስ', '⚡', 0, 1, 4],
      ];
      for (const c of categories) {
        await conn.query(
          `INSERT IGNORE INTO categories (slug, name_en, name_am, icon, requires_expiry, requires_warranty, sort_order)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          c
        );
      }

      // Seed demo users only if empty
      const [[userCount]] = await conn.query('SELECT COUNT(*) AS cnt FROM users');
      if (userCount.cnt === 0) {
        const adminPass = await bcrypt.hash('Admin@2026', 10);
        const vendorPass = await bcrypt.hash('Vendor@2026', 10);
        const riderPass = await bcrypt.hash('Rider@2026', 10);
        const customerPass = await bcrypt.hash('Buyer@2026', 10);

        const [adminRes] = await conn.query(
          `INSERT INTO users (role, full_name, phone, email, password_hash, language, zone, address)
           VALUES ('admin', 'Platform Admin', '+251911000001', 'admin@habeshagroupbuy.et', ?, 'en', 'addis_ababa', 'Bole Sub-City, Addis Ababa')`,
          [adminPass]
        );
        const [vendor1Res] = await conn.query(
          `INSERT INTO users (role, full_name, phone, email, password_hash, language, zone, address, business_name, bank_short_code, bank_account_number, bank_account_name, telebirr_phone)
           VALUES ('vendor', 'Abebe Wholesale', '+251911000002', 'abebe@merkato.et', ?, 'am', 'addis_ababa', 'Merkato, Addis Ketema', 'Merkato Direct Wholesale', 'CBE', '1000123456789', 'Merkato Direct Wholesale PLC', '+251911000002')`,
          [vendorPass]
        );
        const [vendor2Res] = await conn.query(
          `INSERT INTO users (role, full_name, phone, email, password_hash, language, zone, address, business_name, bank_short_code, bank_account_number, bank_account_name, telebirr_phone)
           VALUES ('vendor', 'Selam Electronics', '+251911000003', 'selam@techhub.et', ?, 'am', 'sebeta_hawas', 'Sebeta Town Center', 'Selam Tech & Home', 'AWB', '01320123456700', 'Selam Tech Trading', '+251911000003')`,
          [vendorPass]
        );
        await conn.query(
          `INSERT INTO users (role, full_name, phone, email, password_hash, language, zone, address)
           VALUES ('rider', 'Dawit Delivery Rider', '+251911000004', 'rider@habeshagroupbuy.et', ?, 'am', 'addis_ababa', 'Mexico Square Hub')`,
          [riderPass]
        );
        const [buyer1Res] = await conn.query(
          `INSERT INTO users (role, full_name, phone, email, password_hash, telegram_id, telegram_username, language, zone, address)
           VALUES ('customer', 'Hanna Bekele', '+251911000005', 'hanna@example.et', ?, '100020001', 'hanna_addis', 'am', 'addis_ababa', 'Kazanchis, Kirkos')`,
          [customerPass]
        );
        await conn.query(
          `INSERT INTO users (role, full_name, phone, email, password_hash, telegram_id, telegram_username, language, zone, address)
           VALUES ('customer', 'Yonas Girma', '+251911000006', 'yonas@example.et', ?, '100020002', 'yonas_sebeta', 'am', 'sebeta_hawas', 'Sebeta Hawas, Alem Gena')`,
          [customerPass]
        );

        const [catRows] = await conn.query('SELECT id, slug FROM categories');
        const catMap = Object.fromEntries(catRows.map((r) => [r.slug, r.id]));

        const imgTeff = await generateDemoProductImage('teff_25kg.webp', '#14532d', '#b45309', 'Magna Teff 25kg', 'ነጭ ማኛ ጤፍ');
        const imgOil = await generateDemoProductImage('cooking_oil_5l.webp', '#92400e', '#ca8a04', 'Sunflower Oil 5L', 'የምግብ ዘይት 5 ሊትር');
        const imgCooker = await generateDemoProductImage('pressure_cooker.webp', '#1e3a5f', '#0f766e', 'Pressure Cooker 7L', 'የግፊት ማብሰያ');
        const imgShoes = await generateDemoProductImage('leather_shoes.webp', '#451a03', '#7c2d12', 'Addis Leather Shoes', 'የቆዳ ጫማ');
        const imgPower = await generateDemoProductImage('power_bank.webp', '#0f172a', '#2563eb', '20,000mAh Power Bank', 'ፓወር ባንክ');
        const imgKettle = await generateDemoProductImage('electric_kettle.webp', '#1f2937', '#059669', 'Electric Kettle 2L', 'ኤሌክትሪክ ማንቆርቆሪያ');

        const futureDate = (days) => {
          const d = new Date(Date.now() + days * 86400000);
          return d.toISOString().slice(0, 10);
        };
        const futureDateTime = (hours) => {
          const d = new Date(Date.now() + hours * 3600000);
          return d.toISOString().slice(0, 19).replace('T', ' ');
        };

        const productSeeds = [
          [
            vendor1Res.insertId, catMap.food_groceries,
            'Ada’a Magna White Teff (25 kg)', 'የአዳኣ ነጭ ማኛ ጤፍ (25 ኪ.ግ)',
            'Freshly harvested premium white Magna teff directly from Ada’a farmers. Clean, sifted, sealed sack.',
            'በቀጥታ ከአዳኣ ገበሬዎች የተሰበሰበ ንጹህ ነጭ ማኛ ጤፍ። በታሸገ 25 ኪ.ግ ከረጢት።',
            imgTeff, 80, 3950, 3290, 5, 24, futureDate(180), null, 'APPROVED',
          ],
          [
            vendor1Res.insertId, catMap.food_groceries,
            'Pure Sunflower Cooking Oil (5L)', 'ንጹህ የሱፍ ምግብ ዘይት (5 ሊትር)',
            'Refined cholesterol-free sunflower oil for family cooking. Sealed factory jerrycan.',
            'ለቤተሰብ ምግብ ማብሰያ ተስማሚ የሆነ የታሸገ የሱፍ ዘይት።',
            imgOil, 120, 1650, 1340, 5, 18, futureDate(240), null, 'APPROVED',
          ],
          [
            vendor1Res.insertId, catMap.home_goods,
            'Stainless Pressure Cooker (7L)', 'ስቴይንለስ ስቲል የግፊት ማብሰያ (7 ሊትር)',
            'Heavy-duty triple-safety valve pressure cooker suitable for stews, beans, and fast cooking.',
            'ለወጥ፣ ለባቄላና ለፈጣን ምግብ ማብሰያ የሚሆን ባለ 3 ደህንነት ቫልቭ ማብሰያ።',
            imgCooker, 45, 5400, 4250, 5, 36, null, null, 'APPROVED',
          ],
          [
            vendor1Res.insertId, catMap.clothing_shoes,
            'Handcrafted Ethiopian Leather Shoes', 'በእጅ የተሰራ የኢትዮጵያ ቆዳ ጫማ',
            'Genuine full-grain leather men’s/unisex oxford shoes made in Addis Ababa. Sizes 39–44.',
            'በአዲስ አበባ የተሰራ ኦሪጅናል የቆዳ ጫማ። ቁጥር 39–44።',
            imgShoes, 60, 3200, 2490, 10, 48, null, null, 'APPROVED',
          ],
          [
            vendor2Res.insertId, catMap.electronics,
            'Fast-Charge Power Bank 20,000mAh', 'ፈጣን ቻርጅ ፓወር ባንክ 20,000mAh',
            'Dual USB-C PD 22.5W fast charging power bank with LED indicator. Ideal for power outages.',
            'ሁለት USB-C PD 22.5W ፈጣን ቻርጅ ያለው ፓወር ባንክ።',
            imgPower, 90, 2850, 2150, 5, 24, null, 12, 'APPROVED',
          ],
          [
            vendor2Res.insertId, catMap.electronics,
            'Electric Glass Kettle (2.0L)', 'የኤሌክትሪክ ብርጭቆ ማንቆርቆሪያ (2.0 ሊትር)',
            'Rapid-boil 2200W kettle with auto shut-off and boil-dry protection.',
            'በፍጥነት የሚያፈላ 2200W ኤሌክትሪክ ማንቆርቆሪያ።',
            imgKettle, 70, 2100, 1590, 5, 24, null, 6, 'PENDING_APPROVAL',
          ],
        ];

        const productIds = [];
        for (const p of productSeeds) {
          const [res] = await conn.query(
            `INSERT INTO products
             (vendor_id, category_id, title_en, title_am, description_en, description_am, image_path,
              stock_qty, regular_price, group_price, target_group_size, group_duration_hours,
              expiry_date, warranty_months, approval_status, approved_by, approved_at, is_active)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
            [
              p[0], p[1], p[2], p[3], p[4], p[5], p[6], p[7], p[8], p[9], p[10], p[11], p[12], p[13], p[14],
              p[14] === 'APPROVED' ? adminRes.insertId : null,
              p[14] === 'APPROVED' ? new Date() : null,
            ]
          );
          productIds.push(res.insertId);
        }

        // Open demo groups with distinct Addis Ababa & Sebeta Hawas creator locations
        const groups = [
          [`GRP-${crypto.randomBytes(3).toString('hex').toUpperCase()}`, productIds[0], buyer1Res.insertId, 5, 3, 0, 'OPEN', 'Kazanchis, Kirkos', 'addis_ababa', 9.0155, 38.7654, futureDateTime(14)],
          [`GRP-${crypto.randomBytes(3).toString('hex').toUpperCase()}`, productIds[1], buyer1Res.insertId, 5, 2, 0, 'OPEN', 'Bole Medhanialem', 'addis_ababa', 8.9977, 38.7868, futureDateTime(10)],
          [`GRP-${crypto.randomBytes(3).toString('hex').toUpperCase()}`, productIds[2], buyer1Res.insertId, 5, 4, 0, 'OPEN', 'Megenagna, Yeka', 'addis_ababa', 9.0205, 38.8011, futureDateTime(6)],
          [`GRP-${crypto.randomBytes(3).toString('hex').toUpperCase()}`, productIds[4], buyer1Res.insertId, 5, 1, 0, 'OPEN', 'Alem Gena, Sebeta Hawas', 'sebeta_hawas', 8.9367, 38.6658, futureDateTime(20)],
        ];
        for (const g of groups) {
          await conn.query(
            `INSERT INTO group_buys (code, product_id, creator_id, target_size, paid_count, locked_count, status, location_name, location_zone, latitude, longitude, expires_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            g
          );
        }

        await conn.query(
          `INSERT INTO audit_logs (actor_id, actor_role, action, entity_type, entity_id, details_json)
           VALUES (?, 'system', 'DATABASE_SEEDED', 'system', 'init', ?)`,
          [adminRes.insertId, JSON.stringify({ note: 'Initial Ethiopian group-buy schema & sample catalog seeded. No ArifPay API key hardcoded.' })]
        );
      }
    }
  } finally {
    await conn.end();
  }
}

if (require.main === module) {
  initDatabase({ seed: true })
    .then(() => {
      console.log('Database initialized and seeded successfully.');
      process.exit(0);
    })
    .catch((err) => {
      console.error('Database init failed:', err);
      process.exit(1);
    });
}

module.exports = { initDatabase };
