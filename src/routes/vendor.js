const express = require('express');
const path = require('path');
const fs = require('fs');
const multer = require('multer');
const sharp = require('sharp');
const { pool } = require('../db/pool');
const { authenticate, requireRole } = require('../middleware/auth');
const { logAudit } = require('../services/auditService');
const { sendNotification, notifyRole } = require('../services/notificationService');
const arifpay = require('../services/arifpayClient');

const router = express.Router();
router.use('/vendor', authenticate, requireRole('vendor', 'admin'));

const uploadsDir = path.resolve(__dirname, '../../public/uploads');
fs.mkdirSync(uploadsDir, { recursive: true });

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 8 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (/^image\/(jpeg|jpg|png|webp|gif)$/i.test(file.mimetype)) cb(null, true);
    else cb(new Error('Only image files (JPG, PNG, WebP, GIF) are allowed.'));
  },
});

/**
 * Auto-compress uploaded vendor images to WebP (< 150 KB target for Ethiopian 3G/4G networks).
 */
async function compressToWebp(buffer) {
  const filename = `prod-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.webp`;
  const outPath = path.join(uploadsDir, filename);
  let quality = 78;
  let width = 720;
  let out = await sharp(buffer)
    .resize({ width, withoutEnlargement: true })
    .webp({ quality })
    .toBuffer();

  while (out.length > 150 * 1024 && quality >= 38) {
    quality -= 12;
    width = Math.max(420, width - 80);
    out = await sharp(buffer)
      .resize({ width, withoutEnlargement: true })
      .webp({ quality })
      .toBuffer();
  }
  await fs.promises.writeFile(outPath, out);
  return { imagePath: `/uploads/${filename}`, sizeBytes: out.length };
}

router.get('/vendor/dashboard', async (req, res) => {
  try {
    const vendorFilter = req.user.role === 'admin' && req.query.vendor_id
      ? Number(req.query.vendor_id)
      : req.user.id;

    const [[stats]] = await pool.query(
      `SELECT
        (SELECT COUNT(*) FROM products WHERE vendor_id = ?) AS total_products,
        (SELECT COUNT(*) FROM products WHERE vendor_id = ? AND approval_status = 'APPROVED') AS approved_products,
        (SELECT COUNT(*) FROM products WHERE vendor_id = ? AND approval_status = 'PENDING_APPROVAL') AS pending_products,
        (SELECT COUNT(*) FROM orders WHERE vendor_id = ? AND status IN ('CONFIRMED_FOR_DISPATCH','PICKED_UP','OUT_FOR_DELIVERY')) AS ready_to_dispatch,
        (SELECT COALESCE(SUM(items_subtotal),0) FROM orders WHERE vendor_id = ? AND status IN ('ESCROW_HELD','CONFIRMED_FOR_DISPATCH','PICKED_UP','OUT_FOR_DELIVERY','DISPUTED')) AS escrow_pending_amount,
        (SELECT COALESCE(SUM(net_amount),0) FROM vendor_payouts WHERE vendor_id = ?) AS total_earned_net,
        (SELECT COALESCE(SUM(commission_amount),0) FROM vendor_payouts WHERE vendor_id = ?) AS total_commission_paid`,
      [vendorFilter, vendorFilter, vendorFilter, vendorFilter, vendorFilter, vendorFilter, vendorFilter]
    );
    res.json({ stats });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/vendor/products', async (req, res) => {
  try {
    const isAdmin = req.user.role === 'admin';
    const [rows] = await pool.query(
      `SELECT p.*, c.name_en AS category_name_en, c.name_am AS category_name_am, c.slug AS category_slug
       FROM products p JOIN categories c ON c.id = p.category_id
       ${isAdmin ? '' : 'WHERE p.vendor_id = ?'}
       ORDER BY p.id DESC`,
      isAdmin ? [] : [req.user.id]
    );
    res.json({ products: rows });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/vendor/products', upload.single('image'), async (req, res) => {
  try {
    if (req.user.role === 'vendor' && req.user.vendor_status === 'suspended') {
      return res.status(403).json({ error: 'Your vendor account is suspended. Contact Admin.' });
    }
    const {
      category_id, title_en, title_am, description_en, description_am,
      stock_qty, regular_price, group_price, target_group_size, group_duration_hours,
      expiry_date, warranty_months,
    } = req.body || {};

    if (!category_id || !title_en || !regular_price || !group_price) {
      return res.status(400).json({ error: 'Category, English title, regular price, and group price are required.' });
    }
    if (Number(group_price) >= Number(regular_price)) {
      return res.status(400).json({ error: 'Group wholesale price must be lower than regular price.' });
    }

    const [[cat]] = await pool.query('SELECT * FROM categories WHERE id = ?', [Number(category_id)]);
    if (!cat) return res.status(400).json({ error: 'Invalid category.' });
    if (cat.requires_expiry && !expiry_date) {
      return res.status(400).json({ error: 'Expiry date is required for Food / Groceries products.' });
    }
    if (cat.requires_warranty && !warranty_months) {
      return res.status(400).json({ error: 'Warranty period (months) is required for Electronics products.' });
    }

    let imagePath = null;
    let imageSizeBytes = null;
    if (req.file) {
      const compressed = await compressToWebp(req.file.buffer);
      imagePath = compressed.imagePath;
      imageSizeBytes = compressed.sizeBytes;
    }

    const [ins] = await pool.query(
      `INSERT INTO products
       (vendor_id, category_id, title_en, title_am, description_en, description_am, image_path,
        stock_qty, regular_price, group_price, target_group_size, group_duration_hours,
        expiry_date, warranty_months, approval_status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING_APPROVAL')`,
      [
        req.user.id,
        cat.id,
        String(title_en).trim(),
        String(title_am || title_en).trim(),
        description_en || null,
        description_am || description_en || null,
        imagePath,
        Math.max(0, Number(stock_qty || 0)),
        Number(regular_price),
        Number(group_price),
        Math.min(100, Math.max(2, Number(target_group_size || 5))),
        Math.min(168, Math.max(1, Number(group_duration_hours || 24))),
        expiry_date || null,
        warranty_months ? Number(warranty_months) : null,
      ]
    );

    await logAudit({
      actorId: req.user.id,
      actorRole: req.user.role,
      action: 'VENDOR_PRODUCT_SUBMITTED',
      entityType: 'product',
      entityId: ins.insertId,
      ipAddress: req.ip,
      details: { title_en, regular_price, group_price, image_webp_bytes: imageSizeBytes },
    });

    await sendNotification({
      userId: req.user.id,
      category: 'APPROVAL',
      severity: 'info',
      title: 'Product Submitted for Approval',
      titleAm: 'ምርትዎ ለማረጋገጫ ቀርቧል',
      message: `"${title_en}" (${group_price} ETB group price) is awaiting Admin review.`,
      actionView: 'vendor',
      entityType: 'product',
      entityId: ins.insertId,
    });
    await notifyRole('admin', {
      category: 'APPROVAL',
      severity: 'info',
      title: 'New Product Pending Approval',
      titleAm: 'አዲስ ምርት ማረጋገጫ ይጠብቃል',
      message: `"${title_en}" submitted by ${req.user.business_name || req.user.full_name} (Group: ${group_price} ETB vs Regular: ${regular_price} ETB).`,
      actionView: 'admin',
      actionTab: 'approvals',
      entityType: 'product',
      entityId: ins.insertId,
    });

    const [[product]] = await pool.query('SELECT * FROM products WHERE id = ?', [ins.insertId]);
    res.status(201).json({ product, image_size_bytes: imageSizeBytes });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.put('/vendor/products/:id', upload.single('image'), async (req, res) => {
  try {
    const [[existing]] = await pool.query('SELECT * FROM products WHERE id = ?', [req.params.id]);
    if (!existing) return res.status(404).json({ error: 'Product not found' });
    if (req.user.role !== 'admin' && existing.vendor_id !== req.user.id) {
      return res.status(403).json({ error: 'Not authorized' });
    }

    let imagePath = existing.image_path;
    if (req.file) {
      const compressed = await compressToWebp(req.file.buffer);
      imagePath = compressed.imagePath;
    }

    const body = req.body || {};
    const priceChanged =
      (body.group_price !== undefined && Number(body.group_price) !== Number(existing.group_price)) ||
      (body.regular_price !== undefined && Number(body.regular_price) !== Number(existing.regular_price));

    await pool.query(
      `UPDATE products SET
        title_en = COALESCE(?, title_en),
        title_am = COALESCE(?, title_am),
        description_en = COALESCE(?, description_en),
        description_am = COALESCE(?, description_am),
        image_path = ?,
        stock_qty = COALESCE(?, stock_qty),
        regular_price = COALESCE(?, regular_price),
        group_price = COALESCE(?, group_price),
        expiry_date = COALESCE(?, expiry_date),
        warranty_months = COALESCE(?, warranty_months),
        approval_status = IF(? AND ? != 'admin', 'PENDING_APPROVAL', approval_status)
       WHERE id = ?`,
      [
        body.title_en || null,
        body.title_am || null,
        body.description_en || null,
        body.description_am || null,
        imagePath,
        body.stock_qty !== undefined ? Number(body.stock_qty) : null,
        body.regular_price !== undefined ? Number(body.regular_price) : null,
        body.group_price !== undefined ? Number(body.group_price) : null,
        body.expiry_date || null,
        body.warranty_months !== undefined ? Number(body.warranty_months) : null,
        priceChanged ? 1 : 0,
        req.user.role,
        existing.id,
      ]
    );
    const [[updated]] = await pool.query('SELECT * FROM products WHERE id = ?', [existing.id]);
    res.json({ product: updated });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/vendor/orders', async (req, res) => {
  try {
    const isAdmin = req.user.role === 'admin';
    const [rows] = await pool.query(
      `SELECT o.id, o.order_number, o.group_id, o.product_id, o.quantity, o.items_subtotal,
              o.commission_rate, o.commission_amount, o.vendor_payout_amount, o.delivery_zone,
              o.delivery_fee, o.total_amount, o.delivery_address, o.status, o.delivery_attempts,
              o.otp_locked, o.created_at, o.paid_at, o.confirmed_at, o.settled_at,
              p.title_en, p.title_am, g.code AS group_code, g.status AS group_status,
              g.paid_count, g.target_size, b.full_name AS buyer_name, b.phone AS buyer_phone
       FROM orders o
       JOIN products p ON p.id = o.product_id
       JOIN group_buys g ON g.id = o.group_id
       JOIN users b ON b.id = o.buyer_id
       ${isAdmin ? '' : 'WHERE o.vendor_id = ?'}
       ORDER BY o.id DESC LIMIT 200`,
      isAdmin ? [] : [req.user.id]
    );
    res.json({ orders: rows });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/vendor/payouts', async (req, res) => {
  try {
    const isAdmin = req.user.role === 'admin';
    const [rows] = await pool.query(
      `SELECT vp.*, o.order_number, u.business_name AS vendor_name
       FROM vendor_payouts vp
       JOIN orders o ON o.id = vp.order_id
       JOIN users u ON u.id = vp.vendor_id
       ${isAdmin ? '' : 'WHERE vp.vendor_id = ?'}
       ORDER BY vp.id DESC LIMIT 200`,
      isAdmin ? [] : [req.user.id]
    );
    res.json({ payouts: rows });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * Verify vendor destination bank account using ArifPay Account Inquiry API
 * POST /api/checkout/b2b/acount/query?accountNumber=...&shortCodes=...
 */
router.post('/vendor/verify-bank', async (req, res) => {
  try {
    const { account_number, bank_short_code } = req.body || {};
    if (!account_number || !bank_short_code) {
      return res.status(400).json({ error: 'account_number and bank_short_code are required.' });
    }
    const result = await arifpay.queryBankAccount(String(account_number).trim(), String(bank_short_code).trim());
    res.json(result);
  } catch (err) {
    res.status(err.statusCode || 502).json({ error: err.message });
  }
});

module.exports = router;
