const express = require('express');
const { pool } = require('../db/pool');
const { authenticate, requireRole } = require('../middleware/auth');
const {
  VALID_CATEGORIES,
  VALID_SEVERITIES,
  VALID_ROLES,
  notifyRole,
} = require('../services/notificationService');
const { logAudit } = require('../services/auditService');

const router = express.Router();

// Lightweight unread badge endpoint for header polling
router.get('/notifications/unread-count', authenticate, async (req, res) => {
  try {
    const [[row]] = await pool.query(
      `SELECT COUNT(*) AS unread_count
       FROM notifications
       WHERE user_id = ? AND channel = 'IN_APP' AND is_read = 0`,
      [req.user.id]
    );
    res.json({ unread_count: Number(row?.unread_count || 0), role: req.user.role });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Full role-scoped Notification Center list with unread & category filters
router.get('/notifications', authenticate, async (req, res) => {
  try {
    const { unread, category, limit = 50 } = req.query;
    const params = [req.user.id];
    let where = `user_id = ? AND channel = 'IN_APP'`;

    if (unread === '1' || unread === 'true') {
      where += ' AND is_read = 0';
    }
    if (category && category !== 'ALL' && VALID_CATEGORIES.has(String(category).toUpperCase())) {
      where += ' AND category = ?';
      params.push(String(category).toUpperCase());
    }

    const safeLimit = Math.min(100, Math.max(1, Number(limit) || 50));
    params.push(safeLimit);

    const [rows] = await pool.query(
      `SELECT id, target_role, channel, category, severity, title, title_am, message, message_am,
              action_view, action_tab, entity_type, entity_id, is_read, read_at, status, meta_json, created_at
       FROM notifications
       WHERE ${where}
       ORDER BY id DESC
       LIMIT ?`,
      params
    );

    const [[countsRow]] = await pool.query(
      `SELECT COUNT(*) AS total_count,
              SUM(CASE WHEN is_read = 0 THEN 1 ELSE 0 END) AS unread_count
       FROM notifications
       WHERE user_id = ? AND channel = 'IN_APP'`,
      [req.user.id]
    );

    const [catCounts] = await pool.query(
      `SELECT category,
              COUNT(*) AS total,
              SUM(CASE WHEN is_read = 0 THEN 1 ELSE 0 END) AS unread
       FROM notifications
       WHERE user_id = ? AND channel = 'IN_APP'
       GROUP BY category`,
      [req.user.id]
    );

    res.json({
      role: req.user.role,
      total_count: Number(countsRow?.total_count || 0),
      unread_count: Number(countsRow?.unread_count || 0),
      categories: catCounts.map((c) => ({
        category: c.category,
        total: Number(c.total || 0),
        unread: Number(c.unread || 0),
      })),
      notifications: rows,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/notifications/:id/read', authenticate, async (req, res) => {
  try {
    const [upd] = await pool.query(
      `UPDATE notifications SET is_read = 1, read_at = NOW()
       WHERE id = ? AND user_id = ? AND channel = 'IN_APP'`,
      [Number(req.params.id), req.user.id]
    );
    if (upd.affectedRows === 0) {
      return res.status(404).json({ error: 'Notification not found.' });
    }
    const [[row]] = await pool.query(
      `SELECT COUNT(*) AS unread_count FROM notifications WHERE user_id = ? AND channel = 'IN_APP' AND is_read = 0`,
      [req.user.id]
    );
    res.json({ ok: true, unread_count: Number(row?.unread_count || 0) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/notifications/read-all', authenticate, async (req, res) => {
  try {
    const [upd] = await pool.query(
      `UPDATE notifications SET is_read = 1, read_at = NOW()
       WHERE user_id = ? AND channel = 'IN_APP' AND is_read = 0`,
      [req.user.id]
    );
    res.json({ ok: true, marked: upd.affectedRows, unread_count: 0 });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.delete('/notifications/:id', authenticate, async (req, res) => {
  try {
    await pool.query(
      `DELETE FROM notifications WHERE id = ? AND user_id = ? AND channel = 'IN_APP'`,
      [Number(req.params.id), req.user.id]
    );
    const [[row]] = await pool.query(
      `SELECT COUNT(*) AS unread_count FROM notifications WHERE user_id = ? AND channel = 'IN_APP' AND is_read = 0`,
      [req.user.id]
    );
    res.json({ ok: true, unread_count: Number(row?.unread_count || 0) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Admin role-based broadcast & delivery analytics
router.get('/admin/notifications/stats', authenticate, requireRole('admin'), async (_req, res) => {
  try {
    const [byChannel] = await pool.query(
      `SELECT channel, status, COUNT(*) AS cnt FROM notifications GROUP BY channel, status`
    );
    const [byRole] = await pool.query(
      `SELECT COALESCE(target_role, 'system') AS role, COUNT(*) AS total,
              SUM(CASE WHEN is_read = 0 AND channel = 'IN_APP' THEN 1 ELSE 0 END) AS unread
       FROM notifications WHERE channel = 'IN_APP' GROUP BY target_role`
    );
    const [recent] = await pool.query(
      `SELECT n.id, n.target_role, n.channel, n.category, n.severity, n.title, n.status, n.is_read, n.created_at,
              u.full_name AS recipient_name
       FROM notifications n LEFT JOIN users u ON u.id = n.user_id
       ORDER BY n.id DESC LIMIT 80`
    );
    res.json({ by_channel: byChannel, by_role: byRole, recent });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/admin/notifications/broadcast', authenticate, requireRole('admin'), async (req, res) => {
  try {
    const {
      target_role = 'all',
      category = 'SYSTEM',
      severity = 'info',
      title,
      title_am,
      message,
      message_am,
      action_view,
    } = req.body || {};

    if (!title || !message) {
      return res.status(400).json({ error: 'Title and message are required.' });
    }
    const role = target_role === 'all' || VALID_ROLES.has(target_role) ? target_role : null;
    if (!role) return res.status(400).json({ error: 'Invalid target_role.' });

    const safeCat = VALID_CATEGORIES.has(String(category).toUpperCase()) ? String(category).toUpperCase() : 'SYSTEM';
    const safeSev = VALID_SEVERITIES.has(severity) ? severity : 'info';

    const result = await notifyRole(role, {
      category: safeCat,
      severity: safeSev,
      title: String(title).trim(),
      titleAm: title_am ? String(title_am).trim() : null,
      message: String(message).trim(),
      messageAm: message_am ? String(message_am).trim() : null,
      actionView: action_view || (role === 'vendor' ? 'vendor' : role === 'admin' || role === 'rider' ? 'admin' : 'shop'),
      entityType: 'broadcast',
      entityId: req.user.id,
      meta: { broadcast_by: req.user.id, target_role: role },
    });

    await logAudit({
      actorId: req.user.id,
      actorRole: req.user.role,
      action: 'ADMIN_NOTIFICATION_BROADCAST',
      entityType: 'notification',
      ipAddress: req.ip,
      details: { target_role: role, category: safeCat, severity: safeSev, sent: result.sent, title },
    });

    res.status(201).json({ ok: true, ...result });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
