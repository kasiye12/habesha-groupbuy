const express = require('express');
const fs = require('fs');
const path = require('path');
const { pool } = require('../db/pool');
const { authenticate, optionalAuth } = require('../middleware/auth');
const { ETHIOPIA_LOCATIONS, isValidCoord, attachDistance, searchPlaces, reverseGeocode } = require('../services/geoService');

function firstGrapheme(str) {
  const chars = Array.from(String(str || '').trim());
  return chars.length ? chars[0] : '';
}

function maskDisplayName(fullName) {
  const parts = String(fullName || '').trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return 'Member';
  if (parts.length === 1) return parts[0];
  const lastInitial = firstGrapheme(parts[parts.length - 1]);
  return `${parts[0]} ${lastInitial.toUpperCase()}.`;
}

function getInitials(fullName) {
  const parts = String(fullName || '').trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return 'M';
  if (parts.length === 1) return Array.from(parts[0]).slice(0, 2).join('').toUpperCase();
  return `${firstGrapheme(parts[0])}${firstGrapheme(parts[parts.length - 1])}`.toUpperCase();
}

function maskPhone(phone) {
  const s = String(phone || '').trim();
  if (s.length <= 4) return '••••';
  return `${s.slice(0, 4)}••••${s.slice(-2)}`;
}

function mapMemberStatus(orderStatus) {
  const s = String(orderStatus || '');
  switch (s) {
    case 'PENDING_PAYMENT':
      return { code: 'PAYING', label_en: 'Paying…', label_am: 'በክፍያ ላይ', tone: 'warn', is_paid: false };
    case 'ESCROW_HELD':
      return { code: 'PAID_ESCROW', label_en: 'Paid · Escrow', label_am: 'ተከፍሏል · ኤስክሮው', tone: 'ok', is_paid: true };
    case 'CONFIRMED_FOR_DISPATCH':
      return { code: 'CONFIRMED', label_en: 'Group Filled', label_am: 'ቡድን ተሞልቷል', tone: 'info', is_paid: true };
    case 'PICKED_UP':
    case 'OUT_FOR_DELIVERY':
      return { code: 'IN_DELIVERY', label_en: 'In Delivery', label_am: 'በመድረስ ላይ', tone: 'info', is_paid: true };
    case 'SETTLED':
      return { code: 'DELIVERED', label_en: 'Delivered', label_am: 'ደርሷል', tone: 'ok', is_paid: true };
    case 'FAILED_ATTEMPT':
    case 'RETURN_HOLD':
      return { code: 'DELIVERY_RETRY', label_en: 'Retry Delivery', label_am: 'ድጋሚ ማድረስ', tone: 'warn', is_paid: true };
    case 'DISPUTED':
      return { code: 'DISPUTED', label_en: 'Under Review', label_am: 'በግምገማ ላይ', tone: 'danger', is_paid: true };
    default:
      return { code: 'PAID_ESCROW', label_en: 'Joined', label_am: 'ተቀላቅሏል', tone: 'ok', is_paid: true };
  }
}

async function attachMembersPreview(groups, viewerUser) {
  if (!groups || groups.length === 0) return groups;
  for (const g of groups) {
    g.members_preview = [];
  }
  if (!viewerUser) return groups;

  const groupIds = [...new Set(groups.map((g) => g.id).filter(Boolean))];
  if (groupIds.length === 0) return groups;

  const [rows] = await pool.query(
    `SELECT o.id AS order_id, o.group_id, o.buyer_id, o.status, o.paid_at, o.created_at,
            u.full_name, u.zone,
            g.creator_id
     FROM orders o
     JOIN users u ON u.id = o.buyer_id
     JOIN group_buys g ON g.id = o.group_id
     LEFT JOIN slot_reservations sr ON sr.order_id = o.id
     WHERE o.group_id IN (?)
       AND o.status NOT IN ('CANCELLED', 'REFUNDED')
       AND (o.status != 'PENDING_PAYMENT' OR (sr.status = 'LOCKED' AND sr.expires_at > NOW()))
     ORDER BY (o.status = 'PENDING_PAYMENT') ASC, (o.buyer_id = g.creator_id) DESC, COALESCE(o.paid_at, o.created_at) ASC, o.id ASC`,
    [groupIds]
  );

  const byGroup = new Map();
  for (const r of rows) {
    if (!byGroup.has(r.group_id)) byGroup.set(r.group_id, []);
    const arr = byGroup.get(r.group_id);
    if (arr.length < 5) {
      const isMe = Number(r.buyer_id) === Number(viewerUser.id);
      const isCreator = Number(r.buyer_id) === Number(r.creator_id);
      const st = mapMemberStatus(r.status);
      arr.push({
        display_name: isMe ? r.full_name : maskDisplayName(r.full_name),
        initials: getInitials(r.full_name),
        color_idx: Number(r.buyer_id) % 8,
        is_creator: isCreator,
        is_me: isMe,
        status_code: st.code,
        status_tone: st.tone,
        is_paid: st.is_paid,
      });
    }
  }

  for (const g of groups) {
    g.members_preview = byGroup.get(g.id) || [];
  }
  return groups;
}

async function attachUserJoinStatus(groups, userId) {
  if (!groups || groups.length === 0) return groups;
  for (const g of groups) {
    g.user_join_status = 'NONE';
    g.user_order_id = null;
  }
  if (!userId) return groups;

  const groupIds = [...new Set(groups.map((g) => g.id).filter(Boolean))];
  if (groupIds.length === 0) return groups;

  const [ordRows] = await pool.query(
    `SELECT id, group_id, status FROM orders
     WHERE buyer_id = ? AND group_id IN (?) AND status NOT IN ('CANCELLED', 'REFUNDED')
     ORDER BY id DESC`,
    [userId, groupIds]
  );
  const ordByGroup = new Map();
  for (const o of ordRows) {
    if (!ordByGroup.has(o.group_id)) ordByGroup.set(o.group_id, o);
  }

  const [resRows] = await pool.query(
    `SELECT group_id, order_id, status FROM slot_reservations
     WHERE user_id = ? AND group_id IN (?)
       AND (status = 'PAID' OR (status = 'LOCKED' AND expires_at > NOW()))
     ORDER BY id DESC`,
    [userId, groupIds]
  );
  const resByGroup = new Map();
  for (const r of resRows) {
    if (!resByGroup.has(r.group_id)) resByGroup.set(r.group_id, r);
  }

  for (const g of groups) {
    const ord = ordByGroup.get(g.id);
    if (ord) {
      g.user_join_status = ord.status === 'PENDING_PAYMENT' ? 'PENDING_PAYMENT' : 'JOINED';
      g.user_order_id = ord.id;
      continue;
    }
    const r = resByGroup.get(g.id);
    if (r) {
      g.user_join_status = r.status === 'LOCKED' ? 'PENDING_PAYMENT' : 'JOINED';
      g.user_order_id = r.order_id;
    }
  }
  return groups;
}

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

router.get('/locations/search', async (req, res) => {
  try {
    const results = await searchPlaces(req.query.q || '');
    res.json({ results });
  } catch (err) {
    res.status(500).json({ error: err.message, results: [] });
  }
});

router.get('/locations/reverse', async (req, res) => {
  try {
    const { lat, lng } = req.query;
    if (!isValidCoord(lat, lng)) {
      return res.status(400).json({ error: 'Valid lat and lng are required.' });
    }
    const place = await reverseGeocode(lat, lng);
    res.json({ place });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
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

router.get('/products', optionalAuth, async (req, res) => {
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
      await attachUserJoinStatus(groups, req.user?.id || null);
      await attachMembersPreview(groups, req.user || null);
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

router.get('/products/:id', optionalAuth, async (req, res) => {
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
    await attachUserJoinStatus(groups, req.user?.id || null);
    await attachMembersPreview(groups, req.user || null);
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

router.get('/groups', optionalAuth, async (req, res) => {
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
    await attachUserJoinStatus(items, req.user?.id || null);
    await attachMembersPreview(items, req.user || null);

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

router.get('/groups/:code', optionalAuth, async (req, res) => {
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
    await attachUserJoinStatus([group], req.user?.id || null);
    await attachMembersPreview([group], req.user || null);
    res.json({ group });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * Authenticated Group Members Roster (World-standard privacy-preserving design)
 * - Customers see masked names ("Hanna B."), initials, avatar colors, creator/YOU badges,
 *   general zone, status pill, and join time. ZERO phones/emails/addresses of other members.
 * - Owning vendor sees masked phone + order numbers for fulfillment.
 * - Admin sees full operational details.
 */
router.get('/groups/:code/members', authenticate, async (req, res) => {
  try {
    const [[group]] = await pool.query(
      `SELECT g.id, g.code, g.product_id, g.creator_id, g.target_size, g.paid_count,
              g.status, g.location_name, g.location_zone, g.latitude, g.longitude, g.expires_at,
              p.title_en, p.title_am, p.image_path, p.regular_price, p.group_price, p.vendor_id,
              c.name_en AS category_name_en, c.name_am AS category_name_am, c.icon AS category_icon,
              u.full_name AS creator_name, u.zone AS creator_zone,
              (SELECT COUNT(*) FROM slot_reservations sr
               WHERE sr.group_id = g.id AND sr.status = 'LOCKED' AND sr.expires_at > NOW()) AS active_locked_count
       FROM group_buys g
       JOIN products p ON p.id = g.product_id
       JOIN categories c ON c.id = p.category_id
       JOIN users u ON u.id = g.creator_id
       WHERE g.code = ? LIMIT 1`,
      [req.params.code]
    );

    if (!group) return res.status(404).json({ error: 'Group not found' });

    group.image_path = versionedImage(group.image_path);
    group.active_locked_count = Number(group.active_locked_count || 0);
    group.slots_remaining = Math.max(0, Number(group.target_size) - Number(group.paid_count) - group.active_locked_count);
    group.location_zone = group.location_zone || group.creator_zone || 'addis_ababa';
    await attachUserJoinStatus([group], req.user.id);

    const isAdmin = req.user.role === 'admin';
    const isOwningVendor = req.user.role === 'vendor' && Number(group.vendor_id) === Number(req.user.id);
    const privacyMode = isAdmin ? 'full' : isOwningVendor ? 'vendor' : 'masked';

    const [rows] = await pool.query(
      `SELECT o.id AS order_id, o.order_number, o.buyer_id, o.delivery_zone, o.status,
              o.paid_at, o.created_at,
              u.full_name, u.phone, u.zone AS user_zone,
              sr.status AS reservation_status, sr.expires_at AS lock_expires_at
       FROM orders o
       JOIN users u ON u.id = o.buyer_id
       LEFT JOIN slot_reservations sr ON sr.order_id = o.id
       WHERE o.group_id = ?
         AND o.status NOT IN ('CANCELLED', 'REFUNDED')
         AND (o.status != 'PENDING_PAYMENT' OR (sr.status = 'LOCKED' AND sr.expires_at > NOW()))
       ORDER BY (o.status = 'PENDING_PAYMENT') ASC, (o.buyer_id = ?) DESC, COALESCE(o.paid_at, o.created_at) ASC, o.id ASC`,
      [group.id, group.creator_id]
    );

    const members = rows.map((r) => {
      const isMe = Number(r.buyer_id) === Number(req.user.id);
      const isCreator = Number(r.buyer_id) === Number(group.creator_id);
      const st = mapMemberStatus(r.status);
      const canSeeOrderRef = isAdmin || isOwningVendor || isMe;
      return {
        slot_key: `ord_${r.order_id}`,
        display_name: isAdmin || isOwningVendor || isMe ? r.full_name : maskDisplayName(r.full_name),
        initials: getInitials(r.full_name),
        color_idx: Number(r.buyer_id) % 8,
        is_creator: isCreator,
        is_me: isMe,
        zone: r.delivery_zone || r.user_zone || group.location_zone,
        status_code: st.code,
        status_label_en: st.label_en,
        status_label_am: st.label_am,
        status_tone: st.tone,
        is_paid: st.is_paid,
        joined_at: r.paid_at || r.created_at,
        lock_expires_at: r.status === 'PENDING_PAYMENT' ? r.lock_expires_at : null,
        order_number: canSeeOrderRef ? r.order_number : null,
        order_id: canSeeOrderRef ? r.order_id : null,
        contact_phone: isAdmin ? r.phone : isOwningVendor ? maskPhone(r.phone) : null,
      };
    });

    const activePaidOrdersCount = members.filter((m) => m.is_paid).length;
    const legacyFilledCount = Math.max(0, Number(group.paid_count) - activePaidOrdersCount);
    const activePayingCount = members.filter((m) => !m.is_paid).length;
    const openSlots = Math.max(0, Number(group.target_size) - Number(group.paid_count) - activePayingCount);

    res.json({
      group: {
        id: group.id,
        code: group.code,
        product_id: group.product_id,
        title_en: group.title_en,
        title_am: group.title_am,
        image_path: group.image_path,
        regular_price: group.regular_price,
        group_price: group.group_price,
        category_icon: group.category_icon,
        category_name_en: group.category_name_en,
        category_name_am: group.category_name_am,
        target_size: Number(group.target_size),
        paid_count: Number(group.paid_count),
        active_locked_count: activePayingCount,
        slots_remaining: openSlots,
        status: group.status,
        location_name: group.location_name || (group.location_zone === 'sebeta_hawas' ? 'Sebeta Hawas' : 'Addis Ababa'),
        location_zone: group.location_zone,
        expires_at: group.expires_at,
        user_join_status: group.user_join_status,
        user_order_id: group.user_order_id,
      },
      members,
      legacy_filled_count: legacyFilledCount,
      open_slots: openSlots,
      privacy_mode: privacyMode,
      viewer_role: req.user.role,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
