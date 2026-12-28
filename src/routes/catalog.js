const express = require('express');
const fs = require('fs');
const path = require('path');
const { pool } = require('../db/pool');
const { ETHIOPIA_LOCATIONS, isValidCoord, attachDistance } = require('../services/geoService');

const publicDir = path.resolve(__dirname, '../../public');
function versionedImage(imagePath) {
  if (!imagePath || typeof imagePath !== 'string' || !imagePath.startsWith('/uploads/')) return imagePath;
  try {
    const clean = imagePath.split('?')[0];
    const stat = fs.statSync(path.join(publicDir, clean));
    return `${clean}?v=${Math.floor(stat.mtimeMs / 1000)}`;
  } catch {
    return imagePath;
  }
}

const router = express.Router();

router.get('/locations/presets', (_req, res) => {
  res.json({ locations: ETHIOPIA_LOCATIONS });
});

router.get('/categories', async (_req, res) => {
  try {
    const [rows] = await pool.query(
      `SELECT id, slug, name_en, name_am, icon, requires_expiry, requires_warranty
       FROM categories ORDER BY sort_order ASC`
    );
    res.json({ categories: rows });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/products', async (req, res) => {
  try {
    const { category, q, lat, lng } = req.query;
    const hasUserLoc = isValidCoord(lat, lng);
    const params = [];
    let where = `p.approval_status = 'APPROVED' AND p.is_active = 1 AND u.vendor_status = 'active'`;

    if (category && category !== 'all') {
      where += ' AND c.slug = ?';
      params.push(String(category));
    }
    if (q && String(q).trim()) {
      where += ' AND (p.title_en LIKE ? OR p.title_am LIKE ? OR p.description_en LIKE ? OR p.description_am LIKE ?)';
      const like = `%${String(q).trim()}%`;
      params.push(like, like, like, like);
    }

    const [products] = await pool.query(
      `SELECT p.id, p.title_en, p.title_am, p.description_en, p.description_am, p.image_path,
              p.stock_qty, p.regular_price, p.group_price, p.target_group_size, p.group_duration_hours,
              p.expiry_date, p.warranty_months,
              c.slug AS category_slug, c.name_en AS category_name_en, c.name_am AS category_name_am, c.icon AS category_icon,
              u.business_name AS vendor_name, u.zone AS vendor_zone
       FROM products p
       JOIN categories c ON c.id = p.category_id
       JOIN users u ON u.id = p.vendor_id
       WHERE ${where}
       ORDER BY p.id DESC`,
      params
    );

    const productIds = products.map((p) => p.id);
    let groupsByProduct = {};
    if (productIds.length > 0) {
      const [groups] = await pool.query(
        `SELECT g.id, g.code, g.product_id, g.target_size, g.paid_count,
                g.location_name, g.location_zone, g.latitude, g.longitude,
                (SELECT COUNT(*) FROM slot_reservations sr
                 WHERE sr.group_id = g.id AND sr.status = 'LOCKED' AND sr.expires_at > NOW()) AS active_locked_count,
                g.status, g.expires_at,
                u.full_name AS creator_name, u.zone AS creator_zone, u.address AS creator_address
         FROM group_buys g
         JOIN users u ON u.id = g.creator_id
         WHERE g.product_id IN (?) AND g.status = 'OPEN' AND g.expires_at > NOW()
         ORDER BY g.expires_at ASC`,
        [productIds]
      );
      for (const g of groups) {
        g.active_locked_count = Number(g.active_locked_count || 0);
        g.slots_remaining = Math.max(0, Number(g.target_size) - Number(g.paid_count) - g.active_locked_count);
        g.image_path = versionedImage(g.image_path);
      g.location_name = g.location_name || g.creator_address || (g.location_zone === 'sebeta_hawas' || g.creator_zone === 'sebeta_hawas' ? 'Sebeta Hawas' : 'Addis Ababa');
        g.location_zone = g.location_zone || g.creator_zone || 'addis_ababa';
        attachDistance(g, lat, lng);
        if (!groupsByProduct[g.product_id]) groupsByProduct[g.product_id] = [];
        groupsByProduct[g.product_id].push(g);
      }
      if (hasUserLoc) {
        for (const pid of Object.keys(groupsByProduct)) {
          groupsByProduct[pid].sort((a, b) => {
            const da = a.distance_km === null ? Number.POSITIVE_INFINITY : a.distance_km;
            const db = b.distance_km === null ? Number.POSITIVE_INFINITY : b.distance_km;
            return da - db;
          });
        }
      }
    }

    const items = products.map((p) => {
      const openGroups = groupsByProduct[p.id] || [];
      const discountPct = p.regular_price > 0
        ? Math.round(((Number(p.regular_price) - Number(p.group_price)) / Number(p.regular_price)) * 100)
        : 0;
      const nearestGroupKm = openGroups.length && openGroups[0].distance_km !== null ? openGroups[0].distance_km : null;
      return {
        ...p,
        image_path: versionedImage(p.image_path),
        discount_percent: discountPct,
        nearest_group_km: nearestGroupKm,
        open_groups: openGroups,
      };
    });

    res.json({ products: items });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/products/:id', async (req, res) => {
  try {
    const { lat, lng } = req.query;
    const [[product]] = await pool.query(
      `SELECT p.*, c.slug AS category_slug, c.name_en AS category_name_en, c.name_am AS category_name_am, c.icon AS category_icon,
              u.business_name AS vendor_name, u.zone AS vendor_zone
       FROM products p
       JOIN categories c ON c.id = p.category_id
       JOIN users u ON u.id = p.vendor_id
       WHERE p.id = ? AND p.approval_status = 'APPROVED' AND p.is_active = 1`,
      [req.params.id]
    );
    if (!product) return res.status(404).json({ error: 'Product not found' });

    const [groups] = await pool.query(
      `SELECT g.id, g.code, g.product_id, g.target_size, g.paid_count,
              g.location_name, g.location_zone, g.latitude, g.longitude,
              (SELECT COUNT(*) FROM slot_reservations sr
               WHERE sr.group_id = g.id AND sr.status = 'LOCKED' AND sr.expires_at > NOW()) AS active_locked_count,
              g.status, g.expires_at, u.full_name AS creator_name, u.zone AS creator_zone, u.address AS creator_address
       FROM group_buys g
       JOIN users u ON u.id = g.creator_id
       WHERE g.product_id = ? AND g.status = 'OPEN' AND g.expires_at > NOW()
       ORDER BY g.expires_at ASC`,
      [product.id]
    );
    for (const g of groups) {
      g.active_locked_count = Number(g.active_locked_count || 0);
      g.slots_remaining = Math.max(0, Number(g.target_size) - Number(g.paid_count) - g.active_locked_count);
      g.image_path = versionedImage(g.image_path);
      g.location_name = g.location_name || g.creator_address || (g.location_zone === 'sebeta_hawas' || g.creator_zone === 'sebeta_hawas' ? 'Sebeta Hawas' : 'Addis Ababa');
      g.location_zone = g.location_zone || g.creator_zone || 'addis_ababa';
      attachDistance(g, lat, lng);
    }
    if (isValidCoord(lat, lng)) {
      groups.sort((a, b) => {
        const da = a.distance_km === null ? Number.POSITIVE_INFINITY : a.distance_km;
        const db = b.distance_km === null ? Number.POSITIVE_INFINITY : b.distance_km;
        return da - db;
      });
    }

    res.json({ product: { ...product, image_path: versionedImage(product.image_path), open_groups: groups } });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/groups', async (req, res) => {
  try {
    const { lat, lng, sort } = req.query;
    const hasUserLoc = isValidCoord(lat, lng);
    const [groups] = await pool.query(
      `SELECT g.id, g.code, g.product_id, g.target_size, g.paid_count,
              g.location_name, g.location_zone, g.latitude, g.longitude,
              (SELECT COUNT(*) FROM slot_reservations sr
               WHERE sr.group_id = g.id AND sr.status = 'LOCKED' AND sr.expires_at > NOW()) AS active_locked_count,
              g.status, g.expires_at,
              p.title_en, p.title_am, p.image_path, p.regular_price, p.group_price,
              p.expiry_date, p.warranty_months, p.target_group_size, p.group_duration_hours,
              c.slug AS category_slug, c.name_en AS category_name_en, c.name_am AS category_name_am, c.icon AS category_icon,
              u.full_name AS creator_name, u.zone AS creator_zone, u.address AS creator_address,
              v.business_name AS vendor_name
       FROM group_buys g
       JOIN products p ON p.id = g.product_id
       JOIN categories c ON c.id = p.category_id
       JOIN users u ON u.id = g.creator_id
       JOIN users v ON v.id = p.vendor_id
       WHERE g.status = 'OPEN' AND g.expires_at > NOW() AND p.approval_status = 'APPROVED' AND p.is_active = 1 AND v.vendor_status = 'active'
       ORDER BY (g.target_size - g.paid_count) ASC, g.expires_at ASC
       LIMIT 60`
    );
    const items = groups.map((g) => {
      g.active_locked_count = Number(g.active_locked_count || 0);
      g.slots_remaining = Math.max(0, Number(g.target_size) - Number(g.paid_count) - g.active_locked_count);
      g.discount_percent = g.regular_price > 0
        ? Math.round(((Number(g.regular_price) - Number(g.group_price)) / Number(g.regular_price)) * 100)
        : 0;
      g.image_path = versionedImage(g.image_path);
      g.location_name = g.location_name || g.creator_address || (g.location_zone === 'sebeta_hawas' || g.creator_zone === 'sebeta_hawas' ? 'Sebeta Hawas' : 'Addis Ababa');
      g.location_zone = g.location_zone || g.creator_zone || 'addis_ababa';
      attachDistance(g, lat, lng);
      return g;
    });

    if (hasUserLoc && sort === 'nearest') {
      items.sort((a, b) => {
        const da = a.distance_km === null ? Number.POSITIVE_INFINITY : a.distance_km;
        const db = b.distance_km === null ? Number.POSITIVE_INFINITY : b.distance_km;
        return da - db;
      });
    }

    res.json({ groups: items, user_location_used: hasUserLoc });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/groups/:code', async (req, res) => {
  try {
    const { lat, lng } = req.query;
    const [[group]] = await pool.query(
      `SELECT g.*, p.title_en, p.title_am, p.image_path, p.regular_price, p.group_price,
              p.expiry_date, p.warranty_months,
              u.full_name AS creator_name, u.zone AS creator_zone, u.address AS creator_address,
              (SELECT COUNT(*) FROM slot_reservations sr
               WHERE sr.group_id = g.id AND sr.status = 'LOCKED' AND sr.expires_at > NOW()) AS active_locked_count
       FROM group_buys g
       JOIN products p ON p.id = g.product_id
       JOIN users u ON u.id = g.creator_id
       WHERE g.code = ? LIMIT 1`,
      [req.params.code]
    );
    if (!group) return res.status(404).json({ error: 'Group not found' });
    group.image_path = versionedImage(group.image_path);
    group.active_locked_count = Number(group.active_locked_count || 0);
    group.slots_remaining = Math.max(0, Number(group.target_size) - Number(group.paid_count) - group.active_locked_count);
    group.location_name = group.location_name || group.creator_address || (group.location_zone === 'sebeta_hawas' || group.creator_zone === 'sebeta_hawas' ? 'Sebeta Hawas' : 'Addis Ababa');
    group.location_zone = group.location_zone || group.creator_zone || 'addis_ababa';
    attachDistance(group, lat, lng);
    res.json({ group });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
