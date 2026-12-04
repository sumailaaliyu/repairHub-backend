
import express from 'express';
import { z } from 'zod';
import { pool } from '../db.js';
import { AppError, ok, asyncHandler } from '../utils/respond.js';
import validate from '../middleware/validate.js';
import { authenticate, requireRole } from '../middleware/auth.js';

const router = express.Router();
const signedIn = [authenticate, requireRole('CUSTOMER', 'TECHNICIAN')];

const deviceSchema = z.object({
  token: z.string().trim().min(1),
  platform: z.enum(['ANDROID', 'IOS']),
});

const notificationView = (n) => ({
  id: n.id,
  type: n.event_type,
  payload: n.payload,
  readAt: n.read_at,
  createdAt: n.created_at,
});

// POST /devices
router.post(
  '/devices',
  ...signedIn,
  validate(deviceSchema),
  asyncHandler(async (req, res) => {
    if (!/^(ExpoPushToken|ExponentPushToken)\[[^\]]+\]$/.test(req.body.token)) {
      throw new AppError(400, 'VALIDATION_ERROR', 'A valid Expo push token is required');
    }

    const result = await pool.query(
      `INSERT INTO device_tokens (user_id, token, platform, last_seen_at)
       VALUES ($1, $2, $3, now())
       ON CONFLICT (token)
       DO UPDATE SET user_id = EXCLUDED.user_id,
                     platform = EXCLUDED.platform,
                     last_seen_at = now()
       RETURNING id`,
      [req.user.id, req.body.token, req.body.platform]
    );

    ok(res, { id: result.rows[0].id }, 201);
  })
);

// DELETE /devices/:token
router.delete(
  '/devices/:token',
  ...signedIn,
  asyncHandler(async (req, res) => {
    const result = await pool.query(
      'DELETE FROM device_tokens WHERE token = $1 AND user_id = $2',
      [req.params.token, req.user.id]
    );

    if (!result.rowCount) {
      throw new AppError(404, 'NOT_FOUND', 'Device token not found');
    }

    res.status(204).send();
  })
);

// GET /notifications?unread=true&page=1&limit=10
router.get(
  '/notifications',
  authenticate,
  asyncHandler(async (req, res) => {
    const page = Math.max(parseInt(req.query.page) || 1, 1);
    const limit = Math.min(Math.max(parseInt(req.query.limit) || 10, 1), 100);
    const unread = req.query.unread === 'true';

    const conditions = unread ? 'AND read_at IS NULL' : '';

    const [items, total, unreadCount] = await Promise.all([
      pool.query(
        `SELECT id, event_type, payload, read_at, created_at
           FROM notifications
          WHERE user_id = $1 ${conditions}
          ORDER BY created_at DESC
          LIMIT $2 OFFSET $3`,
        [req.user.id, limit, (page - 1) * limit]
      ),
      pool.query(
        `SELECT count(*)::int AS n
           FROM notifications
          WHERE user_id = $1 ${conditions}`,
        [req.user.id]
      ),
      pool.query(
        'SELECT count(*)::int AS n FROM notifications WHERE user_id = $1 AND read_at IS NULL',
        [req.user.id]
      ),
    ]);

    ok(res, {
      items: items.rows.map(notificationView),
      meta: {
        page,
        limit,
        total: total.rows[0].n,
        unreadCount: unreadCount.rows[0].n,
      },
    });
  })
);

// POST /notifications/:id/read
router.post(
  '/notifications/:id/read',
  authenticate,
  asyncHandler(async (req, res) => {
    const result = await pool.query(
      `UPDATE notifications
          SET read_at = COALESCE(read_at, now())
        WHERE id = $1 AND user_id = $2
        RETURNING id, read_at`,
      [req.params.id, req.user.id]
    );

    if (!result.rowCount) {
      throw new AppError(404, 'NOT_FOUND', 'Notification not found');
    }

    ok(res, {
      id: result.rows[0].id,
      readAt: result.rows[0].read_at,
    });
  })
);

// POST /notifications/read-all
router.post(
  '/notifications/read-all',
  authenticate,
  asyncHandler(async (req, res) => {
    const result = await pool.query(
      `UPDATE notifications
          SET read_at = now()
        WHERE user_id = $1 AND read_at IS NULL`,
      [req.user.id]
    );

    ok(res, { updated: result.rowCount });
  })
);

export default router;
